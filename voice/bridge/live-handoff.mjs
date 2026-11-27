// allow: SIZE_OK - one handoff state machine: reservation/queue, owner-utterance binding, single
// wire frame admission + read-back reconciliation, deadline observation, strict steer, and the
// confirm-channel cancel share one lifecycle; splitting it would spread the same live state.
//
// Client-managed handoffs for the Realtime V3 voice lane (plan Todo 5). A `delegation.created`
// whose target is the client is the only write trigger; an `itemAdded` handoff request is audit
// only. Each delegation gets a synchronous (callEpoch, delegationItemId) reservation before any
// await, one pre-reserved clientMessageId, and exactly one wire `prompt` frame: an uncertain write
// is reconciled by reading the delivery record back, never by resending. The observed turn is
// correlated by that clientMessageId across before/nextBefore pages, announced at 120 s, and cut
// at 600 s as an unknown outcome with no resend and no cancel. close() settles every in-flight
// delegation exactly once as { disposition: "closed" } and rejects later ones with HANDOFF_CLOSED.
import { randomUUID } from "node:crypto";
import { BodyEndpointError } from "../src/adapters/body-endpoint/errors.mjs";
import { createBodyPort } from "../src/adapters/body-endpoint/port.mjs";
import { PREFACE_NEW, PREFACE_REDIRECT, withPreface } from "../src/adapters/body-endpoint/prefaces.mjs";
import { sanitizeForSpeech } from "../src/adapters/body-mcp/speakable.mjs";
import { singleSendClient, WriteOutcomeUnknown } from "../src/adapters/body-mcp/single-send.mjs";
import { evaluateConfirmChannel, isEligibleConfirmation, judgeConfirmation } from "../e2e/confirm-gate.mjs";
import * as phrases from "../src/front/phrases.mjs";
import { extractTurnOutcomeFromEntries } from "./entries.mjs";

export const HANDOFF_LIMITS = Object.freeze({
  queue: 8,
  softNoticeMs: 120_000,
  hardDeadlineMs: 600_000,
  utteranceSettleMs: 750,
  utteranceCapMs: 3_000,
  speakableBytes: 500,
  cancelConfirmMs: 60_000,
  pageSize: 20,
  maxPages: 64,
  completedHistory: 64,
});

export const HANDOFF_CODES = Object.freeze(["HANDOFF_BAD_ARGUMENT", "HANDOFF_DUPLICATE_CONFLICT", "HANDOFF_CLOSED"]);

export class HandoffError extends Error {
  constructor(code, message, detail = {}) {
    super(`${code}: ${message}`);
    this.name = "HandoffError";
    this.code = code;
    this.detail = detail;
  }
}

const SAY = Object.freeze({
  askAgain: phrases.NOT_UNDERSTOOD,
  busy: "지금 본체가 다른 작업 중이야. 끝난 뒤에 다시 말해 줘",
  paused: "본체가 멈춰 있어. 화면에서 다시 켜 줘",
  pending: "아직 본체가 작업 중이야. 조금만 더 기다려 줘",
  unknown: "본체가 작업을 끝냈는지 확인하지 못했어. 같은 요청을 다시 보내지는 않았어",
  refused: "본체가 그 요청을 받지 않았어. 다시 말해 줘",
  noActive: phrases.NO_RUNNING_WORK,
  conflict: phrases.STEER_TURN_CONFLICT,
  cancelDeclined: phrases.CANCEL_DECLINED,
  cancelled: phrases.INTERRUPTED,
});

const REFUSALS = new Set(["turn_conflict", "held_draft", "session_busy"]);
const REAL_CLOCK = { now: () => Date.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (timer) => clearTimeout(timer) };

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const graphemeList = (text) => Array.from(GRAPHEMES.segment(text), (part) => part.segment);

/** Split speech at word boundaries, then grapheme clusters, never past `maxBytes` of UTF-8. */
export function splitSpeakable(text, maxBytes = HANDOFF_LIMITS.speakableBytes) {
  const source = typeof text === "string" ? text : "";
  const chunks = [];
  let current = "";
  const flush = () => {
    const value = current.trim();
    if (value !== "") chunks.push(value);
    current = "";
  };
  for (const token of source.match(/\S+\s*/gu) ?? []) {
    if (Buffer.byteLength(current + token, "utf8") <= maxBytes) {
      current += token;
      continue;
    }
    flush();
    if (Buffer.byteLength(token, "utf8") <= maxBytes) {
      current = token;
      continue;
    }
    for (const cluster of graphemeList(token)) {
      if (Buffer.byteLength(current + cluster, "utf8") > maxBytes) flush();
      if (Buffer.byteLength(cluster, "utf8") > maxBytes) {
        // A single cluster above the wire limit cannot stay atomic; the byte ceiling wins here.
        for (const point of cluster) {
          if (Buffer.byteLength(current + point, "utf8") > maxBytes) flush();
          current += point;
        }
        continue;
      }
      current += cluster;
    }
  }
  flush();
  return chunks;
}

