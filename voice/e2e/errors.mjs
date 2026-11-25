// Machine-read failure codes for the end-to-end roundtrip. A code is the contract; human text
// rides along in `message` and is never parsed by the harness, the ops log, or the evidence.
export const E2E_CODES = Object.freeze({
  CONFIRM_CHANNEL_NOT_ISOLATED: 'CONFIRM_CHANNEL_NOT_ISOLATED',
  CONFIRM_CHANNEL_METADATA_UNAVAILABLE: 'CONFIRM_CHANNEL_METADATA_UNAVAILABLE',
  MENTION_DISALLOWED: 'MENTION_DISALLOWED',
  CORRECTION_EMPTY: 'CORRECTION_EMPTY',
  CONFIRM_UNRECOGNIZED: 'CONFIRM_UNRECOGNIZED',
  CONFIRM_TIMEOUT: 'CONFIRM_TIMEOUT',
  CAPTURE_TIMEOUT: 'CAPTURE_TIMEOUT',
  INTERRUPTED: 'INTERRUPTED',
  PENDING_OWNER_LIVE_SPEECH: 'PENDING_OWNER_LIVE_SPEECH',
  AUDIO_UNINTELLIGIBLE: 'AUDIO_UNINTELLIGIBLE',
  TRANSCRIPT_EMPTY: 'TRANSCRIPT_EMPTY',
  REPLY_EMPTY: 'REPLY_EMPTY',
  INPUT_WAV_NOT_FOUND: 'INPUT_WAV_NOT_FOUND',
  INPUT_WAV_INVALID: 'INPUT_WAV_INVALID',
  QA_AUTO_CONFIRM_REQUIRES_INPUT_WAV: 'QA_AUTO_CONFIRM_REQUIRES_INPUT_WAV',
  BODY_SESSION_REQUIRED: 'BODY_SESSION_REQUIRED',
  USAGE_UNKNOWN_FLAG: 'USAGE_UNKNOWN_FLAG',
  USAGE_MISSING_VALUE: 'USAGE_MISSING_VALUE',
  USAGE_INVALID_VALUE: 'USAGE_INVALID_VALUE',
  E2E_UNEXPECTED: 'E2E_UNEXPECTED',
});

export class RoundtripError extends Error {
  constructor(code, message, options = {}) {
    super(message);
    this.name = 'RoundtripError';
    this.code = code;
    this.detail = options.detail ?? {};
  }
}

/** Every stage module owns a typed error; anything else is an unexpected boundary failure. */
export function codeOf(error) {
  if (error !== null && typeof error === 'object' && typeof error.code === 'string' && error.code !== '') {
    return error.code;
  }
  return E2E_CODES.E2E_UNEXPECTED;
}

export function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}
