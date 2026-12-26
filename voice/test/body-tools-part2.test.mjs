// Public contract-fake scenarios and shared wire fixture. No real body or real-time delays.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createClient } from "../src/adapters/body-endpoint/client.mjs";
import { createBodyPort } from "../src/adapters/body-endpoint/port.mjs";
import { createBodyTools, BODY_PAUSED, UNRESOLVED } from "../src/front/body-tools.mjs";
import * as phrases from "../src/front/phrases.mjs";
import { connectPlain, feedEvent, refusal, startFakeEndpoint, success } from "./support/fake-endpoint.mjs";

export const delivery = (id, entryId = `d-${id}`) => ({
  id: entryId, type: "custom_message", customType: "session_control_delivery", details: { delivery_id: id },
});
export const reply = (id, text, stopReason = "stop") => ({
  id, type: "message", message: { role: "assistant", content: [{ type: "text", text }], stopReason },
});
export const user = (id = "external") => ({ id, type: "message", message: { role: "user", content: "external" } });
export const filler = (n) => Array.from({ length: n }, (_, i) => ({ id: `f-${i}`, type: "custom" }));

export async function setup(t, options = {}) {
  let now = 0, timerId = 0, seq = 0;
  const timers = new Map(), observers = [], logs = [], receipts = [];
  const clock = {
    now: () => now,
    setTimeout: (fn, ms) => { const id = ++timerId; timers.set(id, { fn, at: now + ms }); return id; },
    clearTimeout: (id) => timers.delete(id),
  };
  const s = { isStreaming: false, turn_epoch: 5, compacting: false, editor_has_draft: false, paused: false,
    blocking_question: null, entries: [], ...options.state };
  const observe = (type, handler) => (c, peer) => {
    const answer = handler(c, peer);
    for (const item of [...observers]) if (item.type === type) { observers.splice(observers.indexOf(item), 1); item.resolve(c); }
    return answer;
  };
  const admit = (c) => {
    if (s.editor_has_draft) return refusal(c, "held_draft", "draft", "retry later");
    if (c.type === "steer" && s.isStreaming && c.expected_turn_id !== s.turn_epoch)
      return refusal(c, "turn_conflict", "stale", "read state");
    if (c.type === "prompt" && s.isStreaming) return refusal(c, "session_busy", "busy", "follow up");
    const disposition = s.isStreaming ? "queued" : "started";
    if (!s.isStreaming) { s.turn_epoch++; s.isStreaming = true; }
    receipts.push(c.clientMessageId);
    return success(c, { disposition });
  };
  const handlers = {
    subscribe: (c) => success(c, { cursor: seq }),
    get_state: (c) => success(c, Object.fromEntries(Object.entries(s).filter(([key]) => key !== "entries"))),
    get_entries: (c) => {
      const end = c.before === undefined ? s.entries.length : s.entries.findIndex((e) => e.id === c.before);
      const start = Math.max(0, end - c.tail), entries = s.entries.slice(start, end);
      return success(c, { entries, hasMore: start > 0, next_before: entries[0]?.id });
    },
    prompt: admit, follow_up: admit, steer: admit,
    interrupt: (c) => {
      const interrupted = s.isStreaming && c.turnId === String(s.turn_epoch);
      if (interrupted) s.isStreaming = false;
      return success(c, { interrupted, turnId: String(s.turn_epoch) });
    },
    ...options.handlers,
  };
  const fake = await startFakeEndpoint(Object.fromEntries(Object.entries(handlers).map(([k, h]) => [k, observe(k, h)])));
  const clients = [];
  t.after(async () => {
    tools.close();
    for (const client of clients) client.close();
    await fake.close();
    assert.equal(timers.size, 0, "all injected scheduler handles released");
    t.diagnostic(JSON.stringify({ label: "contract-fake", commands: fake.received, logs }));
  });
  const newPort = async () => { const client = createClient(await connectPlain(fake.path)); clients.push(client); return createBodyPort(client); };
  const port = await newPort();
  const tools = await createBodyTools({ port, clock, log: (v) => logs.push(v), approvalKinds: options.approvalKinds ?? ["ui_button"] });
  return { tools, s, fake, clock, logs, receipts, newPort,
    next: (type) => new Promise((resolve) => observers.push({ type, resolve })),
    emit: (kind, data) => fake.emit(feedEvent(++seq, kind, data)),
    advance: (ms) => { now += ms; for (const [id, task] of [...timers]) if (task.at <= now) { timers.delete(id); task.fn(); } },
    lines: (type) => fake.received.filter((c) => c.type === type),
    writes: () => fake.received.filter((c) => ["prompt", "follow_up", "steer", "interrupt"].includes(c.type)),
  };
}

