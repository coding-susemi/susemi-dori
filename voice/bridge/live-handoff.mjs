// allow: SIZE_OK - one handoff state machine: per-session FIFO intake, owner-utterance tail
// binding, single wire frame admission + read-back reconciliation, spoken status receipts, the
// pre-write backing guard, deadline observation, strict steer, and the confirm-channel cancel share
// one live lifecycle; splitting it would spread the same live state.
//
// Client-managed handoffs for the Realtime V3 voice lane (plan Todo 4). A `delegation.created`
// whose target is the client is the only write trigger; an `itemAdded` handoff request is audit
// only. Delegations are accepted immediately into a per-session FIFO (at most `queue` outstanding
// per body session) and drain one at a time; every transition speaks exactly one status over
// `delegation.context.append`. Each job keeps the single-write path: one pre-reserved
// clientMessageId, one wire `prompt` frame, and an uncertain write is reconciled by reading the
// delivery record back, never by resending. `beforeBodyWrite` is awaited before the actual
// `prompt`; the handoff then re-checks closing/settlement and probes the backing guard in the same
// synchronous tick as the prompt frame, and refuses to write while a turn is unsettled. close()
// settles every in-flight delegation exactly once as
// { disposition: "closed" } and rejects later ones with HANDOFF_CLOSED.
import { randomUUID } from "node:crypto";
import { BodyEndpointError } from "../src/adapters/body-endpoint/errors.mjs";
import { createBodyPort } from "../src/adapters/body-endpoint/port.mjs";
import { PREFACE_NEW, PREFACE_REDIRECT, withPreface } from "../src/adapters/body-endpoint/prefaces.mjs";
import { sanitizeForSpeech } from "../src/adapters/body-mcp/speakable.mjs";
import { singleSendClient, WriteOutcomeUnknown } from "../src/adapters/body-mcp/single-send.mjs";
import { evaluateConfirmChannel, isEligibleConfirmation, judgeConfirmation } from "../e2e/confirm-gate.mjs";
import { buildStatusText, createSpeechSink, REAL_CLOCK, splitSpeakable, STATUS_TEXT } from "../src/front/live-status.mjs";
import { evaluateLightChatGate } from "../src/front/light-chat-gate.mjs";
import * as phrases from "../src/front/phrases.mjs";
import { extractTurnOutcomeFromEntries } from "./entries.mjs";

// The splitter body lives in src/front/live-status.mjs; keep this import path for the bridge callers.
export { splitSpeakable };

export const HANDOFF_LIMITS = Object.freeze({
  /** Outstanding (not yet settled) delegations allowed per body session. */
  queue: 8,
  softNoticeMs: 120_000,
  hardDeadlineMs: 600_000,
  /** Transcript notes closer than this form one 750 ms group. */
  utteranceSettleMs: 750,
  /** The recent consecutive transcript tail within this window is one owner utterance. */
  utteranceMergeGapMs: 2_000,
  /** A transcript group older than this is dropped instead of bound. */
  utteranceExpiryMs: 30_000,
  speechDedupeMs: 3_000,
  /** How long a held delegation waits for the body to pick it up. */
  queueDeadlineMs: 600_000,
  /** How long one job may wait for an idle body before the terminal body_busy. */
  bodyWaitDeadlineMs: 600_000,
  /** Re-check cadence while waiting for an idle/settled body. */
  idlePollMs: 1_000,
  speakableBytes: 500,
  cancelConfirmMs: 60_000,
  pageSize: 20,
  maxPages: 64,
  /** Detailed terminal records kept in memory; IDs stay in the tombstone sets. */
  completedHistory: 64,
  /** Per callEpoch duplicate-ID tombstones; saturation refuses new IDs, never evicts. */
  tombstones: 4_096,
  /** Queued call-hangup/end phrasing older than this or queued behind prior work is refused before reaching the body. */
  staleCallControlMs: 15_000,
});

const REQ_TAIL = "(?:줘|줘요|주세요|주실래요|주겠니|주겠어요|주시겠어요|주십시오|줄래|줄래요|줄\\s*수\\s*있어|줄\\s*수\\s*있어요|줄\\s*수\\s*있나요)";
const CALL_CONTROL_RE = new RegExp(
  "^(?:(?:알았어|알겠어|응|어|그래|자|그럼|이제|그만|잠깐|제발)[,\\s]+)*"
  + "(?:(?:이제|이|그|저|지금|이번|현재)\\s*)*(?:전화|통화)(?:를|을|도|는|만)?\\s*(?:좀\\s*|그만\\s*|바로\\s*)?"
  + `(?:끊(?:자|어(?:\\s*${REQ_TAIL})?|어요|으세요|으시죠|으라|자고|자며|을게|을래|을래요|읍시다|을까요)`
  + `|끝내(?:자|요|시죠|자고|읍시다|볼까|볼래|볼래요|(?:\\s*${REQ_TAIL}))`
  + `|종료(?:해(?:\\s*${REQ_TAIL})?|하자|합시다|하시죠|할게|할래|할래요|할까요)`
  + `|그만(?:해(?:\\s*${REQ_TAIL})?|하자|합시다|하시죠|할래|할래요|할까요|둬|두자|둘래)`
  + `|나가(?:자|시죠|자고|(?:\\s*${REQ_TAIL})))(?:[\\s,.!?~]*)$`,
  "u",
);

/** True when a delegated request asks to hang up or terminate the active call itself. */
export function isCallControlText(text) {
  return typeof text === "string" && CALL_CONTROL_RE.test(text.trim());
}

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
  unknown: "본체가 작업을 끝냈는지 확인하지 못했어. 같은 요청은 다시 보내지는 않았어",
  refused: "본체가 그 요청을 받지 않았어. 다시 말해 줘",
  noActive: phrases.NO_RUNNING_WORK,
  conflict: phrases.STEER_TURN_CONFLICT,
  cancelDeclined: phrases.CANCEL_DECLINED,
  cancelled: phrases.INTERRUPTED,
});

const REFUSALS = new Set(["turn_conflict", "held_draft", "session_busy"]);

/** Speech errors that may have reached the wire or reflect closed/reconnecting state: no retry. */
const NO_SPEECH_RETRY = new Set(["RTC_TIMEOUT", "CALL_STATE", "RECONNECT_ABORTED"]);

const normalizeText = (text) => String(text ?? "").normalize("NFC").replace(/\s+/gu, " ").trim();

function requireDelegation(created, callEpoch, bodySession) {
  if (created?.kind !== "delegation.created" || typeof created.delegationItemId !== "string" || created.delegationItemId === "") {
    throw new HandoffError("HANDOFF_BAD_ARGUMENT", "only a normalized delegation.created with an item id may be handed off");
  }
  if (!Number.isInteger(callEpoch)) throw new HandoffError("HANDOFF_BAD_ARGUMENT", "callEpoch must be an integer");
  if (typeof bodySession !== "string" || bodySession === "") {
    throw new HandoffError("HANDOFF_BAD_ARGUMENT", "bodySession must be a non-empty session id");
  }
}

