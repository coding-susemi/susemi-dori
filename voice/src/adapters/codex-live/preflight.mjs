// allow: SIZE_OK - one ordered pre-flight gate; every probe shares a single typed error model and must
// run in one process because later todos import this gate as the baseline contract.
// Read-only pre-flight gate for the Codex Realtime V3 voice lane (plan Todo 1): resolves the local
// Codex CLI, proves a ChatGPT Pro login, checks the experimental V3 schema, and smoke-tests the
// isolated aiortc venv. It never writes auth.json, never prints token material, and never starts a
// realtime call, microphone capture, or WebRTC offer.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

export const MIN_CODEX_VERSION = Object.freeze([0, 160, 0]);
export const PREFLIGHT_ERROR_CODES = Object.freeze([
  "CODEX_CLI_MISSING",
  "CODEX_UNSUPPORTED_VERSION",
  "CODEX_AUTH_MISSING",
  "CODEX_PLAN_NOT_PRO",
  "WEBRTC_ENV_MISSING",
  "CODEX_PREFLIGHT_TOKEN_LEAK",
  "CODEX_PREFLIGHT_BAD_ARGUMENT",
  "CODEX_TEARDOWN_UNCONFIRMED",
]);
const VOICE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const LEGACY_CODEX_HOME = "C:/Users/USER/.codex";
const APP_SERVER_TIMEOUT_MS = 20_000;
const COMMAND_TIMEOUT_MS = 60_000;
const SCHEMA_EXPERIMENTAL_NOTE =
  "Without --experimental, codex-cli 0.160.0 omits clientManagedHandoffs, delegationAckFiller, and ThreadRealtimeStartParams.";

export class PreflightError extends Error {
  /** @param {typeof PREFLIGHT_ERROR_CODES[number]} code */
  constructor(code, message, detail = {}) {
    super(`${code}: ${message}`);
    this.name = "PreflightError";
    this.code = code;
    this.detail = detail;
  }
}

function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function firstLine(text) {
  return String(text ?? "").split(/\r?\n/)[0].slice(0, 200);
}

