# 수세미 Discord 음성 왕복 운영 및 복구 안내

이 문서는 휴대폰 Discord 음성방에서 소유자가 말한 내용을 로컬에서 전사하고, 격리된 확인 채널을 거쳐 PiOMO 본체에 전달한 뒤, 본체 답변을 한국어 음성으로 다시 들려주는 수세미 음성 파이프라인의 운영 및 장애 복구 절차다.

## 1. 개요 및 현재 검증 상태

한국어 TTS 전환 파이프라인(Todos 1~6 및 워커 종료 범위 보강 Todo 8) 구현과 실측 검증이 완료되었으며, 최종 승인 전 F3 수동 실통화 검증 1건만 남아 있다.

### 검증 완료 항목
- **Discord 송신 오프라인 및 60초+ 장문 재생 스케일링**: `ffmpeg-static` 바이너리 검증과 48 kHz 스테레오 PCM -> Opus 패킷 변환(`offline-check: ok`), `--ffmpeg-path` 오류 주입(`FFMPEG_NOT_FOUND`), 단일 연결 다중 클립 순차 재생(`openVoiceSendSession`), 60초 이상 장문 WAV 타임아웃 스케일링(`resolveClipTimeoutMs`: `Math.max(120_000, durationMs + 30_000)`)을 확인했다.
- **실제 휴대폰 발화 수신 및 DAVE 복호화**: `@discordjs/voice@1.0.0-dev`와 `@snazzah/davey@0.2.0` 조합으로 활성 DAVE 세션(protocol version 1, `passthroughDisabled: true`)에서 실제 휴대폰 발화 수신과 복호화(`RECEIVE_CAPTURE_OK`, `daveDecryptedPackets > 0`, `decryptFailures: 0`, `unencryptedPassthroughPackets: 0`)를 확인했다. 미입장 거부(`NOT_IN_VOICE`)와 복호화 오류 경계 주입(`BLOCKED_BY_DAVE_DECRYPT`)도 검증했다.
- **Silero VAD + faster-whisper large-v3 한국어 전사**: 실제 휴대폰 녹음 3문장(`voice/e2e/out/stt-sample-1.wav`~`3.wav`)을 로컬 CUDA 모델로 전사해 문장당 오인식 0단어(공백 및 문장부호 제외 기준)를 확인했고, 모델 누락 거부(`MODEL_PATH_MISSING`)를 검증했다.
- **한국어 TTS 전처리·무손실 WAV 병합 및 오프라인 이중 엔진**: 공유 한국어 숫자·단위 정규화 및 문장 분할(`voice/tts/ko_text.py`), 무손실 WAV 병합(`voice/tts/wav_concat.py`), `Fun-CosyVoice3-0.5B` GPU 워커(소유자 참조음 `voice/models/fish-speech/reference-owner.wav` 11.9초 기반), `Supertonic 3` CPU ONNX 워커(`F1`~`F5` 프리셋, VRAM 0 MB)를 오프라인 소켓 차단 훅(`_forbid_network`, `HF_HUB_OFFLINE=1`) 환경에서 검증했다.
- **A/B 한국어 실음성 비교 및 소유자 기본 엔진 확정**: 단문, 60초 이상 장문, 숫자·영문 혼합문 실측 비교(`voice/tts/compare-ko.mjs`)와 Discord 음성방(`1471365370723176550`) 비교 재생 후 소유자 결정(`Discord 1575468625731522561 / #1748 B -> cosyvoice3`)에 따라 기본 엔진을 `cosyvoice3`로 확정했다.
- **PiOMO 본체 브리지 및 끝단 왕복·GPU 자원 가드**: 지정 본체 세션 연동, 비-홈 격리 확인 채널(`1471365370723176550`, 봇 `@멘션` 금지, `discord-watch` 유입 0건) `취소`/`수정`/`확인` 왕복, 유휴 10분 해제(`idle_timeout`), 읽기 전용 WMI(`Win32_Process`) 게임 감지 즉시 언로드(`game_active`), 게임 중 재로드 차단(`GPU_BUSY_GAME_ACTIVE`), 종료 후 재적재(`gpu_reloaded`), 미등록 오류 코드 원문 기록(`--inject-unknown-error`)을 확인했다.

