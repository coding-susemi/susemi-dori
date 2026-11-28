import assert from "node:assert/strict";
import test from "node:test";
import {
  QUEUE_FULL_TEXT,
  REAL_CLOCK,
  SPEAKABLE_BYTES,
  STATUS_TEXT,
  buildStatusText,
  createSpeechSink,
  splitSpeakable,
} from "../src/front/live-status.mjs";
import { HANDOFF_LIMITS, splitSpeakable as bridgeSplitSpeakable } from "../bridge/live-handoff.mjs";
import * as phrases from "../src/front/phrases.mjs";

function fakeClock(start = 0) {
  let now = start;
  return { now: () => now, advance(ms) { now += ms; } };
}

/** Records frames, detects overlapping appends, and can fail one chosen call. */
function collector({ delay = false, failOn = -1, failWith = undefined } = {}) {
  const frames = [];
  let calls = 0;
  let active = 0;
  let interleaved = false;
  return {
    frames,
    get interleaved() { return interleaved; },
    async append(frame) {
      const index = calls;
      calls += 1;
      active += 1;
      if (active > 1) interleaved = true;
      try {
        if (delay) await Promise.resolve();
        if (index === failOn) throw failWith ?? new Error("append refused");
        frames.push(frame);
      } finally {
        active -= 1;
      }
    },
  };
}

const speakFrame = (delegationItemId, text) => ({
  type: "delegation.context.append",
  delegation_item_id: delegationItemId,
  channel: "speakable",
  content: [{ type: "input_text", text }],
});

test("live-handoff re-exports the moved splitter and keeps the byte limit", () => {
  assert.equal(bridgeSplitSpeakable, splitSpeakable);
  assert.equal(HANDOFF_LIMITS.speakableBytes, SPEAKABLE_BYTES);
  assert.equal(SPEAKABLE_BYTES, 500);
  assert.equal(typeof REAL_CLOCK.now(), "number");
  assert.equal(typeof REAL_CLOCK.setTimeout, "function");
  assert.equal(typeof REAL_CLOCK.clearTimeout, "function");
});

test("STATUS_TEXT pins exactly the closed disposition set to its fixed phrase", () => {
  assert.deepEqual(Object.keys(STATUS_TEXT).sort(), [
    "accepted", "ask_again", "body_busy", "body_paused", "body_wait", "cancelled", "completed",
    "connect_failed", "failed", "held", "held_draft", "input_refused", "no_speech", "outcome_unknown",
    "progress", "queue_full", "queued", "running", "session_busy", "turn_conflict", "turn_error",
  ]);
  assert.equal(STATUS_TEXT.accepted, "알겠어, 맡아둘게.");
  assert.equal(STATUS_TEXT.queued, "지금 하는 거 끝나면 이어서 할게.");
  assert.equal(STATUS_TEXT.running, "이제 시작할게.");
  assert.equal(STATUS_TEXT.progress, "아직 본체가 작업 중이야. 조금만 더 기다려 줘");
  assert.equal(STATUS_TEXT.completed, "끝났어.");
  assert.equal(STATUS_TEXT.failed, "본체가 작업을 끝내지 못했어.");
  assert.equal(STATUS_TEXT.no_speech, "끝났어.");
  assert.equal(STATUS_TEXT.turn_error, STATUS_TEXT.failed);
  assert.equal(STATUS_TEXT.outcome_unknown, "본체가 작업을 끝냈는지 확인하지 못했어. 같은 요청을 다시 보내지는 않았어");
  assert.notEqual(STATUS_TEXT.outcome_unknown, phrases.NOT_UNDERSTOOD);
  assert.equal(STATUS_TEXT.ask_again, phrases.NOT_UNDERSTOOD);
  assert.equal(STATUS_TEXT.body_wait, "본체가 아직 작업 중이라 기다릴게.");
  assert.equal(STATUS_TEXT.body_paused, "본체가 멈춰 있어. 화면에서 다시 켜 줘");
  assert.equal(STATUS_TEXT.body_busy, "지금 본체가 다른 작업 중이야. 끝난 뒤에 다시 말해 줘");
  assert.equal(STATUS_TEXT.input_refused, "본체가 그 요청을 받지 않았어. 다시 말해 줘");
  assert.equal(STATUS_TEXT.cancelled, phrases.INTERRUPTED);
  assert.equal(STATUS_TEXT.session_busy, "본체가 다른 작업 중이야. 끝난 뒤에 다시 말해 줘.");
  assert.equal(STATUS_TEXT.held_draft, phrases.HELD_DRAFT);
  assert.equal(STATUS_TEXT.turn_conflict, phrases.STEER_TURN_CONFLICT);
  assert.equal(STATUS_TEXT.held, "본체가 요청을 보관 중이야. 풀리면 이어서 할게.");
  assert.equal(STATUS_TEXT.connect_failed, "본체에 연결하지 못했어. 조금 뒤에 다시 말해 줘.");
  assert.deepEqual(STATUS_TEXT.queue_full, QUEUE_FULL_TEXT);
  assert.equal(QUEUE_FULL_TEXT.capacity, "지금은 받지 못했어. 하나 끝나면 다시 말해 줘.");
  assert.equal(QUEUE_FULL_TEXT.tombstone_saturated, "이 통화에서는 더 받을 수 없어. 새 통화로 다시 말해 줘.");
});

