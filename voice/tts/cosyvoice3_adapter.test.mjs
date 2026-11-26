import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  COSYVOICE3_PYTHON,
  createCosyVoice3Adapter,
  killWorkerInWsl,
} from "./cosyvoice3_adapter.mjs";
import { WSL_DISTRO, toWslPath } from "./fish_client.mjs";

const COSYVOICE3_WORKER_WSL = toWslPath(
  fileURLToPath(new URL("./cosyvoice3_worker.py", import.meta.url)),
);

const MODEL_FILES = [
  "cosyvoice3.yaml",
  "config.json",
  "configuration.json",
  "CosyVoice-BlankEN/config.json",
  "CosyVoice-BlankEN/generation_config.json",
  "CosyVoice-BlankEN/merges.txt",
  "CosyVoice-BlankEN/model.safetensors",
  "CosyVoice-BlankEN/tokenizer_config.json",
  "CosyVoice-BlankEN/vocab.json",
  "campplus.onnx",
  "speech_tokenizer_v3.onnx",
  "flow.pt",
  "hift.pt",
  "llm.pt",
];

function createStubChild({ emitReadyPid = null, respondShutdown = false } = {}) {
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
  if (emitReadyPid !== null) {
    queueMicrotask(() => {
      child.stdout.write(`${JSON.stringify({ id: null, type: "ready", pid: emitReadyPid })}\n`);
    });
  }
  const lines = createInterface({ input: child.stdin });
  lines.on("line", (line) => {
    let req;
    try {
      req = JSON.parse(line);
    } catch {
      return;
    }
    if (req.op === "unload") {
      child.stdout.write(`${JSON.stringify({ id: req.id, type: "done", result: { unloaded: true } })}\n`);
    } else if (req.op === "shutdown" && respondShutdown) {
      child.stdout.write(`${JSON.stringify({ id: req.id, type: "done", result: { shutdown: true } })}\n`);
      queueMicrotask(() => child.kill());
    }
  });
  return child;
}

async function createStubModelTree(root) {
  for (const rel of MODEL_FILES) {
    const full = join(root, rel);
    await mkdir(join(full, ".."), { recursive: true });
    await writeFile(full, "stub");
  }
}

function hasSusemiWsl() {
  try {
    const res = spawnSync("wsl.exe", ["-d", WSL_DISTRO, "--", "true"], {
      windowsHide: true,
      timeout: 5_000,
    });
    return res.status === 0;
  } catch {
    return false;
  }
}

function isWslPidAlive(pid) {
  const res = spawnSync("wsl.exe", ["-d", WSL_DISTRO, "--", "kill", "-0", String(pid)], {
    windowsHide: true,
    timeout: 5_000,
  });
  return res.status === 0;
}

