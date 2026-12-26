// Log-safety helpers shared by the voice CLI and the call controller. Routine log lines carry
// only values from a closed set, a typed code the lane can emit, a UUID, or a digest - never
// free-form upstream text (speech transcripts are metadata-only; fault text is opt-in).
import { createHash } from "node:crypto";

export const DISPOSITIONS = new Set([
  "delivered", "duplicate_ignored", "ignored", "handled_locally", "guard_refused", "error", "closed", "settling", "unknown",
  "accepted", "queued", "running", "progress", "completed", "failed", "body_busy", "body_wait",
  "body_paused", "queue_full", "handoff_busy", "ask_again", "turn_error", "outcome_unknown",
  "input_refused", "no_speech", "session_busy", "held_draft", "turn_conflict", "held", "connect_failed",
]);

export const TURN_STATUSES = new Set(["interrupted", "completed", "failed", "inProgress", "unknown"]);

export const CALL_STATES = new Set(["ADMIT", "LIVE_STARTING", "LIVE", "RECONNECTING", "SWITCHING", "LOCAL", "CLOSED"]);

export const LOGGABLE_CODES = new Set([
  "ADMIT", "BODY_BUSY", "BODY_ENDPOINT_BAD_ARGUMENT", "BODY_ENDPOINT_BAD_RESPONSE",
  "BODY_ENDPOINT_CLOSED", "BODY_ENDPOINT_COMMAND_REFUSED", "BODY_ENDPOINT_CONNECT",
  "BODY_ENDPOINT_NOT_FOUND", "BODY_ENDPOINT_REFUSED", "BODY_ENDPOINT_TIMEOUT", "BODY_TURN_REQUIRED",
  "BOT_TOKEN", "CALL_BAD_CONFIG", "CALL_CLOSED", "CALL_LIVE_START_FAILED", "CALL_LOCAL_FAILED",
  "CALL_STATE", "CALL_TEARDOWN_UNVERIFIED", "CALL_TIMEOUT", "CLOSED", "CODEX_API_KEY",
  "CODEX_AUTH_MISSING", "CODEX_CLI_MISSING", "CONFIRM_NOT_ELIGIBLE", "DAVE",
  "DAVE_CONSECUTIVE_FAILURES_EXCEEDED", "DAVE_DECRYPT_BLOCKED", "DAVE_FAILURE_RUN_SUSTAINED",
  "DAVE_NO_DECRYPTS", "DAVE_PASSTHROUGH_ENABLED", "DAVE_PASSTHROUGH_ONLY",
  "DAVE_PROTOCOL_UNSUPPORTED", "DAVE_READINESS_CHECK_FAILED", "DAVE_RECONNECT_NOT_READY", "DAVE_SESSION_ABSENT",
  "DAVE_SESSION_NOT_READY", "DAVE_STREAM_DECRYPT_FAILED", "DISCORD_DISCONNECTED", "DISCORD_TOKEN", "FAILED",
  "GPU_BUSY_GAME_ACTIVE", "HANDOFF_BAD_ARGUMENT", "HANDOFF_CLOSED", "HANDOFF_DUPLICATE_CONFLICT",
  "LIVE", "LIVE_SIN_QUOTA", "LIVE_STARTING", "LIVE_START_FAILED", "LIVE_TIMEOUT",
  "LIVE_UNAVAILABLE", "LIVE_UNSAFE", "LIVE_UNSUPPORTED", "LOCAL", "MALFORMED_PACKET",
  "OPENAI_API_KEY", "OPUS_DECODE_FAILED", "OWNER_ABSENT", "OWNER_IS_BOT",
  "PRIVACY_GATE_VIOLATION", "RECONNECTING", "RECONNECT_EXHAUSTED", "ROOM_NOT_EXCLUSIVE", "RTC_BAD_ARGUMENT", "RTC_CONNECTION_FAILED",
  "RTC_PEER_CLOSED", "RTC_PEER_CLOSE_UNCONFIRMED", "RTC_PEER_SPAWN_FAILED", "RTC_PROTOCOL_ERROR",
  "RTC_TIMEOUT", "RTC_UNSUPPORTED_EVENT", "SIGKILL", "SSRC_ROLLOVER",
  "SUSEMI_VOICE_DISCORD_TOKEN", "SUSEMI_VOICE_DISCORD_TOKEN_FILE", "SWITCHING", "VAD_FALLBACK_HPF", "WMI_QUERY_FAILED",
]);

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export function safeCode(value, fallback = "none") {
  const text = String(value ?? "");
  return LOGGABLE_CODES.has(text) ? text : fallback;
}