test("buildStatusText adds only a sanitized summary to completed and never invents a reason", () => {
  assert.equal(buildStatusText("completed"), "끝났어.");
  assert.equal(buildStatusText("completed", {}), "끝났어.");
  assert.equal(buildStatusText("completed", { summary: "" }), "끝났어.");
  assert.equal(buildStatusText("completed", { summary: "   " }), "끝났어.");
  assert.equal(buildStatusText("completed", { summary: 42 }), "끝났어.");
  assert.equal(buildStatusText("completed", { summary: null }), "끝났어.");
  assert.equal(buildStatusText("completed", null), "끝났어.");
  assert.equal(
    buildStatusText("completed", { summary: "  배포가\n끝났고   테스트도 통과했어.\t" }),
    "끝났어. 배포가 끝났고 테스트도 통과했어.",
  );
  assert.equal(buildStatusText("failed", { summary: "배포 실패", reason: "TOOL_ERROR" }), "본체가 작업을 끝내지 못했어.");
  assert.equal(buildStatusText("turn_error", { summary: "배포 실패", reason: "TOOL_ERROR" }), "본체가 작업을 끝내지 못했어.");
  assert.equal(buildStatusText("no_speech", { summary: "무언가" }), "끝났어.");
  assert.throws(() => buildStatusText("delivered"), RangeError);
  assert.throws(() => buildStatusText(""), RangeError);
  assert.throws(() => buildStatusText(undefined), RangeError);
});

test("speak appends exact speakable frames in call order with no overlap", async () => {
  const clock = fakeClock();
  const out = collector({ delay: true });
  const sink = createSpeechSink({ append: out.append, clock });
  const results = await Promise.all([
    sink.speak({ delegationItemId: "dlg_a", disposition: "accepted" }),
    sink.speak({ delegationItemId: "dlg_a", disposition: "queued" }),
    sink.speak({ delegationItemId: "dlg_b", disposition: "running" }),
  ]);

  assert.equal(out.interleaved, false);
  assert.deepEqual(out.frames, [
    speakFrame("dlg_a", "알겠어, 맡아둘게."),
    speakFrame("dlg_a", "지금 하는 거 끝나면 이어서 할게."),
    speakFrame("dlg_b", "이제 시작할게."),
  ]);
  for (const frame of out.frames) {
    assert.deepEqual(Object.keys(frame).sort(), ["channel", "content", "delegation_item_id", "type"]);
    assert.equal(frame.content.length, 1);
    assert.equal(frame.content[0].type, "input_text");
  }
  assert.deepEqual(results.map((result) => result.skipped), [false, false, false]);
  assert.deepEqual(results.map((result) => result.chunks.length), [1, 1, 1]);
});

