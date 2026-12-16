import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { depsFor, newWorld, withState } from "../test/fakes.ts";
import { freshnessTick } from "./freshness.ts";
import { pauseLane } from "./pause.ts";
import type { Lane } from "./registry.ts";
import { Reports } from "./reports.ts";
import type { Runner } from "./run.ts";

let state: ReturnType<typeof withState>;
beforeEach(() => { state = withState(); });
afterEach(() => state.done());

const lane: Lane = {
  key: "demo-lane", pane: "t9d", session: "session-1", title: "demo", brief: "qa", thread: "none",
  done: "closed acme/app#1", openedAt: new Date(0).toISOString(),
};

const fixture = () => {
  let at = 0;
  const clock = { now: () => at, sleep: async (ms: number) => { at += ms; } };
  const goalStoreDir = join(state.dir, "extensions", "goal");
  const rotationHandoffDir = join(state.dir, "state", "rotation-handoff");
  const t8sSessionFile = join(state.dir, "body.jsonl");
  const base = depsFor(newWorld(), clock, state.dir, { goalStoreDir, rotationHandoffDir, t8sSessionFile });
  const control = { pausedAt: Infinity, interrupts: 0, submissions: 0, failEscape: false };
  const run: Runner = async argv => {
    const ok = (data: unknown) => ({ code: 0, out: JSON.stringify(data), err: "" });
    if (argv.join(" ") === "hc ls --all --json") return ok([
      { address: "t90", state: "finished", exit_code: -1073740940 },
      { address: "t91", state: "finished", exit_code: 0 },
      { address: "t92", state: "finished", exit_code: -1 },
      { address: "t93", state: "live", exit_code: -1 },
    ]);
    if (argv[2] !== "t9d") throw new Error("unexpected pane");
    switch (argv[1]) {
      case "get": return ok({ address: "t9d", state: "live", status: { state: "working" } });
      case "read": return ok({ text: at >= control.pausedAt ? "Goal paused" : "Pursuing goal" });
      case "send": control.submissions++; return ok({});
      case "keys":
        if (control.failEscape) return { code: 1, out: "", err: "offline" };
        if (argv[3] === "esc") control.interrupts++;
        return ok({});
      default: throw new Error("unexpected operation");
    }
  };
  return { deps: { ...base, run }, control, goalStoreDir, rotationHandoffDir, t8sSessionFile };
};

test("t9d pause waits for a 7.6s read-back and interrupts exactly once", async () => {
  const { deps, control } = fixture();
  control.pausedAt = 7600;
  expect(await pauseLane(deps, lane, "wait")).toMatchObject({ code: 0, lane: { status: "paused" } });
  expect(deps.clock.now()).toBe(7600);
  expect(control.interrupts).toBe(1);
});

test.each(["pause", "freshness"])("late nested goal confirmation via %s commits pause without resending", async entry => {
  const { deps, control, goalStoreDir } = fixture();
  await Bun.write(join(goalStoreDir, "other.json"), '{"status":"paused"}');
  const pending = await pauseLane(deps, lane, "wait");
  expect(pending.code).toBe(3);
  expect(deps.clock.now()).toBe(15_000);
  expect(control.interrupts).toBe(0);
  await Bun.write(join(goalStoreDir, "no-session", "hash", "session-1.json"), '{"goal":{"status":"paused"}}');
  if (entry === "pause") expect((await pauseLane(deps, pending.lane, "again")).code).toBe(0);
  else await freshnessTick(deps, state.dir);
  expect((await deps.registry.read(lane.key))?.status).toBe("paused");
  expect(control.interrupts).toBe(1);
  expect(control.submissions).toBe(1);
});

test("late screen confirmation survives failed interrupt and retries on freshness", async () => {
  const { deps, control } = fixture();
  control.pausedAt = 15_001;
  expect((await pauseLane(deps, lane, "wait")).code).toBe(3);
  await deps.clock.sleep(1);
  control.failEscape = true;
  await freshnessTick(deps, state.dir);
  expect((await deps.registry.read(lane.key))?.status).not.toBe("paused");
  control.failEscape = false;
  await freshnessTick(deps, state.dir);
  expect((await deps.registry.read(lane.key))?.status).toBe("paused");
  expect(control.interrupts).toBe(1);
});

test("flat paused goal preempts submission even without a screen delta", async () => {
  const { deps, control, goalStoreDir } = fixture();
  await Bun.write(join(goalStoreDir, "session-1.json"), '{"status":"paused"}');
  expect((await pauseLane(deps, lane, "wait")).code).toBe(0);
  expect(control.submissions).toBe(0);
  expect(control.interrupts).toBe(1);
});

test("finished signed exits are classified without nudging the crashed lane", async () => {
  const { deps } = fixture();
  await deps.registry.write({ ...lane, pane: "t90" });
  await deps.clock.sleep(30 * 60_000);
  expect(await freshnessTick(deps, state.dir)).toEqual([
    { kind: "crash-exit", lane: lane.key, detail: "HEAP_CRASH_RECOVERABLE:0xC0000374" },
    { kind: "crash-exit", lane: "t92", detail: "EXIT:0xFFFFFFFF" },
  ]);
});

test.each([[20 * 2 ** 20 - 1, ""], [20 * 2 ** 20, "PRESSURE_WARN"], [25 * 2 ** 20, "ROTATION_PENDING"]] as const)(
  "t8s pressure at %i bytes and independent rotation handoff", async (bytes, level) => {
    const { deps, t8sSessionFile, rotationHandoffDir } = fixture();
    writeFileSync(t8sSessionFile, "");
    truncateSync(t8sSessionFile, bytes);
    mkdirSync(rotationHandoffDir, { recursive: true });
    await Bun.write(join(rotationHandoffDir, "pending.json"), '{"v":1,"sessionId":"pending","bytes":1024,"reason":"children"}');
    const pressure = (await freshnessTick(deps, state.dir)).filter(a => a.kind === "session-pressure");
    expect(pressure.map(a => `${a.lane}:${a.detail}`)).toEqual([
      ...(level ? [`t8s:${level} ${bytes} bytes`] : []), "pending:ROTATION_PENDING 1024 bytes (handoff)",
    ]);
  },
);

test.each(["c;D:\\broken", "C:/Program Files/Git/goal", `한글 "문자열" C:\\작업 폴더\\파일`])(
  "CLI rejects only corrupted MSYS arguments, preserving report bytes: %s", async text => {
    const { deps } = fixture();
    await deps.registry.write(lane);
    const child = Bun.spawnSync([process.execPath, join(import.meta.dir, "cli.ts"), "report", lane.key, "--kind", "milestone", "--text", text],
      { env: { DORI_CONFIG: join(state.dir, "absent"), DORI_STATE_DIR: state.dir, PATH: state.dir } });
    const valid = text.startsWith("한글");
    expect(child.exitCode).toBe(valid ? 0 : 2);
    if (!valid) expect(child.stderr.toString()).toContain("MSYS_ARG_CORRUPTION");
    expect(new Reports(state.dir).read(lane.key)?.lastReport?.text).toBe(valid ? text : undefined);
  },
);
