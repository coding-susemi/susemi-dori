"""Boundary tests for the Supertonic 3 CPU worker.

These tests never load the real 400 MB model. They pin the parts that decide
whether synthesis may run at all: the offline guard, the explicit 18-file
manifest, the F1..F5 preset gate, Korean chunking with control-token removal,
the zero-VRAM contract, the NDJSON request boundary, and reload-after-unload.
"""

import io
import json
import os
import socket
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

import numpy as np

import supertonic3_worker
import wav_concat

VOICE_STYLES = ("F1", "F2", "F3", "F4", "F5")
ALL_STYLES = VOICE_STYLES + ("M1", "M2", "M3", "M4", "M5")
SAMPLE_RATE = 44_100


def stub_model_tree(root: Path, skip: str | None = None) -> Path:
    root.mkdir(parents=True, exist_ok=True)
    for name in supertonic3_worker.MODEL_FILES:
        if name == skip:
            continue
        target = root / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(b"stub")
    return root


class FakeStyle:
    def __init__(self, name):
        self.name = name
        self.ttl = np.zeros((1, 2), dtype=np.float32)
        self.dp = np.zeros((1, 2), dtype=np.float32)


def fake_supertonic_module(*, frames: int = 4410, style_names=ALL_STYLES,
                           model_dir_override: str | None = None,
                           providers=("CPUExecutionProvider",)):
    """Build a stand-in `supertonic` package that records the load contract."""
    created = []

    class FakeTTS:
        def __init__(self, model="supertonic-3", model_dir=None, auto_download=True, **_kwargs):
            self.model = model
            self.requested_model_dir = Path(model_dir) if model_dir else None
            self.model_dir = Path(model_dir_override) if model_dir_override else Path(model_dir)
            self.auto_download = auto_download
            self.sample_rate = SAMPLE_RATE
            self.frames = frames
            self.voice_style_names = list(style_names)
            self.calls = []
            created.append(self)

        def get_voice_style(self, name):
            if name not in self.voice_style_names:
                raise FileNotFoundError(f"voice style {name}")
            return FakeStyle(name)

        def synthesize(self, text, voice_style, total_steps=8, speed=1.05,
                       max_chunk_length=None, silence_duration=0.3, lang=None, verbose=False):
            self.calls.append({
                "text": text,
                "style": voice_style.name,
                "totalSteps": total_steps,
                "speed": speed,
                "maxChunkLength": max_chunk_length,
                "silenceDuration": silence_duration,
                "lang": lang,
            })
            wav = np.full((1, frames), 0.25, dtype=np.float32)
            return wav, np.array([frames / SAMPLE_RATE], dtype=np.float32)

    module = types.ModuleType("supertonic")
    module.TTS = FakeTTS
    module.__version__ = "1.3.1"
    config = types.ModuleType("supertonic.config")
    config.DEFAULT_ONNX_PROVIDERS = list(providers)
    config.get_model_cache_dir = lambda _model: Path(os.environ["SUPERTONIC_CACHE_DIR"])
    module.config = config
    return module, config, created


def install_fake_supertonic(**kwargs):
    module, config, created = fake_supertonic_module(**kwargs)
    patcher = mock.patch.dict(sys.modules, {"supertonic": module, "supertonic.config": config})
    return patcher, created


def location_for(path: Path):
    return types.SimpleNamespace(source=path, load=path)


LONG_KOREAN_TEXT = " ".join(
    ["긴 답변도 문장마다 나누어 합성한 뒤 이어 붙이면 끝까지 또렷하게 들립니다."] * 12
)


class OfflineGuardTests(unittest.TestCase):
    def test_import_sets_offline_flags(self):
        self.assertEqual(os.environ.get("HF_HUB_OFFLINE"), "1")
        self.assertEqual(os.environ.get("TRANSFORMERS_OFFLINE"), "1")
        self.assertEqual(os.environ.get("HF_HUB_DISABLE_TELEMETRY"), "1")

    def test_audit_hook_blocks_socket_creation(self):
        with self.assertRaises(supertonic3_worker.NetworkForbidden) as raised:
            socket.socket()
        self.assertIn("socket.", str(raised.exception))
        self.assertIn("socket.__new__", supertonic3_worker.BLOCKED_EVENTS)

    def test_audit_hook_blocks_name_resolution(self):
        with self.assertRaises(supertonic3_worker.NetworkForbidden):
            socket.getaddrinfo("example.com", 443)


