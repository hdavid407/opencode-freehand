"""Start the pinned FreeHand ACP runtime with an in-process provider request guard."""
import hashlib
import json
import os
import threading
from pathlib import Path

from freehand import acp, session
from freehand.runtime import agent, providers, compaction

# Only enable this hook on the transport code whose send sites we audited.
FILES = {
    agent: "bfb1e40526c9451a5412ab32cf6f22e6fe4d5e2f32caf85b3ada45732731fc92",
    providers: "78b5ef0335d8b1052f2a098c72a83d5b04db60815c6e8fb74a222c3d062817c2",
    compaction: "0ad7fe3786ed42e9aea368d79c4ed0f330bfb518df3a8bb27e22bb02561f1188",
}
reader = os.fdopen(os.dup(3), "rb")
writer = os.fdopen(3, "wb")
lock = threading.Lock()


def transact(op, values):
    with lock:
        writer.write(json.dumps([op, values], ensure_ascii=True).encode() + b"\n")
        writer.flush()
        reply = json.loads(reader.readline())
    if "error" in reply:
        raise ValueError(reply["error"])
    result = reply["values"]
    if len(result) != len(values):
        raise ValueError("Incomplete VibeGuard result.")
    return iter(result)


# Protocol identifiers and provider-signed state must round-trip byte for byte.
WIRE_FIELDS = {"type", "role", "id", "call_id", "tool_call_id", "name", "status", "required",
               "encrypted_content", "signature", "thought_signature", "mimeType", "media_type"}
BINARY_TYPES = {"image", "input_image", "image_url", "file", "input_file", "document",
                "audio", "input_audio", "video", "redacted_thinking"}


def blocked(reason):
    # ACP otherwise reduces runtime failures to a generic internal error.
    transact("blocked", [reason])
    raise ValueError(reason)


def transform(value, op):
    texts = []

    def visit(item, iterator=None, data=False):
        if isinstance(item, list):
            return [visit(v, iterator, data) for v in item]
        if isinstance(item, dict):
            if op == "inspect" and (item.get("type") in BINARY_TYPES or
                                    set(item) & {"image_url", "file_data", "audio_url", "inline_data"}):
                blocked("VibeGuard cannot inspect binary or remotely fetched content.")
            result = {}
            for key, val in item.items():
                if op == "inspect" and not data and key in WIRE_FIELDS:
                    result[key] = val
                elif op == "inspect" and not data and key == "arguments" and isinstance(val, str):
                    try:
                        argument = json.loads(val)
                    except ValueError:
                        result[key] = visit(val, iterator, True)
                    else:
                        clean = visit(argument, iterator, True)
                        result[key] = val if clean == argument else json.dumps(clean, ensure_ascii=False)
                else:
                    new_key = visit(key, iterator, True) if data else key
                    if new_key in result:
                        blocked("VibeGuard redaction would produce duplicate object keys.")
                    result[new_key] = visit(val, iterator, data or key == "input" and isinstance(val, dict))
            return result
        if isinstance(item, str):
            if iterator is None:
                texts.append(item)
                return item
            return next(iterator)
        return item

    visit(value)
    return visit(value, transact(op, texts))


def install():
    for module, expected in FILES.items():
        if hashlib.sha256(Path(module.__file__).read_bytes()).hexdigest() != expected:
            raise RuntimeError("Unsupported FreeHand runtime revision.")
    original_send = agent.Agent._send_once
    original_sending = agent.Agent.sending
    original_bash = agent.Agent.tool_bash

    def send_once(self, token, kind):
        if type(self.provider) not in (providers.Responses, providers.Chat, providers.Anthropic):
            blocked("FreeHand provider has no inspected request path.")
        # The ACP host queues messages. Disable the separate WebSocket steer path.
        self._ws_off = True
        if self.cfg.get("request_extra"):
            blocked("Custom request payload fields are unsupported by the protected provider.")
        return original_send(self, token, kind)

    def sending(self, body, key, cache_points=None):
        # Routing, transport settings and authorization are outside the transcript.
        fields = {field: body[field] for field in (key, "instructions", "system", "tools") if field in body}
        body.update(transform(fields, "inspect"))
        return original_sending(self, body, key, cache_points)

    def bash(self, args, k):
        return original_bash(self, transform(args, "restore"), k)

    agent.Agent._send_once = send_once
    agent.Agent.sending = sending
    agent.Agent.tool_bash = bash
    session.auto_titles = lambda: False


if __name__ == "__main__":
    try:
        install()
    except Exception:
        raise SystemExit(78)
    raise SystemExit(acp.run())