### 남은 최종 검증 항목
- **최종 F3 수동 검증(확정 기본 엔진 실통화 왕복 1회)**: GPU 모델 언로드 상태에서 소유자 확정 기본 엔진(`cosyvoice3`)으로 휴대폰 실발화, 전사, 확인 채널, 본체, 합성, 재생과 소유자 청취 일치, 전환 엔진 스모크 및 유휴/WMI 게임 가드를 최종 확인하는 F3 수동 검증이 남아 있다.

---

## 2. 확정 기본 TTS 엔진 및 전환 방법

### 소유자 확정 기본 설정
확정된 기본 엔진은 호스트 로컬 비추적 설정 파일 `voice/models/tts-default-engine.json`(gitignore 대상)에 저장된다.

- **확정 기본 엔진**: `cosyvoice3` (`Fun-CosyVoice3-0.5B`, GPU, 소유자 참조음 복제)
- **소유자 결정 참조**: `Discord 1575468625731522561 / #1748 B -> cosyvoice3`
- **확정 시각**: `2026-11-26T11:11:24.905Z` (비교 기준 `comparedAt`: `2026-11-26T09:13:32.093Z`)
- **소유자 비고**: `cosyvoice3`를 기본 엔진으로 사용하며, `supertonic3`는 언제든 전환 가능한 CPU 옵션으로 유지된다. 운영 중 `cosyvoice3` 첫 호출 대기나 속도가 느리게 느껴질 때는 아래 전환 옵션이나 기본값 재확정 명령으로 `supertonic3`로 바로 전환할 수 있다.

### 엔진 선택 우선순위
`voice/tts/engine-config.mjs`의 `resolveTtsConfig()`는 아래 순서로 엔진과 스타일을 결정한다.

1. **명시적 CLI 인자**: `roundtrip.mjs`의 `--tts-engine` / `--tts-voice-style`, 또는 `voice/tts/index.mjs`의 `--engine` / `--voice-style`
2. **환경 변수**: `VOICE_TTS_ENGINE` (`cosyvoice3 | supertonic3 | fish | xtts`)
3. **소유자 확정 설정 파일**: `voice/models/tts-default-engine.json` (`engine: "cosyvoice3"`)
4. **미확정 폴백**: 설정 파일이 없을 때만 `cosyvoice3` (`F1`, `isDefaultConfirmed: false`)

### 런타임 전환 옵션

```bash
# 1) 기본 확정 엔진(cosyvoice3) 그대로 음성 왕복 실행
node voice/e2e/roundtrip.mjs \
  --body-session <본체_세션_ID> \
  --confirm-channel-id 1471365370723176550 \
  --ops-log voice/e2e/out/voice-ops.log

# 2) 이번 실행만 CPU 초고속 엔진(Supertonic 3, F1~F5 중 선택)으로 전환
node voice/e2e/roundtrip.mjs \
  --body-session <본체_세션_ID> \
  --tts-engine supertonic3 \
  --tts-voice-style F1 \
  --ops-log voice/e2e/out/voice-ops.log

# 3) 환경 변수로 기본 전환 (지정 세션 동안 유효)
VOICE_TTS_ENGINE=supertonic3 node voice/e2e/roundtrip.mjs --body-session <본체_세션_ID>

# 4) TTS 단독 CLI에서 엔진/스타일 지정 테스트
node voice/tts/index.mjs --engine supertonic3 --voice-style F2 --text "테스트 문장입니다." --out-dir voice/e2e/out

# 5) 추후 기본 엔진을 영구 변경할 때 (소유자 결정 참조 필수)
node voice/tts/compare-ko.mjs --finalize-default --engine supertonic3 --voice-style F1 --owner-choice-ref "<소유자_결정_참조>"
```

- `--tts-engine` / `--engine` 허용값: `cosyvoice3`, `supertonic3`, `fish`, `xtts` (`tts/index.mjs`에서만 `both` 추가 허용, 단 `--check-offline --engine both`는 거부됨)
- `--tts-voice-style` / `--voice-style` 허용값: `F1`, `F2`, `F3`, `F4`, `F5` (`supertonic3` 전용. 다른 엔진에 스타일을 넘기면 `INVALID_VOICE_STYLE`로 거부됨)

