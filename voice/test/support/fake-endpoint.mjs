// Contract fake of a terminal control endpoint (label: contract-fake). It speaks the line framing of
// EV E20 (one LF-terminated JSON object per request, one response carrying its id), the response and
// refusal shapes of EV E25, and `session_control_event` feed lines (EV E27b, E37). It never performs
// the secret handshake: tests inject a plain connect function instead of the SDK one.
import { randomUUID } from "node:crypto";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function fakeEndpointPath() {
  return process.platform === "win32"
    ? `\\\\.\\pipe\\voice-fake-endpoint-${randomUUID()}`
    : join(tmpdir(), `voice-fake-endpoint-${randomUUID()}.sock`);
}

export function success(command, data) {
  return { id: command.id, type: "response", command: command.type, success: true, ...(data === undefined ? {} : { data }) };
}

export function refusal(command, code, reason, action) {
  return {
    id: command.id,
    type: "response",
    command: command.type,
    success: false,
    error: `${code}: ${reason}`,
    errorCode: code,
    errorData: { reason, action },
  };
}

export function feedEvent(seq, kind, data) {
  return { type: "session_control_event", seq, kind, data };
}

/** Plain connect used in place of the SDK connect function. */
export function connectPlain(path) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    socket.once("connect", () => {
      socket.off("error", reject);
      resolve(socket);
    });
    socket.once("error", reject);
  });
}

/**
 * Starts a fake endpoint. `handlers[type]` is called with `(command, peer)` and returns the response
 * object to write, or `null` to stay silent; `peer.send` writes any object, `peer.sendRaw` any text.
 * A command with no handler is answered `unsupported`, as the real endpoint does.
 */
export async function startFakeEndpoint(handlers) {
  const path = fakeEndpointPath();
  const received = [];
  const peers = new Set();
  const server = createServer((socket) => {
    const peer = {
      send: (value) => socket.write(`${JSON.stringify(value)}\n`),
      sendRaw: (text) => socket.write(text),
      drop: () => socket.destroy(),
    };
    peers.add(peer);
    socket.on("close", () => peers.delete(peer));
    socket.on("error", () => peers.delete(peer));
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk;
      for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        const command = JSON.parse(line);
        received.push(command);
        const handler = handlers[command.type];
        const answer = handler === undefined
          ? { id: command.id, type: "response", command: command.type, success: false, error: "unsupported" }
          : handler(command, peer);
        if (answer !== null) peer.send(answer);
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => {
      server.off("error", reject);
      resolve();
    });
  });
  return {
    path,
    received,
    emit: (value) => {
      for (const peer of peers) peer.send(value);
    },
    dropClients: () => {
      for (const peer of peers) peer.drop();
    },
    close: () => new Promise((resolve) => {
      server.close(() => resolve());
      for (const peer of peers) peer.drop();
    }),
  };
}
