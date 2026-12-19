// Line-framed JSON client for a terminal control endpoint (EV E20 "ordinary RPC framing"): one request
// line carrying `id` and `type`, one response line carrying the same `id`. Every other line is an event.
import { randomUUID } from "node:crypto";

import { BodyEndpointError } from "./errors.mjs";

/** The only commands the voice front may send to the body (plan Scope, "허용 목록"). */
export const ALLOWED_COMMANDS = Object.freeze([
  "get_protocol_info",
  "list_sessions",
  "get_state",
  "get_entries",
  "subscribe",
  "prompt",
  "follow_up",
  "steer",
  "interrupt",
  "set_client_info",
]);
const ALLOWED = new Set(ALLOWED_COMMANDS);

export const REQUEST_TIMEOUT_MS = 5_000;

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {import("node:net").Socket} socket an already authenticated endpoint socket
 * @param {{ timeoutMs?: number }} [options]
 */
export function createClient(socket, options = {}) {
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const pending = new Map();
  const listeners = new Set();
  const sentCommands = [];
  const stats = { malformedLines: 0, unmatchedResponses: 0 };
  let closedBy;
  let buffer = "";

  const settle = (id) => {
    const entry = pending.get(id);
    pending.delete(id);
    clearTimeout(entry.timer);
    return entry;
  };

  const onResponse = (message) => {
    if (typeof message.id !== "string" || !pending.has(message.id)) {
      stats.unmatchedResponses += 1;
      return;
    }
    const entry = settle(message.id);
    if (message.command !== entry.type || typeof message.success !== "boolean") {
      entry.reject(new BodyEndpointError("BODY_ENDPOINT_BAD_RESPONSE", `answer to ${entry.type} names ${String(message.command)}`));
      return;
    }
    if (!message.success) {
      entry.reject(new BodyEndpointError("BODY_ENDPOINT_REFUSED", `${entry.type} refused: ${String(message.error)}`, {
        detail: { command: entry.type, errorCode: message.errorCode, error: message.error, errorData: message.errorData },
      }));
      return;
    }
    const data = message.data ?? {};
    if (!isRecord(data)) {
      entry.reject(new BodyEndpointError("BODY_ENDPOINT_BAD_RESPONSE", `answer to ${entry.type} carries non-object data`));
      return;
    }
    entry.resolve(data);
  };

  const onLine = (line) => {
    if (line.trim() === "") return;
    let message;
    try {
      message = JSON.parse(line);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      stats.malformedLines += 1;
      return;
    }
    if (!isRecord(message)) {
      stats.malformedLines += 1;
      return;
    }
    if (message.type === "response") {
      onResponse(message);
      return;
    }
    for (const listener of listeners) listener(message);
  };

  const onClose = (cause) => {
    closedBy ??= new BodyEndpointError("BODY_ENDPOINT_CLOSED", "endpoint connection closed", cause === undefined ? {} : { cause });
    for (const id of [...pending.keys()]) settle(id).reject(closedBy);
  };

  socket.setEncoding("utf8");
  socket.on("data", (chunk) => {
    buffer += chunk;
    for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      onLine(line);
    }
  });
  socket.on("error", (error) => onClose(error));
  socket.on("close", () => onClose(undefined));

  return {
    sentCommands,
    stats,
    /** @param {(event: Readonly<Record<string, unknown>>) => void} listener */
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /**
     * @param {string} type
     * @param {Readonly<Record<string, unknown>>} [fields]
     * @param {{ timeoutMs?: number }} [requestOptions] overrides the client's timeout for this request only
     * @returns {Promise<Readonly<Record<string, unknown>>>}
     */
    request(type, fields = {}, requestOptions = {}) {
      if (!ALLOWED.has(type)) {
        return Promise.reject(new BodyEndpointError("BODY_ENDPOINT_COMMAND_REFUSED", `${type} is not in the allowlist`, { detail: { command: type } }));
      }
      if (closedBy !== undefined) return Promise.reject(closedBy);
      const id = `voice-${randomUUID()}`;
      const limitMs = requestOptions.timeoutMs ?? timeoutMs;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          settle(id);
          reject(new BodyEndpointError("BODY_ENDPOINT_TIMEOUT", `${type} unanswered after ${limitMs} ms`, { detail: { command: type, timeoutMs: limitMs } }));
        }, limitMs);
        pending.set(id, { type, resolve, reject, timer });
        sentCommands.push(type);
        socket.write(`${JSON.stringify({ ...fields, id, type })}\n`);
      });
    },
    close() {
      socket.destroy();
    },
  };
}
