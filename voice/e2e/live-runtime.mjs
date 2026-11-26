// Production wiring for the interactive roundtrip: one Discord login/voice join reused for
// capture and playback, the confirmation channel refused unless it is a non-home guild channel,
// and the owner reply read from that channel without a bot mention.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sendTranscriptToBody } from '../bridge/index.mjs';
import { waitForDaveReady } from '../discord/dave-observer.mjs';
import { openReceiveSession, resolveDiscordAuth, resolveTargets } from '../discord/receive.mjs';
import { createTestToneWavBuffer, playAudioOnConnection } from '../discord/send.mjs';
import { openConfirmChannel, waitForOwnerConfirmation } from './confirm-wait.mjs';
import { confirmPromptText } from './confirm-gate.mjs';
import { E2E_CODES, RoundtripError, codeOf } from './errors.mjs';
import { captureLiveInput } from './live-capture.mjs';
import {
  OUT_DIR,
  closeAll,
  createModelStack,
  isGpuBlockedNotice,
  noticePaths,
  noticeText,
} from './runtime.mjs';
import { readRecordedInput, wavDurationMs } from './input-wav.mjs';

function interruptError(signal, fallbackMessage) {
  if (signal?.reason instanceof RoundtripError) return signal.reason;
  const message = signal?.reason instanceof Error ? signal.reason.message : fallbackMessage;
  return new RoundtripError(E2E_CODES.INTERRUPTED, message);
}

