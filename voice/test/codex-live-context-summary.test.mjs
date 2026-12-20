// Deterministic offline unit tests for startup body-context summary injection, sanitization,
// fail-open timeout/error behavior, optional work-queue lane titles, and CLI context flags.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { PREFACE_NEW, PREFACE_REDIRECT, withPreface } from "../src/adapters/body-endpoint/prefaces.mjs";
import { loadVoiceContext, parseCodexDiscordArgs, resolveStartupVoiceContext } from "../src/cli/codex-discord.mjs";
import {
  BODY_CONTEXT_DEFAULTS, combineVoiceContext, extractActiveWorkQueueTitles, extractRecentTurns,
  formatBodyContextSummary, loadBodyContextSummary, redactSecrets, sanitizeContextSegment,
} from "../src/front/body-context-summary.mjs";
import { AGENT_INSTR_SKIP, buildRealtimeStart } from "../src/front/codex-live-prompts.mjs";
import { admission, message } from "./support/bridge-fixtures.mjs";

const FAKE_DISCORD_TOKEN = ["MTIzNDU2Nzg5MDEyMzQ1Njc4", "GhIjKl", "abcdefghijklmnopqrstuvwxyz012345"].join(".");
const FAKE_JWT = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";

describe("body-context-summary extraction and sanitization", () => {
  it("extracts clean Korean user and terminal assistant turns while skipping tool traces and failures", () => {
    const entries = [
      admission("cid-1", "turn-1"),
      message("u1", "user", [{ type: "text", text: withPreface(PREFACE_NEW, "음성 브리지 잡음 테스트 어디까지 됐어?") }]),
      message("a1", "assistant", [{ type: "text", text: "파일 읽어볼게" }, { type: "toolCall", name: "read" }], { stopReason: "toolUse" }),
      message("t1", "toolResult", [{ type: "text", text: "INTERNAL_TOOL_TRACE_OUTPUT /etc/passwd" }]),
      message("a2", "assistant", [
        { type: "thinking", thinking: "secret reasoning" },
        { type: "text", text: "하이패스 필터와 순차 드레인 테스트가 모두 통과했어." },
      ], { stopReason: "stop" }),
      { type: "custom_message", customType: "session_control_delivery", id: "s2", details: { delivery_id: "cid-2" } },
      { type: "custom_message", customType: "session_control_delivery", id: "s3", content: "[음성] 소유자가 마이크로 말한 것을 받아쓴 글이다.\n\n배기음 목업 다음으로 이어서 기억해 줘." },
      message("u2", "user", [{ type: "text", text: withPreface(PREFACE_REDIRECT, "그럼 재연결 맥락 주입도 바로 진행해 줘.") }]),
      message("e1", "assistant", [{ type: "text", text: "실패한 임시 출력" }], { stopReason: "error", errorMessage: "provider error" }),
      message("e2", "assistant", [{ type: "text", text: "중단된 임시 출력" }], { stopReason: "aborted" }),
      message("a3", "assistant", [{ type: "text", text: "알겠어, 본체 최근 대화 요약 주입을 준비할게." }], { stopReason: "stop" }),
    ];

    const turns = extractRecentTurns(entries);
    assert.deepEqual(turns, [
      { role: "user", text: "음성 브리지 잡음 테스트 어디까지 됐어?" },
      { role: "assistant", text: "하이패스 필터와 순차 드레인 테스트가 모두 통과했어." },
      { role: "user", text: "배기음 목업 다음으로 이어서 기억해 줘." },
      { role: "user", text: "그럼 재연결 맥락 주입도 바로 진행해 줘." },
      { role: "assistant", text: "알겠어, 본체 최근 대화 요약 주입을 준비할게." },
    ]);

    const summary = formatBodyContextSummary({ entries });
    assert.ok(summary !== null);
    assert.ok(summary.includes("소유자: 음성 브리지 잡음 테스트 어디까지 됐어?"));
    assert.ok(summary.includes("본체: 알겠어, 본체 최근 대화 요약 주입을 준비할게."));
    for (const leaked of ["INTERNAL_TOOL_TRACE_OUTPUT", "파일 읽어볼게", "실패한 임시 출력", "중단된 임시 출력", "[음성]", "secret reasoning"]) {
      assert.equal(summary.includes(leaked), false, `unexpected leak: ${leaked}`);
    }
  });

  it("redacts secrets, URLs, and Windows/UNC/POSIX paths while preserving Korean meaning", () => {
    const raw = [
      "PiOMO/Senpi 음성 재연결 요약 작업이 정상 진행 중이야.",
      "C:\\Users\\alice\\orca\\voice\\auth.json D:/work/secrets.env \\\\fileserver\\share\\keys.txt /Users/alice/.ssh/id_rsa /etc/passwd ~/config/app.json ./voice/src/cli/codex-discord.mjs ../token.txt voice/docs/guide.md 제외하고 진행해.",
      `https://example.com/private?k=1 www.internal.local/status ${FAKE_DISCORD_TOKEN} ${FAKE_JWT} sk-proj-1234567890abcdef ghp_1234567890abcdef Bearer secretBearerToken99 api_key=myTopSecret99 비밀번호: myKoreanPass1 모두 빼줘.`,
      "```bash\ncat /etc/shadow\n```",
      "상황판: http://127.0.0.1:4123/board",
    ].join("\n");

    const sanitized = sanitizeContextSegment(raw, { maxChars: 240 });
    assert.ok(sanitized.includes("PiOMO/Senpi"), `expected PiOMO/Senpi preserved in: ${sanitized}`);
    assert.ok(sanitized.includes("정상 진행 중이야"), `expected Korean summary preserved in: ${sanitized}`);

    const forbidden = [
      /C:\\Users/i, /D:\/work/i, /\\\\fileserver/i, /\/Users\/alice/i, /\/etc\/(?:passwd|shadow)/i,
      /~\/config/i, /codex-discord\.mjs/i, /guide\.md/i, /https?:\/\//i, /www\.internal/i,
      /MTIzNDU2Nzg5/, /eyJhbGciOiJIUzI1NiIs/, /sk-proj-/, /ghp_1234/, /secretBearerToken99/,
      /myTopSecret99/, /myKoreanPass1/, /\[REDACTED/, /상황판\s*:/,
    ];
    for (const pattern of forbidden) {
      assert.equal(pattern.test(sanitized), false, `leaked ${pattern} in "${sanitized}"`);
    }

    assert.equal(redactSecrets(`bot ${FAKE_DISCORD_TOKEN}`), "bot [REDACTED-TOKEN]");
    assert.equal(redactSecrets("key sk-1234567890abcdef"), "key sk-[REDACTED]");
    assert.equal(redactSecrets("token=abc12345"), "token=[REDACTED]");
  });

  it("clips long conversations strictly within maxChars while favoring the newest turns", () => {
    const entries = Array.from({ length: 10 }, (_, idx) => message(
      `m-${idx}`,
      idx % 2 === 0 ? "user" : "assistant",
      [{ type: "text", text: `대화 번호 ${idx + 1}번 내용은 엘리베이터 재연결 이후에도 핵심 진행 맥락이 유지되도록 충분히 길게 작성한 테스트 문장입니다.` }],
      idx % 2 === 0 ? {} : { stopReason: "stop" },
    ));

    const defaultSummary = formatBodyContextSummary({ entries });
    assert.ok(defaultSummary !== null && defaultSummary.length <= BODY_CONTEXT_DEFAULTS.maxChars);
    assert.ok(defaultSummary.includes("대화 번호 10번"));

    const tightSummary = formatBodyContextSummary({ entries, maxChars: 220 });
    assert.ok(tightSummary !== null && tightSummary.length <= 220);
    assert.ok(tightSummary.includes("대화 번호 10번"));
    assert.equal(tightSummary.includes("대화 번호 1번"), false);
  });

  it("extracts only active sanitized lane titles when work-queue.json is explicitly provided", () => {
    const titles = extractActiveWorkQueueTitles({
      items: [
        { id: "1", status: "running", title: "음성 재연결 맥락 주입 https://secret.example/x" },
        { id: "2", status: "queued", title: "C:\\Users\\alice\\secret.env 오프라인 검증" },
        { id: "3", status: "done", title: "이미 완료된 이전 작업" },
        { id: "4", status: "failed", title: "실패해서 끝난 작업" },
        { id: "5", status: "active", title: "OBS 필터 빌드 점검 sk-secret12345678" },
        { id: "6", status: "running", key: "delivery-uxui-exec-20261220" },
      ],
    });
    assert.equal(titles.length, 4);
    assert.ok(titles[0].includes("음성 재연결 맥락 주입") && !/https?:\/\//.test(titles[0]));
    assert.ok(titles[1].includes("오프라인 검증") && !/[A-Za-z]:\\/.test(titles[1]));
    assert.ok(titles[2].includes("OBS 필터 빌드 점검") && !/sk-/.test(titles[2]));
    assert.equal(titles[3], "delivery-uxui-exec-20261220");
    assert.equal(titles.some((t) => t.includes("이미 완료된") || t.includes("실패해서")), false);
  });
});

describe("loadBodyContextSummary fail-open and read-only guarantees", () => {
  it("queries get_entries({ tail: BODY_CONTEXT_DEFAULTS.tail }) read-only, closes the temporary connection, and returns the brief", async () => {
    const commands = [];
    let closed = 0;
    const result = await loadBodyContextSummary({
      bodySession: "sess-123",
      connectBody: async ({ bodySession }) => {
        assert.equal(bodySession, "sess-123");
        return {
          client: {
            async request(type, fields) {
              commands.push({ type, fields });
              return {
                entries: [
                  message("u1", "user", [{ type: "text", text: "도리야 현재 작업 알려줘" }]),
                  message("a1", "assistant", [{ type: "text", text: "음성 브리지 재연결 요약 기능을 점검 중이야." }], { stopReason: "stop" }),
                ],
              };
            },
          },
          close() { closed += 1; },
        };
      },
    });
    assert.equal(result.status, "ok");
    assert.equal(result.turnCount, 2);
    assert.equal(closed, 1);
    assert.deepEqual(commands, [{ type: "get_entries", fields: { tail: BODY_CONTEXT_DEFAULTS.tail } }]);
    assert.ok(BODY_CONTEXT_DEFAULTS.tail >= 48);
    assert.ok(result.summary.includes("도리야 현재 작업 알려줘"));
  });

  it("fails open on timeout and closes a late-resolving body connection without leaking sockets", async () => {
    let resolveConnect;
    let lateClosed = 0;
    const connectPromise = new Promise((resolve) => { resolveConnect = resolve; });
    const result = await loadBodyContextSummary({ bodySession: "sess-slow", timeoutMs: 25, connectBody: () => connectPromise });
    assert.equal(result.status, "timeout");
    assert.equal(result.summary, null);

    resolveConnect({ client: { request: async () => ({ entries: [] }) }, close() { lateClosed += 1; } });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(lateClosed, 1);
  });

  it("fails open on connection errors and malformed responses", async () => {
    const errRes = await loadBodyContextSummary({
      bodySession: "sess-err",
      connectBody: async () => { throw new Error("ECONNREFUSED C:\\Users\\alice\\secret\\pipe"); },
    });
    assert.equal(errRes.status, "error");
    assert.equal(errRes.summary, null);

    let closed = 0;
    const badRes = await loadBodyContextSummary({
      bodySession: "sess-bad",
      connectBody: async () => ({
        client: { request: async () => ({ entries: "not-an-array" }) },
        close() { closed += 1; },
      }),
    });
    assert.equal(badRes.status, "bad_response");
    assert.equal(badRes.summary, null);
    assert.equal(closed, 1);
  });
});

describe("codex-discord CLI flags and startup voice context integration", () => {
  it("parses --no-body-context, --body-context, --no-context, and --work-queue-file", () => {
    const defaults = parseCodexDiscordArgs(["--body-session", "sess-1"]);
    assert.deepEqual(defaults.errors, []);
    assert.equal(defaults.options.bodyContext, true);
    assert.equal(defaults.options.noContext, false);
    assert.equal(defaults.options.workQueueFile, null);

    const optOut = parseCodexDiscordArgs(["--body-session", "sess-1", "--no-body-context"]);
    assert.deepEqual(optOut.errors, []);
    assert.equal(optOut.options.bodyContext, false);

    const reEnabled = parseCodexDiscordArgs(["--no-body-context", "--body-context", "--work-queue-file", "queue.json"]);
    assert.deepEqual(reEnabled.errors, []);
    assert.equal(reEnabled.options.bodyContext, true);
    assert.equal(reEnabled.options.workQueueFile, "queue.json");

    const none = parseCodexDiscordArgs(["--no-context"]);
    assert.deepEqual(none.errors, []);
    assert.equal(none.options.noContext, true);
  });

  it("respects --no-body-context and --no-context, fails open to static context, and isolates backing instructions", async () => {
    const staticBrief = loadVoiceContext(parseCodexDiscordArgs([]).options);
    assert.ok(staticBrief !== null);
    assert.ok(staticBrief.includes("PiOMO") && staticBrief.includes("파이오엠오"));
    assert.ok(staticBrief.includes("Senpi") && staticBrief.includes("센피"));
    assert.ok(staticBrief.includes("Dori") && staticBrief.includes("도리") && staticBrief.includes("수세미"));
    assert.ok(staticBrief.includes("본체에 위임"));
    assert.equal(/[A-Za-z]:\\|https?:\/\/|sk-[A-Za-z0-9]+/.test(staticBrief), false);

    let connectCalls = 0;
    const opsLines = [];
    const opsLog = { line: (msg) => opsLines.push(msg) };
    const fakeConnect = async () => {
      connectCalls += 1;
      return {
        client: {
          request: async () => ({
            entries: [
              message("u1", "user", [{ type: "text", text: "엘리베이터 전에 보던 PR 상태 확인했어?" }]),
              message("a1", "assistant", [{ type: "text", text: "네, 테스트 모두 통과해서 보고 준비 중입니다." }], { stopReason: "stop" }),
            ],
          }),
        },
        close() {},
      };
    };

    const disabledAll = await resolveStartupVoiceContext({
      options: parseCodexDiscordArgs(["--body-session", "sess-1", "--no-context"]).options,
      connectBody: fakeConnect,
      opsLog,
    });
    assert.equal(disabledAll, null);
    assert.equal(connectCalls, 0);

    const staticOnly = await resolveStartupVoiceContext({
      options: parseCodexDiscordArgs(["--body-session", "sess-1", "--no-body-context"]).options,
      connectBody: fakeConnect,
      opsLog,
    });
    assert.equal(staticOnly, staticBrief);
    assert.equal(connectCalls, 0);

    const merged = await resolveStartupVoiceContext({
      options: parseCodexDiscordArgs(["--body-session", "sess-1", "--work-queue-file", "explicit-queue.json"]).options,
      connectBody: fakeConnect,
      opsLog,
      readFile: () => JSON.stringify({ items: [{ status: "running", title: "음성 재연결 맥락 유지 구현" }] }),
    });
    assert.equal(connectCalls, 1);
    assert.ok(merged.startsWith(staticBrief));
    assert.ok(merged.includes("엘리베이터 전에 보던 PR 상태 확인했어?"));
    assert.ok(merged.includes("진행 중 작업: 음성 재연결 맥락 유지 구현"));
    assert.equal(opsLines.some((line) => line.includes("엘리베이터") || line.includes("explicit-queue")), false);
    assert.ok(opsLines.some((line) => /call: body-context status=ok turns=2 lanes=1 chars=\d+/.test(line)));

    const fallbackStatic = await resolveStartupVoiceContext({
      options: parseCodexDiscordArgs(["--body-session", "sess-down"]).options,
      connectBody: async () => { throw new Error("socket unavailable"); },
      opsLog,
    });
    assert.equal(fallbackStatic, staticBrief);

    const start = buildRealtimeStart({ voice: "haetsal", agentInstructions: merged });
    assert.ok(start.prompt.includes("엘리베이터 전에 보던 PR 상태 확인했어?"));
    assert.equal(start.realtimeStartInstructions.includes("엘리베이터"), false);
    assert.equal(start.realtimeStartInstructions.split("\n").at(-1), AGENT_INSTR_SKIP);
    assert.equal(combineVoiceContext(null, null), null);
  });
});