/** Wait set woken by any feed event; the losing race member simply stays registered. */
function feedWatcher() {
  const waiters = new Set();
  return {
    onEvent() {
      for (const wake of [...waiters]) wake();
      waiters.clear();
    },
    next() {
      return new Promise((resolve) => { waiters.add(resolve); });
    },
  };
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
 *   beforeBodyWrite?: (input: { callEpoch: number, delegationItemId: string, bodySession: string, text: string, record: object }) => unknown | Promise<unknown>,
 *   onGuardRefused?: (input: { record: object, error: unknown }) => void,
 *   onStatus?: (status: Readonly<Record<string, unknown>>) => void,
 *   settlementProbe?: () => { unsettledTurn?: boolean },
 *   screenAvailable?: boolean,
 * }} options `beforeBodyWrite` is the only body-write gate: without it no job writes. A
 * `settlementProbe` value other than exactly `{ unsettledTurn: false }` (missing, throwing,
 * non-object, any other value) is read conservatively as an unsettled turn.
 */
export function createLiveHandoff(options = {}) {
  const {
    connectBody,
    appendSpeakable,
    clock = REAL_CLOCK,
    expectedSteerBuild,
    confirmation,
    onNotice = () => {},
    onAudit = () => {},
    beforeBodyWrite,
    onGuardRefused = () => {},
    onStatus = () => {},
    settlementProbe,
    waitForPlaybackDrain,
    beforeSpeak = null,
    screenAvailable = false,
  } = options;
  if (typeof connectBody !== "function") throw new HandoffError("HANDOFF_BAD_ARGUMENT", "connectBody is required");
  if (typeof appendSpeakable !== "function") throw new HandoffError("HANDOFF_BAD_ARGUMENT", "appendSpeakable is required");
  if (beforeSpeak !== null && beforeSpeak !== undefined && typeof beforeSpeak !== "function") {
    throw new HandoffError("HANDOFF_BAD_ARGUMENT", "beforeSpeak must be a function or null");
  }

  const sink = createSpeechSink({ append: appendSpeakable, clock, dedupeMs: HANDOFF_LIMITS.speechDedupeMs });
  const seen = new Map();
  const sessions = new Map();
  const connections = new Map();
  const utterances = new Map();
  const tombstones = new Map();
  const timers = new Set();
  const statusCounts = {};
  let closed = false;
  let unsafeSettled = false;
  let lastStatus = null;
  let releaseShutdown;
  const shutdown = new Promise((resolve) => { releaseShutdown = resolve; });

  const sleep = (ms) => new Promise((resolve) => {
    const timer = clock.setTimeout(() => { timers.delete(timer); resolve("timer"); }, Math.max(0, ms));
    timers.add(timer);
  });
  const sleepOrClosed = (ms) => Promise.race([sleep(ms), shutdown.then(() => "closed")]);

  // One call-level reaction on `shutdown` releases every pending retry turn; each turn removes its
  // own registration when another arm wins. No retry attaches its own reaction to `shutdown`, so a
  // finished job leaves no wait behind (snapshot().retryWaits returns to zero).
  const retryWaiters = new Set();
  shutdown.then(() => {
    for (const wake of [...retryWaiters]) wake("closed");
    retryWaiters.clear();
  });
  const audit = (row) => onAudit(row);

  function closedResult(record) {
    return { disposition: "closed", callEpoch: record.callEpoch, delegationItemId: record.delegationItemId, speech_delivered: false };
  }

  // ---------------------------------------------------------------------------------------------
  // Status speech: one sentence per transition, serialized by the sink, never counted delivered on
  // an uncertain failure.

  function emitStatus(record, disposition, extra = {}) {
    const session = record.bodySession === undefined ? undefined : sessionFor(record.bodySession);
    const index = session === undefined ? -1 : session.order.indexOf(record);
    const payload = {
      disposition,
      callEpoch: record.callEpoch,
      delegationItemId: record.delegationItemId,
      queueDepth: session === undefined ? 0 : session.order.length,
      position: index < 0 ? null : index,
      ...extra,
    };
    statusCounts[disposition] = (statusCounts[disposition] ?? 0) + 1;
    lastStatus = payload;
    try {
      onStatus(payload);
    } catch (error) {
      // An ops-log listener must never corrupt call state; the status still counts as emitted.
      void error;
    }
  }

  async function speakText(delegationItemId, disposition, optionsForSpeech = {}) {
    if (closed) return { delivered: false };
    let effectiveSummary = optionsForSpeech.summary;
    if (typeof beforeSpeak === "function") {
      let decision = null;
      try {
        decision = await beforeSpeak({
          delegationItemId,
          disposition,
          summary: optionsForSpeech.summary,
          reason: optionsForSpeech.reason,
        });
      } catch {
        // Fail-open on filter hook errors so critical handoff status is not silently dropped. // no-excuse-ok: catch
        decision = null;
      }
      if (closed) return { delivered: false };
      if (decision !== null && typeof decision === "object") {
        if (decision.action === "suppress") return { delivered: false, suppressed: true };
        if (decision.action === "hold") return { delivered: false, held: true };
        if (typeof decision.summary === "string") {
          let nextSummary = decision.summary.trim();
          const completedPrefix = STATUS_TEXT.completed;
          if (disposition === "completed") {
            if (nextSummary === completedPrefix) nextSummary = "";
            else if (
              nextSummary.startsWith(completedPrefix)
              && /^\s/u.test(nextSummary.slice(completedPrefix.length))
            ) {
              nextSummary = nextSummary.slice(completedPrefix.length).trim();
            }
          }
          effectiveSummary = nextSummary;
        }
      }
    }
    const input = {
      delegationItemId,
      disposition,
      ...(effectiveSummary === undefined ? {} : { summary: effectiveSummary }),
      ...(optionsForSpeech.reason === undefined ? {} : { reason: optionsForSpeech.reason }),
    };
    let result = await sink.speak(input);
    // Only an error that proves the frame never left may be retried; timeouts and state aborts never retry.
    if (result.speechError !== undefined && !NO_SPEECH_RETRY.has(result.speechError) && !closed) {
      result = await sink.speak(input);
    }
    if (result.speechError !== undefined) return { delivered: false, error: result.speechError };
    if (result.closed === true) return { delivered: false };
    return { delivered: true };
  }

  const speakStatus = (record, disposition, optionsForSpeech) => speakText(record.delegationItemId, disposition, optionsForSpeech);

  function withSpeech(result, speech) {
    return {
      ...result,
      speech_delivered: speech.delivered,
      ...(speech.error === undefined ? {} : { speechError: speech.error }),
    };
  }

  // ---------------------------------------------------------------------------------------------
  // Sessions (one FIFO per body session) and reservations.

  function sessionFor(bodySession) {
    let session = sessions.get(bodySession);
    if (session === undefined) {
      session = { queue: [], order: [], running: false, dispatchingRecord: null, pendingCompletedSpeech: null };
      sessions.set(bodySession, session);
    }
    return session;
  }

  async function waitForPriorSpeechDrain(record) {
    const session = sessionFor(record.bodySession);
    const prior = session.pendingCompletedSpeech;
    session.pendingCompletedSpeech = null;
    if (typeof waitForPlaybackDrain !== "function" || closed) return;
    try {
      await Promise.race([
        Promise.resolve().then(() => waitForPlaybackDrain({
          reason: "completed_to_running",
          delegationItemId: record.delegationItemId,
          priorDelegationItemId: prior?.delegationItemId ?? null,
          expectPlayback: prior !== null,
          completedAt: prior?.at ?? null,
        })),
        shutdown.then(() => ({ waited: false, reason: "closed" })),
      ]);
    } catch { // no-excuse-ok: catch - drain wait failure must never block or fail a live job.
      // Fall through so the running status still speaks.
    }
  }

  function settleRecord(record, result) {
    if (record.settled) return result;
    record.settled = true;
    record.active = false;
    record.state = "terminal";
    record.result = result;
    const session = sessionFor(record.bodySession);
    session.order = session.order.filter((entry) => entry !== record);
    session.queue = session.queue.filter((entry) => entry !== record);
    prune();
    record.resolve(result);
    record.releaseSettled?.(result);
    return result;
  }

  function failRecord(record, error) {
    const result = {
      disposition: "failed",
      callEpoch: record.callEpoch,
      delegationItemId: record.delegationItemId,
      code: typeof error?.code === "string" ? error.code : "HANDOFF_INTERNAL_ERROR",
      speech_delivered: false,
    };
    if (!record.settled) settleOnce(record, result, "failed");
    return result;
  }

  /**
   * Settle a record and emit its lifecycle status exactly once. Settlement is synchronous, so the
   * settled check, the result and the status cannot interleave with another terminal path; a path
   * that loses the race returns the first result and never emits a second terminal status. The
   * status is emitted only after `settled` is marked.
   */
  function settleOnce(record, result, disposition) {
    if (record.settled) return record.result;
    settleRecord(record, result);
    emitStatus(record, disposition);
    return result;
  }

  function prune() {
    let terminal = 0;
    for (const record of seen.values()) if (record.settled) terminal += 1;
    if (terminal <= HANDOFF_LIMITS.completedHistory) return;
    for (const [key, record] of seen) {
      if (terminal <= HANDOFF_LIMITS.completedHistory) return;
      if (record.settled) {
        seen.delete(key);
        terminal -= 1;
      }
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Duplicate-ID tombstones: kept per callEpoch, capped, never evicted.

  function tombstoneSet(callEpoch) {
    let set = tombstones.get(callEpoch);
    if (set === undefined) {
      set = new Set();
      tombstones.set(callEpoch, set);
    }
    return set;
  }

  function recordTombstone(callEpoch, delegationItemId) {
    const set = tombstoneSet(callEpoch);
    if (set.has(delegationItemId)) return true;
    if (set.size >= HANDOFF_LIMITS.tombstones) return false;
    set.add(delegationItemId);
    return true;
  }

  // ---------------------------------------------------------------------------------------------
  // Owner transcript: individual notes keep their own timestamp so an explicit body can take one
  // fragment; adjacent notes inside 750 ms form one group, and only a run whose gap is within the
  // 2 s merge window becomes one utterance.

  function utteranceState(callEpoch) {
    let state = utterances.get(callEpoch);
    if (state === undefined) {
      state = { pieces: [], empties: new Set(), binding: Promise.resolve() };
      utterances.set(callEpoch, state);
    }
    return state;
  }

  /** One transcript note; returns the note text (empty input is ignored). */
  function noteOwnerUtterance({ text, callEpoch, at = clock.now() } = {}) {
    if (!Number.isInteger(callEpoch)) throw new HandoffError("HANDOFF_BAD_ARGUMENT", "callEpoch must be an integer");
    const value = String(text ?? "").trim();
    if (value === "") return undefined;
    const state = utteranceState(callEpoch);
    state.pieces.push({ text: value, at, consumed: false });
    return value;
  }

  function livePieces(state, now = clock.now()) {
    return state.pieces.filter((piece) => !piece.consumed && now - piece.at <= HANDOFF_LIMITS.utteranceExpiryMs);
  }

  function dropSpentPieces(state) {
    state.pieces = state.pieces.filter((piece) => !piece.consumed);
  }

  function waitingEmpties(state) {
    return [...state.empties].filter((record) => !record.settled && record.text === undefined && record.rawText === "");
  }

  /** The earliest empty delegation that arrived after the fragment; else the latest one waiting. */
  function ownerOfPiece(piece, state) {
    const empties = waitingEmpties(state);
    const after = empties.filter((record) => record.arrivedAt >= piece.at).sort((a, b) => a.arrivedAt - b.arrivedAt);
    if (after.length > 0) return after[0];
    const latest = empties.slice().sort((a, b) => b.arrivedAt - a.arrivedAt);
    return latest[0];
  }

  /** The recent consecutive run of pieces owned by this record. */
  function ownedTail(record, state, pieces = livePieces(state)) {
    const owned = pieces.filter((piece) => ownerOfPiece(piece, state) === record).sort((a, b) => a.at - b.at);
    if (owned.length === 0) return [];
    const tail = [owned[owned.length - 1]];
    for (let index = owned.length - 2; index >= 0; index -= 1) {
      if (tail[0].at - owned[index].at <= HANDOFF_LIMITS.utteranceMergeGapMs) tail.unshift(owned[index]);
      else break;
    }
    return tail;
  }

  async function waitForQuiet(state) {
    while (!closed) {
      const live = livePieces(state);
      if (live.length === 0) return true;
      const lastAt = live[live.length - 1].at;
      const left = lastAt + HANDOFF_LIMITS.utteranceMergeGapMs - clock.now();
      if (left <= 0) return true;
      if (await sleepOrClosed(left) === "closed") return false;
    }
    return false;
  }

  function receiptDisposition(record) {
    const session = sessionFor(record.bodySession);
    // The head of the session queue starts right away; everything behind it is queued.
    return session.order.indexOf(record) === 0 ? "accepted" : "queued";
  }

  function startBinding(record) {
    const state = utteranceState(record.callEpoch);
    state.empties.add(record);
    const task = async () => {
      try {
        return await bindOwnerUtterance(record, state);
      } catch (error) {
        state.empties.delete(record);
        if (record.settled || closed) return undefined;
        throw error;
      }
    };
    const chained = state.binding.then(task, task);
    state.binding = chained.then(() => {}, () => {});
    return chained;
  }

  async function bindOwnerUtterance(record, state) {
    if (record.settled || closed) {
      state.empties.delete(record);
      return undefined;
    }
    const quiet = await waitForQuiet(state);
    if (!quiet || closed || record.settled) {
      state.empties.delete(record);
      return undefined;
    }
    const pieces = ownedTail(record, state);
    for (const piece of pieces) piece.consumed = true;
    state.empties.delete(record);
    if (pieces.length === 0) {
      dropSpentPieces(state);
      const speech = await speakText(record.delegationItemId, "ask_again");
      const result = withSpeech({ disposition: "ask_again", callEpoch: record.callEpoch, delegationItemId: record.delegationItemId }, speech);
      record.state = "ask_again";
      emitStatus(record, "ask_again");
      settleRecord(record, result);
      return undefined;
    }
    dropSpentPieces(state);
    record.text = pieces.map((piece) => piece.text).join(" ");
    const gate = evaluateLightChatGate(record.text);
    if (gate.handledLocally) {
      const result = {
        disposition: "handled_locally",
        handledLocally: true,
        reason: gate.reason,
        callEpoch: record.callEpoch,
        delegationItemId: record.delegationItemId,
        text: record.text,
        speech_delivered: false,
      };
      record.state = "handled_locally";
      settleOnce(record, result, "handled_locally");
      return undefined;
    }
    const receipt = receiptDisposition(record);
    emitStatus(record, receipt);
    void speakStatus(record, receipt);
    return record.text;
  }

  /** Exact fragment, then a consecutive span, then the tail suffix; all matches stay unconsumed. */
  function matchPieces(pieces, normalized) {
    if (normalized === "") return [];
    for (let index = pieces.length - 1; index >= 0; index -= 1) {
      if (normalizeText(pieces[index].text) === normalized) return [pieces[index]];
    }
    for (let end = pieces.length - 1; end >= 0; end -= 1) {
      let joined = normalizeText(pieces[end].text);
      for (let start = end - 1; start >= 0; start -= 1) {
        joined = `${normalizeText(pieces[start].text)} ${joined}`;
        if (joined === normalized) return pieces.slice(start, end + 1);
        if (joined.length > normalized.length) break;
      }
    }
    const tail = pieces[pieces.length - 1];
    if (tail !== undefined && normalizeText(tail.text).endsWith(normalized)) return [tail];
    return [];
  }

  /**
   * A refused or aliased explicit body marks the fragments it quoted as consumed, unless an empty
   * delegation that arrived later is already waiting for them.
   */
  function consumeQuotedPieces(callEpoch, normalized) {
    const state = utteranceState(callEpoch);
    const pieces = livePieces(state);
    const quoted = matchPieces(pieces, normalized);
    const waiting = waitingEmpties(state);
    for (const piece of quoted) {
      const reserved = waiting.some((record) => record.arrivedAt >= piece.at);
      if (!reserved) piece.consumed = true;
    }
    dropSpentPieces(state);
  }

  // ---------------------------------------------------------------------------------------------
  // Connections.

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

  // ---------------------------------------------------------------------------------------------
  // Outcome observation.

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
      emitStatus(record, "progress");
      void speakStatus(record, "progress");
    };
    while (!closed) {
      if (clock.now() - startedAt >= HANDOFF_LIMITS.hardDeadlineMs) {
        return { disposition: "outcome_unknown", clientMessageId, elapsedMs: clock.now() - startedAt, say: SAY.unknown };
      }
      if (!announced && clock.now() - startedAt >= HANDOFF_LIMITS.softNoticeMs) announce();
      if (completion.queue.length > 0) {
        const event = completion.queue.shift();
        let outcome;
        try {
          outcome = await readOutcome(port, clientMessageId);
        } catch {
          return { disposition: "outcome_unknown", clientMessageId, elapsedMs: clock.now() - startedAt, say: SAY.unknown };
        }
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

  // ---------------------------------------------------------------------------------------------
  // Admission.

  function parseAdmission(data, clientMessageId) {
    const disposition = data?.disposition;
    if (disposition === "started" || disposition === "queued" || disposition === "held") return { disposition, clientMessageId };
    return { disposition: typeof disposition === "string" ? disposition : "bad_response", clientMessageId, say: SAY.refused };
  }

  async function admit({ tracked, port, text, clientMessageId }) {
    try {
      const answer = await tracked.request("prompt", { message: withPreface(PREFACE_NEW, text), clientMessageId });
      return parseAdmission(answer, clientMessageId);
    } catch (error) {
      if (error instanceof WriteOutcomeUnknown) {
        let outcome;
        try {
          outcome = await readOutcome(port, clientMessageId);
        } catch {
          // A failed read-back cannot confirm the write: never resend, settle as unknown.
          return { disposition: "outcome_unknown", clientMessageId, reconciled: false, say: SAY.unknown };
        }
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

  /** Missing/throwing/non-object probe or any value other than `false` means "unsettled". */
  function probeUnsettled() {
    if (typeof settlementProbe !== "function") return true;
    try {
      const value = settlementProbe();
      if (value === null || typeof value !== "object") return true;
      return value.unsettledTurn !== false;
    } catch {
      return true;
    }
  }

  const settleExpired = (startedAt) => startedAt + HANDOFF_LIMITS.bodyWaitDeadlineMs - clock.now() <= 0;

  async function waitForSettlement({ record, feed, startedAt = clock.now() }) {
    while (!closed && !record.settled) {
      // Deadline before probe: a probe that flips settled on the deadline wake must not win.
      if (settleExpired(startedAt)) return "deadline";
      if (!probeUnsettled()) return "settled";
      const left = startedAt + HANDOFF_LIMITS.bodyWaitDeadlineMs - clock.now();
      const wake = await Promise.race([
        feed.next(),
        sleep(Math.min(left, HANDOFF_LIMITS.idlePollMs)).then(() => "poll"),
        shutdown.then(() => "closed"),
      ]);
      if (wake === "closed") return "closed";
      // After every await, expiry is re-checked before the next probe can report settled.
      if (settleExpired(startedAt)) return "deadline";
    }
    return "closed";
  }

  /**
   * One poll turn of the pre-write wait. The timer, a feed event, the record's settlement or close
   * releases the turn; the registration is removed in the same turn the wait settles, so a
   * finished job never holds a retry shutdown wait.
   */
  function waitRetryTurn({ record, feed, ms }) {
    if (closed || record.settled) return Promise.resolve("closed");
    return new Promise((resolve) => {
      let done = false;
      let timer;
      const finish = (wake) => {
        if (done) return;
        done = true;
        retryWaiters.delete(finish);
        clock.clearTimeout(timer);
        resolve(wake);
      };
      timer = clock.setTimeout(() => finish("poll"), Math.max(0, ms));
      retryWaiters.add(finish);
      void feed.next().then(() => finish("feed"));
      void record.settledPromise.then(() => finish("settled"));
    });
  }

  async function waitForIdle({ port, feed }) {
    const startedAt = clock.now();
    const deadline = startedAt + HANDOFF_LIMITS.bodyWaitDeadlineMs;
    while (!closed) {
      const left = deadline - clock.now();
      if (left <= 0) return "deadline";
      const wake = await Promise.race([
        feed.next(),
        sleep(Math.min(left, HANDOFF_LIMITS.idlePollMs)).then(() => "poll"),
        shutdown.then(() => "closed"),
      ]);
      if (wake === "closed" || closed) return "closed";
      if (clock.now() >= deadline) return "deadline";
      const state = await port.state();
      if (state.paused) return "paused";
      if (!state.streaming && !state.compacting && !state.editorHasDraft) return "idle";
    }
    return "closed";
  }

  function refusalSpeech(disposition) {
    return Object.hasOwn(STATUS_TEXT, disposition) ? disposition : "input_refused";
  }

  function guardCode(error) {
    return typeof error?.code === "string" && error.code !== "" ? error.code : "HANDOFF_GUARD_REFUSED";
  }

  function guardView(record) {
    return {
      callEpoch: record.callEpoch,
      delegationItemId: record.delegationItemId,
      bodySession: record.bodySession,
      state: record.state,
      settled: record.settled,
    };
  }

  function refusedGuard(record, text, code, message) {
    // The guard can throw after settleUnsafe/close already settled this record while
    // `beforeBodyWrite` was pending; that first result owns the one terminal status.
    if (record.settled) return record.result;
    if (closed) {
      const result = closedResult(record);
      settleRecord(record, result);
      return result;
    }
    const result = {
      disposition: "guard_refused",
      code,
      ...(message === undefined ? {} : { message }),
      callEpoch: record.callEpoch,
      delegationItemId: record.delegationItemId,
      text,
      speech_delivered: false,
    };
    return settleOnce(record, result, "guard_refused");
  }

  async function execute(record, text) {
    const base = { callEpoch: record.callEpoch, delegationItemId: record.delegationItemId, text };
    let connected;
    try {
      connected = await Promise.race([connectionFor(record.bodySession), shutdown.then(() => null)]);
      if (connected === null || closed) return closedResult(record);
    } catch (error) {
      if (closed) return closedResult(record);
      const speech = await speakStatus(record, "connect_failed");
      return withSpeech({ ...base, disposition: "connect_failed" }, speech);
    }
    const tracked = singleSendClient(connected.client, () => {});
    const port = createBodyPort(tracked);
    record.conn = connected;
    record.port = port;
    record.tracked = tracked;
    record.generation = connected.generation;
    let before;
    try {
      before = await port.state();
    } catch {
      if (closed) return closedResult(record);
      const speech = await speakStatus(record, "connect_failed");
      return withSpeech({ ...base, disposition: "connect_failed" }, speech);
    }
    if (before.paused) {
      const speech = await speakStatus(record, "body_paused");
      return withSpeech({ ...base, disposition: "body_paused" }, speech);
    }
    const completion = completions(before.turnEpoch);
    const feed = feedWatcher();
    let subscription;
    try {
      // Open the feed first: a state/completion wakeup must be reachable before the write.
      subscription = await port.watch(undefined, (event) => {
        feed.onEvent(event);
        completion.onEvent(event);
      });
    } catch {
      if (closed) return closedResult(record);
      const speech = await speakStatus(record, "connect_failed");
      return withSpeech({ ...base, disposition: "connect_failed" }, speech);
    }
    try {
      if (before.streaming || before.compacting || before.editorHasDraft) {
        record.state = "body_wait";
        emitStatus(record, "body_wait");
        await speakStatus(record, "body_wait");
        let waited;
        try {
          waited = await waitForIdle({ port, feed });
        } catch {
          if (closed) return closedResult(record);
          const failed = await speakStatus(record, "connect_failed");
          return withSpeech({ ...base, disposition: "connect_failed" }, failed);
        }
        if (waited === "closed" || closed) return closedResult(record);
        if (waited === "paused") {
          const speech = await speakStatus(record, "body_paused");
          return withSpeech({ ...base, disposition: "body_paused" }, speech);
        }
        if (waited === "deadline") {
          const speech = await speakStatus(record, "body_busy");
          return withSpeech({ ...base, disposition: "body_busy" }, speech);
        }
      }

      // Pre-write guard: without the callback there is no body-write path at all.
      if (typeof beforeBodyWrite !== "function") {
        return refusedGuard(record, text, "HANDOFF_NO_GUARD_PATH");
      }
      record.state = "guard_wait";
      try {
        await beforeBodyWrite({ callEpoch: record.callEpoch, delegationItemId: record.delegationItemId, bodySession: record.bodySession, text, record: guardView(record) });
      } catch (error) {
        const current = refusedGuard(record, text, guardCode(error), typeof error?.message === "string" ? error.message : undefined);
        try {
          onGuardRefused({ record: guardView(record), error });
        } catch (callbackError) {
          // The owner's shutdown callback must not leave the refused record unsettled twice.
          void callbackError;
        }
        return current;
      }
      // Wait for a settled body, then probe once more in the very same synchronous tick as the
      // prompt frame: no await may run between that probe and `tracked.request("prompt")`. If a
      // fresh turn appeared in the gap, do not write and wait for its settlement instead.
      const clientMessageId = `voice-${randomUUID()}`;
      // One deadline for the whole pre-write wait: a fresh turn must not restart the 600 s window.
      const settleStartedAt = clock.now();
      for (;;) {
        if (closed || record.settled) return closedResult(record);
        if (settleStartedAt + HANDOFF_LIMITS.bodyWaitDeadlineMs - clock.now() <= 0) {
          // The deadline belongs to this whole pre-write wait, not to the latest probe result: a
          // fresh turn must neither restart it nor let a flipping probe skip the check.
          return refusedGuard(record, text, "HANDOFF_GUARD_UNSETTLED");
        }
        const settlement = await waitForSettlement({ record, feed, startedAt: settleStartedAt });
        if (settlement === "closed" || closed || record.settled) return closedResult(record);
        // The wait can be woken by a poll at/after the deadline: re-check expiry before consulting
        // the probe or admitting the write, so a probe flip cannot authorize an expired write.
        if (settlement === "deadline" || settleExpired(settleStartedAt)) {
          return refusedGuard(record, text, "HANDOFF_GUARD_UNSETTLED");
        }
        if (closed || record.settled || record.writeAdmitted) return closedResult(record);
        if (probeUnsettled()) {
          // A probe that alternates settled/unsettled must yield: wait one poll turn instead of
          // spinning microtasks, so timers, I/O and the shared deadline can make progress.
          const retryLeft = settleStartedAt + HANDOFF_LIMITS.bodyWaitDeadlineMs - clock.now();
          if (retryLeft <= 0) continue;
          const woke = await waitRetryTurn({ record, feed, ms: Math.min(retryLeft, HANDOFF_LIMITS.idlePollMs) });
          if (woke === "closed" || closed || record.settled) return closedResult(record);
          // After every await, expiry is re-checked before the next probe or any write.
          if (settleExpired(settleStartedAt)) return refusedGuard(record, text, "HANDOFF_GUARD_UNSETTLED");
          continue;
        }
        // The final synchronous probe may cross the 600 s deadline during its own body; re-check
        // before setting writeAdmitted or calling admit.
        if (clock.now() - settleStartedAt >= HANDOFF_LIMITS.bodyWaitDeadlineMs) {
          return refusedGuard(record, text, "HANDOFF_GUARD_UNSETTLED");
        }
        // Re-check stale call-control at the synchronous write boundary (body/guard waits may have
        // aged an originally empty-queue hangup past staleCallControlMs).
        if (isCallControlText(text) && (record.queuedBehind || clock.now() - record.arrivedAt >= HANDOFF_LIMITS.staleCallControlMs)) {
          const speech = await speakStatus(record, "input_refused");
          return withSpeech({ ...base, disposition: "input_refused", staleCallControlRefused: true }, speech);
        }
        record.clientMessageId = clientMessageId;
        record.writeAdmitted = true;
        break;
      }
      // admit() reaches tracked.request("prompt") before its first await; the write starts now.
      const admission = await admit({ tracked, port, text, clientMessageId });
      if (admission.disposition === "held") {
        record.state = "held";
        emitStatus(record, "held");
        await speakStatus(record, "held");
        const woke = await Promise.race([
          feed.next(),
          sleep(HANDOFF_LIMITS.queueDeadlineMs).then(() => "deadline"),
          shutdown.then(() => "closed"),
        ]);
        if (woke === "closed" || closed) return closedResult(record);
        if (woke === "deadline") {
          const speech = await speakStatus(record, "outcome_unknown");
          return withSpeech({ ...base, disposition: "outcome_unknown", clientMessageId, say: SAY.unknown }, speech);
        }
        record.state = "running";
      } else if (admission.disposition === "started" || admission.disposition === "queued") {
        record.state = "running";
        emitStatus(record, "running");
        await waitForPriorSpeechDrain(record);
        if (closed) return closedResult(record);
        await speakStatus(record, "running");
      } else if (admission.disposition !== "reconciled") {
        record.state = "terminal";
        const speech = await speakStatus(record, refusalSpeech(admission.disposition));
        return withSpeech({ ...base, disposition: admission.disposition, clientMessageId }, speech);
      }

      const observed = admission.outcome !== undefined
        ? outcomeResult(admission.outcome, undefined)
        : await observe({ record, port, completion, clientMessageId });
      if (observed.disposition === "closed" || closed) return closedResult(record);
      if (observed.disposition === "outcome_unknown") {
        const speech = await speakStatus(record, "outcome_unknown");
        return withSpeech({ ...base, disposition: "outcome_unknown", clientMessageId, say: SAY.unknown }, speech);
      }
      if (observed.disposition !== "answer") {
        const speech = await speakStatus(record, "failed");
        return withSpeech({ ...base, disposition: "failed", clientMessageId, turnEpoch: observed.turnEpoch, stopReason: observed.stopReason ?? null }, speech);
      }
      const speech = sanitizeForSpeech(observed.text, { screenAvailable });
      const completedText = buildStatusText("completed", { summary: speech.speechText });
      const chunks = splitSpeakable(completedText);
      const spoken = await speakStatus(record, "completed", { summary: speech.speechText });
      if (spoken.delivered) {
        sessionFor(record.bodySession).pendingCompletedSpeech = {
          delegationItemId: record.delegationItemId,
          at: clock.now(),
        };
      }
      return withSpeech({
        ...base,
        disposition: speech.speechText === "" ? "no_speech" : "delivered",
        clientMessageId,
        turnEpoch: observed.turnEpoch,
        speechText: speech.speechText,
        chunks,
      }, spoken);
    } finally {
      subscription.stop();
    }
  }

  // ---------------------------------------------------------------------------------------------
  // FIFO drain: one job per session at a time, in reservation order.

  /** Terminal lifecycle word for a settled job; the result keeps its delivery disposition. */
  function terminalStatus(disposition) {
    return disposition === "delivered" || disposition === "no_speech" ? "completed" : disposition;
  }

  function drain(session) {
    if (session.running) return;
    session.running = true;
    void (async () => {
      try {
        while (!closed) {
          const record = session.queue[0];
          if (record === undefined) break;
          if (record.settled) {
            session.queue.shift();
            continue;
          }
          let text;
          try {
            text = await Promise.race([record.textPromise, record.settledPromise]);
          } catch (error) {
            if (!record.settled) failRecord(record, error);
            session.queue.shift();
            continue;
          }
          if (record.settled) {
            session.queue = session.queue.filter((entry) => entry !== record);
            continue;
          }
          if (closed) break;
          if (text === undefined || text === "") {
            // Binding already settled this as ask_again; never write an empty prompt.
            if (!record.settled) failRecord(record, Object.assign(new Error("delegation has no bound text"), { code: "HANDOFF_EMPTY_TEXT" }));
            session.queue.shift();
            continue;
          }
          if (isCallControlText(text) && (record.queuedBehind || clock.now() - record.arrivedAt >= HANDOFF_LIMITS.staleCallControlMs)) {
            const speech = await speakStatus(record, "input_refused");
            settleOnce(record, withSpeech({
              disposition: "input_refused",
              callEpoch: record.callEpoch,
              delegationItemId: record.delegationItemId,
              bodySession: record.bodySession,
              staleCallControlRefused: true,
            }, speech), "input_refused");
            session.queue = session.queue.filter((entry) => entry !== record);
            continue;
          }
          record.state = "dispatching";
          session.dispatchingRecord = record;
          let result;
          try {
            result = await execute(record, text);
          } catch (error) {
            result = closed ? closedResult(record) : failRecord(record, error);
          } finally {
            if (session.dispatchingRecord === record) session.dispatchingRecord = null;
          }
          // The ops log reports the lifecycle word once; delegation-result keeps delivered/no_speech.
          settleOnce(record, result, terminalStatus(result.disposition));
          session.queue = session.queue.filter((entry) => entry !== record);
        }
      } finally {
        session.running = false;
        if (!closed && session.queue.some((record) => !record.settled)) drain(session);
      }
    })();
  }

  // ---------------------------------------------------------------------------------------------
  // Intake.

  function makeRecord({ key, rawText, callEpoch, delegationItemId, bodySession }) {
    let resolve;
    let releaseSettled;
    const promise = new Promise((settle) => { resolve = settle; });
    // The drain waits for the head's text or for that head to be replaced/settled.
    const settled = new Promise((settle) => { releaseSettled = settle; });
    return {
      key,
      rawText,
      text: rawText === "" ? undefined : rawText,
      callEpoch,
      delegationItemId,
      bodySession,
      state: "accepted",
      settled: false,
      active: true,
      queuedBehind: false,
      arrivedAt: clock.now(),
      promise,
      settledPromise: settled,
      releaseSettled,
      resolve,
    };
  }

  function activeBoundByText(callEpoch, normalized) {
    if (normalized === "") return undefined;
    let found;
    for (const record of seen.values()) {
      if (found !== undefined) break;
      if (record.callEpoch !== callEpoch || record.settled) continue;
      if (record.text === undefined) continue;
      if (normalizeText(record.text) === normalized) found = record;
    }
    return found;
  }

  function settleAliasTakeover(empty, explicitId, tombstoneRecorded) {
    const result = {
      disposition: "duplicate_ignored",
      callEpoch: empty.callEpoch,
      delegationItemId: empty.delegationItemId,
      aliasedTo: explicitId,
      reusedTerminal: false,
      tombstoneRecorded,
      speech_delivered: false,
    };
    return settleRecord(empty, result);
  }

  async function refuseIntake(delegationItemId, callEpoch, bodySession, disposition, reason) {
    const speech = await speakText(delegationItemId, disposition, reason === undefined ? {} : { reason });
    const session = sessionFor(bodySession);
    statusCounts[disposition] = (statusCounts[disposition] ?? 0) + 1;
    lastStatus = { disposition, callEpoch, delegationItemId, queueDepth: session.order.length, position: null, ...(reason === undefined ? {} : { reason }) };
    return withSpeech({
      disposition,
      ...(reason === undefined ? {} : { reason }),
      callEpoch,
      delegationItemId,
    }, speech);
  }

  function enqueueAt(session, record, orderIndex, queueIndex) {
    if (orderIndex === undefined || orderIndex < 0) session.order.push(record);
    else session.order.splice(Math.min(orderIndex, session.order.length), 0, record);
    if (queueIndex === undefined || queueIndex < 0) session.queue.push(record);
    else session.queue.splice(Math.min(queueIndex, session.queue.length), 0, record);
  }

  function delegationCreated(created, { callEpoch, bodySession } = {}) {
    // Teardown contract: after close() no new delegation is accepted, and this is the only code it
    // can produce; in-flight delegations settle as { disposition: "closed" } exactly once.
    if (closed) {
      return Promise.reject(new HandoffError("HANDOFF_CLOSED", "the handoff adapter is closed; no new delegation is accepted", {
        detail: { callEpoch: callEpoch ?? null, delegationItemId: created?.delegationItemId ?? null },
      }));
    }
    if (unsafeSettled) {
      return Promise.reject(new HandoffError("HANDOFF_CLOSED", "the handoff adapter settled an unsafe turn; no new delegation is accepted", {
        detail: { callEpoch: callEpoch ?? null, delegationItemId: created?.delegationItemId ?? null },
      }));
    }
    try {
      requireDelegation(created, callEpoch, bodySession);
    } catch (error) {
      return Promise.reject(error);
    }
    try {
      // Always a promise; a live duplicate returns the very same promise instance.
      return Promise.resolve(intake(created, callEpoch, bodySession));
    } catch (error) {
      return Promise.reject(error);
    }
  }

  function intake(created, callEpoch, bodySession) {
    const rawText = typeof created.text === "string" ? created.text : "";
    const normalizedText = normalizeText(rawText);
    const key = `${callEpoch}:${created.delegationItemId}`;
    const prior = seen.get(key);
    if (prior !== undefined) {
      if (prior.rawText !== rawText) {
        throw new HandoffError("HANDOFF_DUPLICATE_CONFLICT", `delegation ${key} arrived again with different content`, { detail: { key } });
      }
      if (!prior.settled) return prior.promise;
      return { disposition: "duplicate_ignored", reusedTerminal: true, speech_delivered: false, callEpoch, delegationItemId: created.delegationItemId };
    }
    const tombstone = tombstoneSet(callEpoch);
    if (tombstone.has(created.delegationItemId)) {
      // The detailed record may already be pruned; the tombstone still owns the ID.
      return { disposition: "duplicate_ignored", reusedTerminal: true, speech_delivered: false, callEpoch, delegationItemId: created.delegationItemId };
    }
    // An alias of an already-bound active request never takes a slot, whatever the saturation.
    const aliasOf = activeBoundByText(callEpoch, normalizedText);
    if (aliasOf !== undefined) {
      const tombstoneRecorded = recordTombstone(callEpoch, created.delegationItemId);
      if (normalizedText !== "") consumeQuotedPieces(callEpoch, normalizedText);
      return aliasOf.promise.then((result) => {
        const { speech_delivered, speechError, ...rest } = result;
        void speech_delivered;
        void speechError;
        return {
          ...rest,
          disposition: "duplicate_ignored",
          callEpoch,
          delegationItemId: created.delegationItemId,
          aliasedTo: aliasOf.delegationItemId,
          reusedTerminal: false,
          tombstoneRecorded,
        };
      });
    }
    const session = sessionFor(bodySession);
    if (rawText !== "") {
      const gate = evaluateLightChatGate(rawText);
      if (gate.handledLocally) {
        if (normalizedText !== "") consumeQuotedPieces(callEpoch, normalizedText);
        recordTombstone(callEpoch, created.delegationItemId);
        statusCounts.handled_locally = (statusCounts.handled_locally ?? 0) + 1;
        lastStatus = {
          disposition: "handled_locally",
          callEpoch,
          delegationItemId: created.delegationItemId,
          queueDepth: session.order.length,
          position: null,
          reason: gate.reason,
        };
        try {
          onStatus(lastStatus);
        } catch (error) {
          void error;
        }
        return {
          disposition: "handled_locally",
          handledLocally: true,
          reason: gate.reason,
          callEpoch,
          delegationItemId: created.delegationItemId,
          text: rawText,
          speech_delivered: false,
        };
      }
    }
    if (session.order.length >= HANDOFF_LIMITS.queue) {
      if (normalizedText !== "") consumeQuotedPieces(callEpoch, normalizedText);
      return refuseIntake(created.delegationItemId, callEpoch, bodySession, "queue_full", "capacity");
    }
    if (tombstone.size >= HANDOFF_LIMITS.tombstones) {
      if (normalizedText !== "") consumeQuotedPieces(callEpoch, normalizedText);
      return refuseIntake(created.delegationItemId, callEpoch, bodySession, "queue_full", "tombstone_saturated");
    }

    // An explicit body takes the recent unconsumed fragments it quotes; a waiting empty delegation
    // whose whole candidate was taken becomes the explicit request's alias.
    let takeover;
    if (normalizedText !== "") {
      const state = utteranceState(callEpoch);
      const pieces = livePieces(state);
      const ownedBefore = new Map();
      for (const empty of waitingEmpties(state)) ownedBefore.set(empty, ownedTail(empty, state, pieces));
      const quoted = matchPieces(pieces, normalizedText);
      for (const piece of quoted) piece.consumed = true;
      dropSpentPieces(state);
      for (const [empty, owned] of ownedBefore) {
        if (owned.length === 0 || !owned.every((piece) => quoted.includes(piece))) continue;
        if (normalizeText(owned.map((piece) => piece.text).join(" ")) !== normalizedText) continue;
        takeover = empty;
        break;
      }
    }

    let orderIndex;
    let queueIndex;
    if (takeover !== undefined) {
      orderIndex = session.order.indexOf(takeover);
      queueIndex = session.queue.indexOf(takeover);
      const tombstoneRecorded = recordTombstone(callEpoch, takeover.delegationItemId);
      settleAliasTakeover(takeover, created.delegationItemId, tombstoneRecorded);
    }

    recordTombstone(callEpoch, created.delegationItemId);
    const record = makeRecord({ key, rawText, callEpoch, delegationItemId: created.delegationItemId, bodySession });
    const targetQueueIndex = queueIndex !== undefined && queueIndex >= 0
      ? Math.min(queueIndex, session.queue.length)
      : session.queue.length;
    if (takeover !== undefined) record.arrivedAt = Math.min(record.arrivedAt, takeover.arrivedAt);
    record.queuedBehind = Boolean(takeover?.queuedBehind) || session.dispatchingRecord !== null || targetQueueIndex > 0;
    seen.set(key, record);
    enqueueAt(session, record, orderIndex, queueIndex);
    if (rawText === "") {
      record.textPromise = startBinding(record);
    } else {
      record.textPromise = Promise.resolve(rawText);
      const receipt = receiptDisposition(record);
      emitStatus(record, receipt);
      void speakStatus(record, receipt);
    }
    drain(session);
    return record.promise;
  }

  // ---------------------------------------------------------------------------------------------
  // v1 control surface (unchanged): strict steer, confirm-channel cancel, audit-only itemAdded and
  // barge-in. v2 does not add ownership lookups or control frames.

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
    for (const session of sessions.values()) {
      session.pendingCompletedSpeech = null;
    }
    audit({ kind: "barge_in", callEpoch: callEpoch ?? null });
    return { disposition: "barge_in_no_cancel", cancelled: false };
  }

  /** `String()` throws for a null-prototype value; teardown still needs one safe audit line. */
  function safeErrorText(error) {
    try {
      return String(error);
    } catch {
      return "non-stringifiable-error";
    }
  }

  /** One typed teardown row; a hostile thrown value must not throw again inside teardown. */
  function closeFailureRow(error) {
    try {
      return {
        kind: "connection_close_failed",
        code: typeof error?.code === "string" && error.code !== "" ? error.code : "HANDOFF_CLOSE_FAILED",
        message: typeof error?.message === "string" ? error.message : safeErrorText(error),
      };
    } catch {
      return { kind: "connection_close_failed", code: "HANDOFF_CLOSE_FAILED", message: "non-stringifiable-error" };
    }
  }

  /** Adapter teardown must never turn a throwing connection close into an unhandled rejection. */
  function closeConnectionQuietly(conn) {
    try {
      conn.close?.();
    } catch (error) {
      const row = closeFailureRow(error);
      try { onNotice(row); } catch { /* a listener must not break teardown */ }
      try { audit(row); } catch { /* audit is best effort */ }
    }
  }

  function close() {
    if (closed) return;
    closed = true;
    releaseShutdown();
    for (const timer of timers) clock.clearTimeout(timer);
    timers.clear();
    for (const session of sessions.values()) {
      for (const record of [...session.order]) settleRecord(record, closedResult(record));
      session.queue = [];
    }
    sink.close();
    for (const pending of connections.values()) {
      // No `await` in close(): every close runs before this function returns, and a throw is
      // reported as a typed notice/audit row instead of a rejected promise nobody handles.
      void Promise.resolve(pending).then((conn) => closeConnectionQuietly(conn), () => {});
    }
    connections.clear();
  }

  /**
   * The call layer saw an unsafe turn: the job waiting on the guard settles guard_refused, every
   * other active job settles closed, and the speech sink closes. Each record settles once.
   */
  async function settleUnsafe({ code = "HANDOFF_UNSAFE", reason } = {}) {
    if (unsafeSettled) return;
    unsafeSettled = true;
    let guardRecord;
    for (const session of sessions.values()) {
      for (const record of session.order) {
        if (!record.settled && record.state === "guard_wait") {
          guardRecord = record;
          break;
        }
      }
      if (guardRecord !== undefined) break;
    }
    for (const session of sessions.values()) {
      for (const record of [...session.order]) {
        if (record.settled) continue;
        if (record === guardRecord) {
          settleOnce(record, {
            disposition: "guard_refused",
            code,
            ...(reason === undefined ? {} : { reason }),
            callEpoch: record.callEpoch,
            delegationItemId: record.delegationItemId,
            speech_delivered: false,
          }, "guard_refused");
        } else {
          settleRecord(record, closedResult(record));
        }
      }
      session.queue = [];
    }
    sink.close();
  }

  function snapshot() {
    let queueDepth = 0;
    let activeJob;
    for (const session of sessions.values()) {
      queueDepth += session.order.filter((record) => !record.settled).length;
      for (const record of session.order) {
        if (activeJob === undefined && record.state !== "accepted" && record.state !== "queued") {
          activeJob = { callEpoch: record.callEpoch, delegationItemId: record.delegationItemId, bodySession: record.bodySession, state: record.state };
        }
      }
    }
    return {
      queueDepth,
      activeJob: activeJob ?? null,
      statuses: { ...statusCounts },
      lastStatus,
      // Live per-retry shutdown waits; a settled job must report zero.
      retryWaits: retryWaiters.size,
      settleUnsafe,
    };
  }

  return { delegationCreated, noteOwnerUtterance, steer, cancel, noteItemAdded, noteBargeIn, close, snapshot };
}
