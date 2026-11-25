"""Fish-Speech 1.5 stdio synthesis worker. Offline-only; owner reference or nothing."""

import argparse
import contextlib
import gc
import json
import os
import sys
import time
import wave
from pathlib import Path

# Shared with voice/stt/worker.py; both workers are launched as scripts, so the sibling
# directory has to be importable explicitly.
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "stt"))
from model_cache import ModelCacheError, missing_files, prepare_model_dir  # noqa: E402

for _key in ("HF_HUB_OFFLINE", "TRANSFORMERS_OFFLINE", "HF_DATASETS_OFFLINE", "HF_HUB_DISABLE_TELEMETRY"):
    os.environ[_key] = "1"
os.environ["TOKENIZERS_PARALLELISM"] = "false"


class NetworkForbidden(RuntimeError):
    """Raised by the audit hook when a dependency attempts a socket call."""


def _forbid_network(event, _args):
    if event in ("socket.connect", "socket.connect_ex", "socket.bind", "socket.getaddrinfo"):
        raise NetworkForbidden("Network access is forbidden in the Fish-Speech worker")


sys.addaudithook(_forbid_network)

MODEL_FILES = ("config.json", "model.pth", "tokenizer.tiktoken",
               "firefly-gan-vq-fsq-8x1024-21hz-generator.pth")
DECODER_CONFIG = "firefly_gan_vq"
DECODER_CHECKPOINT = "firefly-gan-vq-fsq-8x1024-21hz-generator.pth"
APPROVED_REFERENCE = (Path(__file__).resolve().parents[1] / "models" / "fish-speech" / "reference-owner.wav").resolve()
OUTPUT = sys.stdout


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


def require_reference(path):
    """The owner-voice gate. Missing or unreadable means no synthesis, never a substitute."""
    if not path.is_file():
        raise WorkerError("PENDING_OWNER_VOICE_SAMPLE", f"REFERENCE_AUDIO_MISSING: {path}")
    if path.stat().st_size < 1024:
        raise WorkerError("REFERENCE_AUDIO_INVALID", f"REFERENCE_AUDIO_INVALID: {path}")
    with path.open("rb") as stream:
        header = stream.read(12)
    if header[:4] != b"RIFF" or header[8:12] != b"WAVE":
        raise WorkerError("REFERENCE_AUDIO_INVALID", f"REFERENCE_AUDIO_NOT_WAV: {path}")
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


def write_wav(path, pcm, sample_rate):
    path.parent.mkdir(parents=True, exist_ok=True)
    partial = path.with_name(path.name + ".part")
    with wave.open(str(partial), "wb") as stream:
        stream.setnchannels(1)
        stream.setsampwidth(2)
        stream.setframerate(sample_rate)
        stream.writeframes(pcm)
    os.replace(partial, path)


