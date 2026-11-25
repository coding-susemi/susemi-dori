// Correlates one delivered message with that turn's final assistant answer, using the engine's own
// transcript shapes: a `rpc_client_message_admission` custom entry names our clientMessageId (and
// turnId), a `session_control_delivery` custom message names an externally admitted delivery, and the
// answer is the last assistant message of the turn that carries text and no tool call. Progress
// narration (a toolUse message with text) is never returned.
import { BridgeError } from "./errors.mjs";

const ADMISSION_TYPE = "rpc_client_message_admission";
const DELIVERY_TYPE = "session_control_delivery";

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Which engine record proves this entry is the delivery named by clientMessageId. */
function deliveryKind(entry, clientMessageId) {
  if (!isRecord(entry)) return undefined;
  if (entry.type === "custom" && entry.customType === ADMISSION_TYPE) {
    return isRecord(entry.data) && entry.data.clientMessageId === clientMessageId ? "admission" : undefined;
  }
  if (entry.type === "custom" || entry.type === "custom_message") {
    if (entry.customType !== DELIVERY_TYPE) return undefined;
    const details = isRecord(entry.details) ? entry.details : {};
    const data = isRecord(entry.data) ? entry.data : {};
    const id = details.clientMessageId ?? details.delivery_id ?? data.clientMessageId;
    return id === clientMessageId ? "session_control_delivery" : undefined;
  }
  if (entry.type === "message" && isRecord(entry.message) && entry.message.role === "user") {
    const id = entry.clientMessageId ?? entry.message.clientMessageId;
    return id === clientMessageId ? "user_message" : undefined;
  }
  return undefined;
}

function isUserMessage(entry) {
  return isRecord(entry) && entry.type === "message" && isRecord(entry.message) && entry.message.role === "user";
}

/** A delivery other than ours: the turn after it is not our turn. */
function isOtherDelivery(entry, clientMessageId) {
  if (!isRecord(entry)) return false;
  if (entry.type === "custom" && entry.customType === ADMISSION_TYPE) {
    return !isRecord(entry.data) || entry.data.clientMessageId !== clientMessageId;
  }
  if ((entry.type === "custom" || entry.type === "custom_message") && entry.customType === DELIVERY_TYPE) {
    return deliveryKind(entry, clientMessageId) === undefined;
  }
  return false;
}

const FAILED_STOP_REASONS = new Set(["error", "aborted"]);

/** The terminal assistant message of a turn, or undefined for tool results and tool-calling messages. */
function terminalAssistant(entry) {
  if (!isRecord(entry) || entry.type !== "message" || !isRecord(entry.message)) return undefined;
  const message = entry.message;
  if (message.role !== "assistant") return undefined;
  const stopReason = typeof message.stopReason === "string" ? message.stopReason : undefined;
  const failed = stopReason !== undefined && FAILED_STOP_REASONS.has(stopReason);
  // An error or abort ends the turn even when the failed message carries a partial tool call.
  if (!failed) {
    if (message.stopReason === "toolUse") return undefined;
    if (!Array.isArray(message.content)) return undefined;
    if (message.content.some((block) => isRecord(block) && block.type === "toolCall")) return undefined;
  }
  const text = Array.isArray(message.content)
    ? message.content
      .filter((block) => isRecord(block) && block.type === "text" && typeof block.text === "string")
      .map((block) => block.text)
      .join("")
      .trim()
    : "";
  return {
    text,
    stopReason,
    failed,
    errorMessage: typeof message.errorMessage === "string" ? message.errorMessage : undefined,
    model: typeof message.model === "string" ? message.model : undefined,
    entryId: typeof entry.id === "string" ? entry.id : undefined,
    timestamp: entry.timestamp,
  };
}

/**
 * The text of a successful terminal assistant message; undefined for tool calls, progress narration,
 * empty terminals, and terminal failures (stopReason `error` / `aborted`).
 * @param {unknown} entry
 */
export function terminalAssistantText(entry) {
  const terminal = terminalAssistant(entry);
  if (terminal === undefined || terminal.failed || terminal.text === "") return undefined;
  return terminal.text;
}

