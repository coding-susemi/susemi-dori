// allow: SIZE_OK — offline deterministic unit suite covering adaptive echo gate, idle floor ring,
// neural VAD gating, pause-first hysteresis, idle speech onset, and config validation for noise-guard.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { FRAME_BYTES, FRAME_MS, PCM, rms } from "../src/core/pcm.mjs";
import {
  createBargeInGuard,
  NOISE_GUARD_DEFAULTS,
  normalizeNoiseGuardConfig,
} from "../src/core/noise-guard.mjs";

/** Synthesize continuous-phase 20 ms 48 kHz stereo s16le sine frames calibrated to target RMS. */
function toneFrames(targetRms, count, { freqHz = 500, startFrame = 0 } = {}) {
  const amplitude = Math.min(32767, Math.round(targetRms * Math.SQRT2 * 32768));
  const samplesPerFrame = FRAME_BYTES / 4;
  const frames = [];
  for (let f = 0; f < count; f += 1) {
    const pcm = Buffer.alloc(FRAME_BYTES);
    for (let s = 0; s < samplesPerFrame; s += 1) {
      const n = (startFrame + f) * samplesPerFrame + s;
      const sample = Math.max(-32768, Math.min(32767, Math.round(amplitude * Math.sin((2 * Math.PI * freqHz * n) / PCM.sampleRate))));
      pcm.writeInt16LE(sample, s * 4);
      pcm.writeInt16LE(sample, s * 4 + 2);
    }
    frames.push(pcm);
  }
  return frames;
}

const SILENT_PCM = Buffer.alloc(FRAME_BYTES);

describe("noise-guard config defaults and boundary validation", () => {
  it("preserves NOISE_GUARD_DEFAULTS verbatim and defaults all v4 adaptive features off", () => {
    assert.deepEqual(NOISE_GUARD_DEFAULTS, {
      highPassCutoffHz: 175,
      bargeInRms: 0.06,
      sustainedMs: 260,
      echoTailGraceMs: 250,
      filterInboundAudio: true,
    });
    const enabled = normalizeNoiseGuardConfig(true);
    assert.equal(enabled.adaptiveEcho, false);
    assert.equal(enabled.noiseFloorAdaptation, false);
    assert.equal(enabled.pauseFirst, false);
    assert.equal(enabled.outboundWindowMs, 300);
    assert.equal(enabled.echoScale, 0.65);
    assert.equal(enabled.maxBargeInRms, 0.32);
    assert.equal(enabled.outboundActiveFloor, 0.02);
    assert.equal(enabled.quietFloorFactor, 0.6);
    assert.equal(enabled.quietRearmMs, 350);
    assert.equal(enabled.stuckGateCapMs, 1200);
    assert.equal(enabled.noiseFloorWindowFrames, 25);
    assert.equal(enabled.noiseFloorScale, 2.2);
    assert.equal(enabled.noiseFloorCap, 0.15);
    assert.equal(enabled.pauseTriggerMs, 160);
    assert.equal(enabled.resumeSilenceMs, 180);
    assert.equal(enabled.idleOnsetMs, 160);
  });

  it("rejects malformed adaptive options with RangeError or TypeError", () => {
    const invalidCases = [
      [{ bargeInRms: 0.1, maxBargeInRms: 0.08 }, RangeError],
      [{ maxBargeInRms: 0.05 }, RangeError],
      [{ maxBargeInRms: 1.1 }, RangeError],
      [{ outboundActiveFloor: 1.5 }, RangeError],
      [{ noiseFloorCap: 1.2 }, RangeError],
      [{ outboundWindowMs: 0 }, TypeError],
      [{ outboundWindowMs: -50 }, TypeError],
      [{ outboundWindowMs: Number.NaN }, TypeError],
      [{ echoScale: -0.1 }, TypeError],
      [{ quietFloorFactor: 0 }, TypeError],
      [{ quietRearmMs: -1 }, TypeError],
      [{ stuckGateCapMs: Number.NaN }, TypeError],
      [{ noiseFloorWindowFrames: 0 }, TypeError],
      [{ noiseFloorWindowFrames: 12.5 }, TypeError],
      [{ noiseFloorScale: -1 }, TypeError],
      [{ noiseFloorCap: -0.05 }, TypeError],
      [{ pauseTriggerMs: 0 }, TypeError],
      [{ resumeSilenceMs: -20 }, TypeError],
      [{ idleOnsetMs: Number.NaN }, TypeError],
    ];
    for (const [cfg, ErrorClass] of invalidCases) {
      assert.throws(() => normalizeNoiseGuardConfig(cfg), ErrorClass, `expected throw for ${JSON.stringify(cfg)}`);
    }
    const guard = createBargeInGuard({ enabled: true, adaptiveEcho: true });
    assert.throws(() => guard.noteOutboundFrame(Buffer.alloc(16), 0), TypeError);
  });
});

