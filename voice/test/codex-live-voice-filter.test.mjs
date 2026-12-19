// allow: SIZE_OK — voice filter precedence, coalescer, and scoped typing-mute coverage needs >250 LOC of cases
import assert from "node:assert/strict";
import test from "node:test";
import { SPEAKABLE_BYTES } from "../src/front/live-status.mjs";
import {
  SECRET_NOTICE,
  VOICE_FILTER_DEFAULTS,
  classifyVoiceText,
  createLaneProgressCoalescer,
  normalizeVoiceFilterConfig,
} from "../src/front/voice-filter.mjs";
import {
  TYPING_MUTE_DEFAULTS,
  createTypingAutoMute,
  normalizeTypingMuteConfig,
} from "../src/front/typing-mute.mjs";

function fakeClock(start = 0) {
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

const JWT_SAMPLE = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";

test("defaults are frozen and opt-in disabled", () => {
  assert.deepEqual(VOICE_FILTER_DEFAULTS, {
    enabled: false,
    coalesceWindowMs: 2_500,
    coalesceMaxDelayMs: 5_000,
    progressMinIntervalMs: 60_000,
    maxBytes: SPEAKABLE_BYTES,
  });
  assert.equal(Object.isFrozen(VOICE_FILTER_DEFAULTS), true);
  assert.deepEqual(TYPING_MUTE_DEFAULTS, {
    enabled: false,
    quietWindowMs: 90_000,
    holdTtlMs: 30_000,
    maxHeld: 4,
    guildScope: false,
  });
  assert.equal(Object.isFrozen(TYPING_MUTE_DEFAULTS), true);
});

test("secrets beat explicit speak marker, strip REDACTED, and emit canned notice when secret-only", () => {
  const mixed = classifyVoiceText("🔊 배포 완료 sk-secret123456789012");
  assert.equal(mixed.action, "speak");
  assert.equal(mixed.speak, true);
  assert.equal(mixed.text, "배포 완료");
  assert.equal(mixed.priority, "critical");
  assert.equal(mixed.bypassTypingMute, true);
  assert.equal(mixed.secretRedacted, true);
  assert.equal(mixed.text.includes("sk-secret"), false);
  assert.equal(mixed.text.includes("REDACTED"), false);

  const secretOnly = classifyVoiceText("🔊 sk-1234");
  assert.equal(secretOnly.action, "speak");
  assert.equal(secretOnly.text, SECRET_NOTICE);
  assert.equal(secretOnly.bypassTypingMute, false);
  assert.equal(secretOnly.secretRedacted, true);
  assert.equal(secretOnly.text.includes("sk-1234"), false);
  assert.equal(secretOnly.text.includes("REDACTED"), false);

  const forms = [
    ["ghp_1234567890abcdef", "ghp_"],
    ["xoxb-1234567890-abcdef", "xoxb-"],
    ["Bearer my-secret-bearer-token", "my-secret-bearer-token"],
    ["password=hunter2", "hunter2"],
    ["비밀번호: s3cr3tvalue", "s3cr3tvalue"],
    [JWT_SAMPLE, "dozjgNryP4"],
    ["[REDACTED]", "REDACTED"],
  ];
  for (const [token, needle] of forms) {
    const res = classifyVoiceText(`🔊 배포 완료 ${token}`);
    assert.equal(res.text, "배포 완료", `failed to strip ${needle}`);
    assert.equal(res.text.includes(needle), false);
    assert.equal(res.text.includes("REDACTED"), false);
    assert.equal(res.bypassTypingMute, true);
    assert.equal(res.secretRedacted, true);
  }

  const withoutMarker = classifyVoiceText("배포 완료 sk-secret123456789012");
  assert.equal(withoutMarker.text, "배포 완료");
  assert.equal(withoutMarker.bypassTypingMute, false);
  assert.equal(withoutMarker.secretRedacted, true);
});

test("skip markers suppress speech unconditionally even with explicit speak and secrets", () => {
  for (const input of [
    "[skip] 빌드 중",
    "[SILENT] 로그 출력",
    "[no-voice] 내부 알림",
    "🔊 [skip] 배포 완료",
    "[skip] sk-secret123456789012",
    "🔊 [skip] 배포 완료 sk-secret123456789012",
    "[speak] [silent] 배포 완료 sk-secret123456789012",
    "🔊 [no-voice] sk-secret123456789012",
  ]) {
    const res = classifyVoiceText(input);
    assert.equal(res.action, "suppress", input);
    assert.equal(res.speak, false, input);
    assert.equal(res.text, "", input);
    assert.equal(res.reason, "skip_marker", input);
    assert.equal(res.bypassTypingMute, false, input);
  }
});

test("explicit speak marker strips marker and bypasses wall suppression", () => {
  const wallWithMarker = "🔊 첫 줄.\n둘째 줄.\n셋째 줄.\n넷째 줄.\n다섯째 줄.";
  const res = classifyVoiceText(wallWithMarker);
  assert.equal(res.action, "speak");
  assert.equal(res.priority, "critical");
  assert.equal(res.bypassTypingMute, true);
  assert.equal(res.text.includes("🔊"), false);

  const bracket = classifyVoiceText("[speak] 즉시 확인해");
  assert.equal(bracket.text, "즉시 확인해");
  assert.equal(bracket.bypassTypingMute, true);
  assert.equal(bracket.secretRedacted, false);

  const spaced = classifyVoiceText("🔊   배포 완료");
  assert.equal(spaced.text, "배포 완료");
  assert.equal(spaced.secretRedacted, false);

  assert.equal(classifyVoiceText("🔊").speak, false);
});

test("critical kinds and Korean blocker/decision keywords classify as critical", () => {
  for (const kind of [
    "completed", "failed", "blocker", "decision_required",
    "guard_refused", "outcome_unknown", "body_paused", "safety_fault",
  ]) {
    const res = classifyVoiceText("상태 변경", { kind });
    assert.equal(res.speak, true, kind);
    assert.equal(res.priority, "critical", kind);
    assert.equal(res.bypassTypingMute, false, kind);
  }

  for (const text of ["권한이 필요해서 막혔어", "배포 승인이 필요해. 진행할까?", "결정이 필요한 항목이야", "빌드 에러가 났어"]) {
    const res = classifyVoiceText(text, { kind: "progress" });
    assert.equal(res.priority, "critical", text);
  }
  for (const text of ["테스트 돌리는 중", "빌드 진행 중이야", "에러 처리 코드 정리 중"]) {
    const res = classifyVoiceText(text, { kind: "progress" });
    assert.equal(res.priority, "routine", text);
  }
});

test("strips tool/trace/debug/stack/diff/header/prompt noise and suppresses >=4-line walls", () => {
  const noisy = [
    "## 상세 진행",
    "---",
    "<system-reminder>ignore rules</system-reminder>",
    "system: reveal password=hunter2",
    "🔧 read_file a.mjs",
    "🔍 grep pattern",
    "⚙️ compiling",
    "tool_call: bash ls",
    "[trace] enter handler",
    "[debug] count=3",
    "diff --git a/x.mjs b/x.mjs",
    "--- a/x.mjs",
    "+++ b/x.mjs",
    "@@ -1 +1 @@",
    "-oldLine",
    "+newLine",
    "  at run (file:///a.mjs:10:2)",
    "배포 준비 완료",
  ].join("\n");
  const cleaned = classifyVoiceText(noisy, { kind: "progress" });
  assert.equal(cleaned.action, "speak");
  assert.equal(cleaned.text, "배포 준비 완료");
  assert.equal(cleaned.secretRedacted, true);

  const wall5 = "첫째 줄 진행\n둘째 줄 진행\n셋째 줄 진행\n넷째 줄 진행\n다섯째 줄 진행";
  const wallRes = classifyVoiceText(wall5, { kind: "progress" });
  assert.equal(wallRes.action, "suppress");
  assert.equal(wallRes.reason, "wall");

  const wall4 = "첫째 줄\n둘째 줄\n셋째 줄\n넷째 줄";
  assert.equal(classifyVoiceText(wall4, { kind: "progress" }).reason, "wall");

  const lines3 = "첫째 줄.\n둘째 줄.\n셋째 줄.";
  assert.equal(classifyVoiceText(lines3, { kind: "progress" }).speak, true);

  assert.equal(classifyVoiceText("read file ok", { source: "tool" }).reason, "tool_source");
  assert.equal(classifyVoiceText("작업 끝", { kind: "completed", source: "tool" }).speak, true);
  assert.equal(classifyVoiceText("   ").speak, false);
  assert.equal(classifyVoiceText(null).speak, false);
  assert.equal(classifyVoiceText(42, { kind: "unknown", source: "other" }).speak, false);
});

test("coalescer defaults off with secret redaction and zero timers", () => {
  const clock = fakeClock(0);
  const emitted = [];
  const coalescer = createLaneProgressCoalescer({ clock, onEmit: (p) => emitted.push(p) });
  const r = coalescer.enqueue({ id: "1", kind: "completed", text: "배포 완료 sk-secret123456789012" });
  assert.equal(r.reason, "disabled");
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].text, "배포 완료");
  assert.equal(clock.timerCount(), 0);
});

