import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { depsFor, newWorld, withState } from "../test/fakes.ts";
import { closeLane, watchTick } from "./done-flow.ts";
import { adoptLane } from "./launch.ts";
import type { Lane } from "./registry.ts";
import type { Runner } from "./run.ts";
import { syncRegistry } from "./sync.ts";

let state: ReturnType<typeof withState>;
beforeEach(() => { state = withState(); });
afterEach(() => state.done());

const lane: Lane = {
  key: "demo-lane", pane: "t99", paneCreatedMs: 42, title: "demo", brief: "qa", thread: "chat",
  done: "closed acme/app#1", openedAt: new Date(0).toISOString(), status: "done-claimed",
  claim: { at: new Date(0).toISOString(), evidence: "qa", emitted: true },
};

const replay = (initialFault: string) => {
  let fault = initialFault;
  let now = 600_000;
  const clock = { now: () => now, sleep: async (ms: number) => { now += ms; } };
  const world = newWorld();
  const base = depsFor(world, clock, state.dir, { hooks: { threadDone: ["notify"] } });
  const terminal = { address: "t99", created_ms: 42, state: "live", title: "demo", exit_code: 0, finished_ms: 43 };
  const calls: string[] = [];
  const run: Runner = async (argv, opts) => {
    if (argv[0] !== "hc") return base.run(argv, opts);
    const op = argv[1] ?? "";
    calls.push(op);
    const ok = (data: unknown) => ({ code: 0, out: JSON.stringify(data), err: "" });
    if (op === "ls") return ok([terminal]);
    if (argv[2] !== terminal.address) throw new Error("wrong target");
    if (op === "get") {
      if (fault === "hung") {
        now += opts?.timeoutMs ?? 60_000;
        return ok(terminal);
      }
      if (fault === "malformed") return { code: 0, out: "{", err: "" };
      if (terminal.state === "removed") return {
        code: fault === "wrong-code" ? 1 : 3, out: "",
        err: JSON.stringify({ error: { kind: fault === "wrong-kind" ? "offline" : "not_found" } }),
      };
      return ok(terminal);
    }
    if (op === "kill") {
      Object.assign(terminal, { reason: "killed", exit_code: 1 });
      if (fault !== "unclosed") terminal.state = "finished";
      if (fault === "id-swap") terminal.created_ms++;
      return ok({});
    }
    if (op === "label" && fault === "handoff" && argv[3] === "dori.verified=42:43") {
      terminal.state = "removed";
      return ok({});
    }
    if (op === "rm" && fault === "handoff") return { code: 1, out: "", err: "busy" };
    if (op === "rm" && terminal.state === "finished" && fault !== "rm-fail") {
      terminal.state = "removed";
      return ok({});
    }
    return { code: 1, out: "", err: "refused" };
  };
  return { deps: { ...base, run }, calls, world, terminal, recover: () => { fault = ""; } };
};

test.each([{ exit_code: 1 }, { title: "OmO DAG" }, { title: "session viewer" }])(
  "watch retains errors and viewers: %j", async patch => {
    const { deps, terminal, calls } = replay("");
    Object.assign(terminal, { state: "finished" }, patch);
    await deps.registry.write(lane);
    expect((await watchTick(deps))[0]).toStartWith("REFUSED ");
    expect(calls).toEqual(["get"]);
    expect(terminal.state).toBe("finished");
  },
);

test.each(["", "handoff"])("watch removes a verified finished lane and receipts its absence: %s", async fault => {
  const { deps, terminal, calls } = replay(fault);
  terminal.state = "finished";
  await deps.registry.write(lane);
  expect((await watchTick(deps))[0]).toStartWith("LANE_CLOSED ");
  expect(terminal.state).toBe("removed");
  expect(calls).toEqual(fault ? ["get", "rm", "label", "get"] : ["get", "rm", "get"]);
  expect((await deps.registry.read(lane.key))?.receipt).toMatchObject({
    cleanup: ["pane t99 removed; not_found", "thread marked done", "worktree /repo/.wt/demo-lane removed"],
  });
});

