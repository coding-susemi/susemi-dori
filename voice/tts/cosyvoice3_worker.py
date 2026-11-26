"""Fun-CosyVoice3-0.5B offline stdio synthesis worker.

The worker is launched by cosyvoice3_adapter.mjs inside the SusemiVoice-W1 WSL
distro with /opt/voice-envs/cosyvoice311/bin/python. It is offline-only: the
Hugging Face and Transformers offline flags are set and a ``sys.addaudithook``
raises ``NetworkForbidden`` on socket/HTTP audit events *before* any third-party
import runs. CosyVoice's optional ``wetext`` frontend still tries a modelscope
lookup while the front end is constructed; the hook blocks it at socket creation,
the front end falls back to ``text_frontend=''``, and every synthesis call passes
``text_frontend=False`` so Korean text preparation stays in ``ko_text.py``.

One approved owner reference conditions the voice. Any other path, a missing
sample, or a digest that is not the frozen owner sample fails closed; the worker
never substitutes another voice. Korean text is normalized and split by
``ko_text.py``, each chunk is synthesized with ``inference_cross_lingual``, and
the chunks are joined losslessly by ``wav_concat.py`` with a 120 ms pad.
"""

import argparse
import contextlib
import gc
import hashlib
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
# The batch ONNX path is absent from the 14-file model manifest. CosyVoice reads
# `onnx_path` once at import time (cosyvoice/utils/onnx.py) and would otherwise
# try to load speech_tokenizer_v3.batch.onnx, so it must not be inherited.
os.environ.pop("onnx_path", None)
assert os.environ.get("onnx_path") is None, "batch onnx must never be used"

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

COSYVOICE_SOURCE = Path(
    os.environ.get("COSYVOICE_SOURCE_DIR", "/opt/voice-cache/cosyvoice/source")
)
MATCHA_SOURCE = COSYVOICE_SOURCE / "third_party" / "Matcha-TTS"

# The explicit Todo 1 manifest: never a glob, so a new upstream file cannot
# silently change what the worker considers a complete model.
MODEL_FILES = (
    "cosyvoice3.yaml",
    "config.json",
    "configuration.json",
    "CosyVoice-BlankEN/config.json",
    "CosyVoice-BlankEN/generation_config.json",
    "CosyVoice-BlankEN/merges.txt",
    "CosyVoice-BlankEN/model.safetensors",
    "CosyVoice-BlankEN/tokenizer_config.json",
    "CosyVoice-BlankEN/vocab.json",
    "campplus.onnx",
    "speech_tokenizer_v3.onnx",
    "flow.pt",
    "hift.pt",
    "llm.pt",
)

PROMPT_PREFIX = "You are a helpful assistant.<|endofprompt|>"
APPROVED_REFERENCE = (
    Path(__file__).resolve().parents[1] / "models" / "fish-speech" / "reference-owner.wav"
).resolve()
APPROVED_REFERENCE_SHA256 = (
    "37674764d78098ee4f8c790682a4a54cb7a1c0dfda8e253de3307831b0ede40a"
)
MAX_CHUNK_CHARS = 120
SILENCE_MS = 120
MAX_CHUNKS = 100
OUTPUT = sys.stdout
# Reference-gate failures end the worker instead of falling back to another voice.
FATAL_REFERENCE_CODES = frozenset({
    "PENDING_OWNER_VOICE_SAMPLE",
    "REFERENCE_PATH_NOT_APPROVED",
    "REFERENCE_AUDIO_INVALID",
})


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


def approved_reference_path():
    """Return the single approved owner reference path anchored to this voice root."""
    return APPROVED_REFERENCE.resolve()


def assert_approved_reference(candidate, approved):
    """Reject any path other than the approved fixed reference before disk or inference."""
    approved_path = Path(approved).resolve()
    if not isinstance(candidate, (str, Path)) or not str(candidate):
        raise WorkerError(
            "REFERENCE_PATH_NOT_APPROVED",
            f"REFERENCE_PATH_NOT_APPROVED: {candidate!r} (approved: {approved_path})",
        )
    resolved = Path(candidate).resolve()
    if resolved != approved_path:
        raise WorkerError(
            "REFERENCE_PATH_NOT_APPROVED",
            f"REFERENCE_PATH_NOT_APPROVED: {resolved} (approved: {approved_path})",
        )
    return resolved


