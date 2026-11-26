"""Boundary tests for the Fun-CosyVoice3-0.5B worker.

These tests never load the real 4.3 GB model. They pin the parts that decide
whether synthesis may run at all: the offline guard, the owner-reference gate,
the explicit 14-file manifest, Korean chunking with control-token removal, the
NDJSON request boundary, and the unload contract.
"""

import hashlib
import importlib
import io
import json
import os
import socket
import sys
import tempfile
import types
import unittest
import wave
from pathlib import Path
from unittest import mock

import numpy as np

import cosyvoice3_worker
import wav_concat


def write_wav(path: Path, frames: int = 4800, sample_rate: int = 24_000) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(path), "wb") as stream:
        stream.setnchannels(1)
        stream.setsampwidth(2)
        stream.setframerate(sample_rate)
        stream.writeframes(b"\x01\x00" * frames)
    return path


def sha256_of(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def stub_model_tree(root: Path, skip: str | None = None) -> Path:
    root.mkdir(parents=True, exist_ok=True)
    for name in cosyvoice3_worker.MODEL_FILES:
        if name == skip:
            continue
        target = root / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(b"stub")
    return root


class FakeSpeech:
    """Mimics the tensor chain the worker uses: detach().to().reshape().cpu().numpy()."""

    def __init__(self, samples):
        self.samples = samples

    def detach(self):
        return self

    def to(self, dtype=None):
        return self

    def reshape(self, *shape):
        return self

    def cpu(self):
        return self

    def numpy(self):
        return self.samples


class FakeCosyVoice:
    sample_rate = 24_000
    frontend = types.SimpleNamespace(text_frontend="")

    def __init__(self, frames: int = 2400):
        self.frames = frames
        self.calls = []

    def inference_cross_lingual(self, text, prompt_wav, stream=False, text_frontend=True):
        self.calls.append({
            "text": text,
            "promptWav": prompt_wav,
            "stream": stream,
            "textFrontend": text_frontend,
        })
        yield {"tts_speech": FakeSpeech(np.full(self.frames, 0.25, dtype=np.float32))}


class OfflineGuardTests(unittest.TestCase):
    def test_import_sets_offline_flags_and_removes_onnx_path(self):
        self.assertEqual(os.environ.get("HF_HUB_OFFLINE"), "1")
        self.assertEqual(os.environ.get("TRANSFORMERS_OFFLINE"), "1")
        self.assertIsNone(os.environ.get("onnx_path"))

    def test_reimport_pops_inherited_onnx_path(self):
        with mock.patch.dict(os.environ, {"onnx_path": "/tmp/batch-onnx"}):
            module = importlib.reload(cosyvoice3_worker)
        self.assertNotIn("onnx_path", os.environ)
        self.assertIsNone(os.environ.get("onnx_path"))
        self.assertEqual(len(module.MODEL_FILES), 14)

    def test_audit_hook_blocks_socket_creation(self):
        with self.assertRaises(cosyvoice3_worker.NetworkForbidden) as raised:
            socket.socket()
        self.assertIn("socket.", str(raised.exception))
        self.assertIn("socket.__new__", cosyvoice3_worker.BLOCKED_EVENTS)


class ReferenceGateTests(unittest.TestCase):
    def test_rejects_any_path_other_than_the_approved_sample(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            approved = write_wav(root / "models" / "fish-speech" / "reference-owner.wav")
            alternate = write_wav(root / "alternate.wav")
            with self.assertRaises(cosyvoice3_worker.WorkerError) as raised:
                cosyvoice3_worker.assert_approved_reference(alternate, approved)
            self.assertEqual(raised.exception.code, "REFERENCE_PATH_NOT_APPROVED")

    def test_rejects_empty_candidate(self):
        with tempfile.TemporaryDirectory() as tmp:
            approved = Path(tmp) / "reference-owner.wav"
            for candidate in ("", None):
                with self.subTest(candidate=candidate):
                    with self.assertRaises(cosyvoice3_worker.WorkerError) as raised:
                        cosyvoice3_worker.assert_approved_reference(candidate, approved)
                    self.assertEqual(raised.exception.code, "REFERENCE_PATH_NOT_APPROVED")

    def test_missing_sample_is_pending_not_a_fallback(self):
        with tempfile.TemporaryDirectory() as tmp:
            missing = Path(tmp) / "reference-owner.wav"
            with self.assertRaises(cosyvoice3_worker.WorkerError) as raised:
                cosyvoice3_worker.require_reference(missing)
            self.assertEqual(raised.exception.code, "PENDING_OWNER_VOICE_SAMPLE")

    def test_wrong_digest_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            reference = write_wav(Path(tmp) / "reference-owner.wav")
            with mock.patch.object(cosyvoice3_worker, "APPROVED_REFERENCE_SHA256", "0" * 64):
                with self.assertRaises(cosyvoice3_worker.WorkerError) as raised:
                    cosyvoice3_worker.require_reference(reference)
            self.assertEqual(raised.exception.code, "REFERENCE_AUDIO_INVALID")

    def test_matching_digest_is_accepted(self):
        with tempfile.TemporaryDirectory() as tmp:
            reference = write_wav(Path(tmp) / "reference-owner.wav")
            with mock.patch.object(cosyvoice3_worker, "APPROVED_REFERENCE_SHA256",
                                   sha256_of(reference)):
                self.assertEqual(cosyvoice3_worker.require_reference(reference), reference)


class ModelManifestTests(unittest.TestCase):
    def test_manifest_is_the_explicit_fourteen_file_tuple(self):
        self.assertIsInstance(cosyvoice3_worker.MODEL_FILES, tuple)
        self.assertEqual(len(cosyvoice3_worker.MODEL_FILES), 14)
        self.assertIn("CosyVoice-BlankEN/model.safetensors", cosyvoice3_worker.MODEL_FILES)
        self.assertIn("speech_tokenizer_v3.onnx", cosyvoice3_worker.MODEL_FILES)
        self.assertNotIn("speech_tokenizer_v3.batch.onnx", cosyvoice3_worker.MODEL_FILES)

    def test_missing_artifact_is_named_in_model_path_missing(self):
        with tempfile.TemporaryDirectory() as tmp:
            model_dir = stub_model_tree(Path(tmp) / "model", skip="speech_tokenizer_v3.onnx")
            with self.assertRaises(cosyvoice3_worker.WorkerError) as raised:
                cosyvoice3_worker.require_model(model_dir)
            self.assertEqual(raised.exception.code, "MODEL_PATH_MISSING")
            self.assertIn("speech_tokenizer_v3.onnx", raised.exception.reason)

    def test_complete_tree_resolves_without_mirroring_off_the_mount(self):
        with tempfile.TemporaryDirectory() as tmp:
            model_dir = stub_model_tree(Path(tmp) / "model")
            location = cosyvoice3_worker.require_model(model_dir)
            self.assertEqual(location.source, location.load)


class SynthesisPipelineTests(unittest.TestCase):
    def _engine_with_fake(self, frames: int = 2400):
        location = types.SimpleNamespace(source=Path("/model"), load=Path("/model"))
        engine = cosyvoice3_worker.CosyVoice3Engine(location, "cpu")
        fake = FakeCosyVoice(frames)
        engine.load = lambda: engine
        engine.cosyvoice = fake
        engine.torch = types.SimpleNamespace(float32="float32")
        return engine, fake

    def test_chunks_are_normalized_prefixed_and_losslessly_joined(self):
        text = (
            "안녕하세요. 오늘은 2026년 11월 26일이고 RTX 4090에서 VRAM 4.2GB를 해제했습니다. "
            "긴 답변도 문장마다 나눠서 합성한 뒤 120밀리초 무음으로 이어 붙입니다. "
            "숫자와 영문이 섞여도 한국어로 읽도록 미리 바꿔 둡니다. "
            "이 문장은 일부러 길게 작성해 여러 청크가 만들어지는지 확인합니다. "
            "마지막 문장까지 또렷하게 들리는지 봅니다."
        )
        self.assertGreater(len(text), 150)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            reference = write_wav(root / "reference-owner.wav")
            out_wav = root / "out" / "cosyvoice3.wav"
            engine, fake = self._engine_with_fake()
            with mock.patch.object(cosyvoice3_worker, "APPROVED_REFERENCE", reference), \
                    mock.patch.object(cosyvoice3_worker, "APPROVED_REFERENCE_SHA256",
                                      sha256_of(reference)):
                result = engine.synth(text, reference, out_wav)

            self.assertGreaterEqual(result["chunks"], 2)
            self.assertEqual(len(fake.calls), result["chunks"])
            for call in fake.calls:
                self.assertTrue(call["text"].startswith(cosyvoice3_worker.PROMPT_PREFIX))
                self.assertEqual(call["text"].count("<|"), 1)  # Only the prompt's own token.
                self.assertFalse(call["stream"])
                self.assertFalse(call["textFrontend"])
                self.assertEqual(call["promptWav"], str(reference))
                body = call["text"][len(cosyvoice3_worker.PROMPT_PREFIX):]
                self.assertLessEqual(len(body), cosyvoice3_worker.MAX_CHUNK_CHARS)
                self.assertNotIn("<|", body)

            parsed = wav_concat.parse_wav_file(out_wav)
            pad = (24_000 * cosyvoice3_worker.SILENCE_MS + 500) // 1000
            expected_frames = result["chunks"] * fake.frames + (result["chunks"] - 1) * pad
            self.assertEqual(parsed.frame_count, expected_frames)
            self.assertEqual(parsed.sample_rate, 24_000)
            self.assertEqual(result["sampleRate"], 24_000)
            self.assertEqual(result["channels"], 1)
            self.assertEqual(result["speakerSource"], "owner_reference_conditioning")
            self.assertEqual(result["durationMs"],
                             round(expected_frames * 1000 / 24_000))

    def test_control_tokens_are_stripped_before_inference(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            reference = write_wav(root / "reference-owner.wav")
            engine, fake = self._engine_with_fake()
            with mock.patch.object(cosyvoice3_worker, "APPROVED_REFERENCE", reference), \
                    mock.patch.object(cosyvoice3_worker, "APPROVED_REFERENCE_SHA256",
                                      sha256_of(reference)):
                engine.synth("안녕하세요<|endofprompt|> 반갑습니다<|ko|>.",
                             reference, root / "out.wav")
            self.assertEqual(len(fake.calls), 1)
            self.assertEqual(fake.calls[0]["text"].count("<|"), 1)

    def test_control_token_only_text_is_invalid(self):
        engine, fake = self._engine_with_fake()
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(cosyvoice3_worker.WorkerError) as raised:
                engine.synth("<|endofprompt|><|ko|>", Path(tmp) / "ref.wav",
                             Path(tmp) / "out.wav")
        self.assertEqual(raised.exception.code, "INVALID_TEXT")
        self.assertEqual(fake.calls, [])

    def test_too_many_chunks_is_bounded(self):
        engine, _ = self._engine_with_fake()
        text = ("가" * 100 + ".") * (cosyvoice3_worker.MAX_CHUNKS + 1)
        with self.assertRaises(cosyvoice3_worker.WorkerError) as raised:
            engine._chunks(text)
        self.assertEqual(raised.exception.code, "SYNTH_TOO_LONG")

    def test_unload_drops_the_model_reference(self):
        engine, _ = self._engine_with_fake()
        result = engine.unload()
        self.assertTrue(result["unloaded"])
        self.assertIsNone(engine.cosyvoice)

    def test_unload_nulls_wrapper_internals(self):
        engine, fake = self._engine_with_fake()
        engine.unload()
        self.assertIsNone(fake.model)
        self.assertIsNone(fake.frontend)


class ProtocolTests(unittest.TestCase):
    def test_parse_request_rejects_malformed_ndjson(self):
        for line in ("not json", "[]", '"text"'):
            with self.subTest(line=line):
                with self.assertRaises(cosyvoice3_worker.WorkerError) as raised:
                    cosyvoice3_worker.parse_request(line)
                self.assertEqual(raised.exception.code, "INVALID_REQUEST")

    def test_ping_reports_offline_state(self):
        result, stop = cosyvoice3_worker.handle(None, None, None, {"op": "ping"})
        self.assertEqual(result["pong"], True)
        self.assertFalse(stop)

    def test_unknown_op_is_reported(self):
        with self.assertRaises(cosyvoice3_worker.WorkerError) as raised:
            cosyvoice3_worker.handle(None, None, None, {"op": "explode"})
        self.assertEqual(raised.exception.code, "UNKNOWN_OP")

    def test_empty_text_is_rejected_before_inference(self):
        engine = mock.Mock()
        with self.assertRaises(cosyvoice3_worker.WorkerError) as raised:
            cosyvoice3_worker.handle(engine, None, None, {"op": "synth", "text": "   ", "outWav": "x"})
        self.assertEqual(raised.exception.code, "INVALID_TEXT")
        engine.synth.assert_not_called()

    def test_synth_requires_out_wav(self):
        engine = mock.Mock()
        with self.assertRaises(cosyvoice3_worker.WorkerError) as raised:
            cosyvoice3_worker.handle(engine, None, None, {"op": "synth", "text": "안녕"})
        self.assertEqual(raised.exception.code, "INVALID_TEXT")
        engine.synth.assert_not_called()


class MainBoundaryTests(unittest.TestCase):
    def test_main_rejects_alternate_reference_with_exit_1(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            model_dir = stub_model_tree(root / "model")
            approved = write_wav(root / "models" / "fish-speech" / "reference-owner.wav")
            alternate = write_wav(root / "alternate.wav")
            captured = io.StringIO()
            with mock.patch.object(cosyvoice3_worker, "APPROVED_REFERENCE", approved), \
                    mock.patch.object(cosyvoice3_worker, "OUTPUT", captured), \
                    mock.patch.object(sys, "stdin", io.StringIO("")):
                code = cosyvoice3_worker.main(
                    ["--model-dir", str(model_dir), "--reference", str(alternate)])
            self.assertEqual(code, 1)
            payload = json.loads(captured.getvalue().strip())
            self.assertEqual(payload["type"], "error")
            self.assertEqual(payload["code"], "REFERENCE_PATH_NOT_APPROVED")

    def test_main_missing_reference_exits_1(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            model_dir = stub_model_tree(root / "model")
            missing = root / "models" / "fish-speech" / "reference-owner.wav"
            captured = io.StringIO()
            with mock.patch.object(cosyvoice3_worker, "APPROVED_REFERENCE", missing), \
                    mock.patch.object(cosyvoice3_worker, "OUTPUT", captured), \
                    mock.patch.object(sys, "stdin", io.StringIO("")):
                code = cosyvoice3_worker.main(
                    ["--model-dir", str(model_dir), "--reference", str(missing)])
            self.assertEqual(code, 1)
            payload = json.loads(captured.getvalue().strip())
            self.assertEqual(payload["code"], "PENDING_OWNER_VOICE_SAMPLE")

    def test_main_missing_model_file_exits_1(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            model_dir = stub_model_tree(root / "model", skip="llm.pt")
            approved = write_wav(root / "models" / "fish-speech" / "reference-owner.wav")
            captured = io.StringIO()
            with mock.patch.object(cosyvoice3_worker, "APPROVED_REFERENCE", approved), \
                    mock.patch.object(cosyvoice3_worker, "APPROVED_REFERENCE_SHA256",
                                      sha256_of(approved)), \
                    mock.patch.object(cosyvoice3_worker, "OUTPUT", captured), \
                    mock.patch.object(sys, "stdin", io.StringIO("")):
                code = cosyvoice3_worker.main(
                    ["--model-dir", str(model_dir), "--reference", str(approved)])
            self.assertEqual(code, 1)
            payload = json.loads(captured.getvalue().strip())
            self.assertEqual(payload["code"], "MODEL_PATH_MISSING")
            self.assertIn("llm.pt", payload["reason"])

    def test_main_emits_instance_marker_in_ready(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            model_dir = stub_model_tree(root / "model")
            approved = write_wav(root / "models" / "fish-speech" / "reference-owner.wav")
            captured = io.StringIO()
            stdin_lines = io.StringIO('{"id": 1, "op": "ping"}\n{"id": 2, "op": "shutdown"}\n')
            with mock.patch.object(cosyvoice3_worker, "APPROVED_REFERENCE", approved), \
                    mock.patch.object(cosyvoice3_worker, "APPROVED_REFERENCE_SHA256",
                                      sha256_of(approved)), \
                    mock.patch.object(cosyvoice3_worker, "OUTPUT", captured), \
                    mock.patch.object(sys, "stdin", stdin_lines):
                code = cosyvoice3_worker.main([
                    "--model-dir", str(model_dir),
                    "--reference", str(approved),
                    "--instance", "inst-abc-123",
                ])
            self.assertEqual(code, 0)
            events = [json.loads(line) for line in captured.getvalue().strip().splitlines()]
            self.assertEqual(events[0]["type"], "ready")
            self.assertEqual(events[0]["instance"], "inst-abc-123")
            self.assertEqual(events[0]["pid"], os.getpid())
            self.assertEqual(events[1]["result"]["pong"], True)
            self.assertEqual(events[2]["result"]["shutdown"], True)


if __name__ == "__main__":
    unittest.main()