---

## 3. 모델 경로, GPU 가드 분기 및 Todo 6 실측 비교

### 로컬 고정 모델 경로 및 GPU 자원 가드 분기
모든 음성 모델은 원격 다운로드 없이 고정 경로에서 로드되며, WSL 실행 시 `voice/stt/model_cache.py`가 명시적 파일 목록으로 `/opt/voice-cache/models-v2/` ext4 미러를 구성한다.

| 구분 | 로컬 고정 경로 | WSL Python 환경 | GPU 사용 및 `gpu-guard` 동작 |
| --- | --- | --- | --- |
| **Fun-CosyVoice3-0.5B** (`cosyvoice3`, 기본) | `voice/models/cosyvoice/3-0.5b/` (14종) + `voice/models/fish-speech/reference-owner.wav` | `/opt/voice-envs/cosyvoice311/bin/python` | `usesGpu: true`. 유휴 10분(`idle_timeout`) 또는 WMI 게임 감지(`game_active`) 시 PyTorch+ORT CUDA 컨텍스트까지 즉시 언로드 대상 |
| **Supertonic 3** (`supertonic3`, CPU 옵션) | `voice/models/supertonic/3/` (18종: ONNX 6종 + `F1`~`F5`, `M1`~`M5`) | `/opt/voice-envs/supertonic/bin/python` | `usesGpu: false` (CPU ONNX, VRAM 0 MB). 유휴/게임 언로드 이벤트에서 TTS 워커를 내리지 않고 Whisper STT만 GPU 가드 대상으로 관리 |
| **faster-whisper large-v3** (STT) | `voice/models/faster-whisper/large-v3/` | `/opt/voice-envs/cosyvoice311/bin/python` 등 | GPU 사용. 게임 실행 중에는 `supertonic3` 모드에서도 STT 보호로 `GPU_BUSY_GAME_ACTIVE` 발생 후 CPU 테스트 톤 출력 |
| **Silero VAD** (음성 구간 검출) | `voice/models/silero-vad/` | WSL 내장 | 전사 파이프라인 내부 로드 |
| **Fish-Speech 1.5 / XTTS v2** (레거시 기준선) | `voice/models/fish-speech/1.5/`, `voice/models/xtts/v2/` | `/opt/voice-envs/fish-speech/bin/python` | `usesGpu: true`. 하위 호환 전환용으로만 유지 |

### Todo 6 실측 비교 요약
동일한 한국어 평가 문장 3종(단문 40자, 숫자·단위·영문 혼합문 67자, 장문 다문장)에 대한 실측 결과(`voice/e2e/out/ko-compare-2026-11-26T09-16-00-000Z.json` 및 `cosyvoice3` 연속 호출 웜 측정)는 다음과 같다.

| 엔진 | 샘플레이트 | 단문 합성 / 길이 / RTF | 혼합문 합성 / 길이 / RTF | 장문 합성 / 길이 / RTF | 피크 VRAM | 비고 |
| --- | --- | --- | --- | --- | --- | --- |
| **fish** (기준선) | 44.1 kHz | 13,726 ms / 9.845초 / RTF 1.39 | 58,248 ms / 47.508초 / RTF 1.23 | 121,136 ms / 104.676초 / RTF 1.16 | 4,871 MB | 전 구간 RTF > 1.0 |
| **cosyvoice3** (확정 기본) | 24 kHz | 7,775 ms / 5.0초 / 첫 호출 RTF 1.555 (단독 점검 첫 호출 1.49, 웜 두 번째 호출 0.564 / 5.8초 클립) | 4,632 ms / 10.6초 / RTF 0.44 | 30,664 ms / 63.92초 / RTF 0.48 | 9,178 MB | 목소리 복제 유지, 웜 RTF < 0.6, 장문 63.92초 무뭉개짐 |
| **supertonic3** (`F1`, CPU 옵션) | 44.1 kHz | 743 ms / 6.478초 / RTF 0.11 | 1,142 ms / 11.424초 / RTF 0.10 | 5,902 ms / 65.891초 / RTF 0.09 (`F2` 장문 61.92초) | 0 MB (CPU) | GPU 0점유 초고속, `F1`~`F5` 프리셋 제공 |

---

## 4. 실행(시작) 절차

