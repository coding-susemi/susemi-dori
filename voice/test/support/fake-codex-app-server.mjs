// allow: SIZE_OK - one deterministic protocol simulator: every broker failure mode shares the same
// stdin/stdout state and one scenario config; splitting it would duplicate the protocol loop.
// Deterministic stand-in for `codex app-server --listen stdio://` (plan Todo 2 test support).
// It speaks the LF-delimited JSON protocol without a `jsonrpc` field, records every received
// message and boot probe to FAKE_CODEX_LOG, and simulates each failure the broker must classify.
// It never touches auth material: the env probe records booleans only, and every secret-shaped
// value stays in the test process.
import { appendFileSync, mkdirSync, readdirSync } from "node:fs";
import { createInterface } from "node:readline";
import { dirname, join } from "node:path";

const logPath = process.env.FAKE_CODEX_LOG ?? "";
if (logPath) mkdirSync(dirname(logPath), { recursive: true });

function log(entry) {
  if (!logPath) return;
  appendFileSync(logPath, `${JSON.stringify(entry)}\n`);
}

const config = {
  userAgent: process.env.FAKE_CODEX_USER_AGENT ?? "codex-cli/0.160.0",
  threadMode: process.env.FAKE_CODEX_THREAD_MODE ?? "ok",
  realtimeMode: process.env.FAKE_CODEX_REALTIME_MODE ?? "ok",
  realtimeOrder: process.env.FAKE_CODEX_REALTIME_ORDER ?? "after",
  backingMode: process.env.FAKE_CODEX_BACKING_MODE ?? "none",
  exitMode: process.env.FAKE_CODEX_EXIT_MODE ?? "none",
  errorDelayMs: Number(process.env.FAKE_CODEX_ERROR_DELAY_MS ?? "30"),
  quotaMessage: process.env.FAKE_CODEX_QUOTA_MESSAGE ?? "You've hit your usage limit for ChatGPT Pro realtime voice.",
  strictArgv: process.env.FAKE_CODEX_STRICT_ARGV === "1",
  strictCwd: process.env.FAKE_CODEX_STRICT_CWD === "1",
  strictEnv: process.env.FAKE_CODEX_STRICT_ENV === "1",
  requireInitialized: process.env.FAKE_CODEX_REQUIRE_INITIALIZED === "1",
};

const expectedArgv = [
  "app-server",
  "--listen",
  "stdio://",
  "--enable",
  "realtime_conversation",
  "--disable",
  "apps",
  "--disable",
  "plugins",
  "--disable",
  "shell_tool",
  "--disable",
  "unified_exec",
  "--disable",
  "browser_use",
  "--disable",
  "computer_use",
  "--disable",
  "image_generation",
  "--disable",
  "multi_agent",
  "--disable",
  "view_image",
  "--disable",
  "hooks",
  "-c",
  "model_provider=openai",
  "-c",
  'web_search="disabled"',
  "-c",
  "suppress_unstable_features_warning=true",
];

function safeEntries() {
  try {
    return readdirSync(process.cwd());
  } catch {
    return null;
  }
}

const argv = process.argv.slice(2);
const cwdEntries = safeEntries();
const envProbe = {
  openaiApiKey: Object.hasOwn(process.env, "OPENAI_API_KEY"),
  codexApiKey: Object.hasOwn(process.env, "CODEX_API_KEY"),
  discordToken: Object.hasOwn(process.env, "SUSEMI_VOICE_DISCORD_TOKEN"),
  codexHome: process.env.CODEX_HOME ?? null,
};
log({ type: "boot", argv, cwd: process.cwd(), cwdEntries, envProbe });

const strictProblems = [];
if (config.strictEnv) {
  if (envProbe.openaiApiKey) strictProblems.push("OPENAI_API_KEY reached the child");
  if (envProbe.codexApiKey) strictProblems.push("CODEX_API_KEY reached the child");
  if (envProbe.discordToken) strictProblems.push("SUSEMI_VOICE_DISCORD_TOKEN reached the child");
}
if (config.strictCwd) {
  if (!cwdEntries || cwdEntries.length !== 0) strictProblems.push(`cwd is not empty: ${JSON.stringify(cwdEntries)}`);
  if (/codex-relay/i.test(process.cwd())) strictProblems.push("cwd is inside voice/codex-relay");
}
if (config.strictArgv && JSON.stringify(argv) !== JSON.stringify(expectedArgv)) {
  strictProblems.push(`argv mismatch: ${JSON.stringify(argv)}`);
}
if (strictProblems.length > 0) {
  log({ type: "strict-failure", problems: strictProblems });
  process.stderr.write(`fake app-server strict failure: ${strictProblems.join("; ")}\n`);
  process.exit(7);
}

