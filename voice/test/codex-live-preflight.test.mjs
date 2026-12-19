// allow: SIZE_OK — preflight schema + optionalAudio probe and malformed-schema coverage needs >250 LOC
// Contract tests for the Codex Realtime V3 pre-flight gate (plan Todo 1). Every Codex CLI call goes
// to a generated fake, so the gate's ordering, typed errors, and redaction are exercised without
// touching the owner's login, auth.json, or a realtime call. The happy fixture still smoke-tests the
// real isolated aiortc venv and skips only when that venv is not provisioned.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { analyzeRealtimeSchema, readAccount } from "../src/adapters/codex-live/preflight.mjs";

const VOICE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PREFLIGHT = join(VOICE_ROOT, "src", "adapters", "codex-live", "preflight.mjs");
const VENV_PYTHON = process.platform === "win32"
  ? join(VOICE_ROOT, ".venv-webrtc", "Scripts", "python.exe")
  : join(VOICE_ROOT, ".venv-webrtc", "bin", "python");
const ACCESS_TOKEN = "SENTINEL-ACCESS-TOKEN-4f7a9c1e";
const REFRESH_TOKEN = "SENTINEL-REFRESH-TOKEN-8b2d5e6a";
const ID_TOKEN = "SENTINEL-ID-TOKEN-1c3f7a9d";

const FAKE_CODEX_SOURCE = `
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const version = process.env.FAKE_CODEX_VERSION ?? "0.160.0";
const planType = process.env.FAKE_PLAN_TYPE ?? "pro";

function realtimeSchema() {
  const mode = process.env.FAKE_SCHEMA_MODE ?? "v3";
  const properties = {
    threadId: { type: "string" },
    outputModality: { $ref: "#/definitions/RealtimeOutputModality" },
    version: { anyOf: [{ $ref: "#/definitions/RealtimeConversationVersion" }, { type: "null" }] },
    transport: { anyOf: [{ $ref: "#/definitions/ThreadRealtimeStartTransport" }, { type: "null" }] },
  };
  if (mode !== "no-v3" && mode !== "missing-client-managed-handoffs") {
    properties.clientManagedHandoffs = { type: ["boolean", "null"] };
  }
  if (mode !== "no-v3" && mode !== "missing-delegation-ack-filler") {
    properties.delegationAckFiller = { type: ["boolean", "null"] };
  }
  return {
    definitions: {
      RealtimeConversationVersion: { enum: mode === "no-v3" ? ["v1", "v2"] : ["v1", "v2", "v3"], type: "string" },
      RealtimeOutputModality: { enum: ["text", "audio"], type: "string" },
      ThreadRealtimeStartTransport: {
        oneOf: [
          { properties: { type: { enum: ["websocket"], type: "string" } }, required: ["type"], type: "object" },
          {
            properties: { sdp: { type: "string" }, type: { enum: ["webrtc"], type: "string" } },
            required: ["sdp", "type"],
            type: "object",
          },
        ],
      },
    },
    properties,
    required: ["outputModality", "threadId"],
    type: "object",
  };
}

if (args[0] === "--version") {
  console.log("codex-cli " + version);
  process.exit(0);
}
if (args[0] === "features" && args[1] === "list") {
  console.log("realtime_conversation " + (process.env.FAKE_FEATURE_STATUS ?? "stable") + " " + (process.env.FAKE_FEATURE_ENABLED ?? "true"));
  process.exit(0);
}
if (args[0] === "login" && args[1] === "status") {
  if (process.env.FAKE_LOGIN === "missing") {
    console.log("Not logged in");
    process.exit(1);
  }
  console.log("Logged in using ChatGPT");
  process.exit(0);
}
if (args[0] === "app-server" && args.includes("generate-json-schema")) {
  if (!args.includes("--experimental")) {
    console.error("fake codex: generate-json-schema requires --experimental");
    process.exit(3);
  }
  const out = args[args.indexOf("--out") + 1];
  mkdirSync(join(out, "v2"), { recursive: true });
  writeFileSync(join(out, "v2", "ThreadRealtimeStartParams.json"), JSON.stringify(realtimeSchema(), null, 2));
  process.exit(0);
}
if (args[0] === "app-server" && args.includes("--listen")) {
  createInterface({ input: process.stdin }).on("line", (line) => {
    const message = JSON.parse(line);
    let reply = null;
    if (message.method === "initialize") {
      reply = {
        id: message.id,
        result: {
          codexHome: process.env.CODEX_HOME ?? "",
          platformFamily: "windows",
          platformOs: "windows",
          userAgent: "codex-cli/" + version,
        },
      };
    } else if (message.method === "account/read") {
      reply = {
        id: message.id,
        result: { account: { type: "chatgpt", email: null, planType }, requiresOpenaiAuth: true },
      };
    }
    if (reply) process.stdout.write(JSON.stringify(reply) + "\\n");
  });
  process.stdin.on("end", () => process.exit(0));
} else if (!["--version", "features", "login"].includes(args[0])) {
  console.error("fake codex: unhandled " + args.join(" "));
  process.exit(9);
}
`;

