import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { FishWorker } from "./fish_client.mjs";

/**
 * A worker stub that records whether a request arrived before it announced
 * `ready`, so the WSL stdin-drop race is observable without WSL.
 */
function createHandshakeStub({
  readyDelayMs = 0,
  readyPid = 4242,
  silent = false,
  spawnError = null,
  answerPing = true,
  events = [],
} = {}) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    if (child.exitCode === null) {
      child.exitCode = 0;
      child.emit("exit", 0);
      child.emit("close", 0);
    }
    return true;
  };
  if (spawnError) {
    queueMicrotask(() => child.emit("error", spawnError));
  } else if (!silent) {
    const announce = () => {
      events.push("ready");
      child.stdout.write(`${JSON.stringify({ id: null, type: "ready", pid: readyPid })}\n`);
    };
    if (readyDelayMs > 0) setTimeout(announce, readyDelayMs);
    else queueMicrotask(announce);
  }
  const lines = createInterface({ input: child.stdin });
  lines.on("line", (line) => {
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      return;
    }
    events.push(`request:${request.op}`);
    if (request.op === "ping" && answerPing) {
      child.stdout.write(`${JSON.stringify({ id: request.id, type: "done", result: { pong: true } })}\n`);
    }
  });
  return child;
}

function createWorker(options) {
  return new FishWorker({
    modelDir: join(tmpdir(), "fish-worker-stub-model"),
    timeoutMs: 1_000,
    ...options,
  });
}

test("fish worker writes no request before the worker ready event (WSL stdin-drop race)", async () => {
  const events = [];
  const child = createHandshakeStub({ readyDelayMs: 20, events });
  const worker = createWorker({ spawnFn: () => child });
  const result = await worker.call("ping");
  assert.deepEqual(result, { pong: true });
  assert.deepEqual(events, ["ready", "request:ping"]);
  worker.stop();
  assert.equal(child.killed, true);
});

test("fish worker reaps the worker on TTS_READY_TIMEOUT instead of leaking it", async () => {
  const events = [];
  const child = createHandshakeStub({ silent: true, events });
  const worker = createWorker({ spawnFn: () => child, timeoutMs: 40 });
  await assert.rejects(worker.call("ping"), (error) => error.code === "TTS_READY_TIMEOUT");
  assert.equal(worker.running, false, "the failed worker must not stay attached");
  assert.equal(child.killed, true, "the relay must be killed on a failed handshake");
  assert.deepEqual(events, [], "no request may be written before ready");
});

test("fish worker recovers from a spawn error so the next call launches a fresh worker", async () => {
  const events = [];
  const spawnError = Object.assign(new Error("spawn wsl.exe ENOENT"), { code: "ENOENT" });
  const launched = [];
  const good = createHandshakeStub({ events });
  const worker = createWorker({
    spawnFn: () => {
      if (launched.length === 0) {
        launched.push("bad");
        return createHandshakeStub({ spawnError, events });
      }
      launched.push("good");
      return good;
    },
  });
  await assert.rejects(worker.call("ping"), (error) => error.code === "TTS_WORKER_LAUNCH");
  assert.equal(worker.running, false, "the dead child must be forgotten");
  const result = await worker.call("ping");
  assert.deepEqual(result, { pong: true });
  assert.equal(launched.length, 2);
  assert.deepEqual(events, ["ready", "request:ping"]);
  worker.stop();
});
