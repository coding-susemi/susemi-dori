import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { createBodyPort } from "../body-endpoint/port.mjs";
import { BodyEndpointError } from "../body-endpoint/errors.mjs";
import { PREFACE_REDIRECT, withPreface } from "../body-endpoint/prefaces.mjs";
import { createBodyTools, BODY_PAUSED, UNRESOLVED } from "../../front/body-tools.mjs";
import { evaluateLightChatGate } from "../../front/light-chat-gate.mjs";
import * as phrases from "../../front/phrases.mjs";
import { createVoiceCancelGate } from "./cancel-gate.mjs";
import { isRecord, RpcError } from "./protocol.mjs";
import { sanitizeForSpeech, scrubSecrets } from "./speakable.mjs";
import { singleSendClient, WriteOutcomeUnknown, WRITE_OUTCOME_UNKNOWN } from "./single-send.mjs";

const versions = ["2024-11-05", "2025-03-26", "2025-06-18"];
const string = (maxLength) => ({ type: "string", minLength: 1, maxLength });
const turn = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const tools = new Map(Object.entries({
  body_status: ["Read the current body state without changing it", {}, []],
  body_ask: ["Submit a concise, self-contained distilled request to dori-body ONLY when the request needs (1) live workspace/lane/file/Git/Discord/YouTube/PC/API state or actions, (2) launching, steering, checking, or closing work lanes, tasks, or reports, (3) complex technical analysis, architecture/code judgment, or memory lookup beyond loaded context, or (4) explicit owner relay requests (\"본체한테 물어봐\", \"본체에 전달해\", \"디코에 올려\"). Handle light chit-chat, greetings, short acknowledgments (\"오케이\", \"굿\", \"응\", \"고마워\", \"알겠어\", \"잠깐만\", \"오키\"), emotional reactions, brainstorming follow-ups needing no local tools/files/status, and simple clarifications directly in voice without calling this tool; omit raw filler and preserve exact entity names, IDs, numbers, and commands.", { text: string(2000), id: string(128) }, ["text"]],
  body_wait: ["Read recorded delivery and speech for one request", {
    requestId: string(128), timeoutMs: { type: "integer", minimum: 0, maximum: 45000, default: 30000 },
  }, ["requestId"]],
  body_redirect: ["Redirect the exact active turn only after deployment approval", { text: string(2000), turn }, ["text", "turn"]],
  body_cancel_prepare: ["Request a one-use confirmation for the exact active turn", { turn }, ["turn"]],
  body_cancel_commit: ["Check the token; stdio cannot verify independent owner approval", {
    confirmationId: string(128),
  }, ["confirmationId"]],
}).map(([name, [description, properties, required]]) => [name, {
  name, description, inputSchema: { type: "object", additionalProperties: false, properties, required },
}]));

const content = (payload, isError = false) => ({
  ...(isError ? { isError } : {}), content: [{ type: "text", text: JSON.stringify(payload) }],
});
const invalid = () => new RpcError(-32602, "Invalid params");
const defaultClock = { now: () => performance.now(), setTimeout, clearTimeout };
const blocked = { disposition: "BLOCKED_BODY_STEER_ADMISSION", say: phrases.STEER_TURN_CONFLICT };
const unknown = ({ requestId }) => ({ disposition: WRITE_OUTCOME_UNKNOWN, requestId, say: UNRESOLVED });

function speakableQuestion(question) {
  const value = Array.isArray(question) ? question.filter((item) => typeof item === "string").join("\n") : question;
  return sanitizeForSpeech(value).speechText || Boolean(value);
}

function parseArgs(schema, args) {
  if (!isRecord(args) || schema.required.some((key) => !Object.hasOwn(args, key))) throw invalid();
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(schema.properties, key)) throw invalid();
    const field = schema.properties[key];
    const valid = field.type === "string"
      ? typeof value === "string" && value.trim() !== "" && value.length <= field.maxLength
      : Number.isSafeInteger(value) && value >= field.minimum && value <= field.maximum;
    if (!valid) throw invalid();
  }
  return args;
}

