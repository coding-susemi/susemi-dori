// allow: SIZE_OK - one CLI entrypoint: strict flag parsing, the offline preflight path, and the
// production adapter wiring for one call; splitting the wiring would scatter one lifecycle's
// secrets policy (never print a token) across files.
//
// Korean Codex Realtime V3 Discord call CLI (plan Todo 6). `--offline-check` proves the Codex
// app-server, Realtime V3 schema, and isolated aiortc venv without touching Discord. The live path
// joins one guild voice channel, starts the Realtime call, and keeps the same Discord session for
// the sticky local cosyvoice3/supertonic3 fallback. The Discord token is read by the committed
// auth helper and is never printed, logged, or written to --out.
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_CONFIRM_CHANNEL_ID, channelMetadataOf } from "../../e2e/confirm-gate.mjs";
import { CALL_STATES, DISPOSITIONS, TURN_STATUSES, safeCode as codeField, safeEnum as enumField, safeRef as refField } from "../core/log-safety.mjs";
import { DEFAULT_IDLE_TIMEOUT_MS } from "../../resources/gpu-guard.mjs";
import { TTS_ENGINES, TTS_VOICE_STYLES } from "../../tts/engine-config.mjs";
import { NOISE_GUARD_DEFAULTS } from "../core/noise-guard.mjs";
import {
  BODY_CONTEXT_DEFAULTS,
  combineVoiceContext,
  loadBodyContextSummary,
  redactSecrets,
} from "../front/body-context-summary.mjs";
import { createCodexDiscordCall } from "../front/codex-discord-call.mjs";
import { RECONNECT_DEFAULTS } from "../front/reconnect-policy.mjs";
import { defaultReportAnnouncePath } from "../front/report-watcher.mjs";
import { SPEECH_DRAIN_DEFAULTS } from "../front/speech-drain.mjs";
import { MAX_QUIET_WINDOW_MS, MIN_QUIET_WINDOW_MS, TYPING_MUTE_DEFAULTS } from "../front/typing-mute.mjs";

const VOICE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const DEFAULT_CONTEXT_FILE = join(VOICE_DIR, "docs", "voice-piomo-context.md");
const DEFAULT_OPUS_TAIL_MS = 250;
const RECONNECT_MAX_ATTEMPTS_MIN = 1;
const RECONNECT_MAX_ATTEMPTS_MAX = 20;
const RECONNECT_MAX_MS_MIN = 5_000;
const RECONNECT_MAX_MS_MAX = 300_000;
const OPUS_TAIL_MS_MIN = 0;
const OPUS_TAIL_MS_MAX = 1_000;
const RECONNECT_INSTRUCTIONS_TIMEOUT_MS = Math.min(BODY_CONTEXT_DEFAULTS.timeoutMs, 1_500);

export const CLI_USAGE = `usage: node voice/src/cli/codex-discord.mjs [options]

  --body-session <id>          PiOMO body session that receives delegated work
  --guild <id>                 Discord guild id (required for a live call)
  --channel <id>               Discord voice channel id (required for a live call)
  --owner <id>                 Owner user id allowed in the voice room (required)
  --confirm-channel-id <id>    Isolated non-home text channel for 확인/수정/취소
                               (default: ${DEFAULT_CONFIRM_CHANNEL_ID})
  --voice <name>               Realtime V3 voice; omitted uses haetsal
  --codex-agent-model <model>  Backing Codex model; omitted keeps the app-server default
  --context-file <path>        Minimal Korean project context file for the voice model
                               (default: voice/docs/voice-piomo-context.md if present)
  --no-context                 Start without loading static or body startup context
  --body-context               Inject bounded fail-open recent body summary on startup (default: on)
  --no-body-context            Disable startup body recent-context summary injection
  --work-queue-file <path>     Optional work-queue.json path to include sanitized active lane titles
  --fallback-tts-engine <name> cosyvoice3 | supertonic3 | fish | xtts
                               (omitted preserves the owner-confirmed default)
  --fallback-tts-style <style> Supertonic 3 preset F1 | F2 | F3 | F4 | F5
  --idle-timeout-ms <ms>       GPU idle grace before models unload (default: ${DEFAULT_IDLE_TIMEOUT_MS})
  --noise-guard                Enable wind HPF, sustained barge-in, and echo-tail grace (default: on)
  --no-noise-guard             Disable wind/noise barge-in guard (use raw single-frame threshold)
  --wind-filter                Filter inbound wind rumble before Realtime (default: on with noise guard)
  --no-wind-filter             Measure HPF speech band for barge-in without modifying inbound PCM
  --wind-cutoff-hz <hz>        4th-order high-pass cutoff in Hz (default: ${NOISE_GUARD_DEFAULTS.highPassCutoffHz})
  --barge-in-rms <float>       Speech-band RMS threshold for barge-in (default: ${NOISE_GUARD_DEFAULTS.bargeInRms})
  --barge-in-sustained-ms <ms> Required consecutive speech duration before barge-in (default: ${NOISE_GUARD_DEFAULTS.sustainedMs})
  --echo-tail-grace-ms <ms>    Post-playback echo-tail barge-in grace (default: ${NOISE_GUARD_DEFAULTS.echoTailGraceMs})
  --speech-drain               Wait for completed answer playback to drain before next running notice (default: on)
  --no-speech-drain            Disable sequential speech drain wait before queued running notice
  --playback-drain-timeout-ms <ms> Max wait for playbackDrained before fallback (default: ${SPEECH_DRAIN_DEFAULTS.drainTimeoutMs})
  --playback-start-grace-ms <ms>   Grace window waiting for completed answer playback start (default: ${SPEECH_DRAIN_DEFAULTS.startGraceMs})
  --auto-reconnect             Auto-reconnect on transport drops only (default: on; OWNER_ABSENT closes immediately)
  --no-auto-reconnect          Disable automatic transport reconnect
  --reconnect-max-attempts <n> Max reconnect attempts in [${RECONNECT_MAX_ATTEMPTS_MIN}, ${RECONNECT_MAX_ATTEMPTS_MAX}] (default: ${RECONNECT_DEFAULTS.maxAttempts})
  --reconnect-max-ms <ms>      Max total reconnect budget in [${RECONNECT_MAX_MS_MIN}, ${RECONNECT_MAX_MS_MAX}] ms (default: ${RECONNECT_DEFAULTS.maxTotalMs})
  --adaptive-barge-in          Enable outbound-adaptive echo and noise-floor barge-in (default: on)
  --no-adaptive-barge-in       Disable outbound-adaptive echo and noise-floor barge-in
  --pause-first-barge-in       Pause playback before hard-cutting on barge-in (default: on)
  --no-pause-first-barge-in    Hard-cut immediately when sustained barge-in fires
  --opus-tail-ms <ms>          Opus end-of-turn tail padding in [${OPUS_TAIL_MS_MIN}, ${OPUS_TAIL_MS_MAX}] ms; 0 off (default: ${DEFAULT_OPUS_TAIL_MS} -> 13x20ms=260ms)
  --neural-vad                 Enable fail-open Silero neural VAD assist (default: on)
  --no-neural-vad              Disable neural VAD (use HPF-only barge-in)
  --neural-vad-soft-gate       Attenuate non-speech frames when neural VAD is ready (default: off)
  --no-neural-vad-soft-gate    Disable neural VAD soft noise gate
  --voice-filter               Filter routine/noisy progress text before speaking (default: on)
  --no-voice-filter            Disable voice text filtering and coalescing
  --typing-mute                Auto-mute routine voice output while owner is typing (default: on)
  --no-typing-mute             Disable typing auto-mute
  --typing-mute-window-ms <ms> Typing quiet window in [${MIN_QUIET_WINDOW_MS}, ${MAX_QUIET_WINDOW_MS}] ms (default: ${TYPING_MUTE_DEFAULTS.quietWindowMs})
  --typing-channel-id <id>     Channel id observed for owner typing auto-mute (default: confirm channel)
  --typing-guild-scope         Observe owner typing across the whole guild (default: off)
  --report-announce-file <p>   NDJSON file watched for proactive body reports (default: SUSEMI_VOICE_ANNOUNCE_FILE or ~/.dori/state/voice-announcements.jsonl)
  --no-report-announce         Disable proactive body report watcher
  --ops-log <path>             Append-only operational log (never contains auth material)
  --out <json>                 Evidence JSON summary, written without auth material
  --offline-check              Run the Codex/Realtime/aiortc preflight; never contacts Discord
  --help                       Show this message`;