describe("outbound-adaptive echo gate", () => {
  it("lifts threshold to ~0.19 on ~0.20 outbound, rejects 0.14 echo, triggers on 0.28 close-talk, and caps at maxBargeInRms", () => {
    const guard = createBargeInGuard({ enabled: true, adaptiveEcho: true });
    const outbound = toneFrames(0.2, 20);
    const echo = toneFrames(0.14, 20);
    let nowMs = 1_000;
    let last = null;
    for (let i = 0; i < 20; i += 1) {
      guard.noteOutboundFrame(outbound[i], nowMs);
      last = guard.processFrame(echo[i], { nowMs, playbackActive: true });
      assert.equal(last.shouldBargeIn, false, `0.14 echo at frame ${i} must not trigger barge-in`);
      nowMs += FRAME_MS;
    }
    assert.ok(Math.abs(last.outboundPeakRms - 0.2) < 0.005, `expected outboundPeakRms ~0.20, got ${last.outboundPeakRms}`);
    assert.ok(Math.abs(last.effectiveBargeInRms - 0.19) < 0.005, `expected effectiveBargeInRms ~0.19, got ${last.effectiveBargeInRms}`);

    const closeTalk = toneFrames(0.28, 15);
    let triggeredAt = -1;
    for (let i = 0; i < closeTalk.length; i += 1) {
      guard.noteOutboundFrame(outbound[i % outbound.length], nowMs);
      last = guard.processFrame(closeTalk[i], { nowMs, playbackActive: true });
      if (last.shouldBargeIn && triggeredAt === -1) triggeredAt = i;
      nowMs += FRAME_MS;
    }
    assert.equal(triggeredAt, 12, "0.28 close-talk must trigger on 13th consecutive frame (260 ms)");

    const loudOutbound = toneFrames(0.5, 2)[0];
    guard.noteOutboundFrame(loudOutbound, nowMs);
    const capped = guard.processFrame(SILENT_PCM, { nowMs, playbackActive: true });
    assert.equal(capped.effectiveBargeInRms, 0.32, "effectiveBargeInRms must cap at maxBargeInRms (0.32)");
  });

  it("measures outbound raw RMS statelessly without perturbing inbound HPF state and ignores sub-floor outbound", () => {
    const withOutbound = createBargeInGuard({ enabled: true, adaptiveEcho: true });
    const withoutOutbound = createBargeInGuard({ enabled: true, adaptiveEcho: true });
    const bassOutbound = toneFrames(0.2, 5, { freqHz: 80 });
    const inbound = toneFrames(0.1, 5, { freqHz: 500 });
    for (let i = 0; i < 5; i += 1) {
      const recorded = withOutbound.noteOutboundFrame(bassOutbound[i], i * FRAME_MS);
      const expectedRaw = rms({ pcm: bassOutbound[i] });
      assert.ok(expectedRaw > 0.17 && Math.abs(recorded - expectedRaw) < 1e-9, "80 Hz outbound must use raw RMS, not inbound HPF");
      const a = withOutbound.processFrame(inbound[i], { nowMs: i * FRAME_MS, playbackActive: true });
      const b = withoutOutbound.processFrame(inbound[i], { nowMs: i * FRAME_MS, playbackActive: true });
      assert.ok(a.pcm.equals(b.pcm), "noteOutboundFrame must never mutate inbound HPF state");
      assert.equal(a.speechBandRms, b.speechBandRms);
    }

    const quietGuard = createBargeInGuard({ enabled: true, adaptiveEcho: true });
    quietGuard.noteOutboundFrame(toneFrames(0.01, 1)[0], 0);
    const res = quietGuard.processFrame(SILENT_PCM, { nowMs: 0, playbackActive: true });
    assert.equal(res.effectiveBargeInRms, 0.06, "outbound below outboundActiveFloor (0.02) must not latch heldPeak");
    assert.equal(quietGuard.snapshot().heldPeak, 0);
  });

  it("expires 300 ms outbound ring slots and rearms heldPeak after 350 ms of quiet (< 0.036)", () => {
    const guard = createBargeInGuard({ enabled: true, adaptiveEcho: true });
    const outbound = toneFrames(0.2, 10);
    let nowMs = 0;
    for (let i = 0; i < 10; i += 1) {
      guard.noteOutboundFrame(outbound[i], nowMs);
      guard.processFrame(SILENT_PCM, { nowMs, playbackActive: true });
      nowMs += FRAME_MS;
    }
    // Last outbound was at t = 180 ms; at t = 480 ms (age === 300 ms) slot is still active.
    let res = null;
    while (nowMs <= 480) {
      res = guard.processFrame(SILENT_PCM, { nowMs, playbackActive: true });
      nowMs += FRAME_MS;
    }
    assert.ok(res.outboundPeakRms > 0.19, "outbound peak must still hold at age === 300 ms");
    assert.ok(res.effectiveBargeInRms > 0.18);

    // At t = 500 ms (age === 320 ms > 300 ms) ring expires and >350 ms quiet rearms heldPeak immediately.
    res = guard.processFrame(SILENT_PCM, { nowMs: 500, playbackActive: true });
    assert.equal(res.outboundPeakRms, 0);
    assert.equal(res.effectiveBargeInRms, 0.06);
    assert.equal(guard.snapshot().stats.quietRearms, 1);

    // With echo active through outbound-quiet onset, heldPeak must wait a full 350 ms of quiet.
    const guardEcho = createBargeInGuard({ enabled: true, adaptiveEcho: true });
    const echo = toneFrames(0.14, 20);
    guardEcho.noteOutboundFrame(outbound[0], 0);
    for (let t = 0; t <= 300; t += FRAME_MS) {
      guardEcho.processFrame(echo[(t / FRAME_MS) % echo.length], { nowMs: t, playbackActive: true });
    }
    // t = 320: outbound expired, echo stops -> quiet counter starts (17 frames = 340 ms still held, 18th = 360 ms rearms).
    for (let i = 0; i < 17; i += 1) {
      res = guardEcho.processFrame(SILENT_PCM, { nowMs: 320 + i * FRAME_MS, playbackActive: true });
      assert.equal(res.outboundPeakRms, 0);
      assert.ok(res.effectiveBargeInRms > 0.18, `heldPeak must stay latched at ${(i + 1) * FRAME_MS} ms quiet`);
    }
    assert.equal(guardEcho.snapshot().stats.quietRearms, 0);
    res = guardEcho.processFrame(SILENT_PCM, { nowMs: 320 + 17 * FRAME_MS, playbackActive: true });
    assert.equal(res.effectiveBargeInRms, 0.06);
    assert.equal(guardEcho.snapshot().stats.quietRearms, 1);
  });

  it("anchors stuckGateCapMs (1200 ms) to outbound-quiet onset and resets heldPeak under persistent noise", () => {
    const guard = createBargeInGuard({ enabled: true, adaptiveEcho: true });
    const outbound = toneFrames(0.2, 100);
    const roadNoise = toneFrames(0.05, 150); // >= 0.6 * 0.06 (0.036), prevents quiet rearm
    let nowMs = 0;
    // Continuous 2000 ms outbound under road noise must NEVER trip stuckGateResets while outbound is active.
    for (let i = 0; i < 100; i += 1) {
      guard.noteOutboundFrame(outbound[i], nowMs);
      guard.processFrame(roadNoise[i], { nowMs, playbackActive: true });
      nowMs += FRAME_MS;
    }
    assert.equal(guard.snapshot().stats.stuckGateResets, 0);

    // Last outbound at t = 1980 ms; ring expires at t = 2300 ms (outbound-quiet onset).
    while (nowMs < 2300) {
      const r = guard.processFrame(roadNoise[(nowMs / FRAME_MS) % roadNoise.length], { nowMs, playbackActive: true });
      assert.ok(r.outboundPeakRms > 0.19);
      nowMs += FRAME_MS;
    }
    const onset = guard.processFrame(roadNoise[0], { nowMs: 2300, playbackActive: true });
    assert.equal(onset.outboundPeakRms, 0);
    assert.ok(onset.effectiveBargeInRms > 0.18);

    // 1180 ms after outbound-quiet onset -> still held, 0 resets.
    for (let t = 2320; t <= 3480; t += FRAME_MS) {
      const r = guard.processFrame(roadNoise[(t / FRAME_MS) % roadNoise.length], { nowMs: t, playbackActive: true });
      assert.ok(r.effectiveBargeInRms > 0.18);
    }
    assert.equal(guard.snapshot().stats.stuckGateResets, 0);

    // Exactly 1200 ms after outbound-quiet onset (t = 3500 ms) -> stuck gate resets cleanly!
    const resetRes = guard.processFrame(roadNoise[1], { nowMs: 3500, playbackActive: true });
    assert.equal(resetRes.effectiveBargeInRms, 0.06);
    assert.equal(guard.snapshot().stats.stuckGateResets, 1);
    assert.equal(guard.snapshot().stats.quietRearms, 0);
  });
});