export function createBodyMcpServer({ connectBody, clock = defaultClock, auditOut = () => {},
  log = () => {}, toolAllowlist, expectedSteerBuild }) {
  const scope = new AsyncLocalStorage();
  const writes = new Map();
  const lifetime = new AbortController();
  const gate = createVoiceCancelGate({ clock });
  let active, connecting, bodyTools, subscribing = Promise.resolve();

  const audit = (row) => auditOut(scrubSecrets({ ts: new Date().toISOString(), ...row }));
  const auditProtocol = (disposition) => audit({ tool: "protocol", args: {}, sent: [], disposition });

  function connection() {
    if (lifetime.signal.aborted) throw new RpcError(-32000, "Server closed");
    if (active && !active.socket.destroyed) return active;
    connecting ??= (async () => {
      const { client, socket } = await connectBody(lifetime.signal);
      if (lifetime.signal.aborted) { client.close(); throw new RpcError(-32000, "Server closed"); }
      const trackedClient = singleSendClient({
        ...client,
        async request(type, fields, options) {
          const receipt = scope.getStore();
          const before = client.sentCommands.length;
          const result = client.request(type, fields, options);
          if (client.sentCommands.length !== before) receipt?.sent.push(type);
          return result;
        },
      }, (error) => { const receipt = scope.getStore(); if (receipt) receipt.uncertain = error; });
      const generation = Symbol("body connection");
      const next = { generation, client: trackedClient, socket, port: createBodyPort(trackedClient) };
      socket.once("close", () => { if (active === next) { active = undefined; gate.close(); } });
      active = next;
      gate.setPort(next.port);
      return next;
    })().finally(() => { connecting = undefined; });
    return connecting;
  }

  async function withBodyTools(conn) {
    conn.ready ??= subscribing.then(async () => {
      if (active !== conn || lifetime.signal.aborted) throw new RpcError(-32000, "Body connection closed");
      // Body Tools does its own legacy speech formatting; only the recorded raw reply
      // is used here. Command audit is collected directly at the actual client boundary.
      if (bodyTools) await bodyTools.setPort(conn.port);
      else bodyTools = await createBodyTools({ port: conn.port, approvalKinds: [], clock });
      if (lifetime.signal.aborted) { bodyTools.close(); throw new RpcError(-32000, "Server closed"); }
      return bodyTools;
    });
    subscribing = conn.ready.then(() => undefined, () => undefined);
    return conn.ready;
  }

  async function redirect(conn, { turn: wanted, text }) {
    // Only the host embedding can supply trust. The production CLI deliberately cannot.
    // Task 11 must verify build, generation and scope before supplying an approval.
    const expected = expectedSteerBuild(conn.generation);
    if (typeof expected !== "string" || expected === "") return blocked;
    const state = await conn.port.state();
    if (active !== conn || conn.socket.destroyed ||
        state.raw.voiceStrictSteerVersion !== 1 || state.raw.voiceStrictSteerBuild !== expected) return blocked;
    if (state.paused) return { disposition: "body_paused", say: BODY_PAUSED };
    if (!state.streaming) return { disposition: "no_running_work", say: phrases.NO_RUNNING_WORK };
    if (state.turnEpoch !== wanted) return { disposition: "turn_conflict", say: phrases.STEER_TURN_CONFLICT };
    const requestId = `voice-${randomUUID()}`;
    try {
      const answer = await conn.client.request("steer", {
        message: withPreface(PREFACE_REDIRECT, text), whenIdle: "reject", expected_turn_id: wanted, clientMessageId: requestId,
      });
      if (answer.disposition === "queued") return { requestId, disposition: "queued", say: phrases.STEER_QUEUED };
      return unknown({ requestId });
    } catch (error) {
      if (!(error instanceof BodyEndpointError) || error.code !== "BODY_ENDPOINT_REFUSED") throw error;
      const dispositions = new Map([["idle", "no_running_work"], ["turn_conflict", "turn_conflict"],
        ["held_draft", "held_draft"], ["body_paused", "body_paused"]]);
      return { disposition: dispositions.get(error.detail.errorCode) ?? "redirect_refused", say: phrases.STEER_TURN_CONFLICT };
    }
  }

  async function run(name, args) {
    if (name === "body_redirect" && expectedSteerBuild === undefined) return blocked;
    if (name === "body_ask") {
      const gate = evaluateLightChatGate(args.text);
      if (gate.handledLocally) return { requestId: null, disposition: "handled_locally", handledLocally: true, reason: gate.reason, say: "" };
    }
    if (name === "body_cancel_commit") {
      if (!active || active.socket.destroyed) gate.close();
      return gate.commit(args);
    }
    const conn = await connection();
    switch (name) {
      case "body_status": {
        const { raw, streaming, turnEpoch, editorHasDraft, paused, compacting } = await conn.port.state();
        const last = sanitizeForSpeech(raw.lastReply ?? raw.last_reply ?? conn.lastReport);
        const bodyQuestion = speakableQuestion(raw.blocking_question || conn.questions);
        const status = phrases.statusSentence({ streaming, lastReport: last.speechText });
        const say = paused ? BODY_PAUSED : bodyQuestion ? phrases.BODY_ASKED_QUESTION : status;
        return { working: streaming, turn: turnEpoch, editorHasDraft, paused, compacting, bodyQuestion,
          lastReplySpeech: last.speechText, say, speechText: say };
      }
      case "body_ask":
      case "body_wait": {
        if (!conn.unwatch) conn.unwatch = conn.client.onEvent((event) => {
          if (event.type !== "session_control_event") return;
          if (event.kind === "report" && typeof event.data?.text === "string") conn.lastReport = event.data.text;
          if (event.kind === "question" && Array.isArray(event.data?.pending)) conn.questions = event.data.pending;
        });
        const instance = await withBodyTools(conn);
        if (active !== conn || conn.socket.destroyed) return { disposition: "body_disconnected", say: phrases.DISCONNECTED };
        if (name === "body_ask") {
          const result = await instance.ask(args);
          const uncertain = scope.getStore().uncertain;
          return uncertain ? { ...result, ...unknown(uncertain) } : result;
        }
        const answer = await instance.wait({ requestId: args.requestId, timeoutMs: args.timeoutMs ?? 30000 });
        const speech = sanitizeForSpeech(answer.finalText ?? answer.say);
        const bodyQuestion = answer.bodyQuestion ? speakableQuestion(conn.questions ?? answer.bodyQuestion) : false;
        return { ...speech, bodyQuestion, say: speech.speechText, state: answer.state, boundTurn: answer.boundTurn,
          deliveryEntryId: answer.deliveryEntryId, timedOut: answer.timedOut };
      }
      case "body_redirect": return redirect(conn, args);
      case "body_cancel_prepare": return gate.prepare(args);
      default: throw new RpcError(-32601, "Tool not found");
    }
  }

  async function toolCall(params, id) {
    if (!isRecord(params) || typeof params.name !== "string") throw invalid();
    const { name } = params;
    if (toolAllowlist && !toolAllowlist.has(name)) {
      audit({ tool: name, args: {}, sent: [], requestId: id, disposition: "forbiddenToolAttempt" });
      return content({ code: "TOOL_NOT_ALLOWED_IN_CONNECTION" }, true);
    }
    const tool = tools.get(name);
    if (!tool) throw new RpcError(-32601, "Tool not found");
    const receipt = { tool: name, args: {}, sent: [] };
    let result;
    try {
      const args = parseArgs(tool.inputSchema, Object.hasOwn(params, "arguments") ? params.arguments : {});
      receipt.args = args;
      const execute = () => scope.run(receipt, async () => {
        try { return await run(name, args); }
        catch (error) {
          if (error instanceof WriteOutcomeUnknown) return unknown(error);
          if (error instanceof RpcError) throw error;
          log({ code: "BODY_TOOL_FAILED", tool: name });
          return { code: "BODY_TOOL_FAILED", disposition: "body_tool_failed" };
        }
      });
      if (name === "body_ask" || name === "body_redirect") {
        const keys = [`rpc:${typeof id}:${id}`, ...(name === "body_ask" && args.id ? [`ask:${args.id}`] : [])];
        const fingerprint = createHash("sha256").update(JSON.stringify([name, args.text, args.id, args.turn])).digest("hex");
        const matches = keys.map((key) => writes.get(key)).filter(Boolean);
        if (matches.some((entry) => entry.fingerprint !== fingerprint))
          result = { code: "BODY_TOOLS_ID_CONFLICT", disposition: "id_conflict" };
        else {
          const prior = matches[0];
          const entry = prior ?? { fingerprint, promise: Promise.resolve().then(execute) };
          for (const key of keys) writes.set(key, entry);
          result = { ...await entry.promise, ...(prior ? { duplicate: true } : {}) };
        }
      } else result = await execute();
      return content(result, result.code !== undefined);
    } finally {
      const { uncertain: _, ...row } = receipt;
      const statusCompleted = name === "body_status" && result !== undefined && result.code === undefined;
      const { disposition = result?.state ?? (statusCompleted ? "completed" : "invalid_arguments"),
        requestId, deliveryEntryId, redactedSecrets } = result ?? {};
      audit({ ...row, disposition, requestId, deliveryEntryId, turn: result?.turn ?? result?.boundTurn ?? row.args.turn,
        interrupted: name.startsWith("body_cancel_") ? false : undefined, redactedSecrets });
    }
  }

  return {
    auditProtocol,
    async dispatch(method, params, id) {
      switch (method) {
        case "initialize": {
          if (!isRecord(params) || typeof params.protocolVersion !== "string") throw invalid();
          const version = versions.includes(params.protocolVersion) ? params.protocolVersion : versions.at(-1);
          return { protocolVersion: version, capabilities: { tools: {} }, serverInfo: { name: "susemi-body", version: "0.1.0" } };
        }
        case "ping": return {};
        case "tools/list": return { tools: [...tools.values()] };
        case "tools/call": return toolCall(params, id);
        default: throw new RpcError(-32601, "Method not found");
      }
    },
    async close() {
      lifetime.abort();
      gate.close();
      bodyTools?.close();
      active?.client.close();
      active = undefined;
    },
  };
}
