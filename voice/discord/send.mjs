#!/usr/bin/env node
/**
 * Discord voice sender for susemi.
 *
 * Offline: `--offline-check` validates FFmpeg, builds an AudioPlayer plus a raw-PCM
 * AudioResource from the 3 s 48 kHz stereo test tone, proves the first opus packet is
 * readable, and never touches Discord.
 * Live: joins guild/channel 1471365369813008481 / 1471365370723176550 (selfMute off),
 * plays the clip, waits for Playing -> Idle, then disconnects. `--ops-log` records every
 * step (ffmpeg: ok, FFMPEG_NOT_FOUND, playback: finished, ...) with send-<ts>.log in
 * $VOICE_SEND_LOG_DIR (default voice/e2e/out).
 *
 * Exports for Todo 6 / shared-connection runners:
 *   resolveClipTimeoutMs, openVoiceSendSession, verifyFfmpegBinary, createTestToneWavBuffer,
 *   playAudioOnConnection, sendVoiceClip.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VoiceConnectionStatus, entersState, joinVoiceChannel } from '@discordjs/voice';
import { Client, GatewayIntentBits } from 'discord.js';
import { PCM_FORMAT, VoiceSendError, createPcmPlayback, playAudioOnConnection, verifyFfmpegBinary } from './audio-out.mjs';
import { CREDENTIAL_BOT_NAME, CREDENTIALS_PATH, CREDENTIALS_UNREADABLE, TOKEN_ENV, readDiscordCredentials } from './credentials.mjs';
import { createTestToneWavBuffer } from './test-tone.mjs';
import { wavDurationMs } from '../e2e/input-wav.mjs';

export { playAudioOnConnection, verifyFfmpegBinary, createTestToneWavBuffer };
export { VoiceSendError };

const VOICE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(VOICE_DIR, 'e2e', 'out');
const DEFAULT_GUILD_ID = '1471365369813008481';
const DEFAULT_CHANNEL_ID = '1471365370723176550';
const LOGIN_TIMEOUT_MS = 30_000;
const JOIN_TIMEOUT_MS = 20_000;
const OFFLINE_PACKET_TIMEOUT_MS = 10_000;
const MIN_CLIP_TIMEOUT_MS = 120_000;
const CLIP_TIMEOUT_MARGIN_MS = 30_000;
const USAGE = [
  'usage: node voice/discord/send.mjs [--offline-check] [--wav <path>] [--ffmpeg-path <path>] [--ops-log <path>] [--credentials <path>]',
].join('\n');

/**
 * Playback budget for one clip. The fixed 60 s player deadline truncated every 60-75 s
 * comparison clip, so the deadline now scales with the clip's own WAV duration.
 */
export function resolveClipTimeoutMs(audio) {
  return Math.max(MIN_CLIP_TIMEOUT_MS, wavDurationMs(audio) + CLIP_TIMEOUT_MARGIN_MS);
}

function timestampName(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, '-');
}

function describeError(error) {
  if (error instanceof VoiceSendError) return `${error.code}: ${error.message}`;
  return `UNEXPECTED_ERROR: ${error instanceof Error ? error.message : String(error)}`;
}

function createOpsLog(paths = []) {
  const targets = paths.filter((target) => typeof target === 'string' && target.length > 0).map((target) => path.resolve(target));
  for (const target of targets) fs.mkdirSync(path.dirname(target), { recursive: true });
  const append = (message) => {
    const line = `${new Date().toISOString()} ${message}\n`;
    for (const target of targets) fs.appendFileSync(target, line, 'utf8');
  };
  return {
    targets,
    line(message) {
      console.log(message);
      append(message);
    },
    fail(message) {
      console.error(message);
      append(message);
    },
  };
}

function loadClip(wavPath) {
  if (!wavPath) return createTestToneWavBuffer();
  const resolved = path.resolve(wavPath);
  let bytes;
  try {
    bytes = fs.readFileSync(resolved);
  } catch (error) {
    throw new VoiceSendError('WAV_NOT_FOUND', `${resolved} (${error.code ?? error.message})`);
  }
  if (bytes.length === 0) throw new VoiceSendError('WAV_EMPTY', resolved);
  return bytes;
}

