# Dori mode: Google direct

This is an optional Windows integration for the interactive, messenger-facing Dori mode. Senpi uses Google's local Antigravity CLI (`agy`) over ACP for Hydrogen or Neon, while Senpi retains tool execution and its normal approvals. The bare `dori-host` profile disables native tools and inherited customizations. A private Windows named pipe carries MCP calls back to Senpi; the `dori` MCP server does not itself execute host tools.

## Setup in a local profile

Use a compatible Senpi installation, the locally configured and authenticated Windows `agy` CLI, and an existing Dori mode install with the Discord inbound watcher and a configured agent-messenger Discord bot. This repository does not install or authenticate those components. Senpi's extension loader must supply its own `@earendil-works/pi-ai` (including `getCurrentTools` and `getCurrentSystemPrompt`) and `typebox`. Use the host's package instance, not an independently installed Pi AI package.

Copy from `integrations/google-direct/` into the same active Dori/Senpi profile root:

| Source | Destination relative to profile root |
| --- | --- |
| The complete `direct/` directory | `.dori/direct/` |
| `dori-google.js` | `.omo/agent/extensions/dori-google.js` |
| `dori-host.md` | `.gemini/config/agents/dori-host.md` |

Keep your existing `.dori/boot-brief.md` and ensure `.dori/state/` exists and is writable by the Dori host. In `.dori/google-direct.json`, put your local values in every field:

```json
{
  "agyBin": "tools/agy/bin/agy.exe",
  "discordCli": "tools/agent-messenger/dist/src/platforms/discordbot/cli.js",
  "server": "<Discord server ID as a string>",
  "bot": "<agent-messenger bot config key>",
  "botName": "<bot author as reported by the CLI>",
  "ownerName": "<owner author as reported by the CLI>",
  "monitorDescription": "<exact inbound monitor description>"
}
```

The executable and JS entry point can be absolute paths or relative to the profile root. The other values must match the configured receiver and CLI; the bot config key and the author label need not match. Inbound converted notices use the receiver's `.dori/state/inbound-lastid.txt` and still require a matching message from the configured owner in Discord. The custom monitor event path trusts the existing owner-filtered receiver and checks the monitor description and wire format; use a private profile and do not attach an untrusted receiver.

The installed extension resolves the profile from its location unless `DORI_GOOGLE_PROFILE` selects an absolute profile root. All sessions in that profile can select `dori-google/gemini-4-hydrogen` or `dori-google/gemini-4-neon` at `low`, `medium`, `high` (default), or `xhigh`. Only the Dori launcher supplies `Read <absolute-profile>/.dori/boot-brief.md and follow it exactly.` as one positional argument. Only that process receives the boot brief, the Discord monitor handler and the `dori_reply` tool. In an ordinary Senpi session, verify that the provider is listed and `dori_reply` is absent.

The writing role can retain `claude-opus-5-5` through the same CLI at `low`, `medium`, or `high` when the account offers it. Model and effort are checked against the CLI before each prompt. The provider starts the official CLI over stdio. It keeps the ACP prompt open while Senpi processes each MCP call and resumes the same call with the result. The runtime reads the connection and inbox by content revision so a reload cannot silently combine two different versions. Verify the active tool and a second request in the same conversation after an update.

한국어: 구글 직결 모델은 일반 세션에서도 선택할 수 있습니다. 디스코드 전송과 시작 지시문은 도리 본체에만 연결됩니다. 설정 파일과 수신 기록은 공개 저장소에 올리지 마세요.

## Automatic Google prompts

With `promptPreset: "auto"`, the extension uses Senpi's `@code-yeongyu/senpi/prompt-presets` API for Gemini workstation guidance. Hydrogen moves from reasoning to action once the key questions are settled. Neon reads the targets first and verifies the result. Both use the active tool catalog and check time-sensitive claims. Custom system prompts, explicit presets and models with native presets keep Senpi's instructions.

ACP sets system instructions when a conversation opens. Switching models starts a new ACP conversation on the next request; earlier ACP history does not carry over. Changing only the reasoning level keeps the conversation.

## Discord reply and replay protection

For a current owner request, Dori asks Senpi to run `dori_reply`. It reserves the request locally, reacts to the original message, checks the current channel or thread, and confirms the returned receipt. It will not send if it sees a newer owner message or a prior reply from the bot. A send without a verified receipt is not retried; inspect the channel manually. Reconnect/status notices are not owner requests. Continue to let the existing Dori receiver manage inbound monitoring.

Keep the boot brief, local config, credentials and `.dori/state/` out of Git. The local `direct-request-*.jsonl` receipts contain message content and routing metadata. The event trace `direct-events.jsonl` contains runtime metadata. Keep receipts across restarts to preserve deduplication.

## Tool discovery and recovery

The bridge refreshes its tool list from Senpi. `__list_tools` and `list_tools` return the current names and required arguments locally unless Senpi already supplies those tools. When Senpi exposes `glob` only through `eval`, the bridge sends one `tool.glob` request through that same host path. It does not grant shell access.

If an unavailable tool ends a turn without text, the provider can ask once for an answer or blocker in the same conversation. It does not repeat the original request. During recovery, only an authorized reply to a still-open request is available. Save the one Discord reply for the result, not a progress notice.

For a live check, correlate `discord_received` with `discord_receipt` (`verified: true`) in the running Dori host, then check that the matching request reached `replied`. A reaction or terminal response alone does not establish delivery. Keep simulated receipts separate and confirm arrival with the recipient.

## Long-tool recovery and inline vision

`agy` enforces a fixed 180-second timeout per MCP tool call and drops inline MCP `ImageContent` payloads above its 10 KiB `McpToolConfig.MaxOutputBytes` cap (replacing them with a one-line offload path).

- **Long-tool recovery (`recovery.mjs` + `session.mjs`)**: When a host tool runs longer than 180 seconds, `agy` emits `notifications/cancelled`. The bridge isolates that cancellation from unrelated in-flight calls and replays the completed host tool result cleanly into a fresh ACP session without re-invoking the tool.
- **Same-session inline vision (`vision.mjs` + `session.mjs` + `provider.js`)**: Text-only tool results take the unchanged MCP fast path. When a tool result contains validated image blocks (up to 19 MiB per image / 28 MiB per prompt), `Conversation.cancelForContinuation()` cancels only the pending MCP turn locally (~2 ms) and sends the completed tool result plus native ACP `{ type: "image" }` blocks on the same KV-cached ACP session (falling back to `buildRecoveryPrompt` with images preserved if cancellation fails). `dori-host.md` `tools: []` and native tool / foreign MCP blocking remain unchanged.

## Offline checks

From the repository root, run:

```sh
node --test integrations/google-direct/test/*.test.mjs
```

The tests use synthetic data, temporary state and a fake local CLI. They do not start agy or contact Discord or Google. They cover the Dori-only launch gate, config and argument wiring, bare-agent validation, converted-event provenance, thread routing, concurrent sends, replay, unverified or superseded replies, tool discovery and file-search routing.
