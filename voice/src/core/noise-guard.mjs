// allow: SIZE_OK — single-file 4th-order Butterworth HPF and opt-in adaptive barge-in DSP guard.
import { FRAME_BYTES, FRAME_MS, PCM } from "./pcm.mjs";

// Two cascaded 2nd-order Butterworth sections form a 4th-order (-24 dB/oct) maximally flat
// high-pass filter: sharp sub-160 Hz wind-rumble suppression with >97% amplitude above 250 Hz.
const BUTTERWORTH_4TH_Q = Object.freeze([
  1 / (2 * Math.cos((3 * Math.PI) / 8)),
  1 / (2 * Math.cos(Math.PI / 8)),
]);

export const NOISE_GUARD_DEFAULTS = Object.freeze({
  highPassCutoffHz: 175,
  bargeInRms: 0.06,
  sustainedMs: 260,
  echoTailGraceMs: 250,
  filterInboundAudio: true,
});

const ADAPTIVE_DEFAULTS = Object.freeze({
  adaptiveEcho: false,
  outboundWindowMs: 300,
  echoScale: 0.65,
  maxBargeInRms: 0.32,
  outboundActiveFloor: 0.02,
  quietFloorFactor: 0.6,
  quietRearmMs: 350,
  stuckGateCapMs: 1200,
  noiseFloorAdaptation: false,
  noiseFloorWindowFrames: 25,
  noiseFloorScale: 2.2,
  noiseFloorCap: 0.15,
  pauseFirst: false,
  pauseTriggerMs: 160,
  resumeSilenceMs: 180,
  idleOnsetMs: 160,
});

function finitePositive(value, name) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new TypeError(`${name} must be a positive finite number`);
  }
  return value;
}

function finiteNonNegative(value, name) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new TypeError(`${name} must be a non-negative finite number`);
  }
  return value;
}

function positiveInteger(value, name) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new TypeError(`${name} must be a positive integer`);
  }
  return value;
}

function unitRange(value, name) {
  if (value > 1) throw new RangeError(`${name} must be <= 1`);
  return value;
}

function adaptiveOpt(input, key, parse) {
  return input[key] === undefined ? ADAPTIVE_DEFAULTS[key] : parse(input[key], `noiseGuard.${key}`);
}

function asPcmBuffer(pcm) {
  if (!(pcm instanceof Uint8Array) || pcm.byteLength !== FRAME_BYTES) {
    throw new TypeError(`Expected ${FRAME_BYTES}-byte 20 ms 48 kHz stereo s16le PCM`);
  }
  return Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
}

function rawPcmRms(pcm) {
  const source = asPcmBuffer(pcm);
  let sumSq = 0;
  for (let offset = 0; offset < FRAME_BYTES; offset += 2) {
    const sample = source.readInt16LE(offset) / 32768;
    sumSq += sample * sample;
  }
  return Math.sqrt(sumSq / (FRAME_BYTES / 2));
}

function computeMedian(ring, count, scratch) {
  if (count === 0) return 0;
  for (let i = 0; i < count; i += 1) scratch[i] = ring[i];
  const view = scratch.subarray(0, count);
  view.sort();
  const mid = count >> 1;
  return (count & 1) === 1 ? view[mid] : (view[mid - 1] + view[mid]) / 2;
}

function biquadHighPass(sampleRate, cutoffHz, q) {
  const w0 = (2 * Math.PI * cutoffHz) / sampleRate;
  const cosW0 = Math.cos(w0);
  const sinW0 = Math.sin(w0);
  const alpha = sinW0 / (2 * q);
  const a0 = 1 + alpha;
  return {
    b0: ((1 + cosW0) / 2) / a0,
    b1: -(1 + cosW0) / a0,
    b2: ((1 + cosW0) / 2) / a0,
    a1: (-2 * cosW0) / a0,
    a2: (1 - alpha) / a0,
    z1L: 0, z2L: 0, z1R: 0, z2R: 0,
  };
}

