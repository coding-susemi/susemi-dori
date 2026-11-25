"""Offline ext4 read mirror for voice model trees that live on a 9p Windows mount.

`voice/models/<family>/<name>/` stays the single source of truth: a caller validates it
first, and only a verified tree is mirrored into /opt/voice-cache so the 9p latency is
paid once instead of on every model load. Missing or empty source artifacts never
reach the cache, and no step of this module performs network I/O. The cache root is
resolved per call, so `VOICE_EXT4_CACHE_DIR` (or an explicit `cache_root`) can point
the mirror at an isolated directory instead of the shared /opt tree.

Shared by `voice/stt/worker.py` (Silero VAD + faster-whisper) and
`voice/tts/fish_worker.py` (Fish-Speech 1.5); it lives here because both workers are
launched as scripts, so `voice/stt` is the module directory of one of them.
"""
import os
import shutil
from dataclasses import dataclass
from pathlib import Path

CACHE_ROOT = Path("/opt/voice-cache/models-v2")
CACHE_DIR_ENV = "VOICE_EXT4_CACHE_DIR"
MOUNT_PREFIXES = ("/mnt/",)
OPT_OUT_ENV = "VOICE_DISABLE_EXT4_CACHE"


class ModelCacheError(Exception):
    """The source tree cannot satisfy the required artifacts."""

    def __init__(self, code: str, reason: str, missing: list[str] | None = None) -> None:
        super().__init__(reason)
        self.code = code
        self.reason = reason
        self.missing = missing or []


@dataclass(frozen=True, slots=True)
class ModelLocation:
    """Authoritative source directory plus the directory the weights are read from."""

    source: Path
    load: Path


def missing_files(directory: Path, names: tuple[str, ...]) -> list[str]:
    """Full paths of the required artifacts that are absent or empty."""
    found = []
    for name in names:
        path = Path(directory) / name
        if not path.is_file() or path.stat().st_size == 0:
            found.append(str(path))
    return found


def default_cache_root() -> Path:
    """Cache root at call time: the env override wins, the shared ext4 mirror is the default."""
    return Path(os.environ.get(CACHE_DIR_ENV) or CACHE_ROOT)


def cache_dir_for(source: Path, cache_root: Path | None = None) -> Path:
    """Mirror directory for a source tree; the absolute path itself is the cache key."""
    root = default_cache_root() if cache_root is None else Path(cache_root)
    return root.joinpath(*[part for part in Path(source).parts if part != "/"])


def is_current(source: Path, cached: Path) -> bool:
    """A cached copy stays usable while it matches the source size and mtime."""
    if not cached.is_file():
        return False
    source_stat, cached_stat = source.stat(), cached.stat()
    return (cached_stat.st_size == source_stat.st_size
            and cached_stat.st_mtime_ns == source_stat.st_mtime_ns)


def mirror_file(source: Path, target: Path) -> None:
    """Replace `target` with a copy of `source`, never exposing a partial file."""
    target.parent.mkdir(parents=True, exist_ok=True)
    partial = target.with_name(target.name + ".part")
    try:
        shutil.copyfile(source, partial)
        shutil.copystat(source, partial)
        os.replace(partial, target)
    finally:
        partial.unlink(missing_ok=True)


def prepare_model_dir(source: Path, names: tuple[str, ...], *, cache_root: Path | None = None,
                      mount_prefixes: tuple[str, ...] = MOUNT_PREFIXES) -> ModelLocation:
    """Validate the authoritative tree, then report where the weights should be read from."""
    source = Path(source)
    missing = missing_files(source, names)
    if missing:
        raise ModelCacheError("MODEL_PATH_MISSING", "required model artifacts are missing", missing)
    cached = cache_dir_for(source, cache_root)
    mounted = any(source.as_posix().startswith(prefix) for prefix in mount_prefixes)
    if os.environ.get(OPT_OUT_ENV) == "1" or not mounted:
        return ModelLocation(source, source)
    try:
        for name in names:
            origin, target = source / name, cached / name
            if not is_current(origin, target):
                mirror_file(origin, target)
    except OSError:
        return ModelLocation(source, source)  # Unwritable cache: read the 9p tree directly.
    return ModelLocation(source, cached)
