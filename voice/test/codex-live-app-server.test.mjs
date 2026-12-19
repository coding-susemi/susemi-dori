// allow: SIZE_OK - one contract suite for one protocol broker: process isolation, JSON-RPC
// correlation, the five-condition open gate, the backing-turn guard, and the failure taxonomy are
// the acceptance matrix of a single unit and share the same fake app-server harness.
//
// Contract tests for the Codex Realtime V3 broker (plan Todo 2). Every Codex process is the
// deterministic fake in test/support; no realtime call, auth file, microphone, or network is
// touched. The suite proves the acceptance matrix (happy handshake/open/guard release) and the
// failure matrix (a) wrong thread/version/SDP, (b) unsafe thread/tool/completion, (c) quota
// classification, (d) SDP timeout + stop + process cleanup).
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BackingTurnGuard, CodexAppServer, LiveOpenGate } from "../src/adapters/codex-live/app-server.mjs";
import { analyzeRealtimeSchema } from "../src/adapters/codex-live/preflight.mjs";
import { LiveError, classifyRealtimeDiagnostic } from "../src/adapters/codex-live/errors.mjs";
import { describeCallEvent } from "../src/cli/codex-discord.mjs";

const VOICE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FAKE = join(VOICE_ROOT, "test", "support", "fake-codex-app-server.mjs");
const TEST_TIMEOUTS = Object.freeze({
  rpcMs: 4_000,
  sdpMs: 500,
  settlementMs: 300,
  interruptMs: 2_000,
  stopMs: 1_000,
  shutdownMs: 1_000,
});

const cleanups = [];
after(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function harness(overrides = {}) {
  const root = tempDir("codex-live-app-server-");
  const codexHome = join(root, "codex-home");
  mkdirSync(codexHome);
  const logPath = join(root, "fake-codex.jsonl");
  return {
    root,
    codexHome,
    logPath,
    env: {
      ...process.env,
      TALK_CODEX_BINARY: FAKE,
      CODEX_HOME: codexHome,
      FAKE_CODEX_LOG: logPath,
      ...overrides,
    },
  };
}

function newApp(fixture, timeouts = {}) {
  const app = new CodexAppServer({ env: fixture.env, timeouts: { ...TEST_TIMEOUTS, ...timeouts } });
  cleanups.push(() => app.close());
  return app;
}

async function boot(overrides = {}, timeouts = {}) {
  const fixture = harness(overrides);
  const app = newApp(fixture, timeouts);
  const info = await app.start();
  return { ...fixture, app, info };
}

async function bootThread(overrides = {}, timeouts = {}) {
  const context = await boot(overrides, timeouts);
  const thread = await context.app.startThread();
  return { ...context, thread };
}

function entries(logPath, type = null) {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line))
    .filter((entry) => type === null || entry.type === type);
}

function clientRequests(logPath, method) {
  return entries(logPath, "client-request").filter((entry) => entry.method === method);
}

function serverMessages(logPath, method) {
  return entries(logPath, "server-message").filter((entry) => entry.message?.method === method);
}

function withDeadline(promise, ms, label) {
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => rejectPromise(new Error(`timed out waiting for ${label}`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolvePromise(value);
      },
      (error) => {
        clearTimeout(timer);
        rejectPromise(error);
      },
    );
  });
}

function nextEvent(emitter, event) {
  return new Promise((resolvePromise) => emitter.once(event, (...args) => resolvePromise(args)));
}

function nextNotification(app, method) {
  return new Promise((resolvePromise) => {
    const handler = (message) => {
      if (message.method !== method) return;
      app.off("notification", handler);
      resolvePromise(message);
    };
    app.on("notification", handler);
  });
}

async function expectLiveError(promise, code) {
  const error = await promise.then(() => null, (value) => value);
  assert.ok(error, `expected a ${code} rejection`);
  assert.ok(error instanceof LiveError, `expected a LiveError, got ${error?.name ?? typeof error}`);
  assert.equal(error.code, code, error.message);
  return error;
}

function openRealtime(app, overrides = {}) {
  return app.startRealtime({
    sdp: "v=0\r\no=susemi-offer\r\n",
    voice: "cove",
    prompt: "You are Susemi, speaking live in Korean.",
    realtimeStartInstructions: "Never execute tools on the backing thread.",
    mediaReady: async (answer) => {
      assert.match(answer, /^v=0/);
      return true;
    },
    ...overrides,
  });
}

function assertStoppedAndCleaned(app, logPath) {
  assert.equal(app.closed, true, "broker must close after a failed start");
  assert.equal(existsSync(app.cwd), false, `private cwd ${app.cwd} must be removed`);
  assert.ok(clientRequests(logPath, "thread/realtime/stop").length >= 1, "thread/realtime/stop must be sent");
}

describe("process isolation and handshake", () => {
  it("spawns a restricted child with an empty private cwd, a stripped environment, and masked stderr", { timeout: 30_000 }, async () => {
    const secret = "SENTINEL-STDERR-SECRET-7f3a";
    const fixture = harness({
      OPENAI_API_KEY: "sk-test-OPENAI-SENTINEL-4f7a9c1e",
      CODEX_API_KEY: "sk-test-CODEX-SENTINEL-8b2d5e6a",
      SUSEMI_VOICE_DISCORD_TOKEN: "SENTINEL-DISCORD-TOKEN-1c3f7a9d",
      FAKE_CODEX_STRICT_ENV: "1",
      FAKE_CODEX_STRICT_CWD: "1",
      FAKE_CODEX_STRICT_ARGV: "1",
      FAKE_CODEX_STDERR_SECRET: secret,
    });
    const app = newApp(fixture);
    const stderrSeen = nextEvent(app, "stderr-line");
    const info = await app.start();
    const [stderrLine] = await withDeadline(stderrSeen, 2_000, "masked stderr line");

    assert.equal(info.version, "0.160.0");
    assert.match(info.userAgent, /codex-cli\/0\.160\.0/);
    assert.equal(resolve(app.cwd).includes("codex-relay"), false, "the private cwd must not be voice/codex-relay");
    assert.ok(existsSync(app.cwd), "the private cwd exists while the broker runs");
    assert.ok(stderrLine.includes("[redacted]"), `stderr must be masked: ${stderrLine}`);
    assert.ok(!stderrLine.includes(secret), "the stderr secret must never survive masking");

    const [boot] = entries(fixture.logPath, "boot");
    assert.deepEqual(boot.envProbe, { openaiApiKey: false, codexApiKey: false, discordToken: false, codexHome: fixture.codexHome });
    assert.deepEqual(boot.cwdEntries, []);
    const [initialize] = clientRequests(fixture.logPath, "initialize");
    assert.equal(initialize.params.capabilities.experimentalApi, true);
    assert.equal(initialize.params.clientInfo.name, "susemi-voice-discord");

    await app.close();
    assert.equal(existsSync(app.cwd), false, "close removes the private cwd");
  });

  it("rejects a codex userAgent older than 0.160.0 with LIVE_UNSUPPORTED after sending initialized", { timeout: 20_000 }, async () => {
    const fixture = harness({ FAKE_CODEX_USER_AGENT: "codex-cli/0.154.0" });
    const app = newApp(fixture);
    await expectLiveError(app.start(), "LIVE_UNSUPPORTED");
    assert.equal(app.closed, true);
    assert.equal(app.exited, true);
  });

  it("sends the initialized notification before the first thread request", { timeout: 20_000 }, async () => {
    const context = await bootThread({ FAKE_CODEX_REQUIRE_INITIALIZED: "1" });
    assert.equal(context.thread.threadId, "thread-1");
    assert.ok(clientRequests(context.logPath, "initialized").length >= 1);
  });

  it("maps a missing codex binary to LIVE_UNAVAILABLE", { timeout: 20_000 }, async () => {
    const fixture = harness({ TALK_CODEX_BINARY: join(tempDir("codex-live-missing-"), "absent.mjs") });
    const app = newApp(fixture);
    await expectLiveError(app.start(), "LIVE_UNAVAILABLE");
  });

  it("ignores non-JSON stdout noise and still completes the handshake", { timeout: 20_000 }, async () => {
    const context = await boot({ FAKE_CODEX_NOISE: "1" });
    assert.equal(context.info.version, "0.160.0");
    assert.ok(entries(context.logPath, "server-message").length >= 1);
  });
});

