"""Silero VAD + faster-whisper large-v3 stdio worker.

Offline only: the two model trees are fixed local paths supplied by the caller,
every hub client is pinned offline, and any socket attempt is a hard error.
Protocol: one JSON request per stdin line, one JSON result/error line per request.
"""
import gc
import json
import math
import os
import sys
import time
import traceback
from pathlib import Path

from model_cache import ModelCacheError, missing_files, prepare_model_dir

os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["TRANSFORMERS_OFFLINE"] = "1"
os.environ["HF_DATASETS_OFFLINE"] = "1"
os.environ["TOKENIZERS_PARALLELISM"] = "false"
# WSL may start with a POSIX locale; Korean paths and transcripts must survive it.
sys.stdin.reconfigure(encoding="utf-8")
sys.stdout.reconfigure(encoding="utf-8", newline="\n")
sys.stderr.reconfigure(encoding="utf-8", errors="backslashreplace")


def reject_network(event, args):
    if event in ("socket.connect", "socket.connect_ex", "socket.bind", "socket.getaddrinfo"):
        raise RuntimeError("STT worker is offline: network access is forbidden")


sys.addaudithook(reject_network)

SAMPLE_RATE = 16_000
VAD_FRAME = 512
VAD_START_THRESHOLD = 0.5
VAD_END_THRESHOLD = 0.35
MIN_SPEECH_MS = 250
MIN_SILENCE_MS = 300
SPEECH_PAD_MS = 100
FRAME_MS = 1000 * VAD_FRAME / SAMPLE_RATE
WHISPER_FILES = ("config.json", "model.bin", "preprocessor_config.json", "tokenizer.json", "vocabulary.json")
VAD_FILES = ("silero_vad.jit",)
STATE = {"model": None, "vad": None, "gpu": None}


class WorkerError(Exception):
    def __init__(self, code, reason, missing=None):
        super().__init__(reason)
        self.code = code
        self.reason = reason
        self.missing = missing


