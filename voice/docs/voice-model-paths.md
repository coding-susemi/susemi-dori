# Voice Local Model & Weights Path Convention

All speech/voice models and weights MUST be loaded from fixed local paths under `voice/models/<family>/<name>/` so runtime execution never triggers repeated remote downloads.

## Standard Directory Layout

```
voice/models/
├── silero-vad/
├── faster-whisper/
│   └── large-v3/
├── fish-speech/
│   ├── 1.5/
│   └── reference-owner.wav
└── xtts/
    └── v2/
```

## Registered Paths

- `voice/models/silero-vad/` — Silero VAD model weights and config
- `voice/models/faster-whisper/large-v3/` — Faster-Whisper `large-v3` CTranslate2 model files
- `voice/models/fish-speech/1.5/` — Fish Speech 1.5 checkpoint and tokenizer artifacts
- `voice/models/fish-speech/reference-owner.wav` — Owner voice reference audio for Fish Speech cloning
- `voice/models/xtts/v2/` — Coqui XTTS v2 model weights and speaker/config files

## Rules

1. Runtime services and adapters must resolve models exclusively from these fixed local paths under `voice/models/<family>/<name>/` (no repeated runtime downloads).
2. Missing required model files at startup must fail explicitly with a clear path diagnostic rather than falling back to network downloads.
