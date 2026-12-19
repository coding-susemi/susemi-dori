// allow: SIZE_OK — single core module mandated by Todo 3 owning Silero v5 framing ring, neural VAD serial-queue state machine, soft noise gate, and local neural endpointer seam.
import { EventEmitter } from "node:events";
import { FRAME_BYTES, FRAME_MS, rms, toAsr } from "./pcm.mjs";

const RING_CAPACITY = 1024;
const RING_MASK = RING_CAPACITY - 1;
const ASR_FRAME_SAMPLES = 320;
const CHUNK_SAMPLES = 512;
const CONTEXT_SAMPLES = 64;
const INPUT_SAMPLES = CONTEXT_SAMPLES + CHUNK_SAMPLES;
const STEREO_PAIRS = FRAME_BYTES / 4;

export const NEURAL_VAD_DEFAULTS = Object.freeze({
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

function extractPcm48(input) {
  const raw = input instanceof Uint8Array ? input : input?.pcm;
  if (!(raw instanceof Uint8Array) || raw.byteLength !== FRAME_BYTES) {
    throw new TypeError(`Expected ${FRAME_BYTES}-byte 20 ms 48 kHz stereo s16le PCM`);
  }
  return Buffer.isBuffer(raw) ? raw : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
}

function finiteNum(value, name) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError(`${name} must be a finite number`);
  }
  return value;
}

function optInt(value, fallback, name, min) {
  const v = value === undefined ? fallback : value;
  if (!Number.isSafeInteger(v) || v < min) {
    throw new RangeError(`${name} must be an integer >= ${min}`);
  }
  return v;
}

function optRange(value, fallback, name, { min, max, minOpen = false, maxOpen = false }) {
  const v = value === undefined ? fallback : finiteNum(value, name);
  const lowOk = min === undefined || (minOpen ? v > min : v >= min);
  const highOk = max === undefined || (maxOpen ? v < max : v <= max);
  if (!lowOk || !highOk) throw new RangeError(`${name} out of range`);
  return v;
}

function optBool(value, fallback, name) {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw new TypeError(`${name} must be a boolean`);
  return value;
}

function extractProb(result) {
  const prob = typeof result === "number" ? result : result?.probability;
  if (typeof prob !== "number" || !Number.isFinite(prob) || prob < 0 || prob > 1) {
    throw new RangeError("Scorer returned invalid speech probability");
  }
  return prob;
}

/** Parse and freeze neural VAD configuration at the boundary. */
export function normalizeNeuralVadConfig(input) {
  if (input === undefined || input === null || input === false) {
    return Object.freeze({ ...NEURAL_VAD_DEFAULTS, enabled: false, softGateEnabled: false });
  }
  if (input === true) return Object.freeze({ ...NEURAL_VAD_DEFAULTS, enabled: true });
  if (typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("neuralVad config must be a boolean or config object");
  }
  const d = NEURAL_VAD_DEFAULTS;
  const startProb = optRange(input.startProb, d.startProb, "neuralVad.startProb", {
    min: 0,
    max: 1,
    minOpen: true,
    maxOpen: true,
  });
  const endProb = optRange(input.endProb, d.endProb, "neuralVad.endProb", {
    min: 0,
    max: startProb,
  });
  return Object.freeze({
    enabled: optBool(input.enabled, d.enabled, "neuralVad.enabled"),
    startProb,
    endProb,
    endHangoverChunks: optInt(input.endHangoverChunks, d.endHangoverChunks, "neuralVad.endHangoverChunks", 0),
    maxQueueChunks: optInt(input.maxQueueChunks, d.maxQueueChunks, "neuralVad.maxQueueChunks", 1),
    staleMs: optRange(input.staleMs, d.staleMs, "neuralVad.staleMs", { min: 0, minOpen: true }),
    preRollFrames: optInt(input.preRollFrames, d.preRollFrames, "neuralVad.preRollFrames", 0),
    softGateEnabled: optBool(input.softGateEnabled, d.softGateEnabled, "neuralVad.softGateEnabled"),
    softGateHangoverMs: optRange(input.softGateHangoverMs, d.softGateHangoverMs, "neuralVad.softGateHangoverMs", { min: 0 }),
    softGateGain: optRange(input.softGateGain, d.softGateGain, "neuralVad.softGateGain", {
      min: 0,
      max: 1,
      minOpen: true,
    }),
  });
}

