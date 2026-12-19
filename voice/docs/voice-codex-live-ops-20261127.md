# 수세미 Codex Live 실시간 음성 운영·복구 안내 (2026-11-27)

이 문서는 휴대폰 Discord 음성방에서 소유자가 ChatGPT Pro의 Codex 실시간 음성(Realtime V3)과 한국어로 대화하고, 실제 작업만 PiOMO 본체에 맡기는 **Codex Live** 경로의 사전점검·실행·중지·장애 복구 절차를 처음 쓰는 사람도 따라 할 수 있게 정리한 안내서다.

- 모든 명령은 작업 디렉터리 `C:/Users/USER/orca/projects/susemi-dori-wt/voice-reconstruction-20261112`에서 실행한다.
- `<...>`는 직접 채워 넣는 값이다. 이 문서에는 실제 토큰·인증값이 없다. 토큰 값을 채팅·로그·문서에 붙여 넣지 않는다.
- 기존 턴제 왕복(`voice/e2e/roundtrip.mjs`, 본체 대기 240초)은 그대로 유지된다. Codex Live는 별도 CLI(`voice/src/cli/codex-discord.mjs`)로 실행한다.

## 1. 무엇이 달라지나

| 구분 | 기존 턴제 왕복 | Codex Live (이 문서) |
| --- | --- | --- |
| 대화 방식 | 녹음 → 전사 → 확인 채널 → 본체 → 합성 → 재생 | WebRTC 실시간 양방향, 말 끊기 지원 |
| 음성 모델 | 로컬 `cosyvoice3`/`supertonic3` | ChatGPT Pro Realtime V3 (`gpt-live-1.1-codex` 계열) |
| 실제 작업 | `roundtrip.mjs`가 본체에 전달 | `delegation.created`만 `voice/bridge`를 거쳐 본체에 전달 |
| 한도 소진 | 해당 없음 | `LIVE_SIN_QUOTA` 시 같은 Discord 세션에서 로컬 엔진으로 1회 고정 전환 |
| 프라이버시 | 격리 확인 채널 | 소유자 1명 + 봇 1명만 허용, DAVE 복호화 필수 |

핵심 파일:

| 파일 | 역할 |
| --- | --- |
| `voice/src/adapters/codex-live/preflight.mjs` | codex 버전·Pro 로그인·V3 스키마·aiortc 환경 사전점검 |
| `voice/src/adapters/codex-live/app-server.mjs` | `codex app-server` stdio JSON-RPC 브로커, 백킹 스레드 도구 차단 |
| `voice/src/adapters/codex-live/rtc-peer.py` | aiortc WebRTC 사이드카(48 kHz, `oai-events`) |
| `voice/src/adapters/codex-live/discord-duplex.mjs` | Discord DAVE 48 kHz 양방향, 단독 점유 게이트 |
| `voice/bridge/live-handoff.mjs` | 세션별 8개 FIFO 위임 큐, 상태 음성, 120초 진행 안내, 600초 하드 마감, 500 UTF-8 바이트 분할 |
| `voice/src/front/codex-discord-call.mjs` | 상태 머신, 말 끊기, 검증된 종료 후 로컬 폴백 |
| `voice/src/cli/codex-discord.mjs` | 실행/중지 CLI, 오프라인 점검, 증거 JSON |

이 경로가 하지 않는 일:

- `OPENAI_API_KEY`/`CODEX_API_KEY`로 유료 API를 우회 호출하지 않는다. ChatGPT Pro 로그인만 쓴다.
- 비소유자가 음성방에 있거나 DAVE 복호화가 깨지면 **로컬 폴백 없이 즉시 CLOSED**한다.
- V3에 없는 원격 `output_audio.truncate`/`response.cancel`을 보내지 않는다. 말 끊기는 로컬 재생 중단으로 처리한다.
- 본체에 이미 보낸 요청을 다시 보내지 않는다. 결과가 불확실하면 "확인하지 못했어"라고 말하고 끝낸다.

## 2. 사전 준비 (5분)

### 2.1 준비물

1. `codex` CLI 0.160.0 이상과 ChatGPT Pro 로그인(`CODEX_HOME`의 `auth.json`, 수정 금지).
2. Discord 봇 토큰(환경 변수 `SUSEMI_VOICE_DISCORD_TOKEN` 또는 로컬 자격 파일). 값은 절대 출력하지 않는다.
3. 격리 Python 환경 `voice/.venv-webrtc`의 `aiortc`/`av`/`numpy`.
4. PiOMO 본체 세션 ID(오케스트레이터 세션이 아닌 실제 본체 세션).
5. 소유자만 들어오는 Discord 음성방 `1471365370723176550`과 격리 확인 채널(같은 채널 사용).

### 2.2 사전점검 명령

```bash
# 1) Codex/Pro/V3/aiortc 게이트 (실통화·마이크·WebRTC offer 없음)
node voice/src/adapters/codex-live/preflight.mjs --json

# 2) 같은 결과를 기준선 파일로 남기기 (선택)
node voice/src/adapters/codex-live/preflight.mjs --json --baseline voice/docs/codex-live-baseline-20261127.json

# 3) Discord에 접속하지 않는 CLI 오프라인 점검 + 증거 JSON
node voice/src/cli/codex-discord.mjs --offline-check --out voice/e2e/out/codex-live-offline.json

# 4) Codex Live 오프라인 통합 스위트 (네트워크/OpenAI/Discord/GPU 없음)
node --test voice/test/codex-live*.test.mjs

# 5) Discord 음성방 입장·DAVE 초기화 점검 (실발화 불필요)
node voice/discord/receive.mjs --precheck
```

정상 기준:

| 항목 | 기대값 |
| --- | --- |
| `codexVersion` | `0.160.0` 이상 |
| `authMode` / `planType` | `chatgpt` / `pro` |
| `realtimeV3Supported` | `true` |
| `clientManagedHandoffsSupported` | `true` |
| `aiortcReady` | `true` |
| `tokensRedacted` | `true` |
| 테스트 | `fail 0` |

사전점검이 실패하면 실행하지 말고 아래 표대로 고친다.

| 코드 | 의미 | 1줄 복구 |
| --- | --- | --- |
| `CODEX_CLI_MISSING` | `codex` 실행 파일을 찾지 못함 | `where codex`로 경로를 확인하고 0.160.0 이상을 설치한 뒤 다시 점검한다. |
| `CODEX_UNSUPPORTED_VERSION` | 0.160.0 미만이거나 V3 스키마가 없음 | `codex --version`을 확인하고 0.160.0 이상으로 업데이트한다. |
| `CODEX_AUTH_MISSING` | `CODEX_HOME`에 ChatGPT 로그인이 없음 | `codex login`으로 ChatGPT Pro에 로그인하고 `auth.json`은 직접 수정하지 않는다. |
| `CODEX_PLAN_NOT_PRO` | 로그인은 됐지만 Pro가 아님 | ChatGPT Pro 요금제 계정으로 다시 로그인한다. |
| `WEBRTC_ENV_MISSING` | `voice/.venv-webrtc`의 `aiortc`/`av`/`numpy`가 없음 | 격리 venv를 다시 구성하고 `aiortc` 임포트 점검을 통과시킨다. |
| `CODEX_PREFLIGHT_TOKEN_LEAK` | 점검 보고서에 인증값이 섞임 | 보고서를 저장하지 말고 `auth.json`/환경 변수를 확인한 뒤 재점검한다. |
| `CODEX_PREFLIGHT_BAD_ARGUMENT` | preflight 인자 오류 | `preflight.mjs --json`·`--baseline <file>` 형식인지 확인하고 다시 실행한다. |
| `CODEX_TEARDOWN_UNCONFIRMED` | app-server가 SIGTERM/SIGKILL 이후에도 exit/close를 보고하지 않음 | 남은 app-server 프로세스를 종료하고(preflight 로그의 pid 확인) 다시 점검한다. 로컬 폴백과는 무관하다. |
| `PREFLIGHT_INTERNAL` | 분류되지 않은 preflight 내부 오류 | `--json` 출력과 stderr를 보존하고 재실행한다. |

