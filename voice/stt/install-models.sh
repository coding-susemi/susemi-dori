#!/usr/bin/env bash
# One-time provisioning for the STT lane (Silero VAD + faster-whisper large-v3).
#
# Run inside the WSL distro that owns the GPU:
#   wsl -d SusemiVoice-W1 -- bash /mnt/c/.../voice/stt/install-models.sh
#
# This is the ONLY place a network download is allowed. It creates the dedicated
# venv, installs the pinned packages, and materializes the two model trees under
# voice/models/ (which is gitignored). Re-running verifies existing artifacts and
# downloads nothing; pass --force to re-download the weights.
set -euo pipefail

VENV="${STT_VENV:-/opt/voice-envs/stt-v2}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MODELS="${STT_MODELS_DIR:-$(cd "$HERE/.." && pwd)/models}"
WHISPER_DIR="$MODELS/faster-whisper/large-v3"
VAD_DIR="$MODELS/silero-vad"

WHISPER_REPO="Systran/faster-whisper-large-v3"
WHISPER_REVISION="edaa852ec7e145841d8ffdb056a99866b5f0a478"
TORCH_INDEX="https://download.pytorch.org/whl/cu129"
TORCH_VERSION="2.9.1"
FASTER_WHISPER_VERSION="1.2.1"
SILERO_VAD_VERSION="6.3"
NUMPY_VERSION="2.3.4"
SCIPY_VERSION="1.16.3"
SOUNDFILE_VERSION="0.13.1"
HUGGINGFACE_HUB_VERSION="0.36.0"

FORCE=0
if [ "${1:-}" = "--force" ]; then
  FORCE=1
fi

die() { echo "install-models: $*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "run as root inside WSL (the venv lives under /opt)"
[ -d /mnt/c ] || die "this script must run inside WSL"

echo "== venv =="
if [ ! -x "$VENV/bin/python" ]; then
  python3 -m venv "$VENV"
fi
"$VENV/bin/python" -c 'import sys; assert sys.version_info[:2] == (3, 12), sys.version' \
  || die "$VENV is not Python 3.12"
"$VENV/bin/pip" install --disable-pip-version-check -q -U pip

echo "== torch (CUDA) =="
if "$VENV/bin/python" -c 'import torch; assert torch.version.cuda' 2>/dev/null; then
  echo "torch already installed: $("$VENV/bin/python" -c 'import torch; print(torch.__version__)')"
else
  "$VENV/bin/pip" install --disable-pip-version-check --index-url "$TORCH_INDEX" \
    "torch==$TORCH_VERSION"
fi

echo "== faster-whisper stack =="
"$VENV/bin/pip" install --disable-pip-version-check \
  "faster-whisper==$FASTER_WHISPER_VERSION" "ctranslate2==4.9.1" \
  "numpy==$NUMPY_VERSION" "scipy==$SCIPY_VERSION" "soundfile==$SOUNDFILE_VERSION" \
  "huggingface-hub==$HUGGINGFACE_HUB_VERSION"

echo "== silero-vad (data files only; torch comes from the CUDA index above) =="
"$VENV/bin/pip" install --disable-pip-version-check --no-deps "silero-vad==$SILERO_VAD_VERSION"

echo "== silero-vad weights -> $VAD_DIR =="
mkdir -p "$VAD_DIR"
SILERO_DATA="$(find "$VENV/lib/python3.12/site-packages" -type f -name silero_vad.jit -printf '%h\n' | head -1)"
[ -n "$SILERO_DATA" ] || die "silero_vad.jit not found in the installed silero-vad package"
for name in silero_vad.jit silero_vad.onnx; do
  src="$SILERO_DATA/$name"
  dst="$VAD_DIR/$name"
  [ -f "$src" ] || die "packaged VAD file missing: $src"
  if [ "$FORCE" = 1 ] || [ ! -s "$dst" ]; then
    cp -f "$src" "$dst"
  fi
  [ -s "$dst" ] || die "VAD file is empty: $dst"
done

echo "== faster-whisper large-v3 -> $WHISPER_DIR =="
mkdir -p "$WHISPER_DIR"
if [ "$FORCE" = 1 ] || [ ! -s "$WHISPER_DIR/model.bin" ]; then
  HF_HUB_OFFLINE=0 "$VENV/bin/python" - "$WHISPER_REPO" "$WHISPER_REVISION" "$WHISPER_DIR" <<'PY'
import sys
from pathlib import Path
from huggingface_hub import snapshot_download

repo, revision, target = sys.argv[1], sys.argv[2], Path(sys.argv[3])
snapshot_download(
    repo_id=repo,
    revision=revision,
    local_dir=str(target),
    allow_patterns=["config.json", "model.bin", "preprocessor_config.json",
                    "tokenizer.json", "vocabulary.json"],
)
# Hub metadata is not needed at runtime; the worker only reads model files.
for cache in (target / ".cache",):
    if cache.is_dir():
        for path in sorted(cache.rglob("*"), reverse=True):
            path.rmdir() if path.is_dir() else path.unlink()
        cache.rmdir()
PY
else
  echo "weights already present; skipping download"
fi

for name in config.json model.bin preprocessor_config.json tokenizer.json vocabulary.json; do
  [ -s "$WHISPER_DIR/$name" ] || die "missing whisper artifact: $WHISPER_DIR/$name"
done
[ "$(stat -c %s "$WHISPER_DIR/model.bin")" -gt 3000000000 ] \
  || die "model.bin is unexpectedly small (truncated download?)"

echo "== summary =="
"$VENV/bin/pip" freeze | sort
du -sh "$VAD_DIR" "$WHISPER_DIR"
echo "install-models: OK"
