import { afterEach, beforeEach, expect, test } from "bun:test";
import { ok } from "node:assert/strict";
import { join } from "node:path";

import { currentPane, terminalBackend } from "../src/backend.ts";
import { bootCheck } from "../src/boot.ts";
import { loadConfig } from "../src/config.ts";
import { deadPaneTick } from "../src/dead-panes.ts";
import { claimDone, closeLane } from "../src/done-flow.ts";
import { freshnessTick } from "../src/freshness.ts";
import { sampleHost } from "../src/host-guard.ts";
import { launchLane } from "../src/launch.ts";
import { listPanes, sendVerified, UnsafeTextError } from "../src/panes.ts";
import { pauseLane, resumeLane } from "../src/pause.ts";
import { Reports } from "../src/reports.ts";
import { run, type Runner } from "../src/run.ts";
import { syncRegistry } from "../src/sync.ts";
import { depsFor, fakeClock, newWorld, withState } from "./fakes.ts";

const id = "t_1";
const key = "hc-lane";
const vars = ["DORI_TERM_BACKEND", "DORI_LEAD_PANE", "HC_TERMINAL_ID", "HERDR_PANE_ID"] as const;
const saved = new Map<string, string | undefined>();
let state: ReturnType<typeof withState>;
beforeEach(() => {
  state = withState();
  for (const name of vars) {
    saved.set(name, process.env[name]);
    delete process.env[name];
  }
  process.env.HC_TERMINAL_ID = id;
});
afterEach(() => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  state.done();
});

const fixture = () => {
  const clock = fakeClock(Date.parse("2026-01-01T00:00:00Z"));
  const sleeps: number[] = [];
  const world = newWorld();
  const base = depsFor(world, clock, state.dir, {
    laneWorkspace: "work", leadPane: "t2", defaultCwd: "C:/repo with spaces",
    supervision: { gitActivity: false },
  });
  const calls: string[][] = [];
  const terminal = {
    id, created_ms: clock.at, state: "live", labels: { workspace: "work", tab: key }, title: "Build", cwd: base.config.defaultCwd,
    status: { state: "idle", app: "omo" },
    foreground: { pid: 78, argv: ["omo", "--session", "session-9"], cwd: base.config.defaultCwd },
  };
  const mock = { screen: "Working\nPursuing goal", fail: "", registered: false, transition: true };
  const run: Runner = async (argv, opts) => {
    if (argv[0] !== "hc" && argv[0] !== "herdr") return base.run(argv, opts);
    calls.push([...argv]);
    const ok = (data: unknown = {}) => ({ code: 0, out: JSON.stringify(data), err: "" });
    if (argv[1] === mock.fail) return { code: 1, out: "", err: "injected failure" };
    switch (argv[1]) {
      case "ls": return ok({ terminals: [terminal, { address: "t9", state: "finished" }] });
      case "run":
        mock.registered = !!await base.registry.read(key);
        return ok(terminal);
      case "get": return terminal.state === "removed" ? { code: 3, out: "", err: '{"error":{"kind":"not_found"}}' } : ok(terminal);
      case "read": return ok({ how: "screen", text: mock.screen, complete: true });
      case "send":
        if (mock.transition) terminal.status.state = "working";
        if (argv[3] === "/goal pause") mock.screen += "\nGoal paused";
        if (argv[3] === "/goal resume") mock.screen += "\nGoal active";
        return ok();
      case "keys":
        terminal.status.state = "idle";
        return ok();
      case "kill": terminal.state = "finished"; return ok();
      case "rm":
        if (terminal.state !== "finished") throw new Error("still live");
        terminal.state = "removed";
        return ok();
      default: throw new Error(`unexpected terminal operation: ${argv[0]} ${argv[1]}`);
    }
  };
  const deps = { ...base, run, clock: { now: clock.now, sleep: async (ms: number) => { sleeps.push(ms); } } };
  const launch = async () => {
    const brief = join(state.dir, "brief with spaces & quotes'.md");
    await Bun.write(brief, "Check the build.");
    return launchLane(deps, { key, title: "Build", brief, done: "closed acme/app#3" });
  };
  return { deps, clock, sleeps, mock, calls, terminal, launch };
};

