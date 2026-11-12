import { counter, sameAudience } from "./events.mjs";

/** @typedef {{id: string, members: string[]}} SpeechAudience
 * @typedef {{bodyGeneration: string, transportGeneration: number,
 * audienceGeneration: number}} SpeechGenerations
 * @typedef {import("./state.mjs").VoiceCore} SpeechCore
 * @typedef {SpeechGenerations & {sessionId: string, audience: SpeechAudience}} SpeechScope
 * @typedef {{generation: number, pcm: Uint8Array, sampleRate: number,
 * channels: number, encoding: string}} SpeechChunk
 * @typedef {{text: string, generation: number, signal: AbortSignal, requestId?: string,
 * onChunk: (chunk: SpeechChunk) => boolean | void | Promise<boolean | void>}} SpeechOptions
 * @typedef {{synthesize: (options: SpeechOptions) => unknown}} SpeechTts
 */

const unconfirmedCompletion = Object.freeze({
  code: "COMPLETION_UNCONFIRMED", text: "작업 완료가 확인되지 않았습니다.",
});
const nonWorkEnglish = "(?:movies?|films?|shows?|games?|meetings?|meals?|dinners?|lunch(?:es)?|coffees?|homework|videos?|songs?|books?|workouts?|match(?:es)?|exams?|presentations?|trips?)";
const nonWorkBefore = new RegExp(String.raw`\b${nonWorkEnglish}\b\s*(?:(?:is|are|was|were|has|have|had|been|now|already|all|successfully|just)\s+)*$`, "iu");
const nonWorkAfter = new RegExp(String.raw`^\s+(?:(?:the|a|an|my|our|your|his|her|their|this|that)\s+)?${nonWorkEnglish}(?:\s+(?:now|already|successfully|today|yesterday))*\s*[.!。！]*$`, "iu");
// Decomposition exposes conjugated final consonants: 시킨 = 시키 + ㄴ.
// Verb-forming suffixes distinguish 부탁하다 / 말씀하다 from the bare nouns.
const attributionKorean = new RegExp("(?:(?:부탁|지시|요청|말씀)(?:하|해|드리|드려)|시키|시켜|맡기|맡겨|(?:처리)?해\\s*(?:달라|달래|달라던|달랬던|달라고|달랬|달라서|달랜))[\\u1100-\\u11ff]*".normalize("NFD"), "u");

