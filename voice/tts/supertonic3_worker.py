"""Supertonic 3 offline stdio synthesis worker (CPU, zero GPU VRAM).

Launched by ``supertonic3_adapter.mjs`` inside the SusemiVoice-W1 WSL distro with
``/opt/voice-envs/supertonic/bin/python``. The worker is offline-only: the
Hugging Face and Transformers offline flags are set and a ``sys.addaudithook``
raises ``NetworkForbidden`` on socket/HTTP audit events *before* any third-party
import runs. ``supertonic==1.3.1`` is loaded through the Todo 1 directory
contract: ``SUPERTONIC_CACHE_DIR`` (and an explicit ``model_dir``) point at the
ext4 mirror prepared by ``model_cache.prepare_model_dir`` from the explicit
18-file manifest, with ``auto_download=False`` so nothing is ever fetched.

Only the five built-in female presets ``F1``..``F5`` are allowed (default
``F1``); any other ``voiceStyle`` is ``INVALID_VOICE_STYLE``. No owner reference
sample is required: the voice is a preset, and the result records
``speakerSource = "supertonic3_preset_<style>"``.

Korean text is normalized and split by ``ko_text.py`` (a 450+ character reply
becomes several <=120 character chunks), each chunk is synthesized with
``supertonic.TTS.synthesize(lang="ko", total_steps=8, speed=1.05)``, and the
chunks are joined losslessly by ``wav_concat.py`` with a 120 ms pad into one
mono s16le WAV written atomically. ONNX Runtime runs on
``CPUExecutionProvider`` only, so ``usesGpu`` is false and ``vramAllocatedMb``
is always 0.
"""

import argparse
import contextlib
import gc
import json
import os
import sys
import time
from pathlib import Path

# ---------------------------------------------------------------------------
# Offline guard: environment + audit hook BEFORE any third-party import.
# Only the standard library is imported above this point.
# ---------------------------------------------------------------------------
for _key in ("HF_HUB_OFFLINE", "TRANSFORMERS_OFFLINE", "HF_DATASETS_OFFLINE",
             "HF_HUB_DISABLE_TELEMETRY"):
    os.environ[_key] = "1"
os.environ["TOKENIZERS_PARALLELISM"] = "false"

NETWORK_AUDIT_EVENTS = frozenset({
    "socket.__new__",
    "socket.bind",
    "socket.connect",
    "socket.connect_ex",
    "socket.getaddrinfo",
    "socket.gethostbyname",
    "socket.gethostbyaddr",
    "socket.getservbyname",
    "socket.getservbyport",
    "socket.sendto",
    "socket.sendmsg",
    "urllib.Request",
    "http.client.connect",
    "http.client.send",
    "ftplib.connect",
    "smtplib.connect",
    "imaplib.open",
    "poplib.connect",
    "nntplib.connect",
    "telnetlib.Telnet.open",
    "webbrowser.open",
})
BLOCKED_EVENTS: list[str] = []
MAX_BLOCKED_EVENTS = 64


class NetworkForbidden(RuntimeError):
    """Raised by the audit hook when a dependency attempts network access."""


def _forbid_network(event, _args):
    if event in NETWORK_AUDIT_EVENTS:
        if len(BLOCKED_EVENTS) < MAX_BLOCKED_EVENTS:
            BLOCKED_EVENTS.append(event)
        raise NetworkForbidden(f"NetworkForbidden: {event}")


sys.addaudithook(_forbid_network)

# ---------------------------------------------------------------------------
# Guarded imports: only after the offline hook exists.
# ---------------------------------------------------------------------------
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "stt"))
from model_cache import ModelCacheError, missing_files, prepare_model_dir  # noqa: E402
from ko_text import InvalidTextError, normalize_korean_text, split_korean_sentences  # noqa: E402
from wav_concat import concat_pcm_chunks, write_wav_atomic  # noqa: E402