function runnerFor(path) {
  if (/\.(?:c|m)?js$/i.test(path)) return { command: process.execPath, args: [path], target: path };
  if (/\.(?:cmd|bat)$/i.test(path)) {
    const match = /%dp0%\\([^"\r\n]*codex\.js)/i.exec(readFileSync(path, "utf8"));
    const script = match ? join(dirname(path), match[1].replace(/\\/g, "/")) : null;
    if (!script || !isFile(script)) {
      throw new PreflightError("CODEX_CLI_MISSING", `cannot resolve the node target inside ${path}`);
    }
    return { command: process.execPath, args: [script], target: script };
  }
  return { command: path, args: [], target: path };
}

export function resolveCodexBinary(env = process.env) {
  const explicit = env.TALK_CODEX_BINARY?.trim();
  if (explicit) {
    const path = resolve(explicit);
    if (!isFile(path)) throw new PreflightError("CODEX_CLI_MISSING", `TALK_CODEX_BINARY points at a missing file: ${path}`);
    return { source: "TALK_CODEX_BINARY", path, ...runnerFor(path) };
  }
  const probe = spawnSync(process.platform === "win32" ? "where.exe" : "which", ["codex"], {
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    timeout: 5_000,
  });
  const found = probe.status === 0 ? probe.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean) : [];
  const chosen = found.find((path) => /\.cmd$/i.test(path)) ?? found.find((path) => /\.exe$/i.test(path)) ?? found.find(isFile);
  if (chosen) return { source: "PATH", path: chosen, ...runnerFor(chosen) };
  const fallback = env.APPDATA ? join(env.APPDATA, "npm", "codex.cmd") : null;
  if (fallback && isFile(fallback)) return { source: "npm-fallback", path: fallback, ...runnerFor(fallback) };
  throw new PreflightError("CODEX_CLI_MISSING", "codex not found via TALK_CODEX_BINARY, where codex, or %APPDATA%/npm/codex.cmd");
}

function runSync(runner, args, env, timeoutMs = COMMAND_TIMEOUT_MS) {
  const result = spawnSync(runner.command, [...runner.args, ...args], {
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    env,
  });
  if (result.error) throw new PreflightError("CODEX_CLI_MISSING", `could not run codex (${result.error.code ?? result.error.message})`);
  return result;
}

export function parseCodexVersion(text) {
  const match = /codex-cli\s+(\d+)\.(\d+)\.(\d+)/i.exec(String(text)) ?? /(\d+)\.(\d+)\.(\d+)/.exec(String(text));
  return match ? match.slice(1, 4).map(Number) : null;
}

function compareVersions(found, minimum) {
  for (let index = 0; index < minimum.length; index += 1) {
    if (found[index] !== minimum[index]) return found[index] - minimum[index];
  }
  return 0;
}

function readCodexVersion(runner, env) {
  const result = runSync(runner, ["--version"], env);
  if (result.status !== 0) throw new PreflightError("CODEX_CLI_MISSING", `codex --version exited ${result.status}`);
  const found = parseCodexVersion(`${result.stdout}\n${result.stderr}`);
  if (!found) throw new PreflightError("CODEX_CLI_MISSING", "codex --version printed no semantic version");
  if (compareVersions(found, MIN_CODEX_VERSION) < 0) {
    throw new PreflightError("CODEX_UNSUPPORTED_VERSION", `codex ${found.join(".")} is older than 0.160.0`);
  }
  return found.join(".");
}

function resolveCodexHome(env) {
  if (env.CODEX_HOME?.trim()) return resolve(env.CODEX_HOME.trim());
  const profile = join(env.USERPROFILE || homedir(), ".codex");
  if (isFile(join(profile, "auth.json"))) return profile;
  return isFile(join(LEGACY_CODEX_HOME, "auth.json")) ? LEGACY_CODEX_HOME : profile;
}

function collectSecrets(value, key = "") {
  if (typeof value === "string") return value.length >= 6 && /token|secret|key/i.test(key) ? [value] : [];
  if (Array.isArray(value)) return value.flatMap((item) => collectSecrets(item, key));
  if (value && typeof value === "object") {
    return Object.entries(value).flatMap(([name, child]) => collectSecrets(child, name));
  }
  return [];
}

function readAuth(codexHome) {
  const authPath = join(codexHome, "auth.json");
  if (!isFile(authPath)) throw new PreflightError("CODEX_AUTH_MISSING", `no auth.json under CODEX_HOME ${codexHome}`);
  const raw = readFileSync(authPath, "utf8");
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new PreflightError("CODEX_AUTH_MISSING", "auth.json is not valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new PreflightError("CODEX_AUTH_MISSING", "auth.json is not an object");
  }
  const hasChatgptTokens = typeof parsed.tokens?.access_token === "string" && parsed.tokens.access_token.length > 0;
  if (!hasChatgptTokens) {
    const apiKey = typeof parsed.OPENAI_API_KEY === "string" && parsed.OPENAI_API_KEY.length > 0;
    throw new PreflightError("CODEX_AUTH_MISSING", apiKey ? "auth.json is API-key mode, not ChatGPT login" : "auth.json carries no ChatGPT tokens");
  }
  return { secrets: collectSecrets(parsed) };
}

function readLoginStatus(runner, env) {
  const result = runSync(runner, ["login", "status"], env);
  if (result.status !== 0 || !/logged in using chatgpt/i.test(`${result.stdout}\n${result.stderr}`)) {
    throw new PreflightError("CODEX_AUTH_MISSING", "codex login status does not report a ChatGPT login");
  }
  return "Logged in using ChatGPT";
}

export function readAccount(runner, env, options = {}) {
  const spawnChild = options.spawn ?? spawn;
  const timeoutMs = options.timeoutMs ?? APP_SERVER_TIMEOUT_MS;
  const graceMs = options.termination?.graceMs ?? 1_000;
  const hardMs = options.termination?.hardMs ?? 5_000;
  const child = spawnChild(runner.command, [...runner.args, "app-server", "--listen", "stdio://"], {
    shell: false,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
    env,
  });
  return new Promise((resolvePromise, rejectPromise) => {
    let outcome = null;
    let stopping = false;
    let exited = false;
    let finished = false;
    let timeoutTimer = null;
    let graceTimer = null;
    let hardTimer = null;

    const settle = (teardownError = null) => {
      if (finished || (!exited && !teardownError)) return;
      finished = true;
      clearTimeout(timeoutTimer);
      clearTimeout(graceTimer);
      clearTimeout(hardTimer);
      const final = teardownError ? { error: teardownError } : outcome ?? { error: new PreflightError("CODEX_AUTH_MISSING", "app-server exited before account/read answered") };
      if (final.error) rejectPromise(final.error);
      else resolvePromise(final.value);
    };
    const record = (error, value) => {
      if (!outcome) outcome = error ? { error } : { value };
    };
    const markExited = (code) => {
      if (exited) return;
      exited = true;
      if (!outcome) {
        record(new PreflightError("CODEX_AUTH_MISSING", `app-server exited ${code ?? "unknown"} before account/read answered`));
      }
      settle();
    };
    const stop = () => {
      if (stopping) return;
      stopping = true;
      clearTimeout(timeoutTimer);
      if (exited) {
        settle();
        return;
      }
      child.kill();
      graceTimer = setTimeout(() => {
        if (!exited) child.kill("SIGKILL");
      }, graceMs);
      hardTimer = setTimeout(() => {
        if (!exited) {
          settle(new PreflightError(
            "CODEX_TEARDOWN_UNCONFIRMED",
            `app-server pid ${child.pid ?? "unknown"} did not exit or close after SIGTERM then SIGKILL`,
          ));
        }
      }, graceMs + hardMs);
    };

    child.on("error", (error) => {
      const failure = new PreflightError("CODEX_CLI_MISSING", `app-server spawn failed (${error.code ?? error.message})`);
      record(failure);
      if (child.pid === undefined) {
        settle(failure);
      } else {
        stop();
      }
    });
    child.on("exit", (code) => markExited(code));
    child.on("close", (code) => markExited(code));
    child.stderr.resume();
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on("line", (line) => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (message.id === 1 && message.error) {
        record(new PreflightError("CODEX_AUTH_MISSING", `initialize failed: ${firstLine(message.error.message)}`));
        stop();
      } else if (message.id === 1 && message.result) {
        child.stdin.write(`${JSON.stringify({ id: 2, method: "account/read", params: {} })}\n`);
      } else if (message.id === 2) {
        record(
          message.error ? new PreflightError("CODEX_AUTH_MISSING", `account/read failed: ${firstLine(message.error.message)}`) : null,
          message.result ?? {},
        );
        stop();
      }
    });
    timeoutTimer = setTimeout(() => {
      record(new PreflightError("CODEX_AUTH_MISSING", "account/read timed out"));
      stop();
    }, timeoutMs);
    const initialize = {
      id: 1,
      method: "initialize",
      params: {
        clientInfo: { name: "susemi-codex-live-preflight", version: "1.0.0" },
        capabilities: { experimentalApi: true },
      },
    };
    child.stdin.write(`${JSON.stringify(initialize)}\n`);
  });
}