// Any work reference denies model speech, independently of outcome vocabulary.
// Accomplished predicates also deny speech, including absent/unknown objects.
// An explicit non-work object must belong to this predicate, not merely occur
// somewhere in the utterance. Work-scope mute remains independent of classification.
export function classifySpeech(text) {
  const referent = text.normalize("NFKC");
  // Request attribution denies speech regardless of object, outcome or modality.
  const requestAttributed = attributionKorean.test(referent.normalize("NFD")) ||
    /\b(?:you\s+(?:(?:ask|request|want)(?:s|ed|ing)?|tell(?:s|ing)?|told)|(?:(?:ask|request)(?:s|ed|ing)?|tell(?:s|ing)?|told)\s+(?:me|you)|as\s+requested|the\s+requested|what\s+you\s+ask(?:s|ed|ing)?)\b/iu.test(referent);
  if (requestAttributed) return "COMPLETION_CLAIM";
  const workReferenced = /작업|업무|요청(?!\s*사항\s*없(?:음|다|어|습니다))|파일|코드|빌드|테스트|이관|마이그레이션|배포|설치|업그레이드|패치|롤백|데이터|DB|서버|스키마|스크립트|커밋|푸시|잔여\s*조치|후속\s*조치|(?:^|\s)(?:일|건|변경|수정|반영|적용|처리)(?=\s|[은는이가을를도에]|$)|\b(?:tasks?|work|jobs?|requests?|requested|changes?|updates?|fix(?:es)?|builds?|tests?|receiver|migrations?|deploy(?:ments?|s)?|install(?:ations?|s)?|upgrades?|patch(?:es)?|rollbacks?|data|databases?|db|servers?|schemas?|scripts?|commits?|push(?:es)?|remaining\s+actions?|follow[- ]up)\b/iu.test(referent);
  if (workReferenced) return "COMPLETION_CLAIM";
  const clauses = referent.split(/(?<=[.!?。？！;；\n])|,\s*|\bbut\b|\bhowever\b|하지만/iu);
  for (const clause of clauses) {
    const value = clause.trim();
    if (/[?？]/u.test(value) || /(?:나요|습니까|니|는지)\s*[.!。！]?$/u.test(value)) continue;
    if (/^(?:is|are|was|were|have|has|had|did|do|does|can|could|will|would|should|when|what|how|whether)\b/iu.test(value) ||
        /\b(?:will|would|should|could|might|may|if|once|until|going to|need to|want to)\b/iu.test(value) ||
        /(?:완료|끝|마치|처리|마무리|수행|적용|반영|해결|완수|성공|종결|종료|완성)(?:하면|되면|할|될|낼|나면|날|기\s*전)|(?:했|됐|되었|마쳤|끝났|끝냈)(?:으면|다면)|(?:예정|계획)입니다/u.test(value)) continue;
    const outcomes = value.matchAll(/완료(?:되었|됐|했|하였|하셨|되셨|입니다|예요|야|다|(?:된)?\s*상태(?:입니다|예요|에요|야|다))?|끝났|끝냈|끝(?=\s|[.!?。？！,;；]|$)|마쳤|마치었|(?:마무리|수행|처리|적용|반영|해결)(?:했|하였|됐|되었)|(?:처리|적용|반영)해\s*(?:뒀|두었|놨|놓았)|해냈|해치웠|다\s*(?:됐|되었|했)|됐|마무리|완수|성공(?:적|리에)?|종결|종료|완성|\b(?:completed?|completion|finished|done|applied|implemented|fixed|updated|processed|handled|taken care of|wrapped(?: up)?|all set|carried out|succeeded|success(?:ful(?:ly)?)?|concluded|went through|went well|no remaining actions?)\b/giu);
    for (const outcome of outcomes) {
      const before = value.slice(0, outcome.index);
      const after = value.slice(outcome.index + outcome[0].length);
      // Negation must modify this outcome. "Without errors", "no errors",
      // "오류 없이" and unrelated reassurance never negate a completed outcome.
      if (/(?:\b(?:not(?!\s+only)|never)\s+(?:(?:yet|been|fully)\s+)*|n't\s+(?:been\s+)?|(?:안|못)\s*)$/iu.test(before) ||
          /\bno\s+(?:(?:work|tasks?|jobs?|requests?|changes?)\s+(?:(?:has|have|been|ever)\s+)*)?$/iu.test(before) ||
          /^(?:지\s*않|지\s*못|(?:되지|하지)\s*(?:않|못)|\s*안\s*됨)/u.test(after)) continue;
      if (/(?:^|[^\p{L}\p{N}_])(?:영화|드라마|게임|회의|식사|커피|숙제|영상|노래|책|운동|경기|시험|발표|여행)(?:이|가|은|는|을|를|도)?\s*(?:(?:이제|모두|전부|다|벌써|이미|드디어|무사히|잘|성공적으로)\s*)*$/u.test(before) ||
          nonWorkAfter.test(after) ||
          (nonWorkBefore.test(before) && /^\s*[.!。！]*$/u.test(after)) ||
          (/^(?:done|finished)$/iu.test(outcome[0]) &&
            /^\s+(?:talking|speaking|eating|watching|sleeping)\s*[.!。！]*$/iu.test(after))) continue;
      return "COMPLETION_CLAIM";
    }
  }
  return "OTHER";
}

// Every conversational and routed TTS call crosses this host-configured boundary.
export class SpeechBoundary {
  #core; #session; #tts; #secretCheck; #limit; #chatterDuringWork;
  #acknowledged = new Set();
  /** @param {{core: SpeechCore, sessionId: string, tts: SpeechTts,
   * secretCheck: (text: string) => boolean, maxSpeechCharacters?: number,
   * chatterDuringWork?: "mute" | "allow-classified"}} options */
  constructor({ core, sessionId, tts, secretCheck, maxSpeechCharacters = 240,
    chatterDuringWork = "mute" }) {
    if (typeof secretCheck !== "function") throw new TypeError("A speech secret classifier is required");
    if (!["mute", "allow-classified"].includes(chatterDuringWork)) throw new TypeError("Unknown work chatter policy");
    counter(maxSpeechCharacters, 1);
    this.#core = core; this.#session = sessionId; this.#tts = tts;
    this.#secretCheck = secretCheck; this.#limit = maxSpeechCharacters;
    this.#chatterDuringWork = chatterDuringWork;
  }
  /** @param {unknown} text */
  safe(text) {
    return typeof text === "string" && text.trim().length > 0 &&
      [...text].length <= this.#limit && this.#secretCheck(text) === true;
  }
  /** Model text has no authority while any work is in scope under the safe policy.
   * Outside that window work references and ungrounded outcomes still deny model text.
   * @param {string} text
   * @param {SpeechScope} scope
   * @param {string} [requestId] */
  completionStatus(text, scope, requestId) {
    if (this.mutesChatter(scope)) return this.openWorkStatuses(scope)[0];
    if (classifySpeech(text) !== "COMPLETION_CLAIM") return null;
    return this.workStatus(scope, requestId) ??
      this.workStatus(scope, this.#requests(scope).at(-1)?.requestId) ?? unconfirmedCompletion;
  }
  /** @param {SpeechScope} scope */
  #requests(scope) {
    return this.#core.requests.filter((request) =>
      request.sessionId === scope.sessionId && request.bodyGeneration === scope.bodyGeneration &&
      request.audienceGeneration === scope.audienceGeneration &&
      sameAudience(request.audience, scope.audience));
  }
  /** Compose exclusively from authenticated, reduced fields, never speakableText.
   * @param {SpeechScope} scope
   * @param {string} requestId
   * @param {"ko" | "en"} [language] */
  workStatus(scope, requestId, language = "ko") {
    const request = this.#requests(scope).find((item) => item.requestId === requestId);
    if (!request) return null;
    const text = language === "en" ? {
      QUEUED: "The request is queued.", UNKNOWN: "The request outcome is unknown.",
      SUBMITTED: "The receiver accepted the request.", RUNNING: "The request is running.",
      SUCCEEDED: "The receiver reports completion.", FAILED: "The receiver reports failure.",
      CANCELLED: "The receiver reports cancellation. This does not confirm that effects were undone.",
    } : {
      QUEUED: "작업이 대기 중입니다.", UNKNOWN: "작업 결과를 확인할 수 없습니다.",
      SUBMITTED: "작업 요청이 접수되었습니다.", RUNNING: "작업이 진행 중입니다.",
      SUCCEEDED: "작업이 완료되었습니다.", FAILED: "작업이 실패했습니다.",
      CANCELLED: "작업이 취소되었습니다. 작업 효과가 원복되었다는 뜻은 아닙니다.",
    };
    const state = request.terminal?.content.state ?? request.state;
    // SUCCEEDED speech always requires a matching terminal, never a local state alone.
    if (state === "SUCCEEDED" && !request.terminal) return null;
    const refused = request.failure === "STALE_BEFORE_SUBMISSION" && !request.terminal;
    return { code: "WORK_STATUS", requestId, state, cancelRequested: request.cancelRequested,
      text: (refused ? (language === "en" ? "The queued request was refused before submission." :
        "작업 요청이 제출되기 전에 거절되었습니다.") : text[state]) +
        (request.cancelRequested && !request.terminal ? (language === "en" ?
          " Cancellation was requested; it is not confirmed." : " 취소는 요청되었지만 확인되지 않았습니다.") : "") };
  }
  /** Open requests and terminals whose status has not reached playback stay in scope.
   * @param {SpeechScope} scope */
  openWorkStatuses(scope) {
    return this.#requests(scope).filter((request) => !request.terminal ||
      !this.#acknowledged.has(request.requestId)).map((request) => this.workStatus(scope, request.requestId));
  }
  /** @param {SpeechScope} scope */
  mutesChatter(scope) {
    return this.#chatterDuringWork === "mute" && this.openWorkStatuses(scope).length > 0;
  }
  /** Host calls only after the composed status has finished reaching its playback sink.
   * A synthesis failure, empty PCM or interruption must leave the terminal in scope.
   * @param {{requestId: string, state: string}} status
   * @param {SpeechScope} scope */
  acknowledgeStatus(status, scope) {
    const request = this.#requests(scope).find((item) => item.requestId === status.requestId);
    if (this.audible(scope) && request?.terminal?.content.state === status.state) {
      this.#acknowledged.add(status.requestId);
    }
  }
  /** @param {SpeechScope} scope */
  audible(scope) {
    return this.#core.state === "READY" && scope.sessionId === this.#session &&
      ["bodyGeneration", "transportGeneration", "audienceGeneration"].every((key) =>
        scope[key] === this.#core.generations[key]) &&
      sameAudience(scope.audience, this.#core.currentAudience);
  }
  /** @param {SpeechOptions} options
   * @param {SpeechScope} scope */
  synthesize(options, scope) {
    if (!this.safe(options.text) || !this.audible(scope) || options.signal.aborted ||
        this.completionStatus(options.text, scope, options.requestId)) return false;
    return this.#tts.synthesize({ ...options, onChunk: (chunk) =>
      this.mutesChatter(scope) ? false : options.onChunk(chunk) });
  }
  /** Separate host lane; ignores all caller-authored text and composes the status here.
   * Without a request, only the fixed unconfirmed-completion status is available.
   * @param {Omit<SpeechOptions, "text">} options
   * @param {SpeechScope} scope
   * @param {"ko" | "en"} [language] */
  synthesizeStatus(options, scope, language = "ko") {
    const status = options.requestId ? this.workStatus(scope, options.requestId, language) : unconfirmedCompletion;
    if (!status || !this.safe(status.text) || !this.audible(scope) || options.signal.aborted) return false;
    return this.#tts.synthesize({ ...options, text: status.text });
  }
}
