"""Deterministic Korean text preparation shared by the Korean TTS workers.

Both the Fun-CosyVoice3 and Supertonic 3 workers import this module, so it uses
the standard library only: no torch, no onnxruntime, no network.

The normalizer removes CosyVoice control tokens and markdown/code/URL debris,
then rewrites digits, number units, and all-caps acronyms into Hangul before the
CosyVoice frontend runs its English number speller over Korean text. Secret
filtering stays in voice/src/adapters/body-mcp/speakable.mjs and is not
duplicated here.
"""

from __future__ import annotations

import re
import unicodedata

INVALID_TEXT = "INVALID_TEXT"

__all__ = (
    "INVALID_TEXT",
    "InvalidTextError",
    "normalize_korean_text",
    "read_digits",
    "read_number",
    "sino_number",
    "split_korean_sentences",
    "strip_control_tokens",
    "strip_markup",
)


class InvalidTextError(ValueError):
    """``ValueError("INVALID_TEXT")`` with an optional human-readable detail."""

    code = INVALID_TEXT

    def __init__(self, detail: str = "no speakable text") -> None:
        super().__init__(INVALID_TEXT)
        self.detail = detail


_DIGITS = ("영", "일", "이", "삼", "사", "오", "육", "칠", "팔", "구")
_SMALL_UNITS = ("", "십", "백", "천")
_LARGE_UNITS = ("", "만", "억", "조", "경")

_LETTER_NAMES = {
    "a": "에이", "b": "비", "c": "씨", "d": "디", "e": "이", "f": "에프",
    "g": "지", "h": "에이치", "i": "아이", "j": "제이", "k": "케이", "l": "엘",
    "m": "엠", "n": "엔", "o": "오", "p": "피", "q": "큐", "r": "알",
    "s": "에스", "t": "티", "u": "유", "v": "브이", "w": "더블유", "x": "엑스",
    "y": "와이", "z": "제트",
}

_ATTACHED_UNITS = ("년", "월", "일", "시", "분", "초", "도")
_SPACED_UNITS = (
    "개월", "시간", "마리", "건", "개", "명", "번", "대", "회",
    "권", "장", "잔", "병", "층", "원",
)
_LATIN_UNITS = {
    "gb": "기가바이트", "mb": "메가바이트", "kb": "킬로바이트", "tb": "테라바이트",
    "khz": "킬로헤르츠", "mhz": "메가헤르츠", "ghz": "기가헤르츠", "hz": "헤르츠",
    "ms": "밀리초", "km": "킬로미터", "cm": "센티미터", "mm": "밀리미터",
    "kg": "킬로그램", "mg": "밀리그램", "ml": "밀리리터", "db": "데시벨",
    "fps": "에프피에스", "px": "픽셀",
}
_LATIN_WORDS = {
    **_LATIN_UNITS,
    "gpu": "지피유", "cpu": "시피유", "vram": "브이램", "ram": "램",
    "ssd": "에스에스디", "hdd": "에이치디디", "usb": "유에스비",
    "tts": "티티에스", "stt": "에스티티", "wav": "웨이브",
    "api": "에이피아이", "url": "유알엘", "rtf": "알티에프",
    "ai": "에이아이", "os": "오에스", "ip": "아이피", "pc": "피시",
}


def _alternation(words) -> str:
    return "|".join(re.escape(word) for word in sorted(words, key=len, reverse=True))


def read_digits(digits: str) -> str:
    """Read a digit string one digit at a time: '26' -> '이육'."""
    return "".join(_DIGITS[int(ch)] for ch in digits if ch.isdigit())


