# 수세미 Discord 음성 왕복 운영 및 복구 안내

이 문서는 휴대폰 Discord 음성방에서 소유자가 말한 내용을 로컬에서 전사하고, 격리된 확인 채널을 거쳐 PiOMO 본체에 전달한 뒤, 본체 답변을 음성으로 다시 들려주는 수세미 음성 파이프라인의 운영 및 장애 복구 절차다.

## 1. 개요 및 현재 검증 상태

Todos 1~8 구현과 실측 검증이 끝난 항목과, 최종 승인 전에 남은 수동 검증 1건은 아래와 같다.

### 검증 완료 항목
- **Discord 송신 오프라인 및 실음성 재생 점검**: `ffmpeg-static` 바이너리 검증과 48 kHz 스테레오 PCM -> Opus 패킷 변환(`offline-check: ok`), `--ffmpeg-path` 오류 주입(`FFMPEG_NOT_FOUND`), 실제 음성방 재생 완료(`playback: finished`)를 확인했다.
- **실제 휴대폰 발화 수신 및 DAVE 복호화**: `@discordjs/voice@1.0.0-dev`와 `@snazzah/davey@0.2.0` 조합으로 활성 DAVE 세션(protocol version 1, `passthroughDisabled: true`)에서 실제 휴대폰 발화 수신과 복호화(`RECEIVE_CAPTURE_OK`, `daveDecryptedPackets > 0`, `decryptFailures: 0`, `unencryptedPassthroughPackets: 0`)를 확인했다. 미입장 거부(`NOT_IN_VOICE`)와 복호화 오류 경계 주입(`BLOCKED_BY_DAVE_DECRYPT`)도 검증했다.
- **Silero VAD + faster-whisper large-v3 한국어 3문장 실음성 전사**: 실제 휴대폰 녹음 3문장(`voice/e2e/out/stt-sample-1.wav`~`3.wav`)을 로컬 CUDA 모델로 전사해 문장당 오인식 0단어(공백 및 문장부호 제외 기준)를 확인했고, 모델 누락 거부(`MODEL_PATH_MISSING`)를 검증했다.
- **Fish-Speech 1.5 + XTTS2 소유자 참조음 합성**: 소유자 참조 음성(`voice/models/fish-speech/reference-owner.wav`, 11.9초, 24 kHz mono)을 기준으로 Fish-Speech 1.5와 XTTS2 비교 합성(2문장 모두 1초 초과)을 완료했고, 참조음 누락 시 작업 전 즉시 차단(`PENDING_OWNER_VOICE_SAMPLE`)을 확인했다.
- **PiOMO 본체 브리지**: 지정 본체 세션에 글 요청을 보내 완료 이벤트와 최종 답을 받고, 기록 재조회 일치와 일시정지(`BRIDGE_BODY_PAUSED`) 및 연결 끊김(`BODY_ENDPOINT_CLOSED`) 처리를 확인했다.
- **끝단 폰-음성 통합 왕복(취소/수정/확인+청취 일치)**: 비-홈 격리 확인 채널(`1471365370723176550`, 봇 `@멘션` 금지, `discord-watch` 유입 0건)에서 실제 Discord 입력 `취소`(본체 요청 0건), `수정: <정정문>`(정정문만 1건 전달), `확인` 실발화 왕복과 소유자 청취 내용 일치(`OWNER_CONFIRMED_MATCH`)를 확인했다. 실측 지연은 소유자 결정(`#1735 -> A`)에 따라 콜드 왕복 약 55~88초(`qa-auto-confirm` 약 54.8~77.9초, 실통화 Run 9 캡처 및 확인 대기 제외 약 87.8초)다.
- **실 GPU 유휴 해제 및 읽기 전용 WMI 게임 차단과 복구**: 유휴 만료 시 실 GPU VRAM 회수(8612 MiB -> 3379 MiB, `gpu_unloaded: idle_timeout`), 읽기 전용 WMI(`Win32_Process`) 더미 게임 프로세스(`voice-qa-dummy-game.exe`) 감지 즉시 언로드(8596 MiB -> 3361 MiB, `gpu_unloaded: game_active`), 실행 중 재로드 차단(`GPU_BUSY_GAME_ACTIVE`), 종료 후 재적재(`gpu_reloaded`)를 확인했다.
- **확인 채널 격리 및 오류 기록**: 홈 채널 지정 시 Discord 접속 전 거부(`CONFIRM_CHANNEL_NOT_ISOLATED`)와 미등록 오류 코드 원문 기록(`--inject-unknown-error`)을 확인했다.

