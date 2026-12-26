// Call-oriented body control. Per-call traces and admission deduplication are volatile.
import { createHash, randomUUID } from "node:crypto";
import { BodyEndpointError } from "../adapters/body-endpoint/errors.mjs";
import * as phrases from "./phrases.mjs";
import { evaluateLightChatGate } from "./light-chat-gate.mjs";
import { BODY_PAUSED, UNRESOLVED, createTracking } from "./body-tools-track.mjs";
export { NO_REPLY, UNRESOLVED, STILL_WORKING, BODY_PAUSED } from "./body-tools-track.mjs";

export class BodyToolsError extends Error {
  constructor(code, detail) {
    super(`${code}: ${detail}`); this.name = "BodyToolsError"; this.code = code; this.detail = detail;
  }
}
const requireTurn = (turn) => {
  if (!Number.isInteger(turn)) throw new BodyEndpointError("BODY_TURN_REQUIRED", "turn must be an integer");
};
const COMMANDS = Object.freeze({ state: "get_state", entries: "get_entries", ask: "prompt",
  followUp: "follow_up", redirect: "steer", cancel: "interrupt" });

export async function createBodyTools({ port, clock = { now: () => performance.now(), setTimeout, clearTimeout },
  log = () => {}, approvalKinds = [] }) {
  const tracking = createTracking(clock), admissions = new Map(), commits = new Map();
  const kinds = new Set(approvalKinds);
  let activePort = port, watch, confirmation, lastReply = null, epoch = 0, closed = false;
  const record = async (fn, args, operation) => {
    const sent = [], selectedPort = activePort;
    const call = (name, ...inputs) => { sent.push(COMMANDS[name]); return selectedPort[name](...inputs); };
    try {
      const result = await operation(call, sent);
      log({ at: clock.now(), fn, args, result, sent });
      return result;
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      log({ at: clock.now(), fn, args, result: { error: { name: error.name, code: error.code, message: error.message } }, sent });
      throw error;
    }
  };
  const subscribe = async (nextPort) => {
    const lifetime = epoch;
    const subscription = await nextPort.watch(undefined, (event) => {
      if (lifetime !== epoch || closed) return;
      switch (event.kind) {
        case "report": lastReply = event.data.text; break;
        case "state":
        case "completion":
        case "question": break;
        default: throw new TypeError(`Unknown body event ${event.kind}`);
      }
      tracking.event(event);
    });
    if (lifetime !== epoch || closed) subscription.stop(); else watch = subscription;
  };
  function memo(fn, args, operation) {
    if (typeof args?.text !== "string" || args.text.trim() === "" || args.text.length > 2000 ||
      args.id !== undefined && (typeof args.id !== "string" || args.id === ""))
      throw new BodyToolsError("BODY_TOOLS_BAD_ARGUMENT", "text must be nonblank, at most 2000 characters; id must be nonblank");
    const explicit = args.id !== undefined, fingerprint = JSON.stringify([fn, args.text, args.turn ?? null]);
    const key = explicit ? `id:${args.id}` : `${fn}:${createHash("sha256").update(args.text).digest("hex")}`;
    const previous = admissions.get(key);
    if (previous && explicit && previous.fingerprint !== fingerprint)
      throw new BodyToolsError("BODY_TOOLS_ID_CONFLICT", args.id);
    if (previous && (explicit || previous.pending || clock.now() - previous.at <= 10000))
      return previous.promise.then((result) => ({ ...result, duplicate: true }));
    const entry = { at: clock.now(), fingerprint, pending: true, promise: undefined };
    entry.promise = operation().finally(() => { entry.pending = false; });
    admissions.set(key, entry);
    return entry.promise;
  }
  const submit = async (args, call, redirect) => {
    try {
      const state = await call("state");
      if (state.paused) return { requestId: null, disposition: "body_paused", say: BODY_PAUSED };
      let admission;
      if (redirect) admission = await call("redirect", args.text, args.turn);
      else if (state.streaming) admission = await call("followUp", args.text);
      else {
        try { admission = await call("ask", args.text); }
        catch (error) {
          if (!(error instanceof BodyEndpointError) || error.code !== "BODY_BUSY") throw error;
          admission = { disposition: "session_busy" };
        }
        switch (admission.disposition) {
          case "session_busy":
            if (!admission.resent) {
              if ((await call("state")).paused) return { requestId: null, disposition: "body_paused", say: BODY_PAUSED };
              admission = await call("followUp", args.text);
            }
            break;
          case "started":
          case "queued":
          case "body_paused":
          case "held_draft": break;
          default: throw new TypeError(`Unknown prompt admission ${admission.disposition}`);
        }
      }
      const requestId = admission.clientMessageId ?? null;
      let disposition = admission.disposition, say;
      switch (disposition) {
        case "started": say = redirect ? phrases.STEER_STARTED : phrases.ACK[0]; break;
        case "queued": say = redirect ? phrases.STEER_QUEUED : phrases.FOLLOW_UP_QUEUED; break;
        case "held_draft": say = phrases.HELD_DRAFT; break;
        case "body_paused": say = BODY_PAUSED; break;
        case "turn_conflict": say = phrases.STEER_TURN_CONFLICT; break;
        case "session_busy":
        case "unresolved": disposition = "unresolved"; say = UNRESOLVED; break;
        default: throw new TypeError(`Unknown admission ${disposition}`);
      }
      tracking.admit(requestId, disposition);
      return { requestId, disposition, say };
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      return { requestId: null, disposition: "unresolved", say: UNRESOLVED };
    }
  };
  const tools = {
    status: () => record("status", {}, async (call) => {
      const state = await call("state"), bodyQuestion = tracking.question(state);
      return { working: state.streaming, turn: state.turnEpoch, editorHasDraft: state.editorHasDraft,
        paused: state.paused, compacting: state.compacting, lastReply, bodyQuestion,
        say: state.paused ? BODY_PAUSED : bodyQuestion ? phrases.BODY_ASKED_QUESTION :
          phrases.statusSentence({ streaming: state.streaming, lastReport: lastReply }) };
    }),
    ask: (args) => record("ask", args, (call) => memo("ask", args, async () => {
      const gate = evaluateLightChatGate(args.text);
      if (gate.handledLocally) {
        return { requestId: null, disposition: "handled_locally", handledLocally: true, reason: gate.reason, say: "", duplicate: false };
      }
      return { ...await submit(args, call, false), duplicate: false };
    })),
    redirect: (args) => record("redirect", args, (call) => {
      requireTurn(args?.turn);
      return memo("redirect", args, () => submit(args, call, true));
    }),
    wait: (args) => record("wait", args, (call) => {
      const timeoutMs = args?.timeoutMs ?? 45000;
      if (typeof args?.requestId !== "string" || args.requestId === "" || typeof timeoutMs !== "number" ||
        !Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > 45000)
        throw new BodyToolsError("BODY_TOOLS_BAD_ARGUMENT", "requestId required; timeoutMs must be 0..45000");
      return tracking.wait({ requestId: args.requestId, timeoutMs }, call);
    }),
    cancelPrepare: (args) => record("cancelPrepare", args, async (call) => {
      requireTurn(args?.turn); confirmation = undefined; commits.clear();
      const state = await call("state");
      if (!state.streaming) return { confirmationId: null, disposition: "no_running_work", say: phrases.NO_RUNNING_WORK };
      if (state.turnEpoch !== args.turn) return { confirmationId: null, disposition: "turn_conflict", say: phrases.ALREADY_FINISHED };
      confirmation = { id: randomUUID(), turn: args.turn, expires: clock.now() + 10000 };
      return { confirmationId: confirmation.id, turn: args.turn, expiresInMs: 10000, say: phrases.CANCEL_CONFIRM };
    }),
    cancelCommit: (args) => record("cancelCommit", args, (call) => {
      if (commits.has(args?.confirmationId)) return commits.get(args.confirmationId);
      const token = confirmation;
      if (!token || token.id !== args?.confirmationId)
        return { disposition: "confirmation_unavailable", say: phrases.CANCEL_DECLINED };
      confirmation = undefined;
      const commit = async () => {
        if (clock.now() >= token.expires) return { disposition: "expired", say: phrases.CANCEL_DECLINED };
        if (args.approval === undefined) return { disposition: "declined", say: phrases.CANCEL_DECLINED };
        if (args.approval?.kind !== "ui_button" || !kinds.has("ui_button") || Object.keys(args.approval).length !== 1)
          return { disposition: "confirmation_unavailable", say: phrases.CANCEL_DECLINED };
        const result = await call("cancel", token.turn), state = await call("state");
        return { disposition: result.interrupted ? "interrupted" : "already_finished",
          say: `${result.interrupted ? phrases.INTERRUPTED : phrases.ALREADY_FINISHED}${state.editorHasDraft ? ` ${phrases.DRAFT_RETURNED}` : ""}` };
      };
      const result = commit(); commits.set(token.id, result); return result;
    }),
    setPort: (nextPort) => record("setPort", {}, async (_call, sent) => {
      epoch++; confirmation = undefined; commits.clear(); watch?.stop(); tracking.reset();
      activePort = nextPort; sent.push("subscribe"); await subscribe(nextPort);
    }),
    close() {
      if (!closed) {
        closed = true; epoch++; confirmation = undefined; commits.clear(); watch?.stop(); tracking.close();
      }
      log({ at: clock.now(), fn: "close", args: {}, result: undefined, sent: [] });
    },
  };
  await record("createBodyTools", { approvalKinds }, async (_call, sent) => { sent.push("subscribe"); await subscribe(port); });
  return tools;
}