def sino_number(value: int) -> str:
    """Read a non-negative integer with Sino-Korean numerals: 4090 -> 사천구십."""
    if value < 0:
        raise ValueError("sino_number expects a non-negative integer")
    if value == 0:
        return _DIGITS[0]
    groups = []
    remaining = value
    while remaining:
        groups.append(remaining % 10_000)
        remaining //= 10_000
    if len(groups) > len(_LARGE_UNITS):
        raise ValueError("sino_number value is too large")
    parts = []
    for index in range(len(groups) - 1, -1, -1):
        group = groups[index]
        if group == 0:
            continue
        chunk = []
        for position in range(4):
            digit = (group // 10 ** (3 - position)) % 10
            if digit == 0:
                continue
            unit_index = 3 - position
            if digit == 1 and unit_index:
                chunk.append(_SMALL_UNITS[unit_index])
            else:
                chunk.append(_DIGITS[digit] + _SMALL_UNITS[unit_index])
        parts.append("".join(chunk) + _LARGE_UNITS[index])
    return "".join(parts)


def _read_whole(digits: str) -> str:
    try:
        return sino_number(int(digits))
    except ValueError:
        return read_digits(digits)


def read_number(text: str) -> str:
    """Read an integer or decimal token: '3.26' -> '삼 점이육', '0.18' -> '영 점일팔'."""
    if "." in text:
        whole, fraction = text.split(".", 1)
        return f"{_read_whole(whole)} 점{read_digits(fraction)}"
    return _read_whole(text)


def _read_signed(text: str) -> str:
    if text.startswith("-"):
        return "마이너스 " + read_number(text[1:])
    return read_number(text)


def _read_version(version: str) -> str:
    segments = version.split(".")
    parts = [_read_whole(segments[0])]
    parts.extend("점" + read_digits(segment) for segment in segments[1:])
    return " ".join(parts)


_CONTROL_TOKEN_RE = re.compile(r"<\|[^<>\n]*\|>")
_FENCE_RE = re.compile(r"^\s*(?:`{3,}|~{3,})")
_IMAGE_RE = re.compile(r"!\[[^\]]*\]\([^)]*\)")
_LINK_RE = re.compile(r"\[([^\]]+)\]\([^)]*\)")
_AUTOLINK_RE = re.compile(r"<https?://[^>\s]+>", re.IGNORECASE)
_URL_RE = re.compile(r"https?://\S+|www\.\S+", re.IGNORECASE)
_HTML_TAG_RE = re.compile(r"</?[A-Za-z][^>]*>")
_INLINE_CODE_RE = re.compile(r"`([^`\n]*)`")
_HEADING_RE = re.compile(r"(?m)^\s{0,3}#{1,6}\s*")
_BLOCKQUOTE_RE = re.compile(r"(?m)^\s{0,3}>\s?")
_BULLET_RE = re.compile(r"(?m)^\s{0,3}[-*+]\s+")
_NUMBERED_LIST_RE = re.compile(r"(?m)^\s{0,3}\d{1,3}[.)]\s+")
_RULE_RE = re.compile(r"(?m)^\s*(?:[-*_]\s*){3,}$")
_STRIKE_RE = re.compile(r"~~([^~\n]+)~~")
_BOLD_RE = re.compile(r"\*\*([^*\n]+)\*\*")
_ITALIC_RE = re.compile(r"(?<!\*)\*([^*\n]+)\*(?!\*)")
_UNDERSCORES_RE = re.compile(r"_+")
_BRACKETS_RE = re.compile(r"[\[\](){}]")
_INVISIBLE_RE = re.compile(r"[\u200b\u200c\u200d\ufeff]")
_CONTROL_CHARS_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f]")
_SPEAKABLE_RE = re.compile(r"[0-9A-Za-z\uac00-\ud7a3]")

_VERSION_RE = re.compile(r"(?<![A-Za-z0-9_.])[vV](\d+(?:\.\d+)*)(?![A-Za-z0-9_.])")
_RANGE_RE = re.compile(r"(-?\d+(?:\.\d+)?)\s*[~～]\s*(-?\d+(?:\.\d+)?)")
_NEGATIVE_DEGREE_RE = re.compile(r"(?<![A-Za-z0-9_.])-\s*(\d+(?:\.\d+)?)\s*(?:℃|°C|도)")
_NEGATIVE_RE = re.compile(r"(?<![A-Za-z0-9_.])-\s*(\d+(?:\.\d+)?)")
_PERCENT_RE = re.compile(r"(\d+(?:\.\d+)?)\s*%")
_LATIN_UNIT_RE = re.compile(
    r"(\d+(?:\.\d+)?)\s*(" + _alternation(_LATIN_UNITS) + r")(?![A-Za-z])",
    re.IGNORECASE,
)
_ATTACHED_RE = re.compile(
    r"(\d+(?:\.\d+)?)\s*(" + _alternation(_ATTACHED_UNITS) + r")"
)
_SPACED_RE = re.compile(
    r"(\d+(?:\.\d+)?)\s*(" + _alternation(_SPACED_UNITS) + r")"
)
_DECIMAL_RE = re.compile(r"(\d+)\.(\d+)")
_INTEGER_RE = re.compile(r"\d+")
_LATIN_WORD_RE = re.compile(
    r"(?<![A-Za-z])(" + _alternation(_LATIN_WORDS) + r")(?![A-Za-z])",
    re.IGNORECASE,
)
_ACRONYM_RE = re.compile(r"(?<![A-Za-z])[A-Z]{2,}(?![A-Za-z])")