모든 명령은 작업 디렉터리 `C:/Users/USER/orca/projects/susemi-dori-wt/voice-reconstruction-20261112`에서 실행한다.

### 환경 준비
1. **Discord 봇 토큰**: 사용자 환경 변수 `SUSEMI_VOICE_DISCORD_TOKEN` 또는 로컬 인증 파일(`C:/Users/USER/.omo-stable-500/home/.config/agent-messenger/discordbot-credentials.json`)의 `gaebal-susemi` 토큰을 확인한다. 토큰 값은 화면, 로그, 채팅에 절대 출력하지 않는다.
2. **PiOMO 본체 세션 ID 확인**: 오케스트레이터 세션이 아니라 실제 본체 세션 ID(`--body-session <ID>`)를 지정한다.
3. **확인 채널 격리 원칙 준수**:
   - 확인 채널은 비-홈 확인 채널 `1471365370723176550`(기본값)만 사용한다.
   - 홈 채널 `1498069129964552404`, 홈 채널 하위 스레드, DM을 넘기면 일반 요청 감시기(`discord-watch`)와 충돌하므로 시작 직후 `CONFIRM_CHANNEL_NOT_ISOLATED`로 거부된다.
   - 확인 채널에서 `확인`, `수정: <정정문>`, `취소`를 입력할 때는 **봇을 `@멘션`하지 않는다.** 멘션이 포함되면 `MENTION_DISALLOWED`로 거부된다.

### 무인 사전점검 및 회귀 검증 명령

```bash
# 1) 오프라인 송신(FFmpeg 및 PCM->Opus 변환) 점검
node voice/discord/send.mjs --offline-check --ops-log voice/e2e/out/voice-ops.log

# 2) 확정 기본 TTS 엔진 오프라인 로드 점검 (인자 없이 기본 설정 자동 적용)
node voice/tts/index.mjs --check-offline

# 3) Discord 음성방 입장 및 DAVE 초기화 점검 (실발화 불필요)
node voice/discord/receive.mjs --precheck

# 4) 대상 Node 회귀 테스트 일괄 실행 (레거시 voice/test, voice/src 제외)
node --test voice/tts/*.test.mjs voice/resources/*.test.mjs voice/e2e/*.test.mjs voice/discord/*.test.mjs

# 5) WSL Python 단위 테스트 6종 순차 실행 (동시 wsl.exe 호출 금지, 한 번에 하나씩 실행)
MSYS_NO_PATHCONV=1 wsl.exe -d SusemiVoice-W1 --cd /mnt/c/Users/USER/orca/projects/susemi-dori-wt/voice-reconstruction-20261112 -- env PYTHONPATH=voice/tts:voice/stt /opt/voice-envs/cosyvoice311/bin/python -m unittest discover -s voice/tts -p "test_ko_text.py"
MSYS_NO_PATHCONV=1 wsl.exe -d SusemiVoice-W1 --cd /mnt/c/Users/USER/orca/projects/susemi-dori-wt/voice-reconstruction-20261112 -- env PYTHONPATH=voice/tts:voice/stt /opt/voice-envs/cosyvoice311/bin/python -m unittest discover -s voice/tts -p "test_wav_concat.py"
MSYS_NO_PATHCONV=1 wsl.exe -d SusemiVoice-W1 --cd /mnt/c/Users/USER/orca/projects/susemi-dori-wt/voice-reconstruction-20261112 -- env PYTHONPATH=voice/tts:voice/stt /opt/voice-envs/cosyvoice311/bin/python -m unittest discover -s voice/tts -p "test_cosyvoice3_worker.py"
MSYS_NO_PATHCONV=1 wsl.exe -d SusemiVoice-W1 --cd /mnt/c/Users/USER/orca/projects/susemi-dori-wt/voice-reconstruction-20261112 -- env PYTHONPATH=voice/tts:voice/stt /opt/voice-envs/cosyvoice311/bin/python -m unittest discover -s voice/stt -p "test_model_cache.py"
MSYS_NO_PATHCONV=1 wsl.exe -d SusemiVoice-W1 --cd /mnt/c/Users/USER/orca/projects/susemi-dori-wt/voice-reconstruction-20261112 -- env PYTHONPATH=voice/tts:voice/stt /opt/voice-envs/supertonic/bin/python -m unittest discover -s voice/tts -p "test_supertonic3_worker.py"
MSYS_NO_PATHCONV=1 wsl.exe -d SusemiVoice-W1 --cd /mnt/c/Users/USER/orca/projects/susemi-dori-wt/voice-reconstruction-20261112 -- env PYTHONPATH=voice/tts:voice/stt /opt/voice-envs/fish-speech/bin/python -m unittest discover -s voice/tts -p "test_fish_worker.py"
```