test.each([
  ["unclosed", "poll"], ["hung", "get"], ["rm-fail", "rm"], ["id-swap", "poll"],
  ["malformed", "get"], ["wrong-code", "verify"], ["wrong-kind", "verify"],
])("t99 %s refuses cleanup without objecting, then retries with backoff", async (fault, stage) => {
  const { deps, world, calls, terminal, recover } = replay(fault);
  await deps.registry.write(lane);
  expect((await watchTick(deps))[0]).toStartWith("REFUSED ");
  const refused = await deps.registry.read(lane.key);
  expect(refused).toMatchObject({ status: "verified-done", receipt: { ok: false, stage, attempt: 1 } });
  expect(refused?.objection).toBeUndefined();
  expect(deps.clock.now() - 600_000).toBeLessThanOrEqual(5000);
  expect(world.calls.some(c => c.includes("remove") || c.includes("notify"))).toBe(false);
  expect(calls).not.toContain("send");
  if (stage === "poll") expect(calls).not.toContain("rm");
  if (stage === "get") expect(calls).not.toContain("kill");
  expect(await watchTick(deps)).toEqual([]);
  recover();
  await deps.clock.sleep(30_000);
  if (fault === "id-swap") {
    const before = calls.length;
    expect((await watchTick(deps))[0]).toStartWith("REFUSED ");
    expect(calls.slice(before)).toEqual(["get"]);
    expect((await deps.registry.read(lane.key))?.closeRetry?.attempt).toBe(2);
  } else {
    expect((await watchTick(deps))[0]).toStartWith("LANE_CLOSED ");
    expect(terminal.state).toBe("removed");
    expect(world.calls).toContainEqual(["notify"]);
    if (fault === "rm-fail") expect(calls.filter(c => c === "kill")).toHaveLength(1);
    if (stage === "verify") expect(calls.filter(c => c === "rm")).toHaveLength(1);
  }
});

test("protected, unknown and reused panes never receive kill or rm", async () => {
  const { deps, calls, terminal } = replay("");
  for (const patch of [{ pane: "box/t8s" }, { paneCreatedMs: undefined }, { paneCreatedMs: 37 }, { title: "viewer" }])
    expect((await closeLane(deps, { ...lane, ...patch }, "test")).closed).toBe(false);
  terminal.title = "session viewer";
  expect((await closeLane(deps, lane, "test")).closed).toBe(false);
  expect(calls.every(op => op === "get")).toBe(true);
});

test("t9d legacy identity is pinned once by sync --write; adoption records the same live identity", async () => {
  const { deps, terminal } = replay("");
  const legacy = { ...lane, pane: "t9d", paneCreatedMs: undefined };
  terminal.address = "t9d";
  const adopted = await adoptLane(deps, { ...legacy, pane: "t9d", key: "adopted" });
  expect(adopted.paneCreatedMs).toBe(42);
  await deps.registry.write(legacy);
  await syncRegistry(deps, false);
  expect((await deps.registry.read(lane.key))?.paneCreatedMs).toBeUndefined();
  await syncRegistry(deps, true);
  terminal.created_ms++;
  expect((await syncRegistry(deps, true)).drift.join(" ")).toContain("identity changed");
  expect((await deps.registry.read(lane.key))?.paneCreatedMs).toBe(42);
});

test("CLI close exits 2 on missing hc with a retry receipt and no CLOSED", async () => {
  const { deps } = replay("");
  await Bun.write(join(state.dir, "ok"), "ok");
  await deps.registry.write({ ...lane, cwd: state.dir, done: "file ok" });
  const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "cli.ts"), "close", lane.key], {
    env: { PATH: state.dir, DORI_CONFIG: join(state.dir, "absent"), DORI_STATE_DIR: state.dir },
  });
  expect(result.exitCode).toBe(2);
  expect(result.stdout.toString()).toContain("REFUSED");
  expect(result.stdout.toString()).not.toContain("CLOSED");
  expect((await deps.registry.read(lane.key))?.closeRetry?.attempt).toBe(1);
});