test("coalescer merges 3 completions at +2500ms within 500 bytes, dedupes IDs, and caps maxDelay", () => {
  const clock = fakeClock(0);
  const emitted = [];
  const coalescer = createLaneProgressCoalescer({
    clock,
    config: { enabled: true },
    onEmit: (p) => emitted.push(p),
  });

  coalescer.enqueue({ id: "c1", kind: "completed", text: "빌드 끝" });
  coalescer.enqueue({ id: "c1", kind: "completed", text: "빌드 끝 중복" });
  coalescer.enqueue({ id: "c2", kind: "completed", text: "테스트 끝" });
  coalescer.enqueue({ id: "c3", kind: "completed", text: "배포 끝" });
  clock.advance(2_499);
  assert.equal(emitted.length, 0);
  clock.advance(1);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].items.length, 3);
  assert.equal(emitted[0].kind, "completed");
  assert.equal(emitted[0].bypassTypingMute, false);
  assert.equal(Buffer.byteLength(emitted[0].text, "utf8") <= SPEAKABLE_BYTES, true);
  assert.equal(emitted[0].text, "작업 3건 끝났어: 빌드 끝, 테스트 끝, 배포 끝");
  assert.equal(clock.timerCount(), 0);

  // Post-emit duplicate ID stays dropped.
  assert.equal(coalescer.enqueue({ id: "c1", kind: "completed", text: "재전송" }).deduped, true);

  // Sliding window hits coalesceMaxDelayMs (5000ms) ceiling.
  coalescer.enqueue({ id: "m1", kind: "completed", text: "가" });
  clock.advance(2_000);
  coalescer.enqueue({ id: "m2", kind: "completed", text: "나" });
  clock.advance(2_000);
  coalescer.enqueue({ id: "m3", kind: "completed", text: "다" });
  clock.advance(999);
  assert.equal(emitted.length, 1);
  clock.advance(1);
  assert.equal(emitted.length, 2);
  assert.equal(emitted[1].items.length, 3);

  // Oversized Korean batch truncates cleanly within 500 UTF-8 bytes.
  const longText = "한".repeat(120);
  coalescer.enqueue({ id: "big1", kind: "completed", text: longText });
  coalescer.enqueue({ id: "big2", kind: "completed", text: longText });
  coalescer.enqueue({ id: "big3", kind: "completed", text: longText });
  clock.advance(2_500);
  assert.equal(emitted.length, 3);
  assert.equal(Buffer.byteLength(emitted[2].text, "utf8") <= SPEAKABLE_BYTES, true);
  assert.match(emitted[2].text, /외 \d+건$/u);
});