async function readProAccount(runner, env) {
  const response = await readAccount(runner, env);
  const account = response.account;
  if (!account || account.type !== "chatgpt") {
    throw new PreflightError("CODEX_AUTH_MISSING", `account/read reports ${account ? String(account.type) : "no account"}`);
  }
  if (account.planType !== "pro") {
    throw new PreflightError("CODEX_PLAN_NOT_PRO", `account/read reports planType ${String(account.planType)}`);
  }
  return { authMode: account.type, planType: account.planType };
}

export function parseFeatureList(text) {
  const features = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    const match = /^(\S+)\s+(\S+)\s+(true|false)$/.exec(line.trim());
    if (match) features.set(match[1], { status: match[2], enabled: match[3] === "true" });
  }
  return features;
}

const OPTIONAL_AUDIO_TURN_DETECTION_KEYS = Object.freeze(["turnDetection", "turn_detection"]);
const OPTIONAL_AUDIO_NOISE_REDUCTION_KEYS = Object.freeze(["noiseReduction", "noise_reduction"]);
const OPTIONAL_AUDIO_SPEED_KEYS = Object.freeze(["speed"]);
const MAX_SCHEMA_VISITS = 256;

function isSchemaObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function resolveSchemaRef(root, ref) {
  if (!isSchemaObject(root) || typeof ref !== "string" || !ref.startsWith("#/")) return null;
  let cursor = root;
  for (const rawPart of ref.slice(2).split("/")) {
    if (!isSchemaObject(cursor)) return null;
    const key = rawPart.replace(/~1/g, "/").replace(/~0/g, "~");
    if (!Object.hasOwn(cursor, key)) return null;
    cursor = cursor[key];
  }
  return isSchemaObject(cursor) ? cursor : null;
}

