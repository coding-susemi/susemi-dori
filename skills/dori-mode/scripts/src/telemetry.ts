import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import { currentPane, terminalBackend } from "./backend.ts";
import type { FlowDeps } from "./done-flow.ts";
import type { SweepAct } from "./freshness.ts";
import type { Lane } from "./registry.ts";
import { sessionDirFor } from "./session-id.ts";

const MiB = 1024 * 1024;
const pressure = (lane: string, bytes: number, handoff = false): SweepAct[] => {
  if (!Number.isSafeInteger(bytes) || bytes < 0 || (!handoff && bytes < 20 * MiB)) return [];
  const level = handoff || bytes >= 25 * MiB ? "ROTATION_PENDING" : "PRESSURE_WARN";
  return [{ kind: "session-pressure", lane, detail: `${level} ${bytes} bytes${handoff ? " (handoff)" : ""}` }];
};

export const collectTelemetry = async ({ config, run }: FlowDeps, lanes: readonly Lane[]) => {
  const acts: SweepAct[] = [];
  const finished = new Set<string>();
  const backend = terminalBackend(run);
  if (backend.name === "doriterm") {
    try {
      for (const pane of await backend.listAll()) {
        if (!pane.finished) continue;
        finished.add(pane.pane_id);
        const code = pane.exitCode;
        if (!code || !Number.isInteger(code) || code < -2147483648 || code > 4294967295) continue;
        const hex = `0x${(code >>> 0).toString(16).toUpperCase().padStart(8, "0")}`;
        const lane = lanes.find(l => l.pane === pane.pane_id && (!l.paneCreatedMs || l.paneCreatedMs === pane.paneCreatedMs));
        acts.push({ kind: "crash-exit", lane: lane?.key ?? pane.pane_id,
          detail: hex === "0xC0000374" ? `HEAP_CRASH_RECOVERABLE:${hex}` : `EXIT:${hex}` });
      }
    } catch (error) {
      acts.push({ kind: "warning", lane: "hc", detail: error instanceof Error ? error.message : String(error) });
    }
  }
  const body = lanes.find(l => l.pane === "t8s");
  let file = config.t8sSessionFile ?? (currentPane() === "t8s" ? process.env.PI_SESSION_FILE : undefined);
  if (!file && body?.cwd && body.session) {
    const dir = sessionDirFor(config.sessionsDir, body.cwd);
    const name = existsSync(dir) && readdirSync(dir).find(n => n.endsWith(`_${body.session}.jsonl`));
    if (name) file = join(dir, name);
  }
  const size = file && statSync(file, { throwIfNoEntry: false })?.size;
  if (size) acts.push(...pressure("t8s", size));
  const dir = config.rotationHandoffDir ?? join(config.goalStoreDir, "..", "..", "state", "rotation-handoff");
  if (existsSync(dir)) {
    for (const name of readdirSync(dir).filter(n => n.endsWith(".json"))) {
      try {
        const item: unknown = await Bun.file(join(dir, name)).json();
        if (item && typeof item === "object" && "sessionId" in item && typeof item.sessionId === "string" &&
            "bytes" in item && typeof item.bytes === "number")
          acts.push(...pressure(lanes.find(l => l.session === item.sessionId)?.key ?? item.sessionId, item.bytes, true));
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        acts.push({ kind: "warning", lane: "rotation-handoff", detail: `unreadable ${name}` });
      }
    }
  }
  return { acts, finished };
};