### 남은 최종 검증 항목
- **최종 F3 수동 검증(모델 언로드 상태 폰 실발화 최종 왕복 1회)**: GPU 음성 모델이 내려간 상태에서 휴대폰 실발화, 모델 재적재, 전사, 확인 채널, 본체, 합성, 음성방 재생과 소유자 청취 일치까지 최종 확인하는 F3 수동 검증 1회만 남아 있다.

---

## 2. 실행(시작) 절차

모든 명령은 작업 디렉터리 `C:/Users/USER/orca/projects/susemi-dori-wt/voice-reconstruction-20261112`에서 실행한다.

### 환경 준비
1. **Discord 봇 토큰**: 사용자 환경 변수 `SUSEMI_VOICE_DISCORD_TOKEN`을 설정하거나 로컬 인증 파일(`C:/Users/USER/.omo-stable-500/home/.config/agent-messenger/discordbot-credentials.json`)에 `gaebal-susemi` 토큰이 들어 있는지 확인한다. 토큰 값은 화면, 로그, 채팅에 절대 출력하지 않는다.
2. **PiOMO 본체 세션 ID 확인**: 음성으로 대화를 보낼 대상 본체 세션 ID(`--body-session <ID>`)를 확인한다. 오케스트레이터 세션이 아니라 실제 본체 세션을 지정해야 한다.
3. **확인 채널 격리 원칙 준수**:
   - 확인 채널은 비-홈 확인 채널 `1471365370723176550`(기본값)만 사용한다.
   - 홈 채널 `1498069129964552404`, 홈 채널 하위 스레드, DM을 `--confirm-channel-id`로 넘기면 일반 요청 감시기(`discord-watch`)와 충돌하므로 시작 직후 `CONFIRM_CHANNEL_NOT_ISOLATED`로 거부된다.
   - 확인 채널에서 `확인`, `수정: <정정문>`, `취소`를 입력할 때는 **봇을 `@멘션`하지 않는다.** 멘션이 포함되면 `MENTION_DISALLOWED`로 거부된다.

### 무인 사전점검 명령
실제 음성 왕복을 띄우기 전, 아래 명령으로 송신·수신·모델 상태를 먼저 점검할 수 있다.

```bash
# 1) 오프라인 송신(FFmpeg 및 PCM->Opus 변환) 점검
node voice/discord/send.mjs --offline-check --ops-log voice/e2e/out/voice-ops.log

# 2) Discord 음성방 입장 및 DAVE 초기화 점검 (실발화 불필요)
node voice/discord/receive.mjs --precheck

# 3) Fish-Speech 1.5 오프라인 CUDA 로드 점검
node voice/tts/index.mjs --check-offline
```

### 실제 음성 왕복 시작 명령
```bash
node voice/e2e/roundtrip.mjs \
  --body-session <본체_세션_ID> \
  --confirm-channel-id 1471365370723176550 \
  --ops-log voice/e2e/out/voice-ops.log
```

주요 선택 옵션:
- `--body-timeout-ms <ms>`: PiOMO 본체 응답 완료를 기다리는 최대 시간. 기본값은 `240000`(240초)이다.
- `--capture-timeout-ms <ms>`: 음성방에서 소유자 발화를 기다리는 최대 시간(기본 `120000`ms).
- `--confirm-timeout-ms <ms>`: 확인 채널에서 소유자 응답(`확인`, `수정: <정정문>`, `취소`)을 기다리는 최대 시간(기본 `600000`ms).
- `--idle-timeout-ms <ms>`: 마지막 음성 활동 뒤 GPU 모델(STT/TTS)을 메모리에서 내릴 때까지 기다리는 시간. 기본값은 `600000`(10분)이다.
- `--game-process-names <csv>`: 읽기 전용 WMI(`Win32_Process`)로 감시할 프로세스 이름 목록(쉼표 구분). 생략 시 기본값(`crimsondesert.exe`, `obs64.exe`, `obs32.exe`, `obs.exe`)을 사용한다. 감시 대상이 실행 중이면 유휴 시간을 기다리지 않고 즉시 GPU 모델을 내리며, 해당 프로세스가 모두 닫힐 때까지 다음 음성 요청의 모델 재로드를 보류한다.
- `--silence-ms <ms>`: 발화 종료로 판단하는 무음 길이(기본 `1000`ms).
- `--input-wav <경로> --confirm-mode qa-auto-confirm`: 사전 녹음된 WAV로 Discord 접속 없이 오프라인 파이프라인만 점검할 때 사용한다.

---

## 3. 중지 절차

