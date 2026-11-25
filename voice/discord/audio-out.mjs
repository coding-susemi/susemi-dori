/**
 * audio-out.mjs - FFmpeg validation, WAV -> Discord PCM conversion, and AudioPlayer playback.
 *
 * Clips are WAV byte buffers (default: test-tone.mjs). FFmpeg decodes them to the sole
 * format Discord accepts (48 kHz stereo signed-16-bit little-endian PCM), and the
 * @discordjs/voice pipeline opus-encodes that stream for the voice connection.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { AudioPlayerStatus, StreamType, createAudioPlayer, createAudioResource } from '@discordjs/voice';
import ffmpegStatic from 'ffmpeg-static';

export const PCM_FORMAT = Object.freeze({ sampleRate: 48_000, channels: 2, codec: 's16le' });

const STDERR_LIMIT = 4_096;
const DEFAULT_PLAY_TIMEOUT_MS = 60_000;
const EXIT_GRACE_MS = 5_000;

export class VoiceSendError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'VoiceSendError';
    this.code = code;
  }
}

/**
 * Resolve and stat the ffmpeg binary. Returns a discriminated result so callers can emit
 * FFMPEG_NOT_FOUND without a try/catch around a control-flow signal.
 */
export function verifyFfmpegBinary(ffmpegPath) {
  const candidate = ffmpegPath ?? ffmpegStatic;
  if (typeof candidate !== 'string' || candidate.length === 0) {
    return { ok: false, code: 'FFMPEG_NOT_FOUND', path: null, reason: 'ffmpeg-static resolved no binary path' };
  }
  if (!fs.existsSync(candidate)) {
    return { ok: false, code: 'FFMPEG_NOT_FOUND', path: candidate, reason: 'file does not exist' };
  }
  let stat;
  try {
    stat = fs.statSync(candidate);
  } catch (error) {
    return { ok: false, code: 'FFMPEG_NOT_FOUND', path: candidate, reason: error.code ?? 'stat failed' };
  }
  if (!stat.isFile()) {
    return { ok: false, code: 'FFMPEG_NOT_FOUND', path: candidate, reason: 'not a regular file' };
  }
  try {
    fs.accessSync(candidate, fs.constants.X_OK);
  } catch (error) {
    return { ok: false, code: 'FFMPEG_NOT_FOUND', path: candidate, reason: `not executable (${error.code ?? 'access denied'})` };
  }
  return { ok: true, path: candidate, sizeBytes: stat.size };
}

function isRiffWave(clip) {
  return clip.length >= 12 && clip.toString('latin1', 0, 4) === 'RIFF' && clip.toString('latin1', 8, 12) === 'WAVE';
}

function spawnFfmpegPcm(ffmpegPath, clip) {
  const inputFormat = isRiffWave(clip) ? ['-f', 'wav'] : [];
  const args = [
    '-hide_banner',
    '-loglevel',
    'error',
    ...inputFormat,
    '-i',
    'pipe:0',
    '-f',
    's16le',
    '-ar',
    String(PCM_FORMAT.sampleRate),
    '-ac',
    String(PCM_FORMAT.channels),
    'pipe:1',
  ];
  const child = spawn(ffmpegPath, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    if (stderr.length < STDERR_LIMIT) stderr += chunk.toString('utf8');
  });
  // FFmpeg closes stdin early on bad input; EPIPE is reported through the exit code and stderr.
  child.stdin.on('error', () => {});
  child.stdin.end(clip);
  const done = new Promise((resolve) => {
    child.once('error', (error) => resolve({ code: -1, stderr: `spawn failed: ${error.message}` }));
    child.once('close', (code) => resolve({ code: code ?? -1, stderr }));
  });
  return { child, done, stderr: () => stderr };
}

function exitOrTimeout(source, timeoutMs) {
  const guard = new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ code: -1, stderr: `ffmpeg still running ${timeoutMs} ms after playback ended` }), timeoutMs);
    timer.unref?.();
  });
  return Promise.race([source.done, guard]);
}

function decodeFailure(exit) {
  if (exit.code === 0) {
    return new VoiceSendError('AUDIO_STREAM_ENDED', 'ffmpeg finished without emitting any audio');
  }
  return new VoiceSendError('AUDIO_DECODE_FAILED', `ffmpeg exited ${exit.code}: ${exit.stderr.trim() || '(no stderr)'}`);
}