export function resolveBotToken({ env = process.env, credentialsPath = CREDENTIALS_PATH } = {}) {
  const result = readDiscordCredentials({ env, credentialsPath });
  if (result.ok) return { ok: true, source: result.source, token: result.token };
  const reason = result.code === CREDENTIALS_UNREADABLE
    ? `${credentialsPath} is unreadable or invalid JSON`
    : `no bots.${CREDENTIAL_BOT_NAME}.token in ${credentialsPath}`;
  return { ok: false, code: result.code, reason, credentialsPath };
}

function awaitClientReady(client, token) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new VoiceSendError('DISCORD_LOGIN_TIMEOUT', `Discord was not ready within ${LOGIN_TIMEOUT_MS} ms`));
    }, LOGIN_TIMEOUT_MS);
    const settle = (fn, value) => {
      clearTimeout(timer);
      fn(value);
    };
    client.once('clientReady', () => settle(resolve, undefined));
    client.once('error', (error) => settle(reject, new VoiceSendError('DISCORD_LOGIN_FAILED', error.message)));
    try {
      Promise.resolve(client.login(token)).catch((error) => settle(reject,
        new VoiceSendError('DISCORD_LOGIN_FAILED', error instanceof Error ? error.message : String(error))));
    } catch (error) {
      settle(reject, new VoiceSendError('DISCORD_LOGIN_FAILED', error instanceof Error ? error.message : String(error)));
    }
  });
}

/**
 * One Discord login + voice join, reused for several clips. Todo 6 plays every comparison
 * WAV over this single session: one login, sequential playback, one disconnect. `close()`
 * is idempotent, so a signal teardown and the caller's finally can both call it.
 */
export async function openVoiceSendSession({
  token,
  guildId = DEFAULT_GUILD_ID,
  channelId = DEFAULT_CHANNEL_ID,
  ffmpegPath = null,
  log = null,
  hooks = {},
} = {}) {
  const {
    ClientClass = Client,
    joinVoice = joinVoiceChannel,
    entersReady = entersState,
    playAudio = playAudioOnConnection,
  } = hooks;
  if (typeof token !== 'string' || token.length === 0) {
    throw new VoiceSendError('TOKEN_MISSING', 'openVoiceSendSession requires a bot token');
  }
  const verified = verifyFfmpegBinary(ffmpegPath);
  if (!verified.ok) throw new VoiceSendError(verified.code, `${verified.path ?? '(unset)'} (${verified.reason})`);
  log?.line(`ffmpeg: ok path=${verified.path}`);

  const client = new ClientClass({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates] });
  let connection = null;
  let closed = null;
  const close = () => {
    closed ??= Promise.resolve().then(() => {
      // Every teardown runs even if an earlier one throws; cleanup failures are logged, never
      // allowed to replace the playback error that brought us here.
      const cleanupErrors = [];
      try {
        connection?.destroy();
      } catch (error) { // no-excuse-ok: catch - the client must still be destroyed.
        cleanupErrors.push(error);
      }
      return Promise.resolve()
        .then(() => client.destroy())
        .catch((error) => { cleanupErrors.push(error); }) // no-excuse-ok: catch - teardown continues.
        .then(() => {
          if (connection) log?.line('voice: disconnected');
          for (const error of cleanupErrors) log?.fail(`cleanup: ${describeError(error)}`);
        });
    });
    return closed;
  };

  try {
    await awaitClientReady(client, token);
    log?.line(`discord: logged-in bot=${client.user?.username ?? 'unknown'}`);
    const guild = client.guilds.cache.get(guildId);
    if (!guild) throw new VoiceSendError('GUILD_NOT_FOUND', `guild ${guildId} is not visible to this bot`);
    try {
      connection = joinVoice({
        channelId,
        guildId,
        adapterCreator: guild.voiceAdapterCreator,
        selfMute: false,
        // Stay receive-capable: the roundtrip reuses one connection, and a deafened client stops receiving.
        selfDeaf: false,
      });
      await entersReady(connection, VoiceConnectionStatus.Ready, JOIN_TIMEOUT_MS);
    } catch (error) {
      if (error instanceof VoiceSendError) throw error;
      throw new VoiceSendError('VOICE_JOIN_FAILED', error instanceof Error ? error.message : String(error));
    }
    log?.line(`voice: joined guild=${guildId} channel=${channelId}`);
  } catch (error) {
    await close();
    throw error;
  }

  return {
    async play(clip, { timeoutMs = resolveClipTimeoutMs(clip) } = {}) {
      log?.line(`playback: start timeoutMs=${timeoutMs}`);
      const result = await playAudio(connection, clip, { ffmpegPath: verified.path, log, timeoutMs });
      log?.line(`playback: finished durationMs=${result.playbackDurationMs} elapsedMs=${result.elapsedMs}`);
      return result;
    },
    close,
  };
}

