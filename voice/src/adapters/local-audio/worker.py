"""Pinned local stdio workers. No network/download API, microphone, or body access."""
import base64
import contextlib
from dataclasses import dataclass
import fcntl
import hashlib
import importlib.metadata
import json
import os
from pathlib import Path
import queue
import sys
import threading
import traceback
from typing import BinaryIO

# Reject all sockets even if a dependency ignores its offline flags.
def audit(event, args):
    if event in ("socket.connect", "socket.connect_ex", "socket.bind", "socket.getaddrinfo"):
        raise RuntimeError("External services are forbidden in the local audio worker")


sys.addaudithook(audit)
for key in ("HF_HUB_OFFLINE", "TRANSFORMERS_OFFLINE", "HF_DATASETS_OFFLINE"):
    os.environ[key] = "1"
os.environ["TOKENIZERS_PARALLELISM"] = "false"
mode, root = sys.argv[1:3]
XTTS_CHECKPOINT = Path("/opt/voice-cache/xtts-publisher-6c2b0d75eae4/model.pth")
XTTS_SUPPORT = Path("/opt/voice-cache/xtts")
XTTS_REVISION = "6c2b0d75eae4b7047358e3b6bd9325f857d43f77"
XTTS_SHA256 = "c7ea20001c6a0a841c77e252d8409f6a74fb423e79b3206a0771ba5989776187"


class XttsIntegrityError(RuntimeError):
    """A local XTTS artifact differs from its pinned publisher identity."""


@dataclass(frozen=True, slots=True)
class XttsSupport:
    config: bytes
    vocab: bytes
    speakers: bytes


def verify_support(support: Path) -> XttsSupport:
    """Return the exact publisher-verified support bytes."""
    verified = {}
    for name, size, algorithm, expected in (
        ("config.json", 4368, "git", "3224e97bddc5facc012f8c7668b47c8f2dc30065"),
        ("vocab.json", 361219, "git", "77b4748525aad284e548729ef7af162b929b0fff"),
        ("speakers_xtts.pth", 7754818, "sha256", "f0f6137c19a4eab0cbbe4c99b5babacf68b1746e50da90807708c10e645b943b"),
    ):
        data = (support / name).read_bytes()
        if len(data) != size:
            raise XttsIntegrityError(f"XTTS artifact size mismatch: {name}")
        digest = hashlib.sha1(usedforsecurity=False) if algorithm == "git" else hashlib.sha256()
        if algorithm == "git":
            digest.update(f"blob {size}\0".encode())
        digest.update(data)
        if digest.hexdigest() != expected:
            raise XttsIntegrityError(f"XTTS artifact digest mismatch: {name}")
        verified[name] = data
    return XttsSupport(verified["config.json"], verified["vocab.json"], verified["speakers_xtts.pth"])


def verify_xtts(checkpoint: BinaryIO, support: Path) -> XttsSupport:
    """Check each publisher artifact before importing or deserializing the model."""
    verified = verify_support(support)
    if os.fstat(checkpoint.fileno()).st_size != 1867929118:
        raise XttsIntegrityError("XTTS checkpoint size mismatch")
    if hashlib.file_digest(checkpoint, "sha256").hexdigest() != XTTS_SHA256:
        raise XttsIntegrityError("XTTS checkpoint digest mismatch")
    checkpoint.seek(0)
    return verified


@contextlib.contextmanager
def sealed_support(data: bytes):
    """Expose verified bytes as an immutable Linux in-memory file."""
    fd = os.memfd_create("xtts-support", os.MFD_CLOEXEC | os.MFD_ALLOW_SEALING)
    with os.fdopen(fd, "w+b") as stream:
        stream.write(data)
        stream.flush()
        fcntl.fcntl(fd, fcntl.F_ADD_SEALS,
                    fcntl.F_SEAL_WRITE | fcntl.F_SEAL_GROW | fcntl.F_SEAL_SHRINK | fcntl.F_SEAL_SEAL)
        yield f"/proc/self/fd/{fd}"


