/**
 * Pure speech helpers for the voice front: turn a body reply into sentences to read aloud.
 * Filters and truncates only; never summarizes or rewrites.
 * Sentences describing work state come only from the endpoint-fact templates in phrases.mjs.
 * The existing SpeechBoundary class is tied to the old request ledger (VoiceCore, EV E34),
 * so it is not reused here. The voice side has no language model, so no model-invented
 * status sentence can exist.
 */

const MORE = "나머지는 화면에서 봐 줘";
const SCREEN = "자세한 건 화면에 적어 뒀어";
const SECRET = "비밀값처럼 보이는 내용은 읽지 않았어";

const isDigit = (ch) => ch !== undefined && ch >= "0" && ch <= "9";

/** Split on . ? ! 。 and newlines; a dot between digits does not split. Empty pieces are dropped. */
export function splitSentences(text) {
  if (typeof text !== "string") return [];
  const out = [];
  let cur = "";
  const flush = () => {
    const piece = cur.trim();
    if (piece !== "") out.push(piece);
    cur = "";
  };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\n" || ch === "\r") {
      flush();
    } else if (ch === "。" || ch === "?" || ch === "!" || ch === ".") {
      cur += ch;
      const insideNumber = ch === "." && isDigit(text[i - 1]) && isDigit(text[i + 1]);
      const nextIsPunct = "。?!.".includes(text[i + 1] ?? "") && text[i + 1] !== undefined;
      if (!insideNumber && !nextIsPunct) flush();
    } else {
      cur += ch;
    }
  }
  flush();
  return out;
}

const isUrl = (t) => /^https?:\/\//i.test(t);
const isPath = (t) => /^[A-Za-z]:[\\/]/.test(t) || t.startsWith("~/") || (t.match(/\//g) ?? []).length >= 2;

/** Remove code, urls, paths and table rows; strip list/heading/bold markers but keep their text. */
export function speakable(text) {
  if (typeof text !== "string") return { text: "", removed: false };
  let removed = false;
  const drop = (re) => (s) => s.replace(re, () => ((removed = true), ""));
  let s = text.replace(/```[\s\S]*?(?:```|$)/g, () => ((removed = true), ""));
  s = drop(/`[^`\n]*`/g)(s);
  const lines = [];
  for (const line of s.split(/\r?\n/)) {
    if (/^\s*상황판\s*:/u.test(line)) {
      removed = true;
      continue;
    }
    if (line.trimStart().startsWith("|")) {
      removed = true;
      continue;
    }
    const cleaned = line
      .replace(/^\s*(?:[-*]|\d+\.)\s+/, "")
      .replace(/^\s*#+\s*/, "")
      .replace(/\*\*/g, "")
      .replace(/\S+/g, (tok) => (isUrl(tok) || isPath(tok) ? ((removed = true), "") : tok))
      .replace(/ {2,}/g, " ")
      .trim();
    lines.push(cleaned);
  }
  return { text: lines.join("\n").replace(/\n{2,}/g, "\n").trim(), removed };
}

const PREFIX = /(?:^|[\s"'(\[<])(?:sk-|ghp_|xox|AKIA)/;
const LONG_RUN = /[A-Za-z0-9+/=]{32,}/;
const KEYWORD = /(?:password|token|secret|비밀번호)\s*[:=]\s*\S+/i;

/** True when the sentence looks like it carries a secret value; such sentences are never read. */
export function secretLike(sentence) {
  return PREFIX.test(sentence) || LONG_RUN.test(sentence) || KEYWORD.test(sentence);
}

/** speakable -> splitSentences -> drop secret-like -> first maxSentences, plus fixed notices. */
export function toSpeech(text, { maxSentences = 3, screenAvailable = true } = {}) {
  if (!Number.isInteger(maxSentences) || maxSentences < 1) {
    throw new RangeError(`maxSentences must be a positive integer, got ${String(maxSentences)}`);
  }
  const { text: clean, removed } = speakable(text);
  const all = splitSentences(clean);
  const safe = all.filter((s) => !secretLike(s));
  const out = safe.slice(0, maxSentences);
  if (safe.length > maxSentences) out.push(MORE);
  if (removed && screenAvailable !== false) out.push(SCREEN);
  if (safe.length < all.length) out.push(SECRET);
  return out;
}