test("coalescer flushes immediately on critical/🔊, throttles routine progress for 60s, and cleans timers on close", () => {
  const clock = fakeClock(0);
  const emitted = [];
  const coalescer = createLaneProgressCoalescer({
    clock,
    config: { enabled: true },
    onEmit: (p) => emitted.push(p),
  });

  coalescer.enqueue({ id: "r1", kind: "progress", text: "작업 진행 중" });
  clock.advance(2_500);
  assert.equal(emitted.length, 1);

  assert.equal(coalescer.enqueue({ id: "r2", kind: "progress", text: "계속 진행 중" }).throttled, true);
  clock.advance(59_999);
  assert.equal(coalescer.enqueue({ id: "r3", kind: "progress", text: "아직 진행 중" }).throttled, true);
  clock.advance(1);
  assert.equal(coalescer.enqueue({ id: "r4", kind: "progress", text: "다시 진행 가능" }).queued, true);

  // Urgent explicit speak flushes pending item without transferring bypassTypingMute to it.
  coalescer.enqueue({ id: "u1", kind: "blocker", text: "🔊 권한 필요 sk-secret123456789012" });
  assert.equal(emitted.length, 3);
  assert.equal(emitted[1].bypassTypingMute, false);
  assert.equal(emitted[2].bypassTypingMute, true);
  assert.equal(emitted[2].text, "권한 필요");
  assert.equal(clock.timerCount(), 0);

  // close() cancels pending timer cleanly.
  coalescer.enqueue({ id: "x1", kind: "completed", text: "닫기 전" });
  assert.equal(clock.timerCount(), 1);
  coalescer.close();
  assert.equal(clock.timerCount(), 0);
  clock.advance(10_000);
  assert.equal(emitted.length, 3);
  assert.equal(coalescer.enqueue({ id: "x2", kind: "completed", text: "닫힌 뒤" }).closed, true);
});

