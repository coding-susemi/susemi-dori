// CLI boundary tests. The refusal paths must run before the Discord stack is imported, so these
// tests drive the real entrypoint in a child process and assert its exit code plus ops-log bytes.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

import { HOME_CHANNEL_ID } from './confirm-gate.mjs';
import { parseRoundtripArgs } from './cli-args.mjs';
import { buildRecord } from './roundtrip.mjs';
import { installSignalHandlers } from './signals.mjs';
import { runWithRuntime } from './startup.mjs';

const VOICE_DIR = fileURLToPath(new URL('..', import.meta.url));
const CLI = 'e2e/roundtrip.mjs';

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'roundtrip-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runCli(args) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd: VOICE_DIR, encoding: 'utf8', timeout: 60_000 });
}

function fakeRuntime() {
  return {
    aborts: [],
    closes: 0,
    abort(signal) { this.aborts.push(signal); },
    async close() { this.closes += 1; },
  };
}

describe('signal teardown', () => {
  it('runs the pipeline and closes the runtime once without a signal', async () => {
    const proc = new EventEmitter();
    const runtime = { closes: 0, async close() { this.closes += 1; } };
    const outcome = await runWithRuntime({
      proc,
      log: { fail: () => {} },
      createRuntime: async () => runtime,
      runPipeline: async () => ({ status: 'OK' }),
    });
    assert.deepEqual(outcome.result, { status: 'OK' });
    assert.equal(outcome.signalExitCode, null);
    assert.equal(runtime.closes, 1);
    assert.equal(proc.listenerCount('SIGINT'), 0);
    assert.equal(proc.listenerCount('SIGTERM'), 0);
  });

  it('closes a resource acquired before the factory returned when SIGINT lands mid-factory', () => {
    const moduleUrl = new URL('./startup.mjs', import.meta.url).href;
    const script = [
      "import { writeSync } from 'node:fs';",
      `import { runWithRuntime } from ${JSON.stringify(moduleUrl)};`,
      "const resource = { closes: 0, async close() { this.closes += 1; writeSync(1, 'RESOURCE_CLOSE=' + this.closes + '\\n'); } };",
      "process.on('exit', () => writeSync(1, 'LISTENERS=' + process.listenerCount('SIGINT') + ',' + process.listenerCount('SIGTERM') + '\\n'));",
      'await runWithRuntime({',
      '  proc: process,',
      "  log: { fail: (m) => writeSync(1, 'LOG=' + m + '\\n') },",
      '  createRuntime: async ({ onAcquire }) => {',
      '    onAcquire(() => resource.close());',
      "    writeSync(1, 'ACQUIRED\\n');",
      "    process.emit('SIGINT');",
      '    await new Promise(() => {});',
      "    return { close: async () => { writeSync(1, 'RUNTIME_CLOSE\\n'); } };",
      '  },',
      "  runPipeline: async () => { writeSync(1, 'PIPELINE\\n'); return {}; },",
      '});',
      "writeSync(1, 'AFTER\\n');",
    ].join('\n');
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(run.status, 130);
    assert.match(run.stdout, /ACQUIRED/u);
    assert.match(run.stdout, /RESOURCE_CLOSE=1/u);
    assert.match(run.stdout, /LISTENERS=0,0/u);
    assert.match(run.stdout, /signal: SIGINT/u);
    assert.equal(run.stdout.includes('PIPELINE'), false);
  });

  it('SIGINT aborts, closes the runtime once, removes its listeners, and exits 130', async () => {
    const proc = new EventEmitter();
    const runtime = fakeRuntime();
    const exits = [];
    const handlers = installSignalHandlers({
      proc,
      log: { fail: () => {} },
      onSignal: (signal) => runtime.abort(signal),
      close: () => runtime.close(),
      exit: (code) => exits.push(code),
    });
    proc.emit('SIGINT');
    proc.emit('SIGINT');
    assert.equal(await handlers.dispose(), 130);
    assert.deepEqual(runtime.aborts, ['SIGINT']);
    assert.equal(runtime.closes, 1);
    assert.deepEqual(exits, [130]);
    assert.equal(proc.listenerCount('SIGINT'), 0);
    assert.equal(proc.listenerCount('SIGTERM'), 0);
  });

  it('SIGTERM exits 143', async () => {
    const proc = new EventEmitter();
    const runtime = fakeRuntime();
    const exits = [];
    const handlers = installSignalHandlers({
      proc,
      log: { fail: () => {} },
      onSignal: (signal) => runtime.abort(signal),
      close: () => runtime.close(),
      exit: (code) => exits.push(code),
    });
    proc.emit('SIGTERM');
    assert.equal(await handlers.dispose(), 143);
    assert.deepEqual(runtime.aborts, ['SIGTERM']);
    assert.equal(runtime.closes, 1);
    assert.deepEqual(exits, [143]);
  });

  it('a real process exits 130 with its listeners removed after SIGINT', () => {
    const moduleUrl = new URL('./signals.mjs', import.meta.url).href;
    const script = [
      "import { writeSync } from 'node:fs';",
      `import { installSignalHandlers } from ${JSON.stringify(moduleUrl)};`,
      "const runtime = { closes: 0, async close() { this.closes += 1; writeSync(1, 'CLOSE=' + this.closes + '\\n'); } };",
      "installSignalHandlers({ proc: process, log: { fail: (m) => writeSync(1, 'LOG=' + m + '\\n') }, onSignal: () => writeSync(1, 'ABORT\\n'), close: () => runtime.close() });",
      "process.on('exit', () => writeSync(1, 'LISTENERS=' + process.listenerCount('SIGINT') + ',' + process.listenerCount('SIGTERM') + '\\n'));",
      "writeSync(1, 'READY\\n');",
      "setImmediate(() => process.emit('SIGINT'));",
    ].join('\n');
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(run.status, 130);
    assert.match(run.stdout, /ABORT/u);
    assert.match(run.stdout, /CLOSE=1/u);
    assert.match(run.stdout, /LISTENERS=0,0/u);
    assert.match(run.stdout, /signal: SIGINT/u);
  });

  it('dispose removes listeners without closing when no signal arrived', async () => {
    const proc = new EventEmitter();
    const runtime = fakeRuntime();
    const handlers = installSignalHandlers({
      proc,
      log: { fail: () => {} },
      onSignal: (signal) => runtime.abort(signal),
      close: () => runtime.close(),
      exit: () => {},
    });
    assert.equal(await handlers.dispose(), null);
    assert.equal(runtime.closes, 0);
    assert.equal(proc.listenerCount('SIGINT'), 0);
    assert.equal(proc.listenerCount('SIGTERM'), 0);
  });
});

