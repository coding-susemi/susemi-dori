"""Boundary tests for Fish-Speech worker fixed-reference enforcement."""

import io
import json
import sys
import tempfile
import unittest
import wave
from pathlib import Path
from unittest import mock

import fish_worker


def write_valid_wav(path: Path) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(path), "wb") as stream:
        stream.setnchannels(1)
        stream.setsampwidth(2)
        stream.setframerate(22_050)
        stream.writeframes(b"\x01\x00" * 1024)
    return path


class RecordingEngine:
    def __init__(self) -> None:
        self.synth_calls: list[tuple[str, Path, Path]] = []

    def synth(self, text: str, reference: Path, out_wav: Path) -> dict[str, str]:
        self.synth_calls.append((text, reference, out_wav))
        return {"wavPath": str(out_wav), "referenceWav": str(reference)}


class FishWorkerReferenceGateTests(unittest.TestCase):
    def test_handle_rejects_alternate_reference_even_when_pinned(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            fixed_ref = root / "models" / "fish-speech" / "reference-owner.wav"
            alternate = write_valid_wav(root / "alternate-existing.wav")
            engine = RecordingEngine()

            with mock.patch.object(fish_worker, "APPROVED_REFERENCE", fixed_ref):
                approved = write_valid_wav(fish_worker.approved_reference_path())
                with self.assertRaises(fish_worker.WorkerError) as raised:
                    fish_worker.handle(
                        engine,
                        approved,
                        approved,
                        {
                            "op": "synth",
                            "text": "안녕",
                            "outWav": str(root / "out" / "fish.wav"),
                            "referenceWav": str(alternate),
                        },
                    )

            self.assertEqual(raised.exception.code, "REFERENCE_PATH_NOT_APPROVED")
            self.assertEqual(len(engine.synth_calls), 0)

    def test_handle_rejects_missing_reference_when_unpinned(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            fixed_ref = root / "models" / "fish-speech" / "reference-owner.wav"
            engine = RecordingEngine()

            with mock.patch.object(fish_worker, "APPROVED_REFERENCE", fixed_ref):
                approved = fish_worker.approved_reference_path()
                with self.assertRaises(fish_worker.WorkerError) as raised:
                    fish_worker.handle(
                        engine,
                        None,
                        approved,
                        {
                            "op": "synth",
                            "text": "안녕",
                            "outWav": str(root / "out" / "fish.wav"),
                        },
                    )

            self.assertEqual(raised.exception.code, "PENDING_OWNER_VOICE_SAMPLE")
            self.assertEqual(len(engine.synth_calls), 0)

    def test_handle_synthesizes_with_approved_reference(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            fixed_ref = root / "models" / "fish-speech" / "reference-owner.wav"
            out_wav = root / "out" / "fish.wav"
            engine = RecordingEngine()

            with mock.patch.object(fish_worker, "APPROVED_REFERENCE", fixed_ref):
                approved = write_valid_wav(fish_worker.approved_reference_path())
                result, stop = fish_worker.handle(
                    engine,
                    approved,
                    approved,
                    {
                        "op": "synth",
                        "text": "안녕",
                        "outWav": str(out_wav),
                    },
                )

            self.assertFalse(stop)
            self.assertEqual(result["referenceWav"], str(approved))
            self.assertEqual(engine.synth_calls, [("안녕", approved, out_wav)])

    def test_main_rejects_alternate_reference_with_json_error(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            model_dir = root / "models" / "fish-speech" / "1.5"
            model_dir.mkdir(parents=True, exist_ok=True)
            for name in fish_worker.MODEL_FILES:
                (model_dir / name).write_bytes(b"stub")
            fixed_ref = root / "models" / "fish-speech" / "reference-owner.wav"
            alternate = write_valid_wav(root / "alternate-existing.wav")
            captured = io.StringIO()

            with (
                mock.patch.object(fish_worker, "APPROVED_REFERENCE", fixed_ref),
                mock.patch.object(fish_worker, "OUTPUT", captured),
                mock.patch.object(sys, "stdin", io.StringIO("")),
            ):
                write_valid_wav(fish_worker.approved_reference_path())
                exit_code = fish_worker.main(
                    ["--model-dir", str(model_dir), "--reference", str(alternate)]
                )

            self.assertEqual(exit_code, 1)
            payload = json.loads(captured.getvalue().strip())
            self.assertEqual(payload["type"], "error")
            self.assertEqual(payload["code"], "REFERENCE_PATH_NOT_APPROVED")

    def test_main_rejects_model_dir_adjacent_reference_when_fixed_path_differs(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            alt_model_dir = root / "opt" / "voice-cache" / "fish-speech" / "1.5"
            alt_model_dir.mkdir(parents=True, exist_ok=True)
            for name in fish_worker.MODEL_FILES:
                (alt_model_dir / name).write_bytes(b"stub")
            adjacent_ref = write_valid_wav(alt_model_dir.parent / "reference-owner.wav")
            captured = io.StringIO()

            with (
                mock.patch.object(fish_worker, "OUTPUT", captured),
                mock.patch.object(sys, "stdin", io.StringIO("")),
            ):
                exit_code = fish_worker.main(
                    ["--model-dir", str(alt_model_dir), "--reference", str(adjacent_ref)]
                )

            self.assertEqual(exit_code, 1)
            payload = json.loads(captured.getvalue().strip())
            self.assertEqual(payload["type"], "error")
            self.assertEqual(payload["code"], "REFERENCE_PATH_NOT_APPROVED")


if __name__ == "__main__":
    unittest.main()