test("10 approval is required, expires, is single use, and is invalidated by setPort", async (t) => {
  const c = await setup(t, { state: { isStreaming: true } }), { tools } = c;
  const first = await tools.cancelPrepare({ turn: 5 });
  assert.equal((await tools.cancelCommit({ confirmationId: first.confirmationId })).disposition, "declined");
  const expired = await tools.cancelPrepare({ turn: 5 }); c.advance(10000);
  assert.equal((await tools.cancelCommit({ confirmationId: expired.confirmationId, approval: { kind: "ui_button" } })).disposition, "expired");
  const denied = await tools.cancelPrepare({ turn: 5 });
  assert.equal((await tools.cancelCommit({ confirmationId: denied.confirmationId, approval: { kind: "voice" } })).disposition, "confirmation_unavailable");
  assert.equal(c.lines("interrupt").length, 0);
  const valid = await tools.cancelPrepare({ turn: 5 });
  const result = await tools.cancelCommit({ confirmationId: valid.confirmationId, approval: { kind: "ui_button" } });
  assert.equal(result.disposition, "interrupted");
  assert.deepEqual(await tools.cancelCommit({ confirmationId: valid.confirmationId, approval: { kind: "ui_button" } }), result);
  assert.deepEqual(c.lines("interrupt").map((v) => v.turnId), ["5"]);
  c.s.isStreaming = true;
  const stale = await tools.cancelPrepare({ turn: 5 }); await tools.setPort(await c.newPort());
  assert.equal((await tools.cancelCommit({ confirmationId: stale.confirmationId, approval: { kind: "ui_button" } })).disposition, "confirmation_unavailable");
  assert.equal(c.lines("interrupt").length, 1);
});

test("11 status and cancelPrepare never write, and stale prepare conflicts", async (t) => {
  const c = await setup(t, { state: { isStreaming: true } });
  assert.equal((await c.tools.status()).turn, 5);
  assert.equal((await c.tools.cancelPrepare({ turn: 4 })).disposition, "turn_conflict");
  assert.equal(c.writes().length, 0);
});

test("12 timeout preserves tracking and the next wait sees completion", async (t) => {
  const c = await setup(t), { requestId } = await c.tools.ask({ text: "long work" });
  c.s.entries = [delivery(requestId)];
  await c.tools.wait({ requestId, timeoutMs: 0 });
  const reading = c.next("get_entries"), pending = c.tools.wait({ requestId, timeoutMs: 45000 });
  await reading; c.advance(45000);
  const timed = await pending;
  assert.equal(timed.timedOut, true); assert.equal(timed.state, "running");
  c.s.entries.push(reply("final", "Done.")); c.s.isStreaming = false;
  const done = await c.tools.wait({ requestId, timeoutMs: 0 });
  assert.equal(done.state, "completed"); assert.equal(done.finalText, "Done.");
});

test("13 idle error is not completion and a later stopped reply is", async (t) => {
  const c = await setup(t), { requestId } = await c.tools.ask({ text: "retry" });
  c.s.entries = [delivery(requestId), reply("err", "failed", "error")]; c.s.isStreaming = false;
  const first = await c.tools.wait({ requestId, timeoutMs: 0 });
  assert.equal(first.state, "unresolved"); assert.equal(first.finalText, null);
  c.s.entries.push(reply("ok", "Recovered."));
  const done = await c.tools.wait({ requestId, timeoutMs: 0 });
  assert.equal(done.state, "completed"); assert.equal(done.finalText, "Recovered.");
});

test("14 completion on the bound turn with aborted last item is unresolved", async (t) => {
  const c = await setup(t), { requestId } = await c.tools.ask({ text: "abort" });
  c.s.entries = [delivery(requestId)]; await c.tools.wait({ requestId, timeoutMs: 0 });
  c.s.entries.push(reply("aborted", "partial", "aborted"));
  c.emit("completion", { turn_epoch: c.s.turn_epoch });
  await c.tools.status();
  const result = await c.tools.wait({ requestId, timeoutMs: 0 });
  assert.equal(result.state, "unresolved"); assert.equal(result.finalText, null);
});

