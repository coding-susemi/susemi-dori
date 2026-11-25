// DAVE decrypt hold receipt shared by the injected-fault and live-capture failure paths.
import { resolve } from 'node:path';
import { loadDaveyInfo } from './dave-observer.mjs';
import { DEFAULTS, voiceLibraryInfo } from './receive-session.mjs';
import { timestampForFile, writeJsonFile } from './artifacts.mjs';

export const DAVE_DECRYPT_BLOCKED = 'BLOCKED_BY_DAVE_DECRYPT';

export function writeBlockedReceipt({ mode, injected, errorMessage, targets, dave, outPath, extra = {} }) {
  const path = outPath ?? resolve(DEFAULTS.outDir, `dave-decrypt-blocked-${timestampForFile()}.json`);
  writeJsonFile(path, {
    schemaVersion: 1,
    schema: 'susemi-voice-discord-dave-decrypt-blocked/v1',
    status: DAVE_DECRYPT_BLOCKED,
    mode,
    injected,
    createdAtUtc: new Date().toISOString(),
    guildId: targets?.guildId ?? null,
    channelId: targets?.channelId ?? null,
    ownerId: targets?.ownerId ?? null,
    library: voiceLibraryInfo(),
    davey: loadDaveyInfo(),
    daveState: dave,
    error: {
      message: errorMessage,
      boundary: 'VoiceReceiver.onUdpMessage -> AudioReceiveStream.destroy(error) -> stream "error"',
    },
    ...extra,
    note: 'Raw @discordjs/voice behavior observed. No DAVE bypass, patch, zeroTransitionRepair, or passthrough override applied.',
  });
  return path;
}
