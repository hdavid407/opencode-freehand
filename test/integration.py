"""Exercise a real OpenCode server and FreeHand, using FreeHand's local scripted model."""
import argparse
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import time

parser = argparse.ArgumentParser()
parser.add_argument("--freehand-checkout", type=Path, required=True)
parser.add_argument("--vibeguard", type=Path, required=True)
parser.add_argument("--opencode", default=shutil.which("opencode"))
args = parser.parse_args()
sys.path.insert(0, str(args.freehand_checkout.resolve() / "tests"))
from fakes import FakeResponses, call, say, send_json

project = Path(__file__).resolve().parents[1]
python = project / ".venv/bin/python"

def bridge(seq, method, **values):
    command = shlex.join([str(python), "-m", "freehand", "mcp", "call", "opencode", method, json.dumps(values)])
    return [call("bash", seq, command=command)]

def outputs(body):
    return "\n".join(str(item.get("output", "")) for item in body["input"] if item.get("type") == "function_call_output")

def load_skill(body):
    text = outputs(body)
    skill = re.search(r'"id"\s*:\s*"([^"]*probe-skill[^"]*)"', text)
    return bridge(2, "read_skill", id=skill.group(1) if skill else "probe-skill")

def plugin(body):
    masked = re.search(r"__VG_TEST_[A-Fa-f0-9]+__", json.dumps(body))
    return bridge(4, "call_tool", name="bridge_probe", input={"value": masked.group() if masked else "MISSING_PLACEHOLDER"})

def mcp(body):
    names = re.findall(r'"([\w.-]*probe[\w.-]*ping)"', outputs(body))
    return bridge(5, "call_tool", **{"name": names[-1] if names else "probe_ping", "input": {}})

script = [bridge(1, "list_skills"), load_skill, bridge(3, "list_tools"), plugin, mcp,
          bridge(9, "call_tool", name="bridge_probe", input={"value": "forbidden"}),
          bridge(6, "search_tools", query="catalog ping"),
          bridge(7, "call_tool", name="execute", input={"code": "return await tools.catalog.ping({})"}),
          [call("bash", 8, command="cat sample.txt")], [say("integration complete")], [say("resume complete")]]
mock = FakeResponses(script)
retry_requests = []
handler = mock.httpd.RequestHandlerClass
normal_post = handler.do_POST
def transient_failure(self):
    if retry_requests:
        return normal_post(self)
    retry_requests.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
    send_json(self, 503, {"error": {"message": "fixture retry"}}, {"Retry-After": "0"})
handler.do_POST = transient_failure
try:
    with tempfile.TemporaryDirectory(prefix="picker-test-") as temp:
        home = Path(temp)
        workspace = home / "work"
        workspace.mkdir()
        cfg = home / ".config/opencode"
        skill = cfg / "skills/probe-skill"
        skill.mkdir(parents=True)
        (skill / "SKILL.md").write_text("---\nname: probe-skill\ndescription: Test printer\n---\nskill proof demo-secret\n")
        (workspace / "sample.txt").write_text("file proof demo-secret")
        (workspace / "vibeguard.config.json").write_text(json.dumps({"enabled": True, "patterns": {"keywords": [{"value": "demo-secret", "category": "TEST"}]}}))
        (workspace / "opencode.json").write_text(json.dumps({
            "permissions": [{"action": "probe_access", "resource": "*", "effect": "allow"},
                            {"action": "probe_access", "resource": "forbidden", "effect": "deny"}],
            "plugins": [{"package": str(project), "options": {"vibeGuardPath": str(args.vibeguard.resolve())}}, str(project / "test/probe-plugin")],
            "mcp": {"servers": {"probe": {"type": "local", "command": [sys.executable, str(project / "test/fixture-mcp.py")], "protocol": "legacy", "codemode": False},
                                "catalog": {"type": "local", "command": [sys.executable, str(project / "test/fixture-mcp.py")], "protocol": "legacy"}}},
        }))
        fh = home / ".freehand"
        fh.mkdir()
        (fh / "config.json").write_text(json.dumps({"api_base": mock.url, "provider": "openai-responses", "api_key_env": "PROBE_API_KEY", "model": "offline", "session_titles": "off"}))
        env = {"HOME": temp, "PATH": os.environ["PATH"], "PROBE_API_KEY": "offline", "PROBE_FILE": str(home / "calls"), "FREEHAND_HOME": str(fh)}
        def run(*argv):
            return subprocess.run([args.opencode, "run", "--standalone", "-m", "freehand/default", "--format", "json", *argv], env=env, cwd=workspace, text=True, stdin=subprocess.DEVNULL, capture_output=True, timeout=65)

        started = time.monotonic()
        result = run("Inspect demo-secret.")
        transcript = outputs(mock.requests[-1]) if mock.requests else ""
        assert "integration complete" in result.stdout, (result.stderr[-2000:], result.stdout[-1800:], transcript[-2000:])
        for marker in ["skill proof", "plugin proof", "MCP proof", "file proof"]:
            assert marker in transcript, (marker, transcript)
        assert transcript.count("MCP proof") == 2, transcript
        assert (home / "calls").read_text() == "demo-secret\n"
        elapsed = time.monotonic() - started
        sid = next(json.loads(line)["sessionID"] for line in result.stdout.splitlines() if "sessionID" in json.loads(line))
        assert "resume complete" in run("-s", sid, "Continue.").stdout
        # Unavailable privacy scanning must fail before the first upstream byte.
        (workspace / "vibeguard.config.json").write_text(json.dumps({"enabled": True, "opf": {
            "enabled": True, "auto_start": False, "endpoint": "http://127.0.0.1:1"}}))
        blocked = run("Protected request")
        expected = ("VibeGuard OPF is unavailable" if (args.vibeguard / "src/opf.js").is_file()
                    else "This VibeGuard installation cannot load the configured OPF policy")
        assert expected in blocked.stdout, blocked.stdout
        assert len(retry_requests) == 1 and retry_requests[0] == mock.requests[0]
        for body in [*retry_requests, *mock.requests]:
            wire = json.dumps(body)
            for excluded in ["demo-secret", "HOST_SYSTEM_SENTINEL", "HOST_CONTEXT_SENTINEL", "HOST_SUBMISSION_SENTINEL", "HOST_TOOL_CONTEXT_SENTINEL"]:
                assert excluded not in wire, excluded
        assert len(mock.requests) == 11, len(mock.requests)
        print(f"Passed {len(mock.requests) + 1} inspected requests including retry and restart. Tool scenario took {elapsed:.2f}s.")
finally:
    mock.close()
