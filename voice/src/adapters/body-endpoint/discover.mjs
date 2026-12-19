// Finds the body's terminal control endpoint: reads `<agentDir>/rpc-host-daemon/*/endpoint.json`, keeps
// `endpoint_kind: "tui"`, asks each one `get_state` and returns the one holding the body session
// (`sessionId` equal, or the id inside the `sessionFile` name; EV E36, E36b). Only `get_state` is sent.
import { readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";

import { createClient } from "./client.mjs";
import { connectEndpoint } from "./connect.mjs";
import { BodyEndpointError } from "./errors.mjs";

function reasonOf(error) {
  return error instanceof Error ? error.message : String(error);
}

function holdsSession(state, bodySession) {
  if (state.sessionId === bodySession) return true;
  return typeof state.sessionFile === "string" && basename(state.sessionFile).includes(bodySession);
}

async function readRecord(file) {
  let parsed;
  try {
    parsed = JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if (error instanceof SyntaxError || (error instanceof Error && "code" in error)) return { ok: false, reason: reasonOf(error) };
    throw error;
  }
  return { ok: true, record: parsed };
}

/**
 * @param {{ bodySession: string, agentDir: string, connect?: (socketPath: string) => Promise<import("node:net").Socket>, timeoutMs?: number }} request
 */
export async function discoverBodyEndpoint(request) {
  const { bodySession, agentDir } = request;
  const connect = request.connect ?? ((socketPath) => connectEndpoint(socketPath));
  if (typeof bodySession !== "string" || bodySession.trim() === "") {
    throw new BodyEndpointError("BODY_ENDPOINT_BAD_ARGUMENT", "bodySession must be a non-empty session id");
  }
  const root = join(agentDir, "rpc-host-daemon");
  const dirs = (await readdir(root, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  const attempts = [];
  for (const registryDir of dirs) {
    const loaded = await readRecord(join(root, registryDir, "endpoint.json"));
    if (!loaded.ok) {
      attempts.push({ registryDir, outcome: "bad_record", reason: loaded.reason, commandsSent: [] });
      continue;
    }
    const { record } = loaded;
    if (typeof record !== "object" || record === null || record.endpoint_kind !== "tui" || typeof record.socket !== "string") {
      attempts.push({ registryDir, outcome: "not_tui", commandsSent: [] });
      continue;
    }
    const socketName = basename(record.socket);
    let socket;
    try {
      socket = await connect(record.socket);
    } catch (error) {
      attempts.push({ registryDir, socket: socketName, outcome: "connect_failed", reason: reasonOf(error), commandsSent: [] });
      continue;
    }
    const client = createClient(socket, request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs });
    let state;
    try {
      state = await client.request("get_state");
    } catch (error) {
      if (!(error instanceof BodyEndpointError)) throw error;
      attempts.push({ registryDir, socket: socketName, outcome: "request_failed", reason: error.code, commandsSent: [...client.sentCommands] });
      client.close();
      continue;
    }
    if (holdsSession(state, bodySession)) {
      attempts.push({ registryDir, socket: socketName, outcome: "matched", commandsSent: [...client.sentCommands] });
      return { client, endpoint: { registryDir, socket: record.socket }, state, attempts };
    }
    attempts.push({ registryDir, socket: socketName, outcome: "other_session", commandsSent: [...client.sentCommands] });
    client.close();
  }
  throw new BodyEndpointError("BODY_ENDPOINT_NOT_FOUND", `no tui endpoint holds session ${bodySession}`, { detail: { bodySession, attempts } });
}