class ModelManifestTests(unittest.TestCase):
    def test_manifest_is_the_explicit_eighteen_file_tuple(self):
        self.assertIsInstance(supertonic3_worker.MODEL_FILES, tuple)
        self.assertEqual(len(supertonic3_worker.MODEL_FILES), 18)
        self.assertIn("onnx/vocoder.onnx", supertonic3_worker.MODEL_FILES)
        self.assertIn("voice_styles/F1.json", supertonic3_worker.MODEL_FILES)
        self.assertIn("onnx/unicode_indexer.json", supertonic3_worker.MODEL_FILES)
        for name in supertonic3_worker.MODEL_FILES:
            self.assertNotIn("*", name)

    def test_missing_onnx_artifact_is_named_in_model_path_missing(self):
        with tempfile.TemporaryDirectory() as tmp:
            model_dir = stub_model_tree(Path(tmp) / "model", skip="onnx/vocoder.onnx")
            with self.assertRaises(supertonic3_worker.WorkerError) as raised:
                supertonic3_worker.require_model(model_dir)
            self.assertEqual(raised.exception.code, "MODEL_PATH_MISSING")
            self.assertIn("onnx/vocoder.onnx", raised.exception.reason)

    def test_missing_style_artifact_is_model_path_missing(self):
        with tempfile.TemporaryDirectory() as tmp:
            model_dir = stub_model_tree(Path(tmp) / "model", skip="voice_styles/F3.json")
            with self.assertRaises(supertonic3_worker.WorkerError) as raised:
                supertonic3_worker.require_model(model_dir)
            self.assertEqual(raised.exception.code, "MODEL_PATH_MISSING")
            self.assertIn("voice_styles/F3.json", raised.exception.reason)

    def test_complete_tree_resolves_without_mirroring_off_the_mount(self):
        with tempfile.TemporaryDirectory() as tmp:
            model_dir = stub_model_tree(Path(tmp) / "model")
            location = supertonic3_worker.require_model(model_dir)
            self.assertEqual(location.source, location.load)


class VoiceStyleTests(unittest.TestCase):
    def test_f1_through_f5_are_the_only_presets(self):
        self.assertEqual(supertonic3_worker.VOICE_STYLES, VOICE_STYLES)
        self.assertEqual(supertonic3_worker.DEFAULT_VOICE_STYLE, "F1")
        for style in VOICE_STYLES:
            self.assertEqual(supertonic3_worker.validate_voice_style(style), style)

    def test_unknown_style_is_invalid(self):
        for value in ("Z9", "M1", "f1", "", None, 1):
            with self.subTest(value=value):
                with self.assertRaises(supertonic3_worker.WorkerError) as raised:
                    supertonic3_worker.validate_voice_style(value)
                self.assertEqual(raised.exception.code, "INVALID_VOICE_STYLE")

    def test_engine_constructor_rejects_a_bad_style(self):
        with tempfile.TemporaryDirectory() as tmp:
            location = location_for(Path(tmp))
            with self.assertRaises(supertonic3_worker.WorkerError) as raised:
                supertonic3_worker.Supertonic3Engine(location, "Z9")
            self.assertEqual(raised.exception.code, "INVALID_VOICE_STYLE")


class LoadContractTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name)

    def _engine(self):
        model_dir = stub_model_tree(self.root / "model")
        return supertonic3_worker.Supertonic3Engine(
            supertonic3_worker.require_model(model_dir), "F2")

    def test_load_uses_the_offline_cache_dir_contract(self):
        engine = self._engine()
        patcher, created = install_fake_supertonic()
        with patcher:
            engine.load()
        self.assertEqual(len(created), 1)
        loaded = created[0]
        self.assertEqual(loaded.model, "supertonic-3")
        self.assertFalse(loaded.auto_download)
        self.assertEqual(loaded.requested_model_dir, engine.location.load)
        self.assertEqual(os.environ["SUPERTONIC_CACHE_DIR"], str(engine.location.load))
        self.assertEqual(engine.sample_rate, SAMPLE_RATE)
        status = engine.status()
        self.assertTrue(status["loaded"])
        self.assertEqual(status["device"], "cpu")
        self.assertIs(status["usesGpu"], False)
        self.assertEqual(status["vramAllocatedMb"], 0)
        self.assertIs(status["offline"], True)
        self.assertEqual(status["voiceStyles"], list(VOICE_STYLES))
        self.assertEqual(status["runtime"]["providers"], ["CPUExecutionProvider"])

    def test_load_rejects_a_gpu_provider(self):
        engine = self._engine()
        patcher, _ = install_fake_supertonic(providers=("CUDAExecutionProvider",))
        with patcher, self.assertRaises(supertonic3_worker.WorkerError) as raised:
            engine.load()
        self.assertEqual(raised.exception.code, "VRAM_CONTRACT_VIOLATION")
        self.assertIsNone(engine.tts)

    def test_load_rejects_a_cache_dir_mismatch(self):
        engine = self._engine()
        module, config, _ = fake_supertonic_module()
        config.get_model_cache_dir = lambda _model: Path("/somewhere/else")
        with mock.patch.dict(sys.modules, {"supertonic": module, "supertonic.config": config}), \
                self.assertRaises(supertonic3_worker.WorkerError) as raised:
            engine.load()
        self.assertEqual(raised.exception.code, "MODEL_PATH_MISSING")

    def test_load_rejects_a_different_loaded_directory(self):
        engine = self._engine()
        patcher, _ = install_fake_supertonic(model_dir_override="/opt/models/elsewhere")
        with patcher, self.assertRaises(supertonic3_worker.WorkerError) as raised:
            engine.load()
        self.assertEqual(raised.exception.code, "MODEL_PATH_MISSING")

    def test_load_rejects_missing_preset_styles(self):
        engine = self._engine()
        patcher, _ = install_fake_supertonic(style_names=("F1", "F2", "M1"))
        with patcher, self.assertRaises(supertonic3_worker.WorkerError) as raised:
            engine.load()
        self.assertEqual(raised.exception.code, "MODEL_PATH_MISSING")
        self.assertIn("F3", raised.exception.reason)

    def test_load_is_idempotent(self):
        engine = self._engine()
        patcher, created = install_fake_supertonic()
        with patcher:
            engine.load()
            engine.load()
        self.assertEqual(len(created), 1)


