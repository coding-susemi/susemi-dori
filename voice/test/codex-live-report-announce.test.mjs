// allow: SIZE_OK - comprehensive offline tests for proactive report announcements, watcher lifecycle,
// secret/path masking, barge-in/owner-speech safety, typing-mute, reconnect buffering, and CLI flags.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { appendFileSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { FRAME_BYTES } from "../src/core/pcm.mjs";
import {
  CALL_LOG_EVENTS,
  V4_CALL_LOG_EVENTS,
  parseCodexDiscordArgs,
  resolveCallNoiseOptions,
  resolveCallV4Options,
  resolveReportAnnounceFile,
} from "../src/cli/codex-discord.mjs";
import { createCodexDiscordCall } from "../src/front/codex-discord-call.mjs";
import {
  ANNOUNCEMENT_KINDS,
  DEFAULT_ANNOUNCE_POLL_MS,
  appendVoiceAnnouncement,
  createReportAnnounceWatcher,
  defaultReportAnnouncePath,
} from "../src/front/report-watcher.mjs";
import { SECRET_NOTICE } from "../src/front/voice-filter.mjs";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli", "codex-discord.mjs");
const OWNER = "682201334220324894";
const GUILD = "1471365369813008481";
const VOICE_CH = "1471365370723176550";
const CONFIRM_CH = "1494005374494310602";

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), "voice-report-announce-"));
}

function fakeClock(start = 10_000) {
  let now = start;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => now,
    timerCount: () => timers.size,
    setTimeout(fn, ms) {
      const id = nextId++;
      timers.set(id, { fn, at: now + Math.max(0, ms) });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    advance(ms) {
      const target = now + ms;
      while (true) {
        let soonest = null;
        for (const [id, entry] of timers) {
          if (entry.at <= target && (soonest === null || entry.at < soonest.at || (entry.at === soonest.at && id < soonest.id))) {
            soonest = { id, ...entry };
          }
        }
        if (soonest === null) break;
        now = soonest.at;
        timers.delete(soonest.id);
        soonest.fn();
      }
      now = target;
    },
  };
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolveTick) => setImmediate(resolveTick));
  }
}

function waitForEvent(emitter, event, predicate = () => true, timeoutMs = 2_000) {
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      emitter.off(event, onEvent);
      rejectPromise(new Error(`timed out waiting for ${event}`));
    }, timeoutMs);
    timer.unref?.();
    const onEvent = (payload) => {
      if (!predicate(payload)) return;
      clearTimeout(timer);
      emitter.off(event, onEvent);
      resolvePromise(payload);
    };
    emitter.on(event, onEvent);
  });
}

function toneFrame(freqHz = 700, amp = 18_000) {
  const pcm = Buffer.alloc(FRAME_BYTES);
  const samples = FRAME_BYTES / 4;
  for (let i = 0; i < samples; i += 1) {
    const sample = Math.max(-32768, Math.min(32767, Math.round(Math.sin((2 * Math.PI * freqHz * i) / 48_000) * amp)));
    pcm.writeInt16LE(sample, i * 4);
    pcm.writeInt16LE(sample, i * 4 + 2);
  }
  return { pcm };
}