const cleanups = [];
after(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function authHome(root) {
  const home = join(root, "codex-home");
  mkdirSync(home);
  writeFileSync(join(home, "auth.json"), JSON.stringify({
    tokens: { access_token: ACCESS_TOKEN, refresh_token: REFRESH_TOKEN, id_token: ID_TOKEN },
    last_refresh: "2026-11-27T00:00:00Z",
  }));
  return home;
}

function fixture(env = {}) {
  const root = tempDir("codex-preflight-fixture-");
  const fakePath = join(root, "fake-codex.mjs");
  writeFileSync(fakePath, FAKE_CODEX_SOURCE);
  return {
    env: { TALK_CODEX_BINARY: fakePath, CODEX_HOME: authHome(root), ...env },
    fakePath,
    root,
  };
}

function runPreflight(env) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [PREFLIGHT, "--json"], {
      env: { ...process.env, ...env },
      shell: false,
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", rejectPromise);
    child.on("close", (code) => resolvePromise({ code, stdout, stderr }));
  });
}

function parseJson(run) {
  try {
    return JSON.parse(run.stdout);
  } catch {
    assert.fail(`preflight stdout is not JSON\nstdout: ${run.stdout}\nstderr: ${run.stderr}`);
  }
}

function assertNoTokenLeak(run) {
  for (const [name, value] of Object.entries({ ACCESS_TOKEN, REFRESH_TOKEN, ID_TOKEN })) {
    assert.ok(!run.stdout.includes(value), `${name} leaked to stdout`);
    assert.ok(!run.stderr.includes(value), `${name} leaked to stderr`);
  }
}

function assertError(run, code) {
  assert.equal(run.code, 1, `expected exit 1, stderr: ${run.stderr}`);
  const body = parseJson(run);
  assert.equal(body.ok, false);
  assert.equal(body.error.code, code);
  assertNoTokenLeak(run);
  return body;
}

