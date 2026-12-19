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
    z1L: 0,
    z2L: 0,
    z1R: 0,
    z2R: 0,
  };
}

function stepChannel(stage, x, isRight) {
  const z1 = isRight ? stage.z1R : stage.z1L;
  const z2 = isRight ? stage.z2R : stage.z2L;
  const y = stage.b0 * x + z1;
  const nextZ1 = stage.b1 * x - stage.a1 * y + z2;
  const nextZ2 = stage.b2 * x - stage.a2 * y;
  if (isRight) {
    stage.z1R = nextZ1;
    stage.z2R = nextZ2;
  } else {
    stage.z1L = nextZ1;
    stage.z2L = nextZ2;
  }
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
    if (!(pcm instanceof Uint8Array) || pcm.byteLength !== FRAME_BYTES) {
      throw new TypeError(`Expected ${FRAME_BYTES}-byte 20 ms 48 kHz stereo s16le PCM`);
    }
    const source = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    const out = Buffer.allocUnsafe(FRAME_BYTES);
    let sumSq = 0;
    const sampleCount = FRAME_BYTES / 2;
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
    return { pcm: out, rms: Math.sqrt(sumSq / sampleCount) };
  }

  function reset() {
    for (const stage of stages) {
      stage.z1L = 0;
      stage.z2L = 0;
      stage.z1R = 0;
      stage.z2R = 0;
    }
  }

  return { sampleRate: sr, cutoffHz: fc, processFrame, reset };
}

/** Parse and freeze a noise-guard configuration at the boundary. */
export function normalizeNoiseGuardConfig(input) {
  if (input === undefined || input === null || input === false) {
    return Object.freeze({ ...NOISE_GUARD_DEFAULTS, enabled: false, filterInboundAudio: false });
  }
  if (input === true) {
    return Object.freeze({ ...NOISE_GUARD_DEFAULTS, enabled: true });
  }
  if (typeof input !== "object") throw new TypeError("noiseGuard must be a boolean or config object");
  const enabled = input.enabled !== false;
  const highPassCutoffHz = input.highPassCutoffHz === undefined
    ? NOISE_GUARD_DEFAULTS.highPassCutoffHz
    : finitePositive(input.highPassCutoffHz, "noiseGuard.highPassCutoffHz");
  if (highPassCutoffHz >= PCM.sampleRate / 2) {
    throw new RangeError(`noiseGuard.highPassCutoffHz must be below ${PCM.sampleRate / 2}`);
  }
  const bargeInRms = input.bargeInRms === undefined
    ? NOISE_GUARD_DEFAULTS.bargeInRms
    : finitePositive(input.bargeInRms, "noiseGuard.bargeInRms");
  if (bargeInRms > 1) throw new RangeError("noiseGuard.bargeInRms must be <= 1");
  const sustainedMs = input.sustainedMs === undefined
    ? NOISE_GUARD_DEFAULTS.sustainedMs
    : finiteNonNegative(input.sustainedMs, "noiseGuard.sustainedMs");
  const echoTailGraceMs = input.echoTailGraceMs === undefined
    ? NOISE_GUARD_DEFAULTS.echoTailGraceMs
    : finiteNonNegative(input.echoTailGraceMs, "noiseGuard.echoTailGraceMs");
  const filterInboundAudio = input.filterInboundAudio === undefined
    ? (enabled ? NOISE_GUARD_DEFAULTS.filterInboundAudio : false)
    : Boolean(input.filterInboundAudio);
  return Object.freeze({ enabled, highPassCutoffHz, bargeInRms, sustainedMs, echoTailGraceMs, filterInboundAudio });
}

/**
 * Stateful speech-band barge-in guard:
 * - Filters every inbound 20 ms frame continuously through the 4th-order HPF.
 * - Requires consecutive speech-band RMS above threshold for >= sustainedMs before barge-in.
 * - Suppresses barge-in for echoTailGraceMs after playback ends or stops.
 */
export function createBargeInGuard(input) {
  const config = normalizeNoiseGuardConfig(input);
  const hpf = config.enabled ? createHighPassFilter({ cutoffHz: config.highPassCutoffHz }) : null;
  let consecutiveSpeechMs = 0;
  let echoGraceUntilMs = 0;
  const stats = {
    framesProcessed: 0,
    echoGraceSuppressed: 0,
    transientSuppressed: 0,
    belowThreshold: 0,
    triggered: 0,
  };

  function processFrame(pcm, { nowMs = 0, playbackActive = false } = {}) {
    if (!config.enabled) {
      return { pcm, speechBandRms: null, sustainedMs: 0, shouldBargeIn: false, suppressedReason: "disabled" };
    }
    const filtered = hpf.processFrame(pcm);
    stats.framesProcessed += 1;
    const outboundPcm = config.filterInboundAudio ? filtered.pcm : pcm;
    if (!playbackActive) {
      consecutiveSpeechMs = 0;
      return { pcm: outboundPcm, speechBandRms: filtered.rms, sustainedMs: 0, shouldBargeIn: false, suppressedReason: "not_playing" };
    }
    if (nowMs < echoGraceUntilMs) {
      consecutiveSpeechMs = 0;
      stats.echoGraceSuppressed += 1;
      return { pcm: outboundPcm, speechBandRms: filtered.rms, sustainedMs: 0, shouldBargeIn: false, suppressedReason: "echo_tail_grace" };
    }
    if (filtered.rms <= config.bargeInRms) {
      consecutiveSpeechMs = 0;
      stats.belowThreshold += 1;
      return { pcm: outboundPcm, speechBandRms: filtered.rms, sustainedMs: 0, shouldBargeIn: false, suppressedReason: "below_threshold" };
    }
    consecutiveSpeechMs += FRAME_MS;
    if (consecutiveSpeechMs >= config.sustainedMs) {
      stats.triggered += 1;
      return { pcm: outboundPcm, speechBandRms: filtered.rms, sustainedMs: consecutiveSpeechMs, shouldBargeIn: true, suppressedReason: null };
    }
    stats.transientSuppressed += 1;
    return { pcm: outboundPcm, speechBandRms: filtered.rms, sustainedMs: consecutiveSpeechMs, shouldBargeIn: false, suppressedReason: "transient" };
  }

  function notePlaybackEnded(nowMs) {
    consecutiveSpeechMs = 0;
    if (config.enabled && Number.isFinite(nowMs)) {
      echoGraceUntilMs = Math.max(echoGraceUntilMs, nowMs + config.echoTailGraceMs);
    }
  }

  function reset() {
    hpf?.reset();
    consecutiveSpeechMs = 0;
    echoGraceUntilMs = 0;
  }

  function snapshot() {
    return {
      config,
      consecutiveSpeechMs,
      echoGraceUntilMs,
      stats: { ...stats },
    };
  }

  return {
    config,
    processFrame,
    notePlaybackEnded,
    noteBargeInTriggered: notePlaybackEnded,
    reset,
    snapshot,
  };
}
