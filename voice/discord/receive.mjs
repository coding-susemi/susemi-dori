#!/usr/bin/env node
// Discord voice receive CLI. DAVE is observed as shipped by @discordjs/voice; never bypassed or repaired.
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AudioReceiveStream, EndBehaviorType } from '@discordjs/voice';
import {
  DEFAULTS,
  openReceiveSession,
  subscribeToSpeaker,
  resolveDiscordAuth,
  resolveTargets,
  voiceLibraryInfo,
} from './receive-session.mjs';
import { inspectDaveState, absentDaveState, loadDaveyInfo, waitForDaveReady } from './dave-observer.mjs';
import { DAVE_DECRYPT_BLOCKED, writeBlockedReceipt } from './blocked-receipt.mjs';
import { jsonPathFor, writeJsonFile } from './artifacts.mjs';
import { runLiveCapture } from './receive-live.mjs';

export { DEFAULTS, openReceiveSession, subscribeToSpeaker, resolveDiscordAuth, resolveTargets } from './receive-session.mjs';
export { captureUtterance, subscribeAndCaptureWav } from './capture.mjs';
export { inspectDaveState } from './dave-observer.mjs';
export { runLiveCapture } from './receive-live.mjs';

export const INJECTED_DAVE_ERROR = 'Failed to decrypt: DecryptionFailed(UnencryptedWhenPassthroughDisabled)';

const MODE_FLAGS = {
  '--not-in-voice': 'not-in-voice',
  '--inject-dave-decrypt-failure': 'inject-dave-decrypt-failure',
  '--precheck': 'precheck',
  '--live-capture': 'live-capture',
};
const VALUE_FLAGS = {
  '--guild': 'guildId',
  '--channel': 'channelId',
  '--owner': 'ownerId',
  '--out': 'outPath',
  '--capture-samples': 'captureSamples',
  '--timeout-ms': 'timeoutMs',
  '--silence-ms': 'silenceMs',
  '--min-duration-sec': 'minDurationSec',
  '--min-rms': 'minRms',
};
const NUMERIC_FLAGS = new Set(['captureSamples', 'timeoutMs', 'silenceMs', 'minDurationSec', 'minRms']);
const NON_NEGATIVE_FLAGS = new Set(['minRms']);

export function parseArgs(argv) {
  const options = { mode: null, captureSamples: 1, timeoutMs: 180000, silenceMs: 1000, help: false };
  const errors = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (MODE_FLAGS[arg]) {
      if (options.mode) errors.push(`multiple modes: ${options.mode} and ${MODE_FLAGS[arg]}`);
      options.mode = MODE_FLAGS[arg];
    } else if (VALUE_FLAGS[arg]) {
      const value = argv[index + 1];
      index += 1;
      if (value === undefined) errors.push(`${arg} requires a value`);
      else if (NUMERIC_FLAGS.has(VALUE_FLAGS[arg])) {
        const key = VALUE_FLAGS[arg];
        const parsed = Number(value);
        const allowZero = NON_NEGATIVE_FLAGS.has(key);
        if (!Number.isFinite(parsed) || (allowZero ? parsed < 0 : parsed <= 0)) {
          errors.push(`${arg} requires a ${allowZero ? 'non-negative' : 'positive'} number, got ${value}`);
        } else options[key] = parsed;
      } else options[VALUE_FLAGS[arg]] = value;
    } else if (arg === '--help' || arg === '-h') options.help = true;
    else errors.push(`unknown argument: ${arg}`);
  }
  return { options, errors };
}

export function runNotInVoice({ ownerId = DEFAULTS.ownerId } = {}) {
  try {
    subscribeToSpeaker({ connection: null, userId: ownerId });
  } catch (error) {
    if (error?.code === 'NOT_IN_VOICE') {
      console.error('not in voice');
      return 1;
    }
    throw error;
  }
  console.error('unexpected: subscribeToSpeaker accepted a missing connection');
  return 1;
}