const VALUE_FLAGS = Object.freeze({
  "--body-session": "bodySession",
  "--guild": "guildId",
  "--channel": "channelId",
  "--owner": "ownerId",
  "--confirm-channel-id": "confirmChannelId",
  "--voice": "voice",
  "--codex-agent-model": "codexAgentModel",
  "--context-file": "contextFile",
  "--work-queue-file": "workQueueFile",
  "--fallback-tts-engine": "fallbackTtsEngine",
  "--fallback-tts-style": "fallbackTtsStyle",
  "--idle-timeout-ms": "idleTimeoutMs",
  "--wind-cutoff-hz": "windCutoffHz",
  "--barge-in-rms": "bargeInRms",
  "--barge-in-sustained-ms": "bargeInSustainedMs",
  "--echo-tail-grace-ms": "echoTailGraceMs",
  "--playback-drain-timeout-ms": "playbackDrainTimeoutMs",
  "--playback-start-grace-ms": "playbackStartGraceMs",
  "--reconnect-max-attempts": "reconnectMaxAttempts",
  "--reconnect-max-ms": "reconnectMaxMs",
  "--opus-tail-ms": "opusTailMs",
  "--typing-mute-window-ms": "typingMuteWindowMs",
  "--typing-channel-id": "typingChannelId",
  "--report-announce-file": "reportAnnounceFile",
  "--ops-log": "opsLogPath",
  "--out": "outPath",
});

const V4_BOOL_FLAGS = Object.freeze({
  "--auto-reconnect": ["autoReconnect", true],
  "--no-auto-reconnect": ["autoReconnect", false],
  "--adaptive-barge-in": ["adaptiveBargeIn", true],
  "--no-adaptive-barge-in": ["adaptiveBargeIn", false],
  "--pause-first-barge-in": ["pauseFirstBargeIn", true],
  "--no-pause-first-barge-in": ["pauseFirstBargeIn", false],
  "--neural-vad": ["neuralVad", true],
  "--no-neural-vad": ["neuralVad", false],
  "--neural-vad-soft-gate": ["neuralVadSoftGate", true],
  "--no-neural-vad-soft-gate": ["neuralVadSoftGate", false],
  "--voice-filter": ["voiceFilter", true],
  "--no-voice-filter": ["voiceFilter", false],
  "--typing-mute": ["typingMute", true],
  "--no-typing-mute": ["typingMute", false],
  "--typing-guild-scope": ["typingGuildScope", true],
});

const BOUNDED_INT_FLAGS = Object.freeze({
  "--reconnect-max-attempts": ["reconnectMaxAttempts", RECONNECT_MAX_ATTEMPTS_MIN, RECONNECT_MAX_ATTEMPTS_MAX],
  "--reconnect-max-ms": ["reconnectMaxMs", RECONNECT_MAX_MS_MIN, RECONNECT_MAX_MS_MAX],
  "--opus-tail-ms": ["opusTailMs", OPUS_TAIL_MS_MIN, OPUS_TAIL_MS_MAX],
  "--typing-mute-window-ms": ["typingMuteWindowMs", MIN_QUIET_WINDOW_MS, MAX_QUIET_WINDOW_MS],
});

function parseBoundedInt(value, min, max) {
  const trimmed = value.trim();
  if (trimmed === "" || !/^-?\d+$/u.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) return null;
  return parsed;
}

function baseOptions() {
  return {
    bodySession: null,
    guildId: null,
    channelId: null,
    ownerId: null,
    confirmChannelId: DEFAULT_CONFIRM_CHANNEL_ID,
    voice: null,
    codexAgentModel: null,
    contextFile: null,
    noContext: false,
    bodyContext: true,
    workQueueFile: null,
    fallbackTtsEngine: null,
    fallbackTtsStyle: null,
    idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
    noiseGuard: true,
    windFilter: true,
    windCutoffHz: NOISE_GUARD_DEFAULTS.highPassCutoffHz,
    bargeInRms: NOISE_GUARD_DEFAULTS.bargeInRms,
    bargeInSustainedMs: NOISE_GUARD_DEFAULTS.sustainedMs,
    echoTailGraceMs: NOISE_GUARD_DEFAULTS.echoTailGraceMs,
    speechDrain: true,
    playbackDrainTimeoutMs: SPEECH_DRAIN_DEFAULTS.drainTimeoutMs,
    playbackStartGraceMs: SPEECH_DRAIN_DEFAULTS.startGraceMs,
    autoReconnect: true,
    reconnectMaxAttempts: RECONNECT_DEFAULTS.maxAttempts,
    reconnectMaxMs: RECONNECT_DEFAULTS.maxTotalMs,
    adaptiveBargeIn: true,
    pauseFirstBargeIn: true,
    opusTailMs: DEFAULT_OPUS_TAIL_MS,
    neuralVad: true,
    neuralVadSoftGate: false,
    voiceFilter: true,
    typingMute: true,
    typingMuteWindowMs: TYPING_MUTE_DEFAULTS.quietWindowMs,
    typingChannelId: null,
    typingGuildScope: false,
    reportAnnounceFile: null,
    noReportAnnounce: false,
    opsLogPath: null,
    outPath: null,
    offlineCheck: false,
    help: false,
  };
}

