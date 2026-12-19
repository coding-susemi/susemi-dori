// Typed failure of the body control endpoint port. `code` is the machine-read value.
export const BODY_ENDPOINT_CODES = Object.freeze([
  "BODY_ENDPOINT_CONNECT",
  "BODY_ENDPOINT_TIMEOUT",
  "BODY_ENDPOINT_COMMAND_REFUSED",
  "BODY_ENDPOINT_NOT_FOUND",
  "BODY_ENDPOINT_REFUSED",
  "BODY_ENDPOINT_BAD_RESPONSE",
  "BODY_ENDPOINT_BAD_ARGUMENT",
  "BODY_ENDPOINT_CLOSED",
  "BODY_BUSY",
  "BODY_TURN_REQUIRED",
]);

export class BodyEndpointError extends Error {
  /**
   * @param {typeof BODY_ENDPOINT_CODES[number]} code
   * @param {string} message
   * @param {{ cause?: unknown, detail?: Readonly<Record<string, unknown>> }} [options]
   */
  constructor(code, message, options = {}) {
    super(`${code}: ${message}`, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "BodyEndpointError";
    this.code = code;
    this.detail = options.detail ?? {};
  }
}
