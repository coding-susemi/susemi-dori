"""Owner-conditioned XTTS2 stdio worker. Pinned artifacts only; no network, no built-in speaker."""

import argparse
import base64
import contextlib
import fcntl
import hashlib
import json
import os
import sys
import time
import traceback
from pathlib import Path
from typing import assert_never

for _key in ("HF_HUB_OFFLINE", "TRANSFORMERS_OFFLINE", "HF_DATASETS_OFFLINE", "HF_HUB_DISABLE_TELEMETRY"):
    os.environ[_key] = "1"
os.environ["TOKENIZERS_PARALLELISM"] = "false"


class NetworkForbidden(RuntimeError):
    """Raised by the audit hook when a dependency attempts a socket call."""


def _forbid_network(event, _args):
    if event in ("socket.connect", "socket.connect_ex", "socket.bind", "socket.getaddrinfo"):
        raise NetworkForbidden("Network access is forbidden in the XTTS worker")


sys.addaudithook(_forbid_network)

CHECKPOINT = Path("/opt/voice-cache/xtts-publisher-6c2b0d75eae4/model.pth")
SUPPORT = Path("/opt/voice-cache/xtts")
CHECKPOINT_BYTES = 1867929118
CHECKPOINT_SHA256 = "c7ea20001c6a0a841c77e252d8409f6a74fb423e79b3206a0771ba5989776187"
SUPPORT_FILES = (
    ("config.json", 4368, "git", "3224e97bddc5facc012f8c7668b47c8f2dc30065"),
    ("vocab.json", 361219, "git", "77b4748525aad284e548729ef7af162b929b0fff"),
    ("speakers_xtts.pth", 7754818, "sha256",
     "f0f6137c19a4eab0cbbe4c99b5babacf68b1746e50da90807708c10e645b943b"),
)
SAMPLE_RATE = 24_000
LANGUAGE = "ko"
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


def verify_pins(checkpoint):
    """Mirror src/adapters/local-audio/worker.py (read-only by policy) before deserializing anything."""
    support = {}
    for name, size, algorithm, expected in SUPPORT_FILES:
        data = (SUPPORT / name).read_bytes()
        if len(data) != size:
            raise WorkerError("XTTS_INTEGRITY", f"XTTS artifact size mismatch: {name}")
        digest = hashlib.sha1(usedforsecurity=False) if algorithm == "git" else hashlib.sha256()
        if algorithm == "git":
            digest.update(f"blob {size}\0".encode())
        digest.update(data)
        if digest.hexdigest() != expected:
            raise WorkerError("XTTS_INTEGRITY", f"XTTS artifact digest mismatch: {name}")
        support[name] = data
    if os.fstat(checkpoint.fileno()).st_size != CHECKPOINT_BYTES:
        raise WorkerError("XTTS_INTEGRITY", "XTTS checkpoint size mismatch")
    if hashlib.file_digest(checkpoint, "sha256").hexdigest() != CHECKPOINT_SHA256:
        raise WorkerError("XTTS_INTEGRITY", "XTTS checkpoint digest mismatch")
    checkpoint.seek(0)
    return support


@contextlib.contextmanager
def sealed_support(data):
    """Expose verified bytes as an immutable Linux in-memory file."""
    fd = os.memfd_create("xtts-support", os.MFD_CLOEXEC | os.MFD_ALLOW_SEALING)
    with os.fdopen(fd, "w+b") as stream:
        stream.write(data)
        stream.flush()
        fcntl.fcntl(fd, fcntl.F_ADD_SEALS,
                    fcntl.F_SEAL_WRITE | fcntl.F_SEAL_GROW | fcntl.F_SEAL_SHRINK | fcntl.F_SEAL_SEAL)
        yield f"/proc/self/fd/{fd}"


def xtts_config(data):
    from TTS.tts.configs.xtts_config import XttsConfig

    config = XttsConfig()
    config.deserialize(json.loads(data))
    config.check_values()
    return config


def readonly_xtts_type(checkpoint):
    """Keep XTTS's installed compatibility logic while replacing its resaving reader."""
    import torch
    from TTS.config.shared_configs import BaseDatasetConfig
    from TTS.tts.configs.xtts_config import XttsArgs, XttsAudioConfig, XttsConfig
    from TTS.tts.models.xtts import Xtts

    class ReadOnlyXtts(Xtts):
        def _load_checkpoint(self, model_path):
            if os.fspath(model_path) != f"/proc/self/fd/{checkpoint.fileno()}":
                raise WorkerError("XTTS_INTEGRITY", "XTTS checkpoint descriptor mismatch")
            checkpoint.seek(0)
            with torch.serialization.safe_globals([
                (XttsArgs, "TTS.tts.models.xtts.XttsArgs"),
                (XttsAudioConfig, "TTS.tts.models.xtts.XttsAudioConfig"),
                BaseDatasetConfig, XttsConfig,
            ]):
                return torch.load(checkpoint, map_location="cpu", weights_only=True)["model"]

    return ReadOnlyXtts


def load_reference_audio(audiopath, sampling_rate):
    """Decode with libsndfile: torchaudio's torchcodec backend cannot load FFmpeg in this offline env."""
    import soundfile
    import torch
    import torchaudio

    data, source_rate = soundfile.read(str(audiopath), dtype="float32", always_2d=True)
    audio = torch.from_numpy(data.T).contiguous()
    if audio.shape[0] > 1:
        audio = torch.mean(audio, dim=0, keepdim=True)
    if source_rate != sampling_rate:
        audio = torchaudio.functional.resample(audio, source_rate, sampling_rate)
    audio.clip_(-1, 1)
    return audio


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