for (const stopReason of ["toolUse", "stop"]) test(`15 later input closes ${stopReason} window without stealing its successor`, async (t) => {
  const c = await setup(t), { requestId } = await c.tools.ask({ text: "bounded" });
  c.s.entries = [delivery(requestId)]; await c.tools.wait({ requestId, timeoutMs: 0 });
  c.s.entries.push(reply("own", "Own.", stopReason), user(), reply("other", "Other."));
  c.emit("completion", { turn_epoch: c.s.turn_epoch }); await c.tools.status(); c.s.isStreaming = false;
  const result = await c.tools.wait({ requestId, timeoutMs: 0 });
  assert.equal(result.state, stopReason === "stop" ? "completed" : "unresolved");
  assert.deepEqual(result.replies, [{ entryId: "own", text: "Own." }]);
  assert.equal(result.finalText, stopReason === "stop" ? "Own." : null);
});

test("16 paused body refuses ask and redirect without writes", async (t) => {
  const c = await setup(t, { state: { paused: true } });
  assert.equal((await c.tools.ask({ text: "do not resume" })).disposition, "body_paused");
  assert.equal((await c.tools.redirect({ text: "do not resume", turn: 5 })).disposition, "body_paused");
  assert.equal((await c.tools.status()).say, BODY_PAUSED); assert.equal(c.writes().length, 0);
});

test("17 other port errors are unresolved and do not cause another input", async (t) => {
  const c = await setup(t, { handlers: { prompt: (v) => refusal(v, "policy_denied", "no", "screen") } });
  const result = await c.tools.ask({ text: "refused" });
  assert.equal(result.disposition, "unresolved"); assert.equal(result.say, UNRESOLVED);
  assert.deepEqual(c.writes().map((v) => v.type), ["prompt"]);
});

test("18 question is returned once while status reports both question channels and latest report", async (t) => {
  const c = await setup(t), { requestId } = await c.tools.ask({ text: "question" });
  c.s.entries = [delivery(requestId)];
  c.emit("question", { pending: ["q1"] }); c.emit("report", { text: "old" }); c.emit("report", { text: "latest" });
  assert.equal((await c.tools.status()).bodyQuestion, true);
  assert.equal((await c.tools.status()).lastReply, "latest");
  assert.equal((await c.tools.wait({ requestId, timeoutMs: 0 })).bodyQuestion, true);
  const reading = c.next("get_entries"), pending = c.tools.wait({ requestId, timeoutMs: 100 });
  await reading; c.advance(100);
  assert.equal((await pending).timedOut, true);
  c.emit("question", { pending: [] }); c.s.blocking_question = { id: "q2" };
  assert.equal((await c.tools.status()).bodyQuestion, true);
  assert.equal((await c.tools.status()).say, phrases.BODY_ASKED_QUESTION);
});

test("19 setPort resumes from records and close never interrupts running work", async (t) => {
  const c = await setup(t), { requestId } = await c.tools.ask({ text: "reconnect" });
  c.s.entries = [delivery(requestId)]; await c.tools.wait({ requestId, timeoutMs: 0 });
  const reading = c.next("get_entries"), pending = c.tools.wait({ requestId });
  await reading; await c.tools.setPort(await c.newPort());
  assert.equal((await pending).say, phrases.DISCONNECTED);
  c.s.entries.push(reply("ok", "Resumed.")); c.s.isStreaming = false;
  assert.equal((await c.tools.wait({ requestId, timeoutMs: 0 })).finalText, "Resumed.");
  c.s.isStreaming = true; c.tools.close();
  assert.equal(c.lines("interrupt").length, 0); assert.equal(c.writes().length, 1);
});

test("20 concurrent wait receipt excludes another ask's prompt", async (t) => {
  const c = await setup(t), { requestId } = await c.tools.ask({ text: "first" });
  c.s.entries = [delivery(requestId)]; await c.tools.wait({ requestId, timeoutMs: 0 });
  const reading = c.next("get_entries"), pending = c.tools.wait({ requestId });
  await reading; c.s.isStreaming = false; await c.tools.ask({ text: "second" }); c.advance(45000); await pending;
  const log = c.logs.filter((v) => v.fn === "wait").at(-1);
  assert.equal(log.sent.includes("prompt"), false); assert.equal(log.sent.includes("follow_up"), false);
  assert.deepEqual(c.lines("prompt").map((v) => v.message.split("\n\n").at(-1)), ["first", "second"]);
});