/** Strict parse: no I/O, no token read, no Discord module load. */
export function parseCodexDiscordArgs(argv) {
  const options = baseOptions();
  const errors = [];
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--help" || flag === "-h") {
      options.help = true;
      continue;
    }
    if (flag === "--offline-check") {
      options.offlineCheck = true;
      continue;
    }
    if (flag === "--no-context") {
      options.noContext = true;
      continue;
    }
    if (flag === "--body-context") {
      options.bodyContext = true;
      continue;
    }
    if (flag === "--no-body-context") {
      options.bodyContext = false;
      continue;
    }
    if (flag === "--noise-guard") {
      options.noiseGuard = true;
      continue;
    }
    if (flag === "--no-noise-guard") {
      options.noiseGuard = false;
      continue;
    }
    if (flag === "--wind-filter") {
      options.windFilter = true;
      continue;
    }
    if (flag === "--no-wind-filter") {
      options.windFilter = false;
      continue;
    }
    if (flag === "--speech-drain") {
      options.speechDrain = true;
      continue;
    }
    if (flag === "--no-speech-drain") {
      options.speechDrain = false;
      continue;
    }
    if (flag === "--report-announce") {
      options.noReportAnnounce = false;
      continue;
    }
    if (flag === "--no-report-announce") {
      options.noReportAnnounce = true;
      options.reportAnnounceFile = null;
      continue;
    }
    if (Object.hasOwn(V4_BOOL_FLAGS, flag)) {
      const [boolKey, boolValue] = V4_BOOL_FLAGS[flag];
      options[boolKey] = boolValue;
      continue;
    }
    const key = VALUE_FLAGS[flag];
    if (key === undefined) {
      errors.push({ code: "CLI_UNKNOWN_FLAG", message: `unknown argument: ${redactSecrets(flag)}` });
      continue;
    }
    const value = argv[index + 1];
    index += 1;
    if (value === undefined || value.startsWith("--")) {
      errors.push({ code: "CLI_MISSING_VALUE", message: `${flag} requires a value` });
      continue;
    }
    if (Object.hasOwn(BOUNDED_INT_FLAGS, flag)) {
      const [boundKey, min, max] = BOUNDED_INT_FLAGS[flag];
      const parsed = parseBoundedInt(value, min, max);
      if (parsed === null) {
        errors.push({
          code: "CLI_INVALID_VALUE",
          message: `${flag} requires an integer in [${min}, ${max}], got ${redactSecrets(value)}`,
        });
      } else {
        options[boundKey] = parsed;
      }
      continue;
    }
    if (flag === "--typing-channel-id") {
      const trimmed = value.trim();
      if (trimmed === "" || /[\s\0]/u.test(trimmed)) {
        errors.push({
          code: "CLI_INVALID_VALUE",
          message: `${flag} requires a non-empty channel id without whitespace`,
        });
      } else {
        options.typingChannelId = trimmed;
      }
      continue;
    }
    if (flag === "--idle-timeout-ms" || flag === "--playback-drain-timeout-ms") {
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        errors.push({ code: "CLI_INVALID_VALUE", message: `${flag} requires a positive integer, got ${value}` });
      } else {
        options[key] = parsed;
      }
      continue;
    }
    if (flag === "--barge-in-sustained-ms" || flag === "--echo-tail-grace-ms" || flag === "--playback-start-grace-ms") {
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < 0) {
        errors.push({ code: "CLI_INVALID_VALUE", message: `${flag} requires a non-negative integer, got ${value}` });
      } else {
        options[key] = parsed;
      }
      continue;
    }
    if (flag === "--wind-cutoff-hz") {
      const parsed = Number(value);
      if (!Number.isFinite(parsed) || parsed <= 0 || parsed >= 24_000) {
        errors.push({ code: "CLI_INVALID_VALUE", message: `${flag} requires a number in (0, 24000), got ${value}` });
      } else {
        options.windCutoffHz = parsed;
      }
      continue;
    }
    if (flag === "--barge-in-rms") {
      const parsed = Number(value);
      if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 1) {
        errors.push({ code: "CLI_INVALID_VALUE", message: `${flag} requires a number in (0, 1], got ${value}` });
      } else {
        options.bargeInRms = parsed;
      }
      continue;
    }
    if (value.trim() === "") {
      errors.push({ code: "CLI_INVALID_VALUE", message: `${flag} requires a non-empty value` });
      continue;
    }
    options[key] = value.trim();
    if (flag === "--report-announce-file") options.noReportAnnounce = false;
  }
  if (options.fallbackTtsEngine !== null && !TTS_ENGINES.includes(options.fallbackTtsEngine)) {
    errors.push({
      code: "CLI_INVALID_VALUE",
      message: `--fallback-tts-engine must be one of ${TTS_ENGINES.join("|")}, got ${options.fallbackTtsEngine}`,
    });
  }
  if (options.fallbackTtsStyle !== null && !TTS_VOICE_STYLES.includes(options.fallbackTtsStyle)) {
    errors.push({
      code: "CLI_INVALID_VALUE",
      message: `--fallback-tts-style must be one of ${TTS_VOICE_STYLES.join("|")}, got ${options.fallbackTtsStyle}`,
    });
  }
  return { options, errors };
}

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function createOpsLog(path, stderr) {
  let fd = null;
  if (typeof path === "string" && path !== "") {
    mkdirSync(dirname(resolve(path)), { recursive: true });
    fd = openSync(resolve(path), "a");
  }
  const write = (level, message) => {
    const row = `${new Date().toISOString()} ${level} ${message}\n`;
    if (fd === null) stderr.write(row);
    else writeSync(fd, row);
  };
  return {
    line: (message) => write("INFO", message),
    fail: (message) => write("ERROR", message),
    close: () => {
      if (fd !== null) closeSync(fd);
      fd = null;
    },
  };
}

/**
 * Resolve the PiOMO agent directory. On the stable-500 lane `homedir()` is already
 * `<...>/.omo-stable-500/home`, so appending `.omo-stable-500/home` again produced
 * `.../.omo-stable-500/home/.omo-stable-500/home/.omo/agent` (ENOENT scandir on the first
 * delegation). Order: explicit env -> a real `<home>/.omo/agent` -> the stable-500 layout.
 */
