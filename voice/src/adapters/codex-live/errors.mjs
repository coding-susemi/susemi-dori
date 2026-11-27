// Typed failure taxonomy for the Codex Realtime V3 voice lane (plan Todo 2).
//
// Every broker failure leaves as a LiveError carrying one of these codes, so the call
// orchestrator can branch on the code instead of parsing prose. LIVE_SIN_QUOTA is the only
// code that permits switching the owner to the local voice engine, so it is produced only by
// classifyRealtimeDiagnostic on a trusted Live-origin diagnostic (the realtime RPC error or a
// thread/realtime/error notification). Generic HTTP failures, transport errors, and user
// utterances never classify as a quota.

export const LIVE_ERROR_CODES = Object.freeze([
  "LIVE_UNSUPPORTED",
  "LIVE_UNSAFE",
  "LIVE_UNAVAILABLE",
  "LIVE_TIMEOUT",
  "LIVE_START_FAILED",
  "LIVE_SIN_QUOTA",
]);

/**
 * A typed voice-lane failure. `detail` is structured context for logs/evidence and must
 * already be masked by the caller; the message never carries token material.
 */
export class LiveError extends Error {
  /**
   * @param {typeof LIVE_ERROR_CODES[number]} code
   * @param {string} message
   * @param {Record<string, unknown>} [detail]
   * @param {unknown} [cause]
   */
  constructor(code, message, detail = {}, cause = undefined) {
    if (!LIVE_ERROR_CODES.includes(code)) throw new TypeError(`unknown LIVE error code: ${String(code)}`);
    super(`${code}: ${message}`, cause === undefined ? undefined : { cause });
    this.name = "LiveError";
    this.code = code;
    this.detail = detail;
  }

  toJSON() {
    return { name: this.name, code: this.code, message: this.message, detail: this.detail };
  }
}

export function isLiveError(value) {
  return value instanceof LiveError;
}

const QUOTA_DIAGNOSTIC = /(?:hit|reached|exceeded)[^.\n]{0,48}usage limit|usage limit[^.\n]{0,48}(?:hit|reached|exceeded)|insufficient_quota|realtime (?:voice )?quota (?:exceeded|exhausted)/i;
const UNSUPPORTED_DIAGNOSTIC = /unknown (?:field|variant)|unexpected (?:field|variant)|unsupported (?:field|variant)|missing field/i;
const GENERIC_TRANSPORT_DIAGNOSTIC = /\bHTTP\b|https?:\/\/|\b(?:429|403)\b/i;

/**
 * Classify a diagnostic that arrived on a trusted Live channel (the thread/realtime/start RPC
 * error or a thread/realtime/error notification). Returns a LIVE code or null.
 *
 * Generic transport markers (HTTP, URLs, bare 429/403) are excluded before pattern matching, so
 * an ordinary rate-limited HTTP call can never masquerade as an exhausted Realtime quota.
 *
 * @param {unknown} message
 * @returns {"LIVE_SIN_QUOTA" | "LIVE_UNSUPPORTED" | null}
 */
export function classifyRealtimeDiagnostic(message) {
  if (typeof message !== "string") return null;
  const text = message.trim();
  if (text.length === 0 || GENERIC_TRANSPORT_DIAGNOSTIC.test(text)) return null;
  if (QUOTA_DIAGNOSTIC.test(text)) return "LIVE_SIN_QUOTA";
  if (UNSUPPORTED_DIAGNOSTIC.test(text)) return "LIVE_UNSUPPORTED";
  return null;
}

/**
 * Normalize any thrown value into the lane's typed error. Unknown local failures are
 * unavailable by default; protocol/start failures pass their explicit fallback code.
 *
 * @param {unknown} error
 * @param {typeof LIVE_ERROR_CODES[number]} fallbackCode
 * @param {string} context
 * @returns {LiveError}
 */
export function toLiveError(error, fallbackCode, context) {
  if (error instanceof LiveError) return error;
  if (error instanceof Error) {
    const localUnavailable = error.code === "CODEX_CLI_MISSING" || error.code === "CODEX_AUTH_MISSING";
    const code = localUnavailable ? "LIVE_UNAVAILABLE" : fallbackCode;
    return new LiveError(code, `${context}: ${error.message}`, {}, error);
  }
  return new LiveError(fallbackCode, `${context}: ${String(error)}`);
}
