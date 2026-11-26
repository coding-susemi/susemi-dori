// Test-only fixtures for roundtrip.test.mjs: the real discord-watch.mjs driven by a mock gateway
// client/listener, a Discord message factory, and recording pipeline dependencies. Nothing here
// contacts Discord, the GPU, WSL, or the PiOMO body.
import { EventEmitter } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { HOME_CHANNEL_ID } from './confirm-gate.mjs';
import { createLiveRuntime } from './live-runtime.mjs';
import { createOfflineRuntime } from './offline-runtime.mjs';
import { runRoundtrip } from './pipeline.mjs';
import { BOT_ID, CONFIRM_CHANNEL_ID, GUILD_ID, OWNER_ID } from './roundtrip-test-data.mjs';
import { createTimeline } from './telemetry.mjs';

export { BOT_ID, CONFIRM_CHANNEL_ID, GUILD_ID, OTHER_CHANNEL_ID, OWNER_ID, createMessage } from './roundtrip-test-data.mjs';

export const WATCH_MODULE_PATH = 'C:/Users/USER/.omo-stable-500/home/.dori/discord-watch.mjs';

const { runDoriOwnerWatch } = await import(pathToFileURL(WATCH_MODULE_PATH).href);

const PIPELINE_OPTIONS = Object.freeze({
  confirmChannelId: CONFIRM_CHANNEL_ID,
  confirmMode: 'qa-auto-confirm',
  replyWavPath: 'C:/fixtures/reply.wav',
});

const flush = () => new Promise((resolve) => setImmediate(resolve));

/** Start the real runDoriOwnerWatch with an EventEmitter listener and a temp authority dir. */
export async function startWatch({ parentId = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'roundtrip-watch-'));
  const logs = [];
  const client = {
    getChannel: async () => ({ parent_id: parentId }),
    getMessages: async () => [],
  };
  const listener = Object.assign(new EventEmitter(), { start: async () => {} });
  await runDoriOwnerWatch({
    client,
    listener,
    owner: OWNER_ID,
    home: HOME_CHANNEL_ID,
    authorityDirectory: dir,
    lastIdFile: join(dir, 'lastid.txt'),
    log: (line) => logs.push(line),
  });
  listener.emit('connected', { user: { id: BOT_ID, username: 'gaebal-susemi' } });
  await flush();
  return {
    dir,
    logs,
    async send(message) {
      listener.emit('message_create', message);
      await flush();
      await flush();
    },
  };
}

/** Count emitted records, optionally restricted to a routed channel. */
export function countInbound(logs, channelId) {
  return logs.filter((line) => line.startsWith('INBOUND_MSG m=')
    && (channelId === undefined || line.includes(` ch=${channelId} `))).length;
}

/** The gateway client a live runtime would build, without a connection or a login. */
export function createFakeClient() {
  const channel = {
    id: CONFIRM_CHANNEL_ID,
    parentId: null,
    guildId: GUILD_ID,
    isDMBased: () => false,
    send: async () => ({ id: 'prompt-1', content: '' }),
  };
  const client = Object.assign(new EventEmitter(), {
    user: { id: BOT_ID },
    channels: { fetch: async () => channel },
  });
  return { client, channel };
}

/** A recording STT/TTS/GPU stack; every call is counted so a test can prove a path was skipped. */
export function createFakeStack({
  engine = 'cosyvoice3',
  usesGpu = engine !== 'supertonic3',
  voiceStyle = engine === 'supertonic3' ? 'F1' : null,
  guardLoaded = true,
} = {}) {
  const calls = { touchStt: 0, touchTts: 0, transcribe: 0, synthesize: 0, close: 0, ensureCanLoad: 0 };
  return {
    calls,
    guard: {
      ensureCanLoad: async () => {
        calls.ensureCanLoad += 1;
        return { allowed: true, reloaded: false, event: 'gpu_ready' };
      },
      getState: () => ({ loaded: guardLoaded, gameActive: false, baselineVramMb: 5_000 }),
      markActivity: () => {},
    },
    stt: {
      transcribeWav: async () => {
        calls.transcribe += 1;
        return { text: '테스트 전사입니다', segments: [], elapsedMs: 1 };
      },
    },
    tts: {
      synthesize: async (text, wavPath) => {
        calls.synthesize += 1;
        return { wavPath, durationMs: 1, text, engine, voiceStyle };
      },
      getEngineInfo: () => ({ engine, usesGpu, voiceStyle }),
    },
    touchStt: () => { calls.touchStt += 1; },
    touchTts: () => { calls.touchTts += 1; },
    close: async () => { calls.close += 1; },
  };
}