describe('CLI startup refusals', () => {
  it('refuses the home channel before any prompt is posted', (t) => {
    const dir = tempDir(t);
    const opsLog = join(dir, 'ops.log');
    const outJson = join(dir, 'out.json');
    const run = runCli(['--confirm-channel-id', HOME_CHANNEL_ID, '--ops-log', opsLog, '--out', outJson]);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /CONFIRM_CHANNEL_NOT_ISOLATED/u);
    const ops = readFileSync(opsLog, 'utf8');
    assert.match(ops, /CONFIRM_CHANNEL_NOT_ISOLATED/u);
    assert.equal(ops.includes('confirm: prompt posted'), false);
    const record = JSON.parse(readFileSync(outJson, 'utf8'));
    assert.equal(record.status, 'FAILED');
    assert.equal(record.code, 'CONFIRM_CHANNEL_NOT_ISOLATED');
    assert.equal(record.notice?.mode, 'refused-before-notice');
  });

  it('records an injected unknown error and exits 1', (t) => {
    const dir = tempDir(t);
    const opsLog = join(dir, 'ops.log');
    const outJson = join(dir, 'out.json');
    const run = runCli([
      '--inject-unknown-error', 'E_UNEXPECTED_AUDIO_DEVICE',
      '--ops-log', opsLog,
      '--out', outJson,
    ]);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /E_UNEXPECTED_AUDIO_DEVICE/u);
    assert.equal(readFileSync(opsLog, 'utf8').trimEnd().endsWith('E_UNEXPECTED_AUDIO_DEVICE'), true);
    assert.equal(JSON.parse(readFileSync(outJson, 'utf8')).injectedUnknownError, 'E_UNEXPECTED_AUDIO_DEVICE');
  });

  it('rejects an owner comprehension report without its match flag', (t) => {
    const dir = tempDir(t);
    const run = runCli([
      '--owner-heard-summary', '핵심 답변',
      '--body-session', 'body-1',
      '--ops-log', join(dir, 'ops.log'),
      '--out', join(dir, 'out.json'),
    ]);
    assert.equal(run.status, 2);
    assert.match(run.stderr, /--owner-heard-summary and --owner-heard-matches must be provided together/u);
  });

  it('rejects qa-auto-confirm without an explicit recording', (t) => {
    const dir = tempDir(t);
    const run = runCli([
      '--confirm-mode', 'qa-auto-confirm',
      '--body-session', 'body-1',
      '--ops-log', join(dir, 'ops.log'),
      '--out', join(dir, 'out.json'),
    ]);
    assert.equal(run.status, 2);
    assert.match(run.stderr, /QA_AUTO_CONFIRM_REQUIRES_INPUT_WAV/u);
  });

  it('rejects an unknown --tts-engine with USAGE_INVALID_VALUE before runtime creation', (t) => {
    const dir = tempDir(t);
    const run = runCli([
      '--tts-engine', 'invalid',
      '--body-session', 'body-1',
      '--ops-log', join(dir, 'ops.log'),
      '--out', join(dir, 'out.json'),
    ]);
    assert.equal(run.status, 2);
    assert.match(run.stderr, /USAGE_INVALID_VALUE/u);
    assert.match(run.stderr, /--tts-engine must be one of/u);
  });

  it('rejects an unknown --tts-voice-style with USAGE_INVALID_VALUE', (t) => {
    const dir = tempDir(t);
    const run = runCli([
      '--tts-voice-style', 'Z9',
      '--body-session', 'body-1',
      '--ops-log', join(dir, 'ops.log'),
      '--out', join(dir, 'out.json'),
    ]);
    assert.equal(run.status, 2);
    assert.match(run.stderr, /USAGE_INVALID_VALUE/u);
    assert.match(run.stderr, /--tts-voice-style must be one of/u);
  });
});