function stepChannel(stage, x, isRight) {
  const z1 = isRight ? stage.z1R : stage.z1L;
  const z2 = isRight ? stage.z2R : stage.z2L;
  const y = stage.b0 * x + z1;
  const nextZ1 = stage.b1 * x - stage.a1 * y + z2;
  const nextZ2 = stage.b2 * x - stage.a2 * y;
  if (isRight) { stage.z1R = nextZ1; stage.z2R = nextZ2; }
  else { stage.z1L = nextZ1; stage.z2L = nextZ2; }
  return y;
}

function clampInt16(sample) {
  const scaled = Math.round(sample * 32768);
  if (scaled > 32767) return 32767;
  if (scaled < -32768) return -32768;
  return scaled;
}

/** Deterministic 4th-order Butterworth stereo high-pass filter for 48 kHz s16le 20 ms frames. */
export function createHighPassFilter({
  sampleRate = PCM.sampleRate,
  cutoffHz = NOISE_GUARD_DEFAULTS.highPassCutoffHz,
} = {}) {
  const sr = finitePositive(sampleRate, "sampleRate");
  const fc = finitePositive(cutoffHz, "cutoffHz");
  if (fc >= sr / 2) throw new RangeError(`cutoffHz (${fc}) must be below Nyquist (${sr / 2})`);
  const stages = BUTTERWORTH_4TH_Q.map((q) => biquadHighPass(sr, fc, q));

  function processFrame(pcm) {
    const source = asPcmBuffer(pcm);
    const out = Buffer.allocUnsafe(FRAME_BYTES);
    let sumSq = 0;
    for (let offset = 0; offset < FRAME_BYTES; offset += 4) {
      let left = source.readInt16LE(offset) / 32768;
      let right = source.readInt16LE(offset + 2) / 32768;
      for (const stage of stages) {
        left = stepChannel(stage, left, false);
        right = stepChannel(stage, right, true);
      }
      sumSq += left * left + right * right;
      out.writeInt16LE(clampInt16(left), offset);
      out.writeInt16LE(clampInt16(right), offset + 2);
    }
    return { pcm: out, rms: Math.sqrt(sumSq / (FRAME_BYTES / 2)) };
  }

  function reset() {
    for (const stage of stages) { stage.z1L = 0; stage.z2L = 0; stage.z1R = 0; stage.z2R = 0; }
  }

  return { sampleRate: sr, cutoffHz: fc, processFrame, reset };
}