describe("restricted thread start", () => {
  it("starts an ephemeral read-only network-less thread with dynamic tools disabled", { timeout: 20_000 }, async () => {
    const context = await bootThread();
    assert.equal(context.thread.threadId, "thread-1");
    assert.equal(context.thread.ephemeral, true);
    assert.equal(context.thread.approvalPolicy, "never");
    assert.deepEqual(context.thread.sandbox, { type: "readOnly", networkAccess: false });

    const [params] = clientRequests(context.logPath, "thread/start");
    assert.equal(params.params.cwd, context.app.cwd);
    assert.equal(params.params.ephemeral, true);
    assert.deepEqual(params.params.environments, []);
    assert.equal(params.params.sandbox, "read-only");
    assert.equal(params.params.approvalPolicy, "never");
    assert.deepEqual(params.params.dynamicTools, []);
  });

  const unsafeModes = ["workspace-write", "network", "no-ephemeral", "on-request", "cwd-mismatch", "empty-thread-id"];
  for (const mode of unsafeModes) {
    it(`refuses a thread that violates the restriction (${mode}) with LIVE_UNSAFE and exits`, { timeout: 20_000 }, async () => {
      const fixture = harness({ FAKE_CODEX_THREAD_MODE: mode });
      const app = newApp(fixture);
      await app.start();
      await expectLiveError(app.startThread(), "LIVE_UNSAFE");
      assert.equal(app.closed, true);
      assert.equal(existsSync(app.cwd), false);
      assert.equal(clientRequests(fixture.logPath, "thread/start").length, 1);
    });
  }
});

