// allow: SIZE_OK - covers v4 CLI defaults, bounds, logging, redaction, and adapter wiring.
// Deterministic offline tests for v4 CLI flags, bounds, resolveCallV4Options,
// V4_CALL_LOG_EVENTS logging/redaction, and adapter hook wiring in codex-discord.mjs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { GatewayIntentBits } from "discord.js";
import { RECEIVE_INTENTS } from "../discord/receive-session.mjs";
import {
  CALL_LOG_EVENTS,
  V4_CALL_LOG_EVENTS,
  describeCallClose,
  describeCallEvent,
  parseCodexDiscordArgs,
  registerCallLogging,
  resolveCallNoiseOptions,
  resolveCallV4Options,
  resolveDuplexTypingIntent,
  resolveStartupVoiceContext,
} from "../src/cli/codex-discord.mjs";
import { openDiscordDuplex } from "../src/adapters/codex-live/discord-duplex.mjs";
import { RECONNECT_DEFAULTS } from "../src/front/reconnect-policy.mjs";
import { TYPING_MUTE_DEFAULTS } from "../src/front/typing-mute.mjs";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli", "codex-discord.mjs");

async function captureCliDuplexIntents(includeTypingIntent) {
  const captured = [];
  class FakeClient extends EventEmitter {
    constructor(options) {
      super();
      captured.push(options.intents);
      this.user = { id: "1471360434035621932" };
      this.guilds = {
        cache: new Map([["1471365369813008481", { id: "1471365369813008481", voiceAdapterCreator: {} }]]),
      };
      this.channels = {
        cache: new Map(),
        fetch: async () => ({
          id: "1471365370723176550",
          guildId: "1471365369813008481",
          guild: { id: "1471365369813008481" },
          members: { size: 0, values: () => [] },
        }),
      };
    }
    async login() {}
    isReady() { return true; }
    async destroy() {}
  }
  const connection = new EventEmitter();
  connection.state = { status: "ready" };
  connection.destroy = () => {};
  connection.subscribe = () => ({ unsubscribe() {} });
  const player = new EventEmitter();
  player.play = () => {};
  player.stop = () => {};
  const voice = {
    VoiceConnectionStatus: { Ready: "ready", Disconnected: "disconnected", Signalling: "signalling", Connecting: "connecting", Destroyed: "destroyed" },
    AudioPlayerStatus: { Idle: "idle", Playing: "playing" },
    StreamType: { Opus: "opus" },
    EndBehaviorType: { Manual: 0 },
    createAudioPlayer: () => player,
    createAudioResource: () => ({}),
  };
  const adapter = await openDiscordDuplex({
    token: "not-a-real-token",
    guildId: "1471365369813008481",
    channelId: "1471365370723176550",
    ownerId: "682201334220324894",
    includeTypingIntent,
    hooks: {
      ClientClass: FakeClient,
      joinVoice: () => connection,
      waitReady: async () => {},
      sodiumReady: Promise.resolve(),
      waitForDaveReady: async () => true,
    },
    voice,
  });
  await adapter.close();
  return captured[0];
}

const V4_FLAGS = [
  "--auto-reconnect",
  "--no-auto-reconnect",
  "--reconnect-max-attempts",
  "--reconnect-max-ms",
  "--adaptive-barge-in",
  "--no-adaptive-barge-in",
  "--pause-first-barge-in",
  "--no-pause-first-barge-in",
  "--opus-tail-ms",
  "--neural-vad",
  "--no-neural-vad",
  "--neural-vad-soft-gate",
  "--no-neural-vad-soft-gate",
  "--voice-filter",
  "--no-voice-filter",
  "--typing-mute",
  "--no-typing-mute",
  "--typing-mute-window-ms",
  "--typing-channel-id",
  "--typing-guild-scope",
];

