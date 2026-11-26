#!/usr/bin/env python3
"""Prove the Korean TTS model trees load with zero network access.

Todo 1 gate for the susemi voice reconstruction worktree. Two modes:

  --mode cosyvoice3   /opt/voice-envs/cosyvoice311/bin/python, real CosyVoice3 load
  --mode supertonic3  /opt/voice-envs/supertonic/bin/python,   real supertonic.TTS load

The offline guard is installed before any model/runtime import: HF_HUB_OFFLINE=1,
TRANSFORMERS_OFFLINE=1, `onnx_path` removed from the environment, and a
sys.addaudithook that raises NetworkForbidden on socket/HTTP audit events.

Both modes call voice/stt/model_cache.py:prepare_model_dir with an explicit
relative-path tuple (never a glob) so the 9p Windows tree is mirrored into
/opt/voice-cache/models-v2 before the loader reads a byte of it.

--simulate-missing copies the required tree to a temporary directory, removes
CosyVoice-BlankEN/model.safetensors (or onnx/vocoder.onnx for supertonic3), and
proves prepare_model_dir raises ModelCacheError("MODEL_PATH_MISSING"). It never
touches the real model tree and exits 1.

Every run prints exactly one machine-readable line:

  RESULT {"mode": ..., "ok": true, "exit": 0, ...}

The process exit code always agrees with RESULT["ok"].
"""
from __future__ import annotations

# ---------------------------------------------------------------------------
# Offline guard: environment + audit hook BEFORE any model/runtime import.
# Only the standard library is imported above this point.
# ---------------------------------------------------------------------------
import json
import os
import sys
import time

os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["TRANSFORMERS_OFFLINE"] = "1"
os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
os.environ.pop("onnx_path", None)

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
NETWORK_EVENTS_BLOCKED: list[str] = []


class NetworkForbidden(RuntimeError):
    """Raised by the audit hook when the process tries to touch the network."""


def _forbid_network(event: str, args: tuple) -> None:
    if event in NETWORK_AUDIT_EVENTS:
        NETWORK_EVENTS_BLOCKED.append(event)
        raise NetworkForbidden(f"NetworkForbidden: {event}")


sys.addaudithook(_forbid_network)

# ---------------------------------------------------------------------------
# Guarded imports: these may only run after the hook above exists.
# ---------------------------------------------------------------------------
import gc
import hashlib
import shutil
import tempfile
import traceback
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "voice" / "stt"))

from model_cache import (  # noqa: E402  (import order is the offline contract)
    ModelCacheError,
    default_cache_root,
    missing_files,
    prepare_model_dir,
)