describe("realtime V3 start and five-condition open gate", () => {
  it("sends V3 client-managed handoff parameters bound to the restricted thread", { timeout: 20_000 }, async () => {
    const context = await bootThread();
    const opened = await openRealtime(context.app, { model: "gpt-live-1-codex" });
    assert.equal(opened.threadId, "thread-1");
    assert.equal(opened.version, "v3");
    assert.match(opened.answerSdp, /^v=0/);

    const [params] = clientRequests(context.logPath, "thread/realtime/start");
    assert.equal(params.params.threadId, "thread-1");
    assert.equal(params.params.version, "v3");
    assert.equal(params.params.outputModality, "audio");
    assert.deepEqual(params.params.transport, { type: "webrtc", sdp: "v=0\r\no=susemi-offer\r\n" });
    assert.equal(params.params.clientManagedHandoffs, true);
    assert.equal(params.params.delegationAckFiller, false);
    assert.equal(params.params.includeStartupContext, false);
    assert.equal(params.params.flushTranscriptTailOnSessionEnd, false);
    assert.equal(params.params.voice, "cove");
    assert.equal(params.params.prompt, "You are Susemi, speaking live in Korean.");
    assert.equal(params.params.realtimeStartInstructions, "Never execute tools on the backing thread.");
    assert.equal(params.params.model, "gpt-live-1-codex");
  });

  it("records per-stage timestamps for the five gate conditions", { timeout: 20_000 }, async () => {
    const context = await bootThread();
    const emitted = [];
    const callbackStages = [];
    const openEvents = [];
    context.app.on("realtime-stage", ({ stage, snapshot }) => emitted.push({ stage, state: snapshot.state }));
    context.app.on("realtime-open", () => openEvents.push(1));
    const opened = await openRealtime(context.app, {
      onStage: ({ stage }) => callbackStages.push(stage),
      mediaReady: async (answer, reportStage) => {
        assert.match(answer, /^v=0/);
        assert.equal(reportStage("peer-connected"), true);
        assert.equal(reportStage("data-channel-open"), true);
        return true;
      },
    });
    const snapshot = context.app.realtimeStageSnapshot();
    assert.equal(snapshot.state, "open");
    assert.deepEqual(snapshot.stages.map((stage) => stage.stage), [
      "start-rpc-sent",
      "start-ack",
      "started",
      "sdp-answer",
      "peer",
      "data-channel",
    ]);
    assert.equal(snapshot.lastCompletedStage, "data-channel");
    assert.deepEqual(snapshot.pendingStages, []);
    assert.equal(snapshot.mediaConfirmed, true);
    assert.equal(snapshot.pendingElapsedMs, 0);
    assert.equal(snapshot.pendingSinceStage, null);
    assert.ok(Number.isInteger(snapshot.totalElapsedMs));
    assert.ok(snapshot.totalElapsedMs >= snapshot.stages.at(-1).elapsedMs);
    assert.equal(snapshot.elapsedMs, snapshot.totalElapsedMs);
    const serialized = JSON.parse(JSON.stringify(snapshot));
    assert.equal(serialized.elapsedMs, undefined);
    assert.equal(serialized.totalElapsedMs, snapshot.totalElapsedMs);
    for (const stage of snapshot.stages) {
      assert.ok(Number.isInteger(stage.elapsedMs) && stage.elapsedMs >= 0, stage.stage);
      assert.ok(Number.isInteger(stage.sincePreviousMs) && stage.sincePreviousMs >= 0, stage.stage);
      assert.ok(Number.isFinite(Date.parse(stage.at)), stage.stage);
    }
    assert.equal(opened.stageSnapshot.state, "open");
    assert.deepEqual(callbackStages, [...snapshot.stages.map((stage) => stage.stage), "media-ready"]);
    assert.ok(emitted.some((event) => event.stage === "data-channel" && event.state === "pending"));
    assert.ok(emitted.some((event) => event.stage === "media-ready" && event.state === "open"));
    assert.equal(openEvents.length, 1, "exactly one open settlement");
  });

  it("defaults the realtime start budget to 45 seconds", () => {
    const app = new CodexAppServer({ env: process.env });
    assert.equal(app.timeouts.sdpMs, 45_000);
    assert.equal(app.realtimeStageSnapshot(), null);
  });

  it("opens when the server notifications arrive before the start acknowledgement", { timeout: 20_000 }, async () => {
    const context = await bootThread({ FAKE_CODEX_REALTIME_ORDER: "before" });
    const opened = await openRealtime(context.app);
    assert.match(opened.answerSdp, /^v=0/);
  });

  it("blocks a started/sdp pair for another thread and cleans up with LIVE_TIMEOUT", { timeout: 20_000 }, async () => {
    const context = await bootThread({ FAKE_CODEX_REALTIME_MODE: "wrong-thread" });
    await expectLiveError(openRealtime(context.app), "LIVE_TIMEOUT");
    assertStoppedAndCleaned(context.app, context.logPath);
  });

  it("blocks a started notification with a non-V3 version and cleans up with LIVE_UNSUPPORTED", { timeout: 20_000 }, async () => {
    const context = await bootThread({ FAKE_CODEX_REALTIME_MODE: "wrong-version" });
    await expectLiveError(openRealtime(context.app), "LIVE_UNSUPPORTED");
    assertStoppedAndCleaned(context.app, context.logPath);
  });

  it("blocks a start without an SDP answer and cleans up with LIVE_TIMEOUT", { timeout: 20_000 }, async () => {
    const context = await bootThread({ FAKE_CODEX_REALTIME_MODE: "no-sdp" }, { sdpMs: 150 });
    await expectLiveError(openRealtime(context.app), "LIVE_TIMEOUT");
    assertStoppedAndCleaned(context.app, context.logPath);
  });

  it("names the last completed and pending stage and confirms teardown on timeout", { timeout: 20_000 }, async () => {
    const context = await bootThread({ FAKE_CODEX_REALTIME_MODE: "no-sdp" }, { sdpMs: 220 });
    const teardownEvent = nextEvent(context.app, "realtime-teardown");
    const error = await expectLiveError(openRealtime(context.app), "LIVE_TIMEOUT");
    assert.match(error.message, /within 220ms/);
    assert.match(error.message, /last completed stage=started/);
    assert.match(error.message, /pending stage=sdp-answer/);
    assert.match(error.message, /waiting \d+ms from started/);
    assert.match(error.message, /total=\d+ms/);
    assert.match(error.message, /media=pending/);
    assert.match(error.message, /stages=start-rpc-sent@\d+ms, start-ack@\d+ms, started@\d+ms/);
    assert.match(error.message, /teardown=stop:acked,child:exited,cwd:removed/);

    assert.equal(error.detail.timeoutMs, 220);
    assert.equal(error.detail.lastCompletedStage, "started");
    assert.equal(error.detail.pendingStage, "sdp-answer");
    assert.deepEqual(error.detail.pendingStages, ["sdp-answer", "peer", "data-channel"]);
    assert.equal(error.detail.pendingSinceStage, "started");
    assert.equal(error.detail.mediaConfirmed, false);
    assert.ok(Number.isInteger(error.detail.totalElapsedMs) && error.detail.totalElapsedMs >= 200);
    assert.ok(error.detail.pendingElapsedMs > 0);
    assert.ok(error.detail.pendingElapsedMs <= error.detail.totalElapsedMs);
    assert.equal(error.detail.stageSnapshot.state, "failed");
    assert.equal(error.detail.teardown.stopAcknowledged, true);

    const snapshot = context.app.realtimeStageSnapshot();
    assert.equal(snapshot.state, "failed");
    assert.equal(snapshot.lastCompletedStage, "started");
    assert.equal(snapshot.pendingSinceStage, "started");
    assert.equal(snapshot.mediaConfirmed, false);
    assert.ok(Math.abs(snapshot.pendingElapsedMs - error.detail.pendingElapsedMs) <= 1);
    assert.ok(Math.abs(snapshot.totalElapsedMs - error.detail.totalElapsedMs) <= 1);
    assert.equal(snapshot.error.code, "LIVE_TIMEOUT");

    const [teardown] = await withDeadline(teardownEvent, 2_000, "teardown event");
    assert.equal(teardown.stopAttempted, true);
    assert.equal(teardown.stopAcknowledged, true);
    assert.equal(teardown.appServerClosed, true);
    assert.equal(teardown.childExited, true);
    assert.equal(teardown.cwdRemoved, true);
    assert.equal(teardown.stageSnapshot.state, "failed");
    assert.equal(context.app.exited, true);
    assert.equal(existsSync(context.app.cwd), false);
    assert.equal(clientRequests(context.logPath, "thread/realtime/stop").length, 1);
  });

  it("blocks a second SDP answer with LIVE_UNSAFE", { timeout: 20_000 }, async () => {
    const context = await bootThread({ FAKE_CODEX_REALTIME_MODE: "double-sdp" });
    await expectLiveError(openRealtime(context.app, { mediaReady: () => new Promise(() => {}) }), "LIVE_UNSAFE");
    assertStoppedAndCleaned(context.app, context.logPath);
  });

  it("blocks a realtime session closed before the answer with LIVE_START_FAILED", { timeout: 20_000 }, async () => {
    const context = await bootThread({ FAKE_CODEX_REALTIME_MODE: "closed" });
    await expectLiveError(openRealtime(context.app), "LIVE_START_FAILED");
    assertStoppedAndCleaned(context.app, context.logPath);
  });

  it("refuses media that reports the peer or data channel did not open", { timeout: 20_000 }, async () => {
    const context = await bootThread();
    const error = await expectLiveError(openRealtime(context.app, { mediaReady: async () => false }), "LIVE_START_FAILED");
    assert.match(error.message, /data channel|peer/i);
    assertStoppedAndCleaned(context.app, context.logPath);
  });

  it("times out media negotiation that never settles with LIVE_TIMEOUT", { timeout: 20_000 }, async () => {
    const context = await bootThread({}, { sdpMs: 150 });
    await expectLiveError(openRealtime(context.app, { mediaReady: () => new Promise(() => {}) }), "LIVE_TIMEOUT");
    assertStoppedAndCleaned(context.app, context.logPath);
  });

  it("propagates a media negotiation rejection as LIVE_START_FAILED", { timeout: 20_000 }, async () => {
    const context = await bootThread();
    const error = await expectLiveError(openRealtime(context.app, {
      mediaReady: async () => {
        throw new Error("ICE failed");
      },
    }), "LIVE_START_FAILED");
    assert.match(error.message, /ICE failed/);
    assertStoppedAndCleaned(context.app, context.logPath);
  });

  it("keeps the gate closed when every marker arrives but mediaReady never confirms", { timeout: 20_000 }, async () => {
    const context = await bootThread({}, { sdpMs: 200 });
    let opened = false;
    context.app.on("realtime-open", () => { opened = true; });
    const error = await expectLiveError(openRealtime(context.app, {
      mediaReady: async (answer, reportStage) => {
        assert.match(answer, /^v=0/);
        reportStage("peer-connected");
        reportStage("data-channel-open");
        return new Promise(() => {});
      },
    }), "LIVE_TIMEOUT");
    assert.equal(opened, false, "markers must not settle the gate");
    assert.match(error.message, /last completed stage=data-channel/);
    assert.match(error.message, /pending stage=media-ready/);
    assert.match(error.message, /media=pending/);
    assert.equal(error.detail.mediaConfirmed, false);
    assert.equal(error.detail.lastCompletedStage, "data-channel");
    assert.equal(error.detail.pendingStage, "media-ready");
    assert.equal(error.detail.pendingSinceStage, "data-channel");
    const snapshot = context.app.realtimeStageSnapshot();
    assert.equal(snapshot.state, "failed");
    assert.deepEqual(snapshot.pendingStages, ["media-ready"]);
    assert.equal(snapshot.mediaConfirmed, false);
    assertStoppedAndCleaned(context.app, context.logPath);
  });

  it("fails with LIVE_START_FAILED when markers arrive but mediaReady returns false", { timeout: 20_000 }, async () => {
    const context = await bootThread();
    let opened = false;
    context.app.on("realtime-open", () => { opened = true; });
    const error = await expectLiveError(openRealtime(context.app, {
      mediaReady: async (answer, reportStage) => {
        reportStage("peer-connected");
        reportStage("data-channel-open");
        return false;
      },
    }), "LIVE_START_FAILED");
    assert.equal(opened, false);
    assert.match(error.message, /data channel|peer/i);
    assert.equal(error.detail.mediaConfirmed, false);
    assert.equal(error.detail.stageSnapshot.state, "failed");
    assertStoppedAndCleaned(context.app, context.logPath);
  });

  it("fails with LIVE_START_FAILED when markers arrive and mediaReady throws", { timeout: 20_000 }, async () => {
    const context = await bootThread();
    let opened = false;
    context.app.on("realtime-open", () => { opened = true; });
    const error = await expectLiveError(openRealtime(context.app, {
      mediaReady: async (answer, reportStage) => {
        reportStage("peer-connected");
        reportStage("data-channel-open");
        throw new Error("ICE failed after markers");
      },
    }), "LIVE_START_FAILED");
    assert.equal(opened, false);
    assert.match(error.message, /ICE failed after markers/);
    assert.equal(error.detail.mediaConfirmed, false);
    assert.equal(error.detail.stageSnapshot.state, "failed");
    assertStoppedAndCleaned(context.app, context.logPath);
  });

  const nonTrueMediaResults = [
    { label: "undefined after markers", value: undefined, type: "undefined", markers: true },
    { label: "null", value: null, type: "null", markers: false },
    { label: "the string true", value: "true", type: "string", markers: false },
    { label: "zero", value: 0, type: "number", markers: false },
    { label: "an object", value: {}, type: "object", markers: false },
  ];
  for (const mediaCase of nonTrueMediaResults) {
    it(`fails closed when mediaReady resolves ${mediaCase.label}`, { timeout: 20_000 }, async () => {
      const context = await bootThread();
      let opened = false;
      context.app.on("realtime-open", () => { opened = true; });
      const error = await expectLiveError(openRealtime(context.app, {
        mediaReady: async (answer, reportStage) => {
          if (mediaCase.markers) {
            reportStage("peer-connected");
            reportStage("data-channel-open");
          }
          return mediaCase.value;
        },
      }), "LIVE_START_FAILED");
      assert.equal(opened, false, "non-true media must not open the gate");
      assert.match(error.message, /media readiness not confirmed/);
      assert.match(error.message, new RegExp(`resolved ${mediaCase.type} \\(expected true\\)`));
      assert.equal(error.detail.mediaResultType, mediaCase.type);
      assert.equal(error.detail.mediaConfirmed, false);
      assert.equal(error.detail.stageSnapshot.state, "failed");
      assertStoppedAndCleaned(context.app, context.logPath);
    });
  }

  it("requires a media gate so conditions four and five are never skipped", { timeout: 20_000 }, async () => {
    const context = await bootThread();
    await assert.rejects(openRealtime(context.app, { mediaReady: undefined }), TypeError);
  });

  it("stops realtime and removes the private cwd on an explicit close", { timeout: 20_000 }, async () => {
    const context = await bootThread();
    await openRealtime(context.app);
    const cwd = context.app.cwd;
    await context.app.close();
    assert.equal(existsSync(cwd), false);
    assert.equal(context.app.closed, true);
    assert.equal(clientRequests(context.logPath, "thread/realtime/stop").length, 1);
    assert.equal(context.app.exited, true);
  });
});