if (process.env.FAKE_CODEX_STDERR_SECRET) {
  process.stderr.write(`fake app-server diagnostic ${process.env.FAKE_CODEX_STDERR_SECRET}\n`);
}
if (process.env.FAKE_CODEX_NOISE === "1") {
  process.stdout.write("not json\n\n[1,2]\n");
}
if (config.exitMode === "immediate") process.exit(2);

let threadId = "thread-1";
let initialized = false;

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
  log({ type: "server-message", message });
}

function respond(id, result) {
  send({ id, result });
}

function respondError(id, message) {
  send({ id, error: { code: -32000, message } });
}

function sendStarted(version = "v3", id = threadId) {
  send({
    method: "thread/realtime/started",
    params: { threadId: id, version, realtimeSessionId: "session-1" },
  });
}

function sendSdp(id = threadId, sdp = "v=0\r\no=codex-answer\r\ns=-\r\n") {
  send({ method: "thread/realtime/sdp", params: { threadId: id, sdp } });
}

function sendTurnStarted(turn) {
  send({ method: "turn/started", params: { threadId, turn } });
}

function sendTurnCompleted(turn) {
  send({ method: "turn/completed", params: { threadId, turn } });
}

function completedTurn(status, items = []) {
  return { id: "turn-1", items, status, startedAt: 1, completedAt: 2, durationMs: 1 };
}

function startBacking() {
  if (config.backingMode === "none") return;
  if (config.backingMode === "reversed") {
    sendTurnCompleted(completedTurn("interrupted"));
    sendTurnStarted({ id: "turn-1", items: [], status: "interrupted" });
    return;
  }
  const turnId = config.backingMode === "empty-turn-id" ? "" : "turn-1";
  sendTurnStarted({ id: turnId, items: [], status: "inProgress" });
  if (config.backingMode === "duplicate") {
    sendTurnStarted({ id: "turn-1", items: [], status: "inProgress" });
  }
  if (config.backingMode === "tool-item") {
    setImmediate(() => {
      send({
        method: "item/started",
        params: {
          threadId,
          turnId: "turn-1",
          item: { id: "item-1", type: "commandExecution", status: "inProgress" },
        },
      });
    });
  }
  if (config.backingMode === "approval-request") {
    setImmediate(() => {
      send({
        id: 900,
        method: "item/commandExecution/requestApproval",
        params: {
          threadId,
          turnId: "turn-1",
          itemId: "item-1",
          command: "echo fake",
          cwd: process.cwd(),
          reason: null,
        },
      });
    });
  }
  if (config.backingMode === "immediate-settle") {
    setImmediate(() => sendTurnCompleted(completedTurn("interrupted")));
  }
}

function settleOnInterrupt() {
  switch (config.backingMode) {
    case "interrupt":
    case "duplicate":
    case "tool-item":
    case "approval-request":
      setImmediate(() => sendTurnCompleted(completedTurn("interrupted")));
      break;
    case "complete":
      setImmediate(() => sendTurnCompleted(completedTurn("completed", [{ id: "item-1", type: "commandExecution", status: "completed" }])));
      break;
    case "failed":
      setImmediate(() => sendTurnCompleted(completedTurn("failed")));
      break;
    default:
      break;
  }
}

function runSteps(steps) {
  const next = () => {
    const step = steps.shift();
    if (!step) return;
    step();
    if (steps.length > 0) setImmediate(next);
  };
  setImmediate(next);
}

function realtimeNotifications() {
  const steps = [];
  const addStart = (version = "v3", id = threadId) => steps.push(() => sendStarted(version, id));
  const addSdp = (id = threadId) => steps.push(() => sendSdp(id));
  switch (config.realtimeMode) {
    case "wrong-thread":
      addStart("v3", "other-thread");
      addSdp("other-thread");
      break;
    case "wrong-version":
      addStart("v2");
      addSdp();
      break;
    case "no-started":
      addSdp();
      break;
    case "no-sdp":
      addStart();
      break;
    case "double-sdp":
      steps.push(() => {
        sendStarted();
        sendSdp();
        sendSdp();
      });
      break;
    case "closed":
      addStart();
      steps.push(() => send({ method: "thread/realtime/closed", params: { threadId, reason: "transport closed" } }));
      break;
    case "error":
      addStart();
      steps.push(() => send({ method: "thread/realtime/error", params: { threadId, message: config.quotaMessage } }));
      break;
    case "error-after-open":
      addStart();
      addSdp();
      steps.push(() => {
        setTimeout(() => {
          send({ method: "thread/realtime/error", params: { threadId, message: config.quotaMessage } });
        }, config.errorDelayMs);
      });
      break;
    case "exit-after-open":
      addStart();
      addSdp();
      steps.push(() => {
        setTimeout(() => process.exit(5), config.errorDelayMs);
      });
      break;
    default:
      addStart();
      addSdp();
      break;
  }
  steps.push(() => startBacking());
  return steps;
}

