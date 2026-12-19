"""Offline CPU Silero VAD v5 stdio worker (audit-hooked, 1-thread ONNX CPU)."""
from __future__ import annotations

import base64
import binascii
import json
import math
import os
import sys
from pathlib import Path
from typing import Final, Literal, Protocol, TypedDict, assert_never

os.environ.update({"HF_HUB_OFFLINE": "1", "TRANSFORMERS_OFFLINE": "1", "HF_DATASETS_OFFLINE": "1"})
for _stream, _kw in (
    (sys.stdin, {"encoding": "utf-8"}),
    (sys.stdout, {"encoding": "utf-8", "newline": "\n"}),
    (sys.stderr, {"encoding": "utf-8", "errors": "backslashreplace"}),
):
    if hasattr(_stream, "reconfigure"):
        _stream.reconfigure(**_kw)

BLOCKED_AUDIT_PREFIXES: Final[tuple[str, ...]] = ("socket.", "urllib.", "http.client.")


class NetworkForbiddenError(RuntimeError):
    def __init__(self, event: str) -> None:
        super().__init__(f"Silero VAD worker is offline: blocked {event}")
        self.event = event


def reject_network(event: str, _args: tuple[str | int | bytes | None, ...]) -> None:
    if event.startswith(BLOCKED_AUDIT_PREFIXES):
        raise NetworkForbiddenError(event)


sys.addaudithook(reject_network)

SAMPLE_RATE: Final[int] = 16_000
INPUT_SAMPLES: Final[int] = 576
EXPECTED_BYTES: Final[int] = INPUT_SAMPLES * 4
STATE_SHAPE: Final[tuple[int, int, int]] = (2, 1, 128)
REQUIRED_INPUTS: Final[frozenset[str]] = frozenset({"input", "state", "sr"})
REQUIRED_OUTPUTS: Final[frozenset[str]] = frozenset({"output", "stateN"})
DEFAULT_MODEL_PATH: Final[Path] = Path(__file__).resolve().parents[3] / "models" / "silero-vad" / "silero_vad.onnx"

UnavailableReason = Literal["onnxruntime_missing", "model_missing", "schema_mismatch", "invalid_argument", "load_failed"]
RequestOp = Literal["score", "reset", "close"]


class TensorMeta(Protocol):
    @property
    def name(self) -> str: ...
    @property
    def shape(self) -> list[int | str | None]: ...


class WireMessage(TypedDict, total=False):
    id: int | str | None
    type: Literal["ready", "unavailable", "result", "error"]
    model: str
    provider: Literal["CPUExecutionProvider"]
    sampleRate: int
    inputSamples: int
    reason: str
    detail: str
    probability: float
    reset: bool
    closed: bool


class WorkerUnavailableError(Exception):
    def __init__(self, reason: UnavailableReason, detail: str) -> None:
        super().__init__(detail)
        self.reason, self.detail = reason, detail


class PayloadError(Exception):
    def __init__(self, reason: str, detail: str) -> None:
        super().__init__(detail)
        self.reason, self.detail = reason, detail


def emit(message: WireMessage) -> bool:
    try:
        sys.stdout.write(json.dumps(message, ensure_ascii=False) + "\n")
        sys.stdout.flush()
    except BrokenPipeError:
        return False
    return True


def parse_model_path(argv: list[str]) -> Path:
    if not argv:
        return DEFAULT_MODEL_PATH
    if len(argv) == 2 and argv[0] == "--model" and argv[1]:
        return Path(argv[1])
    raise WorkerUnavailableError("invalid_argument", f"unsupported arguments: {argv!r}")


def validate_v5_schema(inputs: list[TensorMeta], outputs: list[TensorMeta]) -> None:
    in_names = frozenset(item.name for item in inputs)
    out_names = frozenset(item.name for item in outputs)
    if in_names != REQUIRED_INPUTS or out_names != REQUIRED_OUTPUTS:
        raise WorkerUnavailableError("schema_mismatch", f"got {sorted(in_names)}->{sorted(out_names)}")
    for item in inputs:
        if item.name == "state" and item.shape and (len(item.shape) != 3 or item.shape[0] != 2 or item.shape[2] != 128):
            raise WorkerUnavailableError("schema_mismatch", f"unexpected state shape: {item.shape!r}")


def decode_pcm_chunk(raw_b64: str | int | float | bool | None) -> bytes:
    if not isinstance(raw_b64, str) or not raw_b64:
        raise PayloadError("invalid_payload", "pcm_b64 must be a non-empty string")
    try:
        raw_bytes = base64.b64decode(raw_b64.encode("ascii"), validate=True)
    except (UnicodeEncodeError, binascii.Error, ValueError) as err:
        raise PayloadError("invalid_payload", f"invalid base64: {err}") from None
    if len(raw_bytes) != EXPECTED_BYTES:
        raise PayloadError("invalid_payload", f"expected {EXPECTED_BYTES} bytes, got {len(raw_bytes)}")
    return raw_bytes


