# Voice Local Model & Weights Path Convention

All speech/voice models and weights MUST be loaded from fixed local paths under `voice/models/<family>/<name>/` so runtime execution never triggers repeated remote downloads. One-time placement is the only step allowed to reach the network; every runtime load is offline.

## Standard Directory Layout

```
voice/models/
├── silero-vad/
├── faster-whisper/
│   └── large-v3/
├── fish-speech/
│   ├── 1.5/
│   └── reference-owner.wav
├── xtts/
│   └── v2/
├── cosyvoice/
│   └── 3-0.5b/                 # FunAudioLLM/Fun-CosyVoice3-0.5B-2512 (GPU)
└── supertonic/
    └── 3/                      # Supertone/supertonic-3 (CPU, 0 VRAM)
```

## Registered Paths

- `voice/models/silero-vad/` — Silero VAD model weights and config
- `voice/models/faster-whisper/large-v3/` — Faster-Whisper `large-v3` CTranslate2 model files
- `voice/models/fish-speech/1.5/` — Fish Speech 1.5 checkpoint and tokenizer artifacts
- `voice/models/fish-speech/reference-owner.wav` — Owner voice reference audio for Fish Speech cloning (immutable; SHA256 `37674764d78098ee4f8c790682a4a54cb7a1c0dfda8e253de3307831b0ede40a`)
- `voice/models/xtts/v2/` — Coqui XTTS v2 model weights and speaker/config files
- `voice/models/cosyvoice/3-0.5b/` — Fun-CosyVoice3-0.5B-2512 checkpoint (pinned HF revision `29e01c4e8d000f4bcd70751be16fa94bf3d85a18`)
- `voice/models/supertonic/3/` — Supertonic 3 ONNX bundle and 10 voice styles (pinned HF revision `724fb5abbf5502583fb520898d45929e62f02c0b`)

## Fixed File Manifests

`voice/stt/model_cache.py:prepare_model_dir(source, names)` must receive these exact relative-path tuples. Globs are forbidden: a missing artifact has to fail as `MODEL_PATH_MISSING` with the absent path, never as a silently empty download.

`voice/models/cosyvoice/3-0.5b/` (14 files):

```
cosyvoice3.yaml
config.json
configuration.json
CosyVoice-BlankEN/config.json
CosyVoice-BlankEN/generation_config.json
CosyVoice-BlankEN/merges.txt
CosyVoice-BlankEN/model.safetensors
CosyVoice-BlankEN/tokenizer_config.json
CosyVoice-BlankEN/vocab.json
campplus.onnx
speech_tokenizer_v3.onnx
flow.pt
hift.pt
llm.pt
```

`voice/models/supertonic/3/` (18 files):

```
config.json
LICENSE
onnx/duration_predictor.onnx
onnx/text_encoder.onnx
onnx/tts.json
onnx/unicode_indexer.json
onnx/vector_estimator.onnx
onnx/vocoder.onnx
voice_styles/F1.json .. F5.json
voice_styles/M1.json .. M5.json
```

## ext4 Mirror Contract

The Windows trees under `voice/models/` are the single source of truth; the loaders read the ext4 mirror so 9p latency is paid once:

- `prepare_model_dir` mirrors `/mnt/c/.../voice/models/<family>/<name>/` into `/opt/voice-cache/models-v2/mnt/c/.../voice/models/<family>/<name>/`, preserving size and mtime.
- A cached file is reused while its size and `mtime_ns` match the source; a missing mirror is rebuilt from the local source on the next verify (no re-download).
- `VOICE_EXT4_CACHE_DIR` relocates the mirror root; `VOICE_DISABLE_EXT4_CACHE=1` forces direct 9p reads. `prepare_model_dir` falls back to the source path when the cache is unwritable.

## Offline Rules (runtime)

Every loader runs with the network guard installed **before** any model/runtime import:

1. `HF_HUB_OFFLINE=1` and `TRANSFORMERS_OFFLINE=1`.
2. `os.environ.pop("onnx_path", None)` — CosyVoice's `cosyvoice.utils.onnx` reads it at import and would build an online feature extractor from `speech_tokenizer_v3.batch.onnx`, which is intentionally not part of the 14-file manifest.
3. `sys.addaudithook(_forbid_network)` raising `NetworkForbidden` on `socket.__new__`, `socket.connect`, `socket.getaddrinfo`, `socket.sendto`, `urllib.Request`, `http.client.connect`, and the other socket/HTTP audit events.