/** Parse and freeze a noise-guard configuration at the boundary. */
export function normalizeNoiseGuardConfig(input) {
  if (input === undefined || input === null || input === false) {
    return Object.freeze({ ...NOISE_GUARD_DEFAULTS, ...ADAPTIVE_DEFAULTS, enabled: false, filterInboundAudio: false });
  }
  if (input === true) {
    return Object.freeze({ ...NOISE_GUARD_DEFAULTS, ...ADAPTIVE_DEFAULTS, enabled: true });
  }
  if (typeof input !== "object") throw new TypeError("noiseGuard must be a boolean or config object");
  const enabled = input.enabled !== false;
  const highPassCutoffHz = input.highPassCutoffHz === undefined
    ? NOISE_GUARD_DEFAULTS.highPassCutoffHz
    : finitePositive(input.highPassCutoffHz, "noiseGuard.highPassCutoffHz");
  if (highPassCutoffHz >= PCM.sampleRate / 2) {
    throw new RangeError(`noiseGuard.highPassCutoffHz must be below ${PCM.sampleRate / 2}`);
  }
  const bargeInRms = unitRange(
    input.bargeInRms === undefined
      ? NOISE_GUARD_DEFAULTS.bargeInRms
      : finitePositive(input.bargeInRms, "noiseGuard.bargeInRms"),
    "noiseGuard.bargeInRms",
  );
  const sustainedMs = input.sustainedMs === undefined
    ? NOISE_GUARD_DEFAULTS.sustainedMs
    : finiteNonNegative(input.sustainedMs, "noiseGuard.sustainedMs");
  const echoTailGraceMs = input.echoTailGraceMs === undefined
    ? NOISE_GUARD_DEFAULTS.echoTailGraceMs
    : finiteNonNegative(input.echoTailGraceMs, "noiseGuard.echoTailGraceMs");
  const filterInboundAudio = input.filterInboundAudio === undefined
    ? (enabled ? NOISE_GUARD_DEFAULTS.filterInboundAudio : false)
    : Boolean(input.filterInboundAudio);

  const adaptiveEcho = adaptiveOpt(input, "adaptiveEcho", Boolean);
  const outboundWindowMs = adaptiveOpt(input, "outboundWindowMs", finitePositive);
  const echoScale = adaptiveOpt(input, "echoScale", finiteNonNegative);
  const maxBargeInRms = unitRange(adaptiveOpt(input, "maxBargeInRms", finitePositive), "noiseGuard.maxBargeInRms");
  if (maxBargeInRms < bargeInRms) {
    throw new RangeError("noiseGuard.maxBargeInRms must be >= noiseGuard.bargeInRms");
  }
  const outboundActiveFloor = unitRange(adaptiveOpt(input, "outboundActiveFloor", finiteNonNegative), "noiseGuard.outboundActiveFloor");
  const quietFloorFactor = adaptiveOpt(input, "quietFloorFactor", finitePositive);
  const quietRearmMs = adaptiveOpt(input, "quietRearmMs", finitePositive);
  const stuckGateCapMs = adaptiveOpt(input, "stuckGateCapMs", finitePositive);
  const noiseFloorAdaptation = adaptiveOpt(input, "noiseFloorAdaptation", Boolean);
  const noiseFloorWindowFrames = adaptiveOpt(input, "noiseFloorWindowFrames", positiveInteger);
  const noiseFloorScale = adaptiveOpt(input, "noiseFloorScale", finiteNonNegative);
  const noiseFloorCap = unitRange(adaptiveOpt(input, "noiseFloorCap", finiteNonNegative), "noiseGuard.noiseFloorCap");
  const pauseFirst = adaptiveOpt(input, "pauseFirst", Boolean);
  const pauseTriggerMs = adaptiveOpt(input, "pauseTriggerMs", finitePositive);
  const resumeSilenceMs = adaptiveOpt(input, "resumeSilenceMs", finitePositive);
  const idleOnsetMs = adaptiveOpt(input, "idleOnsetMs", finitePositive);

  return Object.freeze({
    enabled, highPassCutoffHz, bargeInRms, sustainedMs, echoTailGraceMs, filterInboundAudio,
    adaptiveEcho, outboundWindowMs, echoScale, maxBargeInRms, outboundActiveFloor,
    quietFloorFactor, quietRearmMs, stuckGateCapMs, noiseFloorAdaptation, noiseFloorWindowFrames,
    noiseFloorScale, noiseFloorCap, pauseFirst, pauseTriggerMs, resumeSilenceMs, idleOnsetMs,
  });
}

/**
 * Stateful speech-band barge-in guard with opt-in outbound-adaptive echo gating,
 * idle noise-floor median tracking, pause-first hysteresis, neural VAD AND-gating,
 * and idle speech onset detection.
 */