/**
 * Zero-alloc Float32Array(1024) ring framing 20 ms 48 kHz stereo PCM (320 @ 16 kHz)
 * into 512-sample chunks with 64-sample Silero v5 context prepended -> Float32Array(576).
 * 8-frame cadence: [0, 1, 0, 1, 1, 0, 1, 1].
 */
export function createSileroV5Framer() {
  const ring = new Float32Array(RING_CAPACITY);
  const context = new Float32Array(CONTEXT_SAMPLES);
  let readPos = 0;
  let writePos = 0;
  let count = 0;

  function push(pcm48) {
    const asr = toAsr({ pcm: extractPcm48(pcm48), sequence: 0, timestamp: 0 });
    for (let i = 0; i < ASR_FRAME_SAMPLES; i += 1) {
      ring[writePos] = asr.pcm.readInt16LE(i * 2) / 32768;
      writePos = (writePos + 1) & RING_MASK;
    }
    count += ASR_FRAME_SAMPLES;
    const chunks = [];
    while (count >= CHUNK_SAMPLES) {
      const input = new Float32Array(INPUT_SAMPLES);
      input.set(context, 0);
      const firstPart = Math.min(CHUNK_SAMPLES, RING_CAPACITY - readPos);
      input.set(ring.subarray(readPos, readPos + firstPart), CONTEXT_SAMPLES);
      if (firstPart < CHUNK_SAMPLES) {
        input.set(ring.subarray(0, CHUNK_SAMPLES - firstPart), CONTEXT_SAMPLES + firstPart);
      }
      readPos = (readPos + CHUNK_SAMPLES) & RING_MASK;
      count -= CHUNK_SAMPLES;
      context.set(input.subarray(CHUNK_SAMPLES, INPUT_SAMPLES));
      chunks.push(input);
    }
    return chunks;
  }

  function reset() {
    ring.fill(0);
    context.fill(0);
    readPos = 0;
    writePos = 0;
    count = 0;
  }

  return {
    get bufferedSamples() { return count; },
    push,
    reset,
  };
}

/** Smooth 20 ms stereo gain ramp across a 48 kHz s16le frame (gain strictly in (0, 1], never 0). */
export function applySoftNoiseGate(pcm48, { fromGain = 1, toGain = 1 } = {}) {
  const source = extractPcm48(pcm48);
  const start = optRange(fromGain, 1, "fromGain", { min: 0, max: 1, minOpen: true });
  const end = optRange(toGain, 1, "toGain", { min: 0, max: 1, minOpen: true });
  if (start === 1 && end === 1) return Buffer.from(source);
  const out = Buffer.allocUnsafe(FRAME_BYTES);
  const delta = end - start;
  for (let i = 0; i < STEREO_PAIRS; i += 1) {
    const gain = start + delta * ((i + 1) / STEREO_PAIRS);
    const offset = i * 4;
    const left = Math.round(source.readInt16LE(offset) * gain);
    const right = Math.round(source.readInt16LE(offset + 2) * gain);
    out.writeInt16LE(Math.max(-32768, Math.min(32767, left)), offset);
    out.writeInt16LE(Math.max(-32768, Math.min(32767, right)), offset + 2);
  }
  return out;
}

