// Volatile request windows. Only recorded entries establish reply content and ordering.
import * as phrases from "./phrases.mjs";
import { toSpeech } from "./speech-chunks.mjs";
import { BodyEndpointError } from "../adapters/body-endpoint/errors.mjs";

export const NO_REPLY = "그 요청은 답 없이 끝났어";
export const UNRESOLVED = "답을 확인하지 못했어. 화면에서 확인해 줘";
export const STILL_WORKING = "아직 하는 중이야. 끝나면 읽어 줄게";
export const BODY_PAUSED = "본체가 멈춰 있어. 화면에서 다시 이어 줘";

const isDelivery = (e) => e.type === "custom_message" && e.customType === "session_control_delivery";

export function createTracking(clock) {
  const tracks = new Map(), completions = new Set(), listeners = new Set();
  let revision = 0, questions = [], announcedQuestion = "", disconnected;
  let connection = new Promise((resolve) => { disconnected = resolve; });
  const signal = () => { revision++; for (const fn of [...listeners]) fn(); };
  const get = (id) => {
    if (!tracks.has(id)) tracks.set(id, { admission: null, deliveryEntryId: null, cursor: null,
      turn: null, replies: new Map(), last: null, sealed: false, ambiguous: false, gap: false,
      idleIncomplete: false, work: Promise.resolve() });
    return tracks.get(id);
  };
  const question = (state) => {
    const value = questions.length ? questions : state.raw.blocking_question;
    const key = value !== null && value !== undefined && value !== false &&
      !(Array.isArray(value) && value.length === 0) ? JSON.stringify(value) : "";
    if (key === "") announcedQuestion = "";
    return key;
  };
  async function pageWindow(track, call) {
    const collected = [];
    let before;
    for (let page = 0; page < 4; page++) {
      const batch = await call("entries", { tail: 50, ...(before === undefined ? {} : { before }) });
      collected.unshift(...batch.entries);
      const index = collected.findIndex((e) => track.cursor === null
        ? isDelivery(e) && e.details?.delivery_id === track.id : e.id === track.cursor);
      if (index >= 0) return { entries: collected.slice(index + 1), anchor: collected[index], found: true, truncated: false };
      if (!batch.hasMore) return { entries: [], found: false, truncated: false };
      before = batch.nextBefore;
      if (before === undefined) return { entries: [], found: false, truncated: true };
    }
    return { entries: [], found: false, truncated: true };
  }
  function append(track, entries) {
    for (const entry of entries) {
      track.cursor = entry.id;
      if (track.sealed) continue;
      if (isDelivery(entry) || entry.type === "message" && entry.message?.role === "user") { track.sealed = true; continue; }
      if (entry.type !== "message" || entry.message?.role !== "assistant") continue;
      track.last = entry.message;
      const content = entry.message.content;
      const text = typeof content === "string" ? content : Array.isArray(content)
        ? content.filter((p) => p.type === "text").map((p) => p.text).join("\n") : "";
      if (text.trim() !== "" && !track.replies.has(entry.id)) track.replies.set(entry.id, { entryId: entry.id, text });
    }
  }
  async function inspect(track, call) {
    const first = track.deliveryEntryId === null, window = await pageWindow(track, call);
    if (window.found) {
      if (first) { track.deliveryEntryId = window.anchor.id; track.cursor = window.anchor.id; }
      append(track, window.entries);
    } else if (!first) track.gap = true;
    const state = await call("state");
    if (first && window.found) {
      if (state.streaming) {
        const again = await pageWindow(track, call);
        if (again.found) append(track, again.entries); else track.gap = true;
        if (!track.sealed && !track.gap) track.turn = state.turnEpoch;
      }
      track.ambiguous = track.sealed;
    }
    const idle = !state.streaming && !state.compacting;
    track.idleIncomplete = idle && track.deliveryEntryId !== null && track.last?.stopReason !== "stop";
    let outcome;
    if (track.gap || track.ambiguous) outcome = "unresolved";
    else if (track.deliveryEntryId === null) outcome = track.admission === null ? "unknown" : "not_delivered";
    else {
      const completedTurn = track.turn !== null && completions.has(track.turn);
      const stopped = track.last?.stopReason === "stop";
      if (completedTurn) outcome = stopped || track.last === null ? "completed" : "unresolved";
      else if (track.last === null && idle) outcome = "completed";
      else if (track.sealed && !stopped) outcome = "unresolved";
      else outcome = stopped && idle ? "completed" : "running";
    }
    return { outcome, question: question(state) };
  }
  function result(track, outcome, extra = {}) {
    const replies = [...track.replies.values()], finalText = outcome === "completed" ? replies.at(-1)?.text ?? null : null;
    let say;
    switch (outcome) {
      case "completed": say = finalText ?? NO_REPLY; break;
      case "unresolved":
      case "unknown": say = UNRESOLVED; break;
      case "not_delivered":
      case "running": say = STILL_WORKING; break;
      default: throw new TypeError(`Unknown tracking outcome ${outcome}`);
    }
    return { state: outcome, boundTurn: track.turn, deliveryEntryId: track.deliveryEntryId, replies, finalText,
      speech: finalText === null ? [] : toSpeech(finalText, { maxSentences: 3 }),
      bodyQuestion: false, timedOut: false, say, ...extra };
  }
  return {
    question: (state) => question(state) !== "",
    admit(id, disposition) { if (id !== null) get(id).admission = disposition; },
    event(event) {
      switch (event.kind) {
        case "completion": completions.add(event.data.turn_epoch); break;
        case "question": questions = event.data.pending; break;
        case "state":
        case "report": break;
        default: throw new TypeError(`Unknown body event ${event.kind}`);
      }
      signal();
    },
    reset() {
      disconnected(); tracks.clear(); completions.clear(); questions = []; announcedQuestion = "";
      connection = new Promise((resolve) => { disconnected = resolve; }); signal();
    },
    close() { disconnected(); signal(); },
    async wait({ requestId, timeoutMs }, call) {
      const track = get(requestId); track.id = requestId;
      const ended = connection.then(() => ({ disconnected: true }));
      let expired = timeoutMs === 0, wake;
      const timer = timeoutMs === 0 ? undefined : clock.setTimeout(() => { expired = true; wake?.(); }, timeoutMs);
      try {
        for (;;) {
          const version = revision;
          const scan = track.work.then(() => inspect(track, call));
          track.work = scan.then(() => undefined, () => undefined);
          const current = await Promise.race([scan, ended]);
          if (current.disconnected) return result(track, "unresolved", { say: phrases.DISCONNECTED });
          switch (current.outcome) {
            case "completed":
            case "unresolved":
            case "unknown": return result(track, current.outcome);
            case "not_delivered":
            case "running": break;
            default: throw new TypeError(`Unknown tracking outcome ${current.outcome}`);
          }
          if (current.question !== "" && current.question !== announcedQuestion) {
            announcedQuestion = current.question;
            return result(track, current.outcome, { bodyQuestion: true, say: phrases.BODY_ASKED_QUESTION });
          }
          if (expired) return result(track, track.idleIncomplete ? "unresolved" : current.outcome, { timedOut: true });
          await Promise.race([new Promise((resolve) => {
            wake = resolve; listeners.add(resolve);
            if (revision !== version || expired) resolve();
          }), ended]);
          listeners.delete(wake); wake = undefined;
        }
      } catch (error) {
        if (!(error instanceof BodyEndpointError) || error.code !== "BODY_ENDPOINT_CLOSED") throw error;
        return result(track, "unresolved", { say: phrases.DISCONNECTED });
      } finally {
        clock.clearTimeout(timer); listeners.delete(wake);
      }
    },
  };
}