1. 음성 왕복을 실행한 터미널에서 **`Ctrl+C`**(`SIGINT` 또는 `SIGTERM`)를 눌러 정상 종료한다(종료 코드: `SIGINT` 130, `SIGTERM` 143). 첫 번째 시그널로 종료 정리가 시작된 뒤 후속 시그널은 중복 실행하지 않고 무시한다.
2. 런타임 초기화가 끝난 상태의 정상 종료는 아래 순서로 자원을 정리한다.
   - **대기 중단 및 Discord 세션 해제(1단계)**: 진행 중인 소유자 확인 채널 대기(`AbortController`)와 시작 대기를 먼저 중단하고, `VoiceConnection.destroy()`와 `client.destroy()`를 호출해 음성방 퇴장과 Discord 연결 종료를 즉시 수행한다. 진행 중인 음성 수신 캡처 대기가 여기서 풀리므로 뒤따르는 워커 종료가 Discord 응답에 묶이지 않는다.
   - **GPU 자원 가드(`gpu-guard`) 정리(2단계)**: 유휴 타이머를 해제하고, 실행 중인 읽기 전용 WMI PowerShell 조회가 있으면 중단 신호를 보낸 뒤 완료를 기다려 잔류 PowerShell 프로세스가 남지 않게 닫는다.
   - **음성 모델 워커(`stt`, `tts`) 종료(3단계)**: 마지막으로 WSL(`SusemiVoice-W1`) 내부의 STT·TTS 워커에 `shutdown` 신호를 보내 CUDA 메모리를 해제하고 워커 프로세스를 닫는다(응답이 없으면 제한 시간 후 강제 종료).
3. **시작 도중 시그널 수신 시 단계별 정리**: 런타임 초기화(`createRuntime`) 중 `SIGINT`나 `SIGTERM`이 들어오면 Discord `session`이 열렸는지 여부에 따라 다르게 동작한다.
   - **Discord `session` 열리기 전(`openReceiveSession`으로 로그인 및 음성방 입장 대기 중)**: `openReceiveSession`에는 중단 시그널이 전달되지 않는다. 대신 `installSignalHandlers`가 종료 코드(`130` 또는 `143`)를 기록하고, 그때까지 확보된 자원 정리(아직 없음)와 시그널 리스너 제거를 마친 뒤 프로세스를 즉시 종료한다.
   - **Discord `session` 열린 뒤(`openConfirmChannel` 확인 채널 조회 또는 모델 스택 생성 중)**: `startupAbort`(`AbortController`)가 `openConfirmChannel`을 즉시 중단(`INTERRUPTED`)시키고, 그때까지 확보된 자원만 획득 역순(모델 스택 `stack`이 열렸다면 `stack`을 먼저 닫고, 이어서 `session.close()`)으로 한 번씩 정리한 뒤 시그널 리스너를 제거하고 종료(`130` 또는 `143`)한다.
4. **본체 영향 없음**: 음성 도구를 중지해도 연결돼 있던 PiOMO 본체 세션이나 일반 `discord-watch` 프로세스는 꺼지지 않는다.
5. 비정상 종료로 프로세스가 남았을 때는 이 도구가 띄운 `node`와 WSL 음성 워커만 확인해 정리하고, 본체·감시기·게임 프로세스는 건드리지 않는다.

---

## 4. 로그 위치

운영 중 기록되는 주요 로그와 증거 파일은 모두 `voice/e2e/out/` 아래에 저장된다.

- `voice/e2e/out/voice-ops.log`: `--ops-log voice/e2e/out/voice-ops.log` 지정 시 기록되는 통합 운영 로그(추가 전용). 실행 시작 줄(`run:`), FFmpeg 검증(`ffmpeg: ok`), GPU 상태 변화, 실패 코드, 미등록 오류 코드 원문이 순서대로 쌓인다.
- `voice/e2e/out/send-<ts>.log`: `node voice/discord/send.mjs` 실전 송신 실행마다 생성되는 개별 송신 로그(`--offline-check` 제외).
- `voice/e2e/out/roundtrip-<ts>.json` 및 `voice/e2e/out/roundtrip-<ts>.log`: `roundtrip.mjs` 실행 1건마다 남는 결과 파일. JSON에는 확인 채널 격리 판정, GPU 상태, 전사 결과, 본체 응답, 단계별 소요 시간(`timings`), 실패 코드가 기록되며, `--ops-log`를 생략하면 로그가 `roundtrip-<ts>.log`에 저장된다.
- `voice/e2e/out/dave-decrypt-blocked-<ts>.json` / `receive-precheck-<ts>.json` / `receive-<ts>.json`: DAVE 복호화 실패 보류 영수증, 입장 사전점검 결과, 실발화 수신 캡처 결과 JSON.

---

## 5. 흔한 실패 5종과 1줄 복구 조치

아래 다섯 가지 대표 오류 코드 외에 예상치 못한 런타임 오류나 미등록 오류가 발생하면 실행 경로에 따라 아래처럼 기록된 뒤 종료 코드 `1`로 종료한다.