## 3. 실행 절차

### 3.1 실행 명령

```bash
node voice/src/cli/codex-discord.mjs \
  --body-session <본체_세션_ID> \
  --guild 1471365369813008481 \
  --channel 1471365370723176550 \
  --owner 682201334220324894 \
  --confirm-channel-id 1471365370723176550 \
  --ops-log voice/e2e/out/codex-live-ops.log \
  --out voice/e2e/out/codex-live-$(date +%Y%m%d-%H%M%S).json
```

자주 쓰는 선택 옵션:

- `--voice <name>`: Realtime 음색. 생략하면 `haetsal`.
- `--codex-agent-model <model>`: 백킹 Codex 모델. 생략하면 app-server 기본값.
- `--fallback-tts-engine cosyvoice3|supertonic3|fish|xtts`: 한도 소진 시 쓸 로컬 엔진(기본은 소유자 확정 설정).
- `--fallback-tts-style F1..F5`: `supertonic3` 프리셋.
- `--idle-timeout-ms <ms>`: 로컬 폴백 시 GPU 유휴 해제 시간(기본 600000ms).
- `--help`: 전체 옵션과 기본값 확인(종료 코드 0).

### 3.2 실행 직후 확인

1. 터미널에 `call: ADMIT -> LIVE_STARTING -> LIVE`가 순서대로 보이는지 확인한다.
2. 휴대폰 Discord로 음성방 `1471365370723176550`에 **소유자 혼자** 입장한다. 봇 외 다른 사람이 들어오면 즉시 `PRIVACY_GATE_VIOLATION`으로 종료된다.
3. 한국어로 짧게 말해 응답이 들리는지 확인한다. 실제 작업은 "배포 상태 알려줘"처럼 명확한 요청만 본체로 넘어간다.
4. 확인 채널에는 봇을 `@멘션`하지 않고 `확인`, `수정: <정정문>`, `취소`만 입력한다.
5. 요청을 말하면 바로 "알겠어, 맡아둘게."(앞 작업이 있으면 "지금 하는 거 끝나면 이어서 할게.")가 들린다. 작업이 길어지면 120초에 "아직 본체가 작업 중이야" 안내가 한 번 나오고, 600초가 넘으면 결과를 재전송하지 않고 "확인하지 못했어"로 끝난다. 자세한 흐름은 3.4를 본다.

### 3.3 하지 말 것

- 같은 계정으로 두 통화를 동시에 실행하지 않는다(한도·오디오 경합).
- 음성방에 다른 사람을 초대하지 않는다(즉시 종료, 폴백 없음).
- `voice/codex-relay/.codex/config.toml`을 통해 실행하지 않는다(MCP 주입 금지).
- 실통화를 자동화 스크립트로 반복하지 않는다(F3 소유자 실통화 1회만).

### 3.4 위임 큐와 음성 상태

본체가 바빠도 위임을 거절하지 않는다. 요청은 **본체 세션마다 최대 8개까지 FIFO 큐**에 들어가고, 한 번에 하나씩 순서대로 실행된다. 8개는 실행 중인 1개를 포함한 미완료 작업 수다. 상태가 바뀔 때마다 아래 문장 하나를 음성으로 들려준다.

1. 접수: 큐가 비어 있으면 `accepted`("알겠어, 맡아둘게."), 앞 작업이 있으면 `queued`("지금 하는 거 끝나면 이어서 할게.").
2. 시작: 본체가 요청을 받으면 `running`("이제 시작할게.").
3. 진행: 시작 후 120초가 지나도 끝나지 않으면 `progress`("아직 본체가 작업 중이야. 조금만 더 기다려 줘")를 작업당 한 번만 말한다.
4. 완료: `completed`("끝났어." 뒤에 답변 요약). 실패하면 `failed`("본체가 작업을 끝내지 못했어.").

상태별 의미와 1줄 복구:

| 상태 | 들리는 문장(요지) | 1줄 복구 |
| --- | --- | --- |
| `accepted` | 알겠어, 맡아둘게. | 조치 없음. 곧 `running`이 이어진다. |
| `queued` | 지금 하는 거 끝나면 이어서 할게. | 조치 없음. 앞 작업이 끝나면 자동으로 시작한다. 같은 요청을 또 말하지 않는다. |
| `running` | 이제 시작할게. | 조치 없음. 본체 화면에서 진행을 볼 수 있다. |
| `progress` | 아직 본체가 작업 중이야. | 기다린다. 120초에 한 번만 나오며 재전송은 일어나지 않는다. |
| `completed` | 끝났어. + 요약 | 조치 없음. 답이 말로 하기 어려운 내용뿐이면 "끝났어."만 들린다. |
| `failed` | 본체가 작업을 끝내지 못했어. | 본체 화면에서 오류를 확인하고 새 요청으로 다시 말한다(자동 재전송 없음). |
| `queue_full` (`reason=capacity`) | 지금은 받지 못했어. 하나 끝나면 다시 말해 줘. | 큐 8개가 찼다. 작업 하나가 끝난 뒤 다시 요청한다. |
| `queue_full` (`reason=tombstone_saturated`) | 이 통화에서는 더 받을 수 없어. 새 통화로 다시 말해 줘. | 이 통화의 위임 ID 기록이 한도(4,096개)에 닿았다. 통화를 끝내고 새 통화를 시작한다. |
| `body_busy` | 지금 본체가 다른 작업 중이야. | 본체가 600초 동안 한가해지지 않았다. 본체 작업을 끝내거나 정리한 뒤 다시 말한다. |
| `body_paused` | 본체가 멈춰 있어. 화면에서 다시 켜 줘 | PiOMO 화면에서 본체를 다시 켜고 다시 말한다. |
| `ask_again` | 무엇을 말했는지 못 알아들었어. 다시 말해 줘 | 빈 위임을 발화에 묶지 못했다. 할 일을 한 문장으로 다시 말한다. |
| `turn_error` | 본체가 작업을 끝내지 못했어. | 본체 턴이 오류로 끝난 경우다. 로그에는 `failed`로 남는다. `failed`와 같이 복구한다. |
| `outcome_unknown` | 본체가 작업을 끝냈는지 확인하지 못했어. | 600초 안에 결과를 확인하지 못했다. 재전송하지 말고 본체 화면에서 실제 결과를 확인한다. |