# The explicit Todo 1 manifest: never a glob, so a new upstream file cannot
# silently change what the worker considers a complete model.
MODEL_FILES = (
    "config.json",
    "LICENSE",
    "onnx/duration_predictor.onnx",
    "onnx/text_encoder.onnx",
    "onnx/tts.json",
    "onnx/unicode_indexer.json",
    "onnx/vector_estimator.onnx",
    "onnx/vocoder.onnx",
    "voice_styles/F1.json",
    "voice_styles/F2.json",
    "voice_styles/F3.json",
    "voice_styles/F4.json",
    "voice_styles/F5.json",
    "voice_styles/M1.json",
    "voice_styles/M2.json",
    "voice_styles/M3.json",
    "voice_styles/M4.json",
    "voice_styles/M5.json",
)
MODEL_NAME = "supertonic-3"
VOICE_STYLES = ("F1", "F2", "F3", "F4", "F5")
DEFAULT_VOICE_STYLE = "F1"
DEVICE = "cpu"
TOTAL_STEPS = 8
SPEED = 1.05
LANG = "ko"
MAX_CHUNK_CHARS = 120
SILENCE_MS = 120
MAX_CHUNKS = 100
GPU_PROVIDER_MARKERS = ("CUDA", "TENSORRT", "ROCM", "DML", "DIRECTML")
OUTPUT = sys.stdout
# A style outside F1..F5 is a caller bug; ending the worker makes it unambiguous.
FATAL_CODES = frozenset({"INVALID_VOICE_STYLE"})


class WorkerError(RuntimeError):
    def __init__(self, code, reason):
        super().__init__(reason)
        self.code = code
        self.reason = reason


def emit(request_id, kind, **values):
    print(json.dumps({"id": request_id, "type": kind, **values}, ensure_ascii=False),
          file=OUTPUT, flush=True)


def fail(code, reason, request_id=None):
    emit(request_id, "error", code=code, reason=reason)


def parse_request(line):
    """Parse one NDJSON request; malformed lines are reported, never fatal."""
    try:
        request = json.loads(line)
    except json.JSONDecodeError as error:
        raise WorkerError("INVALID_REQUEST", f"INVALID_REQUEST: {error.msg}") from error
    if not isinstance(request, dict):
        raise WorkerError("INVALID_REQUEST", "INVALID_REQUEST: expected a JSON object")
    return request


def validate_voice_style(value):
    """Only the built-in female presets are speakable; everything else is refused."""
    if not isinstance(value, str) or value not in VOICE_STYLES:
        raise WorkerError(
            "INVALID_VOICE_STYLE",
            f"INVALID_VOICE_STYLE: {value!r} (allowed: {', '.join(VOICE_STYLES)})",
        )
    return value


def require_model(model_dir):
    """Fail closed on the authoritative tree, then resolve the offline ext4 read mirror."""
    model_dir = Path(model_dir)
    missing = missing_files(model_dir, MODEL_FILES)
    if missing:
        raise WorkerError("MODEL_PATH_MISSING", f"MODEL_PATH_MISSING: {', '.join(missing)}")
    try:
        return prepare_model_dir(model_dir, MODEL_FILES)
    except ModelCacheError as error:
        raise WorkerError(error.code, error.reason) from error


