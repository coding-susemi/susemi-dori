"""Regression tests for the shared offline ext4 model mirror.

Run from this directory:  python -m unittest -v test_model_cache
The mirror only applies to 9p `/mnt` sources, so the suite creates its scratch trees
beside this file (a real Windows mount inside WSL) and fails closed when run elsewhere.
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from model_cache import (ModelCacheError, cache_dir_for, missing_files,
                         prepare_model_dir)

HERE = Path(__file__).resolve().parent
SCRATCH = HERE / ".mirror-test"
FILES = ("config.json", "model.bin")


def write_files(directory, payloads):
    directory.mkdir(parents=True, exist_ok=True)
    for name, payload in payloads.items():
        (directory / name).write_bytes(payload)


class ModelCacheTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not HERE.as_posix().startswith("/mnt/"):
            raise unittest.SkipTest("the ext4 mirror only applies to 9p /mnt sources")
        SCRATCH.mkdir(exist_ok=True)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(SCRATCH, ignore_errors=True)

    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix="run-", dir=SCRATCH))
        self.cache = Path(tempfile.mkdtemp(prefix="cache-"))
        self.addCleanup(shutil.rmtree, self.root, True)
        self.addCleanup(shutil.rmtree, self.cache, True)
        self.source = self.root / "large-v3"
        write_files(self.source, {"config.json": b"config-v1", "model.bin": b"model-v1"})

    def test_mounted_source_is_copied_once_then_reused(self):
        first = prepare_model_dir(self.source, FILES, cache_root=self.cache)
        self.assertEqual(first.source, self.source)
        self.assertEqual(first.load, cache_dir_for(self.source, self.cache))
        self.assertEqual((first.load / "model.bin").read_bytes(), b"model-v1")
        target = first.load / "model.bin"
        target.write_bytes(b"X" * len(b"model-v1"))
        os.utime(target, ns=(target.stat().st_atime_ns,
                             (self.source / "model.bin").stat().st_mtime_ns))
        second = prepare_model_dir(self.source, FILES, cache_root=self.cache)
        self.assertEqual(second.load, first.load)
        self.assertEqual(target.read_bytes(), b"X" * len(b"model-v1"),
                         "a copy matching size and mtime must not be rewritten")

    def test_resized_or_retouched_source_refreshes_the_copy(self):
        first = prepare_model_dir(self.source, FILES, cache_root=self.cache)
        (self.source / "model.bin").write_bytes(b"model-v2-longer")
        prepare_model_dir(self.source, FILES, cache_root=self.cache)
        self.assertEqual((first.load / "model.bin").read_bytes(), b"model-v2-longer")
        stat = (self.source / "model.bin").stat()
        os.utime(self.source / "model.bin", ns=(stat.st_atime_ns, stat.st_mtime_ns + 1_000_000_000))
        prepare_model_dir(self.source, FILES, cache_root=self.cache)
        self.assertEqual((first.load / "model.bin").stat().st_mtime_ns,
                         (self.source / "model.bin").stat().st_mtime_ns)

    def test_opt_out_and_unwritable_cache_read_the_source(self):
        os.environ["VOICE_DISABLE_EXT4_CACHE"] = "1"
        self.addCleanup(os.environ.pop, "VOICE_DISABLE_EXT4_CACHE", None)
        self.assertEqual(prepare_model_dir(self.source, FILES, cache_root=self.cache).load,
                         self.source)
        self.assertFalse(cache_dir_for(self.source, self.cache).exists())
        os.environ.pop("VOICE_DISABLE_EXT4_CACHE")
        blocker = self.root / "blocked"
        blocker.write_bytes(b"")
        self.assertEqual(prepare_model_dir(self.source, FILES, cache_root=blocker).load,
                         self.source)

    def test_missing_or_empty_source_fails_closed_before_the_cache(self):
        stale = cache_dir_for(self.source, self.cache)
        write_files(stale, {"config.json": b"stale-config", "model.bin": b"stale-model",
                            "tokenizer.json": b"stale-tokenizer"})
        write_files(self.source, {"tokenizer.json": b"tokenizer"})
        (self.source / "config.json").write_bytes(b"")
        self.assertEqual(missing_files(self.source, FILES + ("tokenizer.json",)),
                         [str(self.source / "config.json")])
        with self.assertRaises(ModelCacheError) as caught:
            prepare_model_dir(self.source, FILES + ("tokenizer.json",), cache_root=self.cache)
        self.assertEqual(caught.exception.code, "MODEL_PATH_MISSING")
        self.assertIn(str(self.source / "config.json"), caught.exception.missing)
        self.assertEqual((stale / "config.json").read_bytes(), b"stale-config")
        self.assertEqual((stale / "tokenizer.json").read_bytes(), b"stale-tokenizer")

    def test_worker_exits_when_a_source_artifact_disappears(self):
        from worker import VAD_FILES, WHISPER_FILES

        vad = self.root / "silero-vad"
        write_files(vad, dict.fromkeys(VAD_FILES, b"vad"))
        write_files(self.source, dict.fromkeys(WHISPER_FILES, b"artifact"))
        mirrored = prepare_model_dir(self.source, WHISPER_FILES, cache_root=self.cache)
        prepare_model_dir(vad, VAD_FILES, cache_root=self.cache)
        stale = mirrored.load / "model.bin"
        before = stale.stat()
        (self.source / "model.bin").unlink()
        run = subprocess.run(
            [sys.executable, "-B", str(HERE / "worker.py"), "--model-dir", str(self.source),
             "--vad-dir", str(vad)],
            input='{"id":1,"op":"load"}\n', capture_output=True, text=True, timeout=180, check=False,
            env={**os.environ, "VOICE_EXT4_CACHE_DIR": str(self.cache)})
        self.assertEqual(run.returncode, 1, run.stderr[-2000:])
        fatal = json.loads(run.stdout.strip().splitlines()[0])
        self.assertEqual(fatal["code"], "MODEL_PATH_MISSING")
        self.assertIn(str(self.source / "model.bin"), fatal["missing"])
        after = stale.stat()
        self.assertEqual((after.st_size, after.st_mtime_ns), (before.st_size, before.st_mtime_ns),
                         "the stale cache must never stand in for a missing source artifact")

    def test_cache_key_is_the_absolute_source_path(self):
        sibling = self.root / "other" / "large-v3"
        write_files(sibling, {"config.json": b"c", "model.bin": b"m"})
        first = prepare_model_dir(self.source, FILES, cache_root=self.cache)
        second = prepare_model_dir(sibling, FILES, cache_root=self.cache)
        self.assertNotEqual(first.load, second.load)


if __name__ == "__main__":
    unittest.main()