참고: 본체가 이미 다른 턴을 진행 중이면 `body_wait`("본체가 아직 작업 중이라 기다릴게.")로 최대 600초 기다린 뒤 실행하고, 그래도 바쁘면 `body_busy`로 끝난다. 본체가 요청을 보관하면 `held`("본체가 요청을 보관 중이야. 풀리면 이어서 할게.")가 나온다.

#### 3.4.1 운영 로그 읽는 법

`--ops-log`에는 위임마다 두 종류의 줄이 남는다.

```text
delegation-status disposition=accepted queue=1 position=0
delegation-status disposition=running queue=1 position=0
delegation-status disposition=queued queue=2 position=1
delegation-status disposition=progress queue=2 position=0
delegation-status disposition=completed queue=1 position=?
delegation-result disposition=delivered code=<코드> speech=delivered
delegation-result disposition=queue_full code=<코드> reason=capacity speech=delivered
```

- `delegation-status`는 **생애주기 단계**다. `disposition=`은 `accepted`/`queued`/`running`/`progress`/`completed`/`failed`/`ask_again`/`body_wait`/`held` 같은 단계 이름이다. `queue=`는 그 세션의 미완료 작업 수(0~8), `position=`은 큐 안 순서(0이 맨 앞, 실행 중)다. 끝난 작업은 큐에서 빠진 뒤 기록되므로 `position=?`로 찍힌다.
- 성공한 작업의 마지막 `delegation-status`는 항상 `disposition=completed`다. 답을 말로 할 내용이 없었던 경우도 마찬가지다. 본체 턴 오류는 `disposition=failed`로 끝난다.
- `delegation-status disposition=progress`는 120초 진행 안내 시점에 작업당 **한 번** 찍힌다.
- `delegation-result`는 **최종 결과 영수증**이다. 성공이면 `disposition=delivered`(답을 말함) 또는 `disposition=no_speech`(말할 답 없이 "끝났어."만 말함)를 유지한다. 그래서 같은 작업이 `delegation-status`에서는 `completed`, `delegation-result`에서는 `delivered`/`no_speech`로 보이는 것이 정상이다.
- `speech=delivered|failed`는 마지막 상태 문장이 실제로 통화에 전달됐는지다. `speech=failed`이면 본체 작업은 끝났어도 소유자가 못 들었을 수 있으니 본체 화면에서 결과를 확인한다. `speech_code=`에는 허용 목록에 있는 오류 코드(예: `RTC_TIMEOUT`)만 찍힌다.
- `queue_full`은 큐에 들어가지 못한 요청이라 `delegation-status` 줄이 없고 `delegation-result`에만 남는다. `reason=capacity`면 하나 끝난 뒤 다시 요청하고, `reason=tombstone_saturated`면 새 통화를 시작한다.

#### 3.4.2 모바일 통화의 화면 안내

본체 답변에 `상황판:` 줄, 표, 코드 블록이 있으면 말로 읽지 않는다. 휴대폰 Discord 음성 통화(Codex Live)는 볼 화면이 없다고 보고 "자세한 건 화면에 적어 뒀어" 같은 화면 안내도 **말하지 않는다**. 데스크톱/로컬 TTS 경로는 기존 기본 동작대로 이 안내를 덧붙인다. 말할 내용이 모두 걸러지면 "끝났어."만 들리고 `delegation-result disposition=no_speech`로 기록된다.

#### 3.4.3 바뀌지 않은 것

- 120초 진행 안내, 600초 하드 마감(`outcome_unknown`), 마감 후 재전송 없음은 그대로다.
- 취소와 조향 경계도 그대로다. 둘 다 본체에 연결돼 실제로 실행 중인 작업에만 적용되며, 큐에서 기다리는 작업에는 적용되지 않는다. 취소는 위임당 한 번만, 확인 채널 승인을 거쳐 시도한다.
- 각 작업은 여전히 본체 쓰기 1회만 한다. 쓰기 결과가 불확실하면 다시 보내지 않고 읽기 기록으로만 확인한다.

## 4. 중지 절차 (Ctrl+C)

1. 실행 중인 터미널에서 **`Ctrl+C`를 한 번** 누른다.
2. `call: signal received; closing` 로그가 나오고, 순서대로 Discord 미디어 분리 → RTC/앱서버 종료 → (폴백 중이면) 로컬 스택 종료가 진행된다.
3. `voice/e2e/out/codex-live-*.json` 증거와 `codex-live-ops.log` 마지막 줄을 확인한다.
4. 10초 안에 끝나지 않으면 `Ctrl+C`를 한 번 더 눌러 프로세스를 종료한 뒤, 이 도구가 띄운 `node`/Python 프로세스만 확인해 정리한다. PiOMO 본체, `discord-watch`, 게임/OBS는 건드리지 않는다.
5. `taskkill /IM node.exe`처럼 모든 Node를 한꺼번에 죽이지 않는다. 다른 세션의 본체·감시기까지 종료된다.

종료 코드:

| 코드 | 의미 |
| --- | --- |
| `0` | 정상 종료(`CALL_CLOSED`) 또는 정상 오프라인 점검 |
| `1` | 타입이 붙은 실패 코드로 종료(로그/증거 확인) |
| `2` | CLI 사용법 오류(플래그 누락·오타) |

CLI 사용법 오류 코드:

| 코드 | 의미 | 1줄 복구 |
| --- | --- | --- |
| `CLI_UNKNOWN_FLAG` | 알 수 없는 플래그 | `--help`로 플래그 철자를 확인한다. |
| `CLI_MISSING_VALUE` | 값이 필요한 플래그에 값이 없음 | 플래그 바로 뒤에 값을 넣는다. |
| `CLI_INVALID_VALUE` | 허용되지 않는 값 | `--help`의 허용값과 대조해 고친다. |
| `CLI_MISSING_REQUIRED` | 필수 플래그 누락 | `--body-session/--guild/--channel/--owner`를 모두 채운다. |

## 5. 로컬 폴백 전환

### 5.1 자동 전환

다음 두 경우에만, **검증된 종료 후 정확히 1회** 로컬 한국어 파이프라인으로 전환한다.

- `LIVE_SIN_QUOTA`: 신뢰할 수 있는 Live 기원 진단으로 한도 소진이 확인됨.
- `LIVE_UNAVAILABLE`: Live 레인이 예기치 않게 끊김.

전환 순서는 고정이다: Live 세대 무효화 → 대기 재생 정지 → `rtcClient.close()` 확인 → `appServer.close()` 확인 → Discord 미디어 분리 → 로컬 스택 생성 → `gpu-guard` 확인. 이미 본체에 보낸 `clientMessageId`는 재실행하지 않는다. 전환 후에는 같은 Discord 세션을 유지하며 자동으로 Live로 되돌아가지 않는다(스티키).

### 5.2 수동 전환