def xtts_config(data: bytes):
    from TTS.tts.configs.xtts_config import XttsConfig

    config = XttsConfig()
    config.deserialize(json.loads(data))
    config.check_values()
    return config


def readonly_xtts_type(checkpoint: BinaryIO):
    """Keep XTTS's installed compatibility logic while replacing its resaving reader."""
    import torch
    from TTS.config.shared_configs import BaseDatasetConfig
    from TTS.tts.configs.xtts_config import XttsArgs, XttsAudioConfig, XttsConfig
    from TTS.tts.models.xtts import Xtts

    class ReadOnlyXtts(Xtts):
        def _load_checkpoint(self, model_path):
            if os.fspath(model_path) != f"/proc/self/fd/{checkpoint.fileno()}":
                raise XttsIntegrityError("XTTS checkpoint descriptor mismatch")
            checkpoint.seek(0)
            with torch.serialization.safe_globals([
                (XttsArgs, "TTS.tts.models.xtts.XttsArgs"),
                (XttsAudioConfig, "TTS.tts.models.xtts.XttsAudioConfig"),
                BaseDatasetConfig, XttsConfig,
            ]):
                return torch.load(checkpoint, map_location="cpu", weights_only=True)["model"]

    return ReadOnlyXtts


if mode == "verify-tts":
    with Path(root).open("rb") as checkpoint:
        verify_xtts(checkpoint, Path(sys.argv[3]))
    print(json.dumps({"status": "VERIFIED", "revision": XTTS_REVISION, "sha256": XTTS_SHA256}))
    sys.exit(0)

requests = queue.Queue(maxsize=64)
output = sys.stdout


def emit(request, kind, **values):
    print(json.dumps({"id": request["id"], "type": kind,
                      "generation": request.get("generation"), **values}),
          file=output, flush=True)


def read_requests():
    for line in sys.stdin:
        request = json.loads(line)
        if request["op"] == "cancel":
            # Terminate ONLY this owned worker, including any native generation.
            # No callback can relabel its output with a subsequent turn generation.
            os._exit(0)
        requests.put(request)
    os._exit(0)


