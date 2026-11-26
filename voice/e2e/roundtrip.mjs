#!/usr/bin/env node
// End-to-end phone-to-voice roundtrip: speech -> STT -> isolated confirmation channel -> owner
// gate -> PiOMO body -> Fish-Speech -> voice playback.
//
// The refusal paths are deliberately dependency-free: `--confirm-channel-id <home>` and
// `--inject-unknown-error <code>` run before the Discord/audio stack is imported, so a home
// channel is rejected (CONFIRM_CHANNEL_NOT_ISOLATED) before anything can be posted.
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseRoundtripArgs, USAGE } from './cli-args.mjs';
import { HOME_CHANNEL_ID, hasBotMention } from './confirm-gate.mjs';
import { E2E_CODES, codeOf, messageOf } from './errors.mjs';
import { readRecordedInput } from './input-wav.mjs';
import { createRoundtripResult, runRoundtrip } from './pipeline.mjs';
import { runWithRuntime } from './startup.mjs';
import {
  OUT_DIR,
  buildTimings,
  createOpsLog,
  createTimeline,
  timestampForFile,
  writeEvidenceJson,
} from './telemetry.mjs';

function compactBody(body) {
  if (body === null || body === undefined) return null;
  return {
    clientMessageId: body.clientMessageId ?? null,
    disposition: body.disposition ?? null,
    turnEpoch: body.turnEpoch ?? null,
    answerEntryId: body.answerEntryId ?? null,
    verifiedInEntries: body.verifiedInEntries === true,
    elapsedMs: body.timing?.elapsedMs ?? null,
    endpoint: body.endpoint ?? null,
  };
}

export function buildRecord({ context, result, timings }) {
  const { options, runtime, outPath, opsPath, startedAtMs } = context;
  const injected = options.injectUnknownError;
  const engineInfo = runtime?.ttsEngine ?? null;
  const confirmIsolation = runtime?.confirm ?? {
    channelId: options.confirmChannelId,
    metadata: result.confirmDetail?.metadata ?? null,
    verdict: result.confirmDetail?.verdict ?? null,
    isolation: 'not-verified',
  };
  const promptText = result.prompt?.promptText ?? null;
  return {
    schema: 'susemi-voice-roundtrip/v1',
    schemaVersion: 1,
    startedAtUtc: new Date(startedAtMs).toISOString(),
    endedAtUtc: new Date().toISOString(),
    status: result.status,
    code: result.code ?? null,
    message: result.message ?? null,
    injectedUnknownError: injected ?? null,
    options: {
      confirmMode: options.confirmMode,
      confirmChannelId: options.confirmChannelId,
      bodySession: options.bodySession,
      agentDir: options.agentDir,
      inputWav: options.inputWav,
      idleTimeoutMs: options.idleTimeoutMs,
      gameProcessNames: options.gameProcessNames,
      confirmTimeoutMs: options.confirmTimeoutMs,
      silenceMs: options.silenceMs,
      ttsEngine: options.ttsEngine ?? null,
      ttsVoiceStyle: options.ttsVoiceStyle ?? null,
    },
    confirm: {
      channelId: options.confirmChannelId,
      mode: options.confirmMode,
      isolation: confirmIsolation.isolation,
      verdict: confirmIsolation.verdict ?? null,
      metadata: confirmIsolation.metadata ?? null,
      promptPosted: result.prompt?.posted === true,
      promptMessageId: result.prompt?.messageId ?? null,
      promptHadBotMention: hasBotMention({ content: promptText ?? '', mentions: [] }, runtime?.botId ?? null),
      replyMessageId: result.confirmation?.messageId ?? null,
      replyKind: result.confirmation?.kind ?? null,
      replyRawContent: result.confirmation?.rawContent ?? null,
      replyCorrectedText: result.confirmation?.correctedText ?? null,
    },
    receive: result.receive,
    gpu: result.gpu,
    ttsEngine: {
      engine: engineInfo?.engine ?? null,
      voiceStyle: engineInfo?.voiceStyle ?? null,
      usesGpu: engineInfo?.usesGpu ?? null,
    },
    transcript: result.transcript,
    forwardedText: result.forwardedText,
    bodySessionNewRequests: result.bodySessionNewRequests,
    body: compactBody(result.body),
    answer: result.answer,
    tts: result.reply,
    playback: result.playback,
    notice: result.notice,
    timings,
    comprehension: result.comprehension ?? null,
    evidence: { json: outPath, opsLog: opsPath },
  };
}

