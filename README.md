# FreeHand in the OpenCode model picker

Pick **FreeHand** (`freehand/default`) in an OpenCode Build chat. OpenCode hosts the interface, sessions and plugin tools. FreeHand runs its agent loop, maintains its transcript, and calls the model or gateway configured in FreeHand. Connecting an OpenCode model provider directly to the gateway would run OpenCode's agent loop.

## Quick start

Use [OpenCode 2.4.4](https://github.com/anomalyco/opencode/releases/tag/v2.4.4), Node.js 22+, npm, uv and Python 3.11 on Linux, macOS or WSL. Run this on the machine that hosts the OpenCode server.

```sh
git clone https://github.com/hdavid407/opencode-freehand.git
cd opencode-freehand
npm ci --ignore-scripts
uv venv --python 3.11 .venv
uv pip install --python .venv/bin/python 'git+https://github.com/microsoft/FreeHand.git@608160a91accf4c7c445c4a6c0e793cf3388a59a'
```

Install [VibeGuard](https://github.com/inkdust2021/opencode-vibeguard) if you do not already have it. This is the public version used for pattern-based redaction.

```sh
mkdir -p ~/.config/opencode/plugins
git clone https://github.com/inkdust2021/opencode-vibeguard.git ~/.config/opencode/plugins/opencode-vibeguard
git -C ~/.config/opencode/plugins/opencode-vibeguard checkout a7146162a66a0656c01769d587e7016b8898690f
cp -n ~/.config/opencode/plugins/opencode-vibeguard/vibeguard.config.json.example ~/.config/opencode/vibeguard.config.json
```

Review the VibeGuard config and set the redaction rules you need. Sign in with `.venv/bin/freehand login` or configure an existing gateway in FreeHand. Start `opencode` from this checkout and select **FreeHand** in `/models`. To smoke-test the model picker from your shell, run `opencode run -m freehand/default "Reply with OK."`

For other projects, add this checkout's absolute path to the server's existing `plugins` array and restart the server. Put this entry before any plugin that rewrites submissions via a `session.prompt` hook. You can also specify paths for an existing setup.

```json
{
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-freehand",
      "options": {
        "python": "/absolute/path/to/freehand-venv/bin/python",
        "vibeGuardPath": "/absolute/path/to/opencode-vibeguard"
      }
    }
  ]
}
```

## What reaches FreeHand

- For an ordinary chat turn, the adapter sends the new submitted text over ACP. It ignores OpenCode's model-ready messages, system instructions, agent prompt, replayed history and context-hook additions. With FreeHand selected, it captures the text at its submission hook. A plugin ordered earlier can edit the text before capture. Explicit UTF-8 text attachments and skill selections travel with the submission.
- FreeHand builds its own model request with its normal system instructions, conversation history and bash tool. FreeHand also adds a short note advertising an MCP server named `opencode`. Skill contents, plugin schemas and MCP tool catalogs enter the conversation on demand.
- The bridge exposes `list_skills`, `read_skill`, `list_tools`, `describe_tool`, `search_tools` and `call_tool`. It uses the current OpenCode agent's tools. For a Code Mode MCP server, search the catalog, then call `execute` with the returned tool signature. Normal OpenCode tool execution handles plugin hooks and permissions. The authenticated MCP endpoint binds to a dynamically assigned loopback port per chat.
- FreeHand executes its own bash commands with the server account's access. OpenCode's shell permissions apply only to shell calls routed through OpenCode. Plan mode is blocked. Use a fresh chat when switching engines. A warm FreeHand worker handles follow-ups for five idle minutes, then the adapter reloads its session on demand.
- Text and reasoning stream into OpenCode. A FreeHand command appears with its completed result, so a command that calls back into OpenCode can span multiple OpenCode steps. The Stop control cancels the FreeHand turn. Check FreeHand or the gateway for token usage and cost. OpenCode shows a local chat title and may display zero usage.

## VibeGuard and the gateway

This checkout requires an enabled VibeGuard configuration. It loads the server account's VibeGuard patterns and, when configured, its OpenAI Privacy Filter (OPF) sidecar. OPF needs a compatible VibeGuard build and sidecar. The pinned public VibeGuard checkout above supports pattern-based redaction. On the supported FreeHand transports it inspects model-bound text at send time, including model retries, tool outputs and later turns. OPF must return complete coverage of the inspected text. The adapter rejects an unsupported or uninspectable request. Placeholders are restored locally for FreeHand's bash tool, including commands that invoke the OpenCode bridge. OpenCode's UI, local transcripts, and commands or MCP servers that receive arguments can see original values. Restart the server after editing the privacy configuration.

Configure credentials, upstream model and gateway in FreeHand's existing settings. The protected runtime supports the Responses, Chat Completions and Anthropic Messages HTTP transports. It disables FreeHand's WebSocket steering path. Copilot SDK mode, custom request payload fields and binary attachments are unsupported. The adapter checks the pinned FreeHand transport sources at startup. The end-to-end model fixture exercises the Responses transport.

## Verification and performance

`npm test` runs offline adapter tests. The end-to-end test runs real OpenCode and FreeHand against a scripted Responses endpoint with temporary homes, a test plugin, a skill, two MCP configurations and fixture credentials. Point it at a source checkout of the pinned FreeHand revision for its upstream model fixture.

```sh
python3 test/integration.py --freehand-checkout /path/to/FreeHand --vibeguard /path/to/opencode-vibeguard
python3 test/benchmark.py --freehand-checkout /path/to/FreeHand --vibeguard /path/to/opencode-vibeguard \
  --guard-config ~/.config/opencode/vibeguard.config.json
```

The benchmark compares an interactive standalone ACP process with the OpenCode server API in the same directory. It issues five one-token replies per path. Cold time includes creating a chat and starting FreeHand. Warm time is the median of four follow-ups. The mock removes Internet and inference variability. Pass `--tokenizer /path/to/gpt-tokenizer/cjs/encoding/o200k_base.js` for estimates of serialized model input. Actual billing, model quality and tokens per second require measurements at your upstream provider.

One local run with the configured OPF sidecar already running, OpenCode 2.4.4 and no other OpenCode plugins loaded produced these measurements. Each path issued exactly one model request per turn.

| Path | First turn | Warm turn, median | First request, estimated tokens |
| --- | ---: | ---: | ---: |
| Standalone FreeHand ACP | 262 ms | 25 ms | 979 |
| OpenCode server with FreeHand and VibeGuard | 2,274 ms | 144 ms | 1,144 |

The first-request difference includes FreeHand's MCP discovery note and privacy placeholders. The token estimate uses `o200k_base` on serialized instructions, input and tools. The full server setup, gateway latency and real inference can change these numbers.

[FreeHand ACP](https://github.com/microsoft/FreeHand/blob/608160a91accf4c7c445c4a6c0e793cf3388a59a/docs/acp.md) · [FreeHand gateway configuration](https://github.com/microsoft/FreeHand/blob/608160a91accf4c7c445c4a6c0e793cf3388a59a/docs/gateway.md)

## Contributing

Issues and pull requests are welcome. See [Contributing](CONTRIBUTING.md) for setup and test guidance. The adapter is [MIT licensed](LICENSE).