```bash
# 이번 실행만 CPU 엔진으로
node voice/src/cli/codex-discord.mjs ... --fallback-tts-engine supertonic3 --fallback-tts-style F2

# 환경 변수로 기본 전환 (지정 세션 동안)
VOICE_TTS_ENGINE=supertonic3 node voice/src/cli/codex-discord.mjs ...

# 소유자 확정 기본값 파일(비추적)로 영구 전환
# voice/models/tts-default-engine.json 의 engine/voiceStyle을 수정한다. 소유자 결정 참조를 남긴다.
```

엔진 선택 우선순위: 명시적 CLI 인자 > `VOICE_TTS_ENGINE` > `voice/models/tts-default-engine.json` > 미확정 기본 `cosyvoice3`.

### 5.3 게임 중 GPU 보호

- `gpu-guard`가 `GPU_BUSY_GAME_ACTIVE`를 반환하면 `supertonic3`(CPU) 설정이어도 STT 보호를 위해 **어떤 GPU/STT 모델도 로드하지 않는다**.
- 이때는 CPU 테스트 톤과 격리 채널 텍스트 알림만 나가고 상태는 `LOCAL(degraded)`가 된다.
- 게임/OBS를 종료한 뒤 새 요청으로 다시 시도한다. 전환 직후 자동 재시도하지 않는다.

## 6. 오류 코드별 1줄 복구

### 6.1 LIVE_* / CALL_* / RTC_*

| 코드 | 의미 | 1줄 복구 |
| --- | --- | --- |
| `LIVE_UNSUPPORTED` | codex 버전/V3 스키마가 요구사항 미달 | `preflight.mjs --json`을 통과시킨 뒤 재실행한다. |
| `LIVE_UNSAFE` | 백킹 스레드가 도구 실행/승인을 시도했거나 안전 정산이 깨짐 | 즉시 중지하고 재시도하지 말고 `codex-live-ops.log`와 증거 JSON을 보존해 보고한다. |
| `LIVE_UNAVAILABLE` | app-server/RTC 레인이 사라짐 | 실행을 중지하고 `preflight.mjs --json`·venv·프로세스를 확인한 뒤 새로 시작한다(자동 폴백될 수 있음). |
| `LIVE_TIMEOUT` | SDP 교환/시작이 제한 시간 안에 끝나지 않음 | 한 번만 재시작하고, 반복되면 `preflight`와 aiortc venv를 점검한다. |
| `LIVE_START_FAILED` | 실시간 세션 시작 실패 | `preflight` 통과 여부와 `codex-live-ops.log`의 첫 실패 줄을 확인한 뒤 새로 시작한다. |
| `LIVE_SIN_QUOTA` | ChatGPT Pro 실시간 음성 한도 소진 | 로컬 폴백이 자동 전환됐는지 확인하고, 한도 회복 전에는 실통화를 반복하지 않는다(6.4 참고). |
| `CALL_BAD_CONFIG` | CLI/호출 설정 누락·형식 오류 | `--body-session/--guild/--channel/--owner` 값을 확인하고 `--help`와 대조한다. |
| `CALL_STATE` | 허용되지 않은 상태 전이 | 중지 후 새 프로세스로 시작한다(같은 프로세스 재사용 금지). |
| `CALL_TIMEOUT` | 상태 전이가 제한 시간 안에 일어나지 않음 | 로그에서 멈춘 단계를 확인하고 프로세스를 정리한 뒤 새로 시작한다. |
| `CALL_LIVE_START_FAILED` | 실시간 시작 실패가 호출 계층에서 분류됨 | `LIVE_START_FAILED`와 같은 절차로 로그를 확인하고 새로 시작한다. |
| `CALL_TEARDOWN_UNVERIFIED` | 폴백 전 종료 검증 실패 | 폴백하지 않는 것이 정상이다. 남은 RTC/app-server 프로세스를 확인하고 새로 시작한다. |
| `CALL_LOCAL_FAILED` | 로컬 폴백 스택/파이프라인 실패 | `node voice/tts/index.mjs --check-offline`으로 모델·엔진을 확인한다. |
| `CALL_INTERNAL` | 분류되지 않은 CLI/호출 내부 오류 | stderr와 `codex-live-ops.log`를 보존하고 새 프로세스로 시작한다(반복 재시도 금지). |
| `CALL_CLOSED` | 정상 종료(시그널 포함) | 조치 없음. 증거 JSON의 `stopReason`만 확인한다. |
| `RTC_PEER_CLOSED` | RTC 사이드카/피어가 닫힘 | 통화를 중지하고 새로 시작한다(자동 폴백될 수 있음). |
| `RTC_PEER_SPAWN_FAILED` | aiortc Python/사이드카 실행 실패 | `voice/.venv-webrtc`와 `TALK_WEBRTC_PYTHON`을 확인한 뒤 다시 시작한다. |
| `RTC_PROTOCOL_ERROR` | 사이드카 IPC/명령 프로토콜 오류 | 통화를 중지하고 사이드카를 새로 띄운다. |
| `RTC_TIMEOUT` | 사이드카 명령/연결 제한 시간 초과 | 한 번만 재시작하고 반복되면 venv/부하를 점검한다. |
| `RTC_CONNECTION_FAILED` | WebRTC 연결 실패 | `preflight.mjs --json`과 aiortc venv를 확인한 뒤 새로 시작한다. |
| `RTC_UNSUPPORTED_EVENT` | V3에 없는 이벤트 전송 시도 | 코드 결함이다. 통화를 중지하고 로그를 보존해 보고한다. |
| `RTC_BAD_ARGUMENT` | 오디오/이벤트 인자 형식 오류 | 통화를 중지하고 새로 시작한다(임의 재전송 금지). |

### 6.2 BRIDGE_* / HANDOFF_* / BODY_*