test("unconfigured ui_button approval cannot cancel", async (t) => {
  const c = await setup(t, { state: { isStreaming: true }, approvalKinds: [] });
  const token = await c.tools.cancelPrepare({ turn: 5 });
  assert.equal((await c.tools.cancelCommit({ confirmationId: token.confirmationId, approval: { kind: "ui_button" } })).disposition, "confirmation_unavailable");
  assert.equal(c.lines("interrupt").length, 0);
});

test("a stale confirmation never substitutes the latest turn", async (t) => {
  const c = await setup(t, { state: { isStreaming: true } });
  const token = await c.tools.cancelPrepare({ turn: 5 }); c.s.turn_epoch = 6;
  const result = await c.tools.cancelCommit({ confirmationId: token.confirmationId, approval: { kind: "ui_button" } });
  assert.equal(result.disposition, "already_finished"); assert.equal(c.s.isStreaming, true);
  assert.deepEqual(c.lines("interrupt").map((v) => v.turnId), ["5"]);
});

test("new question wakes a pending wait without advancing the clock", async (t) => {
  const c = await setup(t), { requestId } = await c.tools.ask({ text: "question wake" });
  c.s.entries = [delivery(requestId)]; await c.tools.wait({ requestId, timeoutMs: 0 });
  const reading = c.next("get_entries"), pending = c.tools.wait({ requestId });
  await reading; c.emit("question", { pending: ["answer me"] });
  const result = await pending;
  assert.equal(result.bodyQuestion, true); assert.equal(result.timedOut, false);
});

test("bound completion without assistant entries returns NO_REPLY and no speech", async (t) => {
  const c = await setup(t), { requestId } = await c.tools.ask({ text: "no reply" });
  c.s.entries = [delivery(requestId)]; await c.tools.wait({ requestId, timeoutMs: 0 });
  c.emit("completion", { turn_epoch: c.s.turn_epoch }); await c.tools.status();
  const result = await c.tools.wait({ requestId, timeoutMs: 0 });
  assert.equal(result.state, "completed"); assert.equal(result.finalText, null);
  assert.deepEqual(result.speech, []); assert.equal(result.say, "그 요청은 답 없이 끝났어");
});

test("speech comes from the recorded final text with the existing three-sentence filter", async (t) => {
  const c = await setup(t), { requestId } = await c.tools.ask({ text: "speech" });
  c.s.entries = [delivery(requestId), reply("final", "One. Two! Three? Four.")]; c.s.isStreaming = false;
  const result = await c.tools.wait({ requestId, timeoutMs: 0 });
  assert.deepEqual(result.speech, ["One.", "Two!", "Three?", "나머지는 화면에서 봐 줘"]);
  assert.equal(result.finalText, "One. Two! Three? Four.");
});

test("empty question feed does not repeat an unchanged blocking_question", async (t) => {
  const c = await setup(t), { requestId } = await c.tools.ask({ text: "stable question" });
  c.s.entries = [delivery(requestId)]; c.s.blocking_question = { id: "stable" };
  assert.equal((await c.tools.wait({ requestId, timeoutMs: 0 })).bodyQuestion, true);
  c.emit("question", { pending: [] }); await c.tools.status();
  const result = await c.tools.wait({ requestId, timeoutMs: 0 });
  assert.equal(result.bodyQuestion, false); assert.equal(result.timedOut, true);
});

test("R5 delayed started delivery after truncated first200 completes on events", async (t) => {
  const c = await setup(t), { requestId } = await c.tools.ask({ text: "R5 fake delayed delivery" });
  c.s.entries = filler(201); let settled = false;
  const scanned = c.next("get_state"), pending = c.tools.wait({ requestId, timeoutMs: 45000 }).finally(() => { settled = true; });
  await scanned; await c.tools.status();
  assert.equal(c.lines("get_entries").length, 4); assert.equal(settled, false);
  c.s.entries.push(delivery(requestId));
  const reading = c.next("get_entries"); c.emit("report", { text: "delivery ready" }); await reading;
  c.s.entries.push(reply("r5-final", "R5 fake final."));
  c.emit("completion", { turn_epoch: c.s.turn_epoch });
  const result = await pending;
  assert.equal(result.state, "completed"); assert.equal(result.finalText, "R5 fake final.");
  assert.equal(result.boundTurn, 6); assert.equal(result.deliveryEntryId, `d-${requestId}`);
  assert.equal(result.timedOut, false); assert.deepEqual(c.writes().map((v) => v.type), ["prompt"]);
  assert.ok(c.lines("get_entries").every((v) => v.tail === 50)); assert.ok(c.lines("get_entries").length <= 7);
});