describe("open gate state machine", () => {
  const threadId = "thread-gate";
  const conditions = ["start-ack", "started", "sdp", "peer", "data-channel"];

  function eventFor(type) {
    if (type === "started") return { type, threadId, version: "v3" };
    if (type === "sdp") return { type, threadId, sdp: "v=0\r\nanswer" };
    return { type };
  }

  function permutations(items) {
    if (items.length <= 1) return [items];
    return items.flatMap((item, index) => permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [item, ...rest]));
  }

  it("opens for all 120 arrival orders after media confirmation", () => {
    const orders = permutations(conditions);
    assert.equal(orders.length, 120);
    for (const order of orders) {
      const gate = new LiveOpenGate({ threadId });
      for (const type of order) gate.observe(eventFor(type));
      assert.equal(gate.isOpen, false, "markers alone must not settle the gate");
      assert.equal(gate.confirmMedia(), true, order.join(" > "));
      assert.equal(gate.isOpen, true, order.join(" > "));
      gate.dispose();
    }
    for (const order of orders) {
      const gate = new LiveOpenGate({ threadId });
      assert.equal(gate.confirmMedia(), false, "media before markers waits for prerequisites");
      for (const type of order) gate.observe(eventFor(type));
      assert.equal(gate.isOpen, true, `media-first ${order.join(" > ")}`);
      gate.dispose();
    }
  });

  it("stays closed for every subset that is missing at least one condition", () => {
    for (let mask = 0; mask < 2 ** conditions.length - 1; mask += 1) {
      const gate = new LiveOpenGate({ threadId });
      const present = conditions.filter((condition, index) => (mask & (1 << index)) !== 0);
      for (const type of present) gate.observe(eventFor(type));
      assert.equal(gate.isOpen, false, present.join(" > ") || "empty");
      assert.equal(gate.error, null, "an incomplete gate is not a failure until a deadline or a bad signal");
      gate.dispose();
    }
  });

  it("seals on a non-V3 started notification after any valid prefix", () => {
    for (const order of permutations(conditions)) {
      for (let cut = 0; cut < conditions.length; cut += 1) {
        const gate = new LiveOpenGate({ threadId });
        for (const type of order.slice(0, cut)) gate.observe(eventFor(type));
        gate.observe({ type: "started", threadId, version: "v2" });
        assert.equal(gate.isOpen, false);
        assert.equal(gate.error?.code, "LIVE_UNSUPPORTED");
        gate.dispose();
      }
    }
  });

  it("ignores another thread's SDP and seals a duplicate answer", () => {
    const ignored = new LiveOpenGate({ threadId });
    ignored.observe(eventFor("start-ack"));
    ignored.observe(eventFor("started"));
    ignored.observe({ type: "sdp", threadId: "other-thread", sdp: "v=0\r\nother" });
    ignored.observe(eventFor("peer"));
    ignored.observe(eventFor("data-channel"));
    assert.equal(ignored.isOpen, false);
    assert.equal(ignored.error, null);
    ignored.dispose();

    const duplicate = new LiveOpenGate({ threadId });
    duplicate.observe(eventFor("sdp"));
    duplicate.observe(eventFor("sdp"));
    assert.equal(duplicate.isOpen, false);
    assert.equal(duplicate.error?.code, "LIVE_UNSAFE");
  });

  it("derives durations from the monotonic clock when the wall clock jumps", () => {
    let monoMs = 0;
    let wallMs = Date.parse("2026-01-01T00:00:00.000Z");
    const gate = new LiveOpenGate({
      threadId,
      monotonicNow: () => monoMs,
      wallNow: () => wallMs,
    });
    const advance = (monoDelta, wallDelta) => {
      monoMs += monoDelta;
      wallMs += wallDelta;
    };
    gate.mark("start-rpc-sent");
    advance(100, 100);
    gate.observe({ type: "start-ack" });
    advance(200, -3_600_000);
    gate.observe({ type: "started", threadId, version: "v3" });
    advance(300, 86_400_000);
    gate.observe({ type: "sdp", threadId, sdp: "v=0\r\nanswer" });
    advance(400, -500);
    gate.observe({ type: "peer" });
    advance(500, 2_000);
    gate.observe({ type: "data-channel" });
    assert.equal(gate.isOpen, false, "markers alone must not settle the gate");
    assert.equal(gate.confirmMedia(), true);
    const snapshot = gate.snapshot();
    assert.deepEqual(snapshot.stages.map((stage) => stage.elapsedMs), [0, 100, 300, 600, 1_000, 1_500]);
    assert.deepEqual(snapshot.stages.map((stage) => stage.sincePreviousMs), [0, 100, 200, 300, 400, 500]);
    assert.equal(snapshot.totalElapsedMs, 1_500);
    assert.equal(Date.parse(snapshot.stages[2].at) - Date.parse(snapshot.stages[1].at), -3_600_000);
    for (let index = 0; index < snapshot.stages.length; index += 1) {
      assert.ok(snapshot.stages[index].sincePreviousMs >= 0);
      if (index > 0) assert.ok(snapshot.stages[index].elapsedMs >= snapshot.stages[index - 1].elapsedMs);
    }
  });

  it("measures pendingElapsedMs from the pending stage's predecessor, not total age", () => {
    let monoMs = 0;
    const wallMs = Date.parse("2026-01-01T00:00:00.000Z");
    const gate = new LiveOpenGate({
      threadId,
      monotonicNow: () => monoMs,
      wallNow: () => wallMs,
    });
    gate.mark("start-rpc-sent");
    monoMs = 50;
    gate.observe({ type: "start-ack" });
    monoMs = 120;
    gate.observe({ type: "started", threadId, version: "v3" });
    monoMs = 500;
    const waiting = gate.snapshot();
    assert.equal(waiting.pendingStage, "sdp-answer");
    assert.equal(waiting.pendingSinceStage, "started");
    assert.equal(waiting.pendingElapsedMs, 380);
    assert.equal(waiting.totalElapsedMs, 500);
    gate.dispose();

    monoMs = 0;
    const fresh = new LiveOpenGate({ threadId: "thread-fresh", monotonicNow: () => monoMs, wallNow: () => wallMs });
    monoMs = 75;
    const first = fresh.snapshot();
    assert.equal(first.pendingStage, "start-ack");
    assert.equal(first.pendingSinceStage, "gate-start");
    assert.equal(first.pendingElapsedMs, 75);
    assert.equal(first.totalElapsedMs, 75);
    fresh.dispose();
  });
});