### 실제 음성 왕복 시작 명령 및 주요 옵션

```bash
node voice/e2e/roundtrip.mjs \
  --body-session <본체_세션_ID> \
  --confirm-channel-id 1471365370723176550 \
  --ops-log voice/e2e/out/voice-ops.log
```

주요 선택 옵션:
- `--tts-engine <name>`: 사용할 TTS 엔진(`cosyvoice3 | supertonic3 | fish | xtts`). 생략 시 `VOICE_TTS_ENGINE` > `voice/models/tts-default-engine.json` 순서로 선택한다.
- `--tts-voice-style <style>`: `supertonic3` 프리셋 목소리(`F1 | F2 | F3 | F4 | F5`).
- `--body-timeout-ms <ms>`: PiOMO 본체 응답 완료 대기 시간(기본 `240000`ms).
- `--capture-timeout-ms <ms>`: 음성방에서 소유자 발화 대기 시간(기본 `120000`ms).
- `--confirm-timeout-ms <ms>`: 확인 채널에서 소유자 응답(`확인`, `수정: <정정문>`, `취소`) 대기 시간(기본 `600000`ms).
- `--idle-timeout-ms <ms>`: 마지막 음성 활동 뒤 GPU 모델(`cosyvoice3` TTS 및 Whisper STT)을 내릴 때까지 기다리는 시간(기본 `600000`ms, 10분).
- `--game-process-names <csv>`: 읽기 전용 WMI(`Win32_Process`) 감시 대상 프로세스 목록(기본값 `crimsondesert.exe`, `obs64.exe`, `obs32.exe`, `obs.exe`).
- `--silence-ms <ms>`: 발화 종료로 판단하는 무음 길이(기본 `1000`ms).
- `--input-wav <경로> --confirm-mode qa-auto-confirm`: 사전 녹음된 WAV로 Discord 접속 없이 오프라인 파이프라인만 점검할 때 사용한다.

---

## 5. 중지 절차

1. 음성 왕복을 실행한 터미널에서 **`Ctrl+C`**(`SIGINT` 또는 `SIGTERM`)를 눌러 정상 종료한다(종료 코드: `SIGINT` 130, `SIGTERM` 143). 첫 번째 시그널로 종료 정리가 시작된 뒤 후속 시그널은 중복 실행하지 않고 무시한다.
2. 런타임 초기화가 끝난 상태의 정상 종료는 아래 순서로 자원을 정리한다.
   - **대기 중단 및 Discord 세션 해제(1단계)**: 진행 중인 소유자 확인 채널 대기(`AbortController`)와 시작 대기를 먼저 중단하고, `VoiceConnection.destroy()`와 `client.destroy()`를 호출해 음성방 퇴장과 Discord 연결 종료를 즉시 수행한다.
   - **GPU 자원 가드(`gpu-guard`) 정리(2단계)**: 유휴 타이머를 해제하고, 실행 중인 읽기 전용 WMI PowerShell 조회가 있으면 중단 신호를 보낸 뒤 완료를 기다려 잔류 PowerShell 프로세스가 남지 않게 닫는다.
   - **음성 모델 워커(`stt`, `tts`) 종료(3단계)**: 마지막으로 WSL(`SusemiVoice-W1`) 내부의 STT·TTS 워커에 `shutdown` 신호를 보내 CUDA 메모리와 프로세스를 닫는다(응답이 없으면 자기 인스턴스 pid/마커 기준으로만 종료한다).