test("happy: default hc maps live metadata, filters finished terminals and resolves both id and address", async () => {
  const { deps, calls, terminal } = fixture();
  expect(currentPane()).toBe(id);
  expect((await loadConfig(join(state.dir, "absent.json"))).leadPane).toBe(id);
  expect(terminalBackend(deps.run).name).toBe("doriterm");
  expect(await listPanes(deps.run)).toEqual([{
    pane_id: id, paneCreatedMs: terminal.created_ms, workspace_id: "work", tab_id: key, agent: "omo", agent_status: "idle",
    title: "Build", terminal_title_stripped: "Build", cwd: terminal.cwd, labels: terminal.labels,
  }]);
  expect(calls).toEqual([["hc", "ls", "--json"]]);
  const address: Runner = async () => ({ code: 0, out: JSON.stringify([{ address: "other/t7", state: "live", status: null }]), err: "" });
  expect((await listPanes(address))[0]).toMatchObject({ pane_id: "other/t7", agent_status: undefined });
  process.env.HERDR_PANE_ID = "w:p1";
  expect(currentPane()).toBe(id);
  process.env.DORI_TERM_BACKEND = "herdr";
  expect(currentPane()).toBe("w:p1");
  expect(terminalBackend(deps.run).name).toBe("herdr");
});

test("happy: launch reserves the key, preserves agent argv, then boot, sync, guard and dead-panes see the lane", async () => {
  const { deps, calls, launch, mock } = fixture();
  const { lane, startup } = await launch();
  expect(mock.registered).toBe(true);
  expect(lane).toMatchObject({ key, pane: id, tab: key, paneCreatedMs: Date.parse("2026-01-01T00:00:00Z") });
  expect(startup).toBe(`STARTUP_OK ${key} ${id}`);
  ok(lane.cwd);
  expect(calls[0]).toEqual(["hc", "run", "--bg", "--json", "--outlive-parent", "--no-notify", "--cwd", lane.cwd,
    "--label", `tab=${key}`, "--label", "workspace=work", "--", "omo", "--model", deps.config.defaultModel, expect.stringContaining(lane.brief)]);
  expect(calls[1]).toEqual(["hc", "read", id, "--json", "--lines", "40"]);
  const boot = await bootCheck({ ...deps, config: { ...deps.config, sessionsDir: state.dir }, reports: new Reports(state.dir), slack: async () => null });
  expect(boot.lines.join("\n")).toContain("registeredLive=1 vanished=0");
  expect((await syncRegistry(deps, true)).drift).toEqual([]);
  expect((await deps.registry.read(key))?.session).toBe("session-9");
  expect((await sampleHost(deps.run)).panes).toBe(1);
  expect(await deadPaneTick(deps.run, deps.config, new Set(), "hour")).toEqual([]);
  expect(calls.every(([exe]) => exe === "hc")).toBe(true);
});

test("happy: sendVerified idle to working uses hc send's one built-in Enter and one status poll", async () => {
  const { deps, calls, sleeps } = fixture();
  const text = "one argument with spaces & 'quotes'";
  expect(await sendVerified(deps.run, deps.clock, id, text)).toBe("delivered");
  expect(calls).toEqual([["hc", "get", id, "--json"], ["hc", "send", id, text], ["hc", "get", id, "--json"]]);
  expect(sleeps).toEqual([700]);
});

test("only slash submissions omit sender identity in the child process", async () => {
  const seen: string[] = [];
  const backend = terminalBackend(async (argv, options) => {
    const child = await run([process.execPath, "-e", 'console.log(process.env.HC_TERMINAL_ID ?? "absent")'], options);
    seen.push(`${argv.at(-1)}:${child.out}`);
    return child;
  });
  for (const text of ["/agent prometheus", "/skill:ulw-plan task", "/goal pause", "hello", "  /goal pause", "  hello"]) {
    expect(await backend.submit("t2", text)).toBe(true);
  }
  expect(seen).toEqual(["/agent prometheus:absent", "/skill:ulw-plan task:absent", "/goal pause:absent", `hello:${id}`, "/goal pause:absent", `  hello:${id}`]);
  expect(currentPane()).toBe(id);
});