- **일반 실행 중 예상치 못한/미등록 런타임 오류 발생 시**: 운영 로그(`voice/e2e/out/voice-ops.log` 또는 `--ops-log` 미지정 시 `roundtrip-<ts>.log`)에는 시작/생성 오류 시 `<시각> <CODE>: <메시지>` 형식으로(`fail:` 접두사 없음), 파이프라인 단계 오류 시 `<시각> notice: <kind> <CODE> <메시지>` 형식으로 기록되고, 이어서 `<시각> roundtrip: status=FAILED code=<ERR> out=...` 줄과 `<시각> timings: ...` 요약 줄이 남는다. 같은 `<code>` 값은 `roundtrip-<ts>.json`의 `code` 필드에도 저장된 뒤 종료 코드 `1`로 종료한다.
- **`--inject-unknown-error <code>` 오류 주입 QA 실행 시**: 지정한 오류 코드 원문(`<code>`)이 운영 로그(`--ops-log`)의 마지막 줄과 `stderr`에 그대로 기록된 뒤 종료 코드 `1`로 종료한다.

### 1) `DAVE_DECRYPT_FAILED` (및 `BLOCKED_BY_DAVE_DECRYPT`)
- **증상 / 의미**: 활성 DAVE 종단간 암호화 음성방에서 수신 오디오 패킷 복호화에 실패(`Failed to decrypt: ...`)하거나 암호화 없는 패스스루 패킷만 수신되어 안전 정책에 따라 처리를 중단하고 `voice/e2e/out/dave-decrypt-blocked-<ts>.json` 영수증을 남긴 상태다. 보안과 계약상 복호화 우회나 패스스루 강제 허용은 적용하지 않는다.
- **복구 1줄 조치**: 복호화를 우회하지 말고 음성 실행을 중단한 뒤 `voice/e2e/out/dave-decrypt-blocked-<ts>.json` 영수증을 첨부해 `@discordjs/voice`·`@snazzah/davey` 라이브러리/패치 범위를 보고하고 승인을 기다린다.

### 2) `MODEL_PATH_MISSING`
- **증상 / 의미**: 고정 로컬 경로(`voice/models/faster-whisper/large-v3/`, `voice/models/silero-vad/`, `voice/models/fish-speech/1.5/`)에 필수 모델 파일이 없거나 비어 있어 원격 다운로드 없이 시작을 거부한 상태다. Fish-Speech 합성 시 `voice/models/fish-speech/reference-owner.wav`가 없으면 `PENDING_OWNER_VOICE_SAMPLE`로 동일하게 작업 전 차단된다.
- **복구 1줄 조치**: 누락된 모델 폴더(`voice/models/faster-whisper/large-v3/`, `voice/models/silero-vad/`, `voice/models/fish-speech/1.5/`) 또는 `reference-owner.wav`에 원본 파일이 정상 배치됐는지 확인하고 재실행한다.

### 3) `FFMPEG_NOT_FOUND`
- **증상 / 의미**: `--ffmpeg-path`에 잘못된 경로를 지정했거나 실행 가능한 FFmpeg 바이너리를 찾지 못해 Discord 송신 오디오 디코딩이 시작 전에 실패한 상태다.
- **복구 1줄 조치**: 잘못 지정한 `--ffmpeg-path` 옵션을 제거하고 `ffmpeg-static` 기본 경로로 `node voice/discord/send.mjs --offline-check --ops-log voice/e2e/out/voice-ops.log`를 다시 실행한다.

### 4) `BODY_ENDPOINT_CLOSED`
- **증상 / 의미**: PiOMO 본체 소켓 연결이 닫혔거나 `--body-session`으로 지정한 본체 세션이 꺼져 있어 전사 문장을 전달하지 못한 상태다. (본체가 일시정지 상태일 때는 `BRIDGE_BODY_PAUSED`가 반환된다.)
- **복구 1줄 조치**: PiOMO 본체 세션이 살아 있는지와 `--body-session` ID가 맞는지 확인한 뒤 본체를 재가동(또는 일시정지 해제)하고 음성 왕복을 다시 연결한다.

### 5) `GPU_BUSY_GAME_ACTIVE`
- **증상 / 의미**: 읽기 전용 WMI(`Win32_Process`) 감시가 실행 중인 게임 또는 OBS(`crimsondesert.exe`, `obs64.exe` 등)를 감지해 모델을 즉시 언로드하고 재로드를 차단(`게임 실행 중 GPU 절전`)한 상태다.
- **복구 1줄 조치**: 실행 중인 게임이나 OBS를 종료해 읽기 전용 WMI 감지가 해제된 것을 확인한 뒤 음성 요청을 다시 시도한다.
