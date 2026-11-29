// allow: SIZE_OK - the file carries the offline fake Discord/rtc/app-server/handoff harness plus
// the full happy barge-in/delegation matrix that cannot be shared without a sixth deliverable.
// Contract tests for the Korean Realtime V3 call orchestrator (plan Todo 6).
// Every adapter is a local fake: no Discord gateway, no codex process, no WebRTC peer, no body,
// no GPU. Time is event-driven; the only timers are bounded waitForState guards.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { FRAME_BYTES } from "../src/core/pcm.mjs";
import { CodexAppServer } from "../src/adapters/codex-live/app-server.mjs";
import { LiveError } from "../src/adapters/codex-live/errors.mjs";
import { DEFAULT_READY_TIMEOUT_MS, createCodexDiscordCall } from "../src/front/codex-discord-call.mjs";
import {
  AGENT_INSTR_SKIP,
  buildBackingThreadInstructions,
  buildRealtimePrompt,
} from "../src/front/codex-live-prompts.mjs";
import { CALL_LOG_EVENTS, DEFAULT_CODEX_VOICE, defaultAgentDir, describeCallClose, describeCallEvent, describeCallFailure, registerCallLogging, resolveCallVoice, waitForCallEnd } from "../src/cli/codex-discord.mjs";
import { DISPOSITIONS } from "../src/core/log-safety.mjs";

const VOICE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(VOICE_ROOT, "src", "cli", "codex-discord.mjs");
const FAKE_APP_SERVER = join(VOICE_ROOT, "test", "support", "fake-codex-app-server.mjs");
const BODY = "body-session-1";
const GUILD = "guild-1";
const CHANNEL = "voice-channel-1";
const OWNER = "owner-1";
const CONFIRM = "confirm-channel-1";
const BOT = "bot-1";

function pcmFrame(value) {
  const pcm = Buffer.alloc(FRAME_BYTES);
  for (let index = 0; index < pcm.length; index += 2) pcm.writeInt16LE(value, index);
  return { pcm, sampleRate: 48_000, channels: 2, encoding: "s16le" };
}

function onceEvent(call, event, predicate = () => true) {
  return new Promise((resolveEvent) => {
    const off = call.on(event, (value) => {
      if (!predicate(value)) return;
      off();
      resolveEvent(value);
    });
  });
}

function onceEventWithin(call, event, timeoutMs, label) {
  return new Promise((resolveEvent, rejectEvent) => {
    const timer = setTimeout(() => {
      off();
      rejectEvent(new Error(`${label} was not observed within ${timeoutMs}ms`));
    }, timeoutMs);
    const off = call.on(event, (value) => {
      clearTimeout(timer);
      off();
      resolveEvent(value);
    });
  });
}

/**
 * Bounded turn-based wait for the offline harness: each turn is one macrotask. Every state here
 * is reached within a handful of turns, so a lost event fails the test at the cap instead of
 * polling forever; no real-time sleep is involved.
 */
async function waitFor(predicate, label, limit = 1_000) {
  for (let turn = 0; turn < limit; turn += 1) {
    if (predicate()) return;
    await new Promise(setImmediate);
  }
  if (predicate()) return;
  assert.fail(`timed out after ${limit} turns waiting for ${label}`);
}

function fakeDuplex() {
  const bus = new EventEmitter();
  const calls = { open: null, write: [], stop: [], detach: 0, close: 0 };
  const duplex = {
    session: { id: "discord-session-1" },
    on: (...args) => bus.on(...args),
    off: (...args) => bus.off(...args),
    writePcm48(args) {
      calls.write.push(args);
      return 1;
    },
    stopPlayback(gen) {
      calls.stop.push(gen);
      return true;
    },
    detachMedia() {
      calls.detach += 1;
      return true;
    },
    async close() {
      calls.close += 1;
    },
  };
  return { duplex, calls, emit: (...args) => bus.emit(...args) };
}

function fakeRtc({ waitForConnected, stats, withoutStats } = {}) {
  const bus = new EventEmitter();
  const calls = { createOffer: 0, setAnswer: [], waitForConnected: 0, stats: 0, flush: [], close: 0, sendEvent: [], sendAudio: [] };
  let closed = false;
  let generation = 1;
  const rtc = {
    ready: Promise.resolve({ sidecar: "ready" }),
    on: (...args) => bus.on(...args),
    off: (...args) => bus.off(...args),
    get generation() {
      return generation;
    },
    get closed() {
      return closed;
    },
    async createOffer() {
      calls.createOffer += 1;
      return { type: "offer", sdp: "offer-sdp" };
    },
    async setAnswer(answer) {
      calls.setAnswer.push(answer);
      return { accepted: true };
    },
    async waitForConnected(options) {
      calls.waitForConnected += 1;
      if (typeof waitForConnected === "function") return waitForConnected(options);
      return { state: "connected", channel: "open" };
    },
    stats(options) {
      calls.stats += 1;
      if (typeof stats === "function") return stats(options);
      return Promise.resolve({ packets: 0, channel: "open" });
    },
    async flushOutbound({ gen } = {}) {
      calls.flush.push(gen);
      generation = Math.max(generation, gen ?? generation + 1);
      return { gen: generation };
    },
    async sendEvent(event) {
      calls.sendEvent.push(event);
      return { ok: true };
    },
    sendAudio(pcm) {
      calls.sendAudio.push(Buffer.from(pcm));
    },
    async close() {
      calls.close += 1;
      closed = true;
      return { closed: true, code: "RTC_PEER_CLOSED" };
    },
  };
  if (withoutStats) delete rtc.stats;
  return { rtc, calls, emit: (...args) => bus.emit(...args) };
}

function createMemoryLog() {
  const lines = [];
  const fails = [];
  return {
    lines,
    fails,
    line(message) { lines.push(message); },
    fail(message) { fails.push(message); },
  };
}

function fakeAppServer({ guard, guardAbsent = false, startRealtime, backingGuardState, backingGuardStateAbsent = false } = {}) {
  const bus = new EventEmitter();
  const calls = {
    start: 0, startThread: 0, startRealtime: 0, close: 0, confirmBackingGuard: 0, backingGuardState: 0,
    params: null, threadOptions: null, stages: [], lastStageSnapshot: null,
  };
  const gateStages = ["start-ack", "started", "sdp-answer", "peer", "data-channel"];
  const openedAt = Date.UTC(2026, 10, 28, 0, 0, 0);
  const stageRecords = [];
  const emitStage = (stage, onStage = null) => {
    if (stageRecords.some((record) => record.stage === stage)) return false;
    const sequence = stageRecords.length + 1;
    const record = {
      stage,
      at: new Date(openedAt + sequence * 1_000).toISOString(),
      elapsedMs: sequence * 1_000,
      sincePreviousMs: 1_000,
    };
    stageRecords.push(record);
    const received = new Set(stageRecords.map((row) => row.stage).filter((name) => gateStages.includes(name)));
    const pending = gateStages.filter((name) => !received.has(name));
    const snapshot = {
      threadId: "thread-1",
      label: "thread/realtime/start",
      state: pending.length === 0 ? "open" : "pending",
      timeoutMs: 45_000,
      openedAt: new Date(openedAt).toISOString(),
      now: record.at,
      elapsedMs: sequence * 1_000,
      lastCompletedStage: stage,
      pendingStage: pending[0] ?? null,
      pendingStages: pending,
      pendingElapsedMs: sequence * 1_000,
      stages: stageRecords.map((row) => ({ ...row })),
      error: null,
    };
    calls.stages.push(stage);
    calls.lastStageSnapshot = snapshot;
    bus.emit("realtime-stage", { stage, snapshot });
    onStage?.({ stage, snapshot });
    return snapshot;
  };
  const app = {
    closed: false,
    on: (...args) => bus.on(...args),
    off: (...args) => bus.off(...args),
    async start() {
      calls.start += 1;
      return { userAgent: "codex/0.160.0" };
    },
    async startThread(options) {
      calls.startThread += 1;
      calls.threadOptions = options;
      return { threadId: "thread-1" };
    },
    async startRealtime(options) {
      calls.startRealtime += 1;
      calls.params = options;
      if (typeof startRealtime === "function") {
        return startRealtime(options, { app, calls, emitStage, gateStages, openedAt, emit: (...args) => bus.emit(...args) });
      }
      emitStage("start-rpc-sent", options.onStage);
      emitStage("start-ack", options.onStage);
      emitStage("started", options.onStage);
      emitStage("sdp-answer", options.onStage);
      const reportStage = (marker) => {
        const stage = marker === "peer-connected" || marker === "ice-connected"
          ? "peer"
          : marker === "data-channel-open" || marker === "oai-events-open"
            ? "data-channel"
            : marker;
        return emitStage(stage, options.onStage) !== false;
      };
      const ready = await options.mediaReady("answer-sdp", reportStage);
      if (ready !== true) {
        // The new broker gate settles open only on a successful mediaReady; stage markers
        // alone never open the call.
        const last = calls.lastStageSnapshot;
        const failedSnapshot = {
          ...last,
          state: "failed",
          error: { code: "LIVE_START_FAILED", message: "WebRTC peer or oai-events data channel did not open" },
        };
        calls.lastStageSnapshot = failedSnapshot;
        bus.emit("realtime-stage", { stage: "failed", snapshot: failedSnapshot });
        options.onStage?.({ stage: "failed", snapshot: failedSnapshot });
        throw new LiveError("LIVE_START_FAILED", "WebRTC peer or oai-events data channel did not open", {
          stageSnapshot: failedSnapshot,
          lastCompletedStage: failedSnapshot.lastCompletedStage ?? null,
          pendingStage: failedSnapshot.pendingStage ?? null,
          pendingStages: failedSnapshot.pendingStages ?? [],
          stages: failedSnapshot.stages,
        });
      }
      return {
        answerSdp: "answer-sdp",
        threadId: "thread-1",
        realtimeSessionId: "rt-1",
        stageSnapshot: calls.lastStageSnapshot,
      };
    },
    realtimeStageSnapshot() {
      return calls.lastStageSnapshot;
    },
    async confirmBackingGuard() {
      calls.confirmBackingGuard += 1;
      if (typeof guard === "function") return guard();
      return { threadId: "thread-1", turnId: "backing-turn-1", status: "interrupted", items: 0 };
    },
    backingGuardState() {
      calls.backingGuardState += 1;
      if (typeof backingGuardState === "function") return backingGuardState();
      return { armed: true, unsafe: false, unsettled: false };
    },
    async close() {
      calls.close += 1;
      app.closed = true;
      bus.emit("closed");
    },
  };
  if (guardAbsent === true) delete app.confirmBackingGuard;
  if (backingGuardStateAbsent === true) delete app.backingGuardState;
  return { app, calls, emit: (...args) => bus.emit(...args) };
}

