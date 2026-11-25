// Bridge failures own their codes so a caller (Todo 7/8) can tell a bad transcript from a paused body
// or a turn whose final answer never appeared. Transport failures stay BodyEndpointError from the
// adapter, unchanged.
export const BRIDGE_CODES = Object.freeze([
  "BRIDGE_BAD_ARGUMENT",
  "BRIDGE_BAD_TRANSCRIPT",
  "BRIDGE_EMPTY_TEXT",
  "BRIDGE_BODY_PAUSED",
  "BRIDGE_BODY_BUSY",
  "BRIDGE_INPUT_REFUSED",
  "BRIDGE_COMPLETION_TIMEOUT",
  "BRIDGE_TURN_ERROR",
  "BRIDGE_NO_FINAL_ANSWER",
  "BRIDGE_ANSWER_NOT_PERSISTED",
]);

export class BridgeError extends Error {
  /**
   * @param {typeof BRIDGE_CODES[number]} code
   * @param {string} message
   * @param {{ cause?: unknown, detail?: Readonly<Record<string, unknown>> }} [options]
   */
  constructor(code, message, options = {}) {
    super(`${code}: ${message}`, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "BridgeError";
    this.code = code;
    this.detail = options.detail ?? {};
  }
}
