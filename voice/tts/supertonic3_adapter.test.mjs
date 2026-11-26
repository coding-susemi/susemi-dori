import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { createSupertonic3Adapter } from "./supertonic3_adapter.mjs";

const STATUS = Object.freeze({
  loaded: true,
  device: "cpu",
  usesGpu: false,
  vramAllocatedMb: 0,
  offline: true,
  voiceStyle: "F1",
  voiceStyles: ["F1", "F2", "F3", "F4", "F5"],
});

/**
 * A worker stub that records whether a request arrived before it announced
 * `ready`, so the WSL stdin-drop race is observable without WSL.
 */
function createHandshakeStub({
  readyDelayMs = 0,
  readyPid = 4242,
  silent = false,
  spawnError = null,
  answerCheck = true,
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
    if (request.op === "check" && answerCheck) {
      child.stdout.write(`${JSON.stringify({ id: request.id, type: "done", result: STATUS })}\n`);
    }
  });
  return child;
}

async function createVoiceDir(prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  return { dir, async cleanup() { await rm(dir, { recursive: true, force: true }); } };
}

function createAdapter(dir, options) {
  return createSupertonic3Adapter({
    voiceDir: dir,
    voiceStyle: "F1",
    timeoutMs: 1_000,
    killGraceMs: 5,
    ...options,
  });
}

test("supertonic3 writes no request before the worker ready event (WSL stdin-drop race)", async () => {
  const sandbox = await createVoiceDir("supertonic-pre-ready-");
  const events = [];
  const child = createHandshakeStub({ readyDelayMs: 20, events });
  try {
    const adapter = createAdapter(sandbox.dir, { launch: () => child });
    const status = await adapter.check();
    assert.equal(status.usesGpu, false);
    assert.equal(status.device, "cpu");
    assert.deepEqual(events, ["ready", "request:check"]);
    child.kill();
    await adapter.close();
  } finally {
    await sandbox.cleanup();
  }
});

test("supertonic3 reaps its own relay and rejects TTS_READY_TIMEOUT when ready never arrives", async () => {
  const sandbox = await createVoiceDir("supertonic-no-ready-");
  const events = [];
  const child = createHandshakeStub({ silent: true, events });
  const exited = new Promise((resolveExit) => child.once("exit", () => resolveExit("exited")));
  try {
    const adapter = createAdapter(sandbox.dir, { timeoutMs: 40, launch: () => child });
    await assert.rejects(adapter.check(), (error) => error.code === "TTS_READY_TIMEOUT");
    assert.equal(adapter.running, false, "the failed worker must not stay attached");
    assert.equal(child.stdin.writableEnded, true, "stdin must be closed so the Linux worker sees EOF");
    assert.deepEqual(events, [], "no request may be written before ready");
    const outcome = await Promise.race([
      exited,
      new Promise((resolveTimeout) => {
        const timer = setTimeout(() => resolveTimeout("timeout"), 1_000);
        timer.unref?.();
      }),
    ]);
    assert.equal(outcome, "exited", "the relay must be killed after the grace period");
    await adapter.close();
  } finally {
    await sandbox.cleanup();
  }
});

test("supertonic3 recovers from a spawn error so the next call launches a fresh worker", async () => {
  const sandbox = await createVoiceDir("supertonic-spawn-error-");
  const events = [];
  const spawnError = Object.assign(new Error("spawn wsl.exe ENOENT"), { code: "ENOENT" });
  const launched = [];
  const good = createHandshakeStub({ events });
  try {
    const adapter = createAdapter(sandbox.dir, {
      launch: () => {
        if (launched.length === 0) {
          launched.push("bad");
          return createHandshakeStub({ spawnError, events });
        }
        launched.push("good");
        return good;
      },
    });
    await assert.rejects(adapter.check(), (error) => error.code === "TTS_WORKER_LAUNCH");
    assert.equal(adapter.running, false, "the dead child must be forgotten");
    const status = await adapter.check();
    assert.equal(status.voiceStyle, "F1");
    assert.equal(launched.length, 2);
    assert.deepEqual(events, ["ready", "request:check"]);
    good.kill();
    await adapter.close();
  } finally {
    await sandbox.cleanup();
  }
});