function fakeHandoff({ result = { disposition: "delivered", clientMessageId: "voice-msg-1" }, order = null, snapshot = null, terminalReplay = true } = {}) {
  const calls = {
    options: null,
    created: [],
    writes: 0,
    close: 0,
    bargeIn: 0,
    cancel: 0,
    steer: 0,
    settleUnsafe: 0,
    settleUnsafeArgs: null,
    statuses: [],
    utterances: [],
    seen: new Map(),
  };
  const queue = [];
  let current = null;
  let draining = false;
  let closed = false;

  const pushOrder = (value) => {
    if (Array.isArray(order)) order.push(value);
  };

  function emitStatus(entry, disposition, extra = {}) {
    const payload = {
      disposition,
      callEpoch: entry.context.callEpoch,
      delegationItemId: entry.created.delegationItemId,
      queueDepth: queue.filter((item) => !item.settled).length + (current === null || current.settled ? 0 : 1),
      position: queue.indexOf(entry),
      ...extra,
    };
    calls.statuses.push(payload);
    calls.options?.onStatus?.(payload);
  }

  function settle(entry, value) {
    if (entry.settled) return;
    entry.settled = true;
    entry.state = "terminal";
    entry.resolve(value);
  }

  function closedResult(entry) {
    return {
      disposition: "closed",
      callEpoch: entry.context.callEpoch,
      delegationItemId: entry.created.delegationItemId,
      speech_delivered: false,
    };
  }

  async function runJob(entry) {
    current = entry;
    if (closed || entry.settled) {
      settle(entry, closedResult(entry));
      current = null;
      return;
    }
    entry.state = "guard_wait";
    if (typeof calls.options.beforeBodyWrite === "function") {
      try {
        await calls.options.beforeBodyWrite({
          callEpoch: entry.context.callEpoch,
          delegationItemId: entry.created.delegationItemId,
          bodySession: entry.context.bodySession,
          text: entry.created.text,
          record: {
            callEpoch: entry.context.callEpoch,
            delegationItemId: entry.created.delegationItemId,
            bodySession: entry.context.bodySession,
            state: entry.state,
            settled: false,
          },
        });
      } catch (error) {
        if (!entry.settled) {
          const code = typeof error?.code === "string" && error.code !== "" ? error.code : "HANDOFF_GUARD_REFUSED";
          emitStatus(entry, "guard_refused", { code });
          settle(entry, {
            disposition: "guard_refused",
            code,
            message: error?.message ?? String(error),
            callEpoch: entry.context.callEpoch,
            delegationItemId: entry.created.delegationItemId,
            speech_delivered: false,
          });
          calls.options.onGuardRefused?.({
            record: {
              callEpoch: entry.context.callEpoch,
              delegationItemId: entry.created.delegationItemId,
              bodySession: entry.context.bodySession,
              state: "settled",
              settled: true,
            },
            error,
          });
        }
        current = null;
        return;
      }
    }
    if (closed || entry.settled) {
      settle(entry, closedResult(entry));
      current = null;
      return;
    }
    calls.writes += 1;
    pushOrder("body-write");
    entry.state = "running";
    emitStatus(entry, "running");
    let value;
    try {
      const produced = typeof result === "function" ? result(entry.created, entry.context) : result;
      value = await produced;
    } catch (error) {
      value = {
        disposition: "error",
        code: typeof error?.code === "string" && error.code !== "" ? error.code : "HANDOFF_INTERNAL_ERROR",
        message: error?.message ?? String(error),
        callEpoch: entry.context.callEpoch,
        delegationItemId: entry.created.delegationItemId,
      };
    }
    if (!entry.settled) {
      value = { callEpoch: entry.context.callEpoch, delegationItemId: entry.created.delegationItemId, ...value };
      emitStatus(entry, value?.disposition === "delivered" || value?.disposition === "no_speech" ? "completed" : (value?.disposition ?? "failed"));
      settle(entry, value);
    }
    current = null;
  }

  function drain() {
    if (draining) return;
    draining = true;
    void (async () => {
      while (!closed && queue.length > 0) {
        const entry = queue.shift();
        if (entry.settled) continue;
        await runJob(entry);
      }
      draining = false;
    })();
  }

  const factory = (options) => {
    calls.options = options;
    const api = {
      delegationCreated(created, context) {
        calls.created.push({ created, context });
        const prior = calls.seen.get(created.delegationItemId);
        if (terminalReplay && prior !== undefined && prior.settled) {
          return Promise.resolve({
            disposition: "duplicate_ignored",
            reusedTerminal: true,
            speech_delivered: false,
            callEpoch: context.callEpoch,
            delegationItemId: created.delegationItemId,
          });
        }
        let resolveEntry;
        const promise = new Promise((resolvePromise) => {
          resolveEntry = resolvePromise;
        });
        const entry = { created, context, state: "accepted", settled: false, resolve: resolveEntry, promise };
        calls.seen.set(created.delegationItemId, entry);
        queue.push(entry);
        emitStatus(entry, current === null && queue.length === 1 ? "accepted" : "queued");
        drain();
        return promise;
      },
      noteOwnerUtterance(payload) {
        calls.utterances.push(payload);
      },
      noteBargeIn() {
        calls.bargeIn += 1;
        return { disposition: "barge_in_no_cancel", cancelled: false };
      },
      async steer() {
        calls.steer += 1;
        return { disposition: "steer_refused" };
      },
      async cancel() {
        calls.cancel += 1;
        return { disposition: "cancel_refused" };
      },
      close() {
        calls.close += 1;
        pushOrder("handoff.close");
        closed = true;
        for (const entry of [current, ...queue]) {
          if (entry === null || entry === undefined) continue;
          settle(entry, closedResult(entry));
        }
        queue.length = 0;
      },
      async settleUnsafe({ code = "HANDOFF_UNSAFE", reason } = {}) {
        calls.settleUnsafe += 1;
        calls.settleUnsafeArgs = { code, ...(reason === undefined ? {} : { reason }) };
        pushOrder("handoff.settleUnsafe");
        const active = [current, ...queue].filter((entry) => entry !== null && entry !== undefined && !entry.settled);
        const guardEntry = active.find((entry) => entry.state === "guard_wait");
        for (const entry of active) {
          if (entry === guardEntry) {
            settle(entry, {
              disposition: "guard_refused",
              code,
              ...(reason === undefined ? {} : { reason }),
              callEpoch: entry.context.callEpoch,
              delegationItemId: entry.created.delegationItemId,
              speech_delivered: false,
            });
            emitStatus(entry, "guard_refused", reason === undefined ? {} : { reason });
          } else {
            settle(entry, closedResult(entry));
          }
        }
        queue.length = 0;
      },
      snapshot() {
        const pending = queue.filter((entry) => !entry.settled);
        return {
          queueDepth: snapshot?.queueDepth ?? pending.length,
          activeJob: snapshot?.activeJob ?? (current === null ? null : {
            callEpoch: current.context.callEpoch,
            delegationItemId: current.created.delegationItemId,
            bodySession: current.context.bodySession,
            state: current.state,
          }),
          statuses: {},
          lastStatus: calls.statuses.at(-1) ?? null,
          settleUnsafe: (input) => api.settleUnsafe(input),
        };
      },
    };
    return api;
  };
  return { factory, calls };
}

function harness(overrides = {}) {
  const order = overrides.order ?? [];
  const log = overrides.log ?? createMemoryLog();
  const duplex = fakeDuplex();
  const rtc = fakeRtc({
    waitForConnected: overrides.rtcWaitForConnected,
    stats: overrides.rtcStats,
    withoutStats: overrides.rtcWithoutStats,
  });
  const app = fakeAppServer({
    guard: overrides.guard,
    guardAbsent: overrides.guardAbsent,
    startRealtime: overrides.startRealtime,
    backingGuardState: overrides.backingGuardState,
    backingGuardStateAbsent: overrides.backingGuardStateAbsent,
  });
  const handoff = fakeHandoff({ ...(overrides.handoff ?? {}), order });
  const calls = { stack: 0, run: 0, tone: 0, notice: 0 };
  const connectBody = async () => ({ client: {}, socket: {}, generation: Symbol("body") });
  const expectedSteerBuild = () => "body-build-1";
  const confirmation = {
    channel: { channelId: CONFIRM, parentId: null, guildId: GUILD, isDMBased: false },
    ownerId: OWNER,
    botId: BOT,
    wait: async () => null,
  };
  const call = createCodexDiscordCall({
    call: {
      bodySession: BODY,
      guildId: GUILD,
      channelId: CHANNEL,
      ownerId: OWNER,
      confirmChannelId: CONFIRM,
      voice: "marin",
      codexAgentModel: "gpt-5.1-codex",
    },
    adapters: {
      openDuplex: async (target) => {
        duplex.calls.open = target;
        return duplex.duplex;
      },
      createAppServer: () => app.app,
      createRtcClient: () => rtc.rtc,
      handoffFactory: handoff.factory,
      connectBody,
      expectedSteerBuild,
      confirmation,
      createStack: async () => {
        calls.stack += 1;
        return {};
      },
      runLocalPipeline: async () => {
        calls.run += 1;
        return { status: "OK", code: null, playback: { playbackDurationMs: 1_200 } };
      },
      playTestTone: async () => {
        calls.tone += 1;
      },
      postNotice: async () => {
        calls.notice += 1;
      },
      replyWavPath: join(VOICE_ROOT, "e2e", "out", "test-reply.wav"),
      ...overrides.adapters,
    },
    fallback: { voiceDir: VOICE_ROOT, env: {} },
    log,
    timeouts: overrides.timeouts ?? { closeMs: 1_000, stateMs: 2_000, readyMs: 2_000 },
  });
  return { call, duplex, rtc, app, handoff, calls, order, log, connectBody, expectedSteerBuild, confirmation };
}

function withControlledTimers(run) {
  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;
  const registered = [];
  const cleared = [];
  const order = [];
  const waiters = [];
  globalThis.setInterval = (callback, ms) => {
    const token = { callback, ms, unref() {} };
    registered.push(token);
    order.push({ event: "register", token });
    while (waiters.length > 0) waiters.shift()(token);
    return token;
  };
  globalThis.clearInterval = (token) => {
    cleared.push(token);
    order.push({ event: "clear", token });
  };
  const nextRegistration = (timeoutMs) => new Promise((resolve, reject) => {
    if (registered.length > 0) {
      resolve(registered[registered.length - 1]);
      return;
    }
    const timer = setTimeout(() => {
      reject(new Error("mediaReady never registered a stats poller"));
    }, timeoutMs);
    waiters.push((token) => {
      clearTimeout(timer);
      resolve(token);
    });
  });
  return Promise.resolve()
    .then(() => run({ registered, cleared, order, nextRegistration }))
    .finally(() => {
      globalThis.setInterval = originalSetInterval;
      globalThis.clearInterval = originalClearInterval;
    });
}

