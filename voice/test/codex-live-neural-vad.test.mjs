// allow: SIZE_OK — single deterministic offline unit suite mandated by Todo 3 covering Silero v5 framing, hysteresis, soft-gate, queue overrun/stale fallback, fail-open, and neural endpointer.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { FRAME_BYTES, FRAME_MS, PCM, toAsr } from "../src/core/pcm.mjs";
import {
  NEURAL_VAD_DEFAULTS,
  applySoftNoiseGate,
  createNeuralEndpointer,
  createNeuralVad,
  createSileroV5Framer,
  normalizeNeuralVadConfig,
} from "../src/core/neural-vad.mjs";

const tick = () => new Promise((done) => setImmediate(done));

function constantFrame(sampleInt16, seq = 0) {
  const pcm = Buffer.alloc(FRAME_BYTES);
  for (let i = 0; i < FRAME_BYTES; i += 2) pcm.writeInt16LE(sampleInt16, i);
  return { pcm, sampleRate: PCM.sampleRate, channels: PCM.channels, encoding: "s16le", sequence: seq, timestamp: seq * FRAME_MS };
}

/** Synthesize a frame where every 16 kHz decimated sample carries a distinct monotonic value. */
function rampFrame(frameIndex) {
  const pcm = Buffer.alloc(FRAME_BYTES);
  for (let s = 0; s < 320; s += 1) {
    const val = ((frameIndex * 320 + s) % 30_000) + 1;
    for (let j = 0; j < 6; j += 1) pcm.writeInt16LE(val, s * 12 + j * 2);
  }
  return pcm;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("NEURAL_VAD_DEFAULTS and normalizeNeuralVadConfig", () => {
  it("keeps neural VAD and soft gate disabled by default with documented thresholds", () => {
    assert.deepEqual(NEURAL_VAD_DEFAULTS, {
      enabled: false,
      startProb: 0.55,
      endProb: 0.40,
      endHangoverChunks: 2,
      maxQueueChunks: 4,
      staleMs: 150,
      preRollFrames: 25,
      softGateEnabled: false,
      softGateHangoverMs: 300,
      softGateGain: 0.125,
    });
    assert.equal(normalizeNeuralVadConfig(undefined).enabled, false);
    assert.equal(normalizeNeuralVadConfig(false).softGateEnabled, false);
    assert.equal(normalizeNeuralVadConfig(true).enabled, true);
    assert.equal(normalizeNeuralVadConfig(true).softGateEnabled, false);
  });

  it("rejects malformed neural VAD configuration inputs at the boundary", () => {
    const badConfigs = [
      "enabled",
      [],
      { enabled: "yes" },
      { startProb: 0 },
      { startProb: 1 },
      { startProb: 0.4, endProb: 0.5 },
      { endHangoverChunks: -1 },
      { maxQueueChunks: 0 },
      { staleMs: 0 },
      { preRollFrames: -1 },
      { softGateEnabled: 1 },
      { softGateHangoverMs: -10 },
      { softGateGain: 0 },
      { softGateGain: 1.1 },
    ];
    for (const bad of badConfigs) {
      assert.throws(() => normalizeNeuralVadConfig(bad), /TypeError|RangeError/);
    }
  });
});

describe("createSileroV5Framer (320-to-512 ring + 64-sample context)", () => {
  it("produces exact 8-frame cadence [0,1,0,1,1,0,1,1], continuous 576-sample overlap, and clean reset()", () => {
    const framer = createSileroV5Framer();
    const frames = Array.from({ length: 8 }, (_, i) => rampFrame(i));
    const expectedStream = new Float32Array(8 * 320);
    for (let f = 0; f < 8; f += 1) {
      const asr = toAsr({ pcm: frames[f], sequence: f, timestamp: f * FRAME_MS });
      for (let i = 0; i < 320; i += 1) {
        expectedStream[f * 320 + i] = asr.pcm.readInt16LE(i * 2) / 32768;
      }
    }

    const cadence = [];
    const chunks = [];
    for (const pcm of frames) {
      const emitted = framer.push(pcm);
      cadence.push(emitted.length);
      chunks.push(...emitted);
    }

    assert.deepEqual(cadence, [0, 1, 0, 1, 1, 0, 1, 1]);
    assert.equal(chunks.length, 5);
    assert.equal(framer.bufferedSamples, 0);

    for (let c = 0; c < chunks.length; c += 1) {
      assert.ok(chunks[c] instanceof Float32Array);
      assert.equal(chunks[c].length, 576);
      if (c === 0) {
        assert.deepEqual(chunks[0].subarray(0, 64), new Float32Array(64));
      } else {
        assert.deepEqual(chunks[c].subarray(0, 64), chunks[c - 1].subarray(512, 576));
      }
      assert.deepEqual(chunks[c].subarray(64, 576), expectedStream.subarray(c * 512, (c + 1) * 512));
    }

    framer.push(frames[0]);
    assert.equal(framer.bufferedSamples, 320);
    framer.reset();
    assert.equal(framer.bufferedSamples, 0);
    assert.equal(framer.push(frames[0]).length, 0);
    const afterReset = framer.push(frames[1]);
    assert.equal(afterReset.length, 1);
    assert.deepEqual(afterReset[0].subarray(0, 64), new Float32Array(64));
    assert.throws(() => framer.push(Buffer.alloc(100)), TypeError);
  });
});

describe("createNeuralVad hysteresis, soft-gate, queue overrun, stale fallback, and fail-open", () => {
  it("stays disabled when enabled:false without calling scorer or emitting degraded", () => {
    let scoreCalls = 0;
    const degraded = [];
    const vad = createNeuralVad({
      scorer: { score() { scoreCalls += 1; return 0.9; } },
    });
    vad.on("degraded", (ev) => degraded.push(ev));
    const frame = constantFrame(4000).pcm;
    for (let i = 0; i < 4; i += 1) {
      const out = vad.pushFrame(frame, i * FRAME_MS);
      assert.deepEqual(out, { available: false, stale: false, speaking: false, probability: null, softGain: 1 });
    }
    assert.equal(scoreCalls, 0);
    assert.equal(degraded.length, 0);
  });

  it("enforces startProb 0.55, endProb 0.40, deadband, and 2-chunk end hangover [F,T,T,T,F]", () => {
    const probs = [0.50, 0.60, 0.45, 0.25, 0.25, 0.70, 0.20, 0.42, 0.20, 0.20];
    let idx = 0;
    const vad = createNeuralVad({
      config: { enabled: true },
      scorer: { score: () => probs[idx++] },
    });
    const frame = constantFrame(2000).pcm;
    const speakingAtChunk = [];
    for (let f = 0; f < 16; f += 1) {
      const before = idx;
      const res = vad.pushFrame(frame, f * FRAME_MS);
      if (idx > before) speakingAtChunk.push(res.speaking);
    }
    assert.deepEqual(speakingAtChunk.slice(0, 5), [false, true, true, true, false]);
    assert.deepEqual(speakingAtChunk.slice(5, 10), [true, true, true, true, false]);
  });

  it("holds softGain at 1.0 during 300 ms hangover and ramps smoothly 1.0 <-> 0.125 (never 0)", () => {
    const probs = [0.80, 0.10, 0.10];
    let idx = 0;
    const vad = createNeuralVad({
      config: { enabled: true, softGateEnabled: true, softGateHangoverMs: 300, softGateGain: 0.125 },
      scorer: { score: () => probs[idx++] ?? 0.10 },
    });
    const pcm = constantFrame(16_000).pcm;

    assert.equal(vad.pushFrame(pcm, 0).softGain, 0.125);
    const onset = vad.pushFrame(pcm, 20);
    assert.equal(onset.speaking, true);
    assert.equal(onset.softGain, 1);

    vad.pushFrame(pcm, 40);
    vad.pushFrame(pcm, 60);
    const ended = vad.pushFrame(pcm, 80);
    assert.equal(ended.speaking, false);
    assert.equal(ended.softGain, 1);
    assert.equal(vad.pushFrame(pcm, 360).softGain, 1);
    assert.equal(vad.pushFrame(pcm, 380).softGain, 0.125);

    const down = applySoftNoiseGate(pcm, { fromGain: 1.0, toGain: 0.125 });
    const up = applySoftNoiseGate(pcm, { fromGain: 0.125, toGain: 1.0 });
    assert.equal(pcm.readInt16LE(0), 16_000);
    assert.ok(down.readInt16LE(0) > 15_900 && down.readInt16LE(0) <= 16_000);
    assert.equal(down.readInt16LE(0), down.readInt16LE(2));
    assert.ok(Math.abs(down.readInt16LE(479 * 4) - 9_000) <= 20);
    assert.equal(down.readInt16LE(959 * 4), 2_000);
    assert.equal(down.readInt16LE(959 * 4 + 2), 2_000);
    assert.ok(up.readInt16LE(0) >= 2_000 && up.readInt16LE(0) < 2_050);
    assert.equal(up.readInt16LE(959 * 4), 16_000);
    assert.throws(() => applySoftNoiseGate(pcm, { fromGain: 0, toGain: 1 }), RangeError);
    assert.throws(() => applySoftNoiseGate(pcm, { fromGain: 1, toGain: 0 }), RangeError);
  });

  it("caps serial queue at 4 chunks (drop oldest + vadOverruns + reset) and falls back stale after 150 ms", async () => {
    const pending = [];
    const seenTags = [];
    let activeCalls = 0;
    let maxConcurrent = 0;
    let resetCalls = 0;
    let closeCalls = 0;

    const scorer = {
      score(chunk576) {
        activeCalls += 1;
        maxConcurrent = Math.max(maxConcurrent, activeCalls);
        seenTags.push(Math.round(chunk576[64] * 32768));
        const d = deferred();
        pending.push({
          resolve(v) {
            activeCalls -= 1;
            d.resolve(v);
          },
          reject(e) {
            activeCalls -= 1;
            d.reject(e);
          },
        });
        return d.promise;
      },
      reset() { resetCalls += 1; },
      close() { closeCalls += 1; },
    };

    const vad = createNeuralVad({
      config: { enabled: true, softGateEnabled: true, maxQueueChunks: 4, staleMs: 150 },
      scorer,
    });

    for (let f = 0; f < 8; f += 1) {
      vad.pushFrame(rampFrame(f), f * FRAME_MS);
    }
    assert.equal(maxConcurrent, 1);
    assert.equal(pending.length, 1);
    assert.equal(vad.snapshot(140).vadOverruns, 1);
    assert.equal(resetCalls, 1);
    assert.equal(vad.snapshot(140).stale, false);

    const staleRes = vad.pushFrame(rampFrame(8), 180);
    assert.equal(staleRes.available, true);
    assert.equal(staleRes.stale, true);
    assert.equal(staleRes.softGain, 1);

    pending[0].resolve(0.95);
    await tick();
    assert.equal(vad.snapshot(180).speaking, false);

    while (pending.length > 1) {
      pending.shift();
      pending[0].resolve(0.85);
      await tick();
    }
    assert.equal(maxConcurrent, 1);
    assert.deepEqual(seenTags, [1, 1025, 1537, 2049]);
    assert.equal(vad.snapshot(200).speaking, true);
    assert.equal(vad.snapshot(200).stale, false);

    vad.reset();
    assert.equal(resetCalls, 2);
    assert.equal(vad.snapshot(220).speaking, false);
    assert.equal(vad.snapshot(220).probability, null);

    await vad.close();
    await vad.close();
    assert.equal(closeCalls, 1);
  });

  it("fails open on throwing/rejecting/invalid/missing scorer with single degraded event and 0 rejections", async () => {
    const unhandled = [];
    const onUnhandled = (err) => unhandled.push(err);
    process.on("unhandledRejection", onUnhandled);
    try {
      const pcm = constantFrame(3000).pcm;

      const cases = [
        { name: "missing", scorer: null },
        { name: "not-ready", scorer: { ready: false, reason: "onnxruntime_missing", score: () => 0.5 } },
        { name: "sync-throw", scorer: { score() { throw new Error("boom"); } } },
        { name: "async-reject", scorer: { score: () => Promise.reject(new Error("worker_crash")) } },
        { name: "invalid-prob", scorer: { score: () => 1.7 } },
      ];

      for (const tc of cases) {
        const degraded = [];
        const vad = createNeuralVad({ config: { enabled: true, softGateEnabled: true }, scorer: tc.scorer });
        vad.on("degraded", (ev) => degraded.push(ev));
        vad.pushFrame(pcm, 0);
        vad.pushFrame(pcm, 20);
        await tick();
        const after = vad.pushFrame(pcm, 40);
        assert.equal(after.available, false, tc.name);
        assert.equal(after.speaking, false, tc.name);
        assert.equal(after.softGain, 1, tc.name);
        assert.equal(degraded.length, 1, `${tc.name} should emit degraded exactly once`);
      }
      await tick();
      assert.equal(unhandled.length, 0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("createNeuralEndpointer (500 ms pre-roll, 650 ms end, 15 s cap, turnJudge, RMS fallback)", () => {
  it("captures 25 pre-roll frames on speech_start and ends after 650 ms silence", () => {
    let prob = 0.05;
    const vad = createNeuralVad({
      config: { enabled: true, endHangoverChunks: 1 },
      scorer: { score: () => prob },
    });
    const ep = createNeuralEndpointer({ neuralVad: vad, preRollFrames: 25, endSilenceMs: 650 });

    for (let i = 0; i < 30; i += 1) {
      assert.equal(ep.push(constantFrame(i + 1, i), i * FRAME_MS), null);
    }
    assert.equal(ep.preRoll.length, 25);

    prob = 0.90;
    let startedAt = -1;
    for (let i = 30; i < 34; i += 1) {
      if (ep.push(constantFrame(2000, i), i * FRAME_MS) === "speech_start") {
        startedAt = i;
        break;
      }
    }
    assert.ok(startedAt >= 30);
    assert.equal(ep.speaking, true);
    assert.equal(ep.preRoll.length, 25);
    assert.equal(ep.preRoll[0].readInt16LE(0), startedAt - 25 + 1);
    assert.equal(ep.utteranceFrames.length, 26);

    prob = 0.05;
    let t = (startedAt + 1) * FRAME_MS;
    while (ep.push(constantFrame(0), t) === null) {
      t += FRAME_MS;
      if (t > 10_000) break;
    }
    assert.equal(ep.speaking, false);
    assert.equal(ep.lastUtterance.reason, "silence");
    assert.equal(ep.lastUtterance.preRollCount, 25);
    assert.ok(ep.lastUtterance.silenceMs >= 650 && ep.lastUtterance.silenceMs < 650 + FRAME_MS);
  });

  it("enforces the 15 s maxUtteranceMs cap during continuous speech", () => {
    const vad = createNeuralVad({
      config: { enabled: true },
      scorer: { score: () => 0.95 },
    });
    const ep = createNeuralEndpointer({ neuralVad: vad, maxUtteranceMs: 15_000 });
    const frame = constantFrame(5000).pcm;
    assert.equal(ep.push(frame, 0), null);
    assert.equal(ep.push(frame, 20), "speech_start");

    let ended = null;
    for (let i = 2; i < 752; i += 1) {
      const ev = ep.push(frame, i * FRAME_MS);
      if (ev === "speech_end") {
        ended = { frameIndex: i, utterance: ep.lastUtterance };
        break;
      }
    }
    assert.ok(ended);
    assert.equal(ended.utterance.reason, "max_utterance");
    assert.equal(ended.utterance.durationMs, 15_000);
    assert.equal(ep.speaking, false);
  });

  it("consults turnJudge Smart-Turn seam, fails open if turnJudge throws, and falls back to RMS when VAD degrades", () => {
    let prob = 0.90;
    const judgeCalls = [];
    const vad = createNeuralVad({
      config: { enabled: true, endHangoverChunks: 1 },
      scorer: { score: () => prob },
    });
    const ep = createNeuralEndpointer({
      neuralVad: vad,
      endSilenceMs: 650,
      turnJudge(ctx) {
        judgeCalls.push(ctx.silenceMs);
        if (judgeCalls.length === 1) return { complete: false, extendMs: 200 };
        return { complete: true };
      },
    });
    const frame = constantFrame(1000).pcm;
    ep.push(frame, 0);
    assert.equal(ep.push(frame, 20), "speech_start");

    prob = 0.05;
    let endEvent = null;
    for (let i = 2; i < 80; i += 1) {
      endEvent = ep.push(frame, i * FRAME_MS);
      if (endEvent === "speech_end") break;
    }
    assert.equal(endEvent, "speech_end");
    assert.equal(judgeCalls.length, 2);
    assert.ok(judgeCalls[1] >= judgeCalls[0] + 200);

    const brokenVad = createNeuralVad({ config: { enabled: true }, scorer: null });
    const fallbackEp = createNeuralEndpointer({
      neuralVad: brokenVad,
      endSilenceMs: 60,
      turnJudge() { throw new Error("judge_crash"); },
    });
    assert.equal(fallbackEp.push(constantFrame(4000).pcm, 0), "speech_start");
    assert.equal(fallbackEp.push(constantFrame(0).pcm, 20), null);
    assert.equal(fallbackEp.push(constantFrame(0).pcm, 40), null);
    assert.equal(fallbackEp.push(constantFrame(0).pcm, 60), "speech_end");
    assert.equal(fallbackEp.lastUtterance.turnJudgeErrors, 1);
  });
});