describe('TTS engine evidence', () => {
  it('accepts an allowlisted engine and Supertonic 3 style', () => {
    const { options, errors } = parseRoundtripArgs(['--tts-engine', 'supertonic3', '--tts-voice-style', 'F1']);
    assert.deepEqual(errors, []);
    assert.equal(options.ttsEngine, 'supertonic3');
    assert.equal(options.ttsVoiceStyle, 'F1');
  });

  it('records the resolved engine, not the requested flag', () => {
    const { options } = parseRoundtripArgs(['--tts-engine', 'cosyvoice3']);
    assert.deepEqual(options.errors ?? [], []);
    const record = buildRecord({
      context: {
        options,
        runtime: { ttsEngine: { engine: 'supertonic3', voiceStyle: 'F2', usesGpu: false } },
        outPath: 'C:/fixtures/out.json',
        opsPath: 'C:/fixtures/ops.log',
        startedAtMs: Date.now(),
      },
      result: { status: 'OK', prompt: null, confirmation: null, bodySessionNewRequests: 0 },
      timings: { stages: [], totalMs: 0, ownerConfirmWaitMs: 0, totalElapsedExcludingOwnerConfirmMs: 0 },
    });
    assert.deepEqual(record.ttsEngine, { engine: 'supertonic3', voiceStyle: 'F2', usesGpu: false });
    assert.equal(record.options.ttsEngine, 'cosyvoice3');
  });
});