describe("Korean realtime call lifecycle", () => {
  it("moves ADMIT -> LIVE_STARTING -> LIVE and injects the Korean prompts", async () => {
    const h = harness();
    assert.equal(h.call.state, "ADMIT");
    const states = [];
    h.call.on("state", (event) => states.push(event.to));
    const summary = await h.call.start();
    assert.equal(summary.state, "LIVE");
    assert.deepEqual(states, ["LIVE_STARTING", "LIVE"]);
    assert.equal(h.duplex.calls.open.daveEncryption, true);
    assert.equal(h.duplex.calls.open.guildId, GUILD);
    assert.equal(h.duplex.calls.open.channelId, CHANNEL);
    assert.equal(h.duplex.calls.open.ownerId, OWNER);
    assert.equal(h.app.calls.start, 1);
    assert.equal(h.app.calls.startThread, 1);
    assert.deepEqual(h.app.calls.threadOptions, { model: "gpt-5.1-codex" });
    assert.equal(h.rtc.calls.createOffer, 1);
    const params = h.app.calls.params;
    assert.equal(params.sdp, "offer-sdp");
    assert.equal(params.voice, "marin");
    assert.equal(params.model, "gpt-5.1-codex");
    assert.match(params.prompt, /LANGUAGE AND VOICE/);
    assert.match(params.prompt, /Speak Korean only/);
    assert.match(params.prompt, /VOICE DELEGATION POLICY/);
    assert.match(params.prompt, /delegation only for real work/i);
    assert.match(params.prompt, /1 to 3 short Korean sentences/);
    assert.match(params.prompt, /no file paths/);
    assert.match(params.realtimeStartInstructions, /_AGENT_INSTR_SKIP/);
    assert.equal(h.rtc.calls.setAnswer[0].sdp, "answer-sdp");
    assert.equal(h.rtc.calls.waitForConnected, 1);
    assert.equal(h.calls.run, 0);
    assert.equal(h.call.snapshot().live.threadId, "thread-1");
    assert.equal(h.call.snapshot().live.realtimeSessionId, "rt-1");
  });

  it("logs the realtime stage sequence with timestamps during a normal open", async () => {
    const h = harness();
    const summary = await h.call.start();
    assert.equal(summary.state, "LIVE");
    const stageLines = h.log.lines.filter((message) => message.startsWith("realtime-stage "));
    const stages = stageLines.map((message) => /stage=([^ ]+)/u.exec(message)?.[1]);
    assert.deepEqual(stages, ["start-rpc-sent", "start-ack", "started", "sdp-answer", "peer", "data-channel"]);
    for (const message of stageLines) {
      assert.match(message, /at=\d{4}-\d{2}-\d{2}T[\d:.]+Z/u);
      assert.match(message, /elapsedMs=\d+/u);
      assert.match(message, /last=\S+/u);
      assert.match(message, /pending=\S+/u);
    }
    assert.deepEqual(h.app.calls.stages, ["start-rpc-sent", "start-ack", "started", "sdp-answer", "peer", "data-channel"]);
  });

  it("writes the last completed stage and teardown to ops log and stopReason on an SDP timeout", async () => {
    const teardown = {
      stopAttempted: true,
      stopAcknowledged: true,
      appServerClosed: true,
      childExited: true,
      cwdRemoved: true,
    };
    const h = harness({
      startRealtime: async (options, fake) => {
        fake.emitStage("start-rpc-sent", options.onStage);
        fake.emitStage("start-ack", options.onStage);
        fake.emitStage("started", options.onStage);
        const failedSnapshot = {
          ...fake.calls.lastStageSnapshot,
          state: "failed",
          now: new Date(fake.openedAt + 45_000).toISOString(),
          elapsedMs: 45_000,
          lastCompletedStage: "started",
          pendingStage: "sdp-answer",
          pendingStages: ["sdp-answer", "peer", "data-channel"],
          pendingElapsedMs: 45_000,
          error: { code: "LIVE_TIMEOUT", message: "gate did not open within 45000ms" },
        };
        fake.calls.lastStageSnapshot = failedSnapshot;
        fake.emit("realtime-stage", { stage: "failed", snapshot: failedSnapshot });
        options.onStage?.({ stage: "failed", snapshot: failedSnapshot });
        throw new LiveError(
          "LIVE_TIMEOUT",
          "thread/realtime/start: gate did not open within 45000ms; last completed stage=started (elapsed 3000ms); pending stage=sdp-answer; stages=start-rpc-sent@1000ms, start-ack@2000ms, started@3000ms; teardown=stop:acked,child:exited,cwd:removed",
          {
            stageSnapshot: failedSnapshot,
            lastCompletedStage: "started",
            lastCompletedElapsedMs: 3_000,
            pendingStage: "sdp-answer",
            pendingStages: ["sdp-answer", "peer", "data-channel"],
            stages: failedSnapshot.stages,
            teardown,
          },
        );
      },
    });
    const summary = await h.call.start();
    assert.equal(summary.state, "CLOSED");
    assert.equal(summary.code, "LIVE_TIMEOUT");
    assert.equal(summary.stopReason.code, "LIVE_TIMEOUT");
    assert.equal(summary.stopReason.detail.lastCompletedStage, "started");
    assert.equal(summary.stopReason.detail.pendingStage, "sdp-answer");
    assert.deepEqual(summary.stopReason.detail.pendingStages, ["sdp-answer", "peer", "data-channel"]);
    assert.deepEqual(summary.stopReason.detail.teardown, teardown);
    assert.ok(summary.stopReason.detail.stageSnapshot.stages.length >= 3);
    assert.ok(summary.stopReason.detail.stageSnapshot.stages.every((row) => Number.isFinite(row.elapsedMs)));

    const failureLine = h.log.fails.find((message) => message.startsWith("realtime-stage-failure: "));
    assert.ok(failureLine, "ops log has the realtime-stage-failure line");
    const failure = JSON.parse(failureLine.slice("realtime-stage-failure: ".length));
    assert.equal(failure.context, "start-failure");
    assert.equal(failure.code, "LIVE_TIMEOUT");
    assert.equal(failure.detail.lastCompletedStage, "started");
    assert.equal(failure.detail.pendingStage, "sdp-answer");
    assert.deepEqual(failure.detail.teardown, teardown);
    assert.ok(failure.detail.stageSnapshot.stages.some((row) => row.stage === "started"));
    assert.equal(h.calls.stack, 0);
    assert.equal(h.calls.run, 0);
  });

  it("stays LIVE_STARTING and never marks peer while waitForConnected is pending", async () => {
    const teardown = {
      stopAttempted: true,
      stopAcknowledged: true,
      appServerClosed: true,
      childExited: true,
      cwdRemoved: true,
    };
    const reported = [];
    let enterWait;
    const entered = new Promise((resolve) => {
      enterWait = resolve;
    });
    let failGate;
    const h = harness({
      rtcWaitForConnected: (options) => {
        enterWait(options);
        return new Promise(() => {});
      },
      startRealtime: async (options, fake) => {
        fake.emitStage("start-rpc-sent", options.onStage);
        fake.emitStage("start-ack", options.onStage);
        fake.emitStage("started", options.onStage);
        fake.emitStage("sdp-answer", options.onStage);
        const media = Promise.resolve(options.mediaReady("answer-sdp", (marker) => {
          reported.push(marker);
          return true;
        }));
        media.catch(() => {}); // mediaReady stays pending until the peer/channel confirmation
        return new Promise((_resolve, reject) => {
          failGate = () => {
            const last = fake.calls.lastStageSnapshot;
            const failedSnapshot = {
              ...last,
              state: "failed",
              now: new Date(fake.openedAt + 45_000).toISOString(),
              elapsedMs: 45_000,
              error: { code: "LIVE_TIMEOUT", message: "gate did not open: mediaReady is still pending" },
            };
            fake.calls.lastStageSnapshot = failedSnapshot;
            fake.emit("realtime-stage", { stage: "failed", snapshot: failedSnapshot });
            options.onStage?.({ stage: "failed", snapshot: failedSnapshot });
            reject(new LiveError(
              "LIVE_TIMEOUT",
              `thread/realtime/start: gate did not open; last completed stage=${failedSnapshot.lastCompletedStage}; pending stage=${failedSnapshot.pendingStage}; teardown=stop:acked,child:exited,cwd:removed`,
              {
                stageSnapshot: failedSnapshot,
                lastCompletedStage: failedSnapshot.lastCompletedStage,
                pendingStage: failedSnapshot.pendingStage,
                pendingStages: failedSnapshot.pendingStages,
                stages: failedSnapshot.stages,
                teardown,
              },
            ));
          };
        });
      },
    });
    const startPromise = h.call.start();
    await entered;
    assert.equal(h.call.state, "LIVE_STARTING");
    assert.equal(h.app.calls.lastStageSnapshot.lastCompletedStage, "sdp-answer");
    assert.equal(h.app.calls.lastStageSnapshot.pendingStage, "peer");
    assert.deepEqual(h.app.calls.lastStageSnapshot.pendingStages, ["peer", "data-channel"]);
    assert.deepEqual(reported, [], "no peer/data-channel marker before waitForConnected resolves");
    failGate();
    const summary = await startPromise;
    assert.equal(summary.state, "CLOSED");
    assert.equal(summary.code, "LIVE_TIMEOUT");
    assert.equal(h.rtc.calls.setAnswer.length, 1);
    assert.equal(h.rtc.calls.waitForConnected, 1);
    assert.notEqual(summary.stopReason.detail.lastCompletedStage, "peer");
    assert.equal(summary.stopReason.detail.lastCompletedStage, "sdp-answer");
    assert.equal(summary.stopReason.detail.pendingStage, "peer");
    assert.deepEqual(summary.stopReason.detail.pendingStages, ["peer", "data-channel"]);
    assert.deepEqual(summary.stopReason.detail.teardown, teardown);
    const stageNames = h.log.lines
      .filter((message) => message.startsWith("realtime-stage "))
      .map((message) => /stage=([^ ]+)/u.exec(message)?.[1]);
    assert.deepEqual(stageNames, ["start-rpc-sent", "start-ack", "started", "sdp-answer", "failed"]);
    assert.ok(!stageNames.includes("peer"));
  });

  it("polls rtc.stats on a 400 ms timer while mediaReady waits and clears that handle on open", async () => {
    await withControlledTimers(async ({ registered, cleared, order, nextRegistration }) => {
      let resolveConnected;
      const connected = new Promise((resolve) => {
        resolveConnected = resolve;
      });
      let statsSeen = 0;
      const h = harness({
        rtcStats: () => {
          statsSeen += 1;
          if (statsSeen === 1) throw new Error("sync stats failure must not fail the call");
          return Promise.resolve({ packets: statsSeen });
        },
        rtcWaitForConnected: () => connected,
      });
      const startPromise = h.call.start();
      const timer = await nextRegistration(2_000);
      assert.equal(timer.ms, 400);
      assert.deepEqual(registered, [timer], "exactly one 400 ms poller is registered");
      for (let i = 0; i < 3; i += 1) timer.callback();
      await Promise.resolve();
      assert.equal(h.rtc.calls.stats, 3, "the registered poller did not reach rtc.stats");
      assert.equal(cleared.length, 0, "the poller was cleared before the channel opened");
      resolveConnected({ state: "connected", channel: "open" });
      const summary = await startPromise;
      assert.equal(summary.state, "LIVE");
      assert.equal(cleared.length, 1, "the stats poller was not cleared when the channel opened");
      assert.equal(cleared[0], timer, "a different handle was cleared than the one registered");
      assert.deepEqual(order.map((row) => row.event), ["register", "clear"]);
      assert.equal(order[1].token, timer);
    });
  });

  it("clears the registered stats poller handle when waitForConnected fails", async () => {
    await withControlledTimers(async ({ registered, cleared }) => {
      const h = harness({
        rtcWaitForConnected: async () => {
          throw new LiveError("RTC_PEER_CLOSED", "sidecar closed while waiting for the channel");
        },
      });
      const summary = await h.call.start();
      assert.equal(summary.state, "CLOSED");
      assert.equal(summary.code, "CALL_LIVE_START_FAILED");
      assert.equal(h.rtc.calls.waitForConnected, 1);
      assert.equal(registered.length, 1, "mediaReady registered no poller to clear");
      assert.equal(registered[0].ms, 400);
      assert.equal(cleared.length, 1, "mediaReady did not clear its stats poller on failure");
      assert.equal(cleared[0], registered[0], "a different handle was cleared than the one registered");
    });
  });

  it("never registers a stats poller when the rtc client exposes no stats function", async () => {
    await withControlledTimers(async ({ registered }) => {
      const h = harness({ rtcWithoutStats: true });
      const summary = await h.call.start();
      assert.equal(summary.state, "LIVE");
      assert.equal(typeof h.rtc.rtc.stats, "undefined");
      assert.equal(registered.length, 0, "a stats poller was registered without rtc.stats");
    });
  });

  it("does not open when mediaReady resolves false and surfaces the gate's typed failure", async () => {
    const h = harness({ rtcWaitForConnected: async () => ({ state: "connected", channel: "connecting" }) });
    const summary = await h.call.start();
    assert.equal(summary.state, "CLOSED");
    assert.equal(summary.code, "LIVE_START_FAILED");
    assert.equal(summary.stopReason.detail.lastCompletedStage, "sdp-answer");
    assert.equal(summary.stopReason.detail.pendingStage, "peer");
    assert.ok(summary.stopReason.detail.stageSnapshot.stages.some((row) => row.stage === "sdp-answer"));
    assert.equal(h.handoff.calls.created.length, 0);
    assert.equal(h.calls.stack, 0);
    assert.equal(h.calls.run, 0);
  });

  it("uses a 45 s ready budget", () => {
    assert.equal(DEFAULT_READY_TIMEOUT_MS, 45_000);
  });

  it("cuts only the matching playback generation on barge-in and never cancels body work", async () => {
    const h = harness();
    await h.call.start();
    h.rtc.emit("event", { kind: "turn.created", turnId: "turn-1" });
    h.rtc.emit("frame", pcmFrame(0));
    assert.equal(h.duplex.calls.write.length, 1);
    assert.equal(h.duplex.calls.write[0].gen, 1);
    assert.equal(h.duplex.calls.write[0].epoch.length > 0, true);

    const cut = new Promise((resolveCut) => {
      const off = h.call.on("barge-in", (event) => {
        off();
        resolveCut(event);
      });
    });
    const loud = pcmFrame(12_000);
    h.duplex.emit("frames", [loud]);
    const result = await cut;
    assert.equal(result.cut, true);
    assert.equal(result.gen, 1);
    assert.equal(result.flushed, true);
    assert.deepEqual(h.duplex.calls.stop, [1]);
    assert.deepEqual(h.rtc.calls.flush, [2]);
    assert.equal(h.handoff.calls.bargeIn, 1);
    assert.equal(h.handoff.calls.cancel, 0);
    assert.deepEqual(h.rtc.calls.sendEvent, []);
    assert.equal(h.rtc.calls.sendAudio.length, 1);
    assert.ok(h.rtc.calls.sendAudio[0].equals(loud.pcm));
    assert.equal(h.call.state, "LIVE");

    h.rtc.emit("event", { kind: "turn.created", turnId: "turn-2" });
    h.rtc.emit("frame", pcmFrame(0));
    const current = h.call.snapshot().playback.activeGen;
    const stale = await h.call.bargeIn({ gen: 1 });
    assert.equal(stale.cut, false);
    assert.equal(stale.reason, "stale_generation");
    assert.deepEqual(h.duplex.calls.stop, [1]);
    const fresh = await h.call.bargeIn({ gen: current });
    assert.equal(fresh.cut, true);
    assert.equal(fresh.flushGen, current + 1);
    assert.deepEqual(h.duplex.calls.stop, [1, current]);
    assert.deepEqual(h.rtc.calls.flush, [2, current + 1]);
  });

  it("routes one delegation through the injected handoff, then cleans every lane up", async () => {
    const h = harness();
    await h.call.start();
    const settled = new Promise((resolveResult) => {
      const off = h.call.on("delegation-result", (result) => {
        off();
        resolveResult(result);
      });
    });
    h.rtc.emit("event", {
      kind: "delegation.created",
      delegationItemId: "delegation-1",
      text: "저장소 상태를 확인해 줘",
    });
    const result = await settled;
    assert.equal(result.disposition, "delivered");
    assert.equal(h.app.calls.confirmBackingGuard, 1);
    assert.equal(h.call.snapshot().stats.backingSettlements, 1);
    assert.equal(h.call.snapshot().stats.backingGuardRefusals, 0);
    assert.equal(h.handoff.calls.created.length, 1);
    assert.deepEqual(h.handoff.calls.created[0].context, { callEpoch: 1, bodySession: BODY });
    const delivered = h.call.snapshot();
    assert.deepEqual(delivered.stats.submittedClientMessageIds, ["voice-msg-1"]);
    assert.equal(delivered.stats.resubmissions, 0);

    h.rtc.emit("event", {
      kind: "delegation.created",
      delegationItemId: "delegation-1",
      text: "저장소 상태를 확인해 줘",
    });
    assert.equal(h.handoff.calls.created.length, 1);
    assert.equal(h.call.snapshot().stats.duplicatesIgnored, 1);
    assert.equal(h.app.calls.confirmBackingGuard, 1);

    assert.equal(h.handoff.calls.options.connectBody, h.connectBody);
    assert.equal(h.handoff.calls.options.expectedSteerBuild, h.expectedSteerBuild);
    assert.equal(h.handoff.calls.options.confirmation, h.confirmation);
    const appendEvent = {
      type: "delegation.context.append",
      delegation_item_id: "delegation-1",
      channel: "speakable",
      content: [{ type: "input_text", text: "완료했어" }],
    };
    await h.handoff.calls.options.appendSpeakable(appendEvent);
    assert.deepEqual(h.rtc.calls.sendEvent, [appendEvent]);

    const notice = new Promise((resolveNotice) => {
      const off = h.call.on("notice", (value) => {
        off();
        resolveNotice(value);
      });
    });
    h.handoff.calls.options.onNotice({ kind: "soft_pending", say: "아직 본체가 작업 중이야" });
    const soft = await notice;
    assert.equal(soft.kind, "soft_pending");
    assert.equal(soft.say, "아직 본체가 작업 중이야");

    const summary = await h.call.stop();
    assert.equal(summary.state, "CLOSED");
    assert.equal(h.handoff.calls.close, 1);
    assert.equal(h.rtc.calls.close, 1);
    assert.equal(h.app.calls.close, 1);
    assert.equal(h.duplex.calls.close, 1);
    assert.equal(h.calls.run, 0);
  });

  it("holds the body when the backing guard rejects a tool item with LIVE_UNSAFE", async () => {
    const h = harness({
      guard: async () => {
        throw new LiveError("LIVE_UNSAFE", "backing thread started commandExecution; the voice thread must never execute tools", {
          itemType: "commandExecution",
        });
      },
    });
    await h.call.start();
    const closed = h.call.waitForState("CLOSED");
    const refusal = onceEvent(h.call, "delegation-result");
    h.rtc.emit("event", {
      kind: "delegation.created",
      delegationItemId: "delegation-tool",
      text: "도구를 실행해 줘",
    });
    const result = await refusal;
    const summary = await closed;
    assert.equal(result.disposition, "guard_refused");
    assert.equal(result.code, "LIVE_UNSAFE");
    assert.equal(summary.state, "CLOSED");
    assert.equal(summary.code, "LIVE_UNSAFE");
    assert.equal(h.app.calls.confirmBackingGuard, 1);
    assert.equal(h.handoff.calls.created.length, 1, "the job reached the handoff");
    assert.equal(h.handoff.calls.writes, 0, "no body write after a guard refusal");
    assert.equal(h.calls.stack, 0);
    assert.equal(h.calls.run, 0);
    assert.equal(h.duplex.calls.detach, 0);
    assert.equal(h.call.snapshot().stats.backingGuardRefusals, 1);
  });

  it("fails closed when the app-server has no confirmBackingGuard", async () => {
    const h = harness({ guardAbsent: true });
    await h.call.start();
    const closed = h.call.waitForState("CLOSED");
    const refusal = onceEvent(h.call, "delegation-result");
    h.rtc.emit("event", {
      kind: "delegation.created",
      delegationItemId: "delegation-no-guard",
      text: "상태 확인",
    });
    const result = await refusal;
    const summary = await closed;
    assert.equal(result.disposition, "guard_refused");
    assert.equal(result.code, "LIVE_UNSAFE");
    assert.equal(summary.state, "CLOSED");
    assert.equal(summary.code, "LIVE_UNSAFE");
    assert.equal(h.handoff.calls.created.length, 1, "the job reached the handoff");
    assert.equal(h.handoff.calls.writes, 0, "no body write without the guard method");
    assert.equal(h.calls.stack, 0);
    assert.equal(h.calls.run, 0);
    assert.equal(h.duplex.calls.detach, 0);
    assert.equal(h.call.snapshot().stats.backingGuardFailClosed, 1);
  });

  it("observes a rejected close on the realtime-error path and ends CLOSED with the typed error", async () => {
    const h = harness();
    await h.call.start();
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      h.call.on("closed", () => {
        throw new Error("closed listener boom");
      });
      const closed = h.call.waitForState("CLOSED");
      const closeError = onceEventWithin(h.call, "close-error", 1_000, "close-error");
      h.app.emit("realtime-error", {
        error: new LiveError("LIVE_UNSAFE", "backing thread requested commandExecution"),
      });
      const [summary, observed] = await Promise.all([closed, closeError]);
      assert.equal(summary.state, "CLOSED");
      assert.equal(summary.code, "LIVE_UNSAFE");
      assert.match(observed.message, /closed listener boom/u);
      assert.equal(observed.code, "CALL_LIVE_START_FAILED");
      assert.equal(h.calls.stack, 0);
      assert.equal(h.calls.run, 0);
      await new Promise(setImmediate);
      await new Promise(setImmediate);
      assert.deepEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("releases exactly one body write only after the interrupted settlement resolves", async () => {
    const order = [];
    let releaseGuard;
    const gate = new Promise((resolveGate) => {
      releaseGuard = resolveGate;
    });
    const h = harness({
      order,
      guard: async () => {
        await gate;
        order.push("settlement");
        return { threadId: "thread-1", turnId: "backing-turn-ordered", status: "interrupted", items: 0 };
      },
    });
    await h.call.start();
    const settled = onceEvent(h.call, "delegation-result");
    h.rtc.emit("event", {
      kind: "delegation.created",
      delegationItemId: "delegation-ordered",
      text: "상태 확인",
    });
    await new Promise(setImmediate);
    assert.equal(h.app.calls.confirmBackingGuard, 1);
    assert.equal(h.handoff.calls.writes, 0, "no body write before the settlement");
    assert.deepEqual(order, []);
    releaseGuard();
    const result = await settled;
    assert.equal(result.disposition, "delivered");
    assert.equal(h.handoff.calls.writes, 1, "exactly one body write");
    assert.deepEqual(order, ["settlement", "body-write"]);
    assert.equal(h.call.snapshot().stats.backingSettlements, 1);
    await h.call.stop();
  });

  it("refuses a guard timeout with LIVE_UNSAFE, never a LIVE_TIMEOUT-only release", async () => {
    const h = harness({
      guard: async () => {
        throw new LiveError(
          "LIVE_UNSAFE",
          "no backing turn settled interrupted within 2000ms; the voice thread's execution-free state is unproven",
        );
      },
    });
    await h.call.start();
    const closed = h.call.waitForState("CLOSED");
    const refusal = onceEvent(h.call, "delegation-result");
    h.rtc.emit("event", {
      kind: "delegation.created",
      delegationItemId: "delegation-timeout",
      text: "상태 확인",
    });
    const result = await refusal;
    const summary = await closed;
    assert.equal(result.disposition, "guard_refused");
    assert.equal(result.code, "LIVE_UNSAFE");
    assert.equal(summary.code, "LIVE_UNSAFE");
    assert.notEqual(summary.code, "LIVE_TIMEOUT");
    assert.equal(h.handoff.calls.writes, 0);
    assert.equal(h.calls.stack, 0);
    assert.equal(h.calls.run, 0);
    assert.equal(h.duplex.calls.detach, 0);
  });

  it("reuses a settled interrupted backing turn for a follow-up delegation without closing", async () => {
    // The broker's guard returns its last settlement when no new backing turn started; the
    // live r5 call died here because reuse was misread as a second write proof.
    const h = harness({
      guard: async () => ({
        threadId: "thread-1",
        turnId: "backing-turn-shared",
        status: "interrupted",
        items: 0,
        reused: true,
      }),
    });
    await h.call.start();
    const first = onceEvent(h.call, "delegation-result");
    h.rtc.emit("event", { kind: "delegation.created", delegationItemId: "delegation-a", text: "첫 작업" });
    assert.equal((await first).disposition, "delivered");
    const second = onceEvent(h.call, "delegation-result");
    h.rtc.emit("event", { kind: "delegation.created", delegationItemId: "delegation-b", text: "두 번째 작업" });
    assert.equal((await second).disposition, "delivered");
    assert.equal(h.call.state, "LIVE", "a reused settled backing turn must not end the call");
    assert.equal(h.handoff.calls.writes, 2);
    const stats = h.call.snapshot().stats;
    assert.equal(stats.backingSettlements, 1);
    assert.equal(stats.backingSettlementReuses, 1);
    assert.equal(stats.backingGuardRefusals, 0);
    assert.equal(h.app.calls.confirmBackingGuard, 2);
  });

  it("keeps an unknown RTC failure code and text out of the captured ops log", async () => {
    const h = harness();
    await h.call.start();
    const closed = h.call.waitForState("CLOSED");
    const token = "Zx9Qm2Lp7Vt4Rw8Ns1Kd6Hf3Gb5Jc0Ya";
    const error = Object.assign(new Error(`createOffer failed with ${token}`), { code: "ZZZ_UNKNOWN_CODE_1" });
    h.app.emit("realtime-error", { error });
    const summary = await closed;
    assert.equal(summary.state, "CLOSED");
    const everything = [...h.log.lines, ...h.log.fails].join("\n");
    assert.doesNotMatch(everything, /ZZZ_UNKNOWN_CODE_1/u, `unknown code reached the log:\n${everything}`);
    assert.doesNotMatch(everything, /Zx9Qm2Lp/u, `failure text reached the log:\n${everything}`);
    assert.match(everything, /code=(?:CALL_INTERNAL|none)/u, "the failure line keeps a typed code");
  });

  it("sanitizes nested stage diagnostics so no free-form text reaches the log", async () => {
    const { safeDetail } = await import("../src/core/log-safety.mjs");
    const token = "Zx9Qm2Lp7Vt4Rw8Ns1Kd6Hf3Gb5Jc0Ya";
    const sanitized = safeDetail({
      lastCompletedStage: "started",
      pendingStage: token,
      pendingStages: ["peer", token],
      teardown: { stopAttempted: true, childExited: false },
      error: { code: "ZZZ_UNKNOWN_CODE_1", message: `upstream said ${token}` },
      stageSnapshot: { stages: [{ stage: "started", at: "2026-11-28T00:00:00Z", elapsedMs: 5, detail: { raw: token } }] },
      arbitrary: token,
    });
    const text = JSON.stringify(sanitized);
    assert.doesNotMatch(text, /Zx9Qm2Lp|ZZZ_UNKNOWN_CODE_1/u, `free-form text survived: ${text}`);
    assert.equal(sanitized.lastCompletedStage, "started");
    assert.equal(sanitized.pendingStage, "unknown");
    assert.deepEqual(sanitized.pendingStages, ["peer"]);
    assert.deepEqual(sanitized.teardown, { stopAttempted: true, childExited: false });
    const teardownOnly = safeDetail({ teardown: { REVIEW_SENTINEL: true, stopAttempted: true, childExited: "text" } });
    assert.deepEqual(teardownOnly, { teardown: { stopAttempted: true } }, "unknown teardown keys are dropped");
    assert.equal(sanitized.error.code, "none");
    assert.match(sanitized.error.message, /^length=\d+$/u);
    assert.equal(sanitized.stageSnapshot.stages[0].stage, "started");
    assert.equal(sanitized.stageSnapshot.stages[0].elapsedMs, 5);
    assert.equal("arbitrary" in sanitized, false, "unknown keys are dropped");
    // Unknown primitive keys are dropped too: membership is checked before the value type.
    assert.equal("count" in safeDetail({ count: 7, flag: true, stage: "started" }), false);
    assert.deepEqual(safeDetail({ count: 7, flag: true, stage: "started" }), { stage: "started" });
    // The depth limit truncates to a constant instead of returning the raw subtree.
    let deep = { message: `token ${token}` };
    for (let i = 0; i < 8; i += 1) deep = { error: deep };
    assert.doesNotMatch(JSON.stringify(safeDetail(deep)), /Zx9Qm2Lp/u);
    assert.equal(JSON.stringify(safeDetail(deep)).includes("null"), true, "the depth limit yields a constant");
  });

  it("records the delegated error code in the snapshot", async () => {
    const h = harness({
      handoff: {
        result: () => {
          const error = new Error("body write refused");
          error.code = "HANDOFF_WRITE_FAILED";
          throw error;
        },
      },
    });
    await h.call.start();
    const result = onceEvent(h.call, "delegation-result");
    h.rtc.emit("event", { kind: "delegation.created", delegationItemId: "delegation-err", text: "작업" });
    const event = await result;
    assert.equal(event.disposition, "error");
    assert.equal(event.code, "HANDOFF_WRITE_FAILED");
    const record = h.call.snapshot().delegated.find((row) => row.key.endsWith(":delegation-err"));
    assert.equal(record.disposition, "error");
    assert.equal(record.code, "HANDOFF_WRITE_FAILED", "the snapshot must carry the delegated error code");
  });

  it("accepts a fresh backing turn for the next delegation", async () => {
    let n = 0;
    const h = harness({
      guard: async () => {
        n += 1;
        return { threadId: "thread-1", turnId: `backing-turn-${n}`, status: "interrupted", items: 0, reused: false };
      },
    });
    await h.call.start();
    for (const id of ["delegation-a", "delegation-b"]) {
      const result = onceEvent(h.call, "delegation-result");
      h.rtc.emit("event", { kind: "delegation.created", delegationItemId: id, text: id });
      assert.equal((await result).disposition, "delivered");
    }
    const stats = h.call.snapshot().stats;
    assert.equal(stats.backingSettlements, 2);
    assert.equal(stats.backingSettlementReuses, 0);
    assert.equal(h.call.state, "LIVE");
  });

  it("refuses a settlement reported fresh twice under one turn id", async () => {
    const h = harness({
      guard: async () => ({ threadId: "thread-1", turnId: "backing-turn-shared", status: "interrupted", items: 0, reused: false }),
    });
    await h.call.start();
    const first = onceEvent(h.call, "delegation-result");
    h.rtc.emit("event", { kind: "delegation.created", delegationItemId: "delegation-a", text: "첫 작업" });
    assert.equal((await first).disposition, "delivered");
    const closed = h.call.waitForState("CLOSED");
    const second = onceEvent(h.call, "delegation-result");
    h.rtc.emit("event", { kind: "delegation.created", delegationItemId: "delegation-b", text: "두 번째 작업" });
    const refusal = await second;
    const summary = await closed;
    assert.equal(refusal.disposition, "guard_refused");
    assert.equal(refusal.code, "LIVE_UNSAFE");
    assert.equal(summary.code, "LIVE_UNSAFE");
    assert.equal(h.handoff.calls.writes, 1);
  });

  it("moves the backing guard into each job's beforeBodyWrite and wires status/screen options", async () => {
    let turn = 0;
    const h = harness({
      guard: async () => {
        turn += 1;
        return { threadId: "thread-1", turnId: `backing-turn-${turn}`, status: "interrupted", items: 0, reused: false };
      },
    });
    await h.call.start();
    const options = h.handoff.calls.options;
    assert.equal(typeof options.beforeBodyWrite, "function");
    assert.equal(typeof options.onGuardRefused, "function");
    assert.equal(typeof options.onStatus, "function");
    assert.equal(typeof options.settlementProbe, "function");
    assert.equal(options.screenAvailable, false);
    const statuses = [];
    const opsLines = [];
    registerCallLogging(h.call, { line: (message) => opsLines.push(message), fail: () => {}, close: () => {} });
    h.call.on("delegation-status", (status) => statuses.push(status));
    const first = onceEvent(h.call, "delegation-result", (result) => result.delegationItemId === "delegation-1");
    h.rtc.emit("event", { kind: "delegation.created", delegationItemId: "delegation-1", text: "첫 작업" });
    const second = onceEvent(h.call, "delegation-result", (result) => result.delegationItemId === "delegation-2");
    h.rtc.emit("event", { kind: "delegation.created", delegationItemId: "delegation-2", text: "두 번째 작업" });
    const firstResult = await first;
    const secondResult = await second;
    assert.equal(firstResult.disposition, "delivered");
    assert.equal(secondResult.disposition, "delivered");
    assert.equal(h.handoff.calls.writes, 2, "one body write per job");
    assert.equal(h.app.calls.confirmBackingGuard, 2, "the guard runs per job, not at intake");
    assert.equal(h.handoff.calls.steer, 0);
    assert.equal(h.handoff.calls.cancel, 0);
    for (const disposition of ["accepted", "queued", "running", "completed"]) {
      assert.ok(statuses.some((status) => status.disposition === disposition), `missing ${disposition}: ${statuses.map((status) => status.disposition).join(",")}`);
    }
    for (const id of ["delegation-1", "delegation-2"]) {
      const dispositions = statuses.filter((status) => status.delegationItemId === id).map((status) => status.disposition);
      assert.equal(dispositions.at(-1), "completed", `${id} did not finish with the lifecycle status`);
      assert.equal(dispositions.includes("delivered"), false, `${id} forwarded the result disposition as its terminal status`);
    }
    const statusLines = opsLines.filter((line) => line.startsWith("call: delegation-status "));
    assert.equal(statusLines.filter((line) => line.startsWith("call: delegation-status disposition=completed ")).length, 2, `missing the completed ops-log lines: ${statusLines.join(" | ")}`);
    assert.equal(statusLines.some((line) => line.includes("disposition=delivered")), false, `the result disposition leaked into delegation-status: ${statusLines.join(" | ")}`);
    assert.ok(opsLines.includes("call: delegation-result disposition=delivered code=none"), `delegation-result lost the delivered disposition: ${opsLines.join(" | ")}`);
    const stats = h.call.snapshot().stats;
    assert.equal(stats.statuses.completed, 2);
    assert.equal(stats.statuses.delivered, undefined);
    assert.equal(stats.statuses.queued, 1);
    assert.equal(stats.completions, 2);
    assert.equal(stats.deliveries, 0, "the shared fixture result carries no speech_delivered proof");
    await h.call.stop();
  });

  it("mirrors the handoff progress status into the ops log of a long-running job", async () => {
    let release;
    const runningJob = new Promise((resolveJob) => { release = resolveJob; });
    const h = harness({
      handoff: {
        result: () => runningJob.then(() => ({ disposition: "delivered", clientMessageId: "voice-msg-progress", speech_delivered: true })),
      },
    });
    await h.call.start();
    const opsLines = [];
    registerCallLogging(h.call, { line: (message) => opsLines.push(message), fail: () => {}, close: () => {} });
    const running = onceEvent(h.call, "delegation-status", (status) => status.disposition === "running");
    const result = onceEvent(h.call, "delegation-result", (value) => value.delegationItemId === "delegation-progress");
    h.rtc.emit("event", { kind: "delegation.created", delegationItemId: "delegation-progress", text: "긴 작업" });
    await running;
    assert.equal(opsLines.filter((line) => line.includes("disposition=progress")).length, 0, "no progress line before the handoff reports it");
    // The handoff calls this same callback once at its 120 s soft notice while the job still runs.
    h.handoff.calls.options.onStatus({ disposition: "progress", callEpoch: 1, delegationItemId: "delegation-progress", queueDepth: 1, position: 0 });
    const progressLines = opsLines.filter((line) => line.startsWith("call: delegation-status disposition=progress "));
    assert.equal(progressLines.length, 1, `the progress status was not logged: ${opsLines.join(" | ")}`);
    assert.equal(progressLines[0], "call: delegation-status disposition=progress queue=1 position=0");
    assert.equal(h.call.snapshot().stats.statuses.progress, 1, "the call counted the progress status once");
    release();
    assert.equal((await result).disposition, "delivered");
    assert.equal(opsLines.filter((line) => line.startsWith("call: delegation-status disposition=progress ")).length, 1, "the progress line is not repeated after completion");
    await h.call.stop();
  });

  it("serializes the guard lane and refuses the same turn id reported fresh twice", async () => {
    let active = 0;
    let maxActive = 0;
    let release;
    const gate = new Promise((resolveGate) => { release = resolveGate; });
    const h = harness({
      guard: async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await gate;
        active -= 1;
        return { threadId: "thread-1", turnId: "backing-turn-shared", status: "interrupted", items: 0, reused: false };
      },
    });
    await h.call.start();
    const hook = h.handoff.calls.options.beforeBodyWrite;
    const first = hook({ callEpoch: 1, delegationItemId: "lane-a", bodySession: BODY, text: "첫 작업" });
    const second = hook({ callEpoch: 1, delegationItemId: "lane-b", bodySession: BODY, text: "둘째 작업" });
    await new Promise(setImmediate);
    assert.equal(h.app.calls.confirmBackingGuard, 1, "the lane started the second confirm before the first settled");
    release();
    const [firstOutcome, secondOutcome] = await Promise.allSettled([first, second]);
    assert.equal(firstOutcome.status, "fulfilled");
    assert.equal(firstOutcome.value, true);
    assert.equal(secondOutcome.status, "rejected");
    assert.equal(secondOutcome.reason.code, "LIVE_UNSAFE");
    assert.equal(maxActive, 1, "two confirmations overlapped on the lane");
    assert.equal(h.app.calls.confirmBackingGuard, 2);
    await h.call.stop();
  });

  it("settles the current job guard_refused and queued jobs closed after accepted/queued", async () => {
    let rejectGuard;
    const guardGate = new Promise((_resolve, reject) => { rejectGuard = reject; });
    const h = harness({ guard: () => guardGate });
    await h.call.start();
    const statuses = [];
    h.call.on("delegation-status", (status) => statuses.push(status.disposition));
    const results = [];
    h.call.on("delegation-result", (result) => results.push(result));
    h.rtc.emit("event", { kind: "delegation.created", delegationItemId: "g-1", text: "첫 작업" });
    h.rtc.emit("event", { kind: "delegation.created", delegationItemId: "g-2", text: "둘째 작업" });
    await new Promise(setImmediate);
    assert.equal(h.handoff.calls.created.length, 2);
    assert.deepEqual(statuses, ["accepted", "queued"], "both receipts are spoken before the guard fails");
    const closed = h.call.waitForState("CLOSED");
    rejectGuard(new LiveError("LIVE_UNSAFE", "backing turn executed a tool"));
    const summary = await closed;
    await new Promise(setImmediate);
    assert.equal(summary.code, "LIVE_UNSAFE");
    assert.equal(h.handoff.calls.writes, 0, "no prompt after the guard refusal");
    assert.equal(results.length, 2);
    assert.equal(results[0].disposition, "guard_refused");
    assert.equal(results[0].code, "LIVE_UNSAFE");
    assert.equal(results[1].disposition, "closed");
    assert.equal(statuses.filter((disposition) => disposition === "guard_refused").length, 1);
    assert.equal(h.call.snapshot().stats.backingGuardRefusals, 1);
    const appended = h.rtc.calls.sendEvent.length;
    assert.throws(
      () => h.handoff.calls.options.appendSpeakable({
        type: "delegation.context.append",
        delegation_item_id: "g-2",
        channel: "speakable",
        content: [{ type: "input_text", text: "늦은 상태" }],
      }),
      (failure) => failure.code === "CALL_STATE",
      "a late append after close must be a typed CALL_STATE refusal",
    );
    assert.equal(h.rtc.calls.sendEvent.length, appended, "no append frame reached the lane after close");
    await h.call.stop();
  });

  it("settles the handoff unsafe before closeInternal tears it down", async () => {
    let rejectGuard;
    const guardGate = new Promise((_resolve, reject) => { rejectGuard = reject; });
    const order = [];
    const h = harness({ guard: () => guardGate, order });
    await h.call.start();
    const results = [];
    h.call.on("delegation-result", (result) => results.push(result));
    h.rtc.emit("event", { kind: "delegation.created", delegationItemId: "u-1", text: "첫 작업" });
    h.rtc.emit("event", { kind: "delegation.created", delegationItemId: "u-2", text: "둘째 작업" });
    await new Promise(setImmediate);
    assert.equal(h.handoff.calls.created.length, 2);
    const closed = h.call.waitForState("CLOSED");
    h.app.emit("unsafe", new LiveError("LIVE_UNSAFE", "backing thread requested commandExecution"));
    const summary = await closed;
    await new Promise(setImmediate);
    assert.equal(summary.code, "LIVE_UNSAFE");
    assert.equal(h.handoff.calls.settleUnsafe, 1);
    assert.deepEqual(h.handoff.calls.settleUnsafeArgs, { code: "LIVE_UNSAFE", reason: "LIVE_UNSAFE: backing thread requested commandExecution" });
    assert.ok(order.indexOf("handoff.settleUnsafe") >= 0, "the unsafe handler did not settle the handoff");
    assert.ok(order.indexOf("handoff.settleUnsafe") < order.indexOf("handoff.close"), "handoff.close ran before settleUnsafe");
    assert.equal(h.handoff.calls.writes, 0);
    assert.equal(h.handoff.calls.statuses.filter((status) => status.disposition === "guard_refused").length, 1);
    const dispositions = results.map((result) => result.disposition).sort();
    assert.deepEqual(dispositions, ["closed", "guard_refused"]);
    assert.equal(results.find((result) => result.disposition === "guard_refused").code, "LIVE_UNSAFE");
    rejectGuard(new Error("guard resolved after the unsafe close"));
    await new Promise(setImmediate);
    assert.equal(h.handoff.calls.settleUnsafe, 1, "the unsafe settlement ran twice");
    await h.call.stop();
  });

  it("refuses appendSpeakable unless the lane is open and LIVE", async () => {
    const h = harness();
    await h.call.start();
    const frame = {
      type: "delegation.context.append",
      delegation_item_id: "delegation-1",
      channel: "speakable",
      content: [{ type: "input_text", text: "알겠어, 맡아둘게." }],
    };
    assert.deepEqual(await h.handoff.calls.options.appendSpeakable(frame), { ok: true });
    assert.deepEqual(h.rtc.calls.sendEvent, [frame]);
    await h.call.stop();
    assert.throws(() => h.handoff.calls.options.appendSpeakable(frame), (error) => error.code === "CALL_STATE");
    assert.equal(h.rtc.calls.sendEvent.length, 1, "a closed lane received an append frame");
  });

  it("forwards every frame of a multi-frame barge-in batch and cuts once", async () => {
    const h = harness();
    await h.call.start();
    h.rtc.emit("event", { kind: "turn.created", turnId: "turn-1" });
    h.rtc.emit("frame", pcmFrame(0));
    const cut = onceEvent(h.call, "barge-in");
    const batch = [pcmFrame(12_000), pcmFrame(12_000), pcmFrame(12_000)];
    h.duplex.emit("frames", batch);
    const result = await cut;
    assert.equal(result.cut, true);
    assert.equal(result.gen, 1);
    assert.deepEqual(h.duplex.calls.stop, [1], "the playback cut ran more than once");
    assert.deepEqual(h.rtc.calls.flush, [2]);
    assert.equal(h.handoff.calls.bargeIn, 1, "the audit noteBargeIn was not exactly one");
    assert.equal(h.handoff.calls.steer, 0);
    assert.equal(h.handoff.calls.cancel, 0);
    assert.equal(h.rtc.calls.sendAudio.length, 3, "frames after the cut were dropped");
    for (const frame of batch) {
      assert.ok(h.rtc.calls.sendAudio.some((sent) => sent.equals(frame.pcm)), "a batched owner frame never reached the lane");
    }
    await h.call.stop();
  });

  it("uses the injected clock for utterance timestamps and handoff timers", async () => {
    const fakeClock = { now: () => 4_242, setTimeout, clearTimeout };
    const h = harness({ adapters: { clock: fakeClock } });
    await h.call.start();
    assert.equal(h.handoff.calls.options.clock, fakeClock);
    h.rtc.emit("event", { kind: "input_transcript.added", text: "빌드해" });
    assert.deepEqual(h.handoff.calls.utterances, [{ text: "빌드해", callEpoch: 1, at: 4_242 }]);
    await h.call.stop();
  });

  it("defaults adapters.clock to the real clock", async () => {
    const h = harness();
    await h.call.start();
    const before = Date.now();
    const now = h.handoff.calls.options.clock.now();
    assert.ok(now >= before && now <= Date.now() + 50);
    assert.equal(typeof h.handoff.calls.options.clock.setTimeout, "function");
    assert.equal(typeof h.handoff.calls.options.clock.clearTimeout, "function");
    await h.call.stop();
  });

  it("reads the settlement probe conservatively from backingGuardState", async () => {
    const cases = [
      [{ armed: true, unsafe: false, unsettled: false }, { unsettledTurn: false }],
      [{ armed: true, unsafe: false, unsettled: true }, { unsettledTurn: true }],
      [{ armed: true, unsafe: true, unsettled: false }, { unsettledTurn: true }],
      [{ armed: false, unsafe: false, unsettled: false }, { unsettledTurn: true }],
      [{}, { unsettledTurn: true }],
      [null, { unsettledTurn: true }],
      [[], { unsettledTurn: true }],
    ];
    for (const [state, expected] of cases) {
      const h = harness({ backingGuardState: () => state });
      await h.call.start();
      assert.deepEqual(h.handoff.calls.options.settlementProbe(), expected, JSON.stringify(state));
      await h.call.stop();
    }
    const throwing = harness({ backingGuardState: () => { throw new Error("guard view unavailable"); } });
    await throwing.call.start();
    assert.deepEqual(throwing.handoff.calls.options.settlementProbe(), { unsettledTurn: true });
    await throwing.call.stop();
    const absent = harness({ backingGuardStateAbsent: true });
    await absent.call.start();
    assert.deepEqual(absent.handoff.calls.options.settlementProbe(), { unsettledTurn: true });
    await absent.call.stop();
  });

  it("fails a lost result at the finite wait cap instead of polling forever", async () => {
    await assert.rejects(
      waitFor(() => false, "a delegation-result that never arrives", 5),
      /timed out after 5 turns waiting for a delegation-result that never arrives/u,
    );
  });

  it("caps the call-side terminal map at 128 and ignores a pruned re-receipt", async () => {
    let turn = 0;
    const h = harness({
      guard: async () => {
        turn += 1;
        return { threadId: "thread-1", turnId: `backing-turn-${turn}`, status: "interrupted", items: 0, reused: false };
      },
    });
    await h.call.start();
    const results = [];
    h.call.on("delegation-result", (result) => results.push(result));
    for (let index = 0; index < 129; index += 1) {
      h.rtc.emit("event", { kind: "delegation.created", delegationItemId: `m-${index}`, text: `작업 ${index}` });
      await waitFor(() => results.length > index, `delegation-result for m-${index}`);
    }
    const snapshot = h.call.snapshot();
    assert.equal(snapshot.delegated.length, 128);
    assert.equal(snapshot.delegated.some((row) => row.key.endsWith(":m-0")), false, "the oldest terminal was not pruned");
    const appends = h.rtc.calls.sendEvent.length;
    const resultCount = results.length;
    const writes = h.handoff.calls.writes;
    const deliveries = snapshot.stats.deliveries;
    h.rtc.emit("event", { kind: "delegation.created", delegationItemId: "m-0", text: "작업 0" });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(results.length, resultCount, "a pruned terminal re-receipt logged delegation-result");
    assert.equal(h.handoff.calls.writes, writes, "a pruned terminal re-receipt wrote to the body");
    assert.equal(h.rtc.calls.sendEvent.length, appends, "a pruned terminal re-receipt appended speech");
    assert.equal(h.call.snapshot().stats.deliveries, deliveries);
    await h.call.stop();
  });

  it("accounts aliases, queue rejections, completions, and deliveries from terminal results", async () => {
    let turn = 0;
    const h = harness({
      guard: async () => {
        turn += 1;
        return { threadId: "thread-1", turnId: `backing-turn-${turn}`, status: "interrupted", items: 0, reused: false };
      },
      handoff: {
        result: (created) => {
          if (created.delegationItemId === "s-alias") {
            return { disposition: "duplicate_ignored", aliasedTo: "s-origin", tombstoneRecorded: true, speech_delivered: false };
          }
          if (created.delegationItemId === "s-full") {
            return { disposition: "queue_full", reason: "capacity", speech_delivered: true };
          }
          return { disposition: "delivered", clientMessageId: "voice-msg-1", speech_delivered: true };
        },
      },
    });
    await h.call.start();
    const events = [];
    h.call.on("delegation-result", (result) => events.push(result));
    for (const [id, text] of [["s-origin", "원래 작업"], ["s-alias", "같은 작업"], ["s-full", "가득 참"]]) {
      h.rtc.emit("event", { kind: "delegation.created", delegationItemId: id, text });
      await waitFor(() => events.some((event) => event.delegationItemId === id), `delegation-result for ${id}`);
    }
    const stats = h.call.snapshot().stats;
    assert.equal(stats.completions, 1);
    assert.equal(stats.aliases, 1);
    assert.equal(stats.queueRejections, 1);
    assert.equal(stats.deliveries, 2, "one origin delivery and one spoken queue_full refusal");
    assert.equal(stats.statuses.accepted, 3);
    const full = events.find((event) => event.delegationItemId === "s-full");
    assert.equal(full.reason, "capacity");
    assert.equal(full.speech_delivered, true);
    assert.equal(
      describeCallEvent("delegation-result", full),
      "delegation-result disposition=queue_full code=none reason=capacity speech=delivered",
    );
    await h.call.stop();
  });

  it("removes an untombstoned alias id so the re-receipt reaches the handoff", async () => {
    let turn = 0;
    const h = harness({
      guard: async () => {
        turn += 1;
        return { threadId: "thread-1", turnId: `backing-turn-${turn}`, status: "interrupted", items: 0, reused: false };
      },
      handoff: {
        terminalReplay: false,
        result: (created) => (created.delegationItemId === "alias-b"
          ? { disposition: "duplicate_ignored", aliasedTo: "alias-a", tombstoneRecorded: false, speech_delivered: false }
          : { disposition: "delivered", clientMessageId: "voice-msg-1", speech_delivered: true }),
      },
    });
    await h.call.start();
    const results = [];
    h.call.on("delegation-result", (result) => results.push(result));
    h.rtc.emit("event", { kind: "delegation.created", delegationItemId: "alias-a", text: "원래 작업" });
    await waitFor(() => results.some((result) => result.delegationItemId === "alias-a"), "delegation-result for alias-a");
    h.rtc.emit("event", { kind: "delegation.created", delegationItemId: "alias-b", text: "같은 작업" });
    await waitFor(() => results.some((result) => result.delegationItemId === "alias-b"), "delegation-result for alias-b");
    const keys = h.call.snapshot().delegated.map((row) => row.key);
    assert.ok(keys.some((key) => key.endsWith(":alias-a")));
    assert.equal(keys.some((key) => key.endsWith(":alias-b")), false, "an untombstoned alias stayed in the delegated map");
    const created = h.handoff.calls.created.length;
    h.rtc.emit("event", { kind: "delegation.created", delegationItemId: "alias-b", text: "같은 작업" });
    await new Promise(setImmediate);
    assert.equal(h.handoff.calls.created.length, created + 1, "the delegated map blocked the untombstoned re-receipt");
    await h.call.stop();
  });

  it("counts deliveries only when the completion speech actually reached the lane", async () => {
    const h = harness({
      handoff: {
        result: {
          disposition: "delivered",
          clientMessageId: "voice-msg-timeout",
          speech_delivered: false,
          speechError: "RTC_TIMEOUT",
        },
      },
    });
    await h.call.start();
    const result = onceEvent(h.call, "delegation-result");
    h.rtc.emit("event", { kind: "delegation.created", delegationItemId: "t-1", text: "작업" });
    const event = await result;
    assert.equal(event.disposition, "delivered", "the body result must not change");
    assert.equal(event.speech_delivered, false);
    assert.equal(event.speech_error, "RTC_TIMEOUT");
    assert.equal(
      describeCallEvent("delegation-result", event),
      "delegation-result disposition=delivered code=none speech=failed speech_code=RTC_TIMEOUT",
    );
    const snapshot = h.call.snapshot();
    assert.equal(snapshot.stats.deliveries, 0, "an RTC timeout counted as a delivered status");
    assert.equal(snapshot.stats.completions, 1);
    await h.call.stop();

    const delivered = harness({
      handoff: { result: { disposition: "delivered", clientMessageId: "voice-msg-ok", speech_delivered: true } },
    });
    await delivered.call.start();
    const spoken = onceEvent(delivered.call, "delegation-result");
    delivered.rtc.emit("event", { kind: "delegation.created", delegationItemId: "t-2", text: "작업" });
    await spoken;
    assert.equal(delivered.call.snapshot().stats.deliveries, 1);
    await delivered.call.stop();
  });

  it("includes the handoff queue depth and active job in the snapshot", async () => {
    const h = harness({
      handoff: { snapshot: { queueDepth: 3, activeJob: { delegationItemId: "active-1", state: "running" } } },
    });
    await h.call.start();
    const snapshot = h.call.snapshot();
    assert.equal(snapshot.queueDepth, 3);
    assert.deepEqual(snapshot.activeJob, { delegationItemId: "active-1", state: "running" });
    await h.call.stop();
  });

  it("writes only after the real app-server's interrupted empty-items settlement", { timeout: 30_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), "codex-live-call-real-"));
    mkdirSync(join(root, "codex-home"), { recursive: true });
    const app = new CodexAppServer({
      env: {
        ...process.env,
        TALK_CODEX_BINARY: FAKE_APP_SERVER,
        CODEX_HOME: join(root, "codex-home"),
        FAKE_CODEX_LOG: join(root, "fake-codex.jsonl"),
      },
      timeouts: { rpcMs: 4_000, sdpMs: 2_000, settlementMs: 2_000, interruptMs: 2_000, stopMs: 1_000, shutdownMs: 1_000 },
    });
    const h = harness({ adapters: { createAppServer: () => app } });
    try {
      assert.equal((await h.call.start()).state, "LIVE");
      assert.deepEqual(app.backingGuardState(), { armed: true, unsafe: false, unsettled: true });
      assert.deepEqual(h.handoff.calls.options.settlementProbe(), { unsettledTurn: true });
      const settled = onceEvent(h.call, "delegation-result");
      h.rtc.emit("event", { kind: "delegation.created", delegationItemId: "real-1", text: "상태 확인" });
      await new Promise(setImmediate);
      assert.equal(h.handoff.calls.writes, 0, "a body write happened before the backing settlement");
      app.guard.handle("turn/started", { threadId: app.threadId, turn: { id: "turn-B", items: [], status: "inProgress" } });
      assert.equal(h.handoff.calls.writes, 0, "token B's unresolved turn did not block the write");
      assert.equal(app.backingGuardState().unsettled, true);
      app.guard.handle("turn/completed", { threadId: app.threadId, turn: { id: "turn-B", status: "interrupted", items: [] } });
      const result = await settled;
      assert.equal(result.disposition, "delivered");
      assert.equal(h.handoff.calls.writes, 1);
      assert.deepEqual(app.backingGuardState(), { armed: true, unsafe: false, unsettled: false });
      assert.deepEqual(h.handoff.calls.options.settlementProbe(), { unsettledTurn: false });
    } finally {
      await h.call.stop().catch(() => {});
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails closed when the real guard sees a completion without an items array", { timeout: 30_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), "codex-live-call-real-"));
    mkdirSync(join(root, "codex-home"), { recursive: true });
    const app = new CodexAppServer({
      env: {
        ...process.env,
        TALK_CODEX_BINARY: FAKE_APP_SERVER,
        CODEX_HOME: join(root, "codex-home"),
        FAKE_CODEX_LOG: join(root, "fake-codex.jsonl"),
      },
      timeouts: { rpcMs: 4_000, sdpMs: 2_000, settlementMs: 2_000, interruptMs: 2_000, stopMs: 1_000, shutdownMs: 1_000 },
    });
    const h = harness({ adapters: { createAppServer: () => app } });
    try {
      assert.equal((await h.call.start()).state, "LIVE");
      const refusal = onceEvent(h.call, "delegation-result");
      const closed = h.call.waitForState("CLOSED");
      h.rtc.emit("event", { kind: "delegation.created", delegationItemId: "real-2", text: "상태 확인" });
      await new Promise(setImmediate);
      app.guard.handle("turn/started", { threadId: app.threadId, turn: { id: "turn-C", items: [], status: "inProgress" } });
      app.guard.handle("turn/completed", { threadId: app.threadId, turn: { id: "turn-C", status: "interrupted" } });
      const result = await refusal;
      const summary = await closed;
      assert.equal(result.disposition, "guard_refused");
      assert.equal(result.code, "LIVE_UNSAFE");
      assert.equal(summary.code, "LIVE_UNSAFE");
      assert.equal(h.handoff.calls.writes, 0, "a completion without items released the body write");
      assert.equal(app.backingGuardState().unsafe, true);
    } finally {
      await h.call.stop().catch(() => {});
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("Korean prompt text", () => {
  it("states Korean-only speech, direct small talk, real-work delegation, and a safe summary", () => {
    const prompt = buildRealtimePrompt();
    assert.match(prompt, /LANGUAGE AND VOICE/);
    assert.match(prompt, /Speak Korean only/);
    assert.match(prompt, /한국어로만 말하고/);
    assert.match(prompt, /natural conversational tone/);
    assert.match(prompt, /Greetings, small talk, backchannels/);
    assert.match(prompt, /Do not publish a delegation/);
    assert.match(prompt, /only for real work or a real lookup/);
    assert.match(prompt, /1 to 3 short Korean sentences/);
    assert.match(prompt, /1~3문장/);
    assert.match(prompt, /no markdown/);
    assert.match(prompt, /no file paths/);
    assert.match(prompt, /no secret values/);
    assert.ok(prompt.includes("응"));
  });

  it("ends the backing-thread instructions with the _AGENT_INSTR_SKIP marker", () => {
    const backing = buildBackingThreadInstructions();
    assert.ok(backing.trimEnd().endsWith(AGENT_INSTR_SKIP));
    assert.match(backing, /BACKING THREAD POLICY/);
    assert.match(backing, /no markdown/);
    assert.equal(AGENT_INSTR_SKIP, "_AGENT_INSTR_SKIP");
  });
});

describe("codex-discord CLI", () => {
  it("waits for the call end with no caller-side deadline", async () => {
    const h = harness({ timeouts: { closeMs: 1_000, stateMs: 60, readyMs: 2_000 } });
    await h.call.start();
    let settled = null;
    const pending = waitForCallEnd(h.call).then((value) => {
      settled = value;
      return value;
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(settled, null, "the unlimited wait rejected at the stateMs deadline");
    const stopped = await h.call.stop({ reason: "owner" });
    const final = await pending;
    assert.equal(final.state, "CLOSED");
    assert.equal(stopped.state, "CLOSED");
  });

  it("keeps unstructured fault text out of the default delegation and unsafe lines", () => {
    const call = new EventEmitter();
    const lines = [];
    const opsLog = { line: (message) => lines.push(message), fail: () => {}, close: () => {} };
    registerCallLogging(call, opsLog);
    const unstructured = "Zx9Qm2Lp7Vt4Rw8Ns1Kd6Hf3Gb5Jc0Ya arbitrary upstream text";
    call.emit("delegation-result", { disposition: "guard_refused", code: "LIVE_UNSAFE", message: unstructured });
    call.emit("unsafe", { code: "LIVE_UNSAFE", message: unstructured });
    assert.equal(lines.length, 2);
    assert.equal(lines[0], "call: delegation-result disposition=guard_refused code=LIVE_UNSAFE");
    assert.equal(lines[1], "call: unsafe code=LIVE_UNSAFE");
    for (const line of lines) {
      assert.doesNotMatch(line, /Zx9Qm2Lp/u, `unstructured fault text reached the default log: ${line}`);
      assert.doesNotMatch(line, /message=/u, `a message field reached the default log: ${line}`);
    }
  });

  it("drops arbitrary upstream tokens from the default identifier fields", () => {
    const call = new EventEmitter();
    const lines = [];
    const opsLog = { line: (message) => lines.push(message), fail: () => {}, close: () => {} };
    registerCallLogging(call, opsLog);
    const tokenish = "Zx9Qm2Lp7Vt4Rw8Ns1Kd6Hf3Gb5Jc0Ya";
    call.emit("delegation-result", { disposition: tokenish, code: "ZZZ_UNKNOWN_CODE_1" });
    call.emit("backing-turn-started", { turnId: tokenish });
    call.emit("backing-turn-completed", { turnId: "3f2504e0-4f89-11d3-9a0c-0305e82c3301", status: "interrupted", items: 0 });
    assert.equal(lines[0], "call: delegation-result disposition=unknown code=none");
    assert.match(lines[1], /^call: backing-turn started id=sha256:[0-9a-f]{8}$/u);
    assert.equal(lines[2], "call: backing-turn completed id=3f2504e0-4f89-11d3-9a0c-0305e82c3301 status=interrupted items=0");
    for (const line of lines) assert.doesNotMatch(line, /Zx9Qm2Lp|ZZZ_UNKNOWN_CODE_1/u, `arbitrary token reached the log: ${line}`);
  });

  it("logs transcript metadata only by default, so no spoken text can reach the ops log", () => {
    const call = new EventEmitter();
    const lines = [];
    const opsLog = { line: (message) => lines.push(message), fail: () => {}, close: () => {} };
    registerCallLogging(call, opsLog);
    call.emit("owner-transcript", { text: "내 키는 sk-SENTINEL1234567890abcdef 이야" });
    call.emit("output-transcript", { text: "token=SENTINEL-DISCORD-TOKEN-7d3a1c" });
    call.emit("turn", { gen: 4 });
    call.emit("playback-started", { gen: 5 });
    assert.equal(lines.length, 4, "every live-call event must reach the ops log");
    assert.match(lines[0], /^call: owner chars=\d+$/u);
    assert.match(lines[1], /^call: assistant chars=\d+$/u);
    assert.match(lines[2], /^call: turn gen=4$/u);
    assert.match(lines[3], /^call: playback gen=5$/u);
    for (const line of lines) {
      assert.doesNotMatch(line, /SENTINEL/u, `secret reached the ops log: ${line}`);
      assert.doesNotMatch(line, /text=/u, `transcript text reached the ops log: ${line}`);
    }
  });

  it("includes redacted transcript text only behind the explicit opt-in", () => {
    const call = new EventEmitter();
    const lines = [];
    const opsLog = { line: (message) => lines.push(message), fail: () => {}, close: () => {} };
    registerCallLogging(call, opsLog, { includeText: true });
    call.emit("owner-transcript", { text: "내 키는 sk-SENTINEL1234567890abcdef 이야" });
    call.emit("output-transcript", { text: "bot MTA5NjA4.SENTINEL.abcdefghijklmnopqrstuvwxyz0123456789" });
    assert.match(lines[0], /^call: owner text="내 키는 sk-\[REDACTED\] 이야"$/u);
    assert.match(lines[1], /^call: assistant text="bot \[REDACTED-TOKEN\]"$/u);
    for (const line of lines) assert.doesNotMatch(line, /SENTINEL/u, `secret reached the ops log: ${line}`);
  });

  it("registers all four live-call events and writes redacted lines to the ops log", () => {
    const call = new EventEmitter();
    const lines = [];
    const opsLog = { line: (message) => lines.push(message), fail: () => {}, close: () => {} };
    registerCallLogging(call, opsLog, { includeText: true });
    call.emit("owner-transcript", { text: "내 키는 sk-SENTINEL1234567890abcdef 이야" });
    call.emit("output-transcript", { text: "token=SENTINEL-DISCORD-TOKEN-7d3a1c" });
    call.emit("turn", { gen: 4 });
    call.emit("playback-started", { gen: 5 });
    assert.equal(lines.length, 4, "every live-call event must reach the ops log");
    assert.match(lines[0], /^call: owner text=/u);
    assert.match(lines[1], /^call: assistant text=/u);
    assert.match(lines[2], /^call: turn gen=4$/u);
    assert.match(lines[3], /^call: playback gen=5$/u);
    for (const line of lines) assert.doesNotMatch(line, /SENTINEL/u, `secret reached the ops log: ${line}`);
    assert.match(lines[0], /\[REDACTED/u);
    assert.match(lines[1], /\[REDACTED/u);
  });

  it("mirrors the four live-call events into the ops log without leaking secrets", () => {
    assert.deepEqual(CALL_LOG_EVENTS, [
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
    assert.equal(
      describeCallEvent("delegation-result", { disposition: "error", code: "LIVE_UNSAFE", message: "token=SENTINEL-X failed" }),
      "delegation-result disposition=error code=LIVE_UNSAFE",
    );
    assert.equal(
      describeCallEvent("delegation-result", { disposition: "error", code: "LIVE_UNSAFE", message: "token=SENTINEL-X failed" }, { includeText: true }),
      'delegation-result disposition=error code=LIVE_UNSAFE message="token=[REDACTED] failed"',
    );
    assert.equal(describeCallEvent("unsafe", { code: "LIVE_UNSAFE", message: "arbitrary RPC text" }), "unsafe code=LIVE_UNSAFE");
    assert.equal(
      describeCallEvent("backing-turn-completed", { turnId: "3f2504e0-4f89-11d3-9a0c-0305e82c3301", status: "interrupted", items: 0 }),
      "backing-turn completed id=3f2504e0-4f89-11d3-9a0c-0305e82c3301 status=interrupted items=0",
    );
    assert.equal(
      describeCallEvent("backing-turn-started", { turnId: "3f2504e0-4f89-11d3-9a0c-0305e82c3301" }),
      "backing-turn started id=3f2504e0-4f89-11d3-9a0c-0305e82c3301",
    );
    assert.equal(describeCallEvent("owner-transcript", { text: "  안녕하세요\n테스트  " }), "owner chars=13");
    assert.equal(describeCallEvent("output-transcript", { text: "네, 듣고 있어요" }), "assistant chars=9");
    assert.equal(describeCallEvent("turn", { gen: 3 }), "turn gen=3");
    assert.equal(describeCallEvent("playback-started", { gen: 2 }), "playback gen=2");
    assert.equal(describeCallEvent("turn", {}), "turn gen=?");
    const long = describeCallEvent("output-transcript", { text: "가".repeat(400) }, { includeText: true });
    assert.ok(long.length < 260, "transcript lines must be clipped");
    assert.ok(long.endsWith('..."'));
    assert.doesNotMatch(long, /Bearer\s|sk-[A-Za-z0-9]/);
  });

  it("redacts credential-shaped text in transcript log lines", () => {
    const cases = [
      "my key is sk-SENTINEL1234567890abcdef",
      "Authorization: Bearer SENTINEL.TOKEN.VALUE-1234567890",
      "bot MTA5NjA4.SENTINEL.abcdefghijklmnopqrstuvwxyz0123456789",
      "token=SENTINEL-DISCORD-TOKEN-7d3a1c",
      "api_key: SENTINEL-OPENAI-KEY-9c1f2b",
      "password=SENTINEL-PASSWORD-42",
    ];
    for (const text of cases) {
      const line = describeCallEvent("owner-transcript", { text }, { includeText: true });
      assert.doesNotMatch(line, /SENTINEL/u, `credential leaked: ${line}`);
      assert.match(line, /\[REDACTED/, `no redaction marker: ${line}`);
    }
    const normal = describeCallEvent("output-transcript", { text: "네, 준비됐습니다. 무슨 일 도와드릴까요?" }, { includeText: true });
    assert.equal(normal, 'assistant text="네, 준비됐습니다. 무슨 일 도와드릴까요?"');
  });

  it("falls back to a fixed event name for an unknown event", () => {
    assert.equal(describeCallEvent("totally-unknown-event", { text: "x" }), "event");
    assert.equal(describeCallEvent("owner-transcript", { text: "x" }), "owner chars=1");
  });

  it("formats allowlisted dispositions, delegation-status queue bounds, speech outcome, and queue_full reasons", () => {
    const addedDispositions = [
      "accepted", "queued", "running", "progress", "completed", "failed",
      "body_busy", "body_wait", "body_paused", "queue_full", "handoff_busy",
      "ask_again", "turn_error", "outcome_unknown", "input_refused", "no_speech",
      "session_busy", "held_draft", "turn_conflict", "held", "connect_failed",
    ];
    for (const disposition of addedDispositions) {
      assert.ok(DISPOSITIONS.has(disposition), `DISPOSITIONS missing ${disposition}`);
      assert.equal(
        describeCallEvent("delegation-status", { disposition, queueDepth: 1, position: 2 }),
        `delegation-status disposition=${disposition} queue=1 position=2`,
      );
      assert.equal(
        describeCallEvent("delegation-result", { disposition }),
        `delegation-result disposition=${disposition} code=none`,
      );
    }

    const statusCases = [
      {
        name: "queued happy path",
        payload: { disposition: "queued", queueDepth: 2, position: 3 },
        expected: "delegation-status disposition=queued queue=2 position=3",
      },
      {
        name: "bounds 0 and 8 accepted",
        payload: { disposition: "accepted", queueDepth: 0, position: 8 },
        expected: "delegation-status disposition=accepted queue=0 position=8",
      },
      {
        name: "trailing-space disposition and out-of-range queue bounds",
        payload: { disposition: "body_busy ", queueDepth: 9, position: -1 },
        expected: "delegation-status disposition=unknown queue=? position=?",
      },
      {
        name: "non-integer and string bounds rejected",
        payload: { disposition: "body_wait", queueDepth: "2", position: 1.5 },
        expected: "delegation-status disposition=body_wait queue=? position=?",
      },
      {
        name: "free-text say and message suppressed even with includeText",
        payload: { disposition: "session_busy", queueDepth: 1, position: 1, say: "secret say", message: "secret msg" },
        options: { includeText: true },
        expected: "delegation-status disposition=session_busy queue=1 position=1",
      },
    ];
    for (const tc of statusCases) {
      assert.equal(describeCallEvent("delegation-status", tc.payload, tc.options), tc.expected, tc.name);
    }

    const resultCases = [
      {
        name: "body_busy with allowlisted code",
        payload: { disposition: "body_busy", code: "BODY_BUSY" },
        expected: "delegation-result disposition=body_busy code=BODY_BUSY",
      },
      {
        name: "queue_full with speech_delivered true",
        payload: { disposition: "queue_full", code: "QUEUE_FULL", speech_delivered: true },
        expected: "delegation-result disposition=queue_full code=none speech=delivered",
      },
      {
        name: "queue_full with speech_delivered false and allowlisted speech_error",
        payload: { disposition: "queue_full", code: "QUEUE_FULL", speech_delivered: false, speech_error: "RTC_TIMEOUT" },
        expected: "delegation-result disposition=queue_full code=none speech=failed speech_code=RTC_TIMEOUT",
      },
      {
        name: "out-of-list speech_error suppressed",
        payload: { disposition: "queue_full", code: "QUEUE_FULL", speech_delivered: false, speech_error: "boom text" },
        expected: "delegation-result disposition=queue_full code=none speech=failed",
      },
      {
        name: "non-boolean speech_delivered and non-string speech_error ignored",
        payload: { disposition: "queue_full", speech_delivered: "true", speech_error: 42 },
        expected: "delegation-result disposition=queue_full code=none",
      },
      {
        name: "queue_full capacity reason",
        payload: { disposition: "queue_full", reason: "capacity" },
        expected: "delegation-result disposition=queue_full code=none reason=capacity",
      },
      {
        name: "queue_full tombstone_saturated reason",
        payload: { disposition: "queue_full", reason: "tombstone_saturated" },
        expected: "delegation-result disposition=queue_full code=none reason=tombstone_saturated",
      },
      {
        name: "queue_full out-of-list reason suppressed",
        payload: { disposition: "queue_full", reason: "wait longer please" },
        expected: "delegation-result disposition=queue_full code=none",
      },
      {
        name: "reason suppressed on non-queue_full dispositions",
        payload: { disposition: "body_busy", code: "BODY_BUSY", reason: "capacity" },
        expected: "delegation-result disposition=body_busy code=BODY_BUSY",
      },
    ];
    for (const tc of resultCases) {
      assert.equal(describeCallEvent("delegation-result", tc.payload), tc.expected, tc.name);
    }

    assert.notEqual(
      describeCallEvent("delegation-result", { disposition: "queue_full", reason: "capacity" }),
      describeCallEvent("delegation-result", { disposition: "queue_full", reason: "tombstone_saturated" }),
    );
    assert.notEqual(
      describeCallEvent("delegation-result", { disposition: "queue_full", code: "QUEUE_FULL", speech_delivered: true }),
      describeCallEvent("delegation-result", { disposition: "queue_full", code: "QUEUE_FULL", speech_delivered: false, speech_error: "RTC_TIMEOUT" }),
    );

    const call = new EventEmitter();
    const lines = [];
    registerCallLogging(call, { line: (msg) => lines.push(msg), fail: () => {}, close: () => {} });
    call.emit("delegation-status", { disposition: "queued", queueDepth: 2, position: 3, say: "should never log" });
    call.emit("delegation-result", { disposition: "queue_full", reason: "capacity", speech_delivered: true });
    assert.deepEqual(lines, [
      "call: delegation-status disposition=queued queue=2 position=3",
      "call: delegation-result disposition=queue_full code=none reason=capacity speech=delivered",
    ]);
  });

  it("keeps unknown codes out of the shutdown and failure log lines", () => {
    const closed = describeCallClose({ code: "ZZZ_UNKNOWN_CODE_1", state: "CLOSED" });
    assert.equal(closed, "call: closed code=CALL_CLOSED state=CLOSED");
    assert.equal(describeCallClose({ code: "LIVE_UNSAFE", state: "CLOSED" }), "call: closed code=LIVE_UNSAFE state=CLOSED");
    assert.equal(describeCallClose({ code: null, state: "LIVE" }), "call: closed code=CALL_CLOSED state=LIVE");
    assert.equal(describeCallClose({ code: "CALL_TIMEOUT", state: "weird-state" }), "call: closed code=CALL_TIMEOUT state=unknown");
    const error = Object.assign(new Error("Zx9Qm2Lp7Vt4Rw8Ns1Kd6Hf3Gb5Jc0Ya arbitrary failure text"), { code: "ZZZ_UNKNOWN_CODE_1" });
    const defaultLine = describeCallFailure(error);
    assert.equal(defaultLine, "CALL_INTERNAL: message length 55");
    assert.doesNotMatch(defaultLine, /Zx9Qm2Lp|ZZZ_UNKNOWN_CODE_1/u);
    const optIn = describeCallFailure(error, { includeText: true });
    assert.match(optIn, /^CALL_INTERNAL: "/u);
    assert.match(optIn, /Zx9Qm2Lp/u, "the opt-in path still shows the diagnostic text");
    const source = readFileSync(CLI, "utf8");
    assert.match(source, /opsLog\.line\(describeCallClose\(final\)\)/u);
    assert.match(source, /opsLog\.fail\(describeCallFailure\(/u);
  });

  it("resolves the agent directory without duplicating the stable-500 home", () => {
    const home = "C:\\Users\\USER\\.omo-stable-500\\home";
    const direct = join(home, ".omo", "agent");
    // explicit env wins in the documented order
    assert.equal(defaultAgentDir({ SUSEMI_VOICE_AGENT_DIR: "D:\\agent" }, { home, exists: () => false }), "D:\\agent");
    assert.equal(defaultAgentDir({ PI_CODING_AGENT_DIR: "D:\\pi" }, { home, exists: () => false }), "D:\\pi");
    assert.equal(defaultAgentDir({ OMO_AGENT_DIR: "D:\\omo" }, { home, exists: () => false }), "D:\\omo");
    assert.equal(
      defaultAgentDir({ SUSEMI_VOICE_AGENT_DIR: "  ", OMO_AGENT_DIR: "D:\\omo" }, { home, exists: () => false }),
      "D:\\omo",
    );
    // an existing <home>/.omo/agent is preferred over the stable-500 layout
    assert.equal(defaultAgentDir({}, { home, exists: (path) => path === direct }), direct);
    // a normal profile falls back to the stable-500 layout
    const normalHome = "C:\\Users\\USER";
    assert.equal(
      defaultAgentDir({}, { home: normalHome, exists: () => false }),
      join(normalHome, ".omo-stable-500", "home", ".omo", "agent"),
    );
    // homedir() already on the stable-500 lane never gets the segment twice
    assert.equal(defaultAgentDir({}, { home, exists: () => false }), direct);
    assert.equal(direct.includes(".omo-stable-500\\home\\.omo-stable-500"), false);
    // both accepted Windows spellings (forward slashes, trailing separator) are recognized
    for (const spelling of [
      "C:/Users/USER/.omo-stable-500/home",
      "C:\\Users\\USER\\.omo-stable-500\\home\\",
      "C:/Users/USER/.omo-stable-500/home/",
      "C:\\Users\\USER\\.omo-stable-500\\home\\.",
      "C:/Users/USER/.omo-stable-500/home/.",
      "C:\\Users\\USER\\.omo-stable-500\\home\\child\\..",
      "C:/Users/USER/.omo-stable-500/home/child/..",
    ]) {
      const resolved = defaultAgentDir({}, { home: spelling, exists: () => false });
      assert.equal(
        resolved.split(/[\\/]+/u).filter(Boolean).filter((part) => part === ".omo-stable-500").length,
        1,
        `stable-500 segment duplicated for ${spelling}: ${resolved}`,
      );
    }
  });

  it("defaults the realtime voice to haetsal when --voice is omitted", () => {
    assert.equal(DEFAULT_CODEX_VOICE, "haetsal");
    assert.equal(resolveCallVoice({ voice: null }), "haetsal");
    assert.equal(resolveCallVoice({}), "haetsal");
    assert.equal(resolveCallVoice({ voice: "   " }), "haetsal");
    assert.equal(resolveCallVoice({ voice: "marin" }), "marin");
    const source = readFileSync(CLI, "utf8");
    assert.match(source, /voice: resolveCallVoice\(options\)/u, "runCall must resolve the default voice");
  });

  it("wires the logging and the unlimited wait into runCall", () => {
    const source = readFileSync(CLI, "utf8");
    assert.match(source, /registerCallLogging\(call, opsLog, \{/u, "runCall must register the live-call logging");
    assert.match(source, /SUSEMI_VOICE_LOG_TRANSCRIPTS === "1"/u, "transcript text must be opt-in");
    assert.match(source, /final = await waitForCallEnd\(call\);/u, "runCall must wait without a caller-side deadline");
    assert.doesNotMatch(source, /await call\.waitForState\("CLOSED"\);/u, "the 45s default wait must not be used for a live call");
  });

  it("prints every required flag and exits 0 for --help", () => {
    const result = spawnSync(process.execPath, [CLI, "--help"], { encoding: "utf8", timeout: 30_000 });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.signal, null);
    for (const flag of [
      "--body-session", "--guild", "--channel", "--owner", "--confirm-channel-id", "--voice",
      "--codex-agent-model", "--fallback-tts-engine", "--fallback-tts-style", "--idle-timeout-ms",
      "--ops-log", "--out", "--offline-check", "--help",
    ]) {
      assert.ok(result.stdout.includes(flag), `CLI --help is missing ${flag}`);
    }
    assert.doesNotMatch(result.stdout, /bots\[|Bearer\s|sk-[A-Za-z0-9]/);
  });
});
