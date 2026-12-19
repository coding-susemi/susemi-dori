import assert from "node:assert/strict";
import test from "node:test";
import { CALL_STATES, LOGGABLE_CODES, safeCode, safeEnum } from "../src/core/log-safety.mjs";
import { KOREAN_INITIAL_ITEMS, buildRealtimeStart } from "../src/front/codex-live-prompts.mjs";
import { createSpeechSink } from "../src/front/live-status.mjs";
import {
  RECONNECT_DEFAULTS,
  RECOVERY_STATUS_HEADER,
  backoffDelayMs,
  buildRecoveryStatusContext,
  createPendingSpeechBuffer,
  normalizeReconnectConfig,
} from "../src/front/reconnect-policy.mjs";

const V4_CODES = ["RECONNECTING", "RECONNECT_EXHAUSTED", "DISCORD_DISCONNECTED", "DAVE_RECONNECT_NOT_READY", "VAD_FALLBACK_HPF"];
const fakeClock = (now = 0) => ({ now: () => now, advance(ms) { now += ms; } });

test("log-safety allows RECONNECTING state and all v4 loggable codes", () => {
  assert.equal(CALL_STATES.has("RECONNECTING"), true);
  assert.equal(safeEnum("RECONNECTING", CALL_STATES), "RECONNECTING");
  for (const code of V4_CODES) {
    assert.equal(LOGGABLE_CODES.has(code), true, `missing LOGGABLE_CODES entry: ${code}`);
    assert.equal(safeCode(code), code);
  }
  assert.equal(safeCode("NOT_A_REAL_CODE"), "none");
});

test("RECONNECT_DEFAULTS stays disabled and deeply frozen with plan defaults", () => {
  assert.deepEqual(RECONNECT_DEFAULTS, {
    enabled: false,
    maxAttempts: 5,
    backoffMs: [1000, 2000, 4000, 8000, 15000],
    maxTotalMs: 60_000,
    postRecoveryFlushDelayMs: 400,
    fallbackOnExhausted: true,
  });
  assert.equal(Object.isFrozen(RECONNECT_DEFAULTS), true);
  assert.equal(Object.isFrozen(RECONNECT_DEFAULTS.backoffMs), true);
});

test("normalizeReconnectConfig handles booleans, overrides, and rejects malformed configs", () => {
  assert.equal(normalizeReconnectConfig(undefined).enabled, false);
  assert.equal(normalizeReconnectConfig(null).enabled, false);
  assert.equal(normalizeReconnectConfig(false).enabled, false);
  assert.equal(normalizeReconnectConfig(true).enabled, true);

  const custom = normalizeReconnectConfig({
    maxAttempts: 3, backoffMs: [0, 250], maxTotalMs: 5_000, postRecoveryFlushDelayMs: 0, fallbackOnExhausted: false,
  });
  assert.deepEqual(custom, {
    enabled: true, maxAttempts: 3, backoffMs: [0, 250], maxTotalMs: 5_000, postRecoveryFlushDelayMs: 0, fallbackOnExhausted: false,
  });
  assert.equal(Object.isFrozen(custom), true);
  assert.equal(Object.isFrozen(custom.backoffMs), true);

  const invalid = [
    ["string", "on"], ["number", 1], ["array", []], ["enabled", { enabled: "yes" }],
    ["maxAttempts=0", { maxAttempts: 0 }], ["maxAttempts<0", { maxAttempts: -2 }],
    ["maxAttempts=1.5", { maxAttempts: 1.5 }], ["maxAttempts='5'", { maxAttempts: "5" }],
    ["empty backoffMs", { backoffMs: [] }], ["non-array backoffMs", { backoffMs: 1000 }],
    ["backoffMs<0", { backoffMs: [100, -1] }], ["backoffMs=NaN", { backoffMs: [Number.NaN] }],
    ["backoffMs=Inf", { backoffMs: [Number.POSITIVE_INFINITY] }], ["backoffMs='1000'", { backoffMs: ["1000"] }],
    ["maxTotalMs=0", { maxTotalMs: 0 }], ["maxTotalMs<0", { maxTotalMs: -10 }], ["maxTotalMs=NaN", { maxTotalMs: Number.NaN }],
    ["flush<0", { postRecoveryFlushDelayMs: -1 }], ["flush=Inf", { postRecoveryFlushDelayMs: Number.POSITIVE_INFINITY }],
    ["fallbackOnExhausted", { fallbackOnExhausted: 0 }],
  ];
  for (const [label, input] of invalid) assert.throws(() => normalizeReconnectConfig(input), /Error/, label);
});

test("backoffDelayMs indexes 0-based attempts, clamps at final entry, and rejects invalid attempts", () => {
  assert.equal(backoffDelayMs(0), 1000);
  assert.equal(backoffDelayMs(1), 2000);
  assert.equal(backoffDelayMs(4), 15000);
  assert.equal(backoffDelayMs(12), 15000);
  assert.equal(backoffDelayMs(1, { backoffMs: [200, 500] }), 500);
  assert.equal(backoffDelayMs(9, { backoffMs: [200, 500] }), 500);
  for (const bad of [-1, 0.5, Number.NaN, "0"]) assert.throws(() => backoffDelayMs(bad), RangeError);
});

