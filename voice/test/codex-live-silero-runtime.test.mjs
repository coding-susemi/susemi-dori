// allow: SIZE_OK — single Todo 9 test file covering fake-worker wire contract, real Python worker subprocess contracts, timeout orphan proof, and conditional ONNX smoke.
// Contract tests for the optional fail-open CPU Silero VAD v5 runtime (plan Todo 9).
// Exercises wire-level fake workers, real silero-vad-worker.py subprocesses (py_compile,
// network audit hook, model_missing, onnxruntime_missing, schema_mismatch, v5 tensor/state
// contract, malformed payloads, EOF exit, real-process timeout kill & 0-orphan proof),
// neural-vad integration, and a conditional real silero_vad.onnx CPU smoke test.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createNeuralVad } from "../src/core/neural-vad.mjs";
import { FRAME_BYTES } from "../src/core/pcm.mjs";
import {
  DEFAULT_SCORE_TIMEOUT_MS,
  DEFAULT_STARTUP_TIMEOUT_MS,
  SILERO_SECRET_ENV_KEYS,
  SILERO_V5_INPUT_SAMPLES,
  createSileroVadScorer,
  resolveDefaultSileroModelPath,
  resolveVadPythonPath,
} from "../src/adapters/codex-live/silero-vad-runtime.mjs";

const VOICE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WORKER_SCRIPT = join(VOICE_ROOT, "src", "adapters", "codex-live", "silero-vad-worker.py");
const MODEL_PATH = resolveDefaultSileroModelPath();
const VENV_PYTHON = resolveVadPythonPath({ env: { TALK_VAD_PYTHON: "", TALK_WEBRTC_PYTHON: "" } });
const HAS_VENV_PYTHON = existsSync(VENV_PYTHON);
const tempDirs = [];
const trackedPids = new Set();

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function isPidAlive(pid) {
  if (typeof pid !== "number" || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error && error.code === "ESRCH") return false;
    return error?.code === "EPERM";
  }
}

function makeChunk(fillValue = 0.25) {
  const arr = new Float32Array(SILERO_V5_INPUT_SAMPLES);
  arr.fill(fillValue);
  return arr;
}

function createFakeProcess({ onRequest, emitOnStart = { type: "ready" }, hangStartup = false } = {}) {
  const child = new EventEmitter();
  child.pid = 424242;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.killSignals = [];
  let closed = false;
  let lineBuf = "";

  const emitLine = (obj) => {
    if (!closed) child.stdout.write(`${JSON.stringify(obj)}\n`);
  };
  const finish = (code = 0, signal = null) => {
    if (closed) return;
    closed = true;
    child.stdout.end();
    child.stderr.end();
    child.emit("exit", code, signal);
    child.emit("close", code, signal);
  };
  child.kill = (signal = "SIGTERM") => {
    child.killed = true;
    child.killSignals.push(signal);
    queueMicrotask(() => finish(null, signal));
    return true;
  };
  child.stdin.on("data", (chunk) => {
    lineBuf += chunk.toString("utf8");
    for (let nl = lineBuf.indexOf("\n"); nl !== -1; nl = lineBuf.indexOf("\n")) {
      const line = lineBuf.slice(0, nl).trim();
      lineBuf = lineBuf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (onRequest) onRequest(msg, emitLine, finish);
      else if (msg.op === "close") {
        emitLine({ id: msg.id, type: "result", closed: true });
        queueMicrotask(() => finish(0, null));
      }
    }
  });
  if (!hangStartup && emitOnStart !== null) {
    queueMicrotask(() => {
      if (typeof emitOnStart === "string") child.stdout.write(`${emitOnStart}\n`);
      else emitLine(emitOnStart);
    });
  }
  return { child, emitLine, finish };
}

function probeRealOnnxRuntime(pythonPath) {
  if (!existsSync(pythonPath)) return false;
  const res = spawnSync(pythonPath, ["-c", "import onnxruntime"], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 10_000,
  });
  return res.status === 0;
}

