// Shared fixtures for the bridge contract tests: a fake registry record, transcript entry builders,
// and the body state a fake endpoint answers. Nothing here touches the real body.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const BODY = "01a1aaaf-79d5-776f-89f8-f42e66fec8cb";

export function stateData(overrides) {
  return {
    sessionId: BODY,
    sessionFile: `C:/sessions/x_${BODY}.jsonl`,
    isStreaming: false,
    paused: false,
    turn_epoch: 7,
    compacting: false,
    editor_has_draft: false,
    ...overrides,
  };
}

/** A temp agent dir holding one tui endpoint record; `remove` is the matching cleanup. */
export async function registry(socketPath) {
  const agentDir = await mkdtemp(join(tmpdir(), "voice-bridge-agent-"));
  const dir = join(agentDir, "rpc-host-daemon", "a");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "endpoint.json"), JSON.stringify({ endpoint_kind: "tui", socket: socketPath }));
  return { agentDir, remove: () => rm(agentDir, { recursive: true, force: true }) };
}

export function admission(clientMessageId, turnId) {
  return { type: "custom", customType: "rpc_client_message_admission", id: "d1", data: { clientMessageId, turnId, state: "completed" } };
}

export function message(id, role, content, extra = {}) {
  return { type: "message", id, message: { role, content, ...extra } };
}