class SynthesisPipelineTests(unittest.TestCase):
    def _engine_with_fake(self, frames: int = 4410):
        location = location_for(Path("/model"))
        engine = supertonic3_worker.Supertonic3Engine(location, "F1")
        engine.load = lambda: engine
        fake = fake_supertonic_module(frames=frames)[0].TTS(model_dir="/model")
        engine.tts = fake
        engine.sample_rate = SAMPLE_RATE
        engine.available_styles = tuple(fake.voice_style_names)
        return engine, fake

    def test_long_korean_text_is_chunked_and_losslessly_joined(self):
        self.assertGreater(len(LONG_KOREAN_TEXT), 450)
        with tempfile.TemporaryDirectory() as tmp:
            out_wav = Path(tmp) / "out" / "supertonic3-F3.wav"
            engine, fake = self._engine_with_fake()
            result = engine.synth(LONG_KOREAN_TEXT, out_wav, "F3")

            self.assertGreaterEqual(result["chunks"], 4)
            self.assertEqual(len(fake.calls), result["chunks"])
            self.assertEqual(sum(result["chunkCharacters"]),
                             sum(len(call["text"]) for call in fake.calls))
            for call in fake.calls:
                self.assertLessEqual(len(call["text"]), supertonic3_worker.MAX_CHUNK_CHARS)
                self.assertEqual(call["style"], "F3")
                self.assertEqual(call["totalSteps"], 8)
                self.assertEqual(call["speed"], 1.05)
                self.assertEqual(call["lang"], "ko")
                self.assertEqual(call["maxChunkLength"], supertonic3_worker.MAX_CHUNK_CHARS)
                self.assertEqual(call["silenceDuration"], 0.0)

            pad = (SAMPLE_RATE * supertonic3_worker.SILENCE_MS + 500) // 1000
            expected_frames = (result["chunks"] * fake.frames
                              + (result["chunks"] - 1) * pad)
            parsed = wav_concat.parse_wav_file(out_wav)
            self.assertEqual(parsed.sample_rate, SAMPLE_RATE)
            self.assertEqual(parsed.frame_count, expected_frames)
            self.assertEqual(result["frames"], expected_frames)
            self.assertEqual(result["durationMs"],
                             round(expected_frames * 1000 / SAMPLE_RATE))
            self.assertEqual(result["channels"], 1)
            self.assertEqual(result["sampleWidth"], 2)
            self.assertEqual(result["bytes"], out_wav.stat().st_size)
            self.assertEqual(result["speakerSource"], "supertonic3_preset_F3")
            self.assertEqual(result["voiceStyle"], "F3")
            self.assertEqual(result["device"], "cpu")
            self.assertIs(result["usesGpu"], False)
            self.assertEqual(result["vramAllocatedMb"], 0)
            self.assertIs(result["offline"], True)

    def test_exactly_one_chunk_for_a_short_sentence(self):
        with tempfile.TemporaryDirectory() as tmp:
            engine, fake = self._engine_with_fake()
            result = engine.synth("안녕하세요.", Path(tmp) / "short.wav", "F1")
            self.assertEqual(result["chunks"], 1)
            self.assertEqual(len(fake.calls), 1)
            self.assertEqual(result["frames"], fake.frames)
            self.assertEqual(result["speakerSource"], "supertonic3_preset_F1")

    def test_numbers_and_control_tokens_are_normalized_away(self):
        with tempfile.TemporaryDirectory() as tmp:
            engine, fake = self._engine_with_fake()
            result = engine.synth(
                "RTX 4090에서 4.2GB를 해제했고 2026년 11월 26일에 확인했습니다<|endofprompt|>",
                Path(tmp) / "numbers.wav", "F5")
            self.assertEqual(result["chunks"], 1)
            spoken = fake.calls[0]["text"]
            self.assertNotIn("<|", spoken)
            self.assertNotIn("4090", spoken)
            self.assertIn("사천구십", spoken)
            self.assertIn("기가바이트", spoken)
            self.assertIn("이천이십육", spoken)

    def test_control_token_only_text_is_invalid(self):
        engine, fake = self._engine_with_fake()
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(supertonic3_worker.WorkerError) as raised:
                engine.synth("<|ko|><|endofprompt|>", Path(tmp) / "out.wav", "F1")
        self.assertEqual(raised.exception.code, "INVALID_TEXT")
        self.assertEqual(fake.calls, [])

    def test_empty_and_whitespace_text_are_invalid(self):
        engine, fake = self._engine_with_fake()
        with tempfile.TemporaryDirectory() as tmp:
            for text in ("", "   ", "...", "!!!"):
                with self.subTest(text=text):
                    with self.assertRaises(supertonic3_worker.WorkerError) as raised:
                        engine.synth(text, Path(tmp) / "out.wav", "F1")
                    self.assertEqual(raised.exception.code, "INVALID_TEXT")
        self.assertEqual(fake.calls, [])

    def test_invalid_style_is_rejected_before_inference(self):
        engine, fake = self._engine_with_fake()
        with tempfile.TemporaryDirectory() as tmp:
            out_wav = Path(tmp) / "never.wav"
            with self.assertRaises(supertonic3_worker.WorkerError) as raised:
                engine.synth("안녕하세요.", out_wav, "Z9")
            self.assertEqual(raised.exception.code, "INVALID_VOICE_STYLE")
            self.assertFalse(out_wav.exists())
        self.assertEqual(fake.calls, [])

    def test_too_many_chunks_is_bounded(self):
        engine, _ = self._engine_with_fake()
        text = ("가" * 100 + ".") * (supertonic3_worker.MAX_CHUNKS + 1)
        with self.assertRaises(supertonic3_worker.WorkerError) as raised:
            engine._chunks(text)
        self.assertEqual(raised.exception.code, "SYNTH_TOO_LONG")

    def test_unload_drops_the_model_and_style_cache(self):
        engine, _ = self._engine_with_fake()
        engine._styles["F1"] = object()
        result = engine.unload()
        self.assertTrue(result["unloaded"])
        self.assertEqual(result["vramAllocatedMb"], 0)
        self.assertIsNone(engine.tts)
        self.assertEqual(engine._styles, {})
        self.assertEqual(engine.available_styles, ())

    def test_reload_after_unload_starts_a_fresh_model(self):
        with tempfile.TemporaryDirectory() as tmp:
            engine = supertonic3_worker.Supertonic3Engine(
                location_for(Path("/model")), "F1")
            patcher, created = install_fake_supertonic()
            with patcher:
                first = engine.synth("첫 번째 문장입니다.", Path(tmp) / "one.wav", "F1")
                unloaded = engine.unload()
                second = engine.synth("두 번째 문장입니다.", Path(tmp) / "two.wav", "F2")
            self.assertTrue(unloaded["unloaded"])
            self.assertEqual(len(created), 2)
            self.assertEqual(created[0].calls[0]["style"], "F1")
            self.assertEqual(created[1].calls[0]["style"], "F2")
            self.assertEqual(first["chunks"], 1)
            self.assertEqual(second["chunks"], 1)
            self.assertNotEqual(created[0], created[1])


