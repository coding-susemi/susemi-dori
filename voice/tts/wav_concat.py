"""Lossless mono s16le WAV concatenation with inter-chunk silence.

The Korean TTS workers synthesize one sentence chunk at a time and concatenate
the WAV bytes here. The parser walks RIFF chunks instead of assuming a 44-byte
header, so files carrying LIST, fact, or JUNK chunks still work. Standard
library only: both engine workers import it without torch or onnxruntime.
"""

from __future__ import annotations

import os
import struct
from dataclasses import dataclass
from pathlib import Path

SILENCE_MS = 120
CHANNELS = 1
SAMPLE_WIDTH = 2
_PCM_FORMAT = 1
_RIFX_HEADER_BYTES = 12

__all__ = (
    "CHANNELS",
    "SAMPLE_WIDTH",
    "SILENCE_MS",
    "WavAudio",
    "WavConcatMismatch",
    "concat_pcm_chunks",
    "concat_wav_bytes",
    "concat_wav_files",
    "parse_wav",
    "parse_wav_file",
    "silence_pcm",
    "write_wav_atomic",
)


class WavConcatMismatch(ValueError):
    """``ValueError("WAV_CONCAT_MISMATCH")`` with the reason kept in ``detail``."""

    code = "WAV_CONCAT_MISMATCH"

    def __init__(self, detail: str = "invalid WAV input") -> None:
        super().__init__(self.code)
        self.detail = detail


@dataclass(frozen=True)
class WavAudio:
    """Parsed mono s16le PCM: raw little-endian frames plus their sample rate."""

    sample_rate: int
    pcm: bytes

    @property
    def frame_count(self) -> int:
        return len(self.pcm) // SAMPLE_WIDTH

    @property
    def duration_ms(self) -> int:
        if not self.pcm:
            return 0
        return round(self.frame_count * 1000 / self.sample_rate)


def _fail(detail: str) -> None:
    raise WavConcatMismatch(detail)


def _parse_fmt(body: bytes) -> tuple[int, int, int, int, int]:
    if len(body) < 16:
        _fail("fmt chunk is shorter than 16 bytes")
    return struct.unpack_from("<HHIIHH", body)


def parse_wav(data: bytes) -> WavAudio:
    """Parse WAV bytes, skipping metadata chunks and rejecting non-PCM16 mono."""
    if not isinstance(data, (bytes, bytearray, memoryview)):
        _fail("WAV payload is not bytes")
    raw = bytes(data)
    if len(raw) < _RIFX_HEADER_BYTES or raw[0:4] != b"RIFF" or raw[8:12] != b"WAVE":
        _fail("not a RIFF/WAVE stream")
    fmt = None
    data_parts = []
    offset = _RIFX_HEADER_BYTES
    total = len(raw)
    while offset < total:
        if offset + 8 > total:
            _fail(f"truncated chunk header at byte {offset}")
        chunk_id = raw[offset:offset + 4]
        chunk_size = struct.unpack_from("<I", raw, offset + 4)[0]
        body_start = offset + 8
        body_end = body_start + chunk_size
        if body_end > total:
            _fail(f"{chunk_id!r} declares {chunk_size} bytes past end of stream")
        if chunk_id == b"fmt ":
            fmt = _parse_fmt(raw[body_start:body_end])
        elif chunk_id == b"data":
            if chunk_size % SAMPLE_WIDTH:
                _fail("data chunk ends on a partial s16 sample")
            data_parts.append(raw[body_start:body_end])
        offset = body_end + (chunk_size & 1)
    if fmt is None:
        _fail("no fmt chunk")
    if not data_parts:
        _fail("no data chunk")
    audio_format, channels, sample_rate, _byte_rate, block_align, bits = fmt
    if audio_format != _PCM_FORMAT:
        _fail(f"unsupported audio format {audio_format} (PCM required)")
    if channels != CHANNELS:
        _fail(f"unsupported channel count {channels} (mono required)")
    if bits != 16:
        _fail(f"unsupported sample width {bits} (16-bit required)")
    if block_align != CHANNELS * SAMPLE_WIDTH:
        _fail(f"unexpected block alignment {block_align}")
    if sample_rate <= 0:
        _fail(f"invalid sample rate {sample_rate}")
    pcm = b"".join(data_parts)
    if not pcm:
        _fail("empty data chunk")
    return WavAudio(sample_rate, pcm)


def parse_wav_file(path) -> WavAudio:
    """Read and parse a WAV file; disk errors surface as ``OSError``."""
    return parse_wav(Path(path).read_bytes())