describe("idle noise-floor median ring", () => {
  it("tracks ~0.04 idle median while ignoring a 0.30 click, respects bargeInRms floor and 0.15 cap", () => {
    const guard = createBargeInGuard({ enabled: true, noiseFloorAdaptation: true });
    const idleFrames = toneFrames(0.04, 25);
    const click = toneFrames(0.3, 1)[0];
    let nowMs = 0;
    let last = null;
    for (let i = 0; i < 25; i += 1) {
      const frame = i === 12 ? click : idleFrames[i];
      last = guard.processFrame(frame, { nowMs, playbackActive: false });
      nowMs += FRAME_MS;
    }
    assert.ok(Math.abs(last.noiseFloorRms - 0.04) < 0.004, `expected idle median ~0.04, got ${last.noiseFloorRms}`);
    assert.ok(Math.abs(last.effectiveBargeInRms - 2.2 * last.noiseFloorRms) < 0.001);
    assert.ok(last.effectiveBargeInRms > 0.08 && last.effectiveBargeInRms < 0.095);

    // Quiet room (~0.01) never lowers effectiveBargeInRms below bargeInRms (0.06).
    const quietGuard = createBargeInGuard({ enabled: true, noiseFloorAdaptation: true });
    const quietFrames = toneFrames(0.01, 25);
    for (let i = 0; i < 25; i += 1) {
      last = quietGuard.processFrame(quietFrames[i], { nowMs: i * FRAME_MS, playbackActive: false });
    }
    assert.ok(last.noiseFloorRms < 0.015);
    assert.equal(last.effectiveBargeInRms, 0.06);

    // Very loud non-speech roar (0.22 with neuralSpeaking: false) clamps noiseFloorRms to noiseFloorCap (0.15).
    const roarGuard = createBargeInGuard({ enabled: true, noiseFloorAdaptation: true });
    const roar = toneFrames(0.22, 25);
    for (let i = 0; i < 25; i += 1) {
      last = roarGuard.processFrame(roar[i], { nowMs: i * FRAME_MS, playbackActive: false, neuralSpeaking: false });
    }
    assert.equal(last.noiseFloorRms, 0.15);
    assert.equal(last.effectiveBargeInRms, 0.32, "2.2 * 0.15 = 0.33 must clamp at maxBargeInRms (0.32)");
  });

  it("never updates idle floor during playback, neural speech, echo-tail grace, or active heldPeak", () => {
    const guard = createBargeInGuard({ enabled: true, adaptiveEcho: true, noiseFloorAdaptation: true });
    const mid = toneFrames(0.05, 10);
    let nowMs = 0;
    // 1. Playback active
    for (let i = 0; i < 5; i += 1) {
      guard.processFrame(mid[i], { nowMs, playbackActive: true, neuralSpeaking: false });
      nowMs += FRAME_MS;
    }
    assert.equal(guard.snapshot().noiseFloorRms, 0);

    // 2. Neural speech while idle
    for (let i = 0; i < 5; i += 1) {
      guard.processFrame(mid[i], { nowMs, playbackActive: false, neuralSpeaking: true });
      nowMs += FRAME_MS;
    }
    assert.equal(guard.snapshot().noiseFloorRms, 0);

    // 3. Echo-tail grace while idle
    guard.notePlaybackEnded(nowMs);
    for (let i = 0; i < 5; i += 1) {
      guard.processFrame(mid[i], { nowMs, playbackActive: false, neuralSpeaking: false });
      nowMs += FRAME_MS;
    }
    assert.equal(guard.snapshot().noiseFloorRms, 0);

    // 4. Active heldPeak while idle (past echo-tail grace)
    nowMs += 400;
    guard.noteOutboundFrame(toneFrames(0.2, 1)[0], nowMs);
    guard.processFrame(mid[0], { nowMs, playbackActive: false, neuralSpeaking: false });
    assert.ok(guard.snapshot().heldPeak > 0.19);
    assert.equal(guard.snapshot().noiseFloorRms, 0);
  });
});