export function defaultAgentDir(env = process.env, { home = homedir(), exists = existsSync } = {}) {
  for (const key of ["SUSEMI_VOICE_AGENT_DIR", "PI_CODING_AGENT_DIR", "OMO_AGENT_DIR"]) {
    const value = typeof env?.[key] === "string" ? env[key].trim() : "";
    if (value !== "") return value;
  }
  // Normalize first: `.` and `..` segments must not change which lane this home is on.
  const base = resolve(home);
  const direct = join(base, ".omo", "agent");
  if (exists(direct)) return direct;
  // The stable-500 lane already runs with homedir() === <...>/.omo-stable-500/home; appending
  // the segment again is exactly the duplicate path that broke the first delegation. Compare
  // normalized components so separators, `.`/`..` and case cannot slip through.
  const parts = base.split(/[\\/]+/u).filter(Boolean).map((part) => part.toLowerCase());
  const onStableLane = parts.length >= 2 && parts[parts.length - 2] === ".omo-stable-500" && parts[parts.length - 1] === "home";
  if (onStableLane) return direct;
  return join(base, ".omo-stable-500", "home", ".omo", "agent");
}

function safeErrorMessage(error, code) {
  // Auth failures may name the credentials path; the CLI never echoes auth material.
  if (/^(?:TOKEN_|CREDENTIALS_)/.test(code) || /auth\.json/i.test(String(error?.message ?? ""))) {
    return "Discord auth is unavailable; see the local credentials file directly";
  }
  return error instanceof Error ? error.message : String(error);
}

function writeEvidence(path, payload) {
  if (typeof path !== "string" || path === "") return null;
  const target = resolve(path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, `${JSON.stringify(payload, null, 2)}\n`);
  return target;
}

function appendLocalUsage({ voiceDir, engine, audioDurationMs, status, ranLocal }) {
  if (ranLocal !== true) return null;
  if (!Number.isFinite(audioDurationMs) || audioDurationMs < 0) return null;
  const dir = join(voiceDir, "e2e", "out");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "codex-discord-local-usage.jsonl");
  appendFileSync(
    path,
    `${JSON.stringify({ at: new Date().toISOString(), engine, audio_duration_ms: audioDurationMs, status })}\n`,
  );
  return path;
}

async function runOfflineCheck(options, io) {
  try {
    const { runPreflight } = await import("../adapters/codex-live/preflight.mjs");
    const report = await runPreflight(io.env);
    if (report.tokensRedacted !== true) {
      io.stderr.write("CODEX_PREFLIGHT_TOKEN_LEAK\n");
      return 1;
    }
    io.stdout.write(
      `codex ${report.codexVersion} auth=${report.authMode}/${report.planType} `
      + `realtime-v3=${report.realtimeV3Supported} handoffs=${report.clientManagedHandoffsSupported} `
      + `webrtc=${report.webrtcTransportSupported} aiortc=${report.webrtc.packages.aiortc} `
      + `tokensRedacted=${report.tokensRedacted}\n`,
    );
    writeEvidence(options.outPath, report);
    return 0;
  } catch (error) {
    const code = error?.code ?? "PREFLIGHT_INTERNAL";
    io.stderr.write(`${code}: ${safeErrorMessage(error, code)}\n`);
    return 1;
  }
}

