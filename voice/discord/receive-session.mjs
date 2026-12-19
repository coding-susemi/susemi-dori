// allow: SIZE_OK — receive session owns auth, intents, and mutable DAVE-gated rejoin lifecycle at one boundary
// Discord voice receive session: auth resolution, channel join, and speaker subscription.
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, GatewayIntentBits } from 'discord.js';
import sodium from 'libsodium-wrappers';
import { EndBehaviorType, VoiceConnectionStatus, entersState, joinVoiceChannel } from '@discordjs/voice';
import { createDebugCapture } from './dave-observer.mjs';
import {
  CREDENTIAL_BOT_NAME,
  CREDENTIALS_PATH,
  CREDENTIALS_UNREADABLE,
  CREDENTIALS_UNREADABLE_MESSAGE,
  readDiscordCredentials,
} from './credentials.mjs';

const require = createRequire(import.meta.url);
const HERE = dirname(fileURLToPath(import.meta.url));

export const DEFAULTS = Object.freeze({
  guildId: '1471365369813008481',
  channelId: '1471365370723176550',
  ownerId: '682201334220324894',
  credentialsPath: CREDENTIALS_PATH,
  botKey: CREDENTIAL_BOT_NAME,
  outDir: resolve(HERE, '..', 'e2e', 'out'),
});

export const PCM_48K_STEREO = Object.freeze({ sampleRate: 48000, channels: 2 });
export const PCM_16K_MONO = Object.freeze({ sampleRate: 16000, channels: 1 });

// GUILD_MESSAGES delivers messageCreate and MESSAGE_CONTENT exposes a non-mention reply body.
// Without both, the roundtrip can never read the owner's 확인/수정: answer in its own channel.
export const RECEIVE_INTENTS = Object.freeze([
  GatewayIntentBits.Guilds,
  GatewayIntentBits.GuildVoiceStates,
  GatewayIntentBits.GuildMessages,
  GatewayIntentBits.MessageContent,
]);

export class ConfigError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ConfigError';
    this.code = code;
  }
}

export class NotInVoiceError extends Error {
  constructor(message = 'not in voice') {
    super(message);
    this.name = 'NotInVoiceError';
    this.code = 'NOT_IN_VOICE';
  }
}

export function voiceLibraryInfo() {
  try {
    const main = require.resolve('@discordjs/voice');
    const pkg = JSON.parse(readFileSync(resolve(dirname(main), '..', 'package.json'), 'utf8'));
    return { version: pkg.version, resolvedMain: main };
  } catch (error) {
    return { version: null, resolvedMain: null, error: String(error?.message ?? error) };
  }
}

export function resolveDiscordAuth({ env = process.env, credentialsPath = DEFAULTS.credentialsPath } = {}) {
  const result = readDiscordCredentials({ env, credentialsPath });
  if (result.ok) return { token: result.token, source: result.source, currentServer: result.currentServer };
  if (result.code === CREDENTIALS_UNREADABLE) {
    throw new ConfigError(CREDENTIALS_UNREADABLE, CREDENTIALS_UNREADABLE_MESSAGE);
  }
  throw new ConfigError('TOKEN_MISSING', `bots["${DEFAULTS.botKey}"].token is missing in ${credentialsPath}`);
}

export function resolveTargets({ guildId, channelId, ownerId, currentServer } = {}) {
  return {
    guildId: guildId || currentServer || DEFAULTS.guildId,
    channelId: channelId || DEFAULTS.channelId,
    ownerId: ownerId || DEFAULTS.ownerId,
  };
}

function waitForEvent(emitter, event, timeoutMs) {
  return new Promise((resolvePromise, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      emitter.off(event, onEvent);
    };
    const onEvent = () => {
      cleanup();
      resolvePromise();
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new ConfigError('LOGIN_TIMEOUT', `timeout waiting for Discord ${event}`));
    }, timeoutMs);
    emitter.once(event, onEvent);
  });
}