export async function main(argv) {
  const { options, errors } = parseRoundtripArgs(argv);
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const stamp = timestampForFile();
  const outPath = resolve(options.outPath ?? join(OUT_DIR, `roundtrip-${stamp}.json`));
  const opsPath = resolve(options.opsLogPath ?? join(OUT_DIR, `roundtrip-${stamp}.log`));
  const log = createOpsLog({ paths: [opsPath] });
  const timeline = createTimeline();

  log.line(`run: mode=${options.confirmMode} confirm-channel=${options.confirmChannelId} body-session=${options.bodySession ?? 'none'}`);
  log.line(`evidence: ${outPath}`);

  if (errors.length > 0) {
    for (const error of errors) log.fail(`${error.code}: ${error.message}`);
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }

  const finish = (result, runtime = null, detail = null) => {
    if (detail !== null) result.confirmDetail = detail;
    const timings = buildTimings(timeline);
    timings.reloadAndRoundtripMs = result.gpu?.reloaded === true ? timings.totalElapsedExcludingOwnerConfirmMs : null;
    const record = buildRecord({
      context: { options, runtime, outPath, opsPath, startedAtMs: timeline.startedAtMs },
      result,
      timings,
    });
    writeEvidenceJson(outPath, record);
    const engineInfo = runtime?.ttsEngine ?? null;
    log.line(`tts: engine=${engineInfo?.engine ?? 'unknown'} voiceStyle=${engineInfo?.voiceStyle ?? 'none'} usesGpu=${engineInfo?.usesGpu ?? 'unknown'}`);
    log.line(`roundtrip: status=${result.status} code=${result.code ?? 'none'} out=${outPath}`);
    log.line(`timings: ownerConfirmWaitMs=${timings.ownerConfirmWaitMs} totalExcludingOwnerConfirmMs=${timings.totalElapsedExcludingOwnerConfirmMs} reloadAndRoundtripMs=${timings.reloadAndRoundtripMs ?? 'n/a'}`);
    return result.status === 'OK' || result.status === 'OWNER_CANCELLED' ? 0 : 1;
  };

  // 1. Hard startup check: the home channel can never be the confirmation channel, and it is
  //    refused by id alone so no Discord login, prompt, or voice join happens first.
  if (options.confirmChannelId === HOME_CHANNEL_ID) {
    const result = createRoundtripResult(options);
    result.status = 'FAILED';
    result.code = E2E_CODES.CONFIRM_CHANNEL_NOT_ISOLATED;
    result.message = `confirm channel ${HOME_CHANNEL_ID} is the home channel; discord-watch would route owner replies as requests`;
    log.fail(`${result.code}: ${result.message}`);
    result.notice = { text: result.message, played: false, mode: 'refused-before-notice' };
    return finish(result, null, { metadata: null, verdict: { isolated: false, code: result.code, reason: 'home_channel' } });
  }

  // 2. Unregistered error injection: the raw code is the last ops-log line, exactly as an
  //    operator would see it, and stderr carries the same code before exit 1.
  if (options.injectUnknownError !== null) {
    const result = createRoundtripResult(options);
    result.status = 'FAILED';
    result.code = options.injectUnknownError;
    result.message = 'injected unregistered error';
    log.fail(`inject-unknown-error: ${options.injectUnknownError}`);
    process.stderr.write(`${options.injectUnknownError}\n`);
    const timings = buildTimings(timeline);
    timings.reloadAndRoundtripMs = null;
    writeEvidenceJson(outPath, buildRecord({
      context: { options, runtime: null, outPath, opsPath, startedAtMs: timeline.startedAtMs },
      result,
      timings,
    }));
    log.raw(options.injectUnknownError);
    return 1;
  }

  if (!options.bodySession) {
    log.fail(`${E2E_CODES.BODY_SESSION_REQUIRED}: --body-session is required`);
    return 2;
  }
  // The recording is validated and parsed once here; both runtimes consume this value instead of
  // re-reading the file after the voice connection and model workers are already open.
  let recordedInput = null;
  if (options.inputWav !== null) {
    try {
      recordedInput = readRecordedInput(options.inputWav);
    } catch (error) { // no-excuse-ok: catch - input boundary: the typed code is the refusal.
      log.fail(`${codeOf(error)}: ${messageOf(error)}`);
      return 2;
    }
  }

  const replyWavPath = join(OUT_DIR, `roundtrip-reply-${stamp}.wav`);
  const runOptions = { ...options, replyWavPath, recordedInput };
  const outcome = await runWithRuntime({
    proc: process,
    log,
    createRuntime: async ({ signal, onAcquire }) => {
      const module = options.confirmMode === 'qa-auto-confirm'
        ? await import('./offline-runtime.mjs')
        : await import('./live-runtime.mjs');
      const factory = options.confirmMode === 'qa-auto-confirm' ? module.createOfflineRuntime : module.createLiveRuntime;
      return factory({ options: runOptions, log, stamp, signal, onAcquire });
    },
    runPipeline: (created) => runRoundtrip({ options: runOptions, deps: created.deps, timeline }),
  });
  let result;
  if (outcome.error !== null) {
    result = createRoundtripResult(runOptions);
    result.status = 'FAILED';
    result.code = codeOf(outcome.error);
    result.message = messageOf(outcome.error);
    log.fail(`${result.code}: ${result.message}`);
    result.confirmDetail = outcome.error?.detail ?? null;
  } else if (outcome.result !== null) {
    result = outcome.result;
  } else {
    result = createRoundtripResult(runOptions);
    result.status = 'FAILED';
    result.code = E2E_CODES.INTERRUPTED;
    result.message = 'interrupted by a signal before the pipeline started';
  }
  const resultCode = finish(result, outcome.runtime);
  return outcome.signalExitCode ?? resultCode;
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]).toLowerCase() : '';
if (invokedPath === fileURLToPath(import.meta.url).toLowerCase()) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(`UNEXPECTED_ERROR: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
      process.exitCode = 1;
    },
  );
}