function turnIdOf(entry) {
  if (isRecord(entry.data) && typeof entry.data.turnId === "string") return entry.data.turnId;
  if (isRecord(entry.message) && typeof entry.message.clientTurnId === "string") return entry.message.clientTurnId;
  return undefined;
}

function requireCorrelationInput(entries, clientMessageId) {
  if (!Array.isArray(entries)) throw new BridgeError("BRIDGE_BAD_ARGUMENT", "entries must be an array");
  if (typeof clientMessageId !== "string" || clientMessageId.trim() === "") {
    throw new BridgeError("BRIDGE_BAD_ARGUMENT", "clientMessageId must be a non-empty string");
  }
}

/** Start and end of our delivery's turn: the delivery, its input, and everything before the next one. */
function turnWindow(entries, clientMessageId) {
  const start = entries.findIndex((entry) => deliveryKind(entry, clientMessageId) !== undefined);
  if (start < 0) return undefined;
  // The admission record is written just before the prompt's own user message, so the first user
  // message after the delivery is our input; only a second one, or a different delivery, ends us.
  let end = entries.length;
  let sawDeliveredInput = deliveryKind(entries[start], clientMessageId) === "user_message";
  for (let index = start + 1; index < entries.length; index += 1) {
    const entry = entries[index];
    if (isUserMessage(entry)) {
      if (!sawDeliveredInput) {
        sawDeliveredInput = true;
        continue;
      }
      end = index;
      break;
    }
    if (isOtherDelivery(entry, clientMessageId)) {
      end = index;
      break;
    }
  }
  return { start, end };
}

function deliveryFacts(entries, start, clientMessageId, terminal) {
  return {
    entryId: terminal.entryId,
    deliveryKind: deliveryKind(entries[start], clientMessageId),
    deliveryEntryId: typeof entries[start].id === "string" ? entries[start].id : undefined,
    turnId: turnIdOf(entries[start]),
    stopReason: terminal.stopReason,
    model: terminal.model,
    timestamp: terminal.timestamp,
  };
}

/**
 * The turn's outcome: a final answer, a terminal failure, or undefined when the delivery or a
 * terminal assistant message is absent. A terminal `error` / `aborted` is never an answer.
 * @param {readonly unknown[]} entries transcript entries in ascending time order
 * @param {string} clientMessageId the id the bridge sent with `prompt`
 * @returns {{ kind: "answer", text: string, entryId?: string, deliveryKind: string, deliveryEntryId?: string, turnId?: string, stopReason?: string, model?: string, timestamp?: unknown }
 *   | { kind: "turn_error", text: string, errorMessage?: string, entryId?: string, deliveryKind: string, deliveryEntryId?: string, turnId?: string, stopReason?: string, model?: string, timestamp?: unknown }
 *   | undefined}
 */
export function extractTurnOutcomeFromEntries(entries, clientMessageId) {
  requireCorrelationInput(entries, clientMessageId);
  const window = turnWindow(entries, clientMessageId);
  if (window === undefined) return undefined;
  for (let index = window.end - 1; index > window.start; index -= 1) {
    const terminal = terminalAssistant(entries[index]);
    if (terminal === undefined) continue;
    const common = deliveryFacts(entries, window.start, clientMessageId, terminal);
    if (terminal.failed) {
      return { kind: "turn_error", text: terminal.text, errorMessage: terminal.errorMessage, ...common };
    }
    if (terminal.text === "") return undefined;
    return { kind: "answer", text: terminal.text, ...common };
  }
  return undefined;
}

/**
 * Success-only projection of `extractTurnOutcomeFromEntries`: a terminal failure returns undefined.
 * @param {readonly unknown[]} entries transcript entries in ascending time order
 * @param {string} clientMessageId the id the bridge sent with `prompt`
 * @returns {{ kind: "answer", text: string, entryId?: string, deliveryKind: string, deliveryEntryId?: string, turnId?: string, stopReason?: string, model?: string, timestamp?: unknown } | undefined}
 */
export function extractFinalAnswerFromEntries(entries, clientMessageId) {
  const outcome = extractTurnOutcomeFromEntries(entries, clientMessageId);
  if (outcome === undefined || outcome.kind !== "answer") return undefined;
  return outcome;
}
