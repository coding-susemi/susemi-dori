"""Acceptance tests for the shared Korean normalizer and sentence splitter."""

import unittest

from ko_text import (
    INVALID_TEXT,
    normalize_korean_text,
    read_number,
    sino_number,
    split_korean_sentences,
    strip_control_tokens,
)

KOREAN_BLOB = "가나다라마바사아자차카타파하"
CHUNK_LIMIT = 120


class ControlTokenTests(unittest.TestCase):
    def test_removes_injected_control_tokens(self):
        self.assertEqual(
            normalize_korean_text("<|endofprompt|>안녕하세요<|ko|>"),
            "안녕하세요",
        )

    def test_strips_every_token_form(self):
        self.assertEqual(strip_control_tokens("a<|x|>b<|y|>c"), "abc")
        self.assertEqual(strip_control_tokens("<|ko|><|endofprompt|>"), "")

    def test_token_only_input_is_invalid(self):
        with self.assertRaises(ValueError) as raised:
            normalize_korean_text("<|ko|><|endofprompt|>")
        self.assertEqual(str(raised.exception), INVALID_TEXT)


class NormalizationTests(unittest.TestCase):
    CASES = {
        "2026년 11월 26일": "이천이십육년 십일월 이십육일",
        "3.26%": "삼 점이육 퍼센트",
        "0.18": "영 점일팔",
        "4.2GB": "사 점이 기가바이트",
        "60~75초": "육십에서 칠십오초",
        "RTX 4090": "알티엑스 사천구십",
        "-5도": "영하 오도",
        "3건": "삼 건",
        "24kHz": "이십사 킬로헤르츠",
        "v0.1.2": "브이 영 점일 점이",
    }

    def test_required_deterministic_conversions(self):
        for raw, expected in self.CASES.items():
            with self.subTest(raw=raw):
                self.assertEqual(normalize_korean_text(raw), expected)

    def test_normalized_samples_have_no_ascii_digits(self):
        for raw in self.CASES:
            with self.subTest(raw=raw):
                self.assertNotRegex(normalize_korean_text(raw), r"[0-9]")

    def test_normalization_is_idempotent(self):
        samples = [*self.CASES, "샘플 24kHz로 60~75초를 3건 합성했습니다."]
        for raw in samples:
            with self.subTest(raw=raw):
                once = normalize_korean_text(raw)
                self.assertEqual(normalize_korean_text(once), once)


class MarkupTests(unittest.TestCase):
    def test_markdown_code_and_urls_are_removed(self):
        raw = (
            "## 오늘 상태\n"
            "```bash\nrm -rf /\n```\n"
            "자세한 내용은 [문서](https://example.com/a?b=1)를 보세요. "
            "https://example.com/raw"
        )
        out = normalize_korean_text(raw)
        self.assertIn("오늘 상태", out)
        self.assertIn("문서", out)
        self.assertNotIn("example.com", out)
        self.assertNotIn("rm", out)
        self.assertNotIn("#", out)
        self.assertNotIn("[", out)
        self.assertNotIn("`", out)


class InvalidTextTests(unittest.TestCase):
    def test_punctuation_and_space_only_inputs_raise_invalid_text(self):
        for raw in ("", "   \n\t ", "...", "!!!???", "<|ko|>"):
            with self.subTest(raw=raw):
                with self.assertRaises(ValueError) as raised:
                    normalize_korean_text(raw)
                self.assertEqual(str(raised.exception), INVALID_TEXT)

    def test_split_rejects_punctuation_only(self):
        for raw in ("...", "   ", ""):
            with self.subTest(raw=raw):
                with self.assertRaises(ValueError) as raised:
                    split_korean_sentences(raw)
                self.assertEqual(str(raised.exception), INVALID_TEXT)


class NumberReadingTests(unittest.TestCase):
    def test_sino_number(self):
        self.assertEqual(sino_number(0), "영")
        self.assertEqual(sino_number(10), "십")
        self.assertEqual(sino_number(11), "십일")
        self.assertEqual(sino_number(2026), "이천이십육")
        self.assertEqual(sino_number(4090), "사천구십")

    def test_read_number_decimals(self):
        self.assertEqual(read_number("0.18"), "영 점일팔")
        self.assertEqual(read_number("3.26"), "삼 점이육")


class SplitterTests(unittest.TestCase):
    def assert_chunks_within(self, chunks, max_chars=CHUNK_LIMIT):
        self.assertTrue(chunks)
        for chunk in chunks:
            self.assertTrue(chunk)
            self.assertLessEqual(len(chunk), max_chars, chunk)

    def test_long_multi_sentence_text_splits_within_limit(self):
        text = " ".join(
            [
                "오늘은 2026년 11월 26일이고 서울의 기온은 영하 3도입니다.",
                "RTX 4090에서 VRAM 4.2GB를 해제했고 테스트 3건이 통과했습니다.",
                "샘플레이트 24kHz로 60~75초 길이의 음성을 합성합니다.",
            ] * 6
        )
        self.assertGreaterEqual(len(text), 600)
        normalized = normalize_korean_text(text)
        chunks = split_korean_sentences(normalized, max_chars=CHUNK_LIMIT)
        self.assert_chunks_within(chunks)
        self.assertGreaterEqual(len(chunks), 2)
        self.assertEqual(
            "".join("".join(chunks).split()),
            "".join(normalized.split()),
        )

    def test_punctuation_free_run_splits_by_length(self):
        text = KOREAN_BLOB * 22
        self.assertGreaterEqual(len(text), 300)
        self.assertRegex(text, r"^[가-힣]+$")
        chunks = split_korean_sentences(text, max_chars=CHUNK_LIMIT)
        self.assert_chunks_within(chunks)
        self.assertEqual([len(chunk) for chunk in chunks], [120, 120, len(text) - 240])
        self.assertEqual("".join(chunks), text)

    def test_sentence_priority_keeps_sentences_whole(self):
        sentence = "가" * 98 + "."
        text = " ".join([sentence] * 3)
        chunks = split_korean_sentences(text, max_chars=CHUNK_LIMIT)
        self.assertEqual(len(chunks), 3)
        for chunk in chunks:
            self.assertEqual(len(chunk), 99)
            self.assertTrue(chunk.endswith("."))

    def test_comma_priority_cuts_at_clause_boundary(self):
        clause = "정상 동작을 확인했습니다"
        text = ", ".join([clause] * 10)
        chunks = split_korean_sentences(text, max_chars=CHUNK_LIMIT)
        self.assert_chunks_within(chunks)
        self.assertEqual(len(chunks), 2)
        self.assertTrue(chunks[0].endswith(","))
        self.assertEqual(
            "".join("".join(chunks).split()),
            "".join(text.split()),
        )

    def test_hard_length_fallback_for_small_limit(self):
        chunks = split_korean_sentences(KOREAN_BLOB, max_chars=10)
        self.assertEqual(chunks, [KOREAN_BLOB[:10], KOREAN_BLOB[10:]])

    def test_short_text_stays_one_chunk(self):
        self.assertEqual(
            split_korean_sentences("가나다. 라마바.", max_chars=CHUNK_LIMIT),
            ["가나다. 라마바."],
        )

    def test_invalid_max_chars(self):
        for value in (0, -1, True):
            with self.subTest(value=value):
                with self.assertRaises(ValueError) as raised:
                    split_korean_sentences("가나다", max_chars=value)
                self.assertEqual(str(raised.exception), "INVALID_ARGUMENT")


if __name__ == "__main__":
    unittest.main()
