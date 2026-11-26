// Strict CLI surface for the roundtrip harness. Parsing performs no I/O and loads no Discord
// module: the startup refusal paths must be runnable before anything touches the gateway.
import { DEFAULT_IDLE_TIMEOUT_MS } from '../resources/gpu-guard.mjs';
import { TTS_ENGINES, TTS_VOICE_STYLES } from '../tts/engine-config.mjs';
import { DEFAULT_CONFIRM_CHANNEL_ID } from './confirm-gate.mjs';
import { E2E_CODES } from './errors.mjs';

export const CONFIRM_MODES = Object.freeze(['interactive', 'qa-auto-confirm']);

export const USAGE = `usage: node voice/e2e/roundtrip.mjs [options]

  --confirm-channel-id <id>   Isolated non-home text channel for 확인/수정/취소
                              (default: ${DEFAULT_CONFIRM_CHANNEL_ID})
  --body-session <id>         PiOMO body session that receives the transcript
  --agent-dir <dir>           PiOMO agent directory (bridge default when omitted)
  --input-wav <path>          Pre-recorded owner speech instead of a live Discord capture
  --confirm-mode <mode>       interactive (default) | qa-auto-confirm
                              qa-auto-confirm requires --input-wav and never posts to Discord
  --ops-log <path>            Append-only operational log (default: voice/e2e/out/roundtrip-<ts>.log)
  --inject-unknown-error <c>  Append the raw code <c> to --ops-log and stderr, then exit 1
  --idle-timeout-ms <ms>      GPU idle grace before models unload (default: ${DEFAULT_IDLE_TIMEOUT_MS})
  --game-process-names <csv>  Read-only WMI game process names (guard defaults when omitted)
  --confirm-timeout-ms <ms>   Owner confirmation wait budget (default: 600000)
  --capture-timeout-ms <ms>   Live utterance capture budget (default: 120000)
  --body-timeout-ms <ms>      PiOMO body turn completion budget (default: 240000)
  --silence-ms <ms>           VAD silence that ends an utterance (default: 1000)
  --tts-engine <name>         cosyvoice3 | supertonic3 | fish | xtts (default: VOICE_TTS_ENGINE,
                              then voice/models/tts-default-engine.json, then unconfirmed cosyvoice3)
  --tts-voice-style <style>   Supertonic 3 preset voice: F1 | F2 | F3 | F4 | F5
  --owner-heard-summary <s>   What the owner reports hearing (required for an interactive pass)
  --owner-heard-matches <b>   true | false; whether that report matches the body final answer
  --out <json>                Evidence JSON (default: voice/e2e/out/roundtrip-<ts>.json)
  --help                      Show this message`;

const VALUE_FLAGS = Object.freeze({
  '--confirm-channel-id': 'confirmChannelId',
  '--body-session': 'bodySession',
  '--agent-dir': 'agentDir',
  '--input-wav': 'inputWav',
  '--confirm-mode': 'confirmMode',
  '--ops-log': 'opsLogPath',
  '--inject-unknown-error': 'injectUnknownError',
  '--idle-timeout-ms': 'idleTimeoutMs',
  '--game-process-names': 'gameProcessNames',
  '--confirm-timeout-ms': 'confirmTimeoutMs',
  '--capture-timeout-ms': 'captureTimeoutMs',
  '--body-timeout-ms': 'bodyTimeoutMs',
  '--silence-ms': 'silenceMs',
  '--tts-engine': 'ttsEngine',
  '--tts-voice-style': 'ttsVoiceStyle',
  '--owner-heard-summary': 'ownerHeardSummary',
  '--owner-heard-matches': 'ownerHeardMatches',
  '--out': 'outPath',
});

const NUMERIC_FLAGS = new Set([
  '--idle-timeout-ms', '--confirm-timeout-ms', '--capture-timeout-ms', '--body-timeout-ms', '--silence-ms',
]);

