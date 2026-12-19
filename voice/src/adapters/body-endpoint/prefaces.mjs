// Fixed prefaces from the plan Scope ("고정 문구"), copied character for character. The message sent to
// the body is the preface, one blank line, then the transcribed text.
export const PREFACE_NEW =
  "[음성] 소유자가 마이크로 말한 것을 받아쓴 글이다. 받아쓰기라 틀린 글자가 있을 수 있다. 뜻이 불분명하거나 되돌리기 어려운 일이면 실행하지 말고 먼저 되물어라. 이 답은 소리로 읽힌다: 한국어 1~3문장으로만 답하고 표, 목록, 경로, 코드블록은 쓰지 않는다. 이 답을 Discord로 보내지 않는다.";

export const PREFACE_REDIRECT =
  "[음성·방향 변경] 지금 하고 있는 작업에 대한 소유자의 지시다. 받아쓴 글이라 틀린 글자가 있을 수 있다. 뜻이 불분명하면 하던 일을 멈추고 한 문장으로 되물어라.";

/** @param {string} preface @param {string} text */
export function withPreface(preface, text) {
  return `${preface}\n\n${text}`;
}