class Supertonic3Engine:
    """Owns the CPU ONNX pipelines so unload genuinely drops every session."""

    def __init__(self, location, voice_style=DEFAULT_VOICE_STYLE):
        self.location = location
        self.voice_style = validate_voice_style(voice_style)
        self.tts = None
        self.sample_rate = 44_100
        self.available_styles = ()
        self.runtime = {}
        self.last_load_ms = None
        self._styles = {}

    def load(self):
        if self.tts is not None:
            return self
        started = time.perf_counter()
        load_dir = Path(self.location.load)
        # Todo 1 contract: the cache directory is resolved at call time, so the
        # explicit ext4 mirror must be in place before supertonic is imported.
        os.environ["SUPERTONIC_CACHE_DIR"] = str(load_dir)

        import onnxruntime
        import supertonic
        from supertonic import TTS
        from supertonic import config as supertonic_config

        requested = list(getattr(supertonic_config, "DEFAULT_ONNX_PROVIDERS", []))
        gpu = [provider for provider in requested
               if any(marker in str(provider).upper() for marker in GPU_PROVIDER_MARKERS)]
        if gpu:
            raise WorkerError(
                "VRAM_CONTRACT_VIOLATION",
                f"VRAM_CONTRACT_VIOLATION: ONNX providers request a GPU: {gpu}",
            )
        resolved = Path(supertonic_config.get_model_cache_dir(MODEL_NAME))
        if resolved.resolve() != load_dir.resolve():
            raise WorkerError(
                "MODEL_PATH_MISSING",
                f"SUPERTONIC_CACHE_DIR contract mismatch: {resolved} != {load_dir}",
            )
        with contextlib.redirect_stdout(sys.stderr):
            tts = TTS(model=MODEL_NAME, auto_download=False, model_dir=str(load_dir))
        tts_dir = Path(getattr(tts, "model_dir", ""))
        if tts_dir.resolve() != load_dir.resolve():
            raise WorkerError(
                "MODEL_PATH_MISSING",
                f"supertonic loaded a different directory: {tts_dir} != {load_dir}",
            )
        styles = tuple(getattr(tts, "voice_style_names", ()))
        missing_styles = [style for style in VOICE_STYLES if style not in styles]
        if missing_styles:
            raise WorkerError(
                "MODEL_PATH_MISSING",
                f"MODEL_PATH_MISSING: voice style files missing: {', '.join(missing_styles)}",
            )
        self.tts = tts
        self.sample_rate = int(tts.sample_rate)
        self.available_styles = styles
        self._styles = {}
        self.runtime = {
            "supertonic": getattr(supertonic, "__version__", None),
            "onnxruntime": getattr(onnxruntime, "__version__", None),
            "providers": requested,
            "providersAvailable": list(onnxruntime.get_available_providers()),
        }
        self.last_load_ms = round((time.perf_counter() - started) * 1000)
        return self

    def unload(self):
        was_loaded = self.tts is not None
        self.tts = None  # Drops the four ONNX sessions and the unicode indexer.
        self._styles = {}
        self.available_styles = ()
        gc.collect()
        return {"unloaded": was_loaded, "usesGpu": False, "vramAllocatedMb": 0,
                "blockedEvents": list(BLOCKED_EVENTS)}

    def status(self):
        return {
            "loaded": self.tts is not None,
            "engine": "supertonic3",
            "device": DEVICE,
            "usesGpu": False,
            "vramAllocatedMb": 0,
            "offline": True,
            "sampleRate": self.sample_rate,
            "voiceStyle": self.voice_style,
            "voiceStyles": list(VOICE_STYLES),
            "availableVoiceStyleNames": list(self.available_styles),
            "totalSteps": TOTAL_STEPS,
            "speed": SPEED,
            "lang": LANG,
            "modelDir": str(self.location.source),
            "loadDir": str(self.location.load),
            "loadMs": self.last_load_ms,
            "runtime": dict(self.runtime),
            "blockedEvents": list(BLOCKED_EVENTS),
        }

    def _chunks(self, text):
        try:
            normalized = normalize_korean_text(text)
            chunks = split_korean_sentences(normalized, max_chars=MAX_CHUNK_CHARS)
        except InvalidTextError as error:
            raise WorkerError("INVALID_TEXT", f"INVALID_TEXT: {error.detail}") from error
        if not chunks:
            raise WorkerError("INVALID_TEXT", "INVALID_TEXT: no speakable chunks")
        if len(chunks) > MAX_CHUNKS:
            raise WorkerError(
                "SYNTH_TOO_LONG",
                f"SYNTH_TOO_LONG: {len(chunks)} chunks exceeds {MAX_CHUNKS}",
            )
        return normalized, chunks

    def _style(self, style_name):
        style = self._styles.get(style_name)
        if style is not None:
            return style
        try:
            with contextlib.redirect_stdout(sys.stderr):
                style = self.tts.get_voice_style(style_name)
        except (OSError, ValueError, KeyError) as error:
            raise WorkerError(
                "MODEL_PATH_MISSING",
                f"MODEL_PATH_MISSING: voice style {style_name}: {error}",
            ) from error
        self._styles[style_name] = style
        return style

    def synth(self, text, out_wav, voice_style):
        import numpy as np

        style_name = validate_voice_style(voice_style)
        self.load()
        normalized, chunks = self._chunks(text)
        style = self._style(style_name)
        started = time.perf_counter()
        pcm_chunks = []
        with contextlib.redirect_stdout(sys.stderr):
            for chunk in chunks:
                wav, _duration = self.tts.synthesize(
                    chunk,
                    voice_style=style,
                    total_steps=TOTAL_STEPS,
                    speed=SPEED,
                    lang=LANG,
                    max_chunk_length=MAX_CHUNK_CHARS,
                    silence_duration=0.0,
                )
                waveform = np.asarray(wav, dtype=np.float32).reshape(-1)
                if waveform.size == 0 or not np.isfinite(waveform).all():
                    raise WorkerError("SYNTH_INVALID_AUDIO",
                                      "SYNTH_INVALID_AUDIO: empty or non-finite speech")
                pcm_chunks.append(
                    (np.clip(waveform, -1.0, 1.0) * 32767.0).astype("<i2").tobytes()
                )
        try:
            pcm = concat_pcm_chunks(pcm_chunks, self.sample_rate, silence_ms=SILENCE_MS)
            target = write_wav_atomic(out_wav, pcm, self.sample_rate)
        except ValueError as error:
            raise WorkerError("SYNTH_INVALID_AUDIO",
                              f"SYNTH_INVALID_AUDIO: {error}") from error
        frames = len(pcm) // 2
        return {
            "wavPath": str(target),
            "durationMs": round(frames * 1000 / self.sample_rate),
            "elapsedMs": round((time.perf_counter() - started) * 1000),
            "loadMs": self.last_load_ms,
            "sampleRate": self.sample_rate,
            "channels": 1,
            "sampleWidth": 2,
            "frames": frames,
            "bytes": target.stat().st_size,
            "chunks": len(chunks),
            "chunkCharacters": [len(chunk) for chunk in chunks],
            "characters": len(normalized),
            "voiceStyle": style_name,
            "speakerSource": f"supertonic3_preset_{style_name}",
            "device": DEVICE,
            "usesGpu": False,
            "vramAllocatedMb": 0,
            "offline": True,
            "blockedEvents": list(BLOCKED_EVENTS),
        }