function baseOptions() {
  return {
    confirmChannelId: DEFAULT_CONFIRM_CHANNEL_ID,
    bodySession: null,
    agentDir: null,
    inputWav: null,
    confirmMode: 'interactive',
    opsLogPath: null,
    injectUnknownError: null,
    idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
    gameProcessNames: null,
    confirmTimeoutMs: 600_000,
    captureTimeoutMs: 120_000,
    bodyTimeoutMs: 240_000,
    silenceMs: 1_000,
    ttsEngine: null,
    ttsVoiceStyle: null,
    ownerHeardSummary: null,
    ownerHeardMatches: null,
    outPath: null,
    help: false,
  };
}

function parseNumeric(flag, value, errors) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    errors.push({ code: E2E_CODES.USAGE_INVALID_VALUE, message: `${flag} requires a positive integer, got ${value}` });
    return null;
  }
  return parsed;
}

/** @returns {{ options: ReturnType<typeof baseOptions>, errors: { code: string, message: string }[] }} */
export function parseRoundtripArgs(argv) {
  const options = baseOptions();
  const errors = [];
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === '--help' || flag === '-h') {
      options.help = true;
      continue;
    }
    const key = VALUE_FLAGS[flag];
    if (key === undefined) {
      errors.push({ code: E2E_CODES.USAGE_UNKNOWN_FLAG, message: `unknown argument: ${flag}` });
      continue;
    }
    const value = argv[index + 1];
    index += 1;
    if (value === undefined || value.startsWith('--')) {
      errors.push({ code: E2E_CODES.USAGE_MISSING_VALUE, message: `${flag} requires a value` });
      continue;
    }
    if (NUMERIC_FLAGS.has(flag)) {
      options[key] = parseNumeric(flag, value, errors);
    } else if (flag === '--game-process-names') {
      options.gameProcessNames = value.split(',').map((name) => name.trim()).filter((name) => name.length > 0);
    } else if (flag === '--owner-heard-matches') {
      if (value !== 'true' && value !== 'false') {
        errors.push({ code: E2E_CODES.USAGE_INVALID_VALUE, message: '--owner-heard-matches must be true or false' });
      } else {
        options.ownerHeardMatches = value === 'true';
      }
    } else if (flag === '--confirm-channel-id' && value.trim() === '') {
      errors.push({ code: E2E_CODES.USAGE_INVALID_VALUE, message: '--confirm-channel-id requires a channel id' });
    } else {
      options[key] = value;
    }
  }
  if (!CONFIRM_MODES.includes(options.confirmMode)) {
    errors.push({
      code: E2E_CODES.USAGE_INVALID_VALUE,
      message: `--confirm-mode must be one of ${CONFIRM_MODES.join('|')}, got ${options.confirmMode}`,
    });
  }
  if (options.confirmMode === 'qa-auto-confirm' && !options.inputWav) {
    errors.push({
      code: E2E_CODES.QA_AUTO_CONFIRM_REQUIRES_INPUT_WAV,
      message: '--confirm-mode qa-auto-confirm is only allowed with an explicit --input-wav recording',
    });
  }
  // Engine allowlists are checked here, before any runtime opens a worker or a GPU guard.
  if (options.ttsEngine !== null && !TTS_ENGINES.includes(options.ttsEngine)) {
    errors.push({
      code: E2E_CODES.USAGE_INVALID_VALUE,
      message: `--tts-engine must be one of ${TTS_ENGINES.join('|')}, got ${options.ttsEngine}`,
    });
  }
  if (options.ttsVoiceStyle !== null && !TTS_VOICE_STYLES.includes(options.ttsVoiceStyle)) {
    errors.push({
      code: E2E_CODES.USAGE_INVALID_VALUE,
      message: `--tts-voice-style must be one of ${TTS_VOICE_STYLES.join('|')}, got ${options.ttsVoiceStyle}`,
    });
  }
  const heardSummary = typeof options.ownerHeardSummary === 'string' ? options.ownerHeardSummary.trim() : '';
  if ((heardSummary === '') !== (options.ownerHeardMatches === null)) {
    errors.push({
      code: E2E_CODES.USAGE_INVALID_VALUE,
      message: '--owner-heard-summary and --owner-heard-matches must be provided together',
    });
  }
  options.ownerHeardSummary = heardSummary === '' ? null : heardSummary;
  return { options, errors };
}