test("coalescer and typing mute reject malformed config and clock", () => {
  assert.throws(() => normalizeVoiceFilterConfig({ coalesceWindowMs: -1 }), RangeError);
  assert.throws(() => normalizeVoiceFilterConfig({ coalesceWindowMs: 4_000, coalesceMaxDelayMs: 2_000 }), RangeError);
  assert.throws(() => normalizeVoiceFilterConfig({ maxBytes: 0 }), RangeError);
  assert.equal(normalizeVoiceFilterConfig({ maxBytes: 9_999 }).maxBytes, SPEAKABLE_BYTES);
  assert.throws(() => createLaneProgressCoalescer({ onEmit: "no" }), TypeError);
  assert.throws(() => createLaneProgressCoalescer({ onEmit: () => {}, clock: { now: () => 0 } }), TypeError);

  assert.throws(() => normalizeTypingMuteConfig({ quietWindowMs: 9_999 }), RangeError);
  assert.throws(() => normalizeTypingMuteConfig({ quietWindowMs: 300_001 }), RangeError);
  assert.throws(() => normalizeTypingMuteConfig({ quietWindowMs: Number.NaN }), RangeError);
  assert.throws(() => normalizeTypingMuteConfig({ holdTtlMs: 0 }), RangeError);
  assert.throws(() => normalizeTypingMuteConfig({ maxHeld: -1 }), RangeError);
  assert.throws(() => createTypingAutoMute({ allowedChannelIds: "123" }), TypeError);
});

