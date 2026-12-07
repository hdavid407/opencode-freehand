"""Compare interactive FreeHand ACP and the picker against the same local model."""
import argparse
import base64
import urllib.request
import json
import os
from pathlib import Path
from statistics import median
import subprocess
import sys
import tempfile
from time import monotonic

parser = argparse.ArgumentParser()
parser.add_argument("--freehand-checkout", type=Path, required=True)
parser.add_argument("--vibeguard", type=Path, required=True)
parser.add_argument("--opencode", default="opencode")
parser.add_argument("--guard-config", type=Path, help="Optional test VibeGuard config, e.g. to include OPF")
parser.add_argument("--tokenizer", type=Path, help="Optional gpt-tokenizer CommonJS encoding module")
args = parser.parse_args()
sys.path.insert(0, str(args.freehand_checkout.resolve() / "tests"))
from fakes import FakeResponses, say

project = Path(__file__).resolve().parents[1]
text = "Reply with OK."
arrivals = []
def model_response(body):
    arrivals.append(monotonic())
    return [say("OK")]
mock = FakeResponses([model_response] * 10)

def rpc(proc, number, method, params):
    proc.stdin.write(json.dumps({"jsonrpc": "2.0", "id": number, "method": method, "params": params}) + "\n")
    proc.stdin.flush()
    first = None
    for line in proc.stdout:
        event = json.loads(line)
        if event.get("params", {}).get("update", {}).get("sessionUpdate") == "agent_message_chunk" and first is None:
            first = monotonic()
        if event.get("id") == number:
            assert "error" not in event, event
            return event["result"], first
    raise RuntimeError("FreeHand exited")

def report(label, times, dispatch, requests):
    body = requests[0]
    prompt = {key: body[key] for key in ("instructions", "input", "tools")}
    wire = json.dumps(prompt, ensure_ascii=False, separators=(",", ":"))
    print(f"{label}: cold {times[0]:.0f} ms; warm median {median(times[1:]):.0f} ms; "
          f"warm dispatch {median(dispatch[1:]):.0f} ms; first request context {len(wire.encode())} UTF-8 bytes; {len(requests)} requests")
    if args.tokenizer:
        count = subprocess.check_output(["node", "-e", "const fs = require('node:fs'); const enc = require(process.argv[1]); console.log(enc.encode(fs.readFileSync(0, 'utf8')).length)", str(args.tokenizer.resolve())], input=wire, text=True)
        print(f"Estimated serialized input tokens: {count.strip()}")
    return prompt

try:
    with tempfile.TemporaryDirectory(prefix="picker-bench-") as temp:
        home = Path(temp)
        fh = home / ".freehand"
        fh.mkdir()
        cwd = home / "work"
        cwd.mkdir()
        (fh / "config.json").write_text(json.dumps({"api_base": mock.url, "provider": "openai-responses", "model": "offline", "api_key_env": "BENCH_KEY", "session_titles": "off"}))
        (cwd / "opencode.json").write_text(json.dumps({"plugins": [{"package": str(project), "options": {"vibeGuardPath": str(args.vibeguard.resolve())}}]}))
        (cwd / "vibeguard.config.json").write_text(args.guard_config.read_text() if args.guard_config else '{"enabled":true}')
        env = {"HOME": temp, "PATH": os.environ["PATH"], "FREEHAND_HOME": str(fh), "BENCH_KEY": "offline", "OPENCODE_PASSWORD": "offline"}
        launch = dict(env=env, cwd=cwd, text=True, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        times, dispatch = [], []
        start = monotonic()
        with subprocess.Popen([str(project / ".venv/bin/python"), "-m", "freehand", "acp"], **launch) as agent:
            rpc(agent, 1, "initialize", {"protocolVersion": 1, "clientCapabilities": {}})
            chat, _ = rpc(agent, 2, "session/new", {"cwd": str(cwd), "mcpServers": []})
            for k in range(5):
                if k:
                    start = monotonic()
                _, first = rpc(agent, 3+k, "session/prompt", {"sessionId": chat["sessionId"], "prompt": [{"type": "text", "text": text}]})
                times.append(1000*(monotonic()-start))
                dispatch.append(1000*(arrivals[-1]-start))
            agent.stdin.close()
        direct = report("Standalone ACP", times, dispatch, mock.requests)
        times, dispatch = [], []
        with subprocess.Popen([args.opencode, "serve", "--stdio", "--port", "0"], **launch) as host:
            try:
                url = json.loads(host.stdout.readline())["url"]
                def post(path, body=None):
                    headers = {"Content-Type": "application/json", "Authorization": "Basic " +
                               base64.b64encode(b"opencode:offline").decode()}
                    request = urllib.request.Request(url.rstrip("/") + path, method="POST", headers=headers,
                                                     data=json.dumps(body).encode() if body is not None else b"")
                    with urllib.request.urlopen(request, timeout=60) as response:
                        raw = response.read()
                        return json.loads(raw) if raw else None

                start = monotonic()
                sid = post("/api/session", {"model": {"providerID": "freehand", "id": "default"}, "title": "bench"})["data"]["id"]
                for k in range(5):
                    if k:
                        start = monotonic()
                    post(f"/api/session/{sid}/prompt", {"text": text})
                    post(f"/api/experimental/session/{sid}/wait")
                    assert len(arrivals) == 6 + k, "OpenCode turn failed before inference"
                    times.append(1000*(monotonic()-start))
                    dispatch.append(1000*(arrivals[-1]-start))
            finally:
                host.stdin.close()
                host.terminate()
        picker = report("OpenCode server API", times, dispatch, mock.requests[5:])
        assert len(mock.requests) == 10
        for prompt in (direct, picker):
            assert prompt["input"][0]["role"] == "user"
            assert prompt["tools"][0]["name"] == "bash"
        assert "mcp_servers" in json.dumps(picker["input"])
        print("Both paths sent one model request per turn.")
finally:
    mock.close()