function handleRealtimeStart(message) {
  log({ type: "realtime-start-params", params: message.params });
  if (config.exitMode === "on-realtime-start") process.exit(4);
  if (config.realtimeMode === "quota-error") {
    respondError(message.id, config.quotaMessage);
    return;
  }
  if (config.realtimeMode === "generic-error") {
    respondError(message.id, "upstream returned HTTP 429: You've hit your usage limit");
    return;
  }
  const steps = realtimeNotifications();
  if (config.realtimeOrder === "before") {
    steps.push(() => respond(message.id, {}));
    runSteps(steps);
    return;
  }
  if (config.realtimeOrder === "between" && steps.length > 0) {
    const first = steps.shift();
    const rest = steps;
    const ordered = [first, () => respond(message.id, {}), ...rest];
    runSteps(ordered);
    return;
  }
  respond(message.id, {});
  runSteps(steps);
}

function handleInitialize(message) {
  respond(message.id, {
    codexHome: process.env.CODEX_HOME ?? "",
    platformFamily: "windows",
    platformOs: "windows",
    userAgent: config.userAgent,
  });
  if (config.exitMode === "after-init") setImmediate(() => process.exit(3));
}

function handleThreadStart(message) {
  log({ type: "thread-start-params", params: message.params });
  threadId = config.threadMode === "empty-thread-id" ? "" : "thread-1";
  const sandbox = config.threadMode === "workspace-write"
    ? { type: "workspaceWrite", networkAccess: false, writableRoots: [process.cwd()], excludeTmpdirEnvVar: false, excludeSlashTmp: false }
    : config.threadMode === "network"
      ? { type: "readOnly", networkAccess: true }
      : { type: "readOnly", networkAccess: false };
  if (process.env.FAKE_CODEX_EARLY_TURN === "1") {
    sendTurnStarted({ id: "turn-1", items: [], status: "inProgress" });
  }
  respond(message.id, {
    thread: {
      id: threadId,
      ephemeral: config.threadMode !== "no-ephemeral",
      cwd: process.cwd(),
      cliVersion: "0.160.0",
      createdAt: 1,
      updatedAt: 1,
      modelProvider: "openai",
      preview: "",
      projectId: null,
      sessionId: "session-1",
      source: "appServer",
      status: "idle",
      turns: [],
    },
    cwd: config.threadMode === "cwd-mismatch" ? join(process.cwd(), "elsewhere") : process.cwd(),
    approvalPolicy: config.threadMode === "on-request" ? "on-request" : "never",
    approvalsReviewer: "user",
    model: "gpt-5",
    modelProvider: "openai",
    sandbox,
  });
  if (config.exitMode === "after-thread") setImmediate(() => process.exit(3));
}

function handleMessage(message) {
  if (message && typeof message === "object" && !Array.isArray(message) && typeof message.method === "string") {
    log({ type: "client-request", id: message.id ?? null, method: message.method, params: message.params ?? null });
    if (message.method === "initialized") {
      initialized = true;
      return;
    }
    if (config.requireInitialized && message.method !== "initialize" && !initialized) {
      respondError(message.id, "initialized notification missing");
      return;
    }
    switch (message.method) {
      case "initialize":
        handleInitialize(message);
        return;
      case "thread/start":
        handleThreadStart(message);
        return;
      case "thread/realtime/start":
        handleRealtimeStart(message);
        return;
      case "thread/realtime/stop":
        respond(message.id, {});
        return;
      case "turn/interrupt":
        log({ type: "turn-interrupt", params: message.params });
        respond(message.id, {});
        settleOnInterrupt();
        return;
      default:
        respondError(message.id, `unknown method ${message.method}`);
        return;
    }
  }
  if (message && typeof message === "object" && Object.hasOwn(message, "id")) {
    log({ type: "client-response", id: message.id, result: message.result ?? null, error: message.error ?? null });
    if (message.id === 900) send({ method: "fake/decline-recorded", params: { id: 900 } });
    return;
  }
  log({ type: "client-noise", message });
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    log({ type: "client-garbage", line: line.slice(0, 120) });
    return;
  }
  handleMessage(message);
});
lines.on("close", () => process.exit(0));

log({ type: "ready" });