OPS: Final[dict[str, RequestOp]] = {"score": "score", "reset": "reset", "close": "close"}


def parse_op(raw_op: str | int | float | bool | None) -> RequestOp:
    if isinstance(raw_op, str) and raw_op in OPS:
        return OPS[raw_op]
    raise PayloadError("unknown_op", f"unsupported op: {raw_op!r}")


class SileroV5Runner:
    """CPU ONNX Runtime session owning Silero v5 state [2,1,128] and sr=16000."""

    def __init__(self, model_path: Path) -> None:
        if not model_path.is_file():
            raise WorkerUnavailableError("model_missing", f"model not found: {model_path}")
        try:
            import numpy as np
            import onnxruntime as ort
        except ImportError as err:
            raise WorkerUnavailableError("onnxruntime_missing", str(err)) from None
        capi = getattr(getattr(ort, "capi", None), "onnxruntime_pybind11_state", None)
        ort_errs = tuple(v for v in vars(capi).values() if isinstance(v, type) and issubclass(v, Exception)) if capi else ()
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = 1
        opts.inter_op_num_threads = 1
        try:
            session = ort.InferenceSession(str(model_path), sess_options=opts, providers=["CPUExecutionProvider"])
        except (OSError, RuntimeError, ValueError, *ort_errs) as err:
            raise WorkerUnavailableError("load_failed", str(err)) from None
        validate_v5_schema(list(session.get_inputs()), list(session.get_outputs()))
        self._np, self._session = np, session
        self._sr = np.array(SAMPLE_RATE, dtype=np.int64)
        self._state = np.zeros(STATE_SHAPE, dtype=np.float32)

    def reset(self) -> None:
        self._state = self._np.zeros(STATE_SHAPE, dtype=self._np.float32)

    def score(self, raw_bytes: bytes) -> float:
        arr = self._np.frombuffer(raw_bytes, dtype="<f4").reshape(1, INPUT_SAMPLES)
        if not bool(self._np.all(self._np.isfinite(arr))):
            raise PayloadError("invalid_payload", "pcm chunk contains non-finite values")
        out, state_n = self._session.run(["output", "stateN"], {"input": arr, "state": self._state, "sr": self._sr})
        prob = float(self._np.asarray(out).reshape(-1)[0])
        if not math.isfinite(prob) or prob < 0.0 or prob > 1.0:
            raise PayloadError("invalid_output", f"probability out of range: {prob!r}")
        self._state = state_n
        return prob


def serve(runner: SileroV5Runner) -> int:
    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        req_id: int | str | None = None
        try:
            payload = json.loads(line)
            if not isinstance(payload, dict):
                raise PayloadError("invalid_json", "request must be a JSON object")
            raw_id = payload.get("id")
            if isinstance(raw_id, (int, str)) and not isinstance(raw_id, bool):
                req_id = raw_id
            op = parse_op(payload.get("op"))
            match op:
                case "score":
                    if not emit({"id": req_id, "type": "result", "probability": runner.score(decode_pcm_chunk(payload.get("pcm_b64")))}):
                        return 0
                case "reset":
                    runner.reset()
                    if not emit({"id": req_id, "type": "result", "reset": True}):
                        return 0
                case "close":
                    emit({"id": req_id, "type": "result", "closed": True})
                    return 0
                case unreachable:
                    assert_never(unreachable)
        except json.JSONDecodeError as err:
            if not emit({"id": None, "type": "error", "reason": "invalid_json", "detail": str(err)}):
                return 0
        except PayloadError as err:
            if not emit({"id": req_id, "type": "error", "reason": err.reason, "detail": err.detail}):
                return 0
        except RuntimeError as err:
            if not emit({"id": req_id, "type": "error", "reason": "inference_failed", "detail": str(err)}):
                return 0
    return 0


def main(argv: list[str]) -> int:
    try:
        model_path = parse_model_path(argv)
        runner = SileroV5Runner(model_path)
    except WorkerUnavailableError as err:
        emit({"type": "unavailable", "reason": err.reason, "detail": err.detail})
        return 0
    ready: WireMessage = {"type": "ready", "model": str(model_path), "provider": "CPUExecutionProvider", "sampleRate": SAMPLE_RATE, "inputSamples": INPUT_SAMPLES}
    return serve(runner) if emit(ready) else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