test("dedupes the same item text inside 3s and speaks again after it", async () => {
  const clock = fakeClock();
  const out = collector();
  const sink = createSpeechSink({ append: out.append, clock });

  const first = await sink.speak({ delegationItemId: "dlg_1", disposition: "queued" });
  assert.equal(first.skipped, false);
  assert.equal(out.frames.length, 1);

  clock.advance(1_000);
  const duplicate = await sink.speak({ delegationItemId: "dlg_1", disposition: "queued" });
  assert.equal(duplicate.skipped, true);
  assert.deepEqual(duplicate.chunks, []);
  assert.equal(out.frames.length, 1);

  clock.advance(2_100); // 3_100 ms after the first append
  const later = await sink.speak({ delegationItemId: "dlg_1", disposition: "queued" });
  assert.equal(later.skipped, false);
  assert.equal(out.frames.length, 2);

  clock.advance(2_999); // just inside the window of the append above
  assert.equal((await sink.speak({ delegationItemId: "dlg_1", disposition: "queued" })).skipped, true);
  clock.advance(1); // exactly dedupeMs: the window is half-open, so it speaks again
  assert.equal((await sink.speak({ delegationItemId: "dlg_1", disposition: "queued" })).skipped, false);
  assert.equal(out.frames.length, 3);

  const otherItem = await sink.speak({ delegationItemId: "dlg_2", disposition: "queued" });
  assert.equal(otherItem.skipped, false);
  assert.equal(out.frames.length, 4);
  assert.equal(out.frames[3].delegation_item_id, "dlg_2");
  assert.equal(out.frames[3].content[0].text, out.frames[2].content[0].text);
});

test("splits a 501-byte Korean text as 498 + 3 through both splitter paths", async () => {
  const text = "가".repeat(167);
  assert.equal(Buffer.byteLength(text, "utf8"), 501);
  assert.deepEqual(splitSpeakable(text).map((chunk) => Buffer.byteLength(chunk, "utf8")), [498, 3]);
  assert.deepEqual(splitSpeakable(text, SPEAKABLE_BYTES).map((chunk) => Buffer.byteLength(chunk, "utf8")), [498, 3]);
  assert.equal(splitSpeakable(text).join(""), text);

  const clock = fakeClock();
  const out = collector();
  const sink = createSpeechSink({ append: out.append, clock });
  const result = await sink.speak({ delegationItemId: "dlg_long", disposition: "completed", summary: "가".repeat(200) });
  assert.equal(result.text, `끝났어. ${"가".repeat(200)}`);
  assert.equal(result.chunks.length, 3);
  assert.equal(result.chunks[0], "끝났어.");
  assert.equal(Buffer.byteLength(result.chunks[1], "utf8"), 498);
  assert.ok(result.chunks.every((chunk) => Buffer.byteLength(chunk, "utf8") <= SPEAKABLE_BYTES));
  assert.deepEqual(out.frames.map((frame) => frame.content[0].text), result.chunks);
});

test("empty and whitespace-only splitter input yields no chunks", () => {
  assert.deepEqual(splitSpeakable(""), []);
  assert.deepEqual(splitSpeakable("  \n\t "), []);
  assert.deepEqual(splitSpeakable(undefined), []);
  assert.deepEqual(splitSpeakable(42), []);
});

test("a blank or unknown disposition speaks an empty text and appends exactly zero frames", async () => {
  const clock = fakeClock();
  const out = collector();
  const sink = createSpeechSink({ append: out.append, clock });

  for (const [index, disposition] of ["", "   ", "bogus", "unknown", undefined, 42, null].entries()) {
    const result = await sink.speak({ delegationItemId: `dlg_blank_${index}`, disposition });
    assert.equal(result.text, "", `disposition ${String(disposition)} must have no sentence`);
    assert.deepEqual(result.chunks, []);
    assert.equal(out.frames.length, 0, "an empty speech text must append nothing");
  }
  assert.equal(out.frames.length, 0);
});

test("completed without a summary still sends exactly one 끝났어. frame", async () => {
  const clock = fakeClock();
  const out = collector();
  const sink = createSpeechSink({ append: out.append, clock });
  for (const summary of [undefined, "", "   \n\t ", 42, null]) {
    const delegationItemId = `dlg_done_${String(summary)}`;
    const result = await sink.speak({ delegationItemId, disposition: "completed", summary });
    assert.equal(result.text, "끝났어.");
    assert.deepEqual(result.chunks, ["끝났어."]);
    assert.deepEqual(out.frames.at(-1), speakFrame(delegationItemId, "끝났어."));
  }
  assert.equal(out.frames.length, 5);
});