class FishEngine:
    """Owns both Fish-Speech models so unload can genuinely return GPU memory."""

    def __init__(self, location, device, precision_name):
        self.location = location
        self.device = device
        self.precision_name = precision_name
        self.engine = None
        self.queue = None
        self.torch = None
        self.sample_rate = 44_100

    def load(self):
        if self.engine is not None:
            return self
        import torch
        from fish_speech.inference_engine import TTSInferenceEngine
        from fish_speech.models.text2semantic.inference import launch_thread_safe_queue
        from fish_speech.models.vqgan.inference import load_model as load_decoder

        precision = {"bfloat16": torch.bfloat16, "float16": torch.float16}[self.precision_name]
        if self.device.startswith("cuda") and not torch.cuda.is_available():
            raise WorkerError("CUDA_UNAVAILABLE", "Fish-Speech requires the approved CUDA runtime")
        with contextlib.redirect_stdout(sys.stderr):
            self.queue = launch_thread_safe_queue(
                checkpoint_path=str(self.location.load), device=self.device,
                precision=precision, compile=False)
            decoder = load_decoder(config_name=DECODER_CONFIG,
                                   checkpoint_path=str(self.location.load / DECODER_CHECKPOINT),
                                   device=self.device)
        self.sample_rate = int(decoder.spec_transform.sample_rate)
        self.engine = TTSInferenceEngine(llama_queue=self.queue, decoder_model=decoder,
                                         precision=precision, compile=False)
        self.torch = torch
        return self

    def unload(self):
        if self.queue is not None:
            self.queue.put(None)  # Ends the model thread, releasing its weights.
        self.engine = None
        self.queue = None
        self.torch = None
        gc.collect()
        if "torch" in sys.modules:
            import torch

            if torch.cuda.is_available():
                torch.cuda.empty_cache()
        return {"unloaded": True}

    def status(self):
        torch = self.torch
        allocated = torch.cuda.memory_allocated() / 1024**2 if torch.cuda.is_available() else 0
        return {"loaded": True, "device": torch.cuda.get_device_name(0),
                "torch": torch.__version__, "cuda": torch.version.cuda,
                "sampleRate": self.sample_rate, "vramAllocatedMb": round(allocated),
                "offline": True, "modelDir": str(self.location.source),
                "loadDir": str(self.location.load)}

    def synth(self, text, reference, out_wav):
        import numpy as np
        from fish_speech.utils.schema import ServeReferenceAudio, ServeTTSRequest

        self.load()
        started = time.perf_counter()
        request = ServeTTSRequest(
            text=text,
            references=[ServeReferenceAudio(audio=reference.read_bytes(), text="")],
            max_new_tokens=1024, chunk_length=200, top_p=0.7, repetition_penalty=1.2,
            temperature=0.7, streaming=False, format="wav", normalize=True,
            use_memory_cache="off")
        audio = None
        with contextlib.redirect_stdout(sys.stderr):
            for result in self.engine.inference(request):
                if result.code == "error":
                    raise WorkerError("SYNTH_FAILED", f"SYNTH_FAILED: {result.error}")
                if result.code == "final" and result.audio is not None:
                    sample_rate, audio = result.audio
                    self.sample_rate = int(sample_rate)
        if audio is None:
            raise WorkerError("SYNTH_EMPTY", "SYNTH_EMPTY: no audio generated")
        waveform = np.asarray(audio, dtype=np.float32).reshape(-1)
        if waveform.size == 0 or not np.isfinite(waveform).all():
            raise WorkerError("SYNTH_INVALID_AUDIO", "SYNTH_INVALID_AUDIO")
        pcm = (np.clip(waveform, -1.0, 1.0) * 32767.0).astype("<i2").tobytes()
        write_wav(out_wav, pcm, self.sample_rate)
        return {"wavPath": str(out_wav), "durationMs": round(waveform.size / self.sample_rate * 1000),
                "elapsedMs": round((time.perf_counter() - started) * 1000),
                "sampleRate": self.sample_rate, "channels": 1, "bytes": out_wav.stat().st_size}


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
    match request.get("op"):  # noqa: MATCH_OK — untrusted JSON op string; unknown ops raise WorkerError
        case "ping":
            return {"pong": True}, False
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
    engine = FishEngine(location, args.device, args.precision)
    emit(None, "ready", modelDir=str(location.source), loadDir=str(location.load),
         device=args.device, offline=True,
         referenceWav=str(pinned) if pinned else None)
    for line in sys.stdin:
        if not line.strip():
            continue
        request = json.loads(line)
        request_id = request.get("id")
        try:
            result, stop = handle(engine, pinned, approved, request)
            emit(request_id, "done", result=result)
            if stop:
                return 0
        except WorkerError as error:
            fail(error.code, error.reason, request_id)
            if error.code in ("PENDING_OWNER_VOICE_SAMPLE", "REFERENCE_PATH_NOT_APPROVED"):
                return 1  # Fail closed: a missing or unapproved owner sample must never fall back.
        except Exception as error:  # noqa: BROAD_EXCEPT_OK - boundary: one bad request must not kill the worker
            fail("WORKER_FAILURE", f"{type(error).__name__}: {error}", request_id)
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(description="Fish-Speech 1.5 offline stdio worker")
    parser.add_argument("--model-dir", required=True)
    parser.add_argument("--reference", default=None)
    parser.add_argument("--device", default="cuda")
    parser.add_argument("--precision", default="bfloat16", choices=("bfloat16", "float16"))
    args = parser.parse_args(argv)
    try:
        return serve(args)
    except WorkerError as error:
        fail(error.code, error.reason)
        return 1
    except Exception as error:  # noqa: BROAD_EXCEPT_OK - top-level boundary
        fail("WORKER_STARTUP_FAILED", f"{type(error).__name__}: {error}")
        return 1


if __name__ == "__main__":
    sys.exit(main())