export async function runInjectDaveDecryptFailure({ outPath } = {}) {
  const stream = new AudioReceiveStream({ end: { behavior: EndBehaviorType.AfterSilence, duration: 1000 } });
  const observed = await new Promise((resolvePromise) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(value);
    };
    const timer = setTimeout(() => finish({ emitted: false, timedOut: true, message: null }), 5000);
    stream.once('error', (error) => finish({ emitted: true, message: String(error?.message ?? error) }));
    stream.once('close', () => finish({ emitted: false, closed: true, message: null }));
    stream.resume();
    stream.destroy(new Error(INJECTED_DAVE_ERROR));
  });
  console.error(INJECTED_DAVE_ERROR);
  console.error(DAVE_DECRYPT_BLOCKED);
  if (!observed.emitted || observed.message !== INJECTED_DAVE_ERROR) console.error('INJECTION_BOUNDARY_NOT_OBSERVED');
  const receiptPath = writeBlockedReceipt({
    mode: 'inject-dave-decrypt-failure',
    injected: true,
    errorMessage: INJECTED_DAVE_ERROR,
    dave: {
      ...absentDaveState('no live session; failure injected at the receiver stream error boundary'),
      decrypt: 'failed',
      decryptReason: 'INJECTED_DAVE_DECRYPT_FAILURE',
    },
    outPath,
    extra: { injectionObserved: observed.emitted, injectionBoundaryMessage: observed.message },
  });
  console.error(`receipt: ${receiptPath}`);
  return 1;
}

export async function runPrecheck({ guildId, channelId, ownerId, outPath, readyTimeoutMs = 30000 } = {}) {
  const auth = resolveDiscordAuth();
  const targets = resolveTargets({ guildId, channelId, ownerId, currentServer: auth.currentServer });
  const startedAtUtc = new Date().toISOString();
  let session = null;
  try {
    session = await openReceiveSession({ ...targets, token: auth.token, readyTimeoutMs });
    const daveReady = await waitForDaveReady(session.connection, { timeoutMs: 15000 });
    const dave = inspectDaveState(session.connection, targets.ownerId);
    const debugCounts = session.debugCapture.summary();
    const wsLines = session.debugCapture.countTag('WS');
    const daveLines = session.debugCapture.countTag('DAVE');
    const ok = dave.daveSessionPresent && wsLines > 0 && daveLines > 0;
    const path = jsonPathFor(outPath, 'receive-precheck');
    writeJsonFile(path, {
      schemaVersion: 1,
      schema: 'susemi-voice-discord-receive-precheck/v1',
      mode: 'precheck',
      status: ok ? 'PRECHECK_OK' : 'PRECHECK_FAILED',
      startedAtUtc,
      endedAtUtc: new Date().toISOString(),
      authSource: auth.source,
      daveReady,
      ...targets,
      ...dave,
      debugCounts,
      debugSamples: { ws: session.debugCapture.tagLines('WS'), dave: session.debugCapture.tagLines('DAVE') },
      library: voiceLibraryInfo(),
      davey: loadDaveyInfo(),
      note: 'Unmanned join/readiness check only. No owner speech required; decrypt counters stay zero until live speech.',
    });
    console.log(
      JSON.stringify(
        {
          status: ok ? 'PRECHECK_OK' : 'PRECHECK_FAILED',
          out: path,
          daveSessionPresent: dave.daveSessionPresent,
          daveSessionReady: dave.daveSessionReady,
          daveProtocolVersion: dave.daveProtocolVersion,
          wsLines,
          daveLines,
          debugCounts,
        },
        null,
        2,
      ),
    );
    return ok ? 0 : 1;
  } finally {
    if (session) await session.close();
  }
}

function printUsage() {
  console.error('usage: node voice/discord/receive.mjs <mode> [options]');
  console.error('modes: --not-in-voice | --inject-dave-decrypt-failure | --precheck | --live-capture');
  console.error('options: --guild <id> --channel <id> --owner <id> --out <json> --capture-samples <n> --timeout-ms <n> --silence-ms <n> [--min-duration-sec <n> --min-rms <n>]');
}

export async function main(argv = process.argv.slice(2)) {
  const { options, errors } = parseArgs(argv);
  if (errors.length > 0) {
    for (const message of errors) console.error(`usage error: ${message}`);
    printUsage();
    return 2;
  }
  if (options.help) {
    printUsage();
    return 0;
  }
  switch (options.mode) {
    case 'not-in-voice':
      return runNotInVoice(options);
    case 'inject-dave-decrypt-failure':
      return runInjectDaveDecryptFailure(options);
    case 'precheck':
      return runPrecheck(options);
    case 'live-capture':
      return runLiveCapture(options);
    default:
      printUsage();
      return 2;
  }
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (invokedPath && invokedPath === fileURLToPath(import.meta.url)) {
  process.once('SIGINT', () => {
    console.error('interrupted');
    process.exit(130);
  });
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(`${error?.code ?? 'ERROR'}: ${error?.message ?? error}`);
      if (process.env.SUSEMI_VOICE_DEBUG === '1') console.error(error?.stack);
      process.exitCode = 1;
    });
}