function expandSchemaVariants(root, node) {
  if (!isSchemaObject(root) || !isSchemaObject(node)) return [];
  const variants = [];
  const active = new Set();
  let visits = 0;
  const visit = (current) => {
    if (!isSchemaObject(current) || active.has(current) || visits >= MAX_SCHEMA_VISITS) return;
    visits += 1;
    active.add(current);
    try {
      variants.push(current);
      if (typeof current.$ref === "string") visit(resolveSchemaRef(root, current.$ref));
      for (const keyword of ["anyOf", "oneOf", "allOf"]) {
        if (!Array.isArray(current[keyword])) continue;
        for (const branch of current[keyword]) visit(branch);
      }
    } finally {
      active.delete(current);
    }
  };
  visit(node);
  return variants;
}

function schemaTypeIncludes(node, target) {
  return node.type === target || (Array.isArray(node.type) && node.type.includes(target));
}

function variantsAllowDirectStringValue(variants, expected) {
  return variants.some(
    (variant) => (Array.isArray(variant.enum) && variant.enum.includes(expected)) || variant.const === expected,
  );
}

function variantsAllowTypePropertyValue(root, variants, expected) {
  return variants.some((variant) => {
    const typeNode = isSchemaObject(variant.properties) && Object.hasOwn(variant.properties, "type")
      ? variant.properties.type
      : null;
    return typeNode ? variantsAllowDirectStringValue(expandSchemaVariants(root, typeNode), expected) : false;
  });
}

function isObjectField(variants) {
  return variants.some((variant) => isSchemaObject(variant.properties) || schemaTypeIncludes(variant, "object"));
}

function isNoiseReductionField(variants) {
  return isObjectField(variants) || variants.some(
    (variant) => (Array.isArray(variant.enum) && variant.enum.some((item) => typeof item === "string"))
      || typeof variant.const === "string"
      || schemaTypeIncludes(variant, "string"),
  );
}

function probeOptionalAudio(schema) {
  if (!isSchemaObject(schema) || !isSchemaObject(schema.properties)) {
    return Object.freeze({
      turnDetectionField: null,
      semanticVadSupported: false,
      noiseReductionField: null,
      farFieldSupported: false,
      speedField: null,
    });
  }
  const { properties } = schema;
  let turnDetectionField = null;
  let semanticVadSupported = false;
  for (const field of OPTIONAL_AUDIO_TURN_DETECTION_KEYS) {
    if (!Object.hasOwn(properties, field)) continue;
    const variants = expandSchemaVariants(schema, properties[field]);
    if (!isObjectField(variants)) continue;
    turnDetectionField = field;
    semanticVadSupported = variantsAllowTypePropertyValue(schema, variants, "semantic_vad");
    break;
  }
  let noiseReductionField = null;
  let farFieldSupported = false;
  for (const field of OPTIONAL_AUDIO_NOISE_REDUCTION_KEYS) {
    if (!Object.hasOwn(properties, field)) continue;
    const variants = expandSchemaVariants(schema, properties[field]);
    if (!isNoiseReductionField(variants)) continue;
    noiseReductionField = field;
    farFieldSupported = variantsAllowTypePropertyValue(schema, variants, "far_field")
      || variantsAllowDirectStringValue(variants, "far_field");
    break;
  }
  let speedField = null;
  for (const field of OPTIONAL_AUDIO_SPEED_KEYS) {
    if (!Object.hasOwn(properties, field)) continue;
    const variants = expandSchemaVariants(schema, properties[field]);
    const numeric = variants.some(
      (variant) => schemaTypeIncludes(variant, "number")
        || (Array.isArray(variant.enum) && variant.enum.some((item) => typeof item === "number" && Number.isFinite(item))),
    );
    if (!numeric) continue;
    speedField = field;
    break;
  }
  return Object.freeze({
    turnDetectionField,
    semanticVadSupported,
    noiseReductionField,
    farFieldSupported,
    speedField,
  });
}

export function analyzeRealtimeSchema(schema) {
  const root = isSchemaObject(schema) ? schema : {};
  const properties = isSchemaObject(root.properties) ? root.properties : {};
  const definitions = isSchemaObject(root.definitions) ? root.definitions : {};
  const versions = Array.isArray(definitions.RealtimeConversationVersion?.enum)
    ? definitions.RealtimeConversationVersion.enum
    : [];
  const transports = Array.isArray(definitions.ThreadRealtimeStartTransport?.oneOf)
    ? definitions.ThreadRealtimeStartTransport.oneOf
    : [];
  const webrtcTransport = Object.hasOwn(properties, "transport") && transports.some(
    (transport) => isSchemaObject(transport)
      && (Array.isArray(transport.properties?.type?.enum) ? transport.properties.type.enum : []).includes("webrtc")
      && (Array.isArray(transport.required) ? transport.required : []).includes("sdp"),
  );
  const required = Array.isArray(root.required) ? root.required : [];
  return {
    versionV3: versions.includes("v3"),
    clientManagedHandoffs: Object.hasOwn(properties, "clientManagedHandoffs"),
    delegationAckFiller: Object.hasOwn(properties, "delegationAckFiller"),
    webrtcTransport,
    threadIdRequired: required.includes("threadId"),
    outputModalityRequired: required.includes("outputModality"),
    optionalAudio: probeOptionalAudio(root),
  };
}