describe("codex realtime V3 preflight", () => {
  it("rejects a codex older than 0.160.0 with CODEX_UNSUPPORTED_VERSION", { timeout: 60_000 }, async () => {
    const fake = fixture({ FAKE_CODEX_VERSION: "0.154.0" });
    assertError(await runPreflight(fake.env), "CODEX_UNSUPPORTED_VERSION");
  });

  it("rejects an empty CODEX_HOME with CODEX_AUTH_MISSING", { timeout: 60_000 }, async () => {
    const fake = fixture();
    const home = join(tempDir("codex-preflight-empty-"), "empty-home");
    mkdirSync(home);
    assertError(await runPreflight({ ...fake.env, CODEX_HOME: home }), "CODEX_AUTH_MISSING");
  });

  it("rejects a login status without ChatGPT with CODEX_AUTH_MISSING", { timeout: 60_000 }, async () => {
    const fake = fixture({ FAKE_LOGIN: "missing" });
    assertError(await runPreflight(fake.env), "CODEX_AUTH_MISSING");
  });

  it("rejects a plus plan with CODEX_PLAN_NOT_PRO", { timeout: 60_000 }, async () => {
    const fake = fixture({ FAKE_PLAN_TYPE: "plus" });
    assertError(await runPreflight(fake.env), "CODEX_PLAN_NOT_PRO");
  });

  it("rejects a schema without realtime V3 fields with CODEX_UNSUPPORTED_VERSION", { timeout: 60_000 }, async () => {
    const fake = fixture({ FAKE_SCHEMA_MODE: "no-v3" });
    assertError(await runPreflight(fake.env), "CODEX_UNSUPPORTED_VERSION");
  });

  it("rejects a V3 schema missing clientManagedHandoffs with CODEX_UNSUPPORTED_VERSION", { timeout: 60_000 }, async () => {
    const fake = fixture({ FAKE_SCHEMA_MODE: "missing-client-managed-handoffs" });
    const body = assertError(await runPreflight(fake.env), "CODEX_UNSUPPORTED_VERSION");
    assert.match(body.error.message, /clientManagedHandoffs/);
  });

  it("rejects a V3 schema missing delegationAckFiller with CODEX_UNSUPPORTED_VERSION", { timeout: 60_000 }, async () => {
    const fake = fixture({ FAKE_SCHEMA_MODE: "missing-delegation-ack-filler" });
    const body = assertError(await runPreflight(fake.env), "CODEX_UNSUPPORTED_VERSION");
    assert.match(body.error.message, /delegationAckFiller/);
  });

  it("rejects a missing TALK_CODEX_BINARY file with CODEX_CLI_MISSING", { timeout: 60_000 }, async () => {
    const fake = fixture();
    const missing = join(tempDir("codex-preflight-missing-"), "no-codex.exe");
    assertError(await runPreflight({ ...fake.env, TALK_CODEX_BINARY: missing }), "CODEX_CLI_MISSING");
  });

  it("accepts realtime_conversation with status removed and enabled true (codex 0.172.0)", {
    timeout: 120_000,
    skip: existsSync(VENV_PYTHON) ? false : "voice/.venv-webrtc is not provisioned",
  }, async () => {
    const fake = fixture({ FAKE_CODEX_VERSION: "0.172.0", FAKE_FEATURE_STATUS: "removed" });
    const tempRoot = tempDir("codex-preflight-removed-");
    const run = await runPreflight({ ...fake.env, TMP: tempRoot, TEMP: tempRoot, TMPDIR: tempRoot });
    assert.equal(run.code, 0, `stderr: ${run.stderr}`);
    const body = parseJson(run);
    assert.equal(body.ok, true);
    assert.equal(body.codexVersion, "0.172.0");
    assert.equal(body.realtimeV3Supported, true);
    assertNoTokenLeak(run);
  });

  it("rejects a realtime_conversation that is neither stable nor removed", {
    timeout: 120_000,
    skip: existsSync(VENV_PYTHON) ? false : "voice/.venv-webrtc is not provisioned",
  }, async () => {
    const fake = fixture({ FAKE_FEATURE_STATUS: "beta" });
    assertError(await runPreflight(fake.env), "CODEX_UNSUPPORTED_VERSION");
  });

  it("rejects a stable realtime_conversation with enabled false", {
    timeout: 120_000,
    skip: existsSync(VENV_PYTHON) ? false : "voice/.venv-webrtc is not provisioned",
  }, async () => {
    const fake = fixture({ FAKE_FEATURE_STATUS: "stable", FAKE_FEATURE_ENABLED: "false" });
    assertError(await runPreflight(fake.env), "CODEX_UNSUPPORTED_VERSION");
  });

  it("reports a pro account, V3 schema, aiortc, and redacted tokens", {
    timeout: 120_000,
    skip: existsSync(VENV_PYTHON) ? false : "voice/.venv-webrtc is not provisioned",
  }, async () => {
    const fake = fixture();
    const tempRoot = tempDir("codex-preflight-temp-");
    const run = await runPreflight({ ...fake.env, TMP: tempRoot, TEMP: tempRoot, TMPDIR: tempRoot });
    assert.equal(run.code, 0, `stderr: ${run.stderr}`);
    const body = parseJson(run);
    assert.equal(body.ok, true);
    assert.equal(body.codexVersion, "0.160.0");
    assert.equal(body.codexBinary.source, "TALK_CODEX_BINARY");
    assert.equal(body.authMode, "chatgpt");
    assert.equal(body.planType, "pro");
    assert.equal(body.loginStatus, "Logged in using ChatGPT");
    assert.equal(body.realtimeV3Supported, true);
    assert.equal(body.clientManagedHandoffsSupported, true);
    assert.equal(body.delegationAckFillerSupported, true);
    assert.equal(body.webrtcTransportSupported, true);
    assert.equal(body.aiortcReady, true);
    assert.equal(body.tokensRedacted, true);
    assert.equal(body.schemaProbe.experimentalFlagRequired, true);
    assert.match(body.webrtc.packages.aiortc, /^\d+\.\d+\.\d+/);
    assert.equal(readdirSync(tempRoot).filter((name) => name.startsWith("codex-live-preflight-")).length, 0);
    assertNoTokenLeak(run);
  });
});

