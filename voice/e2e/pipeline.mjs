// The roundtrip as measured stages: input -> GPU gate -> STT -> confirmation prompt -> owner
// confirmation -> PiOMO body -> TTS -> playback. Every side effect is injected, so the unmanned
// harness replaces Discord, the body, and the GPU with recording fakes and the production wiring
// lives in runtime.mjs. Only `확인`/`수정:` reaches the body; `취소` never opens a body turn.
import { judgeConfirmation } from './confirm-gate.mjs';
import { E2E_CODES, RoundtripError, codeOf, messageOf } from './errors.mjs';

const PENDING_COMPREHENSION = Object.freeze({
  ownerHeardSummary: null,
  heardSummaryMatchesBodyFinalAnswer: null,
  status: 'PENDING_OWNER_LIVE_SPEECH',
});

function normalizeText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

export function createRoundtripResult(options) {
  return {
    status: 'FAILED',
    code: null,
    message: null,
    confirmChannelId: options.confirmChannelId,
    confirmMode: options.confirmMode,
    receive: null,
    gpu: null,
    transcript: null,
    prompt: null,
    confirmation: null,
    forwardedText: null,
    bodySessionNewRequests: 0,
    body: null,
    answer: null,
    reply: null,
    playback: null,
    notice: null,
    comprehension: { ...PENDING_COMPREHENSION },
  };
}

async function notifySafely(deps, payload) {
  try {
    return { ...payload, ...(await deps.notify(payload)) };
  } catch (error) { // no-excuse-ok: catch - a failure notice must never replace the failure it reports.
    return { ...payload, played: false, error: { code: codeOf(error), message: messageOf(error) } };
  }
}

export async function runRoundtrip({ options, deps, timeline }) {
  const result = createRoundtripResult(options);
  const fail = async (code, message) => {
    result.status = 'FAILED';
    result.code = code;
    result.message = message;
    // A signal teardown has already closed the voice path; a notice would only fail loudly.
    if (code !== E2E_CODES.INTERRUPTED) {
      result.notice = await notifySafely(deps, { kind: 'failure', code, message });
    }
    return result;
  };

  try {
    result.receive = await timeline.measure('receive', () => deps.captureInput());
    result.gpu = await timeline.measure('gpu-guard', () => deps.ensureGpu());
    if (result.gpu?.allowed !== true) {
      result.status = 'GPU_BLOCKED';
      result.code = result.gpu?.code ?? 'GPU_BLOCKED';
      result.message = result.gpu?.notice ?? result.gpu?.reason ?? 'GPU reload is blocked';
      result.notice = await notifySafely(deps, {
        kind: 'gpu-blocked',
        code: result.code,
        message: result.message,
        notice: result.gpu?.notice ?? null,
      });
      return result;
    }
    await deps.activity?.();

    const transcription = await timeline.measure('stt', () => deps.transcribe({ wavPath: result.receive.wavPath }));
    result.transcript = normalizeText(transcription?.text);
    if (result.transcript === '') return await fail(E2E_CODES.TRANSCRIPT_EMPTY, 'STT returned an empty transcript');
    await deps.activity?.();

    result.prompt = await timeline.measure('confirm-prompt', () => deps.postPrompt({ transcript: result.transcript }));
    await deps.activity?.();

    const reply = await timeline.measure('owner-confirm', () => deps.awaitConfirmation());
    const decision = judgeConfirmation(reply, deps.botId);
    result.confirmation = {
      kind: decision.kind,
      rawContent: reply?.content ?? '',
      correctedText: decision.correctedText ?? null,
      messageId: reply?.id ?? null,
      channelId: reply?.channelId ?? null,
    };
    switch (decision.kind) {
      case 'reject':
        return await fail(decision.code, `owner confirmation rejected: ${decision.code}`);
      case 'unknown':
        return await fail(E2E_CODES.CONFIRM_UNRECOGNIZED, 'owner confirmation is not 확인, 수정: <정정문>, or 취소');
      case 'cancel':
        result.status = 'OWNER_CANCELLED';
        return result;
      case 'correct':
        result.forwardedText = decision.correctedText;
        break;
      case 'confirm':
        result.forwardedText = result.transcript;
        break;
      default:
        throw new RoundtripError(E2E_CODES.E2E_UNEXPECTED, `unreachable confirmation kind: ${String(decision.kind)}`);
    }
    result.bodySessionNewRequests = 1;
    await deps.activity?.();
    result.body = await timeline.measure('body', () => deps.sendToBody({ text: result.forwardedText }));
    result.answer = normalizeText(result.body?.answer);
    if (result.answer === '') return await fail(E2E_CODES.REPLY_EMPTY, 'the body returned an empty final answer');
    await deps.activity?.();

    result.reply = await timeline.measure('tts', () => deps.synthesizeReply({ text: result.answer, wavPath: options.replyWavPath }));
    await deps.activity?.();
    result.playback = await timeline.measure('playback', () => deps.playReply({ wavPath: result.reply.wavPath }));
    if (options.confirmMode === 'qa-auto-confirm') {
      // The explicit offline benchmark path; owner comprehension is not part of Todo 8's timing.
      result.status = 'OK';
      return result;
    }
    const comprehension = deps.verifyComprehension
      ? await deps.verifyComprehension({ answer: result.answer, playback: result.playback })
      : null;
    const heardSummary = typeof comprehension?.ownerHeardSummary === 'string'
      ? comprehension.ownerHeardSummary.trim()
      : '';
    if (comprehension?.heardSummaryMatchesBodyFinalAnswer === true && heardSummary !== '') {
      result.comprehension = {
        ownerHeardSummary: heardSummary,
        heardSummaryMatchesBodyFinalAnswer: true,
        status: 'VERIFIED',
      };
      result.status = 'OK';
      return result;
    }
    result.comprehension = {
      ownerHeardSummary: heardSummary === '' ? null : heardSummary,
      heardSummaryMatchesBodyFinalAnswer: comprehension?.heardSummaryMatchesBodyFinalAnswer ?? null,
      status: comprehension?.heardSummaryMatchesBodyFinalAnswer === false ? 'AUDIO_UNINTELLIGIBLE' : 'PENDING_OWNER_LIVE_SPEECH',
    };
    if (comprehension?.heardSummaryMatchesBodyFinalAnswer === false) {
      return await fail(E2E_CODES.AUDIO_UNINTELLIGIBLE, 'the owner heard a different answer than the body final answer');
    }
    // Playback finished, but the owner has not confirmed hearing the answer: never a pass.
    result.status = E2E_CODES.PENDING_OWNER_LIVE_SPEECH;
    result.code = E2E_CODES.PENDING_OWNER_LIVE_SPEECH;
    result.message = 'playback finished; owner hearing confirmation is still pending';
    return result;
  } catch (error) { // no-excuse-ok: catch - CLI boundary: every stage failure becomes a code, a notice, and exit 1.
    return await fail(codeOf(error), messageOf(error));
  }
}
