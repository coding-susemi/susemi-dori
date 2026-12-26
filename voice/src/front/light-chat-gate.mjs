// Conservative deterministic fast-path guard for voice-to-body forwarding.
// Only trivially empty, pure-acknowledgment, pure-thanks, pure-greeting, or pure-filler
// utterances with zero action/work/relay triggers are handled locally; everything else
// fails open to the body so short real commands ("ㄱ", "켜줘", "픽스해", etc.) are never blocked.

const TECHNICAL_OR_NUMERIC_RE = /[\d{}[\]<>\\/:;=@#$%^&*+_`|]/u;
const QUESTION_RE = /[?？]/u;
const SEPARATOR_RE = /[.,!~…·\-–—'"()\u3001\u3002\uff01\uff0c\uff0e]+/gu;
const PURE_LAUGH_RE = /^[ㅋㅎㅠㅜ]+$/u;

// Belt-and-suspenders safety override: any action, work, state, memory, or body-relay trigger
// always forwards to the body even if combined with an acknowledgment token.
const ACTION_OR_RELAY_RE = /(?:전달|확인|올려|올리|실행|보내|끝났|끝내|켜줘|켜|꺼줘|꺼|픽스|고쳐|수정|진행|취소|중지|중단|멈춰|보여|알려|본체|디코|디스코드|작업|레인|상태|보고|리포트|기억|메모|저장|커밋|푸시|테스트|빌드|배포|검색|찾아|읽어|열어|닫아|삭제|지워|만들|추가|변경|바꿔|연결|재연결|소통|물어|질문|해줘|해\s*줘|하자|할게|해봐|봐줘|유튜브|파일|로그|서버|프로세스|시작|종료|다시|ㄱ)/iu;

const WAKE_NAMES = new Set(["이음", "이음아", "이음이", "이응", "이응아", "이응이"]);

const PURE_ACK_TOKENS = new Set([
  "응", "어", "어어", "예", "네", "네네", "그래", "그래그래", "그치", "그렇지", "그렇구나",
  "맞아", "맞아맞아", "맞네", "알겠어", "알겠어요", "알겠습니다", "알았어", "알았어요", "알았지",
  "오케이", "오키", "오키도키", "ㅇㅋ", "ㅇㅇ", "ㄴㄴ", "굿", "굿굿", "나이스",
  "좋아", "좋아요", "좋네", "좋았어", "완벽", "최고", "멋져", "괜찮아", "괜찮아요",
  "잠깐", "잠깐만", "잠시만", "잘했어", "잘했어요",
  "ok", "okay", "okey", "oki", "okie", "good", "nice", "cool", "great",
  "yep", "yup", "yeah", "yes", "nope", "nah", "gotcha", "roger",
]);

const PURE_THANKS_TOKENS = new Set([
  "고마워", "고마워요", "고맙다", "고맙습니다", "감사", "감사해", "감사해요", "감사합니다",
  "땡큐", "수고", "수고해", "수고했어", "수고했어요", "별말씀을", "천만에",
  "thanks", "thx", "ty",
]);

const PURE_GREETING_TOKENS = new Set([
  "안녕", "안녕하세요", "하이", "반가워", "반가워요", "hello", "hi", "hey",
]);

const PURE_FILLER_TOKENS = new Set([
  "아", "아아", "아하", "오", "오오", "오호", "음", "으음", "음음", "흠",
  "하하", "하하하", "헤헤", "호호", "히히", "크크", "우와", "와", "헐", "대박", "에이", "아이고", "어이쿠",
  "haha", "hahaha", "hehe", "lol", "lmao", "hmm", "uh", "um", "uhh", "umm", "ah", "oh", "wow",
]);

const EXACT_LOCAL_PHRASES = new Map([
  ["thank you", "pure_thanks"],
  ["thanks a lot", "pure_thanks"],
  ["잘 알겠어", "pure_acknowledgment"],
  ["잘 알겠어요", "pure_acknowledgment"],
  ["잘 알겠습니다", "pure_acknowledgment"],
]);

const MAX_LOCAL_TOKENS = 4;
const MAX_LOCAL_CHARS = 24;

/**
 * Classifies whether a voice utterance / body-ask payload is trivially empty/punctuation-only or a
 * pure acknowledgment/filler/thanks/greeting that should stay local without forwarding to dori-body.
 * Note: RPC/tool transport schemas (`body-mcp`, `body-tools`) intentionally reject blank strings
 * before this gate (`-32602` / `BODY_TOOLS_BAD_ARGUMENT`), and `live-handoff` keeps empty
 * `delegation.created` text as the STT transcript-binding trigger (applying this gate to the bound
 * utterance instead).
 *
 * @param {unknown} text
 * @returns {{ handledLocally: boolean, reason: string }}
 */
export function evaluateLightChatGate(text) {
  if (typeof text !== "string") {
    return { handledLocally: true, reason: "empty_or_punctuation" };
  }
  const raw = text.normalize("NFC").trim();
  if (raw === "") {
    return { handledLocally: true, reason: "empty_or_punctuation" };
  }
  if (TECHNICAL_OR_NUMERIC_RE.test(raw)) {
    return { handledLocally: false, reason: "technical_or_numeric" };
  }
  const stripped = raw.replace(SEPARATOR_RE, "").replace(QUESTION_RE, "").replace(/\s+/gu, "");
  if (stripped === "") {
    return { handledLocally: true, reason: "empty_or_punctuation" };
  }
  if (QUESTION_RE.test(raw)) {
    return { handledLocally: false, reason: "question" };
  }
  if (ACTION_OR_RELAY_RE.test(raw)) {
    return { handledLocally: false, reason: "action_trigger" };
  }

  const normalized = raw
    .replace(SEPARATOR_RE, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .toLowerCase();
  if (normalized === "") {
    return { handledLocally: true, reason: "empty_or_punctuation" };
  }
  if (normalized.length > MAX_LOCAL_CHARS) {
    return { handledLocally: false, reason: "too_long" };
  }

  const tokens = normalized.split(" ");
  if (tokens.length > MAX_LOCAL_TOKENS) {
    return { handledLocally: false, reason: "too_long" };
  }

  let bodyTokens = tokens;
  if (WAKE_NAMES.has(tokens[0])) {
    if (tokens.length === 1) {
      return { handledLocally: true, reason: "pure_filler" };
    }
    bodyTokens = tokens.slice(1);
  }

  const bodyText = bodyTokens.join(" ");
  const phraseReason = EXACT_LOCAL_PHRASES.get(bodyText);
  if (phraseReason !== undefined) {
    return { handledLocally: true, reason: phraseReason };
  }

  let hasThanks = false;
  let hasAck = false;
  let hasGreeting = false;
  for (const token of bodyTokens) {
    if (PURE_THANKS_TOKENS.has(token)) {
      hasThanks = true;
    } else if (PURE_ACK_TOKENS.has(token)) {
      hasAck = true;
    } else if (PURE_GREETING_TOKENS.has(token)) {
      hasGreeting = true;
    } else if (!PURE_FILLER_TOKENS.has(token) && !PURE_LAUGH_RE.test(token)) {
      return { handledLocally: false, reason: "non_allowlisted_token" };
    }
  }

  const reason = hasThanks
    ? "pure_thanks"
    : hasAck
      ? "pure_acknowledgment"
      : hasGreeting
        ? "pure_greeting"
        : "pure_filler";
  return { handledLocally: true, reason };
}

/** True when the deterministic fast-path guard should keep this utterance local. */
export function isLightChatLocalText(text) {
  return evaluateLightChatGate(text).handledLocally;
}