class FakeAppServer extends EventEmitter {
  constructor({ answerAccount = true, ignoreTerm = false, neverExit = false } = {}) {
    super();
    this.pid = 4242;
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.stdin = { write: (line) => this.handle(JSON.parse(line)) };
    this.signals = [];
    this.answerAccount = answerAccount;
    this.ignoreTerm = ignoreTerm;
    this.neverExit = neverExit;
    this.exited = false;
  }

  handle(message) {
    if (message.method === "initialize") {
      this.reply({ id: message.id, result: { userAgent: "fake", codexHome: "", platformFamily: "windows", platformOs: "windows" } });
    } else if (message.method === "account/read" && this.answerAccount) {
      setImmediate(() => this.reply({
        id: message.id,
        result: { account: { type: "chatgpt", email: null, planType: "pro" }, requiresOpenaiAuth: true },
      }));
    }
  }

  reply(message) {
    this.stdout.write(`${JSON.stringify(message)}\n`);
  }

  kill(signal = "SIGTERM") {
    this.signals.push(signal);
    if (!this.neverExit && (signal === "SIGKILL" || !this.ignoreTerm)) setImmediate(() => this.emitExit());
    return true;
  }

  emitExit() {
    if (this.exited) return;
    this.exited = true;
    this.emit("exit", 0);
    this.emit("close", 0);
  }
}