| 코드 | 의미 | 1줄 복구 |
| --- | --- | --- |
| `BRIDGE_BODY_PAUSED` | 본체가 일시정지 상태 | PiOMO 화면에서 본체를 다시 켜고 새 요청으로 말한다. |
| `BRIDGE_BODY_BUSY` | 본체가 다른 턴을 진행 중 | Codex Live는 `body_wait`로 최대 600초 기다린다. `body_busy`로 끝났다면 본체 작업이 끝난 뒤 다시 말한다. |
| `BRIDGE_INPUT_REFUSED` | 본체가 입력을 거절 | 요청을 짧고 명확하게 다시 말하거나 본체 화면에서 상태를 확인한다. |
| `BRIDGE_COMPLETION_TIMEOUT` | 600초 안에 완료를 확인하지 못함 | 재전송하지 말고 본체 화면에서 실제 결과를 확인한다. |
| `BRIDGE_TURN_ERROR` | 본체 턴이 오류로 끝남 | 본체 로그를 확인하고 새 요청으로 다시 말한다(자동 재전송 금지). |
| `BRIDGE_NO_FINAL_ANSWER` | 최종 답변이 없음 | 본체 화면에서 결과를 확인하고 새 요청으로 다시 말한다. |
| `BRIDGE_ANSWER_NOT_PERSISTED` | 답변이 기록되지 않음 | 본체 저장 상태를 확인한 뒤 새 요청으로 다시 말한다. |
| `BRIDGE_BAD_TRANSCRIPT` / `BRIDGE_EMPTY_TEXT` | 전사가 비었거나 형식이 깨짐 | 한 번 더 또렷하게 말한다. |
| `BRIDGE_BAD_ARGUMENT` | 본체 세션/인자 오류 | `--body-session`이 실제 본체 세션인지 확인한다. |
| `HANDOFF_BAD_ARGUMENT` | 위임 이벤트/에포크/세션 인자 형식 오류 | 통화를 중지하고 새로 시작한다(잘못된 위임을 억지로 보내지 않는다). |
| `HANDOFF_CLOSED` | 통화가 닫힌 뒤 새 위임이 들어옴 | 정상적인 종료 경계다. 새 통화를 시작한다. |
| `HANDOFF_DUPLICATE_CONFLICT` | 같은 위임 ID에 다른 내용이 재도착 | 프로토콜 오류다. 통화를 새로 시작하고 로그를 보존한다. |
| `queue_full` (결과) | 세션 큐 8개가 참(`reason=capacity`) 또는 통화 위임 ID 기록이 한도에 닿음(`reason=tombstone_saturated`) | `capacity`는 하나 끝난 뒤 다시 요청, `tombstone_saturated`는 새 통화 시작. 기존 작업을 밀어내지 않는다(3.4). |
| `outcome_unknown` / `body_paused` / `body_busy` / `ask_again` / `turn_error` (결과) | 위임 상태 결과 | 3.4 상태 표의 1줄 복구를 따른다. |
| `BODY_ENDPOINT_CONNECT` / `BODY_ENDPOINT_CLOSED` | 본체 소켓 연결 실패/종료 | 본체 세션이 살아 있는지 확인하고 `--body-session`을 다시 확인한다. |
| `BODY_ENDPOINT_TIMEOUT` | 본체 응답 시간 초과(쓰기 결과 불확실) | 재전송 금지. `get_entries` 재조정 결과를 기다리고 본체 화면을 확인한다. |
| `WRITE_OUTCOME_UNKNOWN` | 쓰기 결과를 확정할 수 없어 읽기 기록으로만 확인 가능 | 재전송 금지. `get_entries` 재조정과 본체 화면으로 실제 반영 여부를 확인한다. |
| `BODY_ENDPOINT_COMMAND_REFUSED` | 본체가 허용 목록 밖 명령/요청을 거절 | 통화를 중지하고 새로 시작한다(명령을 바꿔 우회하지 않는다). |
| `BODY_ENDPOINT_REFUSED` (`turn_conflict`/`held_draft`/`session_busy`) | 본체가 입장을 거절 | 본체 입력창/작업 상태를 확인한 뒤 다시 말한다. |
| `BODY_ENDPOINT_NOT_FOUND` | 본체 엔드포인트를 찾지 못함 | 본체가 실행 중인지, 세션 ID가 맞는지 확인한다. |
| `BODY_ENDPOINT_BAD_RESPONSE` / `BODY_ENDPOINT_BAD_ARGUMENT` | 본체 응답/요청 형식 오류 | 통화를 새로 시작하고 로그를 보존한다. |
| `BODY_BUSY` / `BODY_TURN_REQUIRED` | 본체가 바쁘거나 턴 번호가 없음 | 작업이 끝난 뒤 다시 말한다. |

### 6.3 DAVE_* / 프라이버시 / GPU

| 코드 | 의미 | 1줄 복구 |
| --- | --- | --- |
| `PRIVACY_GATE_VIOLATION` (`ROOM_NOT_EXCLUSIVE`) | 소유자·봇 외 사용자가 음성방에 있음 | 다른 사람을 내보내고 소유자 혼자 재입장한다(폴백 없음). |
| `PRIVACY_GATE_VIOLATION` (`OWNER_ABSENT`) | 소유자가 음성방에 없음 | 소유자가 입장한 뒤 새로 시작한다. |
| `PRIVACY_GATE_VIOLATION` (`OWNER_IS_BOT`) | 소유자 ID가 봇으로 잡힘 | `--owner`에 실제 소유자 사용자 ID를 넣는다. |
| `PRIVACY_GATE_VIOLATION` (`SSRC_ROLLOVER`) | 수신 SSRC가 바뀌어 재생 오디오가 섞일 위험 | 통화를 중지하고 Discord 음성 세션을 새로 연결한다(우회 금지). |
| `DAVE_DECRYPT_BLOCKED` (`DAVE_PASSTHROUGH_ONLY`) | DAVE 복호화 없이 통과한 패킷이 늘어남 | 즉시 중지하고 재입장한다. 복호화 우회·패스스루 강제는 금지. |
| `DAVE_DECRYPT_BLOCKED` (`DAVE_STREAM_DECRYPT_FAILED`) | 수신 스트림 복호화 실패 | 통화를 중지하고 `@discordjs/voice`/`@snazzah/davey` 상태를 확인한 뒤 재입장한다. |
| `DAVE_DECRYPT_BLOCKED` (`DAVE_SESSION_NOT_READY`) | DAVE 세션이 준비되지 않음 | 몇 초 뒤 재입장하고, 반복되면 `receive.mjs --precheck`를 실행한다. |
| `DAVE_DECRYPT_BLOCKED` (`DAVE_READINESS_CHECK_FAILED`) | DAVE 준비 확인 자체가 실패 | Discord 연결을 새로 만들고 재시도한다(폴백 없음). |
| `DAVE_DECRYPT_BLOCKED` (`DAVE_SESSION_ABSENT`) | DAVE 세션 자체가 없어 복호화를 증명할 수 없음 | `DAVE_DECRYPT_BLOCKED`의 블로커 상세다. 같은 하드 스톱으로 즉시 중지하고 Discord에 재입장한 뒤 새로 시작한다(로컬 폴백 없음). |
| `DAVE_DECRYPT_BLOCKED` (`DAVE_DECRYPT_FAILURES_OBSERVED`) | 복호화 실패 카운터가 관찰됨 | `DAVE_DECRYPT_BLOCKED`의 블로커 상세다. 같은 하드 스톱으로 중지하고 재입장한 뒤, 반복되면 `@discordjs/voice`/`@snazzah/davey`를 점검한다(로컬 폴백 없음). |
| `DAVE_DECRYPT_FAILED` / `BLOCKED_BY_DAVE_DECRYPT` (레거시) | 기존 수신 경로의 복호화 실패/보류 영수증 | 중지하고 `voice/e2e/out/dave-decrypt-blocked-*.json`을 보존해 보고한다. |
| `GPU_BUSY_GAME_ACTIVE` | 게임/OBS가 실행 중이라 GPU 모델 로드 차단 | 게임/OBS를 종료한 뒤 새 요청으로 다시 시도한다(모델 로드 0회가 정상). |
| `GPU_BLOCKED` | 구체 가드 코드 없이 로컬 모델 로드가 차단됨 | `GPU_BUSY_GAME_ACTIVE`와 동일하게 모델 로드 0회를 유지하고 게임/OBS·가드 로그를 확인한다. |
| `LOCAL_PIPELINE_FAILED` | 로컬 폴백 파이프라인 실패 | `node voice/tts/index.mjs --check-offline`과 본체/모델 상태를 확인한 뒤 새 요청으로 다시 말한다. |
| `WMI_QUERY_FAILED` | 게임 여부를 확인하는 WMI 조회 실패 | 잠시 뒤 다시 시도하고, 반복되면 WMI/PowerShell 상태를 점검한다(모델 로드 금지). |