/** Non-blocking Silero v5 neural VAD with serial queue, hysteresis, stale fallback, and fail-open. */
export function createNeuralVad({ config: rawConfig, scorer = null, clock = { now: () => Date.now() } } = {}) {
  const config = normalizeNeuralVadConfig(rawConfig);
  if (typeof clock?.now !== "function") throw new TypeError("clock.now must be a function");
  const bus = new EventEmitter();
  const framer = createSileroV5Framer();
  const scorerUsable = Boolean(scorer && typeof scorer.score === "function" && scorer.ready !== false);
  const initialReason = !scorer
    ? "scorer_missing"
    : typeof scorer.score !== "function"
      ? "scorer_invalid"
      : (scorer.reason ?? "scorer_not_ready");

  let available = config.enabled && scorerUsable;
  let degraded = config.enabled && !scorerUsable;
  let degradedReason = degraded ? initialReason : null;
  let degradedEmitted = false;
  let closed = false;
  let speaking = false;
  let probability = null;
  let belowEndChunks = 0;
  let lastScoredAtMs = null;
  let softGateHoldUntilMs = -Infinity;
  let epoch = 0;
  let inFlight = null;
  let vadOverruns = 0;
  let chunksScored = 0;
  let framesProcessed = 0;
  const queue = [];

  function emitDegradedOnce(reason, error) {
    if (degradedEmitted || closed) return;
    degradedEmitted = true;
    bus.emit("degraded", error === undefined ? { reason } : { reason, error });
  }

  function failOpen(reason, err) {
    if (closed) return;
    available = false;
    degraded = true;
    degradedReason = reason;
    speaking = false;
    probability = null;
    belowEndChunks = 0;
    queue.length = 0;
    epoch += 1;
    const message = err instanceof Error ? err.message : err === undefined ? undefined : String(err);
    emitDegradedOnce(reason, message);
  }

  function safeScorerReset() {
    if (!scorer || typeof scorer.reset !== "function") return;
    try {
      const res = scorer.reset();
      if (res && typeof res.then === "function") {
        res.catch((err) => failOpen("scorer_reset_failed", err));
      }
    } catch (err) {
      failOpen("scorer_reset_failed", err);
    }
  }

  function applyProb(prob, atMs) {
    probability = prob;
    chunksScored += 1;
    lastScoredAtMs = atMs;
    if (!speaking) {
      if (prob >= config.startProb) {
        speaking = true;
        belowEndChunks = 0;
        softGateHoldUntilMs = Math.max(softGateHoldUntilMs, atMs + config.softGateHangoverMs);
      }
      return;
    }
    if (prob < config.endProb) {
      belowEndChunks += 1;
      if (belowEndChunks >= config.endHangoverChunks) {
        speaking = false;
        belowEndChunks = 0;
        softGateHoldUntilMs = Math.max(softGateHoldUntilMs, atMs + config.softGateHangoverMs);
      }
      return;
    }
    belowEndChunks = 0;
    softGateHoldUntilMs = Math.max(softGateHoldUntilMs, atMs + config.softGateHangoverMs);
  }

  function finishJob(job, jobEpoch, rawResult) {
    if (inFlight === job) inFlight = null;
    if (closed || !available) return;
    try {
      const prob = extractProb(rawResult);
      if (jobEpoch === epoch) applyProb(prob, job.enqueuedAtMs);
    } catch (err) {
      failOpen("scorer_invalid_output", err);
      return;
    }
    drainQueue();
  }

  function drainQueue() {
    while (!inFlight && queue.length > 0 && available && !closed) {
      const job = queue.shift();
      const jobEpoch = epoch;
      inFlight = job;
      let rawResult;
      try {
        rawResult = scorer.score(job.input);
      } catch (err) {
        inFlight = null;
        failOpen("scorer_error", err);
        return;
      }
      if (rawResult && typeof rawResult.then === "function") {
        rawResult.then(
          (resolved) => finishJob(job, jobEpoch, resolved),
          (err) => {
            if (inFlight === job) inFlight = null;
            failOpen("scorer_error", err);
          },
        );
        return;
      }
      finishJob(job, jobEpoch, rawResult);
    }
  }

  function isStale(nowMs) {
    if (!available) return false;
    if (inFlight && nowMs - inFlight.enqueuedAtMs > config.staleMs) return true;
    return lastScoredAtMs !== null && nowMs - lastScoredAtMs > config.staleMs;
  }

  function softGainAt(nowMs, stale) {
    if (!config.softGateEnabled || !available || stale) return 1;
    return speaking || nowMs < softGateHoldUntilMs ? 1 : config.softGateGain;
  }

  function pushFrame(pcm48, nowMs = clock.now()) {
    const t = finiteNum(nowMs, "nowMs");
    const buf = extractPcm48(pcm48);
    framesProcessed += 1;
    if (!config.enabled || closed) {
      return { available: false, stale: false, speaking: false, probability: null, softGain: 1 };
    }
    if (!available) {
      emitDegradedOnce(degradedReason ?? "scorer_unavailable");
      return { available: false, stale: false, speaking: false, probability: null, softGain: 1 };
    }
    for (const input of framer.push(buf)) {
      if ((inFlight ? 1 : 0) + queue.length >= config.maxQueueChunks) {
        if (queue.length > 0) queue.shift();
        vadOverruns += 1;
        epoch += 1;
        belowEndChunks = 0;
        safeScorerReset();
        if (!available) break;
        if (config.maxQueueChunks > 1 || !inFlight) queue.push({ input, enqueuedAtMs: t });
      } else {
        queue.push({ input, enqueuedAtMs: t });
      }
      drainQueue();
      if (!available) break;
    }
    if (!available) {
      return { available: false, stale: false, speaking: false, probability: null, softGain: 1 };
    }
    if (speaking) softGateHoldUntilMs = Math.max(softGateHoldUntilMs, t + config.softGateHangoverMs);
    const stale = isStale(t);
    return {
      available: true,
      stale,
      speaking,
      probability,
      softGain: softGainAt(t, stale),
    };
  }

  function reset() {
    framer.reset();
    queue.length = 0;
    epoch += 1;
    speaking = false;
    probability = null;
    belowEndChunks = 0;
    lastScoredAtMs = null;
    softGateHoldUntilMs = -Infinity;
    if (available && !closed) safeScorerReset();
  }

  async function close() {
    if (closed) return;
    closed = true;
    available = false;
    queue.length = 0;
    epoch += 1;
    if (scorer && typeof scorer.close === "function") await scorer.close();
  }

  function snapshot(nowMs = clock.now()) {
    const t = finiteNum(nowMs, "nowMs");
    const stale = isStale(t);
    return {
      config,
      enabled: config.enabled,
      available,
      degraded,
      degradedReason,
      stale,
      speaking: available ? speaking : false,
      probability: available ? probability : null,
      softGain: softGainAt(t, stale),
      queueDepth: queue.length,
      inFlight: Boolean(inFlight),
      vadOverruns,
      chunksScored,
      framesProcessed,
    };
  }

  return {
    config,
    pushFrame,
    reset,
    close,
    snapshot,
    on: (ev, fn) => bus.on(ev, fn),
    off: (ev, fn) => bus.off(ev, fn),
    once: (ev, fn) => bus.once(ev, fn),
  };
}