CosyVoiceFrontEnd optionally imports `wetext`, whose `Normalizer` calls `modelscope.snapshot_download("pengzhendong/wetext")`. The audit hook blocks it before any socket connect/DNS answer; the frontend catches the exception and continues with `text_frontend=""`. Korean text normalization is owned by `voice/tts/ko_text.py` and is passed to the engine with `text_frontend=False`, so this fallback is expected and harmless.

### Fun-CosyVoice3-0.5B (GPU)

- Interpreter: `/opt/voice-envs/cosyvoice311/bin/python` (Python 3.11, torch 2.3.1+cu121, CUDA available).
- Source tree: `/opt/voice-cache/cosyvoice/source` plus `third_party/Matcha-TTS` on `sys.path`.
- Loader: `CosyVoice3(model_dir=<mirror>, load_trt=False, load_vllm=False, fp16=True)`.
- `spk2info.pt` is optional (`CosyVoiceFrontEnd` falls back to `{}`); it is not part of the manifest.

### Supertonic 3 (CPU, 0 VRAM)

- Interpreter: `/opt/voice-envs/supertonic/bin/python` (Python 3.11, `supertonic==1.3.1`, `onnxruntime` CPU).
- Exact offline directory contract: set `SUPERTONIC_CACHE_DIR` to the ext4 mirror and construct `TTS(model="supertonic-3", auto_download=False)`. The cache directory is resolved at call time by `supertonic.config.get_model_cache_dir("supertonic-3")`, so a late-set environment variable is honored.
- Equivalent explicit-path form: `TTS(model="supertonic-3", model_dir=<mirror>, auto_download=False)`.
- `auto_download=False` is mandatory: the default `True` calls `modelscope`/HuggingFace snapshot download when ONNX modules are absent.
- Verified sample rate is 44100 Hz; built-in styles are `F1..F5` and `M1..M5`.

## Reproducible Offline Verification

`voice/tts/verify_ko_models_offline.py` proves both trees load with zero network access. It installs the guard before importing anything, mirrors with the explicit manifest, runs the real loader, prints one `RESULT {json}` line, and makes the exit code agree with `RESULT["ok"]`.

```bash
MSYS_NO_PATHCONV=1 wsl.exe -d SusemiVoice-W1 --cd /mnt/c/Users/USER/orca/projects/susemi-dori-wt/voice-reconstruction-20261112 -- env PYTHONPATH=voice/stt /opt/voice-envs/cosyvoice311/bin/python voice/tts/verify_ko_models_offline.py --mode cosyvoice3
MSYS_NO_PATHCONV=1 wsl.exe -d SusemiVoice-W1 --cd /mnt/c/Users/USER/orca/projects/susemi-dori-wt/voice-reconstruction-20261112 -- env PYTHONPATH=voice/stt /opt/voice-envs/supertonic/bin/python voice/tts/verify_ko_models_offline.py --mode supertonic3
```

Both exit `0`. `--simulate-missing` copies the manifest to `/var/tmp`, removes `CosyVoice-BlankEN/model.safetensors` (or `onnx/vocoder.onnx`) from that copy, and must exit `1` with `missing_files` plus `ModelCacheError("MODEL_PATH_MISSING")`; the real tree is never touched.

The frozen hash baseline for this contract lives in `voice/docs/voice-tts-ko-baseline-20261126.json` (worktree `46137ea`, 42 tracked core files, 14 + 18 model manifests, reference WAV SHA256).

## Rules

1. Runtime services and adapters must resolve models exclusively from these fixed local paths under `voice/models/<family>/<name>/` (no repeated runtime downloads).
2. Missing required model files at startup must fail explicitly with a clear path diagnostic rather than falling back to network downloads.
3. New models are placed once, with an explicit manifest and a recorded revision, then verified by `verify_ko_models_offline.py` under the audit hook before any worker may load them.
4. Never overwrite or delete an existing model tree (`/opt/voice-cache/cosyvoice`, `voice/models/fish-speech`, `voice/models/xtts`) while placing a new one.