3. **시작 도중 시그널 수신 시 단계별 정리**: `openReceiveSession` 대기 중에는 `installSignalHandlers`가 종료 코드(`130` 또는 `143`)를 기록하고 즉시 정리·종료한다. Discord `session`이 열린 뒤에는 `startupAbort`가 `openConfirmChannel`을 중단하고 확보된 자원만 획득 역순(`stack` -> `session`)으로 닫는다.
4. **본체 영향 없음**: 음성 도구를 중지해도 연결돼 있던 PiOMO 본체 세션이나 일반 `discord-watch` 프로세스는 꺼지지 않는다.
5. 비정상 종료로 프로세스가 남았을 때는 이 도구가 띄운 `node`와 WSL 음성 워커만 확인해 정리하고, 본체·감시기·게임 프로세스는 건드리지 않는다.

---

## 6. 로그 위치

운영 중 기록되는 주요 로그와 증거 파일은 모두 `voice/e2e/out/` 아래에 저장된다.

- `voice/e2e/out/voice-ops.log`: `--ops-log voice/e2e/out/voice-ops.log` 지정 시 기록되는 통합 운영 로그(추가 전용). 실행 시작 줄(`run:`), FFmpeg 검증(`ffmpeg: ok`), GPU 상태 변화, 실패 코드, 미등록 오류 코드 원문이 순서대로 쌓인다.
- `voice/e2e/out/send-<ts>.log`: `node voice/discord/send.mjs` 실전 송신 실행마다 생성되는 개별 송신 로그(`--offline-check` 제외).
- `voice/e2e/out/roundtrip-<ts>.json` 및 `voice/e2e/out/roundtrip-<ts>.log`: `roundtrip.mjs` 실행 1건마다 남는 결과 파일. 선택된 TTS 엔진·스타일, 확인 채널 격리 판정, GPU 상태, 전사 결과, 본체 응답, 단계별 소요 시간(`timings`), 실패 코드가 기록되며, `--ops-log`를 생략하면 로그가 `roundtrip-<ts>.log`에 저장된다.
- `voice/e2e/out/ko-compare-<ts>.json`: `compare-ko.mjs` 실행 시 생성되는 한국어 엔진별 비교 실측 JSON 및 생성 WAV 모음.
- `voice/e2e/out/dave-decrypt-blocked-<ts>.json` / `receive-precheck-<ts>.json` / `receive-<ts>.json`: DAVE 복호화 실패 보류 영수증, 입장 사전점검 결과, 실발화 수신 캡처 결과 JSON.

---

## 7. 실패 코드 및 1줄 복구 조치

잘못된 CLI 플래그(예: `node voice/e2e/roundtrip.mjs --tts-engine bad`)는 런타임 생성 전 `USAGE_INVALID_VALUE`를 출력하고 종료 코드 `2`로 종료한다. 예상치 못한 런타임 오류나 미등록 오류가 발생하면 운영 로그(`--ops-log` 또는 `roundtrip-<ts>.log`)에 오류 코드와 요약이 기록되고 종료 코드 `1`로 종료한다(`--inject-unknown-error E_TTS_KO_UNKNOWN --ops-log voice/e2e/out/voice-ops.log` 실행 시 종료 코드 `1`과 로그 끝줄에 `E_TTS_KO_UNKNOWN` 원문 기록).

### 1) `DAVE_DECRYPT_FAILED` (및 `BLOCKED_BY_DAVE_DECRYPT`)
- **증상 / 의미**: 활성 DAVE 종단간 암호화 음성방에서 수신 오디오 패킷 복호화에 실패(`Failed to decrypt: ...`)하거나 비암호화 패스스루 패킷만 수신되어 처리를 중단하고 `voice/e2e/out/dave-decrypt-blocked-<ts>.json` 영수증을 남긴 상태다.
- **복구 1줄 조치**: 복호화를 우회하지 말고 음성 실행을 중단한 뒤 `voice/e2e/out/dave-decrypt-blocked-<ts>.json` 영수증을 첨부해 `@discordjs/voice`·`@snazzah/davey` 라이브러리/패치 범위를 보고하고 승인을 기다린다.