function sleepAbortable(ms, signal) {
  if (signal?.aborted) return Promise.reject(interruptError(signal, 'body busy wait interrupted'));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(interruptError(signal, 'body busy wait interrupted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function sendWhenBodyIdle({ text, bodySession, agentDir, bodyTimeoutMs, signal, sendBody, waitMs, pollMs, log }) {
  const deadline = Date.now() + waitMs;
  let loggedBusy = false;
  while (true) {
    if (signal?.aborted) throw interruptError(signal, 'body send interrupted');
    try {
      return await sendBody({
        transcript: text,
        bodySession,
        timeoutMs: bodyTimeoutMs,
        ...(agentDir ? { agentDir } : {}),
      });
    } catch (error) { // no-excuse-ok: catch - retry only transient BRIDGE_BODY_BUSY within wait budget.
      if (signal?.aborted) throw interruptError(signal, 'body send interrupted');
      if (codeOf(error) !== 'BRIDGE_BODY_BUSY') throw error;
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw error;
      if (!loggedBusy) {
        log.line('body: busy; waiting for current turn');
        loggedBusy = true;
      }
      await sleepAbortable(Math.min(pollMs, remaining), signal);
    }
  }
}

export async function createLiveRuntime({ options, log, stamp, signal, onAcquire, hooks = {} }) {
  const {
    open = openReceiveSession,
    stack: createStack = createModelStack,
    auth: resolveAuth = resolveDiscordAuth,
    targets: resolveVoiceTargets = resolveTargets,
    waitDaveReady = hooks.open ? async () => true : waitForDaveReady,
    playAudio = playAudioOnConnection,
    playClip: publishedClip,
    capture: captureUtteranceHook,
    sendBody = sendTranscriptToBody,
    bodyBusyWaitMs = options.bodyBusyWaitMs ?? 45_000,
    bodyBusyPollMs = options.bodyBusyPollMs ?? 1_500,
    bodyTimeoutMs = options.bodyTimeoutMs ?? 240_000,
  } = hooks;
  const auth = resolveAuth();
  const targets = resolveVoiceTargets();
  const session = await open({ ...targets, token: auth.token, selfMute: false });
  // Memoized so the signal teardown, the abort path, and runtime.close() share one close promise:
  // a fetch that settles inside session.close() must never trigger a second close.
  let sessionClosed = null;
  const closeSession = () => (sessionClosed ??= Promise.resolve().then(() => session.close()));
  if (signal?.aborted) {
    await closeSession();
    throw new RoundtripError(E2E_CODES.INTERRUPTED, 'interrupted after the Discord session opened');
  }
  onAcquire?.(closeSession);
  let stack;
  let stackClosed = null;
  const closeStack = () => (stackClosed ??= Promise.resolve().then(() => stack.close()));
  let confirm;
  try {
    const daveReady = await waitDaveReady(session.connection, { timeoutMs: 15_000 });
    log.line(`receive: dave=${daveReady ? 'ready' : 'pending'}`);
    if (signal?.aborted) {
      throw new RoundtripError(E2E_CODES.INTERRUPTED, 'interrupted while waiting for DAVE readiness');
    }
    confirm = await openConfirmChannel({ session, options, signal });
    stack = createStack({ options, log });
    if (signal?.aborted) {
      await closeStack();
      throw new RoundtripError(E2E_CODES.INTERRUPTED, 'interrupted after the model stack opened');
    }
    onAcquire?.(closeStack);
  } catch (error) {
    await closeSession();
    throw error;
  }

  const botId = session.client.user?.id ?? '';
  const recorded = options.recordedInput ?? (options.inputWav ? readRecordedInput(options.inputWav) : null);
  const controller = new AbortController();
  let promptAtMs = 0;
  let closed = false;

  const playClip = publishedClip ?? ((clip) => playAudio(session.connection, clip, { log, timeoutMs: Math.max(120_000, wavDurationMs(clip) + 30_000) }));

  const notify = async (payload) => {
    const text = noticeText(payload);
    log.fail(`notice: ${payload.kind} ${payload.code} ${payload.message}`);
    const cpuTone = async (extra = {}) => ({
      text,
      played: true,
      ...(await playClip(createTestToneWavBuffer())),
      mode: 'discord-test-tone',
      reason: 'gpu-blocked-no-tts',
      ...extra,
    });
    if (isGpuBlockedNotice(payload)) {
      // The block exists so no model is loaded: announce with a generated CPU tone only.
      log.line('notice: gpu-blocked; cpu-only test tone (no tts)');
      return cpuTone();
    }
    const engine = stack.tts.getEngineInfo();
    if (engine.usesGpu === true && stack.guard.getState?.().loaded !== true) {
      // A failure can land before ensureGpu (e.g. a DAVE decrypt block). Ask the guard before
      // touching the GPU engine; a blocked reload means a CPU tone, never a model load.
      let verdict = null;
      try {
        verdict = await stack.guard.ensureCanLoad();
      } catch (error) { // no-excuse-ok: catch - the notice still plays a CPU tone with the raw code.
        log.line(`notice: gpu gate failed code=${codeOf(error)}; cpu-only test tone (no tts)`);
        return cpuTone({ blockedCode: codeOf(error) });
      }
      if (verdict?.allowed !== true) {
        log.line(`notice: engine=${engine.engine} reload blocked code=${verdict?.code ?? 'GPU_BLOCKED'}; cpu-only test tone (no tts)`);
        return cpuTone({ blockedCode: verdict?.code ?? 'GPU_BLOCKED' });
      }
    }
    const ttsPath = noticePaths(stamp);
    try {
      stack.touchTts();
      await stack.tts.synthesize(text, ttsPath);
      return { text, played: true, wavPath: ttsPath, ...(await playClip(readFileSync(ttsPath))), mode: 'discord-tts' };
    } catch (error) { // no-excuse-ok: catch - a missing voice model must not silence the failure notice.
      const tone = createTestToneWavBuffer();
      log.line(`notice: tts unavailable code=${codeOf(error)}; playing test tone`);
      return {
        text,
        played: true,
        ...(await playClip(tone)),
        mode: 'discord-test-tone',
        fallbackCode: codeOf(error),
      };
    }
  };

  return {
    confirm: { channelId: options.confirmChannelId, metadata: confirm.metadata, verdict: confirm.verdict, isolation: 'verified' },
    botId,
    ttsEngine: stack.tts.getEngineInfo(),
    deps: {
      botId,
      captureInput: async () => {
        if (recorded) return recorded;
        return captureLiveInput({
          connection: session.connection,
          userId: targets.ownerId,
          silenceMs: options.silenceMs,
          timeoutMs: options.captureTimeoutMs,
          wavPath: join(OUT_DIR, `roundtrip-capture-${stamp}.wav`),
          log,
          capture: captureUtteranceHook,
          minDurationSec: options.minDurationSec ?? (captureUtteranceHook ? 0 : 1.2),
          minRms: options.minRms ?? (captureUtteranceHook ? 0 : 120),
        });
      },
      ensureGpu: () => stack.guard.ensureCanLoad(),
      activity: () => stack.guard.markActivity(),
      transcribe: async ({ wavPath }) => {
        stack.touchStt();
        return stack.stt.transcribeWav(wavPath);
      },
      postPrompt: async ({ transcript }) => {
        promptAtMs = Date.now();
        const sent = await confirm.channel.send({
          content: confirmPromptText(transcript),
          allowedMentions: { parse: [] },
        });
        log.line(`confirm: prompt posted channel=${options.confirmChannelId} message=${sent.id}`);
        return { posted: true, messageId: sent.id, promptAtMs, promptText: sent.content };
      },
      awaitConfirmation: () => waitForOwnerConfirmation({
        client: session.client,
        confirmChannelId: options.confirmChannelId,
        ownerId: targets.ownerId,
        botId,
        promptAtMs: () => promptAtMs,
        timeoutMs: options.confirmTimeoutMs,
        signal: controller.signal,
        log,
      }),
      sendToBody: ({ text }) => sendWhenBodyIdle({
        text,
        bodySession: options.bodySession,
        agentDir: options.agentDir,
        bodyTimeoutMs,
        signal: controller.signal,
        sendBody,
        waitMs: bodyBusyWaitMs,
        pollMs: bodyBusyPollMs,
        log,
      }),
      synthesizeReply: async ({ text, wavPath }) => {
        stack.touchTts();
        return stack.tts.synthesize(text, wavPath);
      },
      playReply: async ({ wavPath }) => ({
        mode: 'discord',
        verified: true,
        wavPath,
        ...(await playClip(readFileSync(wavPath))),
      }),
      verifyComprehension: typeof options.ownerHeardSummary === 'string' && options.ownerHeardSummary !== ''
        ? async () => ({
            ownerHeardSummary: options.ownerHeardSummary,
            heardSummaryMatchesBodyFinalAnswer: options.ownerHeardMatches === true,
          })
        : undefined,
      notify,
    },
    abort(reason) {
      controller.abort(reason instanceof Error
        ? reason
        : new RoundtripError(E2E_CODES.INTERRUPTED, `interrupted by ${reason}`));
    },
    async close() {
      if (closed) return;
      closed = true;
      // Abort the confirmation wait and drop the connection first: that unblocks a pending
      // capture, so closing the model workers cannot leave the CLI waiting on Discord. Both
      // teardowns run even when one rejects; the first failure is preserved for the caller.
      controller.abort(new RoundtripError(E2E_CODES.INTERRUPTED, 'runtime closed'));
      await closeAll([closeSession, closeStack]);
    },
  };
}