def _validate_sample_rate(sample_rate: int) -> None:
    if not isinstance(sample_rate, int) or isinstance(sample_rate, bool) or sample_rate <= 0:
        raise ValueError("INVALID_ARGUMENT")


def _pad_frames(sample_rate: int, silence_ms: int) -> int:
    if not isinstance(silence_ms, int) or isinstance(silence_ms, bool) or silence_ms < 0:
        raise ValueError("INVALID_ARGUMENT")
    return (sample_rate * silence_ms + 500) // 1000


def silence_pcm(sample_rate: int, silence_ms: int = SILENCE_MS) -> bytes:
    """Return ``silence_ms`` of s16le zeros at ``sample_rate``."""
    _validate_sample_rate(sample_rate)
    return b"\x00\x00" * _pad_frames(sample_rate, silence_ms)


def concat_pcm_chunks(chunks, sample_rate: int, silence_ms: int = SILENCE_MS) -> bytes:
    """Join s16le PCM chunks with one silence pad between neighbors."""
    _validate_sample_rate(sample_rate)
    pieces = []
    for chunk in chunks:
        if not isinstance(chunk, (bytes, bytearray, memoryview)):
            _fail("PCM chunk is not bytes")
        piece = bytes(chunk)
        if not piece:
            _fail("empty PCM chunk")
        if len(piece) % SAMPLE_WIDTH:
            _fail("PCM chunk ends on a partial s16 sample")
        pieces.append(piece)
    if not pieces:
        _fail("no PCM chunks to concatenate")
    pad = silence_pcm(sample_rate, silence_ms)
    return pad.join(pieces)


def _concat_parsed(wavs, silence_ms: int) -> WavAudio:
    if not wavs:
        _fail("no WAV chunks to concatenate")
    rates = {wav.sample_rate for wav in wavs}
    if len(rates) != 1:
        _fail(f"sample rate mismatch: {sorted(rates)}")
    sample_rate = rates.pop()
    pcm = concat_pcm_chunks([wav.pcm for wav in wavs], sample_rate, silence_ms)
    return WavAudio(sample_rate, pcm)


def concat_wav_bytes(blobs, silence_ms: int = SILENCE_MS) -> WavAudio:
    """Parse each WAV byte string and concatenate them into one ``WavAudio``."""
    return _concat_parsed([parse_wav(blob) for blob in blobs], silence_ms)


def concat_wav_files(paths, out_path, silence_ms: int = SILENCE_MS) -> dict:
    """Concatenate WAV files at ``out_path`` atomically and return its arithmetic."""
    wavs = [parse_wav_file(path) for path in paths]
    if not wavs:
        _fail("no WAV chunks to concatenate")
    combined = _concat_parsed(wavs, silence_ms)
    target = write_wav_atomic(out_path, combined.pcm, combined.sample_rate)
    pad_frames = _pad_frames(combined.sample_rate, silence_ms)
    return {
        "wavPath": str(target),
        "sampleRate": combined.sample_rate,
        "channels": CHANNELS,
        "sampleWidth": SAMPLE_WIDTH,
        "chunks": len(wavs),
        "padFrames": pad_frames,
        "frames": combined.frame_count,
        "durationMs": combined.duration_ms,
        "bytes": target.stat().st_size,
    }


def _wav_header(data_bytes: int, sample_rate: int) -> bytes:
    block_align = CHANNELS * SAMPLE_WIDTH
    byte_rate = sample_rate * block_align
    return (
        b"RIFF"
        + struct.pack("<I", 36 + data_bytes)
        + b"WAVE"
        + b"fmt "
        + struct.pack("<IHHIIHH", 16, _PCM_FORMAT, CHANNELS, sample_rate,
                      byte_rate, block_align, SAMPLE_WIDTH * 8)
        + b"data"
        + struct.pack("<I", data_bytes)
    )


def write_wav_atomic(path, pcm: bytes, sample_rate: int) -> Path:
    """Write ``*.part`` then ``os.replace`` so readers never see a partial WAV."""
    _validate_sample_rate(sample_rate)
    if not isinstance(pcm, (bytes, bytearray, memoryview)):
        _fail("PCM payload is not bytes")
    raw = bytes(pcm)
    if len(raw) % SAMPLE_WIDTH:
        _fail("PCM payload ends on a partial s16 sample")
    if not raw:
        _fail("PCM payload is empty")
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    partial = target.with_name(target.name + ".part")
    try:
        with partial.open("wb") as stream:
            stream.write(_wav_header(len(raw), sample_rate))
            stream.write(raw)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(partial, target)
    except BaseException:
        try:
            partial.unlink()
        except FileNotFoundError:
            pass
        raise
    return target