threading.Thread(target=read_requests, daemon=True).start()
try:
    if mode == "tts":
        checkpoint = XTTS_CHECKPOINT.open("rb")
        support_files = verify_xtts(checkpoint, XTTS_SUPPORT)
    with contextlib.redirect_stdout(sys.stderr):
        import numpy as np
        import torch

        torch.set_num_threads(4)
        if not torch.cuda.is_available():
            raise RuntimeError("Approved CUDA runtime unavailable")
        if mode == "asr":
            if importlib.metadata.version("qwen-asr") != "0.0.6":
                raise RuntimeError("ASR package pin mismatch")
            from qwen_asr import Qwen3ASRModel
            model = Qwen3ASRModel.from_pretrained(
                str(Path(root) / "Qwen3-ASR-0.6B" /
                    "5eb144179a02acc5e5ba31e748d22b0cf3e303b0"),
                dtype=torch.bfloat16, device_map="cuda:0", local_files_only=True,
                max_inference_batch_size=1, max_new_tokens=128)
            chunks = []
            frames = 0
            current_generation = None
        elif mode == "chat":
            if importlib.metadata.version("transformers") != "4.57.6":
                raise RuntimeError("Chat package pin mismatch")
            from transformers import AutoModelForCausalLM, AutoTokenizer, TextIteratorStreamer
            path = str(Path(root) / "Qwen3-0.6B" /
                       "c1899de289a04d12100db370d81485cdf75e47ca")
            tokenizer = AutoTokenizer.from_pretrained(path, local_files_only=True)
            model = AutoModelForCausalLM.from_pretrained(
                path, local_files_only=True, dtype=torch.bfloat16,
                device_map="cuda:0", attn_implementation="sdpa")
        elif mode == "tts":
            if importlib.metadata.version("coqui-tts") != "0.28.0":
                raise RuntimeError("TTS package pin mismatch")
            config = xtts_config(support_files.config)
            model = readonly_xtts_type(checkpoint)(config)
            try:
                with sealed_support(support_files.vocab) as vocab, sealed_support(support_files.speakers) as speakers:
                    model.load_checkpoint(config, checkpoint_path=f"/proc/self/fd/{checkpoint.fileno()}",
                                          vocab_path=vocab, speaker_file_path=speakers, use_deepspeed=False)
            finally:
                checkpoint.close()
            model.cuda().eval()
            speaker = model.speaker_manager.speakers["Ana Florence"]
        else:
            raise ValueError("Unknown local worker mode")
    while True:
        request = requests.get()
        with contextlib.redirect_stdout(sys.stderr), torch.inference_mode():
            if mode == "asr" and request["op"] in ("frame", "final"):
                if request.get("start"):
                    chunks, frames, current_generation = [], 0, request["generation"]
                if request["generation"] != current_generation:
                    raise ValueError("ASR turn generation mismatch")
                if request["op"] == "frame":
                    raw = base64.b64decode(request["pcm"], validate=True)
                    if len(raw) != 640:
                        raise ValueError("ASR requires 20 ms mono 16k PCM16")
                    chunks.append(raw)
                    frames += 1
                # The installed transformers backend is not vLLM native streaming.
                # Re-decode bounded accumulated PCM for replaceable partial hypotheses.
                final = request["op"] == "final"
                result = None
                if chunks and (final or frames % 25 == 0):
                    audio = np.frombuffer(b"".join(chunks), dtype="<i2").astype(np.float32) / 32768
                    text = model.transcribe(audio=(audio, 16000), language="Korean")[0].text
                    result = {"text": text, "final": final}
                    emit(request, "transcript", **result)
                if final:
                    chunks = []
                emit(request, "done", result=result)
            elif mode == "chat" and request["op"] == "generate":
                prompt = tokenizer.apply_chat_template(
                    [{"role": "system", "content": request["policy"] + " 한국어로 짧게 답하세요."},
                     {"role": "user", "content": request["text"]}],
                    tokenize=False, add_generation_prompt=True, enable_thinking=False)
                inputs = tokenizer(prompt, return_tensors="pt").to("cuda:0")
                streamer = TextIteratorStreamer(tokenizer, skip_prompt=True, skip_special_tokens=True)
                errors = []

                def generate():
                    try:
                        with torch.inference_mode():
                            model.generate(**inputs, max_new_tokens=80, do_sample=False, streamer=streamer)
                    except BaseException as error:
                        errors.append(error)
                        streamer.end()

                thread = threading.Thread(target=generate)
                thread.start()
                for text in streamer:
                    if text:
                        emit(request, "token", text=text)
                thread.join()
                if errors:
                    raise errors[0]
                emit(request, "done", result={"generated": True})
            elif mode == "tts" and request["op"] == "synth":
                for chunk in model.inference_stream(
                        request["text"], "ko", speaker["gpt_cond_latent"],
                        speaker["speaker_embedding"], stream_chunk_size=20):
                    audio = chunk.detach().float().cpu().numpy().reshape(-1)
                    if not np.isfinite(audio).all():
                        raise ValueError("Non-finite TTS audio")
                    pcm = (np.clip(audio, -1, 1) * 32767).astype("<i2").tobytes()
                    emit(request, "pcm", pcm=base64.b64encode(pcm).decode("ascii"),
                         sampleRate=24000, channels=1, encoding="s16le")
                emit(request, "done", result={"synthesized": True})
            else:
                raise ValueError("Invalid local operation")
except BaseException as error:
    traceback.print_exc(file=sys.stderr)
    if "request" in globals():
        emit(request, "error", reason=str(error))
    sys.exit(1)