function requireDelegation(created, callEpoch, bodySession) {
  if (created?.kind !== "delegation.created" || typeof created.delegationItemId !== "string" || created.delegationItemId === "") {
    throw new HandoffError("HANDOFF_BAD_ARGUMENT", "only a normalized delegation.created with an item id may be handed off");
  }
  if (!Number.isInteger(callEpoch)) throw new HandoffError("HANDOFF_BAD_ARGUMENT", "callEpoch must be an integer");
  if (typeof bodySession !== "string" || bodySession === "") {
    throw new HandoffError("HANDOFF_BAD_ARGUMENT", "bodySession must be a non-empty session id");
  }
}

/**
 * @param {{
 *   connectBody: (input: { bodySession: string }) => Promise<{ client: object, socket?: object, generation: symbol, close?: () => void }>,
 *   appendSpeakable: (event: Readonly<Record<string, unknown>>) => Promise<unknown> | unknown,
 *   clock?: { now: () => number, setTimeout: (fn: () => void, ms: number) => unknown, clearTimeout: (timer: unknown) => void },
 *   expectedSteerBuild?: (generation: symbol) => string | undefined,
 *   confirmation?: { channel: object, ownerId: string, botId: string, wait: (input: { timeoutMs: number, sinceMs: number }) => Promise<object | null> },
 *   onNotice?: (notice: Readonly<Record<string, unknown>>) => void,
 *   onAudit?: (row: Readonly<Record<string, unknown>>) => void,
 * }} options
 */