COSYVOICE3_FILES = (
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

SUPERTONIC3_FILES = (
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

MODES = {
    "cosyvoice3": {
        "files": COSYVOICE3_FILES,
        "source": ROOT / "voice" / "models" / "cosyvoice" / "3-0.5b",
        "remove": "CosyVoice-BlankEN/model.safetensors",
    },
    "supertonic3": {
        "files": SUPERTONIC3_FILES,
        "source": ROOT / "voice" / "models" / "supertonic" / "3",
        "remove": "onnx/vocoder.onnx",
    },
}

USAGE = (
    "usage: verify_ko_models_offline.py --mode {cosyvoice3|supertonic3} "
    "[--simulate-missing]"
)

COSYVOICE_SOURCE = Path(
    os.environ.get("COSYVOICE_SOURCE_DIR", "/opt/voice-cache/cosyvoice/source")
)


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _mb(nbytes: int) -> float:
    return round(nbytes / (1024 * 1024), 1)


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _base_payload(mode: str | None, simulate: bool) -> dict:
    return {
        "mode": mode,
        "simulated_missing": simulate,
        "ok": False,
        "exit": 1,
        "python": sys.version.split()[0],
        "executable": sys.executable,
        "worktree": str(ROOT),
        "generated_at": _now(),
        "offline": {
            "HF_HUB_OFFLINE": os.environ.get("HF_HUB_OFFLINE"),
            "TRANSFORMERS_OFFLINE": os.environ.get("TRANSFORMERS_OFFLINE"),
            "onnx_path_present": "onnx_path" in os.environ,
            "audit_hook": True,
            "blocked_events": NETWORK_EVENTS_BLOCKED,
        },
        "missing_files": [],
    }


def _emit(payload: dict, code: int) -> int:
    payload["exit"] = code
    payload["ok"] = code == 0
    payload["elapsed_ms"] = round(
        (time.monotonic() - payload["_started"]) * 1000, 1
    )
    payload.pop("_started", None)
    print("RESULT " + json.dumps(payload, ensure_ascii=False, sort_keys=True))
    verdict = "OK" if code == 0 else "FAIL"
    print(f"SUMMARY {verdict} mode={payload['mode']} exit={code}", file=sys.stderr)
    return code


def _parse_args(argv: list[str]) -> tuple[str | None, bool]:
    mode = None
    simulate = False
    index = 0
    while index < len(argv):
        arg = argv[index]
        if arg == "--mode" and index + 1 < len(argv):
            mode = argv[index + 1]
            index += 2
            continue
        if arg.startswith("--mode="):
            mode = arg.split("=", 1)[1]
            index += 1
            continue
        if arg == "--simulate-missing":
            simulate = True
            index += 1
            continue
        if arg in ("-h", "--help"):
            print(USAGE)
            raise SystemExit(0)
        print(f"{USAGE}\nunknown argument: {arg}", file=sys.stderr)
        raise SystemExit(2)
    if mode not in MODES:
        print(f"{USAGE}\ninvalid mode: {mode!r}", file=sys.stderr)
        raise SystemExit(2)
    return mode, simulate


def _stage_required_tree(source: Path, names: tuple[str, ...], dest: Path) -> None:
    """Copy exactly the required manifest into `dest` (no symlinks, no metadata)."""
    for name in names:
        origin = source / name
        if not origin.is_file():
            raise ModelCacheError(
                "MODEL_PATH_MISSING", "required model artifacts are missing", [str(origin)]
            )
        target = dest / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(origin, target)
        shutil.copystat(origin, target)


def _relative_missing(root: Path, names: tuple[str, ...]) -> list[str]:
    """Manifest-relative names that are absent or empty under `root`."""
    absent = []
    for name in names:
        path = root / name
        if not path.is_file() or path.stat().st_size == 0:
            absent.append(name)
    return absent


def _mirror_and_validate(source: Path, names: tuple[str, ...]) -> tuple[object, dict]:
    location = prepare_model_dir(source, names)
    present = 0
    for name in names:
        path = Path(location.load) / name
        if not path.is_file() or path.stat().st_size == 0:
            raise ModelCacheError(
                "MODEL_PATH_MISSING",
                f"mirrored tree is incomplete at {location.load}",
                [str(path)],
            )
        present += 1
    mirror = {
        "cache_root": str(default_cache_root()),
        "source_dir": str(location.source),
        "load_dir": str(location.load),
        "mirrored_to_ext4": str(location.load) != str(location.source),
        "required_files": len(names),
        "files_present_nonempty": present,
    }
    return location, mirror


def _free_cuda() -> dict:
    from torch import cuda  # imported lazily; already under the audit hook

    gc.collect()
    cuda.empty_cache()
    cuda.synchronize()
    return {
        "vram_allocated_mb_after_unload": _mb(cuda.memory_allocated()),
        "vram_reserved_mb_after_unload": _mb(cuda.memory_reserved()),
    }


def _load_cosyvoice3(load_dir: Path) -> dict:
    if not (COSYVOICE_SOURCE / "cosyvoice" / "cli" / "cosyvoice.py").is_file():
        raise FileNotFoundError(f"CosyVoice source tree not found at {COSYVOICE_SOURCE}")
    sys.path.insert(0, str(COSYVOICE_SOURCE))
    sys.path.insert(0, str(COSYVOICE_SOURCE / "third_party" / "Matcha-TTS"))

    import torch

    from cosyvoice.cli.cosyvoice import CosyVoice3

    vram_before = _mb(torch.cuda.memory_allocated()) if torch.cuda.is_available() else None
    model = CosyVoice3(
        model_dir=str(load_dir),
        load_trt=False,
        load_vllm=False,
        fp16=True,
    )
    info = {
        "module": "cosyvoice.cli.cosyvoice",
        "class": "CosyVoice3",
        "model_dir": str(load_dir),
        "load_trt": False,
        "load_vllm": False,
        "fp16": True,
        "sample_rate": int(model.sample_rate),
        "text_frontend": getattr(model.frontend, "text_frontend", None),
        "torch": torch.__version__,
        "cuda_available": bool(torch.cuda.is_available()),
        "device_name": torch.cuda.get_device_name(0) if torch.cuda.is_available() else None,
        "vram_allocated_mb_before_load": vram_before,
        "vram_allocated_mb_after_load": (
            _mb(torch.cuda.memory_allocated()) if torch.cuda.is_available() else None
        ),
        "torch_cuda_capability": (
            ".".join(str(part) for part in torch.cuda.get_device_capability(0))
            if torch.cuda.is_available()
            else None
        ),
    }
    del model
    info.update(_free_cuda())
    return info


def _load_supertonic3(load_dir: Path) -> dict:
    os.environ["SUPERTONIC_CACHE_DIR"] = str(load_dir)

    import onnxruntime
    import supertonic
    from supertonic import TTS
    from supertonic import config as supertonic_config

    resolved = Path(supertonic_config.get_model_cache_dir("supertonic-3"))
    if resolved != load_dir:
        raise RuntimeError(
            f"SUPERTONIC_CACHE_DIR contract mismatch: {resolved} != {load_dir}"
        )
    tts = TTS(model="supertonic-3", auto_download=False)
    info = {
        "module": "supertonic",
        "class": "supertonic.TTS",
        "model": "supertonic-3",
        "auto_download": False,
        "model_dir": str(tts.model_dir),
        "cache_dir_env": "SUPERTONIC_CACHE_DIR",
        "cache_dir_env_value": os.environ.get("SUPERTONIC_CACHE_DIR"),
        "cache_dir_resolved": str(resolved),
        "sample_rate": int(tts.sample_rate),
        "voice_style_names": list(tts.voice_style_names),
        "is_multilingual": bool(tts.is_multilingual),
        "supertonic_version": supertonic.__version__,
        "onnxruntime_version": onnxruntime.__version__,
        "onnx_providers_available": onnxruntime.get_available_providers(),
        "onnx_providers_requested": list(
            getattr(supertonic_config, "DEFAULT_ONNX_PROVIDERS", [])
        ),
    }
    del tts
    gc.collect()
    return info


def _run_live(payload: dict, mode: str) -> int:
    spec = MODES[mode]
    source: Path = spec["source"]
    names: tuple[str, ...] = spec["files"]
    payload["source_dir"] = str(source)
    payload["required_files"] = list(names)

    location, mirror = _mirror_and_validate(source, names)
    payload["mirror"] = mirror
    absent = _relative_missing(Path(location.load), names)
    payload["missing_files"] = absent
    if absent:
        payload["missing_absolute_paths"] = [
            str(Path(location.load) / name) for name in absent
        ]
        raise ModelCacheError(
            "MODEL_PATH_MISSING", "mirrored model artifacts are missing", absent
        )

    load_dir = Path(location.load)
    loader = _load_cosyvoice3(load_dir) if mode == "cosyvoice3" else _load_supertonic3(load_dir)
    payload["loader"] = loader
    payload["model_cache_error"] = None
    return _emit(payload, 0)


def _run_simulate_missing(payload: dict, mode: str) -> int:
    spec = MODES[mode]
    source: Path = spec["source"]
    names: tuple[str, ...] = spec["files"]
    removed = spec["remove"]
    payload["source_dir"] = str(source)
    payload["required_files"] = list(names)
    payload["simulated_removal"] = removed
    payload["real_tree_untouched"] = True

    real_removed = source / removed
    if not real_removed.is_file():
        raise ModelCacheError(
            "MODEL_PATH_MISSING", f"real model tree lacks {removed}", [str(real_removed)]
        )
    real_before = [real_removed.stat().st_size, real_removed.stat().st_mtime_ns]

    temp_parent = Path(tempfile.mkdtemp(prefix=f"voice-missing-{mode}-", dir="/var/tmp"))
    temp_model = temp_parent / "model"
    temp_cache = temp_parent / "cache"
    payload["temp_dir"] = str(temp_parent)
    code = 1
    try:
        _stage_required_tree(source, names, temp_model)
        staged = missing_files(temp_model, names)
        if staged:
            raise ModelCacheError(
                "MODEL_PATH_MISSING", "staged temp copy is already incomplete", staged
            )
        target = temp_model / removed
        if not target.is_file():
            raise ModelCacheError(
                "MODEL_PATH_MISSING",
                f"cannot remove {removed}: absent from staged copy",
                [str(target)],
            )
        target.unlink()
        payload["missing_files"] = _relative_missing(temp_model, names)
        payload["missing_absolute_paths"] = missing_files(temp_model, names)
        try:
            prepare_model_dir(temp_model, names, cache_root=temp_cache)
        except ModelCacheError as exc:
            payload["model_cache_error"] = {
                "type": type(exc).__name__,
                "code": exc.code,
                "reason": exc.reason,
                "missing": exc.missing,
                "repr": repr(exc),
                "raised_before_mirror": not temp_cache.exists(),
            }
            if exc.code != "MODEL_PATH_MISSING":
                raise
        else:
            raise RuntimeError(
                "prepare_model_dir accepted a tree with a removed required artifact"
            )
    finally:
        real_after = [real_removed.stat().st_size, real_removed.stat().st_mtime_ns]
        shutil.rmtree(temp_parent, ignore_errors=True)
        payload["real_tree_untouched"] = real_before == real_after
        payload["cleanup"] = {
            "temp_dir": str(temp_parent),
            "temp_dir_removed": not temp_parent.exists(),
        }
    return _emit(payload, code)


def main(argv: list[str]) -> int:
    started = time.monotonic()
    try:
        mode, simulate = _parse_args(argv)
    except SystemExit as exc:
        code = int(exc.code or 0)
        payload = _base_payload(None, False)
        payload["_started"] = started
        if code == 0:
            return 0
        payload["error_code"] = "USAGE"
        payload["error"] = USAGE
        return _emit(payload, code)

    payload = _base_payload(mode, simulate)
    payload["_started"] = started
    try:
        return _run_simulate_missing(payload, mode) if simulate else _run_live(payload, mode)
    except ModelCacheError as exc:
        payload["error_code"] = exc.code
        payload["model_cache_error"] = {
            "type": type(exc).__name__,
            "code": exc.code,
            "reason": exc.reason,
            "missing": exc.missing,
            "repr": repr(exc),
        }
        return _emit(payload, 1)
    except NetworkForbidden as exc:
        payload["error_code"] = "NETWORK_FORBIDDEN"
        payload["error"] = str(exc)
        payload["traceback"] = traceback.format_exc()
        return _emit(payload, 1)
    except SystemExit:
        raise
    except BaseException as exc:  # report every failure as RESULT JSON, never a bare stack
        payload["error_code"] = type(exc).__name__
        payload["error"] = str(exc)
        payload["traceback"] = traceback.format_exc()
        return _emit(payload, 1)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