### 6.4 Pro 한도(`LIVE_SIN_QUOTA`) 주의사항

- ChatGPT Pro 실시간 음성은 **사용량이 제한된 구독 기능**이다. API 키로 우회하지 않는다.
- `LIVE_SIN_QUOTA`는 신뢰할 수 있는 Live 기원 진단(실시간 시작 RPC 오류 또는 `thread/realtime/error`)만 분류한다. 일반 HTTP 429/403, URL, 사용자 발화 문자열은 한도로 오분류하지 않는다.
- 한도가 나면 자동 폴백이 **정확히 1회** 일어나고 같은 Discord 세션에서 로컬 `cosyvoice3`(기본) 또는 `supertonic3`로 이어진다. 이후 Live로 자동 복귀하지 않는다.
- 이미 본체에 제출됐거나 결과가 불확실한 `clientMessageId`는 재실행·재전송하지 않는다. 본체 화면에서 실제 결과를 확인한다.
- 한도 회복 전에는 실통화를 반복하지 않는다. 병렬 통화·자동 재시도·다중 사용자 수신은 금지.
- 한도 관련 증거는 `voice/e2e/out/codex-live-*.json`의 `code`, `fallback`, `stats`에 남는다. 토큰/인증값은 남지 않는다.
- 실제 Pro 한도 수치와 한국어 음성 품질은 F3 소유자 실통화 1회에서 확인한다(그 전까지 `PENDING_OWNER_LIVE_SPEECH`).

## 7. 보안: 비밀값 0 원칙

- Discord 토큰은 환경 변수 또는 로컬 자격 파일에서만 읽고, 화면·로그·증거·채팅에 출력하지 않는다.
- `auth.json`은 읽기만 한다. 수정·복사·출력하지 않는다.
- `OPENAI_API_KEY`/`CODEX_API_KEY`는 app-server 자식 환경에서 제거된다. API 키 우회 호출을 만들지 않는다.
- 로그/증거는 마스킹된 값만 남긴다. `codex-live-ops.log`에는 비밀값이 없어야 한다.
- 문서·증거에 실제 비밀값이 섞였는지 확인하려면, 값을 출력하지 않는 아래 점검을 실행한다.

```bash
node -e "const fs=require('fs');const text=fs.readFileSync(process.argv[1],'utf8');const secrets=[process.env.SUSEMI_VOICE_DISCORD_TOKEN,process.env.OPENAI_API_KEY,process.env.CODEX_API_KEY].filter((v)=>typeof v==='string'&&v.length>=6);const hit=secrets.some((v)=>text.includes(v));console.log(hit?'SECRET FOUND':'doc secret scan: 0');process.exit(hit?1:0);" voice/docs/voice-codex-live-ops-20261127.md
```

`SECRET FOUND`가 나오면 그 파일을 공유하지 말고, 해당 토큰을 Discord 개발자 포털/ChatGPT에서 즉시 재발급(회전)한다.

## 8. 로그와 증거 위치

| 경로 | 내용 |
| --- | --- |
| `voice/e2e/out/codex-live-ops.log` | 실행 시작, 상태 전이, 폴백, 실패 코드, `delegation-status`/`delegation-result` 줄(추가 전용, 3.4.1) |
| `voice/e2e/out/codex-live-<ts>.json` | 통화 종료 스냅샷: 상태, 코드, 폴백 엔진, 위임 결과, 통계 |
| `voice/e2e/out/codex-live-offline.json` | `--offline-check` 사전점검 보고서 |
| `voice/e2e/out/codex-discord-local-usage.jsonl` | 로컬 폴백 사용량(`audio_duration_ms`만, 비밀값 없음) |
| `voice/docs/codex-live-baseline-20261127.json` | 기준선 사전점검 결과 |
| `voice/e2e/out/codex-local-*.wav` / `codex-local-reply-*.wav` | 폴백 캡처/합성 산출물(로컬) |

## 9. 변경 후 검증

```bash
# 1) Codex Live 오프라인 통합 스위트 (백킹 가드, 위임 마감, DAVE, 폴백, 마스킹)
node --test voice/test/codex-live*.test.mjs

# 2) 기존 음성 회귀 (턴제 왕복·TTS·GPU 가드·Discord 송수신)
node --test voice/tts/*.test.mjs voice/resources/*.test.mjs voice/e2e/*.test.mjs voice/discord/*.test.mjs

# 3) CLI 사용법/오프라인 점검
node voice/src/cli/codex-discord.mjs --help
node voice/src/cli/codex-discord.mjs --offline-check --out voice/e2e/out/codex-live-offline.json
```

두 테스트 명령 모두 `fail 0`이어야 한다. 실패가 있으면 실행하지 말고 실패한 파일과 출력을 보존한다(기존 스위트를 수정해 통과시키지 않는다).

## 10. 알려진 제약

- F3 소유자 실통화 1회는 아직 사람 확인 대기다(`PENDING_OWNER_LIVE_SPEECH`). 오프라인 스위트는 프로토콜·차단·폴백 계약만 증명하며, 실제 한도 수치와 음질을 대신하지 않는다.
- V3에는 원격 오디오 truncate가 없다. 말 끊기는 로컬 재생 중단 + `flushOutbound`로만 처리한다.
- 소유자 1명 + 봇 1명만 허용한다. 다중 사용자·비암호화 수신은 지원하지 않는다.
- 본체 위임은 세션별 8개 FIFO로 하나씩 실행되며, 120초 진행 안내, 600초 하드 마감, 500 UTF-8 바이트 분할을 따른다. 마감 후 재전송은 없다.
- 백킹 Codex 스레드는 읽기 전용·도구 비활성·승인 전면 거절이며, 도구 실행이 관찰되면 `LIVE_UNSAFE`로 즉시 종료한다.

---

## 11. 리터럴 코드 토큰 커버리지 노트 (범위 외)

아래 목록은 자동 검사가 `voice/src/front/codex-discord-call.mjs`, `voice/src/cli/codex-discord.mjs`, `voice/src/adapters/codex-live/*.mjs`, `voice/bridge/live-handoff.mjs`, `voice/discord/*.mjs`, `voice/src/adapters/body-mcp/*.mjs`에서 정규식 `[A-Z][A-Z0-9_]{4,}`로 추출한 토큰 중, 이 문서의 복구 표/행에 없는 것을 **명시적으로 범위 외**로 기록한 것이다. 값(토큰·비밀)은 포함하지 않는다.

- 검사 결과: 전체 고유 토큰 **265개**(제품 258 + 테스트 전용 7), 문자열 리터럴 149개, 제품 문자열 리터럴 146개.
- 이 문서의 복구 행이 다루는 토큰 74개 + 이 절의 범위 외 토큰 191개(제품 184 + 테스트 7) = **265개, 누락 0개**.
- 레거시/본체/위생/내부 토큰은 Codex Live CLI의 운영자용 실패 코드가 아니므로 1줄 복구 표에 넣지 않는다. 레거시 턴제 경로의 복구는 `voice/docs/voice-discord-ops-20261124.md`를 따른다.