export function createLiveHandoff(options = {}) {
  const { connectBody, appendSpeakable, clock = REAL_CLOCK, expectedSteerBuild, confirmation, onNotice = () => {}, onAudit = () => {} } = options;
  if (typeof connectBody !== "function") throw new HandoffError("HANDOFF_BAD_ARGUMENT", "connectBody is required");
  if (typeof appendSpeakable !== "function") throw new HandoffError("HANDOFF_BAD_ARGUMENT", "appendSpeakable is required");

  const seen = new Map();
  const inFlight = new Set();
  const sessionBusy = new Map();
  const connections = new Map();
  const utterances = new Map();
  const timers = new Set();
  let closed = false;
  let releaseShutdown;
  const shutdown = new Promise((resolve) => { releaseShutdown = resolve; });

  const sleep = (ms) => new Promise((resolve) => {
    const timer = clock.setTimeout(() => { timers.delete(timer); resolve("timer"); }, Math.max(0, ms));
    timers.add(timer);
  });
  const sleepOrClosed = (ms) => Promise.race([sleep(ms), shutdown.then(() => "closed")]);
  const audit = (row) => onAudit(row);

  function closedResult(record) {
    return { disposition: "closed", callEpoch: record.callEpoch, delegationItemId: record.delegationItemId, say: SAY.unknown };
  }

  function connectionFor(bodySession) {
    const cached = connections.get(bodySession);
    if (cached !== undefined) return cached;
    const promise = Promise.resolve(connectBody({ bodySession })).then((conn) => {
      if (closed) {
        conn.close?.();
        throw new HandoffError("HANDOFF_BAD_ARGUMENT", "handoff adapter is closed");
      }
      conn.closed = false;
      conn.socket?.once?.("close", () => {
        conn.closed = true;
        if (connections.get(bodySession) === promise) connections.delete(bodySession);
      });
      return conn;
    });
    connections.set(bodySession, promise);
    promise.catch(() => {
      if (connections.get(bodySession) === promise) connections.delete(bodySession);
    });
    return promise;
  }

  function utteranceState(callEpoch) {
    let state = utterances.get(callEpoch);
    if (state === undefined) {
      state = { groups: [], open: null };
      utterances.set(callEpoch, state);
    }
    return state;
  }

  /** One utterance is consecutive transcript parts joined until 750 ms of quiet. */
  function noteOwnerUtterance({ text, callEpoch, at = clock.now() } = {}) {
    if (!Number.isInteger(callEpoch)) throw new HandoffError("HANDOFF_BAD_ARGUMENT", "callEpoch must be an integer");
    const value = String(text ?? "").trim();
    if (value === "") return undefined;
    const state = utteranceState(callEpoch);
    if (state.open !== null && at - state.open.lastAt <= HANDOFF_LIMITS.utteranceSettleMs) {
      state.open.text = `${state.open.text} ${value}`;
      state.open.lastAt = at;
      return state.open.text;
    }
    if (state.open !== null) state.groups.push(state.open);
    state.open = { text: value, lastAt: at };
    return value;
  }

  async function bindOwnerUtterance(callEpoch) {
    const state = utteranceState(callEpoch);
    const startedAt = clock.now();
    while (state.open !== null && !closed) {
      const quietLeft = state.open.lastAt + HANDOFF_LIMITS.utteranceSettleMs - clock.now();
      const capLeft = startedAt + HANDOFF_LIMITS.utteranceCapMs - clock.now();
      const left = Math.min(quietLeft, capLeft);
      if (left <= 0) break;
      if (await sleepOrClosed(left) === "closed") return undefined;
    }
    if (closed) return undefined;
    if (state.open !== null) {
      state.groups.push(state.open);
      state.open = null;
    }
    const candidates = state.groups.filter((group) => !group.consumed);
    if (candidates.length !== 1) return undefined;
    candidates[0].consumed = true;
    state.groups = state.groups.filter((group) => !group.consumed);
    return candidates[0].text;
  }

  async function readOutcome(port, clientMessageId) {
    let collected = [];
    let before;
    for (let page = 0; page < HANDOFF_LIMITS.maxPages; page += 1) {
      const result = await port.entries({ tail: HANDOFF_LIMITS.pageSize, ...(before === undefined ? {} : { before }) });
      collected = [...result.entries, ...collected];
      const outcome = extractTurnOutcomeFromEntries(collected, clientMessageId);
      if (outcome !== undefined) return outcome;
      if (!result.hasMore || result.nextBefore === undefined) return undefined;
      before = result.nextBefore;
    }
    return undefined;
  }

  function completions(afterEpoch) {
    const queue = [];
    let wake = null;
    return {
      queue,
      onEvent(event) {
        if (event.kind === "completion" && typeof event.data.turn_epoch === "number" && event.data.turn_epoch > afterEpoch) {
          queue.push(event);
          const fn = wake;
          wake = null;
          fn?.();
        }
      },
      wakeOnce: () => new Promise((resolve) => { wake = () => resolve("wake"); }),
    };
  }

  function outcomeResult(outcome, event) {
    const turnEpoch = typeof event?.data?.turn_epoch === "number" ? event.data.turn_epoch : undefined;
    if (outcome.kind === "answer") return { disposition: "answer", text: outcome.text, turnEpoch };
    return { disposition: "turn_error", text: outcome.text, stopReason: outcome.stopReason ?? null, turnEpoch, say: SAY.unknown };
  }

  async function observe({ record, port, completion, clientMessageId }) {
    const startedAt = clock.now();
    const timer = (id, at) => sleep(at - clock.now()).then(() => id);
    let soft = timer("soft", startedAt + HANDOFF_LIMITS.softNoticeMs);
    const hard = timer("hard", startedAt + HANDOFF_LIMITS.hardDeadlineMs);
    let announced = false;
    const announce = () => {
      announced = true;
      onNotice({ kind: "soft_pending", callEpoch: record.callEpoch, delegationItemId: record.delegationItemId, clientMessageId, elapsedMs: clock.now() - startedAt, say: SAY.pending });
    };
    while (!closed) {
      if (clock.now() - startedAt >= HANDOFF_LIMITS.hardDeadlineMs) {
        return { disposition: "outcome_unknown", clientMessageId, elapsedMs: clock.now() - startedAt, say: SAY.unknown };
      }
      if (!announced && clock.now() - startedAt >= HANDOFF_LIMITS.softNoticeMs) announce();
      if (completion.queue.length > 0) {
        const event = completion.queue.shift();
        const outcome = await readOutcome(port, clientMessageId);
        if (outcome !== undefined) return outcomeResult(outcome, event);
        continue;
      }
      const early = await Promise.race([
        completion.wakeOnce(), hard, shutdown.then(() => "closed"), ...(soft === null ? [] : [soft]),
      ]);
      if (early === "closed") return { disposition: "closed", clientMessageId, say: SAY.unknown };
      if (early === "hard") return { disposition: "outcome_unknown", clientMessageId, elapsedMs: clock.now() - startedAt, say: SAY.unknown };
      if (early === "soft") {
        soft = null;
        if (!announced) announce();
      }
    }
    return { disposition: "closed", clientMessageId, say: SAY.unknown };
  }

  function parseAdmission(data, clientMessageId) {
    const disposition = data?.disposition;
    if (disposition === "started" || disposition === "queued") return { disposition, clientMessageId };
    return { disposition: typeof disposition === "string" ? disposition : "bad_response", clientMessageId, say: SAY.refused };
  }

  async function admit({ tracked, port, text, clientMessageId }) {
    try {
      const answer = await tracked.request("prompt", { message: withPreface(PREFACE_NEW, text), clientMessageId });
      return parseAdmission(answer, clientMessageId);
    } catch (error) {
      if (error instanceof WriteOutcomeUnknown) {
        const outcome = await readOutcome(port, clientMessageId);
        if (outcome === undefined) return { disposition: "outcome_unknown", clientMessageId, reconciled: false, say: SAY.unknown };
        return { disposition: "reconciled", clientMessageId, reconciled: true, outcome };
      }
      if (error instanceof BodyEndpointError && error.code === "BODY_ENDPOINT_REFUSED") {
        const code = error.detail.errorCode;
        return { disposition: REFUSALS.has(code) ? code : "input_refused", clientMessageId, say: SAY.refused };
      }
      throw error;
    }
  }

  async function run(record) {
    try {
      return await execute(record);
    } catch (error) {
      if (closed) return closedResult(record);
      throw error;
    }
  }

  async function execute(record) {
    const text = record.rawText === "" ? await bindOwnerUtterance(record.callEpoch) : record.rawText;
    if (closed) return closedResult(record);
    if (text === undefined) return { disposition: "ask_again", callEpoch: record.callEpoch, delegationItemId: record.delegationItemId, say: SAY.askAgain };
    const connected = await Promise.race([connectionFor(record.bodySession), shutdown.then(() => null)]);
    if (connected === null) return closedResult(record);
    const conn = connected;
    const tracked = singleSendClient(conn.client, () => {});
    const port = createBodyPort(tracked);
    record.conn = conn;
    record.port = port;
    record.tracked = tracked;
    record.generation = conn.generation;
    const before = await port.state();
    if (before.paused) return { disposition: "body_paused", callEpoch: record.callEpoch, delegationItemId: record.delegationItemId, say: SAY.paused };
    if (before.streaming || before.compacting || before.editorHasDraft) {
      return { disposition: "body_busy", callEpoch: record.callEpoch, delegationItemId: record.delegationItemId, say: SAY.busy };
    }
    const completion = completions(before.turnEpoch);
    const subscription = await port.watch(undefined, completion.onEvent);
    try {
      const clientMessageId = `voice-${randomUUID()}`;
      record.clientMessageId = clientMessageId;
      const admission = await admit({ tracked, port, text, clientMessageId });
      if (admission.disposition !== "started" && admission.disposition !== "queued" && admission.disposition !== "reconciled") {
        return { ...admission, callEpoch: record.callEpoch, delegationItemId: record.delegationItemId, text };
      }
      const observed = admission.outcome !== undefined
        ? outcomeResult(admission.outcome, undefined)
        : await observe({ record, port, completion, clientMessageId });
      if (observed.disposition !== "answer") {
        return { ...observed, callEpoch: record.callEpoch, delegationItemId: record.delegationItemId, text, clientMessageId };
      }
      const speech = sanitizeForSpeech(observed.text);
      const chunks = splitSpeakable(speech.speechText);
      if (chunks.length === 0) {
        return { disposition: "no_speech", callEpoch: record.callEpoch, delegationItemId: record.delegationItemId, clientMessageId, text: observed.text };
      }
      for (const chunk of chunks) {
        await appendSpeakable({
          type: "delegation.context.append",
          delegation_item_id: record.delegationItemId,
          channel: "speakable",
          content: [{ type: "input_text", text: chunk }],
        });
      }
      return {
        disposition: "delivered",
        callEpoch: record.callEpoch,
        delegationItemId: record.delegationItemId,
        clientMessageId,
        turnEpoch: observed.turnEpoch,
        speechText: speech.speechText,
        chunks,
      };
    } finally {
      subscription.stop();
    }
  }

  function prune() {
    if (seen.size <= HANDOFF_LIMITS.completedHistory) return;
    for (const [key, record] of seen) {
      if (seen.size <= HANDOFF_LIMITS.completedHistory) return;
      if (!record.active) seen.delete(key);
    }
  }

  function delegationCreated(created, { callEpoch, bodySession } = {}) {
    // Teardown contract: after close() no new delegation is accepted, and this is the only code it
    // can produce; in-flight delegations settle as { disposition: "closed" } exactly once.
    if (closed) {
      return Promise.reject(new HandoffError("HANDOFF_CLOSED", "the handoff adapter is closed; no new delegation is accepted", {
        detail: { callEpoch: callEpoch ?? null, delegationItemId: created?.delegationItemId ?? null },
      }));
    }
    try {
      requireDelegation(created, callEpoch, bodySession);
    } catch (error) {
      return Promise.reject(error);
    }
    const rawText = typeof created.text === "string" ? created.text : "";
    const key = `${callEpoch}:${created.delegationItemId}`;
    const prior = seen.get(key);
    if (prior !== undefined) {
      if (prior.rawText !== rawText) {
        return Promise.reject(new HandoffError("HANDOFF_DUPLICATE_CONFLICT", `delegation ${key} arrived again with different content`, { detail: { key } }));
      }
      return prior.promise;
    }
    if (inFlight.size >= HANDOFF_LIMITS.queue) {
      return { disposition: "handoff_busy", callEpoch, delegationItemId: created.delegationItemId, say: SAY.busy };
    }
    if (sessionBusy.has(bodySession)) {
      return { disposition: "body_busy", callEpoch, delegationItemId: created.delegationItemId, say: SAY.busy };
    }
    const record = { key, rawText, callEpoch, delegationItemId: created.delegationItemId, bodySession, active: true, cancelAttempted: false };
    inFlight.add(key);
    sessionBusy.set(bodySession, key);
    seen.set(key, record);
    record.promise = run(record).finally(() => {
      record.active = false;
      inFlight.delete(key);
      if (sessionBusy.get(bodySession) === key) sessionBusy.delete(bodySession);
      prune();
    });
    return record.promise;
  }

  function steerRefused(reason, record) {
    return { disposition: "steer_refused", reason, callEpoch: record.callEpoch, delegationItemId: record.delegationItemId, say: SAY.conflict };
  }

  async function steer({ callEpoch, delegationItemId, turnEpoch, text } = {}) {
    if (!Number.isInteger(turnEpoch) || typeof text !== "string" || text.trim() === "") {
      throw new HandoffError("HANDOFF_BAD_ARGUMENT", "steer needs an integer turnEpoch and non-empty text");
    }
    const record = seen.get(`${callEpoch}:${delegationItemId}`);
    if (record === undefined || !record.active) {
      return { disposition: "handoff_no_active_turn", callEpoch, delegationItemId, say: SAY.noActive };
    }
    const conn = record.conn;
    if (conn === undefined) return steerRefused("handoff_not_ready", record);
    if (conn.closed || conn.socket?.destroyed || record.generation !== conn.generation) return steerRefused("connection_generation_changed", record);
    if (record.turnEpoch !== undefined && record.turnEpoch !== turnEpoch) return steerRefused("turn_conflict", record);
    const state = await record.port.state();
    const expected = typeof expectedSteerBuild === "function" ? expectedSteerBuild(conn.generation) : undefined;
    if (typeof expected !== "string" || expected === "") return steerRefused("untrusted_steer_build", record);
    if (state.raw.voiceStrictSteerVersion !== 1) return steerRefused("steer_version_mismatch", record);
    if (state.raw.voiceStrictSteerBuild !== expected) return steerRefused("steer_build_mismatch", record);
    if (state.paused) return steerRefused("body_paused", record);
    if (!state.streaming) return steerRefused("no_running_work", record);
    if (state.turnEpoch !== turnEpoch) return steerRefused("turn_conflict", record);
    const clientMessageId = `voice-${randomUUID()}`;
    try {
      const answer = await record.tracked.request("steer", {
        message: withPreface(PREFACE_REDIRECT, text), whenIdle: "reject", expected_turn_id: turnEpoch, clientMessageId,
      });
      record.turnEpoch = turnEpoch;
      if (answer?.disposition === "queued") return { disposition: "queued", clientMessageId, turnEpoch, say: phrases.STEER_QUEUED };
      return { disposition: "steer_outcome_unknown", clientMessageId, turnEpoch, say: SAY.conflict };
    } catch (error) {
      if (error instanceof WriteOutcomeUnknown) return { disposition: "steer_outcome_unknown", clientMessageId: error.requestId, turnEpoch, say: SAY.conflict };
      if (error instanceof BodyEndpointError && error.code === "BODY_ENDPOINT_REFUSED") {
        return { disposition: "steer_refused", reason: error.detail.errorCode, clientMessageId, turnEpoch, say: SAY.conflict };
      }
      throw error;
    }
  }

  async function cancel({ callEpoch, delegationItemId, turnEpoch } = {}) {
    const record = seen.get(`${callEpoch}:${delegationItemId}`);
    if (record === undefined || !record.active) {
      return { disposition: "handoff_no_active_turn", callEpoch, delegationItemId, say: SAY.noActive };
    }
    if (record.cancelAttempted) return { disposition: "cancel_already_attempted", callEpoch, delegationItemId, say: SAY.cancelDeclined };
    const conn = record.conn;
    if (conn === undefined || conn.closed || conn.socket?.destroyed || record.generation !== conn.generation) {
      return { disposition: "cancel_refused", reason: "connection_generation_changed", callEpoch, delegationItemId, say: SAY.cancelDeclined };
    }
    if (record.turnEpoch !== undefined && record.turnEpoch !== turnEpoch) {
      return { disposition: "turn_conflict", callEpoch, delegationItemId, say: SAY.conflict };
    }
    const live = await record.port.state();
    if (live.paused || !live.streaming || live.turnEpoch !== turnEpoch) {
      return { disposition: "turn_conflict", callEpoch, delegationItemId, say: SAY.conflict };
    }
    if (confirmation === undefined) return { disposition: "cancel_unavailable", callEpoch, delegationItemId, say: SAY.cancelDeclined };
    const channel = evaluateConfirmChannel(confirmation.channel);
    if (!channel.isolated) {
      return { disposition: "cancel_refused", reason: channel.code, callEpoch, delegationItemId, say: SAY.cancelDeclined };
    }
    record.cancelAttempted = true;
    const sinceMs = clock.now();
    const reply = await Promise.race([
      Promise.resolve(confirmation.wait({ timeoutMs: HANDOFF_LIMITS.cancelConfirmMs, sinceMs })),
      sleep(HANDOFF_LIMITS.cancelConfirmMs).then(() => null),
      shutdown.then(() => null),
    ]);
    const eligible = reply !== null && isEligibleConfirmation({
      authorId: reply?.authorId, isBot: reply?.isBot, channelId: reply?.channelId, createdTimestamp: reply?.createdTimestamp,
    }, { ownerId: confirmation.ownerId, confirmChannelId: confirmation.channel.channelId, promptAtMs: sinceMs });
    const verdict = eligible ? judgeConfirmation(reply, confirmation.botId) : { kind: "reject", code: "CONFIRM_NOT_ELIGIBLE" };
    if (verdict.kind !== "confirm") {
      return { disposition: "cancel_refused", reason: verdict.code ?? verdict.kind, callEpoch, delegationItemId, say: SAY.cancelDeclined };
    }
    record.turnEpoch = turnEpoch;
    const answer = await record.port.cancel(turnEpoch);
    if (!answer.interrupted) return { disposition: "cancel_refused", reason: "not_interrupted", callEpoch, delegationItemId, say: SAY.cancelDeclined };
    return { disposition: "cancelled", callEpoch, delegationItemId, turnEpoch, say: SAY.cancelled };
  }

  /** Audit/correlation only: an itemAdded handoff_request never writes to the body. */
  function noteItemAdded(item) {
    audit({ kind: "item_added", item });
    return { disposition: "audit_only" };
  }

  /** Barge-in cuts playback in the call layer; it never cancels body work. */
  function noteBargeIn({ callEpoch } = {}) {
    audit({ kind: "barge_in", callEpoch: callEpoch ?? null });
    return { disposition: "barge_in_no_cancel", cancelled: false };
  }

  function close() {
    if (closed) return;
    closed = true;
    releaseShutdown();
    for (const timer of timers) clock.clearTimeout(timer);
    timers.clear();
    for (const pending of connections.values()) {
      Promise.resolve(pending).then((conn) => conn.close?.(), () => {});
    }
    connections.clear();
  }

  return { delegationCreated, noteOwnerUtterance, steer, cancel, noteItemAdded, noteBargeIn, close };
}