export function safeEnum(value, allowed, fallback = "unknown") {
  const text = String(value ?? "");
  return allowed.has(text) ? text : fallback;
}

/** Correlation IDs: a UUID is logged as-is, any other value becomes a short digest. */
export function safeRef(value) {
  const text = String(value ?? "");
  if (text === "") return "?";
  if (UUID_PATTERN.test(text)) return text.toLowerCase();
  return `sha256:${createHash("sha256").update(text).digest("hex").slice(0, 8)}`;
}

/** Free-form text is opt-in; the default is its length only. */
export function safeText(value, { includeText = false, max = 200 } = {}) {
  const text = String(value ?? "").replace(/\s+/gu, " ").trim();
  if (!includeText) return `length=${text.length}`;
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

const STAGE_NAMES = new Set([
  "gate-start", "start-rpc-sent", "start-ack", "started", "sdp-answer", "peer", "data-channel",
  "media-ready", "failed", "unknown",
]);
const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/u;

/**
 * Recursively sanitize structured diagnostics for the routine log: stage names, typed codes,
 * booleans, numbers and ISO timestamps survive; any other string becomes its length and any
 * unknown key is dropped. Keeps the shape readable without letting arbitrary text through.
 */
const SAFE_DETAIL_KEYS = new Set([
  "lastCompletedStage", "pendingStage", "stage", "pendingSinceStage", "pendingStages",
  "teardown", "stages", "stageSnapshot", "error", "code", "message",
  "turnId", "threadId", "id", "at", "openedAt", "now",
  "totalElapsedMs", "pendingElapsedMs", "elapsedMs", "sincePreviousMs",
  "mediaConfirmed", "state", "status", "items", "timeoutMs", "sdpLength",
]);
const STAGE_VALUE_KEYS = new Set(["lastCompletedStage", "pendingStage", "stage", "pendingSinceStage"]);
const TIME_KEYS = new Set(["at", "openedAt", "now"]);
const TEARDOWN_FLAGS = new Set([
  "stopAttempted", "stopAcknowledged", "appServerClosed", "childExited", "cwdRemoved",
]);
const NESTED_KEYS = new Set(["stages", "stageSnapshot", "error"]);

export function safeDetail(value, depth = 0) {
  if (depth > 6) return null;
  if (value === null || value === undefined) return null;
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "string") return safeText(value);
  if (Array.isArray(value)) return value.map((item) => safeDetail(item, depth + 1));
  if (typeof value !== "object") return null;
  const out = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!SAFE_DETAIL_KEYS.has(key)) continue;
    if (key === "teardown") {
      out[key] = entry && typeof entry === "object"
        ? Object.fromEntries(Object.entries(entry).filter(([flag, value]) => TEARDOWN_FLAGS.has(flag) && typeof value === "boolean"))
        : {};
    } else if (STAGE_VALUE_KEYS.has(key)) {
      out[key] = STAGE_NAMES.has(String(entry)) ? String(entry) : "unknown";
    } else if (key === "pendingStages") {
      out[key] = Array.isArray(entry) ? entry.filter((item) => STAGE_NAMES.has(String(item))) : [];
    } else if (key === "code") {
      out[key] = safeCode(entry);
    } else if (key === "message") {
      out[key] = safeText(entry);
    } else if (key === "turnId" || key === "threadId" || key === "id") {
      out[key] = safeRef(entry);
    } else if (TIME_KEYS.has(key)) {
      out[key] = ISO_PATTERN.test(String(entry)) ? String(entry) : "?";
    } else if (NESTED_KEYS.has(key)) {
      out[key] = safeDetail(entry, depth + 1);
    } else if (typeof entry === "boolean" || typeof entry === "number") {
      out[key] = entry;
    } else if (typeof entry === "string") {
      out[key] = safeText(entry);
    }
  }
  return out;
}