_SENTENCE_END_RE = re.compile(r"(?:[!?。！？…]|\.(?!\d))+[”’\"')\]]*")
_HARD_BREAKS = ",，、;；:："
_SPACES = (" ", "\t")


def strip_control_tokens(text: str) -> str:
    """Remove every ``<|...|>`` control token so the model cannot be steered."""
    if not isinstance(text, str):
        raise TypeError("text must be a string")
    return _CONTROL_TOKEN_RE.sub("", text)


def strip_markup(text: str) -> str:
    """Drop code fences, link targets, URLs, HTML tags, and markdown markers."""
    if not isinstance(text, str):
        raise TypeError("text must be a string")
    normalized = text.replace("\r\n", "\n").replace("\r", "\n")
    normalized = normalized.replace("\u2028", "\n").replace("\u2029", "\n")
    lines = []
    in_fence = False
    for line in normalized.split("\n"):
        if _FENCE_RE.match(line):
            in_fence = not in_fence
            continue
        if not in_fence:
            lines.append(line)
    cleaned = "\n".join(lines)
    cleaned = _IMAGE_RE.sub(" ", cleaned)
    cleaned = _LINK_RE.sub(r"\1", cleaned)
    cleaned = _AUTOLINK_RE.sub(" ", cleaned)
    cleaned = _URL_RE.sub(" ", cleaned)
    cleaned = _HTML_TAG_RE.sub(" ", cleaned)
    cleaned = _INLINE_CODE_RE.sub(r"\1", cleaned)
    cleaned = cleaned.replace("`", " ")
    cleaned = _HEADING_RE.sub("", cleaned)
    cleaned = _BLOCKQUOTE_RE.sub("", cleaned)
    cleaned = _BULLET_RE.sub("", cleaned)
    cleaned = _NUMBERED_LIST_RE.sub("", cleaned)
    cleaned = _RULE_RE.sub(" ", cleaned)
    cleaned = _STRIKE_RE.sub(r"\1", cleaned)
    cleaned = _BOLD_RE.sub(r"\1", cleaned)
    cleaned = _ITALIC_RE.sub(r"\1", cleaned)
    cleaned = cleaned.replace("*", " ").replace("#", " ").replace("|", " ")
    cleaned = _UNDERSCORES_RE.sub(" ", cleaned)
    cleaned = _BRACKETS_RE.sub(" ", cleaned)
    cleaned = _INVISIBLE_RE.sub("", cleaned)
    cleaned = _CONTROL_CHARS_RE.sub(" ", cleaned)
    return unicodedata.normalize("NFC", cleaned)


def _require_speakable(text: str, detail: str) -> None:
    if not _SPEAKABLE_RE.search(text):
        raise InvalidTextError(detail)