### 11.1 레거시 턴제 Discord/로컬 경로 코드 (범위 외: 기존 운영 문서 참조)

```text
AUDIO_DECODE_FAILED, AUDIO_STREAM_ENDED, AUDIO_STREAM_NOT_READABLE, CAPTURE_INCOMPLETE, CAPTURE_TIMEOUT
CAPTURE_TOO_SHORT, CONFIRM_NOT_ELIGIBLE, CREDENTIALS_UNREADABLE, DAVE_DECRYPTED_PACKETS_OBSERVED
DAVE_REQUIRED, DECRYPT_UNPROVEN, DISCORD_LOGIN_FAILED, DISCORD_LOGIN_TIMEOUT, FFMPEG_NOT_FOUND
GUILD_NOT_FOUND, INJECTED_DAVE_DECRYPT_FAILURE, INJECTED_DAVE_ERROR, INJECTION_BOUNDARY_NOT_OBSERVED
LOGIN_TIMEOUT, NO_DAVE_PACKETS_YET, NOT_IN_VOICE, PLAYBACK_ERROR, PLAYBACK_NEVER_STARTED
PLAYBACK_TIMEOUT, PRECHECK_FAILED, PRECHECK_OK, RECEIVE_CAPTURE_OK, RECEIVE_STREAM_ERROR, TOKEN_MISSING
UNEXPECTED_ERROR, VOICE_JOIN_FAILED, VOICE_NOT_SUBSCRIBED, WAV_EMPTY, WAV_NOT_FOUND, WAV_PATH_MISSING
```

### 11.2 본체 도구(body-mcp) 경로 코드 (범위 외: 본체 소유자 로그)

```text
BLOCKED_BODY_STEER_ADMISSION, BODY_MCP_CLI_FAILED, BODY_MCP_CLOSE_FAILED, BODY_TOOL_FAILED
BODY_TOOLS_ID_CONFLICT, TOOL_NOT_ALLOWED_IN_CONNECTION
```

### 11.3 비밀/로그 위생 마커와 설정·키 이름 (값 없음)

```text
APPDATA, BOT_TOKEN, CREDENTIAL_BOT_NAME, CREDENTIALS_, CREDENTIALS_PATH, CREDENTIALS_UNREADABLE_MESSAGE
INVALID_REQUEST_ID_REDACTED, KNOWN_SECRET, LIVE_ENV_KEYS_STRIPPED, PASSWORD, PYTHONUNBUFFERED
RESPONSE_REDACTED_FOR_SECRET_HYGIENE, SECRET_ENV_KEYS, SECRET_FIELD, STDOUT_SECRET_BLOCKED
SUSEMI_VOICE_AGENT_DIR, SUSEMI_VOICE_BODY_BUILD, SUSEMI_VOICE_DEBUG, SUSEMI_VOICE_DISCORD_TOKEN_FILE
TALK_CODEX_BINARY, TOKEN_ENV, USERPROFILE
```

### 11.4 내부 상수·상태·프로토콜·미디어·테스트 픽스처

```text
AGENT, ALLOWED_TRANSITIONS, ALREADY_FINISHED, APP_SERVER_TIMEOUT_MS, AUDIT, BARGE_IN_RMS
BITS_PER_SAMPLE, BODY_ASKED_QUESTION, BYTES_PER_SAMPLE, CALL_CODES, CALL_STATES, CANCEL_CONFIRM
CANCEL_DECLINED, CLI_USAGE, CLIP_TIMEOUT_MARGIN_MS, COMMAND_TIMEOUT_MS, DAVE_PROTOCOL_VERSION, DEBUG_TAG
DEFAULT_CHANNEL_ID, DEFAULT_CLOSE_TIMEOUT_MS, DEFAULT_CONFIRM_CHANNEL_ID, DEFAULT_GUILD_ID
DEFAULT_IDLE_TIMEOUT_MS, DEFAULT_PLAY_TIMEOUT_MS, DEFAULT_READY_TIMEOUT_MS, DEFAULT_TIMEOUTS
DEFAULT_TURN_SILENCE_MS, DEFAULTS, DISCONNECTED, EPIPE, EXECUTION_ITEM_TYPES, EXECUTION_REQUEST_METHODS
EXIT_GRACE_MS, FALLBACK_TRIGGER_CODES, FENCE, FILE_OR_LINK, FIXED_ID, FORBIDDEN_EVENTS, FRAME_BYTES
GATE_CONDITIONS, GENERIC_TRANSPORT_DIAGNOSTIC, GRAPHEMES, GUILD_MESSAGES, HANDOFF_CODES, HANDOFF_LIMITS
HEADER_BYTES, ID_FIELD, INTERRUPTED, JOIN_TIMEOUT_MS, KIND_AUDIO_IN, KIND_AUDIO_OUT, KIND_CONTROL
LEGACY_CODEX_HOME, LIVE_CLIENT_INFO, LIVE_ERROR_CODES, LIVE_FEATURES_DISABLED, LOCAL_USAGE_UNKNOWN
LOGIN_TIMEOUT_MS, MALFORMED_PACKET, MAX_FRAME_BYTES, MAX_OPUS_PACKET_BYTES, MAX_SAFE_INTEGER
MESSAGE_CONTENT, MIN_CLIP_TIMEOUT_MS, MIN_CODEX_VERSION, MODE_FLAGS, NO_LIVE_SESSION, NO_RUNNING_WORK
NON_NEGATIVE_FLAGS, NOT_UNDERSTOOD, NUMERIC_FLAGS, OFFLINE_PACKET_TIMEOUT_MS, OPUS_DECODE_FAILED
OPUS_QUANTUM_BYTES, OPUS_SAMPLES_20MS, OTHER, OUT_DIR, PCM_16K_MONO, PCM_48K_STEREO, PCM_FORMAT
PREFACE_NEW, PREFACE_REDIRECT, PREFLIGHT_ERROR_CODES, QUOTA_DIAGNOSTIC, REAL_CLOCK, REALTIME_VERSION
RECEIVE_INTENTS, REDACTED, REDACTIONS, REFUSALS, RTC_ERROR_CODES, RTP_SEQUENCE_MOD, RTP_TIMESTAMP_MOD
SCHEMA_EXPERIMENTAL_NOTE, SCREEN, SERVER_REQUEST_DECLINES, SIGINT, SIGKILL, SIGTERM, SILENCE_RMS
SIZE_OK, STDERR_LIMIT, STEER_QUEUED, STEER_TURN_CONFLICT, SWITCHING, TABLE_ROW, TERMINAL_FAULT_CODES
TEST_TONE, TTS_ENGINES, TTS_VOICE_STYLES, UNRESOLVED, UNSUPPORTED_DIAGNOSTIC, USAGE, USAGE_MISSING_VALUE
USAGE_UNKNOWN_FLAG, VALUE_FLAGS, VOICE_DIR, VOICE_ROOT, VOICE_SEND_LOG_DIR, WAV_HEADER_BYTES, WRITES
```