test("clamps maxBytes above the wire ceiling so every frame stays <= 500 bytes", async () => {
  const clock = fakeClock();
  const out = collector();
  const sink = createSpeechSink({ append: out.append, clock, maxBytes: 501 });

  // The rejection's exact input: a 501-byte Korean summary.
  const rejectedCase = "가".repeat(167);
  assert.equal(Buffer.byteLength(rejectedCase, "utf8"), 501);
  const first = await sink.speak({ delegationItemId: "dlg_cap_501", disposition: "completed", summary: rejectedCase });
  const rejectedSizes = out.frames.map((frame) => Buffer.byteLength(frame.content[0].text, "utf8"));
  assert.deepEqual(rejectedSizes, [10, 498, 3]);
  assert.ok(rejectedSizes.every((bytes) => bytes <= SPEAKABLE_BYTES), `frame sizes ${rejectedSizes.join(",")}`);
  assert.equal(out.frames.slice(1).map((frame) => frame.content[0].text).join(""), rejectedCase);
  assert.equal(first.text, `끝났어. ${rejectedCase}`);

  // A token that lands exactly on the 500-byte ceiling with mixed grapheme widths.
  out.frames.length = 0;
  const token = `${"가".repeat(166)}ab${"가".repeat(34)}`;
  assert.equal(Buffer.byteLength(token, "utf8"), 602);
  const second = await sink.speak({ delegationItemId: "dlg_cap_602", disposition: "completed", summary: token });
  const sizes = out.frames.map((frame) => Buffer.byteLength(frame.content[0].text, "utf8"));
  assert.ok(out.frames.length >= 3);
  assert.ok(sizes.every((bytes) => bytes <= SPEAKABLE_BYTES), `frame sizes ${sizes.join(",")}`);
  assert.equal(Math.max(...sizes), SPEAKABLE_BYTES);

  // The splitter keeps its original boundary trim after "끝났어."; no spoken grapheme is lost.
  const joined = out.frames.map((frame) => frame.content[0].text).join("");
  assert.equal(joined, second.text.replace("끝났어. ", "끝났어."));
  assert.equal(joined.replace(/\s+/gu, ""), second.text.replace(/\s+/gu, ""));
  assert.equal(out.frames.slice(1).map((frame) => frame.content[0].text).join(""), token);

  // A single-token source concatenates exactly through the splitter.
  assert.deepEqual(splitSpeakable(token).map((chunk) => Buffer.byteLength(chunk, "utf8")), [500, 102]);
  assert.equal(splitSpeakable(token).join(""), token);
});

test("close() stops appends, including a queued speak and a half-sent multi-chunk text", async () => {
  const clock = fakeClock();
  const out = collector();
  const sink = createSpeechSink({ append: out.append, clock });
  const queued = sink.speak({ delegationItemId: "dlg_queued", disposition: "accepted" });
  sink.close();
  const queuedResult = await queued;
  assert.equal(queuedResult.skipped, true);
  assert.equal(queuedResult.closed, true);
  assert.equal(out.frames.length, 0);

  const after = await sink.speak({ delegationItemId: "dlg_after", disposition: "queued" });
  assert.equal(after.skipped, true);
  assert.equal(after.closed, true);
  assert.equal(out.frames.length, 0);

  const midFrames = [];
  const midRef = {};
  midRef.sink = createSpeechSink({
    clock,
    append: (frame) => {
      midFrames.push(frame);
      if (midFrames.length === 1) midRef.sink.close();
    },
  });
  const mid = await midRef.sink.speak({ delegationItemId: "dlg_mid", disposition: "completed", summary: "가".repeat(200) });
  assert.equal(mid.closed, true);
  assert.equal(mid.skipped, true);
  assert.equal(midFrames.length, 1, "frames already sent stay sent; nothing after close() is appended");
});