def _sha256(path):
    digest = hashlib.sha256()
    with Path(path).open("rb") as stream:
        for block in iter(lambda: stream.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def require_reference(path):
    """The owner-voice gate: exact approved sample, or no synthesis at all."""
    path = Path(path)
    if not path.is_file():
        raise WorkerError("PENDING_OWNER_VOICE_SAMPLE", f"REFERENCE_AUDIO_MISSING: {path}")
    digest = _sha256(path)
    if digest != APPROVED_REFERENCE_SHA256:
        raise WorkerError(
            "REFERENCE_AUDIO_INVALID",
            f"REFERENCE_AUDIO_SHA256_MISMATCH: {path} is {digest}, "
            f"approved {APPROVED_REFERENCE_SHA256}",
        )
    return path


def require_model(model_dir):
    """Fail closed on the authoritative tree, then resolve the offline ext4 read mirror."""
    missing = missing_files(model_dir, MODEL_FILES)
    if missing:
        raise WorkerError("MODEL_PATH_MISSING", f"MODEL_PATH_MISSING: {', '.join(missing)}")
    try:
        return prepare_model_dir(model_dir, MODEL_FILES)
    except ModelCacheError as error:
        raise WorkerError(error.code, error.reason) from error


def parse_request(line):
    """Parse one NDJSON request; malformed lines are reported, never fatal."""
    try:
        request = json.loads(line)
    except json.JSONDecodeError as error:
        raise WorkerError("INVALID_REQUEST", f"INVALID_REQUEST: {error.msg}") from error
    if not isinstance(request, dict):
        raise WorkerError("INVALID_REQUEST", "INVALID_REQUEST: expected a JSON object")
    return request


class CosyVoice3Engine:
    """Owns the CosyVoice3 wrapper so unload can genuinely return GPU memory."""

    def __init__(self, location, device="cuda"):
        self.location = location
        self.device = device
        self.cosyvoice = None
        self.torch = None
        self.sample_rate = 24_000
        self.text_frontend = None

    def load(self):
        if self.cosyvoice is not None:
            return self
        entry = COSYVOICE_SOURCE / "cosyvoice" / "cli" / "cosyvoice.py"
        if not entry.is_file():
            raise WorkerError(
                "COSYVOICE_SOURCE_MISSING",
                f"COSYVOICE_SOURCE_MISSING: {entry} (set COSYVOICE_SOURCE_DIR)",
            )
        for path in (str(MATCHA_SOURCE), str(COSYVOICE_SOURCE)):
            if path not in sys.path:
                sys.path.insert(0, path)

        import torch

        if self.device.startswith("cuda") and not torch.cuda.is_available():
            raise WorkerError("CUDA_UNAVAILABLE", "CosyVoice3 requires the approved CUDA runtime")
        from cosyvoice.cli.cosyvoice import CosyVoice3

        with contextlib.redirect_stdout(sys.stderr):
            model = CosyVoice3(
                model_dir=str(self.location.load),
                load_trt=False,
                load_vllm=False,
                fp16=True,
            )
        self.cosyvoice = model
        self.torch = torch
        self.sample_rate = int(model.sample_rate)
        self.text_frontend = getattr(model.frontend, "text_frontend", "")
        return self

    def unload(self):
        was_loaded = self.cosyvoice is not None
        model = self.cosyvoice
        self.cosyvoice = None  # Drops the LLM, flow, HiFT, and both ORT sessions.
        if model is not None:
            # Break the wrapper's own references so the weights are collectable even
            # when a foreign object holds the wrapper through a cycle.
            for attribute in ("model", "frontend"):
                try:
                    setattr(model, attribute, None)
                except Exception:  # noqa: BROAD_EXCEPT_OK - best-effort release of a foreign object
                    pass
        del model
        self.text_frontend = None
        gc.collect()
        torch = self.torch
        if torch is None and "torch" in sys.modules:
            torch = sys.modules["torch"]
        cuda = getattr(torch, "cuda", None)
        cuda_available = cuda is not None and cuda.is_available()
        if cuda_available:
            cuda.empty_cache()
            cuda.synchronize()
        allocated = cuda.memory_allocated() / 1024**2 if cuda_available else 0
        return {"unloaded": was_loaded, "vramAllocatedMb": round(allocated),
                "blockedEvents": list(BLOCKED_EVENTS)}

    def status(self):
        torch = self.torch
        if torch is None and "torch" in sys.modules:
            torch = sys.modules["torch"]
        cuda = getattr(torch, "cuda", None)
        cuda_available = cuda is not None and cuda.is_available()
        allocated = torch.cuda.memory_allocated() / 1024**2 if cuda_available else 0
        return {
            "loaded": self.cosyvoice is not None,
            "device": torch.cuda.get_device_name(0) if cuda_available else None,
            "usesGpu": True,
            "offline": True,
            "sampleRate": self.sample_rate,
            "vramAllocatedMb": round(allocated),
            "torch": getattr(torch, "__version__", None),
            "cuda": getattr(getattr(torch, "version", None), "cuda", None),
            "textFrontend": self.text_frontend,
            "modelDir": str(self.location.source),
            "loadDir": str(self.location.load),
            "onnxPathAbsent": os.environ.get("onnx_path") is None,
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

    def synth(self, text, reference, out_wav):
        import numpy as np

        self.load()
        normalized, chunks = self._chunks(text)
        torch = self.torch
        started = time.perf_counter()
        pcm_chunks = []
        with contextlib.redirect_stdout(sys.stderr):
            for chunk in chunks:
                produced = False
                for output in self.cosyvoice.inference_cross_lingual(
                    PROMPT_PREFIX + chunk,
                    str(reference),
                    stream=False,
                    text_frontend=False,
                ):
                    speech = output.get("tts_speech")
                    if speech is None:
                        continue
                    waveform = speech.detach().to(dtype=torch.float32).reshape(-1).cpu().numpy()
                    if waveform.size == 0 or not np.isfinite(waveform).all():
                        raise WorkerError("SYNTH_INVALID_AUDIO",
                                          "SYNTH_INVALID_AUDIO: empty or non-finite speech")
                    pcm_chunks.append(
                        (np.clip(waveform, -1.0, 1.0) * 32767.0).astype("<i2").tobytes()
                    )
                    produced = True
                if not produced:
                    raise WorkerError("SYNTH_EMPTY", "SYNTH_EMPTY: no audio generated")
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
            "sampleRate": self.sample_rate,
            "channels": 1,
            "bytes": target.stat().st_size,
            "chunks": len(chunks),
            "characters": len(normalized),
            "referenceWav": str(reference),
            "speakerSource": "owner_reference_conditioning",
            "blockedEvents": list(BLOCKED_EVENTS),
        }


def resolve_reference(request, pinned, approved):
    value = request.get("referenceWav")
    if value is not None:
        resolved = assert_approved_reference(value, approved)
        if pinned is not None and resolved != Path(pinned).resolve():
            raise WorkerError(
                "REFERENCE_PATH_NOT_APPROVED",
                f"REFERENCE_PATH_NOT_APPROVED: {resolved} (approved: {Path(pinned).resolve()})",
            )
        return require_reference(resolved)
    if pinned is None:
        raise WorkerError(
            "PENDING_OWNER_VOICE_SAMPLE",
            "REFERENCE_AUDIO_MISSING: no reference wav supplied",
        )
    return require_reference(Path(pinned).resolve())


def handle(engine, pinned, approved, request):
    match request.get("op"):  # noqa: MATCH_OK - untrusted JSON op string; unknown ops raise WorkerError
        case "ping":
            return {"pong": True, "blockedEvents": list(BLOCKED_EVENTS)}, False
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
            reference = resolve_reference(request, pinned, approved)
            return engine.synth(text, reference, Path(out_wav)), False
        case "unload":
            return engine.unload(), False
        case "shutdown":
            return {"shutdown": True}, True
        case _:
            raise WorkerError("UNKNOWN_OP", f"UNKNOWN_OP: {request.get('op')}")


def serve(args):
    approved = approved_reference_path()
    if args.reference is not None:
        assert_approved_reference(args.reference, approved)
    location = require_model(Path(args.model_dir))
    pinned = require_reference(approved) if args.reference is not None else None
    engine = CosyVoice3Engine(location, args.device)
    emit(None, "ready", modelDir=str(location.source), loadDir=str(location.load),
         device=args.device, offline=True, usesGpu=True, pid=os.getpid(),
         instance=args.instance,
         referenceWav=str(pinned) if pinned else None,
         blockedEvents=list(BLOCKED_EVENTS))
    for line in sys.stdin:
        if not line.strip():
            continue
        request_id = None
        try:
            request = parse_request(line)
            request_id = request.get("id")
            result, stop = handle(engine, pinned, approved, request)
            emit(request_id, "done", result=result)
            if stop:
                return 0
        except WorkerError as error:
            fail(error.code, error.reason, request_id)
            if error.code in FATAL_REFERENCE_CODES:
                return 1  # Fail closed: a missing or unapproved owner sample never falls back.
        except NetworkForbidden as error:
            fail("NetworkForbidden", str(error), request_id)
            return 1
        except Exception as error:  # noqa: BROAD_EXCEPT_OK - boundary: one bad request must not kill the worker
            fail("WORKER_FAILURE", f"{type(error).__name__}: {error}", request_id)
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(description="Fun-CosyVoice3-0.5B offline stdio worker")
    parser.add_argument("--model-dir", required=True)
    parser.add_argument("--reference", default=None)
    parser.add_argument("--device", default="cuda")
    parser.add_argument("--instance", default=None)
    args = parser.parse_args(argv)
    try:
        return serve(args)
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