describe("v4 CLI flags and resolveCallV4Options", () => {
  it("applies v4 CLI defaults while keeping neuralVadSoftGate and typingGuildScope off", () => {
    const parsed = parseCodexDiscordArgs([]);
    assert.deepEqual(parsed.errors, []);
    assert.equal(parsed.options.autoReconnect, true);
    assert.equal(parsed.options.reconnectMaxAttempts, 5);
    assert.equal(parsed.options.reconnectMaxMs, 60_000);
    assert.equal(parsed.options.adaptiveBargeIn, true);
    assert.equal(parsed.options.pauseFirstBargeIn, true);
    assert.equal(parsed.options.opusTailMs, 250);
    assert.equal(parsed.options.neuralVad, true);
    assert.equal(parsed.options.neuralVadSoftGate, false);
    assert.equal(parsed.options.voiceFilter, true);
    assert.equal(parsed.options.typingMute, true);
    assert.equal(parsed.options.typingMuteWindowMs, 90_000);
    assert.equal(parsed.options.typingChannelId, null);
    assert.equal(parsed.options.typingGuildScope, false);

    assert.deepEqual(resolveCallV4Options(parsed.options), {
      reconnect: {
        ...RECONNECT_DEFAULTS,
        enabled: true,
        maxAttempts: 5,
        maxTotalMs: 60_000,
      },
      noiseGuard: {
        enabled: true,
        adaptiveEcho: true,
        noiseFloorAdaptation: true,
        pauseFirst: true,
      },
      tailPaddingMs: 250,
      neuralVad: { enabled: true, softGateEnabled: false },
      voiceFilter: { enabled: true },
      typingMute: {
        enabled: true,
        quietWindowMs: TYPING_MUTE_DEFAULTS.quietWindowMs,
        guildScope: false,
      },
      typingChannelId: null,
    });
  });

  it("supports --no-* toggles, explicit overrides, and keeps state isolated across parses", () => {
    const off = parseCodexDiscordArgs([
      "--no-auto-reconnect",
      "--no-adaptive-barge-in",
      "--no-pause-first-barge-in",
      "--opus-tail-ms", "0",
      "--no-neural-vad",
      "--neural-vad-soft-gate",
      "--no-voice-filter",
      "--no-typing-mute",
    ]);
    assert.deepEqual(off.errors, []);
    assert.deepEqual(resolveCallV4Options(off.options), {
      reconnect: { enabled: false },
      noiseGuard: {
        enabled: true,
        adaptiveEcho: false,
        noiseFloorAdaptation: false,
        pauseFirst: false,
      },
      tailPaddingMs: 0,
      neuralVad: { enabled: false, softGateEnabled: false },
      voiceFilter: { enabled: false },
      typingMute: { enabled: false },
      typingChannelId: null,
    });

    const fresh = parseCodexDiscordArgs([
      "--reconnect-max-attempts", "8",
      "--reconnect-max-ms", "120000",
      "--opus-tail-ms", "300",
      "--neural-vad-soft-gate",
      "--typing-mute-window-ms", "45000",
      "--typing-channel-id", "123456789012345678",
      "--typing-guild-scope",
    ]);
    assert.deepEqual(fresh.errors, []);
    assert.deepEqual(resolveCallV4Options(fresh.options), {
      reconnect: {
        ...RECONNECT_DEFAULTS,
        enabled: true,
        maxAttempts: 8,
        maxTotalMs: 120_000,
      },
      noiseGuard: {
        enabled: true,
        adaptiveEcho: true,
        noiseFloorAdaptation: true,
        pauseFirst: true,
      },
      tailPaddingMs: 300,
      neuralVad: { enabled: true, softGateEnabled: true },
      voiceFilter: { enabled: true },
      typingMute: { enabled: true, quietWindowMs: 45_000, guildScope: true },
      typingChannelId: "123456789012345678",
    });
  });

  it("keeps v4 noise options off when --no-noise-guard is set", () => {
    const disabled = parseCodexDiscordArgs(["--no-noise-guard", "--adaptive-barge-in", "--pause-first-barge-in"]);
    assert.deepEqual(disabled.errors, []);
    const baseNoise = resolveCallNoiseOptions(disabled.options);
    const v4 = resolveCallV4Options(disabled.options);
    assert.deepEqual(baseNoise.noiseGuard, { enabled: false });
    assert.deepEqual(v4.noiseGuard, { enabled: false });
    assert.equal("adaptiveEcho" in v4.noiseGuard, false);
    assert.equal("noiseFloorAdaptation" in v4.noiseGuard, false);
    assert.equal("pauseFirst" in v4.noiseGuard, false);
  });

  it("enforces inclusive bounds and rejects malformed values with typed CLI errors", () => {
    const validBoundaries = [
      ["--reconnect-max-attempts", "1", "reconnectMaxAttempts", 1],
      ["--reconnect-max-attempts", "20", "reconnectMaxAttempts", 20],
      ["--reconnect-max-ms", "5000", "reconnectMaxMs", 5_000],
      ["--reconnect-max-ms", "300000", "reconnectMaxMs", 300_000],
      ["--opus-tail-ms", "0", "opusTailMs", 0],
      ["--opus-tail-ms", "1000", "opusTailMs", 1_000],
      ["--typing-mute-window-ms", "10000", "typingMuteWindowMs", 10_000],
      ["--typing-mute-window-ms", "300000", "typingMuteWindowMs", 300_000],
    ];
    for (const [flag, raw, key, expected] of validBoundaries) {
      const res = parseCodexDiscordArgs([flag, raw]);
      assert.deepEqual(res.errors, [], `${flag} ${raw} should pass`);
      assert.equal(res.options[key], expected);
    }

    const invalidCases = [
      ["--reconnect-max-attempts", "0"],
      ["--reconnect-max-attempts", "21"],
      ["--reconnect-max-attempts", "2.5"],
      ["--reconnect-max-attempts", ""],
      ["--reconnect-max-attempts", "sk-SENTINEL1234567890"],
      ["--reconnect-max-ms", "4999"],
      ["--reconnect-max-ms", "300001"],
      ["--reconnect-max-ms", "10000ms"],
      ["--opus-tail-ms", "-5"],
      ["--opus-tail-ms", "1001"],
      ["--opus-tail-ms", "   "],
      ["--typing-mute-window-ms", "500"],
      ["--typing-mute-window-ms", "400000"],
      ["--typing-mute-window-ms", "NaN"],
      ["--typing-channel-id", "   "],
      ["--typing-channel-id", "bad channel"],
      ["--typing-channel-id", "bad\nchannel"],
    ];
    for (const [flag, raw] of invalidCases) {
      const res = parseCodexDiscordArgs([flag, raw]);
      assert.equal(res.errors.length, 1, `${flag} ${JSON.stringify(raw)} must fail`);
      assert.equal(res.errors[0].code, "CLI_INVALID_VALUE");
      assert.doesNotMatch(res.errors[0].message, /SENTINEL/);
    }

    const missing = parseCodexDiscordArgs(["--typing-channel-id", "--voice-filter"]);
    assert.equal(missing.errors[0]?.code, "CLI_MISSING_VALUE");
    assert.equal(missing.options.voiceFilter, true);

    const unknown = parseCodexDiscordArgs(["--unknown=sk-SENTINEL9876543210"]);
    assert.equal(unknown.errors[0]?.code, "CLI_UNKNOWN_FLAG");
    assert.doesNotMatch(unknown.errors[0].message, /SENTINEL/);
  });
});