test("happy: freshness nudges once, pause reads back before Escape, resume, claim-done and close target the terminal", async () => {
  const { deps, clock, launch, calls } = fixture();
  await launch();
  clock.at += 16 * 60_000;
  expect(await freshnessTick(deps, "/home/test")).toContainEqual({ kind: "nudged", lane: key, detail: "16 min silent, delivery delivered" });
  expect(await freshnessTick(deps, "/home/test")).toEqual([]);
  const lane = await deps.registry.byPane(currentPane());
  ok(lane);
  const paused = await pauseLane(deps, lane, "wait");
  expect(paused.code).toBe(0);
  expect(calls.filter((c) => c[1] === "keys")).toEqual([["hc", "keys", id, "esc"]]);
  expect(calls.slice(-3)).toEqual([["hc", "read", id, "--json", "--lines", "200"], ["hc", "get", id, "--json"], ["hc", "keys", id, "esc"]]);
  expect((await resumeLane(deps, paused.lane, "go")).code).toBe(0);
  const resumed = await deps.registry.byPane(currentPane());
  ok(resumed);
  expect(await claimDone(deps, resumed, "verified")).toBe(`LANE_DONE_CLAIMED ${key} ${id} verified`);
  const claimed = await deps.registry.read(key);
  ok(claimed);
  expect(claimed.status).toBe("done-claimed");
  expect((await closeLane(deps, claimed, "checked")).closed).toBe(true);
  expect(calls.filter((c) => c[1] === "kill")).toEqual([["hc", "kill", id]]);
  expect(calls.filter((c) => c[1] === "send").map((c) => c[3])).toEqual([
    expect.stringContaining("[LEAD]"), "/goal pause", "/goal resume", expect.stringContaining("done claim recorded"),
  ]);
});

test("happy: CLI report without a key resolves HC_TERMINAL_ID and persists to the right journal", async () => {
  await fixture().launch();
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli.ts"), "report", "--kind", "milestone", "--text", "tests passed"], {
    env: { DORI_CONFIG: join(state.dir, "none.json"), DORI_STATE_DIR: state.dir, HC_TERMINAL_ID: id, PATH: state.dir },
    stdout: "pipe", stderr: "pipe",
  });
  expect(await proc.exited).toBe(0);
  expect(await new Response(proc.stdout).text()).toContain(`[REPORT] ${key} | milestone | tests passed`);
  expect(new Reports(state.dir).read(key)?.lastReport?.text).toBe("tests passed");
});

test("failure: working before submission means one built-in Enter, unconfirmed, no polls or screen reads", async () => {
  const { deps, terminal, calls, sleeps } = fixture();
  terminal.status.state = "working";
  expect(await sendVerified(deps.run, deps.clock, id, "busy")).toBe("unconfirmed");
  expect(calls).toEqual([["hc", "get", id, "--json"], ["hc", "send", id, "busy"]]);
  expect(sleeps).toEqual([]);
});

test("failure: unsafe text is rejected before any status lookup or send", async () => {
  const { deps, calls } = fixture();
  for (const text of ["`x`", "$(x)", "x\r", "x\n", "\x1b[31m", "x\x00", "x\x7f", "\x9b"]) {
    await expect(sendVerified(deps.run, deps.clock, id, text)).rejects.toBeInstanceOf(UnsafeTextError);
  }
  expect(calls).toEqual([]);
});

test("failure: hc ls fails fast without falling back to herdr or marking every lane vanished", async () => {
  const { deps, mock, calls } = fixture();
  process.env.HERDR_PANE_ID = "w:p1";
  mock.fail = "ls";
  await expect(listPanes(deps.run)).rejects.toThrow("hc ls failed: injected failure");
  expect(calls).toEqual([["hc", "ls", "--json"]]);
  const boot = await bootCheck({ ...deps, config: { ...deps.config, sessionsDir: state.dir }, reports: new Reports(state.dir), slack: async () => null });
  expect(boot.exitCode).toBe(1);
  expect(boot.lines).toContain("PANES unavailable (hc ls failed)");
  expect(boot.lines.join("\n")).not.toContain("VANISHED");
  expect(calls).toEqual([["hc", "ls", "--json"], ["hc", "ls", "--json"]]);
});

test("failure: rejected send and unchanged status never cause a second submission", async () => {
  const { deps, mock, calls, sleeps } = fixture();
  mock.fail = "send";
  expect(await sendVerified(deps.run, deps.clock, id, "first")).toBe("failed");
  expect(calls).toEqual([["hc", "get", id, "--json"], ["hc", "send", id, "first"]]);
  mock.fail = "";
  mock.transition = false;
  expect(await sendVerified(deps.run, deps.clock, id, "--literal")).toBe("unconfirmed");
  expect(sleeps).toEqual(Array(6).fill(700));
  expect(calls.slice(2).filter((c) => c[1] !== "get")).toEqual([["hc", "send", id, "--", "--literal"]]);
});

test("failure: hc run failure releases the reserved key without sending or killing", async () => {
  const { deps, mock, calls, launch } = fixture();
  mock.fail = "run";
  await expect(launch()).rejects.toThrow("hc run failed: injected failure");
  expect(await deps.registry.read(key)).toBeNull();
  expect(calls.map(([exe, op]) => [exe, op])).toEqual([["hc", "run"]]);
});