### 11.5 테스트 전용 토큰 (`voice/discord/*.test.mjs`, 값 없음)

```text
ABC12, CHANNEL_ID, FAKE_LEAK_TOKEN_999, FAKE_SEND_SECRET_999, GUILD_ID, INSTALLED_VOICE_VERSION, PCM16
```

---

## 12. v4 운영 설정 (`resolveCallV4Options` / `V4_CALL_LOG_EVENTS`)

저수준 라이브러리 기본값은 모두 꺼짐(`enabled: false`, `tailPaddingMs: 0`)을 유지한다. CLI(`voice/src/cli/codex-discord.mjs`)에서만 `resolveCallV4Options`로 v4 기본값을 활성화하며, 기존 `resolveCallNoiseOptions`와 `CALL_LOG_EVENTS`는 변경하지 않는다.

### 12.1 CLI 플래그와 범위

| 플래그 | 기본값 | 허용 범위 / 동작 |
| --- | --- | --- |
| `--auto-reconnect` / `--no-auto-reconnect` | 켜짐 | 전송 드롭에만 재연결. `OWNER_ABSENT`·`ROOM_NOT_EXCLUSIVE`·`OWNER_IS_BOT`·`DAVE_DECRYPT_BLOCKED`·`LIVE_UNSAFE`는 유예·폴백 없이 즉시 종료 |
| `--reconnect-max-attempts <n>` | `5` | 정수 `[1, 20]` |
| `--reconnect-max-ms <ms>` | `60000` | 정수 `[5000, 300000]` |
| `--adaptive-barge-in` / `--no-adaptive-barge-in` | 켜짐 | 송신 에코 연동 임계값·바닥 잡음 적응. `--no-noise-guard`면 v4 잡음 옵션도 꺼짐 |
| `--pause-first-barge-in` / `--no-pause-first-barge-in` | 켜짐 | 즉시 절단 대신 일시 정지 후 확정 절단/복귀 |
| `--opus-tail-ms <ms>` | `250` | 정수 `[0, 1000]`, `0`은 끔. 20ms 프레임 올림으로 기본 `13x20ms=260ms` tail 적용 |
| `--neural-vad` / `--no-neural-vad` | 켜짐 | fail-open Silero VAD 보조 판정. 사용 불가 시 HPF 전용(`VAD_FALLBACK_HPF`)으로 전환 |
| `--neural-vad-soft-gate` / `--no-neural-vad-soft-gate` | 꺼짐 | 신경망 VAD가 정상 준비된 경우에만 비발화 프레임 감쇠 |
| `--voice-filter` / `--no-voice-filter` | 켜짐 | 잡음·도구 로그 필터링, 비밀값 마스킹, 진행 알림 묶음 전송 |
| `--typing-mute` / `--no-typing-mute` | 켜짐 | 소유자 타이핑 중 일반 알림 자동 음소거(긴급·확인·보안 알림은 통과) |
| `--typing-mute-window-ms <ms>` | `90000` | 정수 `[10000, 300000]` |
| `--typing-channel-id <id>` | 확인 채널 | 공백 없는 채널 ID. 소유자 타이핑 감시 채널 지정 |
| `--typing-guild-scope` | 꺼짐 | 지정 시 같은 길드 전체 채널의 소유자 타이핑 감시 |

범위 밖 숫자나 공백·누락 값은 `CLI_INVALID_VALUE` / `CLI_MISSING_VALUE` 오류로 실패한다(기본값으로 조용히 되돌아가지 않음).

### 12.2 Silero VAD 실행 환경 (`TALK_VAD_PYTHON`)

- `createSileroVadScorer`는 다음 우선순위로 Python 실행 파일을 찾는다: 명시 옵션 → `TALK_VAD_PYTHON` → `TALK_WEBRTC_PYTHON` → `voice/.venv-webrtc`.
- Python·모델·`onnxruntime`이 없거나 시작 시간 초과·크래시가 나도 통화는 실패하지 않고 HPF 전용으로 fail-open 전환한다(`vad-mode`, 코드 `VAD_FALLBACK_HPF`).
- 자식 프로세스 환경에서는 Discord/OpenAI 토큰·API 키 환경 변수를 제거하고 `PYTHONUNBUFFERED=1`만 설정한다.

### 12.3 재연결 시 맥락 재사용과 Opus tail

- 기동 시 및 재연결 시 `adapters.resolveAgentInstructions`가 `resolveStartupVoiceContext`를 읽기 전용(`get_entries`)으로 호출한다.
- 재연결 시 제한 시간은 `1500ms` 이하(`Math.min(BODY_CONTEXT_DEFAULTS.timeoutMs, 1500)`)로 묶이며, 본체 연결 실패·지연 시 정적 컨텍스트로 fail-open 된다(`--no-body-context`, `--no-context` 존중).
- 발화 끝 잘림 방지를 위해 `openDiscordDuplex`에 `tailPaddingMs`가 전달된다. 기본 `--opus-tail-ms 250`은 `Math.ceil(250 / 20) = 13`프레임, 즉 `13x20ms=260ms` tail을 붙인다(`0`이면 tail 없음).

### 12.4 v4 로그 이벤트와 코드 (`V4_CALL_LOG_EVENTS`)

`registerCallLogging`은 기존 `CALL_LOG_EVENTS`에 더해 아래 6개 v4 이벤트를 등록한다.

```text
reconnecting, reconnected, barge-in-paused, barge-in-resumed, vad-mode, typing-mute
```

- 기본 로그에는 허용 목록 코드·상태·숫자만 기록하며 자유 텍스트는 남기지 않는다. `SUSEMI_VOICE_LOG_TRANSCRIPTS=1` opt-in 시에도 `redactSecrets`로 비밀 패턴을 가리고 길이를 자른다.
- v4 코드(`RECONNECTING`, `RECONNECT_EXHAUSTED`, `DISCORD_DISCONNECTED`, `DAVE_RECONNECT_NOT_READY`, `VAD_FALLBACK_HPF`)와 `RECONNECTING` 상태는 `log-safety.mjs` 허용 목록에 포함되어 `describeCallEvent`·`describeCallClose`에서 그대로 표시된다.

### 12.5 알려진 제약 및 오프라인 검증

- `openDiscordDuplex`는 `includeTypingIntent`(기본 `false`)를 `openReceiveSession`으로 전달한다. CLI는 타이핑 자동 음소거가 켜져 있으면(`resolveCallV4Options` 기본값, `--no-typing-mute`면 꺼짐) `includeTypingIntent: true`를 넘겨 `GuildMessageTyping` 의도를 추가하고 실시간 `typingStart`를 수신한다. 옵션이 없거나 유효하지 않으면 기존 4개 의도(`GuildMessages` 기반 `messageCreate` 포함)로 동작한다.
- 오프라인 검증 명령:

```bash
node --test voice/test/codex-live-v4-cli.test.mjs voice/test/codex-live-call.test.mjs voice/test/codex-live-noise-cutoff.test.mjs voice/test/codex-live-context-summary.test.mjs
node voice/src/cli/codex-discord.mjs --help
node voice/src/cli/codex-discord.mjs --offline-check
```