def normalize_korean_text(text: str) -> str:
    """Return deterministic, Hangul-first speech text or raise ``INVALID_TEXT``.

    Control tokens and markup are removed first. Every digit is then read as
    Sino-Korean with its unit, ranges become ``A에서 B``, negative temperatures
    become ``영하``, and all-caps acronyms such as RTX are spelled letter by
    letter. Lowercase English words are left for the model's own English
    pronunciation.
    """
    if not isinstance(text, str):
        raise InvalidTextError("text must be a string")
    cleaned = strip_markup(strip_control_tokens(text))
    _require_speakable(cleaned, "text has no letters or digits")

    cleaned = _VERSION_RE.sub(lambda m: "브이 " + _read_version(m.group(1)), cleaned)
    cleaned = _RANGE_RE.sub(
        lambda m: f"{_read_signed(m.group(1))}에서 {_read_signed(m.group(2))}", cleaned
    )
    cleaned = _NEGATIVE_DEGREE_RE.sub(
        lambda m: "영하 " + read_number(m.group(1)) + "도", cleaned
    )
    cleaned = _NEGATIVE_RE.sub(lambda m: "마이너스 " + read_number(m.group(1)), cleaned)
    cleaned = _PERCENT_RE.sub(lambda m: read_number(m.group(1)) + " 퍼센트", cleaned)
    cleaned = _LATIN_UNIT_RE.sub(
        lambda m: read_number(m.group(1)) + " " + _LATIN_UNITS[m.group(2).lower()],
        cleaned,
    )
    cleaned = _ATTACHED_RE.sub(
        lambda m: read_number(m.group(1)) + m.group(2), cleaned
    )
    cleaned = _SPACED_RE.sub(
        lambda m: read_number(m.group(1)) + " " + m.group(2), cleaned
    )
    cleaned = _DECIMAL_RE.sub(
        lambda m: _read_whole(m.group(1)) + " 점" + read_digits(m.group(2)), cleaned
    )
    cleaned = _INTEGER_RE.sub(lambda m: _read_whole(m.group(0)), cleaned)
    cleaned = _LATIN_WORD_RE.sub(
        lambda m: " " + _LATIN_WORDS[m.group(1).lower()], cleaned
    )
    cleaned = _ACRONYM_RE.sub(
        lambda m: "".join(_LETTER_NAMES[ch.lower()] for ch in m.group(0)), cleaned
    )
    cleaned = re.sub(r"\s*%\s*", " 퍼센트", cleaned)
    cleaned = re.sub(r"\s*(?:℃|°C|°)\s*", " 도", cleaned)
    cleaned = " ".join(cleaned.split())
    _require_speakable(cleaned, "text normalized to punctuation only")
    return cleaned


def _choose_cut(window: str, max_chars: int) -> int:
    search_end = min(len(window), max_chars)
    best_punct = max((window.rfind(ch, 0, search_end) for ch in _HARD_BREAKS), default=-1)
    best_space = max((window.rfind(ch, 0, search_end) for ch in _SPACES), default=-1)
    floor = max_chars // 3
    if best_punct >= floor:
        return best_punct + 1
    if best_space >= floor:
        return best_space + 1
    later = max(best_punct, best_space)
    if later > 0:
        return later + 1
    return max_chars


def _split_long(unit: str, max_chars: int) -> list[str]:
    chunks = []
    remaining = unit.strip()
    while len(remaining) > max_chars:
        window = remaining[:max_chars]
        cut = _choose_cut(window, max_chars)
        piece = remaining[:cut].strip()
        if not piece:
            cut = max_chars
            piece = remaining[:cut]
        chunks.append(piece)
        remaining = remaining[cut:].strip()
    if remaining:
        chunks.append(remaining)
    return chunks


def split_korean_sentences(text: str, max_chars: int = 120) -> list[str]:
    """Split normalized Korean text into chunks no longer than ``max_chars``.

    Sentence endings and newlines are honored first, short sentences are packed
    together, and an over-long sentence falls back to commas/semicolons, then
    spaces, then a hard character cut. The loop always consumes input, so it
    terminates even for a punctuation-free run longer than ``max_chars``.
    """
    if not isinstance(max_chars, int) or isinstance(max_chars, bool) or max_chars < 1:
        raise ValueError("INVALID_ARGUMENT")
    if not isinstance(text, str):
        raise InvalidTextError("text must be a string")
    cleaned = strip_control_tokens(text).replace("\r\n", "\n").replace("\r", "\n")
    _require_speakable(cleaned, "text has no letters or digits")

    units = []
    for line in cleaned.replace("\u2028", "\n").replace("\u2029", "\n").split("\n"):
        line = " ".join(line.split())
        if not line:
            continue
        start = 0
        for match in _SENTENCE_END_RE.finditer(line):
            unit = line[start:match.end()].strip()
            if unit:
                units.append(unit)
            start = match.end()
        tail = line[start:].strip()
        if tail:
            units.append(tail)

    chunks = []
    current = ""
    for unit in units:
        if not _SPEAKABLE_RE.search(unit):
            continue
        if len(unit) <= max_chars:
            if not current:
                current = unit
            elif len(current) + 1 + len(unit) <= max_chars:
                current = f"{current} {unit}"
            else:
                chunks.append(current)
                current = unit
        else:
            if current:
                chunks.append(current)
                current = ""
            chunks.extend(_split_long(unit, max_chars))
    if current:
        chunks.append(current)
    if not chunks:
        raise InvalidTextError("text has no speakable chunks")
    return chunks
