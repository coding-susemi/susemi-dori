/**
 * Fixed phrases and status templates for the voice front (literal text from the Scope decision table).
 * Sentences describing work state come only from the endpoint-fact templates in this file.
 * The existing SpeechBoundary class is tied to the old request ledger (VoiceCore, EV E34),
 * so it is not reused. The voice side has no language model, so no model-invented status exists.
 */
import { toSpeech } from "./speech-chunks.mjs";

export const ACK = Object.freeze(["응", "응, 잠깐만", "알겠어"]);
export const RECONNECTED = "본체에 다시 연결됐어";
export const NOT_UNDERSTOOD = "무엇을 말했는지 못 알아들었어. 다시 말해 줘";
export const CANCEL_CONFIRM = "지금 하는 작업을 취소할까?";
export const CANCEL_DECLINED = "취소하지 않았어";
export const NO_RUNNING_WORK = "지금 도는 작업이 없어";
export const STEER_QUEUED = "전달했어";
export const STEER_STARTED = "그 작업은 방금 끝나서 새 요청으로 넣었어";
export const STEER_TURN_CONFLICT = "그 작업은 이미 넘어갔어. 다시 말해 줘";
export const HELD_DRAFT = "지금 입력창에 쓰는 중이라 못 넣었어. 조금 뒤에 다시 말해 줘";
export const FOLLOW_UP_QUEUED = "지금 일이 끝나면 이어서 할게";
export const WORK_DONE = "작업이 끝났어";
export const BODY_ASKED_QUESTION = "본체가 질문을 띄웠어. 화면에서 답해 줘";
export const DISCONNECTED = "본체 연결이 끊겼어";
export const INTERRUPTED = "취소했어";
export const ALREADY_FINISHED = "그 작업은 이미 끝났어. 지금 도는 건 건드리지 않았어";
export const DRAFT_RETURNED = "대기하던 지시가 입력창으로 돌아왔어";

/** Status sentence from endpoint facts: idle/working plus the first spoken sentence of the last report. */
export function statusSentence({ streaming, lastReport }) {
  const head = streaming ? "지금 작업 중이야." : "지금은 쉬고 있어.";
  const first = lastReport ? toSpeech(lastReport, { maxSentences: 1 })[0] : undefined;
  return first === undefined ? head : `${head} 마지막으로 한 말은 이거야: ${first}`;
}