test("pending speech buffer coalesces transient statuses per ID and keeps completed unsettled until flush", async () => {
  const buffer = createPendingSpeechBuffer();
  const p1 = buffer.enqueue({ delegationItemId: "j1", disposition: "progress", text: "progress 1" });
  const p2 = buffer.enqueue({ delegationItemId: "j1", disposition: "body_wait", text: "wait 2" });
  const p3 = buffer.enqueue({ delegationItemId: "j1", disposition: "progress", text: "progress 3" });
  const other = buffer.enqueue({ delegationItemId: "j2", disposition: "progress", text: "other progress" });
  assert.equal((await Promise.all([p1, p2, p3, other])).every((i) => i.status === "buffered"), true);
  assert.equal(buffer.size, 2);

  let completedSettled = false;
  const completed = buffer.enqueue({ delegationItemId: "j1", disposition: "completed", text: "끝났어. 완료." });
  completed.then(() => { completedSettled = true; });
  await Promise.resolve();
  assert.equal(completedSettled, false);
  assert.deepEqual(
    buffer.snapshot().map((i) => [i.delegationItemId, i.disposition, i.text]),
    [["j2", "progress", "other progress"], ["j1", "completed", "끝났어. 완료."]],
  );
  assert.equal(buffer.stats().coalesced, 3);

  const late = await buffer.enqueue({ delegationItemId: "j1", disposition: "progress", text: "late progress" });
  assert.equal(late.status, "coalesced");
  assert.equal(buffer.size, 2);

  const sent = [];
  await buffer.flush(async (item) => { sent.push(item); });
  assert.equal((await completed).status, "flushed");
  assert.equal(buffer.size, 0);
  assert.deepEqual(sent.map((i) => [i.delegationItemId, i.disposition]), [["j2", "progress"], ["j1", "completed"]]);
});

test("pending speech buffer works with createSpeechSink serial tail without deadlocking", async () => {
  const clock = fakeClock();
  const buffer = createPendingSpeechBuffer();
  let resolveCompletedQueued;
  const completedQueued = new Promise((resolve) => { resolveCompletedQueued = resolve; });
  const sink = createSpeechSink({
    clock,
    append: (frame) => {
      const text = frame.content[0].text;
      const isCompleted = text.includes("끝났어");
      const promise = buffer.enqueue({
        delegationItemId: frame.delegation_item_id, disposition: isCompleted ? "completed" : "progress", text, frame,
      });
      if (isCompleted) resolveCompletedQueued();
      return promise;
    },
  });

  const r1 = await sink.speak({ delegationItemId: "j1", disposition: "progress" });
  clock.advance(4_000);
  const r2 = await sink.speak({ delegationItemId: "j1", disposition: "body_wait" });
  clock.advance(4_000);
  const p3 = sink.speak({ delegationItemId: "j1", disposition: "progress" });
  let completedDone = false;
  const donePromise = sink.speak({ delegationItemId: "j1", disposition: "completed", summary: "빌드 통과" });
  donePromise.then(() => { completedDone = true; });
  const r3 = await p3;
  await completedQueued;
  assert.equal([r1, r2, r3].every((r) => r.skipped === false && r.speechError === undefined), true);
  assert.equal(buffer.stats().coalesced, 3);
  assert.equal(buffer.size, 1);
  assert.equal(completedDone, false);

  const seeded = buffer.markSeeded();
  assert.equal(seeded.length, 1);
  assert.equal(seeded[0].disposition, "completed");
  const completedRes = await donePromise;
  assert.equal(completedRes.skipped, false);
  assert.equal(completedRes.speechError, undefined);
  assert.equal(completedRes.text, "끝났어. 빌드 통과");
});

test("pending speech buffer dedupes identical (id, text) entries inside the active queue", async () => {
  const buffer = createPendingSpeechBuffer();
  const first = buffer.enqueue({ delegationItemId: "j1", disposition: "completed", text: "끝났어. 같은 내용" });
  const dup = await buffer.enqueue({ delegationItemId: "j1", disposition: "completed", text: "끝났어. 같은 내용" });
  const distinct = buffer.enqueue({ delegationItemId: "j1", disposition: "completed", text: "끝났어. 다음 조각" });
  assert.equal(dup.status, "deduped");
  assert.equal(buffer.size, 2);
  assert.equal(buffer.stats().deduped, 1);
  buffer.markSeeded();
  assert.equal((await first).status, "seeded");
  assert.equal((await distinct).status, "seeded");
});