describe("account probe exit join", () => {
  it("settles only after the app-server exit is observed", { timeout: 5_000 }, async () => {
    const child = new FakeAppServer();
    const order = [];
    child.on("exit", () => order.push("exit"));
    const result = await readAccount({ command: "fake", args: [] }, {}, {
      spawn: () => child,
      termination: { graceMs: 30, hardMs: 500 },
    });
    assert.equal(result.account.planType, "pro");
    assert.equal(child.exited, true);
    assert.deepEqual(order, ["exit"]);
    assert.deepEqual(child.signals, ["SIGTERM"]);
  });

  it("escalates to SIGKILL for an app-server that ignores SIGTERM and still returns the account", { timeout: 5_000 }, async () => {
    const child = new FakeAppServer({ ignoreTerm: true });
    const result = await readAccount({ command: "fake", args: [] }, {}, {
      spawn: () => child,
      termination: { graceMs: 20, hardMs: 500 },
    });
    assert.equal(child.exited, true);
    assert.deepEqual(child.signals, ["SIGTERM", "SIGKILL"]);
    assert.equal(result.account.planType, "pro");
  });

  it("settles the timeout path with CODEX_AUTH_MISSING after killing a SIGTERM-ignoring app-server", { timeout: 5_000 }, async () => {
    const child = new FakeAppServer({ answerAccount: false, ignoreTerm: true });
    await assert.rejects(
      readAccount({ command: "fake", args: [] }, {}, {
        spawn: () => child,
        timeoutMs: 40,
        termination: { graceMs: 20, hardMs: 500 },
      }),
      (error) => error.code === "CODEX_AUTH_MISSING" && /timed out/.test(error.message),
    );
    assert.equal(child.exited, true);
    assert.deepEqual(child.signals, ["SIGTERM", "SIGKILL"]);
  });

  it("rejects with CODEX_TEARDOWN_UNCONFIRMED and never returns the recorded success when exit is never observed", { timeout: 5_000 }, async () => {
    const child = new FakeAppServer({ ignoreTerm: true, neverExit: true });
    await assert.rejects(
      readAccount({ command: "fake", args: [] }, {}, {
        spawn: () => child,
        termination: { graceMs: 20, hardMs: 40 },
      }),
      (error) => error.code === "CODEX_TEARDOWN_UNCONFIRMED"
        && error.message.includes(`pid ${child.pid}`)
        && /SIGTERM/.test(error.message)
        && /SIGKILL/.test(error.message),
    );
    assert.equal(child.exited, false);
    assert.deepEqual(child.signals, ["SIGTERM", "SIGKILL"]);
  });
});