function readGeneratedSchema(outDir) {
  const direct = join(outDir, "v2", "ThreadRealtimeStartParams.json");
  if (isFile(direct)) return JSON.parse(readFileSync(direct, "utf8"));
  const aggregate = join(outDir, "codex_app_server_protocol.v2.schemas.json");
  if (isFile(aggregate)) {
    const definition = JSON.parse(readFileSync(aggregate, "utf8")).definitions?.ThreadRealtimeStartParams;
    if (definition) return definition;
  }
  throw new PreflightError("CODEX_UNSUPPORTED_VERSION", "experimental schema bundle has no ThreadRealtimeStartParams");
}

function readRealtimeSchema(runner, env) {
  const outDir = mkdtempSync(join(tmpdir(), "codex-live-preflight-"));
  try {
    const args = ["app-server", "generate-json-schema", "--experimental", "--out", outDir];
    const result = runSync(runner, args, env, APP_SERVER_TIMEOUT_MS + COMMAND_TIMEOUT_MS);
    if (result.status !== 0) {
      throw new PreflightError("CODEX_UNSUPPORTED_VERSION", `generate-json-schema failed: ${firstLine(result.stderr)}`);
    }
    return readGeneratedSchema(outDir);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}

function checkWebrtcVenv(env) {
  const python = env.TALK_WEBRTC_PYTHON?.trim()
    ? resolve(env.TALK_WEBRTC_PYTHON.trim())
    : process.platform === "win32"
      ? join(VOICE_ROOT, ".venv-webrtc", "Scripts", "python.exe")
      : join(VOICE_ROOT, ".venv-webrtc", "bin", "python");
  if (!isFile(python)) throw new PreflightError("WEBRTC_ENV_MISSING", `isolated webrtc venv python not found at ${python}`);
  const probe = "import json, aiortc, av, numpy; print(json.dumps({'aiortc': aiortc.__version__, 'av': av.__version__, 'numpy': numpy.__version__}))";
  const result = spawnSync(python, ["-c", probe], {
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    timeout: COMMAND_TIMEOUT_MS,
    env,
  });
  if (result.status !== 0) throw new PreflightError("WEBRTC_ENV_MISSING", `aiortc import smoke failed: ${firstLine(result.stderr)}`);
  try {
    return { python, packages: JSON.parse(result.stdout.trim()) };
  } catch {
    throw new PreflightError("WEBRTC_ENV_MISSING", "aiortc import smoke printed no version JSON");
  }
}

function assertV3Schema(capabilities) {
  const missing = [];
  if (!capabilities.versionV3) missing.push("version v3");
  if (!capabilities.webrtcTransport) missing.push("transport webrtc+sdp");
  if (!capabilities.threadIdRequired) missing.push("required threadId");
  if (!capabilities.outputModalityRequired) missing.push("required outputModality");
  if (!capabilities.clientManagedHandoffs) missing.push("clientManagedHandoffs field");
  if (!capabilities.delegationAckFiller) missing.push("delegationAckFiller field");
  if (missing.length > 0) {
    throw new PreflightError("CODEX_UNSUPPORTED_VERSION", `ThreadRealtimeStartParams lacks ${missing.join(", ")}`);
  }
}

export async function runPreflight(env = process.env) {
  const binary = resolveCodexBinary(env);
  const codexVersion = readCodexVersion(binary, env);
  const codexHome = resolveCodexHome(env);
  const auth = readAuth(codexHome);
  const childEnv = { ...env, CODEX_HOME: codexHome };
  const loginStatus = readLoginStatus(binary, childEnv);
  const account = await readProAccount(binary, childEnv);
  const featuresResult = runSync(binary, ["features", "list"], childEnv);
  if (featuresResult.status !== 0) throw new PreflightError("CODEX_UNSUPPORTED_VERSION", `codex features list exited ${featuresResult.status}`);
  const realtimeConversation = parseFeatureList(featuresResult.stdout).get("realtime_conversation");
  // codex 0.172.0 promoted the realtime conversation out of the experimental gate: the feature
  // now reports status "removed" with enabled true. Accept both the stable flag and the
  // promoted/removed flag, but never a disabled or unknown feature.
  const promoted = realtimeConversation?.status === "stable" || realtimeConversation?.status === "removed";
  if (!realtimeConversation || !promoted || !realtimeConversation.enabled) {
    throw new PreflightError("CODEX_UNSUPPORTED_VERSION", "realtime_conversation is not stable/removed and enabled");
  }
  const capabilities = analyzeRealtimeSchema(readRealtimeSchema(binary, childEnv));
  assertV3Schema(capabilities);
  const webrtc = checkWebrtcVenv(env);
  const report = {
    ok: true,
    generatedAt: new Date().toISOString(),
    codexVersion,
    codexBinary: { source: binary.source, path: binary.path, target: binary.target },
    codexHome,
    authMode: account.authMode,
    planType: account.planType,
    loginStatus,
    realtimeConversation,
    schema: capabilities,
    schemaProbe: {
      command: "codex app-server generate-json-schema --experimental --out <tmp>",
      experimentalFlagRequired: true,
      note: SCHEMA_EXPERIMENTAL_NOTE,
    },
    realtimeV3Supported: true,
    clientManagedHandoffsSupported: capabilities.clientManagedHandoffs,
    delegationAckFillerSupported: capabilities.delegationAckFiller,
    webrtcTransportSupported: capabilities.webrtcTransport,
    optionalAudio: capabilities.optionalAudio,
    aiortcReady: true,
    webrtc,
    limits: { realtimeCallStarted: false, realtimeAvailabilityObservedIn: "F3 live call" },
  };
  const serialized = JSON.stringify(report);
  report.tokensRedacted = auth.secrets.every((secret) => !serialized.includes(secret));
  if (!report.tokensRedacted) throw new PreflightError("CODEX_PREFLIGHT_TOKEN_LEAK", "preflight report contains auth material");
  return report;
}

function parseArgs(argv) {
  const options = { json: false, baseline: null, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--json") options.json = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--baseline") {
      const value = argv[index + 1];
      if (!value) throw new PreflightError("CODEX_PREFLIGHT_BAD_ARGUMENT", "--baseline needs a file path");
      options.baseline = value;
      index += 1;
    } else throw new PreflightError("CODEX_PREFLIGHT_BAD_ARGUMENT", `unknown argument ${arg}`);
  }
  return options;
}