function createHarness({
  clock = fakeClock(),
  reportAnnounceFile = null,
  reportAnnouncePollMs = 25,
  ownerSpeechQuietMs = 600,
  voiceFilter = { enabled: true },
  typingMute = { enabled: true, quietWindowMs: 90_000, holdTtlMs: 30_000, maxHeld: 4, guildScope: false },
  reconnect = { enabled: true, maxAttempts: 3, maxTotalMs: 10_000, baseDelayMs: 0, maxDelayMs: 0, jitterRatio: 0, postRecoveryFlushDelayMs: 0 },
  noiseGuard = { enabled: true, adaptiveEcho: false, noiseFloorAdaptation: false, pauseFirst: false },
} = {}) {
  const discordClient = new EventEmitter();
  const duplex = new EventEmitter();
  duplex.session = { client: discordClient };
  duplex.fault = null;
  duplex.writePcm48 = () => FRAME_BYTES;
  duplex.stopPlayback = () => true;
  duplex.finishPlayback = () => true;
  duplex.detachMedia = () => true;
  duplex.waitForRecovery = async () => ({ ok: true });
  duplex.checkGates = () => null;
  duplex.close = async () => {};

  const appServer = new EventEmitter();
  appServer.closed = false;
  appServer.start = async () => ({ version: "0.172.0" });
  appServer.startThread = async () => ({ threadId: "thr-announce" });
  appServer.startRealtime = async (params) => {
    const ok = await params.mediaReady("v=0-answer", () => {});
    if (!ok) throw Object.assign(new Error("refused"), { code: "LIVE_START_FAILED" });
    return { threadId: "thr-announce", realtimeSessionId: "rt-announce" };
  };
  appServer.confirmBackingGuard = async () => ({ threadId: "thr-announce", turnId: "turn-1", status: "interrupted", items: 0 });
  appServer.backingGuardState = () => ({ armed: true, unsafe: false, unsettled: false });
  appServer.close = async () => { appServer.closed = true; };

  const rtc = new EventEmitter();
  rtc.ready = Promise.resolve({ sidecar: "ready" });
  rtc.closed = false;
  rtc.createOffer = async () => ({ type: "offer", sdp: "v=0-offer" });
  rtc.setAnswer = async () => ({ accepted: true });
  rtc.waitForConnected = async () => ({ state: "connected", channel: "open" });
  rtc.sendAudio = () => true;
  rtc.sendEvent = async () => ({ sent: true });
  rtc.flushOutbound = async () => ({ flushed: true });
  rtc.close = async () => { rtc.closed = true; return { closed: true }; };

  const spoken = [];
  const appended = [];

  const call = createCodexDiscordCall({
    call: {
      bodySession: "sess-announce",
      guildId: GUILD,
      channelId: VOICE_CH,
      ownerId: OWNER,
      confirmChannelId: CONFIRM_CH,
      noiseGuard,
      speechDrain: { enabled: true, startGraceMs: 2_000, drainTimeoutMs: 5_000 },
      reconnect,
      voiceFilter,
      typingMute,
      reportAnnounceFile,
      reportAnnouncePollMs,
      ownerSpeechQuietMs,
    },
    adapters: {
      clock,
      openDuplex: async () => duplex,
      createAppServer: () => appServer,
      createRtcClient: () => rtc,
      connectBody: async () => ({ client: {}, close: () => {} }),
      speakNotice: async (notice) => { spoken.push(notice); },
      appendText: async (text, notice) => { appended.push({ text, notice }); },
    },
  });

  return { call, clock, duplex, discordClient, appServer, rtc, spoken, appended };
}