/**
 * Join one voice channel, play the clip, wait for completion, and disconnect.
 * The playback deadline scales with the clip duration so 60-75 s answer clips are not cut.
 */
export async function sendVoiceClip(options) {
  const { token, clip = null, ffmpegPath = null, log = null, guildId, channelId } = options;
  const audio = clip ?? createTestToneWavBuffer();
  const session = await openVoiceSendSession({
    token,
    ffmpegPath,
    log,
    ...(guildId === undefined ? {} : { guildId }),
    ...(channelId === undefined ? {} : { channelId }),
  });
  try {
    return await session.play(audio, { timeoutMs: resolveClipTimeoutMs(audio) });
  } finally {
    await session.close();
  }
}

async function runOfflineCheck(options, log) {
  const clip = loadClip(options.wavPath);
  const playback = createPcmPlayback(options.ffmpegPath, clip);
  log.line(`ffmpeg: ok path=${playback.ffmpegPath}`);
  try {
    const packet = await playback.firstPacket(OFFLINE_PACKET_TIMEOUT_MS);
    const format = `${PCM_FORMAT.sampleRate}Hz/${PCM_FORMAT.channels}ch/${PCM_FORMAT.codec}`;
    log.line(`offline-check: ok player=created resource=raw pcm=${format} clipBytes=${clip.length} packetBytes=${packet.bytes} firstPacketMs=${packet.waitedMs}`);
    return 0;
  } finally {
    playback.stop();
  }
}

async function runLive(options, log) {
  const clip = loadClip(options.wavPath);
  const token = resolveBotToken({ credentialsPath: options.credentialsPath ?? CREDENTIALS_PATH });
  if (!token.ok) {
    throw new VoiceSendError(token.code, `set ${TOKEN_ENV} or provide a token in ${token.credentialsPath} (${token.reason})`);
  }
  log.line(`token: resolved source=${token.source}`);
  await sendVoiceClip({ token: token.token, clip, ffmpegPath: options.ffmpegPath, log });
  return 0;
}

function parseArgs(argv) {
  const options = { offlineCheck: false, wavPath: null, ffmpegPath: null, opsLogPath: null, credentialsPath: null, help: false };
  const valued = new Set(['--wav', '--ffmpeg-path', '--ops-log', '--credentials']);
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--offline-check') options.offlineCheck = true;
    else if (valued.has(arg)) {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) throw new VoiceSendError('USAGE_MISSING_VALUE', `${arg} requires a value`);
      index += 1;
      if (arg === '--wav') options.wavPath = value;
      else if (arg === '--ffmpeg-path') options.ffmpegPath = value;
      else if (arg === '--credentials') options.credentialsPath = value;
      else options.opsLogPath = value;
    } else throw new VoiceSendError('USAGE_UNKNOWN_FLAG', `unknown argument: ${arg}\n${USAGE}`);
  }
  return options;
}

async function main(argv) {
  let log = createOpsLog([]);
  try {
    const options = parseArgs(argv);
    if (options.help) {
      console.log(USAGE);
      return 0;
    }
    const runLogPath = options.offlineCheck ? null
      : path.join(process.env.VOICE_SEND_LOG_DIR || OUT_DIR, `send-${timestampName()}.log`);
    log = createOpsLog([options.opsLogPath, runLogPath]);
    const mode = options.offlineCheck ? 'offline-check' : 'live';
    log.line(`run: mode=${mode} guild=${DEFAULT_GUILD_ID} channel=${DEFAULT_CHANNEL_ID}`);
    if (runLogPath) log.line(`send-log: ${runLogPath}`);
    return options.offlineCheck ? await runOfflineCheck(options, log) : await runLive(options, log);
  } catch (error) {
    log.fail(describeError(error));
    return 1;
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(`UNEXPECTED_ERROR: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
      process.exit(1);
    },
  );
}