export function createBargeInGuard(input) {
  const config = normalizeNoiseGuardConfig(input);
  const hpf = config.enabled ? createHighPassFilter({ cutoffHz: config.highPassCutoffHz }) : null;
  const outboundSlots = Math.max(1, Math.ceil(config.outboundWindowMs / FRAME_MS));
  const outboundRmsRing = new Float64Array(outboundSlots);
  const outboundTimeRing = new Float64Array(outboundSlots).fill(-Infinity);
  const noiseFloorRing = new Float64Array(config.noiseFloorWindowFrames);
  const noiseFloorScratch = new Float64Array(config.noiseFloorWindowFrames);

  let consecutiveSpeechMs = 0;
  let echoGraceUntilMs = 0;
  let outboundHead = 0;
  let heldPeak = 0;
  let outboundQuietSinceMs = null;
  let quietMs = 0;
  let noiseFloorHead = 0;
  let noiseFloorCount = 0;
  let noiseFloorRms = 0;
  let pauseActive = false;
  let pauseSilenceMs = 0;
  let idleSpeechMs = 0;

  const stats = {
    framesProcessed: 0, echoGraceSuppressed: 0, transientSuppressed: 0, belowThreshold: 0,
    triggered: 0, quietRearms: 0, stuckGateResets: 0, neuralSuppressed: 0,
    pausesTriggered: 0, resumesTriggered: 0,
  };

  function noteOutboundFrame(pcm, nowMs) {
    if (!config.enabled) return 0;
    const rawRms = rawPcmRms(pcm);
    if (!Number.isFinite(nowMs)) return rawRms;
    outboundRmsRing[outboundHead] = rawRms;
    outboundTimeRing[outboundHead] = nowMs;
    outboundHead = (outboundHead + 1) % outboundSlots;
    return rawRms;
  }

  function scanOutboundPeak(nowMs) {
    let peak = 0;
    for (let i = 0; i < outboundSlots; i += 1) {
      const slotTime = outboundTimeRing[i];
      if (slotTime === -Infinity) continue;
      const age = nowMs - slotTime;
      if (age > config.outboundWindowMs) {
        outboundTimeRing[i] = -Infinity;
        outboundRmsRing[i] = 0;
      } else if (age >= 0 && outboundRmsRing[i] > peak) {
        peak = outboundRmsRing[i];
      }
    }
    return peak;
  }

  function updateAdaptiveEcho(peak300ms, speechBandRms, nowMs) {
    if (!config.adaptiveEcho) return 0;
    if (speechBandRms < config.quietFloorFactor * config.bargeInRms) {
      quietMs = Math.min(quietMs + FRAME_MS, config.quietRearmMs);
    } else {
      quietMs = 0;
    }
    if (peak300ms >= config.outboundActiveFloor) {
      heldPeak = peak300ms;
      outboundQuietSinceMs = null;
      return heldPeak;
    }
    if (heldPeak > 0) {
      if (outboundQuietSinceMs === null) outboundQuietSinceMs = nowMs;
      if (quietMs >= config.quietRearmMs) {
        heldPeak = 0; outboundQuietSinceMs = null; quietMs = 0;
        stats.quietRearms += 1;
      } else if (nowMs - outboundQuietSinceMs >= config.stuckGateCapMs) {
        heldPeak = 0; outboundQuietSinceMs = null; quietMs = 0;
        stats.stuckGateResets += 1;
      }
    }
    return heldPeak;
  }

  function updateIdleNoiseFloor(speechBandRms, ctx) {
    if (!config.noiseFloorAdaptation) return;
    if (ctx.playbackActive || ctx.nowMs < echoGraceUntilMs || heldPeak > 0) return;
    const allowed = typeof ctx.neuralSpeaking === "boolean"
      ? !ctx.neuralSpeaking
      : speechBandRms < 1.5 * config.bargeInRms;
    if (!allowed) return;
    noiseFloorRing[noiseFloorHead] = speechBandRms;
    noiseFloorHead = (noiseFloorHead + 1) % config.noiseFloorWindowFrames;
    if (noiseFloorCount < config.noiseFloorWindowFrames) noiseFloorCount += 1;
    const median = computeMedian(noiseFloorRing, noiseFloorCount, noiseFloorScratch);
    noiseFloorRms = Math.min(config.noiseFloorCap, Math.max(0, median));
  }

  function suppressNonSpeech(speechBandRms, effectiveBargeInRms, decision) {
    consecutiveSpeechMs = 0;
    if (speechBandRms <= effectiveBargeInRms) {
      stats.belowThreshold += 1;
      return decision({ suppressedReason: "below_threshold" });
    }
    stats.neuralSuppressed += 1;
    return decision({ suppressedReason: "neural_vad" });
  }

  function processFrame(pcm, { nowMs = 0, playbackActive = false, neuralSpeaking } = {}) {
    if (!config.enabled) {
      return {
        pcm, speechBandRms: null, sustainedMs: 0, shouldBargeIn: false, suppressedReason: "disabled",
        effectiveBargeInRms: config.bargeInRms, outboundPeakRms: 0, noiseFloorRms: 0,
        shouldPause: false, shouldResume: false, idleSpeechOnset: false,
      };
    }
    const filtered = hpf.processFrame(pcm);
    stats.framesProcessed += 1;
    const outboundPcm = config.filterInboundAudio ? filtered.pcm : pcm;
    const peak300ms = scanOutboundPeak(nowMs);
    const activePeak = updateAdaptiveEcho(peak300ms, filtered.rms, nowMs);
    updateIdleNoiseFloor(filtered.rms, { playbackActive, neuralSpeaking, nowMs });

    const effectiveBargeInRms = Math.min(
      config.maxBargeInRms,
      Math.max(
        config.bargeInRms,
        config.noiseFloorAdaptation ? config.noiseFloorScale * noiseFloorRms : 0,
        config.adaptiveEcho ? config.bargeInRms + config.echoScale * activePeak : 0,
      ),
    );
    const isSpeech = filtered.rms > effectiveBargeInRms && neuralSpeaking !== false;
    const decision = (overrides) => ({
      pcm: outboundPcm, speechBandRms: filtered.rms, sustainedMs: 0, shouldBargeIn: false,
      suppressedReason: null, effectiveBargeInRms, outboundPeakRms: peak300ms, noiseFloorRms,
      shouldPause: false, shouldResume: false, idleSpeechOnset: false, ...overrides,
    });

    if (!playbackActive) {
      consecutiveSpeechMs = 0; pauseActive = false; pauseSilenceMs = 0;
      idleSpeechMs = nowMs >= echoGraceUntilMs && isSpeech ? idleSpeechMs + FRAME_MS : 0;
      return decision({ suppressedReason: "not_playing", idleSpeechOnset: idleSpeechMs >= config.idleOnsetMs });
    }
    idleSpeechMs = 0;
    if (nowMs < echoGraceUntilMs) {
      consecutiveSpeechMs = 0; pauseActive = false; pauseSilenceMs = 0;
      stats.echoGraceSuppressed += 1;
      return decision({ suppressedReason: "echo_tail_grace" });
    }
    if (config.pauseFirst && pauseActive) {
      if (isSpeech) {
        consecutiveSpeechMs += FRAME_MS; pauseSilenceMs = 0;
        return decision({ sustainedMs: consecutiveSpeechMs, suppressedReason: "paused" });
      }
      consecutiveSpeechMs = 0; pauseSilenceMs += FRAME_MS;
      if (pauseSilenceMs >= config.resumeSilenceMs) {
        pauseActive = false; pauseSilenceMs = 0; stats.resumesTriggered += 1;
        return decision({ shouldResume: true });
      }
      return decision({ suppressedReason: "paused" });
    }
    if (!isSpeech) return suppressNonSpeech(filtered.rms, effectiveBargeInRms, decision);

    consecutiveSpeechMs += FRAME_MS;
    if (config.pauseFirst) {
      if (consecutiveSpeechMs >= config.pauseTriggerMs) {
        pauseActive = true; pauseSilenceMs = 0; stats.pausesTriggered += 1;
        return decision({ sustainedMs: consecutiveSpeechMs, shouldPause: true });
      }
    } else if (consecutiveSpeechMs >= config.sustainedMs) {
      stats.triggered += 1;
      return decision({ sustainedMs: consecutiveSpeechMs, shouldBargeIn: true });
    }
    stats.transientSuppressed += 1;
    return decision({ sustainedMs: consecutiveSpeechMs, suppressedReason: "transient" });
  }

  function notePlaybackEnded(nowMs) {
    consecutiveSpeechMs = 0; pauseActive = false; pauseSilenceMs = 0;
    if (config.enabled && Number.isFinite(nowMs)) {
      echoGraceUntilMs = Math.max(echoGraceUntilMs, nowMs + config.echoTailGraceMs);
    }
  }

  function reset() {
    hpf?.reset();
    consecutiveSpeechMs = 0; echoGraceUntilMs = 0;
    outboundRmsRing.fill(0); outboundTimeRing.fill(-Infinity); outboundHead = 0;
    heldPeak = 0; outboundQuietSinceMs = null; quietMs = 0;
    noiseFloorRing.fill(0); noiseFloorHead = 0; noiseFloorCount = 0; noiseFloorRms = 0;
    pauseActive = false; pauseSilenceMs = 0; idleSpeechMs = 0;
  }

  function snapshot() {
    return {
      config, consecutiveSpeechMs, echoGraceUntilMs, heldPeak, noiseFloorRms,
      paused: pauseActive, stats: { ...stats },
    };
  }

  return {
    config, processFrame, noteOutboundFrame, notePlaybackEnded,
    noteBargeInTriggered: notePlaybackEnded, reset, snapshot,
  };
}