async function createAdapters({
  options,
  io,
  controller,
  opsLog,
  staticContext,
  v4Options = resolveCallV4Options(options),
}) {
  const { openDiscordDuplex } = await import("../adapters/codex-live/discord-duplex.mjs");
  const { CodexAppServer } = await import("../adapters/codex-live/app-server.mjs");
  const { spawnRtcPeer } = await import("../adapters/codex-live/rtc-client.mjs");
  const { resolveDiscordAuth } = await import("../../discord/receive.mjs");
  const auth = resolveDiscordAuth();
  const outDir = join(VOICE_DIR, "e2e", "out");
  mkdirSync(outDir, { recursive: true });
  const runStamp = stamp();
  const agentDir = defaultAgentDir(io.env);
  let session = null;
  let rtcRef = null;
  let appServerRef = null;
  let promptAtMs = 0;
  let confirmMetadata = null;

  async function fetchConfirmChannel() {
    if (session === null) throw new Error("the Discord session is not open");
    return session.client.channels.fetch(options.confirmChannelId);
  }

  async function connectBody({ bodySession, timeoutMs }) {
    const { discoverBodyEndpoint } = await import("../adapters/body-endpoint/discover.mjs");
    const { connectEndpoint } = await import("../adapters/body-endpoint/connect.mjs");
    let socket = null;
    const discovered = await discoverBodyEndpoint({
      bodySession,
      agentDir,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      connect: async (path) => {
        socket = await connectEndpoint(path);
        return socket;
      },
    });
    return {
      client: discovered.client,
      socket,
      generation: Symbol("voice-body-generation"),
      close: () => socket?.destroy?.(),
    };
  }

  async function playTestTone(payload) {
    if (session === null) return { played: false, reason: "no_session" };
    const { createTestToneWavBuffer } = await import("../../discord/test-tone.mjs");
    const { playAudioOnConnection } = await import("../../discord/audio-out.mjs");
    const result = await playAudioOnConnection(session.connection, createTestToneWavBuffer(), {
      log: opsLog,
      timeoutMs: 120_000,
    });
    opsLog.line(`fallback: cpu-test-tone code=${codeField(payload?.code, "GPU_BLOCKED")}`);
    return { played: true, mode: "discord-test-tone", ...result };
  }

  async function postNotice(payload) {
    if (session === null) return { posted: false, reason: "no_session" };
    const channel = await fetchConfirmChannel();
    const text = typeof payload?.notice === "string" && payload.notice !== ""
      ? payload.notice
      : `로컬 음성 모델을 불러오지 못했습니다. 코드: ${payload?.code ?? "GPU_BLOCKED"}`;
    const sent = await channel.send({ content: text, allowedMentions: { parse: [] } });
    opsLog.line(`fallback: isolated notice channel=${options.confirmChannelId} message=${sent.id}`);
    return { posted: true, messageId: sent.id };
  }

  const adapters = {
    async openDuplex(target) {
      const duplex = await openDiscordDuplex({
        ...target,
        token: auth.token,
        opsLog,
        reconnect: target?.reconnect ?? v4Options.reconnect,
        tailPaddingMs: target?.tailPaddingMs ?? v4Options.tailPaddingMs,
        includeTypingIntent: resolveDuplexTypingIntent(v4Options),
      });
      try {
        const channel = await duplex.session.client.channels.fetch(options.confirmChannelId);
        confirmMetadata = channelMetadataOf(channel);
      } catch (error) { // no-excuse-ok: catch - an unresolved confirm channel must not leak the voice join.
        await duplex.close();
        throw error;
      }
      session = duplex.session;
      return duplex;
    },
    resolveAgentInstructions: () => resolveStartupVoiceContext({
      options,
      staticContext,
      connectBody,
      opsLog,
      timeoutMs: RECONNECT_INSTRUCTIONS_TIMEOUT_MS,
    }),
    createVadScorer: async () => {
      const { createSileroVadScorer } = await import("../adapters/codex-live/silero-vad-runtime.mjs");
      return createSileroVadScorer({ env: io.env });
    },
    createAppServer: () => {
      appServerRef = new CodexAppServer();
      return appServerRef;
    },
    createRtcClient: () => {
      rtcRef = spawnRtcPeer();
      return rtcRef;
    },
    connectBody,
    speakNotice: async (notice) => {
      const text = typeof notice?.text === "string" ? notice.text.trim() : "";
      if (text === "" || appServerRef === null || !appServerRef.session || !appServerRef.threadId) return;
      try {
        await appServerRef.request("thread/realtime/appendText", {
          threadId: appServerRef.threadId,
          role: "user",
          text: `[본체 전달 안내 — 아래 내용을 소유자에게 한국어로 짧고 자연스럽게 소리 내어 말해 주세요. 작업을 새로 위임하지 마세요.] ${text}`,
        }, { timeoutMs: 5_000, label: "thread/realtime/appendText" });
        opsLog.line("call: report-speech ok via=appendText");
      } catch (err) {
        opsLog.line(`call: report-speech err via=appendText msg=${String(err?.message ?? err).slice(0, 120)}`);
      }
    },
    appendSpeakable: (event) => {
      if (rtcRef === null) throw new Error("the Realtime lane is not open");
      return rtcRef.sendEvent(event);
    },
    ...(typeof io.env.SUSEMI_VOICE_BODY_BUILD === "string" && io.env.SUSEMI_VOICE_BODY_BUILD !== ""
      ? { expectedSteerBuild: () => io.env.SUSEMI_VOICE_BODY_BUILD }
      : {}),
    get confirmation() {
      if (session === null) return undefined;
      const botId = session.client?.user?.id ?? "";
      return {
        channel: confirmMetadata ?? {
          channelId: options.confirmChannelId,
          parentId: null,
          guildId: options.guildId,
          isDMBased: false,
        },
        ownerId: options.ownerId,
        botId,
        wait: async ({ timeoutMs, sinceMs }) => {
          const { waitForOwnerConfirmation } = await import("../../e2e/confirm-wait.mjs");
          return waitForOwnerConfirmation({
            client: session.client,
            confirmChannelId: options.confirmChannelId,
            ownerId: options.ownerId,
            botId,
            promptAtMs: () => sinceMs,
            timeoutMs,
            signal: controller.signal,
            log: opsLog,
          });
        },
      };
    },
    playTestTone,
    postNotice,
    localIo: {
      get botId() {
        return session?.client?.user?.id ?? "";
      },
      async captureInput() {
        const { captureLiveInput } = await import("../../e2e/live-capture.mjs");
        return captureLiveInput({
          connection: session.connection,
          userId: options.ownerId,
          silenceMs: 1_000,
          timeoutMs: 120_000,
          wavPath: join(outDir, `codex-local-capture-${runStamp}.wav`),
          log: opsLog,
          minDurationSec: 1.2,
          minRms: 120,
        });
      },
      async postPrompt({ transcript }) {
        const { confirmPromptText } = await import("../../e2e/confirm-gate.mjs");
        const channel = await fetchConfirmChannel();
        promptAtMs = Date.now();
        const sent = await channel.send({ content: confirmPromptText(transcript), allowedMentions: { parse: [] } });
        opsLog.line(`fallback: confirm prompt channel=${options.confirmChannelId} message=${sent.id}`);
        return { posted: true, messageId: sent.id, promptAtMs, promptText: sent.content };
      },
      async awaitConfirmation() {
        const { waitForOwnerConfirmation } = await import("../../e2e/confirm-wait.mjs");
        return waitForOwnerConfirmation({
          client: session.client,
          confirmChannelId: options.confirmChannelId,
          ownerId: options.ownerId,
          botId: session.client?.user?.id ?? "",
          promptAtMs: () => promptAtMs,
          timeoutMs: 600_000,
          signal: controller.signal,
          log: opsLog,
        });
      },
      async sendToBody({ text }) {
        const { sendTranscriptToBody } = await import("../../bridge/index.mjs");
        return sendTranscriptToBody({
          transcript: text,
          bodySession: options.bodySession,
          agentDir,
          timeoutMs: 240_000,
        });
      },
      async playReply({ wavPath }) {
        const { readFileSync } = await import("node:fs");
        const { playAudioOnConnection } = await import("../../discord/audio-out.mjs");
        return {
          mode: "discord",
          verified: true,
          wavPath,
          ...(await playAudioOnConnection(session.connection, readFileSync(wavPath), {
            log: opsLog,
            timeoutMs: 180_000,
          })),
        };
      },
      async notify(payload) {
        const text = typeof payload?.notice === "string" && payload.notice !== ""
          ? payload.notice
          : `요청을 처리하지 못했습니다. 코드: ${payload?.code ?? "LOCAL_PIPELINE_FAILED"}`;
        if (payload?.kind === "gpu-blocked" || String(payload?.code ?? "").startsWith("GPU_")) {
          return { text, played: true, ...(await playTestTone(payload)) };
        }
        return { text, played: false };
      },
    },
  };
  return { adapters, authSource: auth.source ?? "unknown", outDir, runStamp };
}

export function loadVoiceContext(options, { exists = existsSync, read = (filePath) => readFileSync(filePath, "utf8") } = {}) {
  if (options?.noContext) return null;
  const explicit = typeof options?.contextFile === "string" && options.contextFile.trim() !== "";
  const target = explicit ? resolve(options.contextFile) : DEFAULT_CONTEXT_FILE;
  if (!exists(target)) {
    if (explicit) {
      const error = new Error(`voice context file not found: ${target}`);
      error.code = "CLI_INVALID_VALUE";
      throw error;
    }
    return null;
  }
  const text = String(read(target) ?? "").trim();
  return text === "" ? null : text;
}