test("an append error becomes speechError and later speaks still append", async () => {
  const clock = fakeClock();
  const coded = Object.assign(new Error("rtc timeout"), { code: "RTC_TIMEOUT" });
  const out = collector({ failOn: 0, failWith: coded });
  const failing = createSpeechSink({ append: out.append, clock });
  const failed = await failing.speak({ delegationItemId: "dlg_err", disposition: "accepted" });
  assert.equal(failed.speechError, "RTC_TIMEOUT");
  assert.deepEqual(failed.chunks, []);
  assert.equal(out.frames.length, 0);

  const next = await failing.speak({ delegationItemId: "dlg_next", disposition: "queued" });
  assert.equal(next.speechError, undefined);
  assert.equal(out.frames.length, 1);
  assert.deepEqual(out.frames[0], speakFrame("dlg_next", "지금 하는 거 끝나면 이어서 할게."));

  // A failed text is not recorded in the dedupe map: a same-window retry really appends.
  const retry = await failing.speak({ delegationItemId: "dlg_err", disposition: "accepted" });
  assert.equal(retry.skipped, false);
  assert.equal(retry.speechError, undefined);
  assert.equal(out.frames.length, 2);
  assert.deepEqual(out.frames[1], speakFrame("dlg_err", "알겠어, 맡아둘게."));

  const plain = collector({ failOn: 0 });
  const plainSink = createSpeechSink({ append: plain.append, clock });
  const plainFailed = await plainSink.speak({ delegationItemId: "dlg_plain", disposition: "running" });
  assert.equal(plainFailed.speechError, "SPEECH_APPEND_FAILED");
});

test("session_busy, held_draft, turn_conflict and body_wait speak their fixed phrases", async () => {
  const clock = fakeClock();
  const out = collector();
  const sink = createSpeechSink({ append: out.append, clock });
  const cases = [
    ["session_busy", "본체가 다른 작업 중이야. 끝난 뒤에 다시 말해 줘."],
    ["held_draft", phrases.HELD_DRAFT],
    ["turn_conflict", phrases.STEER_TURN_CONFLICT],
    ["body_wait", "본체가 아직 작업 중이라 기다릴게."],
  ];
  for (const [disposition, text] of cases) {
    assert.equal(buildStatusText(disposition), text);
    const result = await sink.speak({ delegationItemId: `dlg_${disposition}`, disposition });
    assert.equal(result.text, text);
    assert.deepEqual(out.frames.at(-1), speakFrame(`dlg_${disposition}`, text));
  }
  assert.equal(out.frames.length, cases.length);
});

test("queue_full picks capacity vs tombstone_saturated in text and in frames", async () => {
  const capacity = buildStatusText("queue_full", { reason: "capacity" });
  const saturated = buildStatusText("queue_full", { reason: "tombstone_saturated" });
  assert.equal(capacity, "지금은 받지 못했어. 하나 끝나면 다시 말해 줘.");
  assert.equal(saturated, "이 통화에서는 더 받을 수 없어. 새 통화로 다시 말해 줘.");
  assert.notEqual(capacity, saturated);
  assert.equal(buildStatusText("queue_full", {}), capacity);
  assert.equal(buildStatusText("queue_full", { reason: "OTHER" }), capacity);
  assert.equal(buildStatusText("queued", { reason: "tombstone_saturated" }), STATUS_TEXT.queued);
  assert.equal(buildStatusText("completed", { reason: "capacity", summary: "보고서" }), "끝났어. 보고서");

  const clock = fakeClock();
  const out = collector();
  const sink = createSpeechSink({ append: out.append, clock });
  const first = await sink.speak({ delegationItemId: "dlg_full", disposition: "queue_full", reason: "capacity" });
  const second = await sink.speak({ delegationItemId: "dlg_full", disposition: "queue_full", reason: "tombstone_saturated" });
  assert.equal(first.text, capacity);
  assert.equal(second.text, saturated);
  assert.deepEqual(out.frames.map((frame) => frame.content[0].text), [capacity, saturated]);
  assert.notEqual(out.frames[0].content[0].text, out.frames[1].content[0].text);
});

test("malformed calls reject without poisoning the serialized chain", async () => {
  const clock = fakeClock();
  const out = collector();
  const sink = createSpeechSink({ append: out.append, clock });
  await assert.rejects(sink.speak({ disposition: "accepted" }), TypeError);
  await assert.rejects(sink.speak({ delegationItemId: "", disposition: "accepted" }), TypeError);
  assert.equal(out.frames.length, 0);
  const ok = await sink.speak({ delegationItemId: "dlg_ok", disposition: "completed", summary: "배포 완료" });
  assert.equal(ok.text, "끝났어. 배포 완료");
  assert.deepEqual(out.frames, [speakFrame("dlg_ok", "끝났어. 배포 완료")]);

  assert.throws(() => buildStatusText("delivered"), RangeError);
  assert.throws(() => createSpeechSink({}), TypeError);
  assert.throws(() => createSpeechSink({ append: () => {}, clock: {} }), TypeError);
});