export async function openReceiveSession({
  guildId = DEFAULTS.guildId,
  channelId = DEFAULTS.channelId,
  ownerId = DEFAULTS.ownerId,
  token,
  debug = true,
  daveEncryption = true,
  selfDeaf = false,
  selfMute = true,
  includeTypingIntent = false,
  readyTimeoutMs = 30000,
  loginTimeoutMs = 30000,
  hooks = {},
} = {}) {
  const {
    ClientClass = Client,
    joinVoice = joinVoiceChannel,
    waitReady = entersState,
    sodiumReady = sodium.ready,
  } = hooks;
  if (!token) throw new ConfigError('TOKEN_MISSING', 'Discord bot token is required');
  if (daveEncryption !== true) throw new ConfigError('DAVE_REQUIRED', 'DAVE encryption cannot be disabled');
  await sodiumReady;
  const intents = includeTypingIntent
    ? Object.freeze([...RECEIVE_INTENTS, GatewayIntentBits.GuildMessageTyping])
    : RECEIVE_INTENTS;
  const client = new ClientClass({ intents });
  let connection = null;
  try {
    await client.login(token);
    if (!client.isReady()) await waitForEvent(client, 'clientReady', loginTimeoutMs);
    const guild = client.guilds.cache.get(guildId);
    if (!guild) throw new ConfigError('GUILD_NOT_FOUND', `guild ${guildId} is not visible to the bot`);
    connection = joinVoice({
      channelId,
      guildId,
      adapterCreator: guild.voiceAdapterCreator,
      selfDeaf,
      selfMute,
      daveEncryption,
      debug,
    });
    const debugCapture = createDebugCapture(connection);
    await waitReady(connection, VoiceConnectionStatus.Ready, readyTimeoutMs);
    let closed = false;
    let pendingRejoin = null;
    const cleanupPending = (pending) => {
      if (pending.cleaned) return;
      pending.cleaned = true;
      pending.debugCapture?.stop();
      // Same-object joins reuse the published connection; only destroy a distinct replacement.
      if (pending.connection === session.connection) return;
      try {
        pending.connection?.destroy();
      } catch {
        /* the connection may already be torn down */
      }
    };
    const session = {
      client,
      connection,
      guildId,
      channelId,
      ownerId,
      debugCapture,
      async rejoinVoice({
        channelId: nextChannelId = session.channelId,
        guildId: nextGuildId = session.guildId,
        daveEncryption: nextDaveEncryption = true,
        selfDeaf: nextSelfDeaf = selfDeaf,
        selfMute: nextSelfMute = selfMute,
        debug: nextDebug = debug,
        readyTimeoutMs: nextReadyTimeoutMs = readyTimeoutMs,
      } = {}) {
        if (nextDaveEncryption !== true) {
          throw new ConfigError('DAVE_REQUIRED', 'DAVE encryption cannot be disabled');
        }
        if (closed) throw new ConfigError('SESSION_CLOSED', 'receive session is closed');
        if (!client.isReady()) {
          throw new ConfigError('CLIENT_NOT_READY', 'Discord client is not ready to rejoin voice');
        }
        const nextGuild = client.guilds.cache.get(nextGuildId);
        if (!nextGuild) throw new ConfigError('GUILD_NOT_FOUND', `guild ${nextGuildId} is not visible to the bot`);
        const nextConnection = joinVoice({
          channelId: nextChannelId,
          guildId: nextGuildId,
          adapterCreator: nextGuild.voiceAdapterCreator,
          selfDeaf: nextSelfDeaf,
          selfMute: nextSelfMute,
          daveEncryption: nextDaveEncryption,
          debug: nextDebug,
        });
        const nextDebugCapture = createDebugCapture(nextConnection);
        const pending = { connection: nextConnection, debugCapture: nextDebugCapture, cleaned: false };
        pendingRejoin = pending;
        try {
          await waitReady(nextConnection, VoiceConnectionStatus.Ready, nextReadyTimeoutMs);
        } catch (error) {
          cleanupPending(pending);
          if (pendingRejoin === pending) pendingRejoin = null;
          throw error;
        }
        if (pendingRejoin === pending) pendingRejoin = null;
        if (closed) {
          cleanupPending(pending);
          throw new ConfigError('SESSION_CLOSED', 'receive session was closed during rejoin');
        }
        const previousCapture = session.debugCapture;
        const previousConnection = session.connection;
        session.connection = nextConnection;
        session.debugCapture = nextDebugCapture;
        session.channelId = nextChannelId;
        session.guildId = nextGuildId;
        previousCapture?.stop();
        if (previousConnection !== nextConnection) {
          try {
            previousConnection?.destroy();
          } catch {
            /* the connection may already be destroyed */
          }
        }
        return { connection: nextConnection, debugCapture: nextDebugCapture };
      },
      async close() {
        if (closed) return;
        closed = true;
        if (pendingRejoin) {
          cleanupPending(pendingRejoin);
          pendingRejoin = null;
        }
        session.debugCapture?.stop();
        try {
          session.connection?.destroy();
        } catch {
          /* the connection may already be destroyed */
        }
        try {
          await client.destroy();
        } catch {
          /* the gateway may already be gone */
        }
      },
    };
    return session;
  } catch (error) {
    try {
      connection?.destroy();
    } catch {
      /* the connection may already be torn down */
    }
    try {
      await client.destroy();
    } catch {
      /* nothing to clean up when login itself failed */
    }
    throw error;
  }
}

export function subscribeToSpeaker({ connection, userId, silenceMs = 1000 } = {}) {
  if (!connection || connection.state?.status !== VoiceConnectionStatus.Ready) throw new NotInVoiceError();
  return connection.receiver.subscribe(userId, {
    end: { behavior: EndBehaviorType.AfterSilence, duration: silenceMs },
  });
}
