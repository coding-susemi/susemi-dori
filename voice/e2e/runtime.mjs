// Shared production wiring for the roundtrip: WAV input parsing, the STT/TTS/GPU stack, and an
// offline decode proof for a synthesized clip. Only the mode-specific modules (live-runtime,
// offline-runtime) know about Discord or about running without it.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPcmPlayback } from '../discord/audio-out.mjs';
import { createGpuResourceGuard } from '../resources/gpu-guard.mjs';
import { createSttClient } from '../stt/index.mjs';
import { createTtsClient } from '../tts/index.mjs';
import { OUT_DIR } from './telemetry.mjs';

export { OUT_DIR };

export function noticeText({ notice, code }) {
  return typeof notice === 'string' && notice.trim() !== ''
    ? notice
    : `요청을 처리하지 못했습니다. 오류 코드: ${code}`;
}

/** A GPU gate failure is announced without Fish-Speech: the block exists so no model is loaded. */
export function isGpuBlockedNotice(payload) {
  return payload?.kind === 'gpu-blocked' || String(payload?.code ?? '').startsWith('GPU_');
}

/** Run every teardown in order even when an earlier one fails; the first failure is rethrown. */
export async function closeAll(thunks) {
  let firstError;
  for (const thunk of thunks) {
    try {
      await thunk();
    } catch (error) { // no-excuse-ok: catch - teardown keeps going; the first failure is preserved.
      firstError ??= error;
    }
  }
  if (firstError !== undefined) throw firstError;
}

/** Decode a clip through FFmpeg without a voice connection, proving it is playable at all. */
export async function verifyClipDecodable(wavPath, { timeoutMs = 30_000 } = {}) {
  const playback = createPcmPlayback(null, readFileSync(wavPath));
  try {
    const packet = await playback.firstPacket(timeoutMs);
    return { mode: 'offline-decode', verified: true, packetBytes: packet.bytes, firstPacketMs: packet.waitedMs };
  } finally {
    playback.stop();
  }
}

/** Own the lazy STT/TTS workers and the GPU guard; the guard unloads only engines actually touched. */
export function createModelStack({ options, log }) {
  const stt = createSttClient();
  const tts = createTtsClient({
    // Only a set flag outranks VOICE_TTS_ENGINE / tts-default-engine.json; an absent flag keeps priority.
    ...(options.ttsEngine ? { engine: options.ttsEngine } : {}),
    ...(options.ttsVoiceStyle ? { voiceStyle: options.ttsVoiceStyle } : {}),
    outDir: OUT_DIR,
  });
  let sttTouched = false;
  let ttsTouched = false;
  let closed = false;

  const unload = async (reason) => {
    if (closed) return;
    const parts = [];
    if (sttTouched) {
      await stt.unload();
      parts.push('stt');
    }
    if (ttsTouched) {
      const info = tts.getEngineInfo();
      if (info.usesGpu === true) {
        await tts.unload();
        parts.push('tts');
      } else {
        // The CPU engine holds no GPU memory: a guard unload must not stop it, only stack.close().
        log.line(`models: tts unload skipped engine=${info.engine} usesGpu=false`);
      }
    }
    log.line(`models: unloaded reason=${reason} parts=${parts.join(',') || 'none'}`);
  };

  const guard = createGpuResourceGuard({
    idleTimeoutMs: options.idleTimeoutMs,
    ...(options.gameProcessNames ? { gameProcessNames: options.gameProcessNames } : {}),
    onUnload: unload,
    opsLog: log,
  });

  return {
    stt,
    tts,
    guard,
    touchStt() { sttTouched = true; },
    touchTts() { ttsTouched = true; },
    async close() {
      if (closed) return;
      closed = true;
      await closeAll([() => guard.close(), () => stt.close(), () => tts.close()]);
    },
  };
}

/** Notice artifacts are named from the run stamp so parallel runs cannot overwrite each other. */
export function noticePaths(stamp, suffix = 'wav') {
  return join(OUT_DIR, `roundtrip-notice-${stamp}.${suffix}`);
}
