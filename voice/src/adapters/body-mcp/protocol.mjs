import { createInterface } from "node:readline";
import { hasSecret, outputHasSecret } from "./speakable.mjs";

export const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

export class RpcError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

function safeId(id) {
  return Number.isInteger(id) || (typeof id === "string" && /^[A-Za-z0-9._:-]{1,31}$/.test(id) && !hasSecret(id));
}

const failed = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });

export function serveStdio({ input, output, server }) {
  const reader = createInterface({ input, crlfDelay: Infinity });
  const pending = new Set();
  let closing;

  function send(answer) {
    const bytes = Buffer.from(`${JSON.stringify(answer)}\n`, "utf8");
    if (!outputHasSecret(bytes)) { output.write(bytes); return; }
    server.auditProtocol("STDOUT_SECRET_BLOCKED");
    const replacement = failed(answer.id, -32000, "RESPONSE_REDACTED_FOR_SECRET_HYGIENE");
    output.write(Buffer.from(`${JSON.stringify(replacement)}\n`, "utf8"));
  }

  async function handle(line) {
    let request;
    try { request = JSON.parse(line); }
    catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      send(failed(null, -32700, "Parse error"));
      return;
    }
    const hasId = isRecord(request) && Object.hasOwn(request, "id");
    if (hasId && !safeId(request.id)) {
      server.auditProtocol("INVALID_REQUEST_ID_REDACTED");
      send(failed(null, -32600, "INVALID_REQUEST_ID_REDACTED"));
      return;
    }
    if (!isRecord(request) || request.jsonrpc !== "2.0" || typeof request.method !== "string") {
      send(failed(hasId ? request.id : null, -32600, "Invalid Request"));
      return;
    }
    if (!hasId || request.method.startsWith("notifications/")) return;
    try {
      const result = await server.dispatch(request.method, request.params, request.id);
      send({ jsonrpc: "2.0", id: request.id, result });
    } catch (error) {
      if (error instanceof RpcError) send(failed(request.id, error.code, error.message));
      else send(failed(request.id, -32603, "Internal error"));
    }
  }

  const stop = () => {
    closing ??= (async () => {
      reader.close();
      input.pause();
      await server.close();
      await Promise.all(pending);
    })();
    return closing;
  };
  const done = new Promise((resolve, reject) => {
    reader.on("line", (line) => {
      const work = handle(line);
      pending.add(work);
      work.then(() => pending.delete(work), (error) => { pending.delete(work); reject(error); });
    });
    reader.once("close", () => {
      // Defer until stop's promise has been assigned on signal-driven close.
      queueMicrotask(() => stop().then(resolve, reject));
    });
    reader.once("error", reject);
    output.once("error", reject);
  });
  return { done, stop };
}