const QUIET_LOG = { line: () => {}, fail: () => {} };
const FAKE_PLAYBACK = async () => ({ mode: 'fake', verified: true, elapsedMs: 0, playbackDurationMs: 0 });
const FAKE_DECODE = async () => ({ mode: 'offline-decode', verified: true, packetBytes: 1, firstPacketMs: 0 });

/** Build the real live runtime with the Discord session and model stack replaced by fakes. */
export async function createFakeLiveRuntime({
  client: clientOverride = null,
  session: sessionOverride = null,
  stack: stackOverride = null,
  hooks: hookOverrides = {},
  options: optionOverrides = {},
  stamp = 'fake-live',
} = {}) {
  const { client: generatedClient } = createFakeClient();
  const client = clientOverride ?? generatedClient;
  const session = sessionOverride ?? { client, connection: {}, close: async () => {} };
  const stack = stackOverride ?? createFakeStack();
  return createLiveRuntime({
    options: {
      confirmChannelId: CONFIRM_CHANNEL_ID,
      inputWav: null,
      recordedInput: null,
      idleTimeoutMs: 600_000,
      gameProcessNames: null,
      confirmTimeoutMs: 1_000,
      silenceMs: 1_000,
      captureTimeoutMs: 1_000,
      ownerHeardSummary: null,
      ownerHeardMatches: null,
      ...optionOverrides,
    },
    log: QUIET_LOG,
    stamp,
    hooks: {
      auth: () => ({ token: 'test-token' }),
      targets: () => ({ ownerId: OWNER_ID, guildId: GUILD_ID, channelId: CONFIRM_CHANNEL_ID }),
      open: async () => session,
      stack: () => stack,
      playClip: FAKE_PLAYBACK,
      ...hookOverrides,
    },
  });
}

/** Build the real qa-auto-confirm runtime with the model stack replaced by fakes. */
export async function createFakeOfflineRuntime({
  stack: stackOverride = null,
  hooks: hookOverrides = {},
  options: optionOverrides = {},
  stamp = 'fake-offline',
} = {}) {
  const stack = stackOverride ?? createFakeStack();
  return createOfflineRuntime({
    options: {
      confirmChannelId: CONFIRM_CHANNEL_ID,
      inputWav: 'C:/fixtures/input.wav',
      recordedInput: { mode: 'file', wavPath: 'C:/fixtures/input.wav', bytes: 44 },
      idleTimeoutMs: 600_000,
      gameProcessNames: null,
      ...optionOverrides,
    },
    log: QUIET_LOG,
    stamp,
    hooks: {
      stack: () => stack,
      verifyClip: FAKE_DECODE,
      ...hookOverrides,
    },
  });
}

/** Run the real pipeline with recording fakes; overrides replace one stage implementation. */
export async function runPipeline({
  transcript = '테스트 전사입니다',
  confirmation = '확인',
  body,
  ensureGpu,
  synthesizeReply,
  playReply,
  verifyComprehension,
  botId = BOT_ID,
  options = {},
} = {}) {
  const calls = { prompts: [], body: [], notices: [], playback: [] };
  const deps = {
    botId,
    captureInput: async () => ({ mode: 'file', wavPath: 'C:/fixtures/input.wav', bytes: 44 }),
    ensureGpu: async () => ensureGpu ?? { allowed: true, reloaded: false, event: 'gpu_ready' },
    activity: () => {},
    transcribe: async () => ({ text: transcript, segments: [], elapsedMs: 1 }),
    postPrompt: async ({ transcript: value }) => {
      calls.prompts.push(value);
      return { posted: true, messageId: 'prompt-1', promptText: `[음성 전사 확인]\n${value}` };
    },
    awaitConfirmation: async () => ({
      id: 'reply-1',
      content: confirmation,
      mentions: [],
      authorId: OWNER_ID,
      channelId: CONFIRM_CHANNEL_ID,
      createdTimestamp: 2,
      isBot: false,
    }),
    sendToBody: async ({ text }) => {
      calls.body.push(text);
      if (body) return body({ text });
      return {
        answer: `답변: ${text}`,
        clientMessageId: 'client-1',
        disposition: 'started',
        turnEpoch: 2,
        verifiedInEntries: true,
        timing: { elapsedMs: 5 },
      };
    },
    synthesizeReply: synthesizeReply ?? (async ({ text, wavPath }) => ({ wavPath, durationMs: 1500, text })),
    playReply: playReply ?? (async ({ wavPath }) => {
      calls.playback.push(wavPath);
      return { mode: 'fake', verified: true, elapsedMs: 5, playbackDurationMs: 1500 };
    }),
    verifyComprehension,
    notify: async (payload) => {
      calls.notices.push(payload);
      return { played: true, mode: 'fake' };
    },
  };
  const result = await runRoundtrip({ options: { ...PIPELINE_OPTIONS, ...options }, deps, timeline: createTimeline() });
  return { result, calls };
}