### 2) `MODEL_PATH_MISSING`
- **증상 / 의미**: 고정 로컬 경로(`voice/models/faster-whisper/large-v3/`, `voice/models/silero-vad/`, `voice/models/cosyvoice/3-0.5b/`, `voice/models/supertonic/3/`, `voice/models/fish-speech/1.5/`)에 필수 모델 파일이 없거나 비어 있어 원격 다운로드 없이 시작을 거부한 상태다. `cosyvoice3` 또는 `fish` 합성 시 `voice/models/fish-speech/reference-owner.wav`가 없으면 `PENDING_OWNER_VOICE_SAMPLE`로 차단된다(`supertonic3`는 참조음 없이 동작).
- **복구 1줄 조치**: `node voice/tts/index.mjs --check-offline`로 누락된 모델 경로 또는 `reference-owner.wav` 배치를 확인하고 복구한 뒤 재실행한다.

### 3) `FFMPEG_NOT_FOUND`
- **증상 / 의미**: `--ffmpeg-path`에 잘못된 경로를 지정했거나 실행 가능한 FFmpeg 바이너리를 찾지 못해 Discord 송신 오디오 디코딩이 시작 전에 실패한 상태다.
- **복구 1줄 조치**: 잘못 지정한 `--ffmpeg-path` 옵션을 제거하고 `ffmpeg-static` 기본 경로로 `node voice/discord/send.mjs --offline-check --ops-log voice/e2e/out/voice-ops.log`를 다시 실행한다.

### 4) `BODY_ENDPOINT_CLOSED`
- **증상 / 의미**: PiOMO 본체 소켓 연결이 닫혔거나 `--body-session`으로 지정한 본체 세션이 꺼져 있어 전사 문장을 전달하지 못한 상태다(본체가 일시정지 상태일 때는 `BRIDGE_BODY_PAUSED` 반환).
- **복구 1줄 조치**: PiOMO 본체 세션이 살아 있는지와 `--body-session` ID가 맞는지 확인한 뒤 본체를 재가동(또는 일시정지 해제)하고 음성 왕복을 다시 연결한다.

### 5) `GPU_BUSY_GAME_ACTIVE`
- **증상 / 의미**: 읽기 전용 WMI(`Win32_Process`) 감시가 실행 중인 게임 또는 OBS(`crimsondesert.exe`, `obs64.exe` 등)를 감지해 GPU 모델(`cosyvoice3` TTS 및 Whisper STT)을 즉시 언로드하고 재로드를 차단한 상태다(`supertonic3` 사용 시에도 STT 보호로 동일하게 차단되고 CPU 테스트 톤 출력).
- **복구 1줄 조치**: 실행 중인 게임이나 OBS를 종료해 읽기 전용 WMI 감지가 해제된 것을 확인한 뒤 음성 요청을 다시 시도한다.

### 6) `INVALID_VOICE_STYLE`
- **증상 / 의미**: `--tts-voice-style` 또는 `--voice-style`에 `F1`~`F5` 외의 값(예: `Z9`)을 지정했거나, 프리셋 목소리를 지원하지 않는 엔진(`cosyvoice3`, `fish`, `xtts`)에 스타일 옵션을 전달한 상태다.
- **복구 1줄 조치**: `supertonic3`일 때는 `--tts-voice-style`을 `F1`~`F5` 중 하나로 지정하고, `cosyvoice3` 등 다른 엔진에서는 스타일 옵션을 빼고 다시 실행한다.

### 7) `PENDING_OWNER_TTS_CHOICE`
- **증상 / 의미**: `node voice/tts/compare-ko.mjs --finalize-default` 실행 시 `--engine` 또는 `--owner-choice-ref`가 빠져 소유자 선택 없이 기본 엔진이 임의로 확정되는 것을 차단한 상태다.
- **복구 1줄 조치**: 소유자 청취 선택 엔진(`--engine cosyvoice3` 또는 `supertonic3`)과 결정 참조(`--owner-choice-ref <id>`)를 모두 넣어 `--finalize-default`를 다시 실행한다.

### 8) `WAV_CONCAT_MISMATCH`
- **증상 / 의미**: 한국어 장문 분할 합성 후 `wav_concat.py` 병합 단계에서 청크 간 샘플레이트 불일치(예: 24 kHz와 44.1 kHz 혼합), 스테레오 입력, 비-PCM16 또는 손상된 `data` 청크가 감지되어 병합을 중단한 상태다.
- **복구 1줄 조치**: 해당 출력 폴더의 불완전한 임시 WAV 파일을 정리한 뒤 단일 엔진·동일 샘플레이트 설정으로 합성을 다시 실행하고 `test_wav_concat.py`로 병합기를 점검한다.