function startRawWslWorker({ modelDir, instanceId, preReadyHang = false }) {
  const args = preReadyHang
    ? [
        "-d",
        WSL_DISTRO,
        "--",
        COSYVOICE3_PYTHON,
        "-c",
        "import signal, time; signal.signal(signal.SIGTERM, lambda *_: exit(0)); time.sleep(60)",
        "--instance",
        instanceId,
      ]
    : [
        "-d",
        WSL_DISTRO,
        "--",
        COSYVOICE3_PYTHON,
        "-B",
        COSYVOICE3_WORKER_WSL,
        "--model-dir",
        toWslPath(modelDir),
        "--device",
        "cpu",
        "--instance",
        instanceId,
      ];
  const child = spawn("wsl.exe", args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const lines = createInterface({ input: child.stdout });
  let reqId = 0;
  const pending = new Map();
  let readyResolve;
  let readyReject;
  const readyPromise = new Promise((res, rej) => {
    readyResolve = res;
    readyReject = rej;
  });
  lines.on("line", (line) => {
    const msg = JSON.parse(line);
    if (msg.id === null) {
      if (msg.type === "ready") readyResolve(msg);
      else if (msg.type === "error") readyReject(new Error(`${msg.code}: ${msg.reason}`));
      return;
    }
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    if (msg.type === "error") entry.reject(new Error(`${msg.code}: ${msg.reason}`));
    else entry.resolve(msg.result);
  });
  child.once("exit", (code) => {
    lines.close();
    readyReject(new Error(`exited ${code}`));
    for (const entry of pending.values()) entry.reject(new Error(`exited ${code}`));
    pending.clear();
  });
  return {
    child,
    ready: readyPromise,
    call(op, payload = {}) {
      const id = ++reqId;
      return new Promise((resolveCall, rejectCall) => {
        pending.set(id, { resolve: resolveCall, reject: rejectCall });
        child.stdin.write(`${JSON.stringify({ id, op, ...payload })}\n`);
      });
    },
    async shutdown(pid) {
      try {
        child.stdin.write('{"op":"shutdown"}\n');
      } catch {
        // Ignore broken pipe during cleanup.
      }
      await new Promise((done) => {
        if (child.exitCode !== null) return done();
        const timer = setTimeout(() => {
          if (pid) killWorkerInWsl(WSL_DISTRO, { pid });
          child.kill();
          done();
        }, 2_000);
        timer.unref?.();
        child.once("close", () => {
          clearTimeout(timer);
          done();
        });
      });
    },
  };
}

test("killWorkerInWsl targets exact pid when known and never invokes broad pkill", () => {
  const calls = [];
  const res = killWorkerInWsl("SusemiVoice-W1", {
    pid: 4321,
    instanceId: "inst-1",
    runSync: (cmd, args) => {
      calls.push([cmd, args]);
      return { status: 0 };
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.killed, true);
  assert.equal(res.method, "pid");
  assert.equal(res.pid, 4321);
  assert.deepEqual(calls, [
    ["wsl.exe", ["-d", "SusemiVoice-W1", "--", "kill", "-TERM", "4321"]],
  ]);
});

test("killWorkerInWsl falls back ONLY to the scoped instance marker when pid is unknown", () => {
  const calls = [];
  const res = killWorkerInWsl("SusemiVoice-W1", {
    pid: null,
    instanceId: "550e8400-e29b-41d4-a716-446655440000",
    runSync: (cmd, args) => {
      calls.push([cmd, args]);
      return { status: 0 };
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.killed, true);
  assert.equal(res.method, "instance_marker");
  assert.deepEqual(calls, [
    [
      "wsl.exe",
      [
        "-d",
        "SusemiVoice-W1",
        "--",
        "pkill",
        "-TERM",
        "-f",
        "(^| )--instance 550e8400-e29b-41d4-a716-446655440000( |$)",
      ],
    ],
  ]);
  const joined = calls[0][1].join(" ");
  assert.doesNotMatch(joined, /cosyvoice3_worker\.py/u);
});

test("killWorkerInWsl fails closed without calling wsl.exe when both pid and marker are missing", () => {
  const calls = [];
  for (const badInput of [
    { pid: null, instanceId: null },
    { pid: 0, instanceId: "" },
    { pid: -1, instanceId: "bad regex.*marker" },
  ]) {
    const res = killWorkerInWsl("SusemiVoice-W1", {
      ...badInput,
      runSync: (cmd, args) => {
        calls.push([cmd, args]);
        return { status: 0 };
      },
    });
    assert.equal(res.ok, false);
    assert.equal(res.killed, false);
    assert.equal(res.method, "fail_closed");
    assert.equal(res.code, "TTS_TERMINATION_UNSCOPED");
  }
  assert.equal(calls.length, 0);
});

test("adapter passes a unique --instance marker and uses it on pre-ready timeout", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cosy-adapter-"));
  try {
    const ref = join(dir, "models", "fish-speech", "reference-owner.wav");
    await mkdir(join(ref, ".."), { recursive: true });
    await writeFile(ref, "stub-ref");

    const launchArgs = [];
    const syncCalls = [];
    const child = createStubChild({ emitReadyPid: null });
    const adapter = createCosyVoice3Adapter({
      voiceDir: dir,
      referenceWav: ref,
      timeoutMs: 30,
      killGraceMs: 5_000,
      launch: (_cmd, args) => {
        launchArgs.push(args);
        return child;
      },
      runSync: (_cmd, args) => {
        syncCalls.push(args);
        return { status: 0 };
      },
      readVram: async () => 1000,
    });

    await assert.rejects(adapter.check(), (err) => err.code === "TTS_READY_TIMEOUT");
    const markerIdx = launchArgs[0].indexOf("--instance");
    assert.notEqual(markerIdx, -1);
    const marker = launchArgs[0][markerIdx + 1];
    assert.match(marker, /^[A-Za-z0-9_-]{8,}$/u);

    assert.equal(adapter.lastTermination.method, "instance_marker");
    assert.equal(adapter.lastTermination.instanceId, marker);
    assert.equal(syncCalls.length, 1);
    assert.deepEqual(syncCalls[0], [
      "-d",
      WSL_DISTRO,
      "--",
      "pkill",
      "-TERM",
      "-f",
      `(^| )--instance ${marker}( |$)`,
    ]);
    child.kill();
    await adapter.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("adapter fails closed on close() when no pid and no instance marker exist", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cosy-failclosed-"));
  try {
    const ref = join(dir, "models", "fish-speech", "reference-owner.wav");
    await mkdir(join(ref, ".."), { recursive: true });
    await writeFile(ref, "stub-ref");

    const launchArgs = [];
    const syncCalls = [];
    const child = createStubChild({ emitReadyPid: null, respondShutdown: false });
    const adapter = createCosyVoice3Adapter({
      voiceDir: dir,
      referenceWav: ref,
      instanceId: null,
      shutdownTimeoutMs: 30,
      timeoutMs: 5_000,
      launch: (_cmd, args) => {
        launchArgs.push(args);
        return child;
      },
      runSync: (_cmd, args) => {
        syncCalls.push(args);
        return { status: 0 };
      },
      readVram: async () => 1000,
    });

    const pendingCheck = adapter.check();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(launchArgs[0].includes("--instance"), false);

    const term = await adapter.close();
    assert.equal(term.ok, false);
    assert.equal(term.killed, false);
    assert.equal(term.method, "fail_closed");
    assert.equal(term.code, "TTS_TERMINATION_UNSCOPED");
    assert.equal(syncCalls.length, 0);
    assert.equal(child.killed, false);
    await assert.rejects(pendingCheck, (err) => err.code === "TTS_WORKER_STOPPED");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test(
  "regression (WSL): sibling worker with a different instance survives unload/close and pre-ready timeout",
  { skip: !hasSusemiWsl() && `${WSL_DISTRO} WSL distro unavailable` },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "cosy-sibling-"));
    let sibling = null;
    let siblingPid = null;
    try {
      const modelDir = join(dir, "models", "cosyvoice", "3-0.5b");
      const ref = join(dir, "models", "fish-speech", "reference-owner.wav");
      await createStubModelTree(modelDir);
      await mkdir(join(ref, ".."), { recursive: true });
      await writeFile(ref, "stub-ref");

      sibling = startRawWslWorker({
        modelDir,
        instanceId: "sibling-keep-alive",
      });
      const sibReady = await sibling.ready;
      siblingPid = sibReady.pid;
      assert.equal(sibReady.instance, "sibling-keep-alive");
      assert.equal(isWslPidAlive(siblingPid), true);

      // Case 1: pre-ready timeout fallback (pid unknown -> scoped --instance marker kill).
      const adapterA = createCosyVoice3Adapter({
        voiceDir: dir,
        referenceWav: ref,
        modelDir,
        timeoutMs: 300,
        launch: (_cmd, args, opts) => {
          const idx = args.indexOf("--instance");
          const marker = args[idx + 1];
          // Launch a hanging Linux Python process bearing only this adapter's --instance marker.
          return spawn(
            "wsl.exe",
            [
              "-d",
              WSL_DISTRO,
              "--",
              COSYVOICE3_PYTHON,
              "-c",
              "import signal, sys, time; signal.signal(signal.SIGTERM, lambda *_: sys.exit(0)); time.sleep(60)",
              "--instance",
              marker,
            ],
            opts,
          );
        },
        readVram: async () => 1000,
      });

      await assert.rejects(adapterA.check(), (err) => err.code === "TTS_READY_TIMEOUT");
      assert.equal(adapterA.lastTermination.method, "instance_marker");
      assert.equal(adapterA.lastTermination.ok, true);
      await adapterA.close();

      // Sibling must still be alive and answer ping.
      assert.equal(isWslPidAlive(siblingPid), true);
      const ping1 = await sibling.call("ping");
      assert.equal(ping1.pong, true);

      // Case 2: worker started via adapter B, terminated via unload() (VRAM not recovered immediately).
      const readings = [1000, 5000, 1000];
      let readIdx = 0;
      const adapterB = createCosyVoice3Adapter({
        voiceDir: dir,
        referenceWav: ref,
        modelDir,
        device: "cpu",
        shutdownTimeoutMs: 250,
        readVram: async () => readings[Math.min(readIdx++, readings.length - 1)],
        launch: (_cmd, args, opts) => {
          const idx = args.indexOf("--instance");
          const marker = args[idx + 1];
          return spawn(
            "wsl.exe",
            [
              "-d",
              WSL_DISTRO,
              "--",
              COSYVOICE3_PYTHON,
              "-c",
              [
                "import json, os, sys",
                "pid = os.getpid()",
                "print(json.dumps({'id': None, 'type': 'ready', 'pid': pid, 'instance': sys.argv[2]}), flush=True)",
                "for line in sys.stdin:",
                "    req = json.loads(line)",
                "    op = req.get('op')",
                "    if op == 'check':",
                "        print(json.dumps({'id': req['id'], 'type': 'done', 'result': {'usesGpu': True, 'offline': True, 'pid': pid}}), flush=True)",
                "    elif op == 'unload':",
                "        print(json.dumps({'id': req['id'], 'type': 'done', 'result': {'unloaded': True}}), flush=True)",
                "    # intentionally ignore 'shutdown' so close() exercises Linux pid kill",
              ].join("\n"),
              "--instance",
              marker,
            ],
            opts,
          );
        },
      });
      const status = await adapterB.check();
      const victimPidFromAdapter = status.pid;
      assert.notEqual(victimPidFromAdapter, siblingPid);
      assert.equal(isWslPidAlive(victimPidFromAdapter), true);

      // Immediate VRAM reading (5000) exceeds baseline (1000) + 1024 -> unload() closes worker.
      const unloadRes = await adapterB.unload();
      assert.equal(unloadRes.terminated, true);
      assert.equal(unloadRes.termination.method, "pid");
      assert.equal(unloadRes.termination.pid, victimPidFromAdapter);
      assert.equal(unloadRes.termination.ok, true);
      assert.equal(isWslPidAlive(victimPidFromAdapter), false);
      await adapterB.close();

      // Sibling must STILL be alive and answering ping!
      assert.equal(isWslPidAlive(siblingPid), true);
      const ping2 = await sibling.call("ping");
      assert.equal(ping2.pong, true);
    } finally {
      if (sibling) await sibling.shutdown(siblingPid);
      await rm(dir, { recursive: true, force: true });
    }
  },
);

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
      child.stdout.write(`${JSON.stringify({
        id: request.id,
        type: "done",
        result: { usesGpu: true, offline: true, pid: readyPid },
      })}\n`);
    }
  });
  return child;
}

async function createRefSandbox(prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  const ref = join(dir, "models", "fish-speech", "reference-owner.wav");
  await mkdir(join(ref, ".."), { recursive: true });
  await writeFile(ref, "stub-ref");
  return {
    dir,
    ref,
    async cleanup() {
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test("adapter writes no request before the worker ready event (WSL stdin-drop race)", async () => {
  const sandbox = await createRefSandbox("cosy-pre-ready-");
  const events = [];
  const child = createHandshakeStub({ readyDelayMs: 20, events });
  try {
    const adapter = createCosyVoice3Adapter({
      voiceDir: sandbox.dir,
      referenceWav: sandbox.ref,
      timeoutMs: 1_000,
      launch: () => child,
      runSync: () => ({ status: 0 }),
      readVram: async () => 1000,
    });
    const status = await adapter.check();
    assert.equal(status.usesGpu, true);
    assert.deepEqual(events, ["ready", "request:check"]);
    child.kill();
    await adapter.close();
  } finally {
    await sandbox.cleanup();
  }
});

test("adapter reaps its own worker and rejects TTS_READY_TIMEOUT when ready never arrives", async () => {
  const sandbox = await createRefSandbox("cosy-no-ready-");
  const events = [];
  const child = createHandshakeStub({ silent: true, events });
  const syncCalls = [];
  try {
    const adapter = createCosyVoice3Adapter({
      voiceDir: sandbox.dir,
      referenceWav: sandbox.ref,
      timeoutMs: 40,
      killGraceMs: 5,
      launch: () => child,
      runSync: (_cmd, args) => {
        syncCalls.push(args);
        return { status: 0 };
      },
      readVram: async () => 1000,
    });
    await assert.rejects(adapter.check(), (error) => error.code === "TTS_READY_TIMEOUT");
    assert.equal(adapter.running, false);
    assert.equal(adapter.lastTermination.method, "instance_marker");
    assert.equal(syncCalls.length, 1);
    assert.deepEqual(events, [], "no request may be written before ready");
    await adapter.close();
  } finally {
    await sandbox.cleanup();
  }
});

test("adapter recovers from a spawn error so the next call launches a fresh worker", async () => {
  const sandbox = await createRefSandbox("cosy-spawn-error-");
  const events = [];
  const spawnError = Object.assign(new Error("spawn wsl.exe ENOENT"), { code: "ENOENT" });
  const launched = [];
  const good = createHandshakeStub({ events });
  try {
    const adapter = createCosyVoice3Adapter({
      voiceDir: sandbox.dir,
      referenceWav: sandbox.ref,
      timeoutMs: 1_000,
      launch: () => {
        if (launched.length === 0) {
          launched.push("bad");
          return createHandshakeStub({ spawnError, events });
        }
        launched.push("good");
        return good;
      },
      runSync: () => ({ status: 0 }),
      readVram: async () => 1000,
    });
    await assert.rejects(adapter.check(), (error) => error.code === "TTS_WORKER_LAUNCH");
    assert.equal(adapter.running, false);
    const status = await adapter.check();
    assert.equal(status.usesGpu, true);
    assert.equal(launched.length, 2);
    assert.deepEqual(events, ["ready", "request:check"]);
    good.kill();
    await adapter.close();
  } finally {
    await sandbox.cleanup();
  }
});