describe("neural VAD gating, idle speech onset, and pause-first hysteresis", () => {
  it("AND-gates neuralSpeaking boolean and keeps HPF-only behavior when neuralSpeaking is undefined", () => {
    const guard = createBargeInGuard({ enabled: true });
    const speech = toneFrames(0.2, 20);
    let nowMs = 0;
    for (let i = 0; i < 15; i += 1) {
      const r = guard.processFrame(speech[i], { nowMs, playbackActive: true, neuralSpeaking: false });
      assert.equal(r.shouldBargeIn, false);
      assert.equal(r.suppressedReason, "neural_vad");
      nowMs += FRAME_MS;
    }
    // neuralSpeaking: true alone cannot trigger on silence (AND gate).
    const quietWithNeural = guard.processFrame(SILENT_PCM, { nowMs, playbackActive: true, neuralSpeaking: true });
    assert.equal(quietWithNeural.shouldBargeIn, false);
    assert.equal(quietWithNeural.suppressedReason, "below_threshold");
    nowMs += FRAME_MS;

    // neuralSpeaking: undefined falls back to HPF-only and triggers at 260 ms (13 frames).
    let triggered = false;
    for (let i = 0; i < 13; i += 1) {
      const r = guard.processFrame(speech[i], { nowMs, playbackActive: true, neuralSpeaking: undefined });
      if (i < 12) assert.equal(r.shouldBargeIn, false);
      else triggered = r.shouldBargeIn;
      nowMs += FRAME_MS;
    }
    assert.equal(triggered, true);
  });

  it("sets idleSpeechOnset at 160 ms of idle speech while rejecting a 20 ms click", () => {
    const guard = createBargeInGuard({ enabled: true });
    const click = toneFrames(0.25, 1)[0];
    const clickRes = guard.processFrame(click, { nowMs: 0, playbackActive: false });
    assert.equal(clickRes.idleSpeechOnset, false, "single 20 ms click must not set idleSpeechOnset");
    guard.processFrame(SILENT_PCM, { nowMs: 20, playbackActive: false });

    const speech = toneFrames(0.18, 10);
    let nowMs = 40;
    for (let i = 0; i < 8; i += 1) {
      const r = guard.processFrame(speech[i], { nowMs, playbackActive: false });
      if (i < 7) assert.equal(r.idleSpeechOnset, false, `must not trigger before 160 ms (frame ${i})`);
      else assert.equal(r.idleSpeechOnset, true, "8 consecutive frames (160 ms) must set idleSpeechOnset");
      nowMs += FRAME_MS;
    }
    // neuralSpeaking: false resets idleSpeechOnset.
    const blocked = guard.processFrame(speech[8], { nowMs, playbackActive: false, neuralSpeaking: false });
    assert.equal(blocked.idleSpeechOnset, false);
  });

  it("pauses at 160 ms overriding 260 ms cut and resumes after 180 ms silence when pauseFirst is enabled", () => {
    const guard = createBargeInGuard({ enabled: true, pauseFirst: true });
    const cough = toneFrames(0.2, 16); // 320 ms (> 260 ms sustainedMs)
    let nowMs = 0;
    const pauses = [];
    for (let i = 0; i < 16; i += 1) {
      const r = guard.processFrame(cough[i], { nowMs, playbackActive: true });
      assert.equal(r.shouldBargeIn, false, "pauseFirst must override 260 ms hard cut");
      assert.equal(r.shouldResume, false);
      if (r.shouldPause) pauses.push(i);
      nowMs += FRAME_MS;
    }
    assert.deepEqual(pauses, [7], "shouldPause must fire once at frame 7 (160 ms)");
    assert.equal(guard.snapshot().paused, true);

    // 8 frames (160 ms) silence -> still paused; 9th frame (180 ms) -> shouldResume: true!
    for (let i = 0; i < 8; i += 1) {
      const r = guard.processFrame(SILENT_PCM, { nowMs, playbackActive: true });
      assert.equal(r.shouldResume, false);
      nowMs += FRAME_MS;
    }
    const resumed = guard.processFrame(SILENT_PCM, { nowMs, playbackActive: true });
    assert.equal(resumed.shouldResume, true);
    assert.equal(guard.snapshot().paused, false);
    const afterResume = guard.processFrame(SILENT_PCM, { nowMs: nowMs + FRAME_MS, playbackActive: true });
    assert.equal(afterResume.shouldResume, false);
  });

  it("keeps adaptive echo, idle floor, and pause-first inert when opt-in flags are off or guard disabled", () => {
    const defaultGuard = createBargeInGuard(true);
    const loud = toneFrames(0.25, 5);
    defaultGuard.noteOutboundFrame(loud[0], 0);
    const r = defaultGuard.processFrame(toneFrames(0.04, 1)[0], { nowMs: 0, playbackActive: false });
    assert.equal(r.effectiveBargeInRms, 0.06);
    assert.equal(r.noiseFloorRms, 0);
    assert.equal(r.shouldPause, false);
    assert.equal(r.shouldResume, false);

    const disabled = createBargeInGuard(false);
    const d = disabled.processFrame(loud[0], { nowMs: 0, playbackActive: true });
    assert.equal(d.suppressedReason, "disabled");
    assert.equal(d.effectiveBargeInRms, 0.06);
    assert.equal(d.outboundPeakRms, 0);
    assert.equal(d.noiseFloorRms, 0);
    assert.equal(d.shouldPause, false);
    assert.equal(d.shouldResume, false);
    assert.equal(d.idleSpeechOnset, false);
  });
});