class ProtocolTests(unittest.TestCase):
    def test_parse_request_rejects_malformed_ndjson(self):
        for line in ("not json", "[]", '"text"'):
            with self.subTest(line=line):
                with self.assertRaises(supertonic3_worker.WorkerError) as raised:
                    supertonic3_worker.parse_request(line)
                self.assertEqual(raised.exception.code, "INVALID_REQUEST")

    def test_ping_reports_the_cpu_contract(self):
        result, stop = supertonic3_worker.handle(None, "F1", {"op": "ping"})
        self.assertEqual(result["pong"], True)
        self.assertEqual(result["device"], "cpu")
        self.assertIs(result["usesGpu"], False)
        self.assertEqual(result["vramAllocatedMb"], 0)
        self.assertFalse(stop)

    def test_unknown_op_is_reported(self):
        with self.assertRaises(supertonic3_worker.WorkerError) as raised:
            supertonic3_worker.handle(None, "F1", {"op": "explode"})
        self.assertEqual(raised.exception.code, "UNKNOWN_OP")

    def test_empty_text_is_rejected_before_inference(self):
        engine = mock.Mock()
        with self.assertRaises(supertonic3_worker.WorkerError) as raised:
            supertonic3_worker.handle(engine, "F1", {"op": "synth", "text": "   ", "outWav": "x"})
        self.assertEqual(raised.exception.code, "INVALID_TEXT")
        engine.synth.assert_not_called()

    def test_synth_requires_out_wav(self):
        engine = mock.Mock()
        with self.assertRaises(supertonic3_worker.WorkerError) as raised:
            supertonic3_worker.handle(engine, "F1", {"op": "synth", "text": "안녕"})
        self.assertEqual(raised.exception.code, "INVALID_TEXT")
        engine.synth.assert_not_called()

    def test_request_style_overrides_the_launch_default(self):
        engine = mock.Mock()
        engine.synth.return_value = {"ok": True}
        result, _stop = supertonic3_worker.handle(
            engine, "F1", {"op": "synth", "text": "안녕", "outWav": "/tmp/x.wav", "voiceStyle": "F4"})
        self.assertEqual(result, {"ok": True})
        self.assertEqual(engine.synth.call_args.args[2], "F4")


class MainBoundaryTests(unittest.TestCase):
    def test_invalid_style_exits_1(self):
        with tempfile.TemporaryDirectory() as tmp:
            model_dir = stub_model_tree(Path(tmp) / "model")
            captured = io.StringIO()
            with mock.patch.object(supertonic3_worker, "OUTPUT", captured), \
                    mock.patch.object(sys, "stdin", io.StringIO("")):
                code = supertonic3_worker.main(
                    ["--model-dir", str(model_dir), "--voice-style", "Z9"])
            self.assertEqual(code, 1)
            payload = json.loads(captured.getvalue().strip())
            self.assertEqual(payload["type"], "error")
            self.assertEqual(payload["code"], "INVALID_VOICE_STYLE")

    def test_missing_model_file_exits_1(self):
        with tempfile.TemporaryDirectory() as tmp:
            model_dir = stub_model_tree(Path(tmp) / "model", skip="onnx/vocoder.onnx")
            captured = io.StringIO()
            with mock.patch.object(supertonic3_worker, "OUTPUT", captured), \
                    mock.patch.object(sys, "stdin", io.StringIO("")):
                code = supertonic3_worker.main(["--model-dir", str(model_dir)])
            self.assertEqual(code, 1)
            payload = json.loads(captured.getvalue().strip())
            self.assertEqual(payload["code"], "MODEL_PATH_MISSING")
            self.assertIn("onnx/vocoder.onnx", payload["reason"])

    def test_ready_line_is_emitted_for_a_complete_tree(self):
        with tempfile.TemporaryDirectory() as tmp:
            model_dir = stub_model_tree(Path(tmp) / "model")
            captured = io.StringIO()
            with mock.patch.object(supertonic3_worker, "OUTPUT", captured), \
                    mock.patch.object(sys, "stdin", io.StringIO('{"id":7,"op":"shutdown"}\n')):
                code = supertonic3_worker.main(["--model-dir", str(model_dir)])
            self.assertEqual(code, 0)
            events = [json.loads(line) for line in captured.getvalue().splitlines()]
            ready = events[0]
            self.assertIsNone(ready["id"])
            self.assertEqual(ready["type"], "ready")
            self.assertEqual(ready["device"], "cpu")
            self.assertIs(ready["usesGpu"], False)
            self.assertEqual(ready["vramAllocatedMb"], 0)
            self.assertIs(ready["offline"], True)
            self.assertEqual(ready["voiceStyle"], "F1")
            self.assertEqual(ready["voiceStyles"], list(VOICE_STYLES))
            self.assertIsInstance(ready["pid"], int)
            done = events[1]
            self.assertEqual(done["id"], 7)
            self.assertEqual(done["result"], {"shutdown": True})


if __name__ == "__main__":
    unittest.main()