def handle(engine, default_voice_style, request):
    match request.get("op"):  # noqa: MATCH_OK - untrusted JSON op string; unknown ops raise WorkerError
        case "ping":
            return {"pong": True, "device": DEVICE, "usesGpu": False,
                    "vramAllocatedMb": 0, "offline": True,
                    "blockedEvents": list(BLOCKED_EVENTS)}, False
        case "check":
            engine.load()
            return engine.status(), False
        case "synth":
            text = request.get("text")
            if not isinstance(text, str) or not text.strip():
                raise WorkerError("INVALID_TEXT", "INVALID_TEXT: text is required")
            out_wav = request.get("outWav")
            if not isinstance(out_wav, str) or not out_wav:
                raise WorkerError("INVALID_TEXT", "INVALID_TEXT: outWav is required")
            style = request.get("voiceStyle", default_voice_style)
            return engine.synth(text, Path(out_wav), style), False
        case "unload":
            return engine.unload(), False
        case "shutdown":
            return {"shutdown": True}, True
        case _:
            raise WorkerError("UNKNOWN_OP", f"UNKNOWN_OP: {request.get('op')}")


def serve(args, voice_style):
    location = require_model(Path(args.model_dir))
    engine = Supertonic3Engine(location, voice_style)
    emit(None, "ready", modelDir=str(location.source), loadDir=str(location.load),
         device=DEVICE, usesGpu=False, vramAllocatedMb=0, offline=True,
         voiceStyle=voice_style, voiceStyles=list(VOICE_STYLES), pid=os.getpid(),
         blockedEvents=list(BLOCKED_EVENTS))
    for line in sys.stdin:
        if not line.strip():
            continue
        request_id = None
        try:
            request = parse_request(line)
            request_id = request.get("id")
            result, stop = handle(engine, voice_style, request)
            emit(request_id, "done", result=result)
            if stop:
                return 0
        except WorkerError as error:
            fail(error.code, error.reason, request_id)
            if error.code in FATAL_CODES:
                return 1
        except NetworkForbidden as error:
            fail("NetworkForbidden", str(error), request_id)
            return 1
        except Exception as error:  # noqa: BROAD_EXCEPT_OK - boundary: one bad request must not kill the worker
            fail("WORKER_FAILURE", f"{type(error).__name__}: {error}", request_id)
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(description="Supertonic 3 offline stdio worker (CPU)")
    parser.add_argument("--model-dir", required=True)
    parser.add_argument("--voice-style", default=DEFAULT_VOICE_STYLE)
    args = parser.parse_args(argv)
    try:
        voice_style = validate_voice_style(args.voice_style)
        return serve(args, voice_style)
    except WorkerError as error:
        fail(error.code, error.reason)
        return 1
    except NetworkForbidden as error:
        fail("NetworkForbidden", str(error))
        return 1
    except Exception as error:  # noqa: BROAD_EXCEPT_OK - top-level boundary
        fail("WORKER_STARTUP_FAILED", f"{type(error).__name__}: {error}")
        return 1


if __name__ == "__main__":
    sys.exit(main())