describe("V4_CALL_LOG_EVENTS formatting, redaction, and CLI wiring", () => {
  it("preserves CALL_LOG_EVENTS and mirrors all V4_CALL_LOG_EVENTS without unknown/none or secret leaks", () => {
    assert.deepEqual(CALL_LOG_EVENTS, [
      "owner-transcript", "output-transcript", "turn", "playback-started",
      "delegation-result", "delegation-status", "unsafe",
      "backing-turn-started", "backing-turn-completed",
    ]);
    assert.equal(Object.isFrozen(V4_CALL_LOG_EVENTS), true);
    assert.deepEqual(V4_CALL_LOG_EVENTS, [
      "reconnecting", "reconnected", "barge-in-paused", "barge-in-resumed", "vad-mode", "typing-mute",
    ]);

    const cases = [
      ["reconnecting", { code: "DISCORD_DISCONNECTED", source: "duplex", needsDiscord: true, reason: "sk-SENTINEL1234567890" }, "reconnecting code=DISCORD_DISCONNECTED source=duplex discord=true"],
      ["reconnected", { mode: "respawn", attempts: 2, epoch: 3 }, "reconnected mode=respawn attempts=2 epoch=3"],
      ["barge-in-paused", { gen: 7 }, "barge-in paused gen=7"],
      ["barge-in-resumed", { gen: 7, reason: "silence", resumed: true }, "barge-in resumed gen=7 resumed=true reason=silence"],
      ["vad-mode", { mode: "hpf_only", code: "VAD_FALLBACK_HPF", reason: "python_missing" }, "vad-mode mode=hpf_only code=VAD_FALLBACK_HPF reason=python_missing"],
      ["typing-mute", { active: true, source: "typingStart", expiresAt: 12345 }, "typing-mute active=true source=typingStart expiresAt=12345"],
      ["typing-mute", { active: false, source: "idle_speech_onset", flushedCount: 2 }, "typing-mute active=false source=idle_speech_onset flushed=2"],
      ["vad-mode", { mode: "hpf_only", code: "VAD_FALLBACK_HPF", reason: "onnxruntime_missing" }, "vad-mode mode=hpf_only code=VAD_FALLBACK_HPF reason=onnxruntime_missing"],
      ["vad-mode", { mode: "hpf_only", code: "VAD_FALLBACK_HPF", reason: "schema_mismatch" }, "vad-mode mode=hpf_only code=VAD_FALLBACK_HPF reason=schema_mismatch"],
    ];
    for (const [event, payload, expected] of cases) {
      const line = describeCallEvent(event, payload);
      assert.equal(line, expected);
      assert.doesNotMatch(line, /\b(?:unknown|none)\b|SENTINEL/);
    }

    const secretLine = describeCallEvent(
      "reconnecting",
      { code: "token=SENTINEL_BAD", source: "Bearer SENTINEL_SRC", reason: "key sk-SENTINEL1234567890" },
      { includeText: true },
    );
    assert.doesNotMatch(secretLine, /SENTINEL|\b(?:unknown|none)\b/);
    assert.match(secretLine, /code=RECONNECTING/);
    assert.match(secretLine, /\[REDACTED\]/);

    const badVad = describeCallEvent(
      "vad-mode",
      { mode: "neural_vad", code: "sk-SENTINEL1234567890", reason: "api_key=SENTINEL_VAL" },
      { includeText: true },
    );
    assert.doesNotMatch(badVad, /SENTINEL|\b(?:unknown|none)\b/);
    assert.match(badVad, /api_key=\[REDACTED\]/);

    const call = new EventEmitter();
    const lines = [];
    registerCallLogging(call, { line: (m) => lines.push(m), fail: () => {}, close: () => {} });
    for (const [event, payload] of cases.slice(0, 6)) call.emit(event, payload);
    assert.equal(lines.length, 6);
    for (const line of lines) assert.doesNotMatch(line, /\b(?:unknown|none)\b|SENTINEL/);

    for (const code of ["RECONNECTING", "RECONNECT_EXHAUSTED", "DISCORD_DISCONNECTED", "DAVE_RECONNECT_NOT_READY", "VAD_FALLBACK_HPF"]) {
      assert.equal(describeCallClose({ code, state: "RECONNECTING" }), `call: closed code=${code} state=RECONNECTING`);
    }
    assert.equal(describeCallClose({ code: "sk-SENTINEL1234567890", state: "CLOSED" }), "call: closed code=CALL_CLOSED state=CLOSED");
  });

  it("wires v4 noise guard condition, duplex forwarding, bounded context hook, and Silero VAD in codex-discord.mjs", async () => {
    const source = readFileSync(CLI, "utf8");
    assert.match(source, /noiseOptions\.noiseGuard\.enabled !== false && v4Options\.noiseGuard\.enabled !== false/u);
    assert.match(source, /reconnect: target\?\.reconnect \?\? v4Options\.reconnect/u);
    assert.match(source, /tailPaddingMs: target\?\.tailPaddingMs \?\? v4Options\.tailPaddingMs/u);
    assert.match(source, /resolveAgentInstructions: \(\) => resolveStartupVoiceContext\(\{/u);
    assert.match(source, /timeoutMs: RECONNECT_INSTRUCTIONS_TIMEOUT_MS/u);
    assert.match(source, /createSileroVadScorer\(\{ env: io\.env \}\)/u);

    const fallback = await resolveStartupVoiceContext({
      options: parseCodexDiscordArgs(["--body-session", "sess-ro"]).options,
      staticContext: "STATIC_CTX",
      timeoutMs: 1_500,
      connectBody: async () => { throw new Error("offline"); },
    });
    assert.equal(fallback, "STATIC_CTX");
  });

  it("forwards CLI typing mute as includeTypingIntent true and --no-typing-mute as false", async () => {
    const source = readFileSync(CLI, "utf8");
    assert.match(source, /includeTypingIntent: resolveDuplexTypingIntent\(v4Options\)/u);

    const defaults = parseCodexDiscordArgs([]);
    assert.deepEqual(defaults.errors, []);
    const onValue = resolveDuplexTypingIntent(resolveCallV4Options(defaults.options));
    assert.equal(onValue, true);
    const onIntents = await captureCliDuplexIntents(onValue);
    assert.equal(onIntents.includes(GatewayIntentBits.GuildMessageTyping), true, "default CLI must request GuildMessageTyping");
    assert.equal(onIntents.length, RECEIVE_INTENTS.length + 1);
    for (const intent of RECEIVE_INTENTS) assert.equal(onIntents.includes(intent), true);

    const disabled = parseCodexDiscordArgs(["--no-typing-mute"]);
    assert.deepEqual(disabled.errors, []);
    const offValue = resolveDuplexTypingIntent(resolveCallV4Options(disabled.options));
    assert.equal(offValue, false);
    const offIntents = await captureCliDuplexIntents(offValue);
    assert.equal(offIntents.includes(GatewayIntentBits.GuildMessageTyping), false);
    assert.deepEqual([...offIntents], [...RECEIVE_INTENTS]);

    assert.equal(resolveDuplexTypingIntent(undefined), false);
    assert.equal(resolveDuplexTypingIntent({ typingMute: { enabled: "yes" } }), false);
  });

  it("lists every v4 flag in --help without secret-like text", () => {
    const res = spawnSync(process.execPath, [CLI, "--help"], { encoding: "utf8", timeout: 30_000 });
    assert.equal(res.status, 0, res.stderr);
    for (const flag of V4_FLAGS) assert.ok(res.stdout.includes(flag), `--help missing ${flag}`);
    assert.doesNotMatch(res.stdout, /bots\[|Bearer\s|sk-[A-Za-z0-9]/);
  });
});