---

## 9. Codex Live(실시간 V3 음성) 진입 참조 (2026-11-27)

이 문서의 턴제 왕복 경로(`roundtrip.mjs`)는 그대로 유지된다. ChatGPT Pro 실시간 V3 음성으로 양방향 대화하고 실제 작업만 본체에 위임하는 **Codex Live** 경로는 별도 CLI(`voice/src/cli/codex-discord.mjs`)로 운영하며, 사전점검·실행·중지·오류 코드별 복구·Pro 한도 주의·로컬 폴백 전환은 `voice/docs/voice-codex-live-ops-20261127.md`를 따른다.

- **사전점검**: `node voice/src/adapters/codex-live/preflight.mjs --json` 및 `node voice/src/cli/codex-discord.mjs --offline-check --out voice/e2e/out/codex-live-offline.json`
- **실행**: `node voice/src/cli/codex-discord.mjs --body-session <ID> --guild 1471365369813008481 --channel 1471365370723176550 --owner 682201334220324894 --confirm-channel-id 1471365370723176550 --ops-log voice/e2e/out/codex-live-ops.log`
- **중지**: 실행 터미널에서 `Ctrl+C` 1회. 두 번째 `Ctrl+C`는 강제 종료이며, 본체·감시기·게임 프로세스는 건드리지 않는다.
- **폴백**: `LIVE_SIN_QUOTA` 또는 Live 레인 상실 시에만 검증된 종료 후 같은 Discord 세션에서 `cosyvoice3`/`supertonic3`로 1회 고정 전환한다(프라이버시/DAVE/`LIVE_UNSAFE`는 폴백 없이 종료).
- **한도/보안**: Pro 실시간 음성 한도 소진은 `LIVE_SIN_QUOTA`로만 분류하며, API 키 우회·병렬 통화·본체 재전송은 금지한다. 토큰/인증값은 로그·증거·채팅에 남기지 않는다.
- **위임 큐**: Codex Live는 본체가 바빠도 위임을 거절하지 않는다. 본체 세션마다 최대 8개 FIFO에 넣고 하나씩 실행하며, 접수(`accepted`/`queued`), 시작(`running`), 120초 진행 안내(`progress`, 작업당 한 번), 완료(`completed`)/실패(`failed`)를 음성으로 알린다. 턴제 왕복(`roundtrip.mjs`)에는 이 큐가 없다.
- **상태별 복구**: `queue_full reason=capacity`는 하나 끝난 뒤 다시 요청하고, `queue_full reason=tombstone_saturated`는 새 통화를 시작한다. `body_busy`/`body_paused`는 본체 작업을 끝내거나 다시 켠 뒤 다시 말하고, `ask_again`은 할 일을 한 문장으로 다시 말한다. `turn_error`는 `failed`와 같이 본체 화면을 확인한 뒤 새로 요청하고, `outcome_unknown`(600초 마감)은 재전송하지 말고 본체 화면에서 결과를 확인한다. 전체 표는 Codex Live 문서 3.4절에 있다.
- **로그 읽기**: `codex-live-ops.log`의 `delegation-status disposition=<단계> queue=<n> position=<n>`은 생애주기 단계와 세션 미완료 작업 수(`queue`), 큐 안 순서(`position`, 0이 실행 중)다. 성공한 작업의 마지막 `delegation-status`는 `completed`, 본체 턴 오류는 `failed`다. `delegation-result`는 최종 영수증으로 `delivered`/`no_speech`를 유지하고 `speech=delivered|failed`, `speech_code=<허용 코드>`, `queue_full`이면 `reason=` 토큰을 붙인다.
- **모바일 화면 안내**: 휴대폰 음성 통화는 본체 답변의 `상황판:` 줄이나 표를 읽지 않고, "화면에 적어 뒀어" 같은 화면 안내도 말하지 않는다. 데스크톱/로컬 TTS 경로는 기존 기본 동작을 유지한다.
- **바뀌지 않은 것**: 600초 하드 마감, 마감 후 재전송 없음, 실행 중인 작업에만 적용되는 취소/조향 경계는 그대로다.