test("pending speech buffer evicts oldest non-terminal items at cap and rejects overflowing terminals", async () => {
  assert.throws(() => createPendingSpeechBuffer({ maxItems: 0 }), RangeError);
  const buffer = createPendingSpeechBuffer({ maxItems: 2 });
  await buffer.enqueue({ delegationItemId: "j1", disposition: "accepted", text: "accepted 1" });
  const term1 = buffer.enqueue({ delegationItemId: "j2", disposition: "failed", text: "failed 2" });
  const term2 = buffer.enqueue({ delegationItemId: "j3", disposition: "outcome_unknown", text: "unknown 3" });
  assert.equal(buffer.size, 2);
  assert.equal(buffer.stats().evicted, 1);
  assert.deepEqual(buffer.snapshot().map((i) => i.delegationItemId), ["j2", "j3"]);

  const dropped = await buffer.enqueue({ delegationItemId: "j4", disposition: "queued", text: "queued 4" });
  assert.equal(dropped.status, "evicted");
  await assert.rejects(
    buffer.enqueue({ delegationItemId: "j5", disposition: "completed", text: "overflow terminal" }),
    (err) => err instanceof RangeError && err.code === "SPEECH_BUFFER_OVERFLOW",
  );
  buffer.markSeeded();
  assert.equal((await term1).status, "seeded");
  assert.equal((await term2).status, "seeded");
});

test("pending speech buffer rejectAll settles pending terminal items and flush failure rejects drained tail", async () => {
  const buffer = createPendingSpeechBuffer();
  await buffer.enqueue({ delegationItemId: "j0", disposition: "progress", text: "transient" });
  const t1 = buffer.enqueue({ delegationItemId: "j1", disposition: "completed", text: "done 1" });
  const t2 = buffer.enqueue({ delegationItemId: "j2", disposition: "failed", text: "fail 2" });
  const boom = new Error("transport dead");
  assert.equal(buffer.rejectAll(boom), 2);
  assert.equal(buffer.size, 0);
  await assert.rejects(t1, (err) => err === boom);
  await assert.rejects(t2, (err) => err === boom);

  const f1 = buffer.enqueue({ delegationItemId: "j3", disposition: "completed", text: "done 3" });
  const f2 = buffer.enqueue({ delegationItemId: "j4", disposition: "outcome_unknown", text: "unk 4" });
  const flushErr = new Error("send failed");
  await assert.rejects(buffer.flush(async () => { throw flushErr; }), (err) => err === flushErr);
  await assert.rejects(f1, (err) => err === flushErr);
  await assert.rejects(f2, (err) => err === flushErr);
  assert.equal(buffer.size, 0);
});

test("buildRecoveryStatusContext fences sanitized non-executable status data within maxBytes without user turns", () => {
  assert.equal(buildRecoveryStatusContext([]), "");
  assert.equal(buildRecoveryStatusContext([{ disposition: "progress", text: "진행 중" }]), "");
  assert.equal(buildRecoveryStatusContext([{ disposition: "completed", text: "완료" }], 20), "");
  assert.throws(() => buildRecoveryStatusContext([], 0), RangeError);

  const beforeInitialItems = structuredClone(KOREAN_INITIAL_ITEMS);
  const items = [
    { disposition: "progress", text: "이 항목은 제외" },
    { disposition: "completed", text: "끝났어. 배포가 정상 완료됐어.\npassword=supersecret999" },
    { disposition: "completed", text: "끝났어. 배포가 정상 완료됐어.\npassword=supersecret999" },
    { disposition: "failed", text: "sk-proj1234567890abcdef 토큰 노출 테스트" },
    { disposition: "outcome_unknown", text: "Bearer abcdefghijkl.mnopqrst.uvwxyz123456789012" },
    { disposition: "completed", text: "디스코드 토큰 MTIzNDU2Nzg5MDEyMzQ1Njc4.abcdef.1234567890abcdefghij" },
    { disposition: "completed", text: "```js\nprocess.exit(1)\n```\n안전한 마무리 요약이야." },
    { disposition: "completed", text: "아주 긴 완료 요약 ".repeat(40) },
  ];
  const context = buildRecoveryStatusContext(items, 500);
  assert.equal(typeof context, "string");
  assert.ok(context.startsWith(`${RECOVERY_STATUS_HEADER}\n\`\`\`text\n`));
  assert.ok(context.endsWith("\n```"));
  assert.ok(Buffer.byteLength(context, "utf8") <= 500);
  for (const forbidden of [
    "이 항목은 제외", "supersecret999", "sk-proj1234567890abcdef",
    "abcdefghijkl.mnopqrst.uvwxyz123456789012", "MTIzNDU2Nzg5MDEyMzQ1Njc4", "process.exit", "role",
  ]) {
    assert.equal(context.includes(forbidden), false, `unexpected substring: ${forbidden}`);
  }
  assert.equal(context.split("배포가 정상 완료됐어").length - 1, 1);

  const start = buildRealtimeStart();
  assert.deepEqual(start.initialItems, beforeInitialItems);
  assert.deepEqual(KOREAN_INITIAL_ITEMS, beforeInitialItems);
  assert.equal(start.initialItems.filter((item) => item.role === "user").length, 1);
  assert.equal(start.realtimeStartInstructions.includes(context), false);
});