/** Local neural endpointer matching vad.mjs#createEndpointer shape + 500 ms pre-roll + Smart-Turn seam. */
export function createNeuralEndpointer({
  neuralVad,
  preRollFrames = NEURAL_VAD_DEFAULTS.preRollFrames,
  endSilenceMs = 650,
  maxUtteranceMs = 15_000,
  turnJudge = null,
  fallbackRmsThreshold = 0.01,
} = {}) {
  if (!neuralVad || typeof neuralVad.pushFrame !== "function") {
    throw new TypeError("neuralVad with pushFrame is required");
  }
  const maxPreRoll = optInt(preRollFrames, NEURAL_VAD_DEFAULTS.preRollFrames, "preRollFrames", 0);
  const endSilence = optRange(endSilenceMs, 650, "endSilenceMs", { min: 0, minOpen: true });
  const maxUtterance = optRange(maxUtteranceMs, 15_000, "maxUtteranceMs", { min: FRAME_MS });
  if (turnJudge !== null && typeof turnJudge !== "function") {
    throw new TypeError("turnJudge must be a function or null");
  }
  const rmsThreshold = optRange(fallbackRmsThreshold, 0.01, "fallbackRmsThreshold", {
    min: 0,
    max: 1,
    minOpen: true,
    maxOpen: true,
  });

  let speaking = false;
  let silenceMs = 0;
  let utteranceMs = 0;
  let extraHoldMs = 0;
  let turnJudgeErrors = 0;
  let lastTurnJudgeError = null;
  let preRollRing = [];
  let capturedPreRoll = [];
  let utteranceFrames = [];
  let lastUtterance = null;

  function evaluateTurnComplete(vad) {
    if (!turnJudge) return true;
    try {
      const verdict = turnJudge({
        frames: utteranceFrames.slice(),
        durationMs: utteranceMs,
        silenceMs,
        probability: vad.probability,
        preRollCount: capturedPreRoll.length,
      });
      if (typeof verdict === "boolean") return verdict;
      if (verdict && typeof verdict === "object" && typeof verdict.complete === "boolean") {
        if (!verdict.complete && typeof verdict.extendMs === "number" && Number.isFinite(verdict.extendMs) && verdict.extendMs > 0) {
          extraHoldMs = Math.max(extraHoldMs, verdict.extendMs);
        }
        return verdict.complete;
      }
      return true;
    } catch (err) {
      turnJudgeErrors += 1;
      lastTurnJudgeError = err instanceof Error ? err.message : String(err);
      return true;
    }
  }

  function finish(reason) {
    lastUtterance = Object.freeze({
      frames: utteranceFrames.slice(),
      preRollCount: capturedPreRoll.length,
      durationMs: utteranceMs,
      silenceMs,
      reason,
      turnJudgeErrors,
      lastTurnJudgeError,
    });
    speaking = false;
    silenceMs = 0;
    utteranceMs = 0;
    extraHoldMs = 0;
    capturedPreRoll = [];
    utteranceFrames = [];
    preRollRing = [];
    return "speech_end";
  }

  function push(frame, nowMs) {
    const frameCopy = Buffer.from(extractPcm48(frame));
    const vad = neuralVad.pushFrame(frameCopy, nowMs);
    const active = vad.available && !vad.stale
      ? vad.speaking
      : rms({ pcm: frameCopy }) > rmsThreshold;

    if (!speaking) {
      if (active) {
        speaking = true;
        silenceMs = 0;
        utteranceMs = FRAME_MS;
        extraHoldMs = 0;
        capturedPreRoll = preRollRing.slice();
        preRollRing = [];
        utteranceFrames = [...capturedPreRoll, frameCopy];
        return utteranceMs >= maxUtterance ? finish("max_utterance") : "speech_start";
      }
      if (maxPreRoll > 0) {
        if (preRollRing.length >= maxPreRoll) preRollRing.shift();
        preRollRing.push(frameCopy);
      }
      return null;
    }

    utteranceFrames.push(frameCopy);
    utteranceMs += FRAME_MS;
    if (active) {
      silenceMs = 0;
      extraHoldMs = 0;
    } else {
      silenceMs += FRAME_MS;
    }
    if (utteranceMs >= maxUtterance) return finish("max_utterance");
    if (!active && silenceMs >= endSilence + extraHoldMs && evaluateTurnComplete(vad)) {
      return finish("silence");
    }
    return null;
  }

  function reset() {
    speaking = false;
    silenceMs = 0;
    utteranceMs = 0;
    extraHoldMs = 0;
    preRollRing = [];
    capturedPreRoll = [];
    utteranceFrames = [];
    lastUtterance = null;
  }

  return {
    get speaking() { return speaking; },
    get preRoll() { return (speaking ? capturedPreRoll : preRollRing).slice(); },
    get utteranceFrames() { return utteranceFrames.slice(); },
    get lastUtterance() { return lastUtterance; },
    push,
    reset,
  };
}