describe("optionalAudio schema capability probe", () => {
  const ALL_OFF = Object.freeze({
    turnDetectionField: null,
    semanticVadSupported: false,
    noiseReductionField: null,
    farFieldSupported: false,
    speedField: null,
  });

  it("dereferences $ref/anyOf/oneOf for camelCase and snake_case optionalAudio properties and enums", () => {
    const camel = analyzeRealtimeSchema({
      definitions: {
        RealtimeConversationVersion: { enum: ["v1", "v2", "v3"], type: "string" },
        ThreadRealtimeStartTransport: {
          oneOf: [{ properties: { type: { enum: ["webrtc"] }, sdp: { type: "string" } }, required: ["type", "sdp"] }],
        },
        TurnDetection: {
          oneOf: [
            { type: "object", properties: { type: { enum: ["server_vad"] } } },
            { $ref: "#/definitions/SemanticVad" },
          ],
        },
        SemanticVad: { type: "object", properties: { type: { enum: ["semantic_vad"] }, eagerness: { type: "string" } } },
        NoiseReduction: { type: "object", properties: { type: { $ref: "#/definitions/NoiseReductionType" } } },
        NoiseReductionType: { type: "string", enum: ["near_field", "far_field"] },
      },
      properties: {
        threadId: { type: "string" },
        outputModality: { type: "string" },
        transport: { type: "object" },
        clientManagedHandoffs: { type: ["boolean", "null"] },
        delegationAckFiller: { type: ["boolean", "null"] },
        turnDetection: { anyOf: [{ $ref: "#/definitions/TurnDetection" }, { type: "null" }] },
        noiseReduction: { anyOf: [{ $ref: "#/definitions/NoiseReduction" }, { type: "null" }] },
        speed: { anyOf: [{ type: "number", minimum: 0.25, maximum: 1.5 }, { type: "null" }] },
      },
      required: ["threadId", "outputModality"],
    });
    assert.equal(camel.versionV3, true);
    assert.equal(camel.clientManagedHandoffs, true);
    assert.equal(camel.delegationAckFiller, true);
    assert.equal(camel.webrtcTransport, true);
    assert.equal(camel.threadIdRequired, true);
    assert.equal(camel.outputModalityRequired, true);
    assert.equal(Object.isFrozen(camel.optionalAudio), true);
    assert.deepEqual(camel.optionalAudio, {
      turnDetectionField: "turnDetection",
      semanticVadSupported: true,
      noiseReductionField: "noiseReduction",
      farFieldSupported: true,
      speedField: "speed",
    });

    const snake = analyzeRealtimeSchema({
      $defs: {
        TdSemantic: { allOf: [{ type: "object", properties: { type: { const: "semantic_vad" } } }] },
        NrType: { enum: ["near_field", "far_field"], type: "string" },
      },
      properties: {
        turn_detection: { anyOf: [{ $ref: "#/$defs/TdSemantic" }, { type: "null" }] },
        noise_reduction: { anyOf: [{ $ref: "#/$defs/NrType" }, { type: "null" }] },
        speed: { type: ["number", "null"] },
      },
    });
    assert.deepEqual(snake.optionalAudio, {
      turnDetectionField: "turn_detection",
      semanticVadSupported: true,
      noiseReductionField: "noise_reduction",
      farFieldSupported: true,
      speedField: "speed",
    });
  });

  it("reports property names without enum flags when semantic_vad or far_field are absent", () => {
    const partial = analyzeRealtimeSchema({
      properties: {
        turnDetection: { type: "object", properties: { type: { enum: ["server_vad"] } } },
        noiseReduction: { type: "object", properties: { type: { enum: ["near_field"] } } },
      },
    });
    assert.deepEqual(partial.optionalAudio, {
      turnDetectionField: "turnDetection",
      semanticVadSupported: false,
      noiseReductionField: "noiseReduction",
      farFieldSupported: false,
      speedField: null,
    });
  });

  it("reports all optionalAudio fields null/false on malformed, dangling, cyclic, or empty schemas", () => {
    const cyclic = { definitions: {}, properties: {} };
    cyclic.definitions.Loop = { $ref: "#/definitions/Loop" };
    cyclic.properties.turnDetection = { $ref: "#/definitions/Loop" };
    const selfObj = {};
    selfObj.anyOf = [selfObj];

    const cases = [
      ["null", null],
      ["undefined", undefined],
      ["string", "not-a-schema"],
      ["array", []],
      ["non-object containers", { properties: null, definitions: 7, required: "bad" }],
      ["dangling refs and empty combinators", {
        properties: {
          turnDetection: { $ref: "#/definitions/Missing" },
          noiseReduction: { anyOf: [] },
          speed: { oneOf: [] },
        },
      }],
      ["null and wrong primitive types", {
        properties: {
          turnDetection: { type: "null" },
          noiseReduction: { type: "boolean" },
          speed: { type: "string" },
        },
      }],
      ["cyclic $ref", cyclic],
      ["cyclic JS object", { properties: { turnDetection: selfObj } }],
    ];
    for (const [label, schema] of cases) {
      assert.deepEqual(analyzeRealtimeSchema(schema).optionalAudio, ALL_OFF, label);
    }
  });

  it("reports all optionalAudio fields null/false through runPreflight on a 0.172.0-shaped schema", {
    timeout: 120_000,
    skip: existsSync(VENV_PYTHON) ? false : "voice/.venv-webrtc is not provisioned",
  }, async () => {
    const fake = fixture({ FAKE_CODEX_VERSION: "0.172.0", FAKE_FEATURE_STATUS: "removed" });
    const tempRoot = tempDir("codex-preflight-opt-audio-");
    const run = await runPreflight({ ...fake.env, TMP: tempRoot, TEMP: tempRoot, TMPDIR: tempRoot });
    assert.equal(run.code, 0, `stderr: ${run.stderr}`);
    const body = parseJson(run);
    assert.deepEqual(body.optionalAudio, ALL_OFF);
    assert.deepEqual(body.schema.optionalAudio, ALL_OFF);
    assertNoTokenLeak(run);
  });
});