function printText(report) {
  const packages = report.webrtc.packages;
  console.log(`codex ${report.codexVersion} (${report.codexBinary.source}: ${report.codexBinary.path})`);
  console.log(`auth ${report.authMode}/${report.planType} (${report.loginStatus})`);
  console.log(`realtime_conversation ${report.realtimeConversation.status}/${report.realtimeConversation.enabled}`);
  console.log(`schema v3=${report.schema.versionV3} handoffs=${report.schema.clientManagedHandoffs} ackFiller=${report.schema.delegationAckFiller} webrtc=${report.schema.webrtcTransport}`);
  console.log(`aiortc ${packages.aiortc} / av ${packages.av} / numpy ${packages.numpy}`);
  console.log(`tokensRedacted ${report.tokensRedacted}`);
}

async function main() {
  let options = { json: false, baseline: null, help: false };
  try {
    options = parseArgs(process.argv.slice(2));
    if (options.help) {
      console.log("usage: node voice/src/adapters/codex-live/preflight.mjs [--json] [--baseline <file>]");
      return;
    }
    const report = await runPreflight();
    if (options.baseline) {
      const baselinePath = resolve(options.baseline);
      mkdirSync(dirname(baselinePath), { recursive: true });
      writeFileSync(baselinePath, `${JSON.stringify(report, null, 2)}\n`);
      report.baselinePath = baselinePath;
    }
    if (options.json) console.log(JSON.stringify(report, null, 2));
    else printText(report);
  } catch (error) {
    const code = error instanceof PreflightError ? error.code : "PREFLIGHT_INTERNAL";
    const message = error instanceof Error ? error.message : String(error);
    if (options.json) process.stdout.write(`${JSON.stringify({ ok: false, error: { code, message, detail: error.detail ?? {} } }, null, 2)}\n`);
    process.stderr.write(`${code}: ${message}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