/**
 * Resolves the full startup voice prompt context: static PiOMO notes plus a bounded, fail-open
 * read-only body context summary (unless disabled via `--no-context` or `--no-body-context`).
 */
export async function resolveStartupVoiceContext({
  options,
  staticContext,
  connectBody = null,
  opsLog = null,
  tail = BODY_CONTEXT_DEFAULTS.tail,
  timeoutMs = BODY_CONTEXT_DEFAULTS.timeoutMs,
  maxChars = BODY_CONTEXT_DEFAULTS.maxChars,
  readFile,
} = {}) {
  if (options?.noContext) {
    opsLog?.line("call: body-context status=disabled reason=no_context");
    return null;
  }
  const baseContext = staticContext !== undefined ? staticContext : loadVoiceContext(options);
  if (options?.bodyContext === false) {
    opsLog?.line("call: body-context status=disabled reason=opt_out");
    return baseContext;
  }
  const snapshot = await loadBodyContextSummary({
    bodySession: options?.bodySession ?? null,
    connectBody,
    enabled: true,
    tail,
    timeoutMs,
    maxChars,
    workQueuePath: options?.workQueueFile ?? null,
    ...(readFile === undefined ? {} : { readFile }),
  });
  opsLog?.line(
    `call: body-context status=${snapshot.status} turns=${snapshot.turnCount} lanes=${snapshot.laneCount} chars=${snapshot.chars}`,
  );
  return combineVoiceContext(baseContext, snapshot.summary);
}

async function runCall(options, io) {
  const opsLog = createOpsLog(options.opsLogPath, io.stderr);
  const controller = new AbortController();
  let call = null;
  const onSignal = () => {
    opsLog.line("call: signal received; closing");
    controller.abort();
    if (call !== null) void call.stop({ reason: "signal" });
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    const staticContext = loadVoiceContext(options);
    const v4Options = resolveCallV4Options(options);
    const wired = await createAdapters({ options, io, controller, opsLog, staticContext, v4Options });
    const agentInstructions = await resolveStartupVoiceContext({
      options,
      staticContext,
      connectBody: wired.adapters.connectBody,
      opsLog,
    });
    const noiseOptions = resolveCallNoiseOptions(options);
    const reportAnnounceFile = resolveReportAnnounceFile(options, io.env);
    const noiseGuard = noiseOptions.noiseGuard.enabled !== false && v4Options.noiseGuard.enabled !== false
      ? { ...noiseOptions.noiseGuard, ...v4Options.noiseGuard }
      : noiseOptions.noiseGuard;
    opsLog.line(`call: auth-source=${wired.authSource} guild=${options.guildId} channel=${options.channelId}`);
    call = createCodexDiscordCall({
      call: {
        bodySession: options.bodySession,
        guildId: options.guildId,
        channelId: options.channelId,
        ownerId: options.ownerId,
        confirmChannelId: options.confirmChannelId,
        voice: resolveCallVoice(options),
        codexAgentModel: options.codexAgentModel,
        agentInstructions,
        idleTimeoutMs: options.idleTimeoutMs,
        noiseGuard,
        speechDrain: noiseOptions.speechDrain,
        reconnect: v4Options.reconnect,
        tailPaddingMs: v4Options.tailPaddingMs,
        neuralVad: v4Options.neuralVad,
        voiceFilter: v4Options.voiceFilter,
        typingMute: v4Options.typingMute,
        ...(v4Options.typingChannelId !== null ? { typingChannelId: v4Options.typingChannelId } : {}),
        ...(reportAnnounceFile !== null ? { reportAnnounceFile } : {}),
      },
      adapters: wired.adapters,
      fallback: {
        voiceDir: VOICE_DIR,
        engine: options.fallbackTtsEngine,
        style: options.fallbackTtsStyle,
      },
      log: opsLog,
      timeouts: {},
    });
    if (controller.signal.aborted) {
      const stopped = await call.stop({ reason: "signal before start" });
      writeEvidence(options.outPath, { ...stopped, tokensRedacted: true });
      opsLog.line("call: aborted before start");
      return 0;
    }
    registerCallLogging(call, opsLog, {
      includeText: io.env?.SUSEMI_VOICE_LOG_TRANSCRIPTS === "1",
    });
    const summary = await call.start();
    let final = summary;
    if (summary.state !== "CLOSED") {
      final = await waitForCallEnd(call);
    }
    const usagePath = appendLocalUsage({
      voiceDir: VOICE_DIR,
      engine: final.engine?.engine ?? null,
      audioDurationMs: final.fallback?.audioDurationMs ?? 0,
      status: final.fallback?.status ?? null,
      ranLocal: final.state === "LOCAL" || (final.localRunCount ?? 0) > 0,
    });
    const evidence = { ...final, usagePath };
    const outPath = writeEvidence(options.outPath, evidence);
    if (outPath !== null) opsLog.line(`call: evidence ${outPath}`);
    opsLog.line(describeCallClose(final));
    if (final.code === null || final.code === "CALL_CLOSED") return 0;
    return 1;
  } catch (error) {
    const code = error?.code ?? "CALL_INTERNAL";
    const message = safeErrorMessage(error, code);
    opsLog.fail(describeCallFailure(error, { includeText: io.env?.SUSEMI_VOICE_LOG_TRANSCRIPTS === "1" }));
    writeEvidence(options.outPath, {
      state: call?.state ?? "CLOSED",
      code,
      reason: message,
      tokensRedacted: true,
    });
    return 1;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    opsLog.close();
  }
}

/** Shutdown line for the routine log: allowlisted code and state only. */
export function describeCallClose(final) {
  return `call: closed code=${codeField(final?.code, "CALL_CLOSED")} state=${enumField(final?.state, CALL_STATES)}`;
}

/** Failure line for the routine log: allowlisted code plus bounded detail behind the opt-in. */
export function describeCallFailure(error, { includeText = false } = {}) {
  const code = codeField(error?.code, "CALL_INTERNAL");
  const message = safeErrorMessage(error, error?.code ?? "CALL_INTERNAL");
  return includeText
    ? `${code}: "${clipEventText(message)}"`
    : `${code}: message length ${message.length}`;
}

/** Default realtime voice for the CLI; buildRealtimeStart itself keeps no default. */
export const DEFAULT_CODEX_VOICE = "haetsal";

export function resolveCallVoice(options) {
  return options?.voice?.trim() || DEFAULT_CODEX_VOICE;
}