def emit(message):
    sys.stdout.write(json.dumps(message, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def missing_artifacts(model_dir, vad_dir):
    return missing_files(model_dir, WHISPER_FILES) + missing_files(vad_dir, VAD_FILES)


def preload_cuda_libraries():
    """Expose torch's bundled cuBLAS/cuDNN wheels to CTranslate2's dlopen calls."""
    import ctypes
    import sysconfig

    root = Path(sysconfig.get_paths()["purelib"]) / "nvidia"
    if not root.is_dir():
        return []
    pending = [library for pattern in
               ("libcublasLt.so*", "libcublas.so*", "libcudnn_*.so*", "libcudnn.so*")
               for library in sorted(root.glob(f"*/lib/{pattern}"))]
    loaded = []
    while pending:
        deferred = []
        for library in pending:
            try:
                ctypes.CDLL(str(library), mode=ctypes.RTLD_GLOBAL)
            except OSError:
                deferred.append(library)
            else:
                loaded.append(library.name)
        if len(deferred) == len(pending):
            break
        pending = deferred
    return loaded


class SileroVad:
    def __init__(self, jit_path, device):
        import torch

        self._torch = torch
        self._device = device
        self._model = torch.jit.load(str(jit_path), map_location=device).eval()

    def probabilities(self, audio):
        """Speech probability per 32 ms frame, in order."""
        torch = self._torch
        self._model.reset_states()
        values = []
        with torch.inference_mode():
            for index in range(len(audio) // VAD_FRAME):
                frame = audio[index * VAD_FRAME:(index + 1) * VAD_FRAME]
                values.append(float(self._model(torch.from_numpy(frame).to(self._device),
                                                SAMPLE_RATE).item()))
        return values


def speech_segments(probabilities):
    """Merge frame probabilities into padded [startMs, endMs] speech spans."""
    runs, start = [], None
    for index, probability in enumerate(probabilities):
        if start is None:
            if probability >= VAD_START_THRESHOLD:
                start = index
        elif probability < VAD_END_THRESHOLD:
            runs.append((start, index))
            start = None
    if start is not None:
        runs.append((start, len(probabilities)))
    merged = []
    for begin, end in runs:
        if merged and (begin - merged[-1][1]) * FRAME_MS < MIN_SILENCE_MS:
            merged[-1] = (merged[-1][0], end)
        else:
            merged.append((begin, end))
    spans = []
    for begin, end in merged:
        if (end - begin) * FRAME_MS < MIN_SPEECH_MS:
            continue
        spans.append((max(0.0, begin * FRAME_MS - SPEECH_PAD_MS),
                      min(len(probabilities) * FRAME_MS, end * FRAME_MS + SPEECH_PAD_MS)))
    return spans


def read_wav(path):
    import numpy as np
    import soundfile
    from scipy.signal import resample_poly

    try:
        samples, rate = soundfile.read(str(path), dtype="float32", always_2d=True)
    except FileNotFoundError:
        raise WorkerError("WAV_NOT_FOUND", f"wav file not found: {path}") from None
    except Exception as error:
        raise WorkerError("WAV_UNREADABLE", f"cannot read wav {path}: {error}") from None
    mono = samples.mean(axis=1, dtype=np.float32)
    if rate != SAMPLE_RATE:
        divisor = math.gcd(rate, SAMPLE_RATE)
        mono = resample_poly(mono, SAMPLE_RATE // divisor, rate // divisor).astype(np.float32)
    return mono


def ensure_loaded(config):
    if STATE["model"] is not None:
        return STATE["model"]
    preload_cuda_libraries()
    import torch

    if not torch.cuda.is_available():
        raise WorkerError("CUDA_UNAVAILABLE", "CUDA is not available inside this WSL distro")
    from faster_whisper import WhisperModel

    STATE["vad"] = SileroVad(config["vad"].load / "silero_vad.jit", config["device"])
    STATE["model"] = WhisperModel(str(config["model"].load), device=config["device"],
                                  compute_type=config["compute_type"], local_files_only=True)
    STATE["gpu"] = torch.cuda.get_device_name(0)
    return STATE["model"]


def unload(config, request):
    STATE["model"] = None
    STATE["vad"] = None
    gc.collect()
    import torch

    torch.cuda.empty_cache()
    return {"unloaded": True}


def ping(config, request):
    return {"pong": True, "loaded": STATE["model"] is not None, "device": config["device"],
            "computeType": config["compute_type"], "gpu": STATE["gpu"]}


def load(config, request):
    ensure_loaded(config)
    return {"loaded": True, "gpu": STATE["gpu"], "modelDir": str(config["model"].source),
            "vadDir": str(config["vad"].source), "loadDir": str(config["model"].load)}


def transcribe(config, request):
    started = time.perf_counter()
    wav_path = request.get("wavPath")
    if not isinstance(wav_path, str) or not wav_path:
        raise WorkerError("INVALID_REQUEST", "transcribe requires a non-empty wavPath string")
    language = request.get("language") or "ko"
    if not isinstance(language, str):
        raise WorkerError("INVALID_REQUEST", "language must be a string")
    audio = read_wav(Path(wav_path))
    model = ensure_loaded(config)
    segments = []
    for begin_ms, end_ms in speech_segments(STATE["vad"].probabilities(audio)):
        chunk = audio[int(begin_ms * SAMPLE_RATE / 1000):int(end_ms * SAMPLE_RATE / 1000)]
        if chunk.size < SAMPLE_RATE // 10:
            continue
        stream, _ = model.transcribe(chunk, language=None if language == "auto" else language,
                                     beam_size=5, vad_filter=False,
                                     condition_on_previous_text=False)
        for segment in stream:
            text = segment.text.strip()
            if text:
                segments.append({"text": text,
                                 "startMs": round(begin_ms + segment.start * 1000),
                                 "endMs": round(begin_ms + segment.end * 1000),
                                 "confidence": round(math.exp(segment.avg_logprob), 4)})
    return {"segments": segments, "text": " ".join(item["text"] for item in segments),
            "elapsedMs": round((time.perf_counter() - started) * 1000)}


HANDLERS = {"transcribe": transcribe, "unload": unload, "ping": ping, "load": load}


def parse_args(argv):
    values = {"--model-dir": None, "--vad-dir": None, "--device": "cuda", "--compute-type": "float16"}
    if len(argv) % 2:
        raise WorkerError("INVALID_ARGUMENT", "arguments must be --flag value pairs")
    for flag, value in zip(argv[::2], argv[1::2]):
        if flag not in values:
            raise WorkerError("INVALID_ARGUMENT", f"unknown argument: {flag}")
        values[flag] = value
    if not values["--model-dir"] or not values["--vad-dir"]:
        raise WorkerError("INVALID_ARGUMENT", "--model-dir and --vad-dir are required")
    return {"model_dir": Path(values["--model-dir"]), "vad_dir": Path(values["--vad-dir"]),
            "device": values["--device"], "compute_type": values["--compute-type"]}


def serve(config):
    for line in sys.stdin:
        if not line.strip():
            continue
        try:
            request = json.loads(line)
            if request.get("op") == "shutdown":
                emit({"id": request.get("id"), "type": "result", "result": {"shutdown": True}})
                return 0
            handler = HANDLERS.get(request.get("op"))
            if handler is None:
                raise WorkerError("UNKNOWN_OP", f"unknown operation: {request.get('op')!r}")
            emit({"id": request.get("id"), "type": "result", "result": handler(config, request)})
        except WorkerError as error:
            emit({"id": request.get("id"), "type": "error", "code": error.code,
                  "reason": error.reason})
        except Exception:
            traceback.print_exc(file=sys.stderr)
            emit({"id": request.get("id"), "type": "error", "code": "INTERNAL_ERROR",
                  "reason": "worker internal error (see stderr)"})
    return 0


def main(argv):
    try:
        config = parse_args(argv)
        model_dir, vad_dir = config.pop("model_dir"), config.pop("vad_dir")
        missing = missing_artifacts(model_dir, vad_dir)
        if missing:
            raise WorkerError("MODEL_PATH_MISSING", "required model artifacts are missing", missing)
        config["model"] = prepare_model_dir(model_dir, WHISPER_FILES)
        config["vad"] = prepare_model_dir(vad_dir, VAD_FILES)
    except (WorkerError, ModelCacheError) as error:
        message = {"type": "fatal", "code": error.code, "reason": error.reason}
        if error.missing:
            message["missing"] = error.missing
        emit(message)
        return 1
    return serve(config)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
