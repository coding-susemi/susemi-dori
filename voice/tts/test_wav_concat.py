"""Acceptance tests for the shared WAV parser and concatenator."""

import struct
import tempfile
import unittest
import wave
from pathlib import Path

from wav_concat import (
    SILENCE_MS,
    WavConcatMismatch,
    concat_pcm_chunks,
    concat_wav_bytes,
    concat_wav_files,
    parse_wav,
    parse_wav_file,
    silence_pcm,
    write_wav_atomic,
)

MISMATCH = "WAV_CONCAT_MISMATCH"


def riff_chunk(chunk_id: bytes, payload: bytes) -> bytes:
    pad = b"\x00" if len(payload) % 2 else b""
    return chunk_id + struct.pack("<I", len(payload)) + payload + pad


def wav_bytes(
    sample_rate: int = 24000,
    frames: int = 100,
    value: int = 1000,
    channels: int = 1,
    bits: int = 16,
    audio_format: int = 1,
    extra_chunks=(),
    pcm: bytes | None = None,
) -> bytes:
    block_align = channels * (bits // 8)
    fmt_payload = struct.pack(
        "<HHIIHH",
        audio_format,
        channels,
        sample_rate,
        sample_rate * block_align,
        block_align,
        bits,
    )
    body = riff_chunk(b"fmt ", fmt_payload)
    for chunk_id, payload in extra_chunks:
        body += riff_chunk(chunk_id, payload)
    if pcm is None:
        sample = struct.pack("<h", value) if bits == 16 else b"\x00" * (bits // 8)
        pcm = sample * frames * channels
    body += riff_chunk(b"data", pcm)
    return b"RIFF" + struct.pack("<I", 4 + len(body)) + b"WAVE" + body


def assert_mismatch(case, callable_under_test) -> None:
    with case.assertRaises(ValueError) as raised:
        callable_under_test()
    case.assertEqual(str(raised.exception), MISMATCH)
    case.assertIsInstance(raised.exception, WavConcatMismatch)
    case.assertEqual(raised.exception.code, MISMATCH)


class ParseTests(unittest.TestCase):
    def test_parses_list_and_fact_chunks(self):
        list_payload = b"INFOISFT" + struct.pack("<I", 5) + b"test!"
        self.assertEqual(len(list_payload) % 2, 1)
        blob = wav_bytes(
            sample_rate=44100,
            frames=441,
            value=1234,
            extra_chunks=[
                (b"LIST", list_payload),
                (b"fact", struct.pack("<I", 441)),
            ],
        )
        audio = parse_wav(blob)
        self.assertEqual(audio.sample_rate, 44100)
        self.assertEqual(audio.frame_count, 441)
        self.assertEqual(audio.pcm, struct.pack("<h", 1234) * 441)

    def test_rejects_non_wav_bytes(self):
        for blob in (b"", b"not a wav file", b"RIFX" + b"\x00" * 16):
            with self.subTest(blob=blob[:8]):
                assert_mismatch(self, lambda blob=blob: parse_wav(blob))

    def test_rejects_stereo(self):
        blob = wav_bytes(channels=2, frames=10)
        assert_mismatch(self, lambda: parse_wav(blob))

    def test_rejects_non_pcm16(self):
        blobs = (
            wav_bytes(bits=8, frames=10),
            wav_bytes(bits=24, frames=10),
            wav_bytes(bits=32, audio_format=3, frames=10),
        )
        for blob in blobs:
            with self.subTest(bits=struct.unpack_from("<H", blob, 34)[0]):
                assert_mismatch(self, lambda blob=blob: parse_wav(blob))

    def test_rejects_corrupt_data_size(self):
        raw = bytearray(wav_bytes(frames=100))
        offset = raw.index(b"data")
        struct.pack_into("<I", raw, offset + 4, 100_000)
        assert_mismatch(self, lambda: parse_wav(bytes(raw)))

    def test_rejects_truncated_data(self):
        raw = wav_bytes(frames=100)
        assert_mismatch(self, lambda: parse_wav(raw[:-4]))

    def test_rejects_odd_data_payload(self):
        blob = wav_bytes(pcm=b"\x01\x02\x03")
        assert_mismatch(self, lambda: parse_wav(blob))

    def test_rejects_dict_payload(self):
        assert_mismatch(self, lambda: parse_wav({"pcm": b""}))


class ConcatTests(unittest.TestCase):
    def test_24k_three_chunks_exact_frames_and_pad_content(self):
        blobs = [
            wav_bytes(24000, frames=2400, value=1000),
            wav_bytes(24000, frames=1200, value=2000),
            wav_bytes(24000, frames=3600, value=3000),
        ]
        audio = concat_wav_bytes(blobs)
        pad = 2880
        expected = 2400 + pad + 1200 + pad + 3600
        self.assertEqual(audio.sample_rate, 24000)
        self.assertEqual(audio.frame_count, expected)
        self.assertEqual(len(audio.pcm), expected * 2)

        def sample(index: int) -> int:
            return struct.unpack_from("<h", audio.pcm, index * 2)[0]

        self.assertEqual(sample(2399), 1000)
        self.assertEqual(sample(2400), 0)
        self.assertEqual(sample(2400 + pad - 1), 0)
        self.assertEqual(sample(2400 + pad), 2000)
        self.assertEqual(sample(2400 + pad + 1200 + pad - 1), 0)
        self.assertEqual(sample(2400 + pad + 1200 + pad), 3000)
        self.assertEqual(sample(expected - 1), 3000)

    def test_concat_files_writes_exact_24k_length_and_reports_arithmetic(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            first = root / "first.wav"
            second = root / "second.wav"
            first.write_bytes(wav_bytes(24000, frames=2400, value=1000))
            second.write_bytes(wav_bytes(24000, frames=1200, value=2000))
            out = root / "out" / "joined.wav"

            result = concat_wav_files([first, second], out)

            expected = 2400 + 2880 + 1200
            self.assertEqual(result["sampleRate"], 24000)
            self.assertEqual(result["padFrames"], 2880)
            self.assertEqual(result["frames"], expected)
            self.assertEqual(result["durationMs"], round(expected * 1000 / 24000))
            self.assertEqual(result["chunks"], 2)
            self.assertEqual(result["bytes"], 44 + expected * 2)
            self.assertEqual(list(out.parent.glob("*.part")), [])
            with wave.open(str(out), "rb") as stream:
                self.assertEqual(stream.getnchannels(), 1)
                self.assertEqual(stream.getsampwidth(), 2)
                self.assertEqual(stream.getframerate(), 24000)
                self.assertEqual(stream.getnframes(), expected)
                self.assertEqual(len(stream.readframes(expected)), expected * 2)

    def test_44k_list_fixture_exact_frames(self):
        list_payload = b"INFOISFT" + struct.pack("<I", 5) + b"test!"
        blobs = [
            wav_bytes(44100, frames=4410, value=111, extra_chunks=[(b"LIST", list_payload)]),
            wav_bytes(44100, frames=2205, value=222),
        ]
        audio = concat_wav_bytes(blobs)
        pad = 5292
        expected = 4410 + pad + 2205
        self.assertEqual(audio.sample_rate, 44100)
        self.assertEqual(audio.frame_count, expected)
        self.assertEqual(
            struct.unpack_from("<h", audio.pcm, 4410 * 2)[0],
            0,
        )
        self.assertEqual(
            struct.unpack_from("<h", audio.pcm, (4410 + pad) * 2)[0],
            222,
        )

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            out = root / "list-joined.wav"
            first = root / "list-first.wav"
            second = root / "list-second.wav"
            first.write_bytes(blobs[0])
            second.write_bytes(blobs[1])
            result = concat_wav_files([first, second], out)
            self.assertEqual(result["frames"], expected)
            self.assertEqual(result["padFrames"], pad)
            with wave.open(str(out), "rb") as stream:
                self.assertEqual(stream.getframerate(), 44100)
                self.assertEqual(stream.getnframes(), expected)

    def test_rejects_mixed_sample_rates(self):
        blobs = [wav_bytes(24000, frames=10), wav_bytes(44100, frames=10)]
        assert_mismatch(self, lambda: concat_wav_bytes(blobs))

    def test_rejects_empty_chunk_list(self):
        assert_mismatch(self, lambda: concat_wav_bytes([]))
        with tempfile.TemporaryDirectory() as tmp:
            assert_mismatch(self, lambda: concat_wav_files([], Path(tmp) / "out.wav"))

    def test_failure_leaves_no_output_or_partial(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            first = root / "a.wav"
            second = root / "b.wav"
            first.write_bytes(wav_bytes(24000, frames=10))
            second.write_bytes(wav_bytes(44100, frames=10))
            out = root / "out.wav"
            assert_mismatch(self, lambda: concat_wav_files([first, second], out))
            self.assertFalse(out.exists())
            self.assertEqual(list(root.glob("*.part")), [])


class PcmHelperTests(unittest.TestCase):
    def test_silence_pcm_lengths(self):
        self.assertEqual(len(silence_pcm(24000)), 2880 * 2)
        self.assertEqual(len(silence_pcm(44100)), 5292 * 2)
        self.assertEqual(len(silence_pcm(24000, silence_ms=0)), 0)
        self.assertEqual(silence_pcm(24000, silence_ms=0), b"")

    def test_default_silence_is_120ms(self):
        self.assertEqual(SILENCE_MS, 120)

    def test_concat_pcm_inserts_single_pad_between(self):
        joined = concat_pcm_chunks([b"\x01\x00" * 2, b"\x02\x00" * 3], 24000)
        self.assertEqual(len(joined), 4 + 5760 + 6)
        self.assertEqual(joined[:4], b"\x01\x00" * 2)
        self.assertEqual(joined[4:4 + 5760], b"\x00" * 5760)
        self.assertEqual(joined[4 + 5760:], b"\x02\x00" * 3)

    def test_atomic_write_round_trip_and_no_partial(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "nested" / "clip.wav"
            write_wav_atomic(out, struct.pack("<h", 321) * 100, 24000)
            self.assertTrue(out.is_file())
            self.assertEqual(list(out.parent.glob("*.part")), [])
            audio = parse_wav_file(out)
            self.assertEqual(audio.sample_rate, 24000)
            self.assertEqual(audio.frame_count, 100)
            self.assertEqual(audio.pcm, struct.pack("<h", 321) * 100)

    def test_write_rejects_odd_pcm(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "odd.wav"
            assert_mismatch(self, lambda: write_wav_atomic(out, b"\x01\x02\x03", 24000))
            self.assertFalse(out.exists())


if __name__ == "__main__":
    unittest.main()