/** Build the noise-guard and sequential speech-drain call options from parsed CLI flags. */
export function resolveCallNoiseOptions(options) {
  const noiseGuard = options?.noiseGuard === false
    ? { enabled: false }
    : {
      enabled: true,
      highPassCutoffHz: options?.windCutoffHz ?? NOISE_GUARD_DEFAULTS.highPassCutoffHz,
      bargeInRms: options?.bargeInRms ?? NOISE_GUARD_DEFAULTS.bargeInRms,
      sustainedMs: options?.bargeInSustainedMs ?? NOISE_GUARD_DEFAULTS.sustainedMs,
      echoTailGraceMs: options?.echoTailGraceMs ?? NOISE_GUARD_DEFAULTS.echoTailGraceMs,
      filterInboundAudio: options?.windFilter !== false,
    };
  const speechDrain = options?.speechDrain === false
    ? { enabled: false }
    : {
      enabled: true,
      startGraceMs: options?.playbackStartGraceMs ?? SPEECH_DRAIN_DEFAULTS.startGraceMs,
      drainTimeoutMs: options?.playbackDrainTimeoutMs ?? SPEECH_DRAIN_DEFAULTS.drainTimeoutMs,
    };
  return { noiseGuard, speechDrain };
}

/** Events the CLI mirrors into the ops log so a live call's in/out turns are auditable. */
export const CALL_LOG_EVENTS = Object.freeze([
  "owner-transcript",
  "output-transcript",
  "turn",
  "playback-started",
  "delegation-result",
  "delegation-status",
  "unsafe",
  "backing-turn-started",
  "backing-turn-completed",
]);

/** V4 reconnect, barge-in pause/resume, neural VAD mode, and typing-mute events mirrored to ops logs. */
export const V4_CALL_LOG_EVENTS = Object.freeze([
  "reconnecting",
  "reconnected",
  "barge-in-paused",
  "barge-in-resumed",
  "vad-mode",
  "typing-mute",
]);

/** Build v4 call options from parsed CLI flags; keeps v4 noise off when noiseGuard is disabled. */
export function resolveCallV4Options(options) {
  const autoReconnect = options?.autoReconnect !== false;
  const reconnect = autoReconnect
    ? {
      ...RECONNECT_DEFAULTS,
      enabled: true,
      maxAttempts: options?.reconnectMaxAttempts ?? RECONNECT_DEFAULTS.maxAttempts,
      maxTotalMs: options?.reconnectMaxMs ?? RECONNECT_DEFAULTS.maxTotalMs,
    }
    : { enabled: false };
  const adaptiveEnabled = options?.adaptiveBargeIn !== false;
  const noiseGuard = options?.noiseGuard === false
    ? { enabled: false }
    : {
      enabled: true,
      adaptiveEcho: adaptiveEnabled,
      noiseFloorAdaptation: adaptiveEnabled,
      pauseFirst: options?.pauseFirstBargeIn !== false,
    };
  const tailPaddingMs = options?.opusTailMs ?? DEFAULT_OPUS_TAIL_MS;
  const neuralVadEnabled = options?.neuralVad !== false;
  const neuralVad = neuralVadEnabled
    ? { enabled: true, softGateEnabled: options?.neuralVadSoftGate === true }
    : { enabled: false, softGateEnabled: false };
  const voiceFilter = { enabled: options?.voiceFilter !== false };
  const typingMuteEnabled = options?.typingMute !== false;
  const typingMute = typingMuteEnabled
    ? {
      enabled: true,
      quietWindowMs: options?.typingMuteWindowMs ?? TYPING_MUTE_DEFAULTS.quietWindowMs,
      guildScope: options?.typingGuildScope === true,
    }
    : { enabled: false };
  const rawTypingChannelId = typeof options?.typingChannelId === "string" ? options.typingChannelId.trim() : "";
  const typingChannelId = rawTypingChannelId !== "" ? rawTypingChannelId : null;
  return { reconnect, noiseGuard, tailPaddingMs, neuralVad, voiceFilter, typingMute, typingChannelId };
}

/** Live typingStart needs GuildMessageTyping only when the CLI typing mute is enabled. */
export function resolveDuplexTypingIntent(v4Options) {
  return v4Options?.typingMute?.enabled === true;
}

/** Resolve proactive report announcement file for CLI calls (null when opted out). */
export function resolveReportAnnounceFile(options, env = process.env, { home = homedir() } = {}) {
  if (options?.noReportAnnounce === true) return null;
  const explicit = typeof options?.reportAnnounceFile === "string" ? options.reportAnnounceFile.trim() : "";
  if (explicit !== "") return resolve(explicit);
  return defaultReportAnnouncePath(env, { home });
}

const RECONNECT_SOURCES = new Set(["duplex", "appServer", "rtc"]);
const RECONNECT_MODES = new Set(["same_session", "respawn"]);
const BARGE_IN_RESUME_REASONS = new Set(["silence", "backchannel", "timeout"]);
const VAD_MODES = new Set(["neural_vad", "hpf_only"]);
const VAD_MODE_REASONS = new Set([
  "ready", "disabled", "scorer_missing", "scorer_unavailable", "degraded", "unavailable",
  "uninitialized", "invalid_config", "python_missing", "spawn_failed", "protocol_error",
  "worker_error", "worker_exited", "startup_timeout", "score_timeout", "model_missing",
  "ort_missing", "onnxruntime_missing", "schema_mismatch", "invalid_argument", "load_failed",
  "invalid_payload", "unknown_op", "invalid_output", "invalid_json", "inference_failed",
  "closed",
]);
const TYPING_MUTE_SOURCES = new Set([
  "typingStart", "messageCreate", "idle_speech_onset", "input_transcript.added",
]);

function nonNegIntOrQ(value) {
  return Number.isInteger(value) && value >= 0 ? String(value) : "?";
}