class XttsEngine:
    """Owns the pinned model and the owner-reference conditioning latents."""

    def __init__(self, reference):
        self.reference = reference
        self.model = None
        self.torch = None
        self.conditioning = {}

    def load(self):
        if self.model is not None:
            return self
        import torch

        with contextlib.redirect_stdout(sys.stderr):
            torch.set_num_threads(4)
            if not torch.cuda.is_available():
                raise WorkerError("CUDA_UNAVAILABLE", "XTTS requires the approved CUDA runtime")
            checkpoint = CHECKPOINT.open("rb")
            support = verify_pins(checkpoint)
            config = xtts_config(support["config.json"])
            model = readonly_xtts_type(checkpoint)(config)
            try:
                with sealed_support(support["vocab.json"]) as vocab, \
                        sealed_support(support["speakers_xtts.pth"]) as speakers:
                    model.load_checkpoint(config, checkpoint_path=f"/proc/self/fd/{checkpoint.fileno()}",
                                          vocab_path=vocab, speaker_file_path=speakers, use_deepspeed=False)
            finally:
                checkpoint.close()
        model.cuda().eval()  # Xtts.eval() returns None, so keep the module itself.
        self.model = model
        self.torch = torch
        return self

    def conditioning_for(self, reference):
        cached = self.conditioning.get(reference)
        if cached is not None:
            return cached
        from TTS.tts.models import xtts as xtts_module

        # torchaudio's torchcodec backend cannot load FFmpeg in this offline env; decode with libsndfile.
        xtts_module.load_audio = load_reference_audio
        with contextlib.redirect_stdout(sys.stderr):
            gpt_cond_latent, speaker_embedding = self.model.get_conditioning_latents(
                audio_path=[str(reference)])
        self.conditioning[reference] = (gpt_cond_latent, speaker_embedding)
        return self.conditioning[reference]

    def synth(self, text, emit_chunk):
        import numpy as np

        self.load()
        started = time.perf_counter()
        total = 0
        with contextlib.redirect_stdout(sys.stderr), self.torch.inference_mode():
            gpt_cond_latent, speaker_embedding = self.conditioning_for(self.reference)
            for chunk in self.model.inference_stream(
                    text, LANGUAGE, gpt_cond_latent, speaker_embedding, stream_chunk_size=20):
                audio = chunk.detach().float().cpu().numpy().reshape(-1)
                if not np.isfinite(audio).all():
                    raise WorkerError("SYNTH_INVALID_AUDIO", "SYNTH_INVALID_AUDIO: non-finite audio")
                pcm = (np.clip(audio, -1.0, 1.0) * 32767.0).astype("<i2").tobytes()
                total += len(pcm)
                emit_chunk(pcm)
        if total == 0:
            raise WorkerError("SYNTH_EMPTY", "SYNTH_EMPTY: no audio generated")
        return {"durationMs": round(total / 2 / SAMPLE_RATE * 1000),
                "elapsedMs": round((time.perf_counter() - started) * 1000),
                "sampleRate": SAMPLE_RATE, "channels": 1, "bytes": total,
                "referenceWav": str(self.reference),
                "speakerSource": "owner_reference_conditioning"}


def handle(engine, request):
    match request.get("op"):
        case "synth":
            text = request.get("text")
            if not isinstance(text, str) or not text.strip():
                raise WorkerError("INVALID_TEXT", "INVALID_TEXT: text is required")
            return engine.synth(text, lambda pcm: emit(
                request["id"], "pcm", pcm=base64.b64encode(pcm).decode("ascii"),
                sampleRate=SAMPLE_RATE, channels=1, encoding="s16le"))
        case "shutdown":
            return None
        case unreachable:
            assert_never(unreachable)


def serve(args):
    voice_dir = Path(args.voice_dir).resolve()
    reference = Path(args.reference).resolve()
    approved = voice_dir / "models" / "fish-speech" / "reference-owner.wav"
    if reference != approved:
        raise WorkerError("REFERENCE_PATH_NOT_APPROVED",
                          f"REFERENCE_PATH_NOT_APPROVED: {reference} (approved: {approved})")
    require_reference(reference)
    engine = XttsEngine(reference)
    emit(None, "ready", referenceWav=str(reference),
         speakerSource="owner_reference_conditioning", sampleRate=SAMPLE_RATE)
    for line in sys.stdin:
        if not line.strip():
            continue
        request = json.loads(line)
        request_id = request.get("id")
        try:
            result = handle(engine, request)
            if request.get("op") == "shutdown":
                return 0
            emit(request_id, "done", result=result)
        except WorkerError as error:
            fail(error.code, error.reason, request_id)
            if error.code in ("PENDING_OWNER_VOICE_SAMPLE", "REFERENCE_PATH_NOT_APPROVED"):
                return 1
        except Exception as error:  # noqa: BROAD_EXCEPT_OK - boundary: one bad request must not kill the worker
            traceback.print_exc(file=sys.stderr)
            fail("WORKER_FAILURE", f"{type(error).__name__}: {error}", request_id)
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(description="Owner-conditioned XTTS2 offline stdio worker")
    parser.add_argument("--voice-dir", required=True)
    parser.add_argument("--reference", required=True)
    args = parser.parse_args(argv)
    try:
        return serve(args)
    except WorkerError as error:
        fail(error.code, error.reason)
        return 1
    except Exception as error:  # noqa: BROAD_EXCEPT_OK - top-level boundary
        traceback.print_exc(file=sys.stderr)
        fail("WORKER_STARTUP_FAILED", f"{type(error).__name__}: {error}")
        return 1


if __name__ == "__main__":
    sys.exit(main())
