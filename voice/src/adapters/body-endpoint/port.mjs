// Body control port. Answers are parsed here, once, into the shapes the voice front uses.
// Read side: `state()` from get_state (EV E36, E36b), `watch()` events from the subscribe feed (EV E37).
// Write side: prompt / follow_up / steer / interrupt / set_client_info (EV E20, E22, E25, E38).
import { randomUUID } from "node:crypto";

import { BodyEndpointError } from "./errors.mjs";
import { PREFACE_NEW, PREFACE_REDIRECT, withPreface } from "./prefaces.mjs";

/** `interrupt` answers only after the turn settled (EV E22), so it alone waits this long. */
export const CANCEL_TIMEOUT_MS = 60_000;

/** Admission refusals that are outcomes, returned as values and never resent (EV E25 lines 92-111). */
const REFUSAL_RESULTS = new Set(["turn_conflict", "held_draft", "session_busy"]);
const ADMITTED = new Set(["started", "queued"]);

function badResponse(message) {
  return new BodyEndpointError("BODY_ENDPOINT_BAD_RESPONSE", message);
}

function isStringArray(value) {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/** Feed `data` per kind (EV E37); `undefined` means the event is dropped. */
function parseFeedData(kind, data) {
  if (typeof data !== "object" || data === null) return undefined;
  switch (kind) {
    case "report":
      return typeof data.text === "string" && data.text.trim() !== "" ? { text: data.text } : undefined;
    case "completion":
      return typeof data.turn_epoch === "number" ? { turn_epoch: data.turn_epoch } : undefined;
    case "question":
      return isStringArray(data.pending) ? { pending: [...data.pending] } : undefined;
    case "state":
      return typeof data.state_version === "number" ? { state_version: data.state_version } : undefined;
    default:
      return undefined;
  }
}

function requireTurn(turnEpoch) {
  if (!Number.isInteger(turnEpoch)) {
    throw new BodyEndpointError("BODY_TURN_REQUIRED", `turn epoch must be an integer, got ${String(turnEpoch)}`);
  }
}

function isTimeout(error) {
  return error instanceof BodyEndpointError && error.code === "BODY_ENDPOINT_TIMEOUT";
}

function parseAdmission(data, clientMessageId) {
  if (typeof data.disposition !== "string" || !ADMITTED.has(data.disposition)) {
    throw badResponse(`admission disposition ${String(data.disposition)} is not started or queued`);
  }
  return { disposition: data.disposition, clientMessageId, replayed: data.replayed === true };
}

/** @param {ReturnType<typeof import("./client.mjs").createClient>} client */
export function createBodyPort(client) {
  /** @type {{ type: string, frame: Readonly<Record<string, unknown>> } | undefined} */
  let lastInput;

  /**
   * Sends one input; only an unanswered request is sent once more, with the same clientMessageId.
   * A resent result carries `resent: true`: the endpoint refuses a busy `prompt` before it looks up
   * the receipt (EV E25 lines 14-21 before 56-69), so a resent prompt whose first try started the turn
   * answers `session_busy`, not a replay, and the caller must not treat that as a fresh refusal.
   */
  async function deliver(type, frame) {
    let resent = false;
    const marked = (result) => (resent ? { ...result, resent } : result);
    let data;
    try {
      data = await client.request(type, frame).catch((error) => {
        if (!isTimeout(error)) throw error;
        resent = true;
        return client.request(type, frame);
      });
    } catch (error) {
      if (error instanceof BodyEndpointError && error.code === "BODY_ENDPOINT_REFUSED" && REFUSAL_RESULTS.has(error.detail.errorCode)) {
        return marked({ disposition: error.detail.errorCode, clientMessageId: frame.clientMessageId, replayed: false });
      }
      throw error;
    }
    return marked(parseAdmission(data, frame.clientMessageId));
  }

  function sendInput(type, fields) {
    const frame = { ...fields, clientMessageId: `voice-${randomUUID()}` };
    lastInput = { type, frame };
    return deliver(type, frame);
  }

  const port = {
    info: () => client.request("get_protocol_info"),

    async state() {
      const raw = await client.request("get_state");
      const { isStreaming, turn_epoch: turnEpoch, compacting, editor_has_draft: editorHasDraft, paused } = raw;
      if (typeof turnEpoch !== "number") throw badResponse("get_state.turn_epoch is not a number");
      for (const [name, value] of Object.entries({ isStreaming, compacting, editor_has_draft: editorHasDraft, paused })) {
        if (typeof value !== "boolean") throw badResponse(`get_state.${name} is not a boolean`);
      }
      return { streaming: isStreaming, turnEpoch, compacting, editorHasDraft, paused, raw };
    },

    /** @param {{ tail: number, before?: string, maxBytes?: number }} page */
    async entries(page) {
      if (!Number.isInteger(page.tail) || page.tail <= 0) {
        throw new BodyEndpointError("BODY_ENDPOINT_BAD_ARGUMENT", "tail must be a positive integer");
      }
      const data = await client.request("get_entries", page);
      if (!Array.isArray(data.entries)) throw badResponse("get_entries.entries is not an array");
      return {
        entries: data.entries,
        hasMore: data.hasMore === true,
        nextBefore: typeof data.next_before === "string" ? data.next_before : undefined,
      };
    },

    /**
     * Subscribes from `cursor`. The listener is attached before the request is written, because the
     * endpoint replays ring events ahead of its answer.
     * @param {number | undefined} cursor
     * @param {(event: { seq: number, kind: string, data: Readonly<Record<string, unknown>> }) => void} onEvent
     */
    async watch(cursor, onEvent) {
      if (cursor !== undefined && !(Number.isInteger(cursor) && cursor >= 0)) {
        throw new BodyEndpointError("BODY_ENDPOINT_BAD_ARGUMENT", "cursor must be a non-negative integer");
      }
      const stop = client.onEvent((event) => {
        if (event.type !== "session_control_event" || typeof event.seq !== "number") return;
        const data = parseFeedData(event.kind, event.data);
        if (data !== undefined) onEvent({ seq: event.seq, kind: event.kind, data });
      });
      try {
        const answer = await client.request("subscribe", cursor === undefined ? {} : { cursor });
        return { cursor: typeof answer.cursor === "number" ? answer.cursor : undefined, stop };
      } catch (error) {
        stop();
        throw error;
      }
    },

    /** No input on a paused body; an unpaused working body gets nothing and BODY_BUSY. */
    async ask(text) {
      const state = await port.state();
      if (state.paused) return { disposition: "body_paused", clientMessageId: null, replayed: false };
      if (state.streaming) throw new BodyEndpointError("BODY_BUSY", "the body is working; use followUp");
      return sendInput("prompt", { message: withPreface(PREFACE_NEW, text) });
    },

    followUp(text) {
      return sendInput("follow_up", { message: withPreface(PREFACE_NEW, text), whenIdle: "start" });
    },

    /** `expected_turn_id` must be a number: the endpoint swaps any other value for the current turn (EV E38). */
    async redirect(text, turnEpoch) {
      requireTurn(turnEpoch);
      return sendInput("steer", { message: withPreface(PREFACE_REDIRECT, text), expected_turn_id: turnEpoch, whenIdle: "start" });
    },

    /** `turnId` must be a string: the endpoint compares only a string and otherwise stops the running turn (EV E38). */
    async cancel(turnEpoch) {
      requireTurn(turnEpoch);
      const data = await client.request("interrupt", { turnId: String(turnEpoch) }, { timeoutMs: CANCEL_TIMEOUT_MS });
      if (typeof data.interrupted !== "boolean") throw badResponse("interrupt.interrupted is not a boolean");
      if (data.turnId !== undefined && typeof data.turnId !== "string") throw badResponse("interrupt.turnId is not a string");
      return { interrupted: data.interrupted, ...(data.turnId === undefined ? {} : { turnId: data.turnId }) };
    },

    /** Sends the previous input again, same clientMessageId and message; the endpoint answers from its receipt. */
    async resendLast() {
      if (lastInput === undefined) throw new BodyEndpointError("BODY_ENDPOINT_BAD_ARGUMENT", "no previous input to resend");
      return deliver(lastInput.type, lastInput.frame);
    },

    /** Only for the owner's live call (task 12); never in text mode or QA. */
    declareOwnerPresent() {
      return client.request("set_client_info", { width: 80, capabilities: ["interactive_user"] });
    },
  };
  return port;
}