function clipEventText(value, max = 200) {
  const text = redactSecrets(value).replace(/\s+/gu, " ").trim();
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

function boundedQueueSlot(value) {
  return Number.isInteger(value) && value >= 0 && value <= 8 ? String(value) : "?";
}

export function describeCallEvent(event, payload, { includeText = false } = {}) {
  switch (event) {
    case "owner-transcript":
      return includeText
        ? `owner text="${clipEventText(payload?.text)}"`
        : `owner chars=${String(payload?.text ?? "").length}`;
    case "output-transcript":
      return includeText
        ? `assistant text="${clipEventText(payload?.text)}"`
        : `assistant chars=${String(payload?.text ?? "").length}`;
    case "turn":
      return `turn gen=${Number.isInteger(payload?.gen) ? payload.gen : "?"}`;
    case "playback-started":
      return `playback gen=${Number.isInteger(payload?.gen) ? payload.gen : "?"}`;
    case "delegation-result": {
      const disposition = enumField(payload?.disposition, DISPOSITIONS);
      const parts = [
        `delegation-result disposition=${disposition}`,
        `code=${codeField(payload?.code)}`,
      ];
      if (disposition === "queue_full" && (payload?.reason === "capacity" || payload?.reason === "tombstone_saturated")) {
        parts.push(`reason=${payload.reason}`);
      }
      if (typeof payload?.speech_delivered === "boolean") {
        parts.push(`speech=${payload.speech_delivered ? "delivered" : "failed"}`);
      }
      const speechCode = typeof payload?.speech_error === "string" ? codeField(payload.speech_error, "") : "";
      if (speechCode !== "") {
        parts.push(`speech_code=${speechCode}`);
      }
      if (includeText) {
        parts.push(`message="${clipEventText(payload?.message ?? payload?.speechText)}"`);
      }
      return parts.join(" ");
    }
    case "delegation-status":
      return `delegation-status disposition=${enumField(payload?.disposition, DISPOSITIONS)} queue=${boundedQueueSlot(payload?.queueDepth)} position=${boundedQueueSlot(payload?.position)}`;
    case "unsafe":
      return includeText
        ? `unsafe code=${codeField(payload?.code ?? payload?.error?.code, "LIVE_UNSAFE")} message="${clipEventText(payload?.message ?? payload?.error?.message)}"`
        : `unsafe code=${codeField(payload?.code ?? payload?.error?.code, "LIVE_UNSAFE")}`;
    case "backing-turn-started":
      return `backing-turn started id=${refField(payload?.turnId)}`;
    case "backing-turn-completed":
      return `backing-turn completed id=${refField(payload?.turnId)} status=${enumField(payload?.status, TURN_STATUSES)} items=${Number.isInteger(payload?.items) ? payload.items : "?"}`;
    case "reconnecting": {
      const parts = [
        `reconnecting code=${codeField(payload?.code, "RECONNECTING")}`,
        `source=${enumField(payload?.source, RECONNECT_SOURCES, "transport")}`,
        `discord=${payload?.needsDiscord === true ? "true" : "false"}`,
      ];
      if (includeText && payload?.reason !== undefined && payload?.reason !== null && String(payload.reason).trim() !== "") {
        parts.push(`reason="${clipEventText(payload.reason)}"`);
      }
      return parts.join(" ");
    }
    case "reconnected":
      return `reconnected mode=${enumField(payload?.mode, RECONNECT_MODES, "recovery")} attempts=${nonNegIntOrQ(payload?.attempts)} epoch=${nonNegIntOrQ(payload?.epoch)}`;
    case "barge-in-paused":
      return `barge-in paused gen=${Number.isInteger(payload?.gen) ? payload.gen : "?"}`;
    case "barge-in-resumed": {
      const reason = enumField(payload?.reason, BARGE_IN_RESUME_REASONS, "");
      const parts = [
        `barge-in resumed gen=${Number.isInteger(payload?.gen) ? payload.gen : "?"}`,
        `resumed=${payload?.resumed === true ? "true" : "false"}`,
      ];
      if (reason !== "") parts.push(`reason=${reason}`);
      else if (includeText && payload?.reason !== undefined && payload?.reason !== null && String(payload.reason).trim() !== "") {
        parts.push(`reason="${clipEventText(payload.reason)}"`);
      }
      return parts.join(" ");
    }
    case "vad-mode": {
      const parts = [`vad-mode mode=${enumField(payload?.mode, VAD_MODES, "hpf_only")}`];
      const vadCode = typeof payload?.code === "string" ? codeField(payload.code, "") : "";
      if (vadCode !== "") parts.push(`code=${vadCode}`);
      const reason = enumField(payload?.reason, VAD_MODE_REASONS, "");
      if (reason !== "") parts.push(`reason=${reason}`);
      else if (includeText && payload?.reason !== undefined && payload?.reason !== null && String(payload.reason).trim() !== "") {
        parts.push(`reason="${clipEventText(payload.reason)}"`);
      }
      return parts.join(" ");
    }
    case "typing-mute": {
      const parts = [
        `typing-mute active=${payload?.active === true ? "true" : "false"}`,
        `source=${enumField(payload?.source, TYPING_MUTE_SOURCES, "activity")}`,
      ];
      if (Number.isInteger(payload?.flushedCount) && payload.flushedCount >= 0) {
        parts.push(`flushed=${payload.flushedCount}`);
      }
      if (Number.isFinite(payload?.expiresAt) && payload.expiresAt >= 0) {
        parts.push(`expiresAt=${Math.trunc(payload.expiresAt)}`);
      }
      return parts.join(" ");
    }
    default:
      return enumField(event, new Set([...CALL_LOG_EVENTS, ...V4_CALL_LOG_EVENTS]), "event");
  }
}

/**
 * Mirrors the live-call events into the ops log. Transcript text is NOT logged by default -
 * only its length - because speech recognition cannot distinguish a spoken credential from
 * ordinary words. Text is included only when the operator opts in explicitly
 * (SUSEMI_VOICE_LOG_TRANSCRIPTS=1) and even then it is redacted and clipped.
 */
export function registerCallLogging(call, opsLog, { includeText = false } = {}) {
  for (const event of [...CALL_LOG_EVENTS, ...V4_CALL_LOG_EVENTS]) {
    call.on(event, (payload) => opsLog.line(`call: ${describeCallEvent(event, payload, { includeText })}`));
  }
}

/** A live call waits until it actually settles; `null` disables the caller-side deadline. */
export function waitForCallEnd(call) {
  return call.waitForState("CLOSED", { timeoutMs: null });
}

export async function main(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr, env: process.env }) {
  const { options, errors } = parseCodexDiscordArgs(argv);
  if (options.help) {
    io.stdout.write(`${CLI_USAGE}\n`);
    return 0;
  }
  if (errors.length > 0) {
    for (const error of errors) io.stderr.write(`${error.code}: ${error.message}\n`);
    return 2;
  }
  if (options.offlineCheck) return runOfflineCheck(options, io);
  const missing = ["bodySession", "guildId", "channelId", "ownerId"].filter((key) => options[key] === null);
  if (missing.length > 0) {
    io.stderr.write(`CLI_MISSING_REQUIRED: ${missing.join(", ")}\n`);
    return 2;
  }
  return runCall(options, io);
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]).toLowerCase() : "";
if (invokedPath === fileURLToPath(import.meta.url).toLowerCase()) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      const code = error?.code ?? "CALL_INTERNAL";
      process.stderr.write(`${code}: ${safeErrorMessage(error, code)}\n`);
      process.exitCode = 1;
    },
  );
}