describe("backing-thread execution guard", () => {
  it("fails closed when an interrupted turn executed items, even if a later turn is clean", { timeout: 20_000 }, async () => {
    const guard = new BackingTurnGuard({ settlementTimeoutMs: 2_000, interrupt: () => {}, onViolation: () => {} });
    guard.arm("thread-1");
    guard.handle("turn/started", { threadId: "thread-1", turn: { id: "turn-1" } });
    guard.handle("turn/started", { threadId: "thread-1", turn: { id: "turn-2" } });
    const pending = guard.confirm();
    guard.handle("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "interrupted", items: [{ type: "commandExecution" }] } });
    guard.handle("turn/completed", { threadId: "thread-1", turn: { id: "turn-2", status: "interrupted", items: [] } });
    await assert.rejects(pending, (error) => error?.code === "LIVE_UNSAFE");
    assert.equal(guard.violation?.code, "LIVE_UNSAFE");
    assert.equal(guard.lastSettlement, null, "a dirty interrupted turn must not become the proof");
  });

  it("never reads a missing or non-array items field as zero executed items", { timeout: 20_000 }, async () => {
    const turnShapes = [
      { label: "missing items", turn: { id: "turn-1", status: "interrupted" } },
      { label: "null items", turn: { id: "turn-1", status: "interrupted", items: null } },
      { label: "string items", turn: { id: "turn-1", status: "interrupted", items: "0" } },
      { label: "numeric items", turn: { id: "turn-1", status: "interrupted", items: 0 } },
      { label: "object items", turn: { id: "turn-1", status: "interrupted", items: { length: 0 } } },
    ];
    for (const shape of turnShapes) {
      const guard = new BackingTurnGuard({ settlementTimeoutMs: 2_000, interrupt: () => {}, onViolation: () => {} });
      guard.arm("thread-1");
      guard.handle("turn/started", { threadId: "thread-1", turn: { id: "turn-1" } });
      const pending = guard.confirm();
      guard.handle("turn/completed", { threadId: "thread-1", turn: shape.turn });
      await assert.rejects(pending, (error) => error?.code === "LIVE_UNSAFE", shape.label);
      assert.equal(guard.lastSettlement, null, `${shape.label} must not become the proof`);
      assert.equal(guard.everSettled, false, shape.label);
      assert.equal(guard.turns.get("turn-1").items, null, shape.label);
    }
  });

  it("refuses a settlement for a completion that arrived before the guard could confirm", { timeout: 20_000 }, async () => {
    const guard = new BackingTurnGuard({ settlementTimeoutMs: 2_000, interrupt: () => {}, onViolation: () => {} });
    guard.arm("thread-1");
    guard.handle("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "interrupted" } });
    await assert.rejects(guard.confirm(), (error) => error?.code === "LIVE_UNSAFE");
    assert.equal(guard.lastSettlement, null);
  });

  it("rejects an interrupted settlement whose items array is not empty, even for a no-op item", { timeout: 20_000 }, async () => {
    const guard = new BackingTurnGuard({ settlementTimeoutMs: 2_000, interrupt: () => {}, onViolation: () => {} });
    guard.arm("thread-1");
    guard.handle("turn/started", { threadId: "thread-1", turn: { id: "turn-1" } });
    const pending = guard.confirm();
    guard.handle("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "interrupted", items: [{}] } });
    await assert.rejects(pending, (error) => error?.code === "LIVE_UNSAFE");
    assert.equal(guard.lastSettlement, null);
    assert.equal(guard.violation?.code, "LIVE_UNSAFE");
  });

  it("audits a duplicate completion and refuses the settlement it would have reused", { timeout: 20_000 }, async () => {
    const events = [];
    const guard = new BackingTurnGuard({
      settlementTimeoutMs: 2_000,
      interrupt: () => {},
      onViolation: () => {},
      onEvent: (event, payload) => events.push({ event, payload }),
    });
    guard.arm("thread-1");
    guard.handle("turn/started", { threadId: "thread-1", turn: { id: "turn-1" } });
    const pending = guard.confirm();
    guard.handle("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "interrupted", items: [] } });
    const settlement = await pending;
    assert.equal(settlement.items, 0);
    const before = events.length;
    guard.handle("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "interrupted" } });
    assert.equal(events.length, before + 1, "the duplicate completion must still emit its audit event");
    assert.equal(events.at(-1).event, "backing-turn-completed");
    assert.equal(events.at(-1).payload.duplicate, true);
    assert.equal(events.at(-1).payload.items, undefined, "a missing items field must never be rendered as 0");
    assert.equal(guard.violation?.code, "LIVE_UNSAFE");
    await assert.rejects(guard.confirm(), (error) => error?.code === "LIVE_UNSAFE");
    assert.equal(guard.lastSettlement.items, 0, "the earlier proof is not rewritten by the duplicate");
  });

  it("accepts a duplicate completion that repeats the same execution-free settlement", { timeout: 20_000 }, async () => {
    const events = [];
    const guard = new BackingTurnGuard({
      settlementTimeoutMs: 2_000,
      interrupt: () => {},
      onViolation: () => {},
      onEvent: (event, payload) => events.push({ event, payload }),
    });
    guard.arm("thread-1");
    guard.handle("turn/started", { threadId: "thread-1", turn: { id: "turn-1" } });
    const pending = guard.confirm();
    guard.handle("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "interrupted", items: [] } });
    assert.equal((await pending).items, 0);
    const before = events.length;
    guard.handle("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "interrupted", items: [] } });
    assert.equal(events.length, before + 1);
    assert.equal(events.at(-1).payload.items, 0);
    assert.equal(guard.violation, null, "a repeated clean settlement must not poison the guard");
    const reused = await guard.confirm();
    assert.equal(reused.reused, true);
    assert.equal(reused.items, 0);
  });

  it("refuses confirmBackingGuard when the first completion omits items", { timeout: 20_000 }, async () => {
    const context = await bootThread({}, { settlementMs: 5_000 });
    context.app.guard.handle("turn/started", { threadId: "thread-1", turn: { id: "turn-1" } });
    context.app.guard.handle("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "interrupted" } });
    await expectLiveError(context.app.confirmBackingGuard(), "LIVE_UNSAFE");
    const state = context.app.backingGuardState();
    assert.equal(state.armed, true);
    assert.equal(state.unsafe, true);
    assert.equal(state.unsettled, true);
  });

  it("renders a missing-items duplicate as backing-turn completed ... items=? and fails closed", { timeout: 20_000 }, async () => {
    const context = await bootThread({}, { settlementMs: 5_000 });
    const completed = [];
    context.app.on("backing-turn-completed", (payload) => completed.push(payload));
    context.app.guard.handle("turn/started", { threadId: "thread-1", turn: { id: "turn-1" } });
    context.app.guard.handle("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "interrupted", items: [] } });
    assert.equal((await context.app.confirmBackingGuard()).items, 0);
    context.app.guard.handle("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "interrupted" } });
    assert.equal(completed.length, 2, "the duplicate completion must still reach the audit log");
    assert.match(
      describeCallEvent("backing-turn-completed", completed[1]),
      /^backing-turn completed id=sha256:[0-9a-f]+ status=interrupted items=\?$/u,
    );
    await expectLiveError(context.app.confirmBackingGuard(), "LIVE_UNSAFE");
    assert.equal(context.app.backingGuardState().unsafe, true);
  });

  it("waits for a backing turn that starts while a delegation is waiting", { timeout: 20_000 }, async () => {
    const guard = new BackingTurnGuard({ settlementTimeoutMs: 2_000, interrupt: () => {}, onViolation: () => {} });
    guard.arm("thread-1");
    guard.handle("turn/started", { threadId: "thread-1", turn: { id: "turn-1" } });
    const pending = guard.confirm();
    let settled = false;
    pending.then(() => {
      settled = true;
    });
    guard.handle("turn/started", { threadId: "thread-1", turn: { id: "turn-2" } });
    guard.handle("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "interrupted", items: [] } });
    await Promise.resolve();
    assert.equal(settled, false, "the guard released while turn-2 was still unsettled");
    guard.handle("turn/completed", { threadId: "thread-1", turn: { id: "turn-2", status: "interrupted", items: [] } });
    const settlement = await pending;
    assert.equal(settlement.turnId, "turn-2");
    assert.equal(settlement.reused, false);
  });

  it("rejects when a turn that started mid-wait completes without interruption", { timeout: 20_000 }, async () => {
    const guard = new BackingTurnGuard({ settlementTimeoutMs: 2_000, interrupt: () => {}, onViolation: () => {} });
    guard.arm("thread-1");
    guard.handle("turn/started", { threadId: "thread-1", turn: { id: "turn-1" } });
    const pending = guard.confirm();
    guard.handle("turn/started", { threadId: "thread-1", turn: { id: "turn-2" } });
    guard.handle("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "interrupted", items: [] } });
    guard.handle("turn/completed", { threadId: "thread-1", turn: { id: "turn-2", status: "completed", items: [] } });
    await assert.rejects(pending, (error) => error?.code === "LIVE_UNSAFE");
  });

  it("interrupts a backing turn exactly once and releases the body after interrupted settlement", { timeout: 20_000 }, async () => {
    const context = await bootThread({ FAKE_CODEX_BACKING_MODE: "interrupt" });
    await openRealtime(context.app);
    const settlement = await withDeadline(context.app.confirmBackingGuard(), 2_000, "guard settlement");
    assert.deepEqual(settlement, { threadId: "thread-1", turnId: "turn-1", status: "interrupted", items: 0, reused: false });
    // A follow-up delegation with no new backing turn reuses the same safe settlement and says so.
    const reused = await withDeadline(context.app.confirmBackingGuard(), 2_000, "guard reuse");
    assert.deepEqual(reused, { threadId: "thread-1", turnId: "turn-1", status: "interrupted", items: 0, reused: true });

    const interrupts = clientRequests(context.logPath, "turn/interrupt");
    assert.equal(interrupts.length, 1);
    assert.deepEqual(interrupts[0].params, { threadId: "thread-1", turnId: "turn-1" });
  });

  it("buffers backing-turn notifications that arrive before thread.id is known", { timeout: 20_000 }, async () => {
    const fixture = harness({ FAKE_CODEX_EARLY_TURN: "1", FAKE_CODEX_BACKING_MODE: "interrupt" });
    const app = newApp(fixture);
    await app.start();
    await app.startThread();
    const settlement = await withDeadline(app.confirmBackingGuard(), 2_000, "early-turn settlement");
    assert.equal(settlement.turnId, "turn-1");
    assert.equal(clientRequests(fixture.logPath, "turn/interrupt").length, 1);
  });

  it("keeps a duplicated turn/started to a single interrupt", { timeout: 20_000 }, async () => {
    const context = await bootThread({ FAKE_CODEX_BACKING_MODE: "duplicate" });
    await openRealtime(context.app);
    await withDeadline(context.app.confirmBackingGuard(), 2_000, "guard settlement");
    await context.app.stopRealtime();
    assert.equal(clientRequests(context.logPath, "turn/interrupt").length, 1);
  });

  it("rejects a backing turn that completed instead of interrupted with LIVE_UNSAFE", { timeout: 20_000 }, async () => {
    const context = await bootThread({ FAKE_CODEX_BACKING_MODE: "complete" });
    await openRealtime(context.app);
    const error = await expectLiveError(context.app.confirmBackingGuard(), "LIVE_UNSAFE");
    assert.match(error.message, /ended completed/);
    assert.equal(context.app.unsafeError?.code, "LIVE_UNSAFE");
  });

  it("rejects a backing turn that never settles within the budget with LIVE_UNSAFE, not LIVE_TIMEOUT", { timeout: 20_000 }, async () => {
    const context = await bootThread({ FAKE_CODEX_BACKING_MODE: "never" }, { settlementMs: 120 });
    await openRealtime(context.app);
    await expectLiveError(context.app.confirmBackingGuard(), "LIVE_UNSAFE");
    assert.equal(clientRequests(context.logPath, "turn/interrupt").length, 1);
  });

  it("tombstones a reversed terminal callback and sends no interrupt", { timeout: 20_000 }, async () => {
    const context = await bootThread({ FAKE_CODEX_BACKING_MODE: "reversed" });
    await openRealtime(context.app);
    const settlement = await withDeadline(context.app.confirmBackingGuard(), 2_000, "guard settlement");
    assert.equal(settlement.status, "interrupted");
    assert.equal(clientRequests(context.logPath, "turn/interrupt").length, 0);
  });

  it("interrupts a tool item and marks the call unsafe", { timeout: 20_000 }, async () => {
    const fixture = harness({ FAKE_CODEX_BACKING_MODE: "tool-item" });
    const app = newApp(fixture);
    await app.start();
    await app.startThread();
    const unsafeEvent = nextEvent(app, "unsafe");
    await openRealtime(app);
    const [error] = await withDeadline(unsafeEvent, 2_000, "unsafe event");
    assert.equal(error.code, "LIVE_UNSAFE");
    assert.match(error.message, /commandExecution/);
    await app.stopRealtime();
    assert.equal(clientRequests(fixture.logPath, "turn/interrupt").length, 1);
  });

  it("declines an execution approval request and marks the call unsafe", { timeout: 20_000 }, async () => {
    const fixture = harness({ FAKE_CODEX_BACKING_MODE: "approval-request" });
    const app = newApp(fixture);
    await app.start();
    await app.startThread();
    const unsafeEvent = nextEvent(app, "unsafe");
    const declineRecorded = nextNotification(app, "fake/decline-recorded");
    await openRealtime(app);
    const [error] = await withDeadline(unsafeEvent, 2_000, "unsafe event");
    assert.equal(error.code, "LIVE_UNSAFE");
    assert.match(error.message, /requestApproval/);
    await withDeadline(declineRecorded, 2_000, "decline recorded by the fake");

    const [response] = entries(fixture.logPath, "client-response").filter((entry) => entry.id === 900);
    assert.deepEqual(response.result, { decision: "decline" });
  });

  it("rejects an execution attempt with an empty turn id without sending an empty interrupt", { timeout: 20_000 }, async () => {
    const fixture = harness({ FAKE_CODEX_BACKING_MODE: "empty-turn-id" });
    const app = newApp(fixture);
    await app.start();
    await app.startThread();
    const unsafeEvent = nextEvent(app, "unsafe");
    await openRealtime(app);
    const [error] = await withDeadline(unsafeEvent, 2_000, "unsafe event");
    assert.equal(error.code, "LIVE_UNSAFE");
    await app.stopRealtime();
    assert.equal(clientRequests(fixture.logPath, "turn/interrupt").length, 0);
  });

  it("does not fabricate safety when no backing turn is observed", { timeout: 20_000 }, async () => {
    const context = await bootThread({ FAKE_CODEX_BACKING_MODE: "none" }, { settlementMs: 120 });
    await openRealtime(context.app);
    const error = await expectLiveError(context.app.confirmBackingGuard(), "LIVE_UNSAFE");
    assert.match(error.message, /unproven|no backing turn/);
  });

  it("rejects guard waiters with LIVE_UNAVAILABLE when the process crashes", { timeout: 20_000 }, async () => {
    const context = await bootThread({ FAKE_CODEX_BACKING_MODE: "never", FAKE_CODEX_REALTIME_MODE: "exit-after-open" }, {
      settlementMs: 2_000,
      sdpMs: 1_000,
    });
    await openRealtime(context.app);
    await expectLiveError(context.app.confirmBackingGuard(), "LIVE_UNAVAILABLE");
  });
});

describe("backing guard state", () => {
  it("reports armed/unsafe/unsettled synchronously without touching the process", { timeout: 20_000 }, async () => {
    const fixture = harness();
    const app = newApp(fixture);
    assert.deepEqual(app.backingGuardState(), { armed: false, unsafe: true, unsettled: true });

    await app.start();
    assert.deepEqual(app.backingGuardState(), { armed: true, unsafe: false, unsettled: true });

    // Drive the transitions on a guard with an inert interrupt so the state read is the only
    // thing under test and no fake-app-server turn can settle behind the assertion.
    app.guard = new BackingTurnGuard({ settlementTimeoutMs: 10_000, interrupt: () => {}, onViolation: () => {} });
    app.guard.arm("thread-1");
    assert.deepEqual(app.backingGuardState(), { armed: true, unsafe: false, unsettled: true });

    let requests = 0;
    let writes = 0;
    const request = app.request.bind(app);
    const write = app._write.bind(app);
    app.request = (...args) => { requests += 1; return request(...args); };
    app._write = (...args) => { writes += 1; return write(...args); };

    app.guard.handle("turn/started", { threadId: "thread-1", turn: { id: "turn-1" } });
    const during = app.backingGuardState();
    assert.deepEqual(during, { armed: true, unsafe: false, unsettled: true });
    assert.equal(typeof during.then, "undefined", "the state read must be synchronous");
    assert.deepEqual(Object.keys(during).sort(), ["armed", "unsafe", "unsettled"]);
    assert.equal(app.backingGuardState().unsettled, true);
    assert.equal(requests, 0, "a state read must not issue a request");
    assert.equal(writes, 0, "a state read must not write to the socket");

    app.guard.handle("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "interrupted", items: [] } });
    assert.deepEqual(app.backingGuardState(), { armed: true, unsafe: false, unsettled: false });

    app.guard.handle("turn/completed", { threadId: "thread-1", turn: { id: "turn-2", status: "completed", items: [] } });
    assert.equal(app.backingGuardState().armed, true);
    assert.equal(app.backingGuardState().unsafe, true);
    assert.equal(requests, 0);
    assert.equal(writes, 0);
  });
});

describe("failure classification", () => {
  it("classifies only trusted Live diagnostics as a quota", () => {
    assert.equal(classifyRealtimeDiagnostic("You've hit your usage limit for ChatGPT Pro realtime voice."), "LIVE_SIN_QUOTA");
    assert.equal(classifyRealtimeDiagnostic("Realtime voice usage limit reached for your plan."), "LIVE_SIN_QUOTA");
    assert.equal(classifyRealtimeDiagnostic("upstream returned HTTP 429 Too Many Requests"), null);
    assert.equal(classifyRealtimeDiagnostic("HTTP 429: You've hit your usage limit for realtime voice."), null);
    assert.equal(classifyRealtimeDiagnostic("403 Forbidden"), null);
    assert.equal(classifyRealtimeDiagnostic("사용량 한도가 끝났어요"), null);
    assert.equal(classifyRealtimeDiagnostic("unknown field `clientManagedHandoffs`"), "LIVE_UNSUPPORTED");
    assert.equal(classifyRealtimeDiagnostic(undefined), null);
  });

  it("maps a realtime start quota error to LIVE_SIN_QUOTA and cleans up", { timeout: 20_000 }, async () => {
    const context = await bootThread({ FAKE_CODEX_REALTIME_MODE: "quota-error" });
    const error = await expectLiveError(openRealtime(context.app), "LIVE_SIN_QUOTA");
    assert.match(error.message, /usage limit/);
    assertStoppedAndCleaned(context.app, context.logPath);
  });

  it("does not treat a generic HTTP 429 as a quota", { timeout: 20_000 }, async () => {
    const context = await bootThread({ FAKE_CODEX_REALTIME_MODE: "generic-error" });
    await expectLiveError(openRealtime(context.app), "LIVE_START_FAILED");
    assertStoppedAndCleaned(context.app, context.logPath);
  });

  it("classifies a post-open realtime error without tearing the call down", { timeout: 20_000 }, async () => {
    const fixture = harness({ FAKE_CODEX_REALTIME_MODE: "error-after-open" });
    const app = newApp(fixture);
    await app.start();
    await app.startThread();
    const errorEvent = nextEvent(app, "realtime-error");
    await openRealtime(app);
    const [{ error }] = await withDeadline(errorEvent, 2_000, "realtime error");
    assert.equal(error.code, "LIVE_SIN_QUOTA");
    assert.equal(app.unsafeError, null);
    assert.equal(app.closed, false);
  });

  it("forwards initialItems to thread/realtime/start when provided", { timeout: 20_000 }, async () => {
    const context = await bootThread();
    const initialItems = [
      { role: "user", text: "안녕" },
      { role: "assistant", text: "안녕하세요. 한국어로 말씀해 주세요." },
    ];
    await openRealtime(context.app, { initialItems });
    const [params] = clientRequests(context.logPath, "thread/realtime/start");
    assert.deepEqual(params.params.initialItems, initialItems);
    await context.app.close();
  });
});

describe("optionalAudio schema-gated wire emission", () => {
  const OPTIONAL_KEYS = ["turnDetection", "turn_detection", "noiseReduction", "noise_reduction", "speed"];
  const FULL_PREFS = {
    turnDetection: { type: "semantic_vad", eagerness: "medium" },
    noiseReduction: { type: "far_field" },
    speed: 1.1,
  };

  function assertNoOptionalKeys(params) {
    for (const key of OPTIONAL_KEYS) {
      assert.equal(Object.hasOwn(params, key), false, `unexpected optionalAudio wire key ${key}`);
    }
  }

  it("fails closed when schemaCapabilities or audioPreferences are omitted or unprobed (0.172.0)", { timeout: 20_000 }, async () => {
    const context = await bootThread();
    await openRealtime(context.app);
    assertNoOptionalKeys(clientRequests(context.logPath, "thread/realtime/start")[0].params);
    await context.app.close();

    const caps0172 = analyzeRealtimeSchema({
      definitions: {
        RealtimeConversationVersion: { enum: ["v1", "v2", "v3"], type: "string" },
        ThreadRealtimeStartTransport: {
          oneOf: [{ properties: { type: { enum: ["webrtc"] }, sdp: { type: "string" } }, required: ["type", "sdp"] }],
        },
      },
      properties: {
        threadId: { type: "string" },
        outputModality: { type: "string" },
        transport: { type: "object" },
        clientManagedHandoffs: { type: ["boolean", "null"] },
        delegationAckFiller: { type: ["boolean", "null"] },
      },
      required: ["threadId", "outputModality"],
    });
    const ctx0172 = await bootThread();
    await openRealtime(ctx0172.app, { schemaCapabilities: caps0172, audioPreferences: FULL_PREFS });
    assertNoOptionalKeys(clientRequests(ctx0172.logPath, "thread/realtime/start")[0].params);
    await ctx0172.app.close();
  });

  it("emits camelCase or snake_case optionalAudio keys only when probed schema proves property and enum", { timeout: 20_000 }, async () => {
    const camelCaps = analyzeRealtimeSchema({
      definitions: {
        TurnDetection: { oneOf: [{ properties: { type: { enum: ["semantic_vad"] } }, type: "object" }] },
        NoiseReduction: { properties: { type: { enum: ["near_field", "far_field"] } }, type: "object" },
      },
      properties: {
        turnDetection: { anyOf: [{ $ref: "#/definitions/TurnDetection" }, { type: "null" }] },
        noiseReduction: { anyOf: [{ $ref: "#/definitions/NoiseReduction" }, { type: "null" }] },
        speed: { anyOf: [{ type: "number" }, { type: "null" }] },
      },
    });
    const camelCtx = await bootThread();
    await openRealtime(camelCtx.app, { schemaCapabilities: camelCaps, audioPreferences: FULL_PREFS });
    const camelParams = clientRequests(camelCtx.logPath, "thread/realtime/start")[0].params;
    assert.deepEqual(camelParams.turnDetection, FULL_PREFS.turnDetection);
    assert.deepEqual(camelParams.noiseReduction, FULL_PREFS.noiseReduction);
    assert.equal(camelParams.speed, 1.1);
    assert.equal(Object.hasOwn(camelParams, "turn_detection"), false);
    assert.equal(Object.hasOwn(camelParams, "noise_reduction"), false);
    await camelCtx.app.close();

    const snakeCaps = analyzeRealtimeSchema({
      properties: {
        turn_detection: { properties: { type: { const: "semantic_vad" } }, type: "object" },
        noise_reduction: { enum: ["near_field", "far_field"], type: "string" },
        speed: { type: "number" },
      },
    });
    const snakeCtx = await bootThread();
    await openRealtime(snakeCtx.app, {
      schemaCapabilities: snakeCaps,
      audioPreferences: {
        turnDetection: { type: "semantic_vad" },
        noiseReduction: "far_field",
        speed: 0.95,
      },
    });
    const snakeParams = clientRequests(snakeCtx.logPath, "thread/realtime/start")[0].params;
    assert.deepEqual(snakeParams.turn_detection, { type: "semantic_vad" });
    assert.equal(snakeParams.noise_reduction, "far_field");
    assert.equal(snakeParams.speed, 0.95);
    assert.equal(Object.hasOwn(snakeParams, "turnDetection"), false);
    assert.equal(Object.hasOwn(snakeParams, "noiseReduction"), false);
    await snakeCtx.app.close();
  });

  it("drops unprobed enums, spoofed field names, mismatched preferences, and out-of-range speeds", { timeout: 20_000 }, async () => {
    const partialCaps = analyzeRealtimeSchema({
      properties: {
        turnDetection: { properties: { type: { enum: ["server_vad"] } }, type: "object" },
        noiseReduction: { properties: { type: { enum: ["near_field"] } }, type: "object" },
        speed: { type: "number" },
      },
    });
    const partialCtx = await bootThread();
    await openRealtime(partialCtx.app, {
      schemaCapabilities: partialCaps,
      audioPreferences: { ...FULL_PREFS, speed: 2.0 },
    });
    assertNoOptionalKeys(clientRequests(partialCtx.logPath, "thread/realtime/start")[0].params);
    await partialCtx.app.close();

    const spoofCtx = await bootThread();
    await openRealtime(spoofCtx.app, {
      schemaCapabilities: {
        optionalAudio: {
          turnDetectionField: "evilKey",
          semanticVadSupported: true,
          noiseReductionField: "constructor",
          farFieldSupported: true,
          speedField: "speed",
        },
      },
      audioPreferences: {
        turnDetection: { type: "semantic_vad" },
        noiseReduction: { type: "far_field" },
        speed: Number.NaN,
      },
    });
    const spoofParams = clientRequests(spoofCtx.logPath, "thread/realtime/start")[0].params;
    assertNoOptionalKeys(spoofParams);
    assert.equal(Object.hasOwn(spoofParams, "evilKey"), false);
    await spoofCtx.app.close();
  });
});