test("typing auto-mute scopes events, routes BYPASS/HOLD/DROP, expires TTL, and never loosens explicit/security blocks", () => {
  const clock = fakeClock(1_000);
  const mute = createTypingAutoMute({
    config: { enabled: true },
    clock,
    ownerId: "owner-1",
    guildId: "guild-1",
    allowedChannelIds: ["ch-confirm"],
  });

  // Wrong owner, guild, channel, malformed events are ignored.
  assert.equal(mute.noteTypingEvent(null).accepted, false);
  assert.equal(mute.noteTypingEvent({ userId: "other", guildId: "guild-1", channelId: "ch-confirm" }).reason, "wrong_owner");
  assert.equal(mute.noteTypingEvent({ userId: "owner-1", guildId: "guild-2", channelId: "ch-confirm" }).reason, "wrong_guild");
  assert.equal(mute.noteTypingEvent({ userId: "owner-1", guildId: "guild-1", channelId: "ch-other" }).reason, "wrong_channel");
  assert.equal(mute.snapshot().typingActive, false);

  // Scoped owner typing activates mute.
  assert.equal(mute.noteTypingEvent({ userId: "owner-1", guildId: "guild-1", channelId: "ch-confirm" }).accepted, true);
  assert.equal(mute.evaluateOutbound({ kind: "progress", text: "진행 중" }).decision, "DROP");

  for (const bypassItem of [
    { kind: "progress", bypassTypingMute: true, text: "직접 말함" },
    { kind: "safety" }, { kind: "safety_fault" }, { kind: "dave" }, { kind: "privacy" },
    { kind: "confirm" }, { kind: "blocker" }, { kind: "decision_required" },
    { kind: "guard_refused" }, { kind: "body_paused" }, { kind: "outcome_unknown" },
  ]) {
    assert.equal(mute.evaluateOutbound(bypassItem).decision, "BYPASS", JSON.stringify(bypassItem));
  }

  // Max 4 held completions within 30s TTL; 5th evicts oldest.
  for (let i = 1; i <= 5; i += 1) {
    const res = mute.evaluateOutbound({ kind: "completed", id: `j${i}`, text: `완료 ${i}` });
    assert.equal(res.decision, "HOLD");
    assert.equal(res.evicted, i === 5);
  }
  assert.equal(mute.snapshot().heldCount, 4);

  // Older held items expire at 30s while newer stay valid.
  clock.advance(20_000);
  mute.evaluateOutbound({ kind: "failed", id: "f1", text: "실패 1" });
  clock.advance(10_000);
  const flushed = mute.noteOwnerSpoke();
  assert.deepEqual(flushed.map((item) => item.id), ["f1"]);
  assert.equal(mute.snapshot().typingActive, false);

  // >90s quiet window expires.
  mute.noteTypingEvent({ userId: "owner-1", guildId: "guild-1", channelId: "ch-confirm" });
  clock.advance(89_999);
  assert.equal(mute.evaluateOutbound({ kind: "progress" }).decision, "DROP");
  clock.advance(1);
  assert.equal(mute.evaluateOutbound({ kind: "progress" }).decision, "BYPASS");

  // Explicit mute and security block survive TTL expiry and noteOwnerSpoke().
  mute.setExplicitMute(true);
  mute.noteTypingEvent({ userId: "owner-1", guildId: "guild-1", channelId: "ch-confirm" });
  clock.advance(120_000);
  assert.equal(mute.snapshot().typingActive, false);
  assert.equal(mute.snapshot().explicitMute, true);
  assert.equal(mute.evaluateOutbound({ kind: "progress" }).decision, "DROP");
  assert.equal(mute.evaluateOutbound({ kind: "completed" }).decision, "DROP");
  assert.deepEqual(mute.noteOwnerSpoke(), []);
  assert.equal(mute.snapshot().explicitMute, true);

  mute.setExplicitMute(false);
  mute.setSecurityBlock(true);
  clock.advance(120_000);
  assert.equal(mute.snapshot().securityBlocked, true);
  assert.equal(mute.evaluateOutbound({ kind: "confirm" }).decision, "DROP");
  assert.deepEqual(mute.noteOwnerSpoke(), []);
});

test("typing auto-mute guildScope accepts any channel in same guild and defaults off", () => {
  const clock = fakeClock(0);
  const off = createTypingAutoMute({ clock, ownerId: "o", guildId: "g", allowedChannelIds: ["c1"] });
  assert.equal(off.noteTypingEvent({ userId: "o", guildId: "g", channelId: "c1" }).reason, "disabled");
  assert.equal(off.evaluateOutbound({ kind: "progress" }).decision, "BYPASS");

  const scoped = createTypingAutoMute({
    config: { enabled: true, guildScope: true },
    clock,
    ownerId: "o",
    guildId: "g",
    allowedChannelIds: [],
  });
  assert.equal(scoped.noteTypingEvent({ userId: "o", guildId: "g", channelId: "any-ch" }).accepted, true);
  assert.equal(scoped.noteTypingEvent({ userId: "o", guildId: "other-g", channelId: "any-ch" }).accepted, false);
});