/**
 * Build the player + raw-PCM resource pair for one clip. The returned handle is used by both
 * the offline probe (firstPacket) and live playback (play).
 */
export function createPcmPlayback(ffmpegPath, clip) {
  const verified = verifyFfmpegBinary(ffmpegPath);
  if (!verified.ok) {
    throw new VoiceSendError(verified.code, `${verified.path ?? '(unset)'} (${verified.reason})`);
  }
  const source = spawnFfmpegPcm(verified.path, clip);
  const player = createAudioPlayer();
  const resource = createAudioResource(source.child.stdout, { inputType: StreamType.Raw });

  return {
    ffmpegPath: verified.path,
    player,
    resource,
    /** Wait for the first opus packet without a voice connection (offline readability proof). */
    firstPacket(timeoutMs) {
      const startedAt = Date.now();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new VoiceSendError('AUDIO_STREAM_NOT_READABLE', `no audio packet within ${timeoutMs} ms`));
        }, timeoutMs);
        const settle = (fn, value) => {
          clearTimeout(timer);
          fn(value);
        };
        resource.playStream.once('data', (chunk) => settle(resolve, { bytes: chunk.length, waitedMs: Date.now() - startedAt }));
        resource.playStream.once('error', (error) => settle(reject, new VoiceSendError('AUDIO_DECODE_FAILED', error.message)));
        source.done.then((exit) => settle(reject, decodeFailure(exit)));
      });
    },
    /** Play the resource through a live connection and resolve when the player returns to Idle. */
    async play({ timeoutMs = DEFAULT_PLAY_TIMEOUT_MS, onPlaying } = {}) {
      const startedAt = Date.now();
      await new Promise((resolve, reject) => {
        let sawPlaying = false;
        const finish = (fn, value) => {
          clearTimeout(timer);
          player.off('stateChange', onStateChange);
          player.off('error', onError);
          fn(value);
        };
        const timer = setTimeout(() => {
          finish(reject, new VoiceSendError('PLAYBACK_TIMEOUT', `player did not finish within ${timeoutMs} ms`));
        }, timeoutMs);
        const onStateChange = (_oldState, newState) => {
          if (newState.status === AudioPlayerStatus.Playing) {
            sawPlaying = true;
            onPlaying?.();
          } else if (newState.status === AudioPlayerStatus.Idle) {
            if (sawPlaying) finish(resolve, undefined);
            else finish(reject, new VoiceSendError('PLAYBACK_NEVER_STARTED', 'player went Idle before it ever played'));
          }
        };
        const onError = (error) => {
          finish(reject, new VoiceSendError('PLAYBACK_ERROR', error.message));
        };
        player.on('stateChange', onStateChange);
        player.on('error', onError);
        source.done.then((exit) => {
          if (!sawPlaying && exit.code !== 0) finish(reject, decodeFailure(exit));
        });
        player.play(resource);
      });
      const exit = await exitOrTimeout(source, EXIT_GRACE_MS);
      if (exit.code !== 0) throw decodeFailure(exit);
      return { elapsedMs: Date.now() - startedAt, playbackDurationMs: resource.playbackDuration };
    },
    stop() {
      player.stop(true);
      if (source.child.exitCode === null) source.child.kill();
      resource.playStream.destroy();
    },
  };
}

/**
 * Play one clip on an already-established voice connection. Resolves after Playing -> Idle
 * and a zero exit from the decoder, so a truncated stream cannot report success.
 */
export async function playAudioOnConnection(connection, clip, options = {}) {
  const { ffmpegPath = null, log = null, timeoutMs = DEFAULT_PLAY_TIMEOUT_MS } = options;
  const playback = createPcmPlayback(ffmpegPath, clip);
  let subscription = null;
  try {
    subscription = connection.subscribe(playback.player);
    if (!subscription) {
      throw new VoiceSendError('VOICE_NOT_SUBSCRIBED', 'the voice connection refused the audio player subscription');
    }
    return await playback.play({ timeoutMs, onPlaying: () => log?.line('playback: playing') });
  } finally {
    playback.stop();
    subscription?.unsubscribe();
  }
}
