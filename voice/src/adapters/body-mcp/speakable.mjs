import { secretLike, toSpeech } from "../../front/speech-chunks.mjs";

const SCREEN = "자세한 건 화면에 적어 뒀어";
const SECRET = "비밀값처럼 보이는 내용은 읽지 않았어";
const REDACTED = "[REDACTED]";
const ID_FIELD = /^(?:requestId|confirmationId|deliveryEntryId|turnId|connectionId|clientMessageId)$/;
const FIXED_ID = /^(?:(?:(?:d-)?voice-)?[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;
const SECRET_FIELD = /^(?:password|token|secret|api[_-]?key|비밀번호)$/i;
const KNOWN_SECRET = /(?:\b(?:sk-|gh[pousr]_|xox[baprs]-|AKIA)|\bBearer\s+[A-Za-z0-9._+/-]+|(?:api[_ -]?key|password|token|secret|비밀번호)["']?\s*[:=]\s*["']?[^"'\s,}]+|[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{16,})/i;
const FILE_OR_LINK = /(?:[a-z][a-z0-9+.-]*:\/\/|www\.|[a-z]:[\\/]|[\\/]{2}[^\\/]|(?:^|[\s("'`<:=\[{])(?:~?\/)[\p{L}\p{N}._~-])/iu;
const TABLE_ROW = /(?:^\s*\||\|.*\|)/u;
const FENCE = /^\s*(?:`{3,}|~{3,})/;

export const hasSecret = (text) => secretLike(text) || KNOWN_SECRET.test(text);

function scrub(value, field) {
  if (typeof value === "string") {
    if (ID_FIELD.test(field) && FIXED_ID.test(value)) return value;
    return hasSecret(value) || FIXED_ID.test(value) ? REDACTED : value;
  }
  if (Array.isArray(value)) return value.map((item) => scrub(item, ""));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    hasSecret(key) ? REDACTED : key,
    SECRET_FIELD.test(key) ? REDACTED : scrub(item, key),
  ]));
}

export const scrubSecrets = (value) => scrub(value, "");

/** Scan the actual UTF-8 buffer and inspect decoded fields, including MCP's nested text JSON. */
export function outputHasSecret(bytes) {
  const wire = bytes.toString("utf8");
  const parsed = JSON.parse(wire);
  const unsafe = (value, field = "") => {
    if (typeof value === "string") {
      if (ID_FIELD.test(field) && FIXED_ID.test(value)) return false;
      if (field === "text" && value.startsWith("{")) {
        try { return unsafe(JSON.parse(value)); }
        catch (error) { if (!(error instanceof SyntaxError)) throw error; }
      }
      return hasSecret(value);
    }
    if (value === null || typeof value !== "object") return false;
    return Object.entries(value).some(([key, item]) => hasSecret(key) || SECRET_FIELD.test(key) || unsafe(item, key));
  };
  // Some patterns (notably a key and its quoted value) only exist in the serialized layout.
  return hasSecret(wire) || unsafe(parsed);
}

export function sanitizeForSpeech(text, { maxSentences = 3, screenAvailable = true } = {}) {
  if (typeof text !== "string") return { speechText: "", sentences: [], redactedSecrets: 0 };
  let redactedSecrets = 0;
  let hidden = false;
  let fence;
  const lines = [];
  for (const original of text.normalize("NFC").split(/\r\n?|\n/u)) {
    const line = original.replace(/^\s*For you:\s*/iu, "");
    const marker = FENCE.exec(line)?.[0].trim()[0];
    if (marker !== undefined) {
      if (fence === undefined) {
        const rest = line.trimStart().replace(/^(?:`{3,}|~{3,})/u, "");
        if (!rest.includes(marker.repeat(3))) fence = marker;
      } else if (fence === marker) fence = undefined;
      hidden = true;
      continue;
    }
    if (hasSecret(line)) { redactedSecrets += 1; continue; }
    if (fence || /상황판\s*:/u.test(line) || TABLE_ROW.test(line) || FILE_OR_LINK.test(line)) {
      hidden = true;
      continue;
    }
    lines.push(line);
  }
  const spoken = toSpeech(lines.join("\n"), { maxSentences, screenAvailable });
  const sentences = [...new Set([...spoken, ...(hidden && screenAvailable !== false ? [SCREEN] : []), ...(redactedSecrets ? [SECRET] : [])]
    .filter((sentence) => /[\p{L}\p{N}]/u.test(sentence) && !hasSecret(sentence) && !FILE_OR_LINK.test(sentence)))];
  return { speechText: sentences.join(" "), sentences, redactedSecrets };
}