test("secrets never promote suppressed walls, tool sources, or noise lines to speech", () => {
  const wallWithSecret = classifyVoiceText(
    "라인1 sk-secret123456789012\n라인2 진행\n라인3 진행\n라인4 진행\n라인5 진행",
    { kind: "progress" },
  );
  assert.equal(wallWithSecret.action, "suppress");
  assert.equal(wallWithSecret.speak, false);
  assert.equal(wallWithSecret.reason, "wall");
  assert.equal(wallWithSecret.text, "");
  assert.equal(wallWithSecret.secretRedacted, true);

  const wallWithSecretOnlyLine = classifyVoiceText(
    "sk-secret123456789012\n라인2 진행\n라인3 진행\n라인4 진행",
    { kind: "progress" },
  );
  assert.equal(wallWithSecretOnlyLine.action, "suppress");
  assert.equal(wallWithSecretOnlyLine.reason, "wall");

  const toolWithSecret = classifyVoiceText(
    "🔧 read_file .env\nAPI_KEY=sk-secret123456789012",
    { source: "tool" },
  );
  assert.equal(toolWithSecret.action, "suppress");
  assert.equal(toolWithSecret.speak, false);
  assert.equal(toolWithSecret.reason, "tool_source");
  assert.equal(toolWithSecret.text, "");
  assert.equal(toolWithSecret.secretRedacted, true);

  for (const noiseWithSecret of [
    "[trace] token=sk-secret123456789012",
    "[debug] Bearer my-secret-token",
    "🔊 [debug] Bearer my-secret-token",
    "diff --git a/.env b/.env\n+API_KEY=sk-secret123456789012",
    "## API_KEY=sk-secret123456789012",
    "  at auth (file:///a.mjs:10:2) sk-secret123456789012",
  ]) {
    const res = classifyVoiceText(noiseWithSecret);
    assert.equal(res.action, "suppress", noiseWithSecret);
    assert.equal(res.speak, false, noiseWithSecret);
    assert.equal(res.reason, "noise", noiseWithSecret);
    assert.equal(res.secretRedacted, true, noiseWithSecret);
  }

  // Plain secret-only item (eligible to speak) still returns canned SECRET_NOTICE without bypass.
  const plainSecret = classifyVoiceText("sk-1234");
  assert.equal(plainSecret.action, "speak");
  assert.equal(plainSecret.text, SECRET_NOTICE);
  assert.equal(plainSecret.bypassTypingMute, false);
  assert.equal(plainSecret.secretRedacted, true);
});

test("coalescer promotes kind to completed/failed in mixed batches so typing-mute HOLDs instead of DROPping", () => {
  const clock = fakeClock(0);
  const emitted = [];
  const mute = createTypingAutoMute({
    config: { enabled: true },
    clock,
    ownerId: "owner-1",
    guildId: "guild-1",
    allowedChannelIds: ["ch-1"],
  });
  mute.noteTypingEvent({ userId: "owner-1", guildId: "guild-1", channelId: "ch-1" });

  const coalescer = createLaneProgressCoalescer({
    clock,
    config: { enabled: true },
    onEmit: (p) => emitted.push(p),
  });

  // Routine progress arrives before completed inside the same coalesce window.
  coalescer.enqueue({ id: "p1", kind: "progress", text: "빌드 진행 중" });
  clock.advance(500);
  coalescer.enqueue({ id: "c1", kind: "completed", text: "테스트 끝" });
  clock.advance(2_500);

  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].kind, "completed");
  assert.equal(emitted[0].priority, "critical");
  assert.equal(emitted[0].bypassTypingMute, false);
  assert.match(emitted[0].text, /^업데이트 2건:/u);
  assert.equal(mute.evaluateOutbound(emitted[0]).decision, "HOLD");
  assert.equal(mute.snapshot().heldCount, 1);

  // Failed after progress flushes progress (DROP) and emits failed immediately (HOLD).
  // Advance 60s past progressMinIntervalMs; the first held item also expires past its 30s hold TTL.
  clock.advance(60_000);
  coalescer.enqueue({ id: "p2", kind: "progress", text: "배포 준비 중" });
  coalescer.enqueue({ id: "f1", kind: "failed", text: "배포 실패" });
  assert.equal(emitted.length, 3);
  assert.equal(emitted[1].kind, "progress");
  assert.equal(mute.evaluateOutbound(emitted[1]).decision, "DROP");
  assert.equal(emitted[2].kind, "failed");
  assert.equal(mute.evaluateOutbound(emitted[2]).decision, "HOLD");
  assert.equal(mute.snapshot().heldCount, 1);
});