describe("report-watcher module (appendVoiceAnnouncement & createReportAnnounceWatcher)", () => {
  it("skips baseline entries, delivers newly appended entries, handles partial UTF-8 lines, rotation, and malformed JSON", async () => {
    const dir = makeTempDir();
    try {
      const filePath = join(dir, "nested", "voice-announcements.jsonl");
      appendVoiceAnnouncement(filePath, { id: "old-1", kind: "periodic_report", text: "과거 보고 1" });
      appendVoiceAnnouncement(filePath, { id: "old-2", kind: "completion_report", text: "과거 보고 2" });

      const received = [];
      const errors = [];
      const watcher = createReportAnnounceWatcher({
        filePath,
        pollIntervalMs: 50,
        watch: true,
        onAnnouncement: (entry) => { received.push(entry); },
        onError: (err) => { errors.push(err); },
      });
      try {
        await watcher.poll();
        assert.equal(received.length, 0, "baseline entries must be skipped");

        // Append valid + duplicate id + invalid JSON + invalid payload.
        const added = appendVoiceAnnouncement(filePath, { id: "new-1", kind: "periodic_report", text: "30분 정기 보고: 빌드 정상" });
        assert.equal(added.id, "new-1");
        assert.equal(added.kind, "periodic_report");
        appendVoiceAnnouncement(filePath, { id: "new-1", kind: "periodic_report", text: "중복 아이디" });
        appendFileSync(filePath, "{broken-json\n", "utf8");
        appendFileSync(filePath, `${JSON.stringify({ id: "bad-1", kind: "periodic_report", text: "   " })}\n`, "utf8");

        // Split multi-byte Korean UTF-8 line across two writes.
        const splitLine = Buffer.from(`${JSON.stringify({ id: "utf8-1", kind: "completion_report", text: "한글 분할 전송 완료" })}\n`, "utf8");
        const mid = Math.floor(splitLine.length / 2);
        appendFileSync(filePath, splitLine.subarray(0, mid));
        await watcher.poll();
        assert.deepEqual(received.map((r) => r.id), ["new-1"]);
        assert.equal(errors.length, 2, "broken JSON and blank text should report to onError");

        appendFileSync(filePath, splitLine.subarray(mid));
        await watcher.poll();
        assert.deepEqual(received.map((r) => r.id), ["new-1", "utf8-1"]);
        assert.equal(received[1].text, "한글 분할 전송 완료");

        // Truncate / rewrite shorter file -> must reset offset and deliver new line.
        writeFileSync(filePath, `${JSON.stringify({ id: "trunc-1", kind: "periodic_report", text: "회전 후 새 보고" })}\n`, "utf8");
        await watcher.poll();
        assert.deepEqual(received.map((r) => r.id), ["new-1", "utf8-1", "trunc-1"]);

        // Unlink and recreate -> must reset offset and deliver new line.
        unlinkSync(filePath);
        await watcher.poll();
        appendVoiceAnnouncement(filePath, { id: "recreate-1", kind: "completion_report", text: "재생성 후 보고" });
        await watcher.poll();
        assert.deepEqual(received.map((r) => r.id), ["new-1", "utf8-1", "trunc-1", "recreate-1"]);
      } finally {
        watcher.stop();
      }

      const snap = watcher.snapshot();
      assert.equal(snap.stopped, true);
      assert.equal(snap.hasTimer, false);
      assert.equal(snap.hasWatcher, false);

      // Further appends after stop() must never be delivered.
      appendVoiceAnnouncement(filePath, { id: "after-stop", kind: "periodic_report", text: "종료 후 보고" });
      await watcher.poll();
      assert.equal(received.length, 4);
      assert.equal(DEFAULT_ANNOUNCE_POLL_MS, 1_000);
      assert.deepEqual(ANNOUNCEMENT_KINDS, ["periodic_report", "completion_report"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles missing file and missing parent dir at startup, then delivers once created", async () => {
    const dir = makeTempDir();
    try {
      const filePath = join(dir, "future-dir", "state", "voice-announcements.jsonl");
      const received = [];
      let resolveFirst;
      const firstDelivered = new Promise((res) => { resolveFirst = res; });
      const watcher = createReportAnnounceWatcher({
        filePath,
        pollIntervalMs: 20,
        onAnnouncement: (entry) => {
          received.push(entry);
          if (received.length === 1) resolveFirst(entry);
        },
      });
      try {
        assert.equal(watcher.snapshot().offset, 0);
        assert.equal(watcher.snapshot().hasWatcher, false);
        appendVoiceAnnouncement(filePath, { id: "created-1", kind: "completion_report", text: "신규 파일 첫 보고" });
        const first = await Promise.race([
          firstDelivered,
          new Promise((_, rej) => setTimeout(() => rej(new Error("watcher did not pick up newly created file")), 2_000)),
        ]);
        assert.equal(first.id, "created-1");
        assert.equal(first.text, "신규 파일 첫 보고");
      } finally {
        watcher.stop();
      }
      assert.equal(watcher.snapshot().hasTimer, false);
      assert.equal(watcher.snapshot().hasWatcher, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("codex-discord-call proactive report announcement integration", () => {
  it("auto-announces newly appended reports via speakNotice/appendText, skips baseline, masks secrets/paths, and cleans up on stop()", async () => {
    const dir = makeTempDir();
    try {
      const filePath = join(dir, "voice-announcements.jsonl");
      appendVoiceAnnouncement(filePath, { id: "base-1", kind: "periodic_report", text: "시작 전 과거 보고" });

      const h = createHarness({ reportAnnounceFile: filePath, reportAnnouncePollMs: 20 });
      await h.call.start();
      assert.equal(h.call.state, "LIVE");
      assert.equal(h.call.snapshot().reportAnnounce.active, true);
      assert.equal(h.spoken.length, 0, "baseline entry must not be spoken");

      // 1. Clean periodic report appended -> auto-spoken.
      const p1 = waitForEvent(h.call, "report-announced", (e) => e.id === "rep-1");
      appendVoiceAnnouncement(filePath, { id: "rep-1", kind: "periodic_report", text: "정기 보고: 레인 두 개 모두 정상 진행 중이야" });
      const ev1 = await p1;
      assert.equal(ev1.delivered, true);
      assert.equal(h.spoken.length, 1);
      assert.equal(h.spoken[0].kind, "periodic_report");
      assert.equal(h.spoken[0].text, "정기 보고: 레인 두 개 모두 정상 진행 중이야");
      assert.equal(h.appended.length, 1);

      // 2. Secret + Windows/POSIX local paths -> masked out, clean Korean sentence still spoken.
      const p2 = waitForEvent(h.call, "report-announced", (e) => e.id === "rep-secret-path");
      appendVoiceAnnouncement(filePath, {
        id: "rep-secret-path",
        kind: "completion_report",
        text: "작업 끝났어 sk-secret1234567890123456 C:\\Users\\alice\\private\\repo\\a.mjs /home/alice/.env https://internal.example.com/tok",
      });
      const ev2 = await p2;
      assert.equal(ev2.delivered, true);
      const lastSpoken = h.spoken.at(-1).text;
      assert.equal(lastSpoken, "작업 끝났어");
      assert.doesNotMatch(lastSpoken, /sk-secret|Users|alice|private|\/home|https?:\/\/|REDACTED/i);

      // 3. Secret-only report -> canned SECRET_NOTICE, never leaks secret.
      const p3 = waitForEvent(h.call, "report-announced", (e) => e.id === "rep-secret-only");
      appendVoiceAnnouncement(filePath, { id: "rep-secret-only", kind: "periodic_report", text: "Bearer supersecretvalue123456" });
      const ev3 = await p3;
      assert.equal(ev3.delivered, true);
      assert.equal(h.spoken.at(-1).text, SECRET_NOTICE);
      assert.doesNotMatch(h.spoken.at(-1).text, /supersecretvalue/i);

      // 4. Path-only report & [skip] marker -> suppressed cleanly, never spoken.
      const beforeCount = h.spoken.length;
      const p4 = waitForEvent(h.call, "report-announced", (e) => e.id === "rep-path-only");
      appendVoiceAnnouncement(filePath, { id: "rep-path-only", kind: "periodic_report", text: "C:\\Users\\alice\\secret\\config.json" });
      const ev4 = await p4;
      assert.equal(ev4.delivered, false);
      assert.equal(ev4.suppressed, true);

      const p5 = waitForEvent(h.call, "report-announced", (e) => e.id === "rep-skip");
      appendVoiceAnnouncement(filePath, { id: "rep-skip", kind: "periodic_report", text: "[skip] 내부 상태 갱신" });
      const ev5 = await p5;
      assert.equal(ev5.delivered, false);
      assert.equal(ev5.suppressed, true);
      assert.equal(h.spoken.length, beforeCount);

      // 5. stop() releases watcher/timer with zero leaks.
      await h.call.stop();
      const snap = h.call.snapshot();
      assert.equal(snap.reportAnnounce.active, false);
      assert.equal(snap.reportAnnounce.hasTimer, false);
      assert.equal(snap.reportAnnounce.hasWatcher, false);
      assert.equal(h.clock.timerCount(), 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("respects playback drain, owner barge-in/speech quiet window, typing mute, and reconnect buffering", async () => {
    const h = createHarness({ ownerSpeechQuietMs: 600 });
    await h.call.start();

    // A. Active playback + owner barge-in: report must wait for BOTH playback end AND owner quiet window.
    h.rtc.emit("event", { kind: "turn.created" });
    h.rtc.emit("frame", toneFrame(500, 4_000));
    assert.equal(h.call.snapshot().playback.active, true);

    const pendingAfterBargeIn = h.call.announceReport({
      id: "after-barge",
      kind: "periodic_report",
      text: "말 끊기 뒤 안전 발화",
    });
    await flushMicrotasks();
    assert.equal(h.spoken.length, 0, "must wait while playback is active");

    // Owner interrupts playback via barge-in.
    const cut = await h.call.bargeIn();
    assert.equal(cut.cut, true);
    await flushMicrotasks();
    assert.equal(h.spoken.length, 0, "must NOT speak immediately while owner just barged in");

    // Halfway through quiet window: still waiting.
    h.clock.advance(599);
    await flushMicrotasks();
    assert.equal(h.spoken.length, 0);

    // Owner finishes speaking (quiet window elapses) -> now speaks safely.
    h.clock.advance(1);
    const resAfterBarge = await pendingAfterBargeIn;
    assert.equal(resAfterBarge.delivered, true);
    assert.equal(h.spoken.length, 1);
    assert.equal(h.spoken[0].text, "말 끊기 뒤 안전 발화");

    // B. Typing mute: drops routine periodic_report, holds completion_report, bypasses explicit 🔊, flushes held on owner speech.
    h.discordClient.emit("typingStart", { user: { id: OWNER }, guild: { id: GUILD }, channel: { id: CONFIRM_CH } });
    assert.equal(h.call.snapshot().typingMute.typingActive, true);

    const dropped = await h.call.announceReport({ id: "tm-drop", kind: "periodic_report", text: "정기 보고 진행 중" });
    assert.equal(dropped.delivered, false);
    assert.equal(dropped.dropped, true);

    const held = await h.call.announceReport({ id: "tm-hold", kind: "completion_report", text: "빌드 완료 보고" });
    assert.equal(held.delivered, false);
    assert.equal(held.held, true);
    assert.equal(h.call.snapshot().typingMute.heldCount, 1);

    const bypassed = await h.call.announceReport({ id: "tm-bypass", kind: "periodic_report", text: "🔊 긴급 보고 확인해 줘" });
    assert.equal(bypassed.delivered, true);
    assert.equal(h.spoken.at(-1).text, "긴급 보고 확인해 줘");

    // Owner speaks (transcript event) -> unmutes and flushes held completion_report.
    h.rtc.emit("event", { kind: "input_transcript.added", text: "응 다 들었어" });
    await flushMicrotasks();
    assert.equal(h.call.snapshot().typingMute.typingActive, false);
    assert.equal(h.call.snapshot().typingMute.heldCount, 0);
    assert.equal(h.spoken.at(-1).text, "빌드 완료 보고");

    // C. Reconnecting buffers report and delivers after recovery.
    const spokenBeforeReconnect = h.spoken.length;
    let releaseRecovery;
    h.duplex.waitForRecovery = () => new Promise((res) => { releaseRecovery = () => res({ ok: true }); });
    h.duplex.emit("reconnecting", { reason: "DISCONNECTED" });
    await flushMicrotasks();
    assert.equal(h.call.state, "RECONNECTING");

    const buffered = await h.call.announceReport({ id: "rec-1", kind: "completion_report", text: "재연결 중 도착한 완료 보고" });
    assert.equal(buffered.delivered, true);
    assert.equal(buffered.buffered, true);
    assert.equal(h.spoken.length, spokenBeforeReconnect);

    releaseRecovery();
    await h.call.waitForState("LIVE", { timeoutMs: 2_000 });
    await flushMicrotasks();
    assert.equal(h.spoken.length, spokenBeforeReconnect + 1);
    assert.equal(h.spoken.at(-1).text, "재연결 중 도착한 완료 보고");

    await h.call.stop();
    assert.equal(h.clock.timerCount(), 0, "no timers may remain after stop()");
  });
});

describe("codex-discord CLI --report-announce-file contract & backwards compatibility", () => {
  it("parses --report-announce-file and --no-report-announce while preserving existing CLI contracts", () => {
    const def = parseCodexDiscordArgs([]);
    assert.deepEqual(def.errors, []);
    assert.equal(def.options.reportAnnounceFile, null);
    assert.equal(def.options.noReportAnnounce, false);

    // Default resolution: env > ~/.dori/state/voice-announcements.jsonl
    const fakeHome = resolve("/tmp/fake-dori-home");
    assert.equal(
      resolveReportAnnounceFile(def.options, {}, { home: fakeHome }),
      join(fakeHome, ".dori", "state", "voice-announcements.jsonl"),
    );
    assert.equal(
      defaultReportAnnouncePath({ SUSEMI_VOICE_ANNOUNCE_FILE: "/tmp/custom-env.jsonl" }, { home: fakeHome }),
      resolve("/tmp/custom-env.jsonl"),
    );
    assert.equal(
      resolveReportAnnounceFile(def.options, { SUSEMI_VOICE_ANNOUNCE_FILE: "/tmp/custom-env.jsonl" }, { home: fakeHome }),
      resolve("/tmp/custom-env.jsonl"),
    );

    const explicit = parseCodexDiscordArgs(["--report-announce-file", "/tmp/explicit.jsonl"]);
    assert.deepEqual(explicit.errors, []);
    assert.equal(explicit.options.reportAnnounceFile, "/tmp/explicit.jsonl");
    assert.equal(
      resolveReportAnnounceFile(explicit.options, { SUSEMI_VOICE_ANNOUNCE_FILE: "/tmp/custom-env.jsonl" }, { home: fakeHome }),
      resolve("/tmp/explicit.jsonl"),
    );

    const disabled = parseCodexDiscordArgs(["--no-report-announce"]);
    assert.deepEqual(disabled.errors, []);
    assert.equal(disabled.options.noReportAnnounce, true);
    assert.equal(resolveReportAnnounceFile(disabled.options, { SUSEMI_VOICE_ANNOUNCE_FILE: "/tmp/custom-env.jsonl" }, { home: fakeHome }), null);

    // Existing contracts remain intact.
    assert.equal(CALL_LOG_EVENTS.length, 9);
    assert.equal(V4_CALL_LOG_EVENTS.length, 6);
    assert.equal(resolveCallNoiseOptions(def.options).noiseGuard.enabled, true);
    assert.equal("reportAnnounceFile" in resolveCallV4Options(def.options), false);

    const help = spawnSync(process.execPath, [CLI, "--help"], { encoding: "utf8", timeout: 30_000 });
    assert.equal(help.status, 0, help.stderr);
    assert.ok(help.stdout.includes("--report-announce-file"));
    assert.ok(help.stdout.includes("--no-report-announce"));
  });
});
