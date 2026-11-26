// Production wiring for `--confirm-mode qa-auto-confirm`: real STT, real PiOMO body, real
// Fish-Speech, real GPU guard, and deliberately no Discord. The confirmation is the scripted
// `확인` event; the prompt is built but never posted, so unmanned QA cannot reach a live channel.
import { writeFileSync } from 'node:fs';
import { sendTranscriptToBody } from '../bridge/index.mjs';
import { createTestToneWavBuffer } from '../discord/send.mjs';
import { confirmPromptText, createScriptedConfirmation } from './confirm-gate.mjs';
import { E2E_CODES, RoundtripError, codeOf } from './errors.mjs';
import { readRecordedInput } from './input-wav.mjs';
import { createModelStack, isGpuBlockedNotice, noticePaths, noticeText, verifyClipDecodable } from './runtime.mjs';

export async function createOfflineRuntime({ options, log, stamp, signal, onAcquire, hooks = {} }) {
  const { stack: createStack = createModelStack, verifyClip = verifyClipDecodable } = hooks;
  const stack = createStack({ options, log });
  if (signal?.aborted) {
    await stack.close();
    throw new RoundtripError(E2E_CODES.INTERRUPTED, 'interrupted while the offline runtime was created');
  }
  onAcquire?.(() => stack.close());
  const scripted = createScriptedConfirmation();
  const recorded = options.recordedInput ?? readRecordedInput(options.inputWav);
  const botId = 'qa-auto-confirm';
  let closed = false;

  const notify = async (payload) => {
    const text = noticeText(payload);
    log.fail(`notice: ${payload.kind} ${payload.code} ${payload.message}`);
    const cpuTone = async (extra = {}) => {
      const tonePath = noticePaths(stamp, 'tone.wav');
      writeFileSync(tonePath, createTestToneWavBuffer());
      return {
        text,
        played: false,
        wavPath: tonePath,
        ...(await verifyClip(tonePath)),
        mode: 'offline-test-tone',
        reason: 'gpu-blocked-no-tts',
        ...extra,
      };
    };
    if (isGpuBlockedNotice(payload)) {
      // The block exists so no model is loaded: announce with a written CPU tone only.
      log.line('notice: gpu-blocked; cpu-only test tone (no tts)');
      return cpuTone();
    }
    const engine = stack.tts.getEngineInfo();
    if (engine.usesGpu === true && stack.guard.getState?.().loaded !== true) {
      // A failure can land before ensureGpu; gate the reload and keep the CPU tone on a block.
      let verdict = null;
      try {
        verdict = await stack.guard.ensureCanLoad();
      } catch (error) { // no-excuse-ok: catch - the notice still writes a CPU tone with the raw code.
        log.line(`notice: gpu gate failed code=${codeOf(error)}; test tone written`);
        return cpuTone({ blockedCode: codeOf(error) });
      }
      if (verdict?.allowed !== true) {
        log.line(`notice: engine=${engine.engine} reload blocked code=${verdict?.code ?? 'GPU_BLOCKED'}; test tone written`);
        return cpuTone({ blockedCode: verdict?.code ?? 'GPU_BLOCKED' });
      }
    }
    const ttsPath = noticePaths(stamp);
    try {
      stack.touchTts();
      await stack.tts.synthesize(text, ttsPath);
      return { text, played: false, wavPath: ttsPath, ...(await verifyClip(ttsPath)), mode: 'offline-tts' };
    } catch (error) { // no-excuse-ok: catch - the notice must survive a missing or unloadable voice model.
      const tonePath = noticePaths(stamp, 'tone.wav');
      writeFileSync(tonePath, createTestToneWavBuffer());
      log.line(`notice: tts unavailable code=${codeOf(error)}; test tone written path=${tonePath}`);
      return {
        text,
        played: false,
        wavPath: tonePath,
        ...(await verifyClip(tonePath)),
        mode: 'offline-test-tone',
        fallbackCode: codeOf(error),
      };
    }
  };

  return {
    confirm: { channelId: options.confirmChannelId, metadata: null, verdict: null, isolation: 'static-only' },
    botId,
    ttsEngine: stack.tts.getEngineInfo(),
    deps: {
      botId,
      captureInput: async () => recorded,
      ensureGpu: () => stack.guard.ensureCanLoad(),
      activity: () => stack.guard.markActivity(),
      transcribe: async ({ wavPath }) => {
        stack.touchStt();
        return stack.stt.transcribeWav(wavPath);
      },
      postPrompt: async ({ transcript }) => {
        log.line('confirm: prompt not posted (qa-auto-confirm never touches Discord)');
        return {
          posted: false,
          messageId: null,
          promptText: confirmPromptText(transcript),
          skippedReason: 'qa-auto-confirm',
        };
      },
      awaitConfirmation: () => scripted.next(),
      sendToBody: ({ text }) => sendTranscriptToBody({
        transcript: text,
        bodySession: options.bodySession,
        ...(options.agentDir ? { agentDir: options.agentDir } : {}),
      }),
      synthesizeReply: async ({ text, wavPath }) => {
        stack.touchTts();
        return stack.tts.synthesize(text, wavPath);
      },
      playReply: async ({ wavPath }) => ({ wavPath, ...(await verifyClip(wavPath)) }),
      notify,
    },
    async close() {
      if (closed) return;
      closed = true;
      await stack.close();
    },
  };
}