after(() => {
  for (const pid of trackedPids) {
    if (isPidAlive(pid)) {
      try { process.kill(pid, "SIGKILL"); } catch (error) { if (error?.code !== "ESRCH") throw error; }
    }
  }
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("silero-vad-runtime python resolution and defaults", () => {
  it("resolves python in exact precedence order: explicit -> TALK_VAD_PYTHON -> TALK_WEBRTC_PYTHON -> .venv-webrtc", () => {
    const cases = [
      {
        label: "explicit wins over env",
        input: { python: "/explicit/python", env: { TALK_VAD_PYTHON: "/vad/py", TALK_WEBRTC_PYTHON: "/rtc/py" } },
        expected: "/explicit/python",
      },
      {
        label: "TALK_VAD_PYTHON wins over TALK_WEBRTC_PYTHON",
        input: { env: { TALK_VAD_PYTHON: "/vad/py", TALK_WEBRTC_PYTHON: "/rtc/py" } },
        expected: "/vad/py",
      },
      {
        label: "TALK_WEBRTC_PYTHON used when TALK_VAD_PYTHON empty",
        input: { env: { TALK_VAD_PYTHON: "  ", TALK_WEBRTC_PYTHON: "/rtc/py" } },
        expected: "/rtc/py",
      },
      {
        label: "falls back to .venv-webrtc when overrides absent",
        input: { env: { TALK_VAD_PYTHON: "", TALK_WEBRTC_PYTHON: "" } },
        expected: VENV_PYTHON,
      },
    ];
    for (const row of cases) {
      assert.equal(resolveVadPythonPath(row.input), row.expected, row.label);
    }
    assert.equal(DEFAULT_STARTUP_TIMEOUT_MS, 5_000);
    assert.equal(DEFAULT_SCORE_TIMEOUT_MS, 120);
  });
});

describe("silero-vad-runtime wire contract and fail-open behavior", () => {
  it("strips SECRET_ENV_KEYS, spawns shell:false + windowsHide:true, serves 5 score()+reset(), and closes cleanly", async () => {
    let capturedSpawn = null;
    let stateCounter = 0;
    const seenSamples = [];
    const poisonedEnv = { SAFE_MARKER: "kept-ok" };
    for (const key of SILERO_SECRET_ENV_KEYS) poisonedEnv[key] = `secret-${key}`;

    const scorer = await createSileroVadScorer({
      python: "/fake/python",
      modelPath: "/fake/silero_vad.onnx",
      env: poisonedEnv,
      spawnFn: (cmd, args, opts) => {
        capturedSpawn = { cmd, args, opts };
        const { child } = createFakeProcess({
          onRequest: (msg, emit, finish) => {
            if (msg.op === "score") {
              const raw = Buffer.from(msg.pcm_b64, "base64");
              assert.equal(raw.byteLength, SILERO_V5_INPUT_SAMPLES * 4);
              const firstFloat = raw.readFloatLE(0);
              seenSamples.push(firstFloat);
              stateCounter += 1;
              emit({ id: msg.id, type: "result", probability: Number((stateCounter * 0.1).toFixed(2)) });
            } else if (msg.op === "reset") {
              stateCounter = 0;
              emit({ id: msg.id, type: "result", reset: true });
            } else if (msg.op === "close") {
              emit({ id: msg.id, type: "result", closed: true });
              queueMicrotask(() => finish(0, null));
            }
          },
        });
        return child;
      },
    });

    assert.equal(scorer.ready, true);
    assert.equal(scorer.reason, null);
    assert.equal(capturedSpawn.cmd, "/fake/python");
    assert.equal(capturedSpawn.opts.shell, false);
    assert.equal(capturedSpawn.opts.windowsHide, true);
    assert.equal(capturedSpawn.opts.env.SAFE_MARKER, "kept-ok");
    for (const key of SILERO_SECRET_ENV_KEYS) {
      assert.equal(key in capturedSpawn.opts.env, false, `${key} must be stripped from child env`);
    }

    const probs = [];
    for (let i = 1; i <= 5; i += 1) {
      probs.push(await scorer.score(makeChunk(i * 0.1)));
    }
    assert.deepEqual(probs, [0.1, 0.2, 0.3, 0.4, 0.5]);
    assert.equal(seenSamples.length, 5);
    assert.ok(Math.abs(seenSamples[4] - 0.5) < 1e-5);

    assert.equal(await scorer.reset(), true);
    assert.equal(await scorer.score(makeChunk(0.2)), 0.1);

    const closed = await scorer.close();
    assert.equal(closed.closed, true);
    assert.equal(closed.observedExit, true);
    assert.equal(scorer.ready, false);
    assert.equal(await scorer.score(makeChunk(0.2)), undefined);
    assert.equal(await scorer.reset(), false);
  });

  it("fails open with exact unavailable reasons on startup handshake failures without throwing", async () => {
    const cases = [
      { label: "onnxruntime_missing", emitOnStart: { type: "unavailable", reason: "onnxruntime_missing" }, expected: "onnxruntime_missing" },
      { label: "model_missing", emitOnStart: { type: "unavailable", reason: "model_missing" }, expected: "model_missing" },
      { label: "schema_mismatch", emitOnStart: { type: "unavailable", reason: "schema_mismatch" }, expected: "schema_mismatch" },
      { label: "malformed json", emitOnStart: "not-json{", expected: "protocol_error" },
      { label: "startup hang", hangStartup: true, expected: "startup_timeout" },
    ];
    for (const row of cases) {
      let proc;
      const scorer = await createSileroVadScorer({
        python: "/fake/python",
        startupTimeoutMs: 40,
        spawnFn: () => {
          proc = createFakeProcess({ emitOnStart: row.emitOnStart ?? null, hangStartup: Boolean(row.hangStartup) });
          return proc.child;
        },
      });
      assert.equal(scorer.ready, false, row.label);
      assert.equal(scorer.reason, row.expected, row.label);
      assert.equal(await scorer.score(makeChunk()), undefined, row.label);
      assert.equal(await scorer.reset(), false, row.label);
      if (row.hangStartup) assert.equal(proc.child.killed, true, "hung startup must kill child");
    }
  });

  it("fails open on missing python path, invalid_input, mid-op child crash, and integrates cleanly with createNeuralVad", async () => {
    const missing = await createSileroVadScorer({
      python: join(VOICE_ROOT, "__nonexistent_python_binary__"),
    });
    assert.equal(missing.ready, false);
    assert.equal(missing.reason, "python_missing");

    const vadDegraded = createNeuralVad({ config: { enabled: true }, scorer: missing });
    assert.equal(vadDegraded.snapshot(0).available, false);
    assert.equal(vadDegraded.snapshot(0).degradedReason, "python_missing");
    await vadDegraded.close();

    // Invalid input length triggers fail-open without crash
    const scorerBadInput = await createSileroVadScorer({
      python: "/fake/python",
      spawnFn: () => createFakeProcess({}).child,
    });
    assert.equal(scorerBadInput.ready, true);
    assert.equal(await scorerBadInput.score(new Float32Array(10)), undefined);
    assert.equal(scorerBadInput.ready, false);
    assert.equal(scorerBadInput.reason, "invalid_input");

    // Mid-operation worker exit settles pending score() to undefined without wedging
    let finishChild;
    const scorerCrash = await createSileroVadScorer({
      python: "/fake/python",
      spawnFn: () => {
        const proc = createFakeProcess({
          onRequest: (_msg, _emit, finish) => {
            finishChild = finish;
            queueMicrotask(() => finish(1, null));
          },
        });
        return proc.child;
      },
    });
    assert.equal(await scorerCrash.score(makeChunk()), undefined);
    assert.equal(typeof finishChild, "function");
    assert.equal(scorerCrash.ready, false);
    assert.equal(scorerCrash.reason, "worker_exited");
    assert.equal(await scorerCrash.score(makeChunk()), undefined);

    // Ready scorer integrates with createNeuralVad framing + scoring
    const liveScorer = await createSileroVadScorer({
      python: "/fake/python",
      spawnFn: () => createFakeProcess({
        onRequest: (msg, emit, finish) => {
          if (msg.op === "score") emit({ id: msg.id, type: "result", probability: 0.91 });
          else if (msg.op === "close") { emit({ id: msg.id, type: "result", closed: true }); queueMicrotask(() => finish(0, null)); }
        },
      }).child,
    });
    const vadLive = createNeuralVad({ config: { enabled: true }, scorer: liveScorer });
    const silent48 = Buffer.alloc(FRAME_BYTES);
    vadLive.pushFrame(silent48, 0);
    vadLive.pushFrame(silent48, 20);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    const snap = vadLive.snapshot(40);
    assert.equal(snap.available, true);
    assert.equal(snap.speaking, true);
    assert.equal(snap.probability, 0.91);
    await vadLive.close();
    assert.equal(liveScorer.ready, false);
  });
});

describe("real silero-vad-worker.py subprocess contracts", { skip: !HAS_VENV_PYTHON }, () => {
  it("passes py_compile and blocks socket/urllib/http audit events before ONNX import", () => {
    const compiled = spawnSync(VENV_PYTHON, ["-m", "py_compile", WORKER_SCRIPT], {
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(compiled.status, 0, compiled.stderr);

    const probeCode = [
      "import importlib.util, socket, urllib.request",
      `spec = importlib.util.spec_from_file_location('silero_vad_worker', ${JSON.stringify(WORKER_SCRIPT)})`,
      "mod = importlib.util.module_from_spec(spec)",
      "spec.loader.exec_module(mod)",
      "blocked = []",
      "for label, fn in [('socket', lambda: socket.socket()), ('getaddrinfo', lambda: socket.getaddrinfo('localhost', 80)), ('urllib', lambda: urllib.request.urlopen('http://127.0.0.1:1'))]:",
      "    try:",
      "        fn()",
      "    except mod.NetworkForbiddenError as err:",
      "        blocked.append((label, err.event))",
      "print(len(blocked), blocked)",
      "assert len(blocked) == 3, blocked",
    ].join("\n");
    const probed = spawnSync(VENV_PYTHON, ["-c", probeCode], {
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(probed.status, 0, probed.stderr || probed.stdout);
  });

  it("reports model_missing on absent model and onnxruntime_missing when onnxruntime is absent", async () => {
    const missingModel = join(makeTempDir("silero-nomodel-"), "absent.onnx");
    const scorerMissing = await createSileroVadScorer({
      python: VENV_PYTHON,
      modelPath: missingModel,
      startupTimeoutMs: 5_000,
    });
    assert.equal(scorerMissing.ready, false);
    assert.equal(scorerMissing.reason, "model_missing");

    if (!probeRealOnnxRuntime(VENV_PYTHON)) {
      const scorerNoOrt = await createSileroVadScorer({
        python: VENV_PYTHON,
        modelPath: MODEL_PATH,
        startupTimeoutMs: 5_000,
      });
      assert.equal(scorerNoOrt.ready, false);
      assert.equal(scorerNoOrt.reason, "onnxruntime_missing");
    }
  });

  it("validates v5 schema, CPU 1-thread options, state [2,1,128], sr=16000, reset, malformed payloads, and EOF exit on real worker", async () => {
    const fakePkgDir = makeTempDir("silero-fake-ort-");
    const dummyModel = join(fakePkgDir, "dummy.onnx");
    writeFileSync(dummyModel, Buffer.from("fake-onnx-bytes"));
    writeFileSync(
      join(fakePkgDir, "onnxruntime.py"),
      [
        "import os, numpy as np",
        "class Node:",
        "    def __init__(self, name, shape): self.name, self.shape = name, shape",
        "class SessionOptions:",
        "    def __init__(self): self.intra_op_num_threads = 0; self.inter_op_num_threads = 0",
        "class InferenceSession:",
        "    def __init__(self, path, sess_options=None, providers=None):",
        "        assert providers == ['CPUExecutionProvider'], providers",
        "        assert sess_options.intra_op_num_threads == 1",
        "        assert sess_options.inter_op_num_threads == 1",
        "        self._mode = os.environ.get('FAKE_ORT_MODE', 'v5')",
        "    def get_inputs(self):",
        "        if self._mode == 'v4': return [Node('input', [1, 576]), Node('h', [2, 1, 64]), Node('c', [2, 1, 64]), Node('sr', [])]",
        "        return [Node('input', [None, None]), Node('state', [2, None, 128]), Node('sr', [])]",
        "    def get_outputs(self):",
        "        if self._mode == 'v4': return [Node('output', [1, 1]), Node('hn', [2, 1, 64]), Node('cn', [2, 1, 64])]",
        "        return [Node('output', [None, 1]), Node('stateN', [2, None, 128])]",
        "    def run(self, out_names, feeds):",
        "        assert out_names == ['output', 'stateN']",
        "        assert feeds['input'].shape == (1, 576) and feeds['input'].dtype == np.float32",
        "        assert feeds['state'].shape == (2, 1, 128) and feeds['state'].dtype == np.float32",
        "        assert int(feeds['sr']) == 16000 and feeds['sr'].dtype == np.int64",
        "        step = float(feeds['state'][0, 0, 0]) + 1.0",
        "        next_state = np.full((2, 1, 128), step, dtype=np.float32)",
        "        prob = min(0.95, 0.1 * step)",
        "        return [np.array([[prob]], dtype=np.float32), next_state]",
      ].join("\n"),
    );

    // 1. Schema mismatch (v4 model) -> exact schema_mismatch fail-open
    const badSchema = await createSileroVadScorer({
      python: VENV_PYTHON,
      modelPath: dummyModel,
      env: { PYTHONPATH: fakePkgDir, FAKE_ORT_MODE: "v4" },
      startupTimeoutMs: 5_000,
    });
    assert.equal(badSchema.ready, false);
    assert.equal(badSchema.reason, "schema_mismatch");

    // 2. Valid v5 -> 5 score calls advance state, reset zeroes state, close leaves 0 orphans
    const scorer = await createSileroVadScorer({
      python: VENV_PYTHON,
      modelPath: dummyModel,
      env: { PYTHONPATH: fakePkgDir, FAKE_ORT_MODE: "v5" },
      startupTimeoutMs: 5_000,
      scoreTimeoutMs: 1_000,
    });
    assert.equal(scorer.ready, true);
    const pid = scorer.pid;
    trackedPids.add(pid);
    const scores = [];
    for (let i = 0; i < 5; i += 1) {
      scores.push(Number((await scorer.score(makeChunk(0.25))).toFixed(2)));
    }
    assert.deepEqual(scores, [0.1, 0.2, 0.3, 0.4, 0.5]);
    assert.equal(await scorer.reset(), true);
    assert.equal(Number((await scorer.score(makeChunk(0.25))).toFixed(2)), 0.1);
    const closed = await scorer.close();
    assert.equal(closed.observedExit, true);
    assert.equal(isPidAlive(pid), false, "closed worker pid must not survive");

    // 3. Malformed payloads (non-base64, wrong length) return typed error without crash & EOF exits 0
    const rawChild = spawn(VENV_PYTHON, ["-u", WORKER_SCRIPT, "--model", dummyModel], {
      env: { ...process.env, PYTHONPATH: fakePkgDir, FAKE_ORT_MODE: "v5", PYTHONUNBUFFERED: "1" },
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    trackedPids.add(rawChild.pid);
    const lines = [];
    let outBuf = "";
    const exited = new Promise((done) => rawChild.on("exit", (code) => done(code)));
    rawChild.stdout.on("data", (chunk) => {
      outBuf += chunk.toString("utf8");
      for (let nl = outBuf.indexOf("\n"); nl !== -1; nl = outBuf.indexOf("\n")) {
        lines.push(JSON.parse(outBuf.slice(0, nl).trim()));
        outBuf = outBuf.slice(nl + 1);
      }
    });
    rawChild.stdin.write(`${JSON.stringify({ id: 1, op: "score", pcm_b64: "!!!not-base64!!!" })}\n`);
    rawChild.stdin.write(`${JSON.stringify({ id: 2, op: "score", pcm_b64: Buffer.alloc(16).toString("base64") })}\n`);
    rawChild.stdin.end();
    const exitCode = await exited;
    assert.equal(exitCode, 0);
    assert.equal(lines[0].type, "ready");
    assert.equal(lines[1].type, "error");
    assert.equal(lines[1].reason, "invalid_payload");
    assert.equal(lines[2].type, "error");
    assert.equal(lines[2].reason, "invalid_payload");
    assert.equal(isPidAlive(rawChild.pid), false);
  });

  it("kills a real hanging Python child on >120ms score timeout leaving 0 orphan processes", async () => {
    const dir = makeTempDir("silero-hang-");
    const hangScript = join(dir, "hang-worker.py");
    writeFileSync(
      hangScript,
      [
        "import json, sys",
        "print(json.dumps({'type': 'ready'}), flush=True)",
        "for _ in sys.stdin:",
        "    pass",
      ].join("\n"),
    );
    let realPid = null;
    const scorer = await createSileroVadScorer({
      python: VENV_PYTHON,
      scoreTimeoutMs: 120,
      startupTimeoutMs: 5_000,
      spawnFn: (cmd, _args, opts) => {
        const child = spawn(cmd, ["-u", hangScript], opts);
        realPid = child.pid;
        trackedPids.add(realPid);
        return child;
      },
    });
    assert.equal(scorer.ready, true);
    const t0 = performance.now();
    const score = await scorer.score(makeChunk());
    const elapsedMs = performance.now() - t0;
    assert.equal(score, undefined);
    assert.equal(scorer.ready, false);
    assert.equal(scorer.reason, "score_timeout");
    assert.ok(elapsedMs < 1_500, `bounded fail-open took ${elapsedMs}ms`);
    assert.equal(isPidAlive(realPid), false, "hung child process must be killed with 0 orphans");
  });

  it("runs real silero_vad.onnx CPU smoke test when onnxruntime is installed (skips cleanly otherwise)", async (t) => {
    const activePython = resolveVadPythonPath();
    if (!probeRealOnnxRuntime(activePython) || !existsSync(MODEL_PATH)) {
      t.skip("onnxruntime not installed in active VAD python environment");
      return;
    }
    const scorer = await createSileroVadScorer({
      python: activePython,
      modelPath: MODEL_PATH,
      startupTimeoutMs: 5_000,
      scoreTimeoutMs: 500,
    });
    assert.equal(scorer.ready, true, `expected ready, got ${scorer.reason}`);
    const pid = scorer.pid;
    trackedPids.add(pid);
    const silenceProb = await scorer.score(new Float32Array(SILERO_V5_INPUT_SAMPLES));
    assert.equal(typeof silenceProb, "number");
    assert.ok(silenceProb >= 0 && silenceProb <= 1);
    assert.equal(await scorer.reset(), true);
    const closed = await scorer.close();
    assert.equal(closed.observedExit, true);
    assert.equal(isPidAlive(pid), false);
  });
});
