import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";

import { launchLane, LaunchError, prepareLaunch } from "../src/launch.ts";
import { depsFor, fakeClock, fakeRunner, newWorld, sent, withState } from "./fakes.ts";
import { freshnessTick } from "../src/freshness.ts";
import { syncRegistry } from "../src/sync.ts";
import { reconcilePanes } from "../src/boot.ts";
import { retireLane } from "../src/done-flow.ts";
import { readPlanBundle, sha256 } from "../src/plan-bundle.mjs";

let cleanup: (() => void) | undefined;
let previousBackend: string | undefined;
beforeEach(() => {
  previousBackend = process.env.DORI_TERM_BACKEND;
  process.env.DORI_TERM_BACKEND = "herdr";
});
afterEach(() => {
  if (previousBackend === undefined) delete process.env.DORI_TERM_BACKEND;
  else process.env.DORI_TERM_BACKEND = previousBackend;
  cleanup?.();
  cleanup = undefined;
});

const digest = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
for (const [name, expected] of Object.entries({
  "execution-plan.mjs": "0904ee127929db475f66733080b556a2c1b92d79375f2160022b94282e357e56",
  "plan-bundle.mjs": "4baac93082868e7999b4645a7263bed37e0b52ff46de4146a74c1c3081af92fe",
})) test(`shipped ${name} matches the canonical PiOMO bytes`, () => {
  const root = process.env.PIOMO_PRIMARY_AGENTS_DIR || "C:/Users/USER/orca/projects/piomo-primary-agents-wt/three-role-atlas";
  const staged = digest(join(import.meta.dir, "../src", name));
  expect(staged).toBe(expected);
  if (existsSync(root)) expect(staged).toBe(digest(join(root, "src/core", name)));
});

const fixture = (text = "/ulw-execute demo", lead = "atlas") => {
  const state = withState();
  cleanup = state.done;
  const cwd = state.dir;
  const brief = join(cwd, "owner.md");
  const plans = join(cwd, ".omo/plans");
  mkdirSync(plans, { recursive: true });
  const plan = join(plans, "demo.md");
  writeFileSync(plan, lead ? `## TL;DR\nExecution lead: ${lead}\nExecution rationale: independent tasks\n` : "# Old\n");
  writeFileSync(brief, text);
  const input = { cwd, brief, title: "Work", key: "test-run", done: "file /tmp/out" };
  const w = newWorld();
  w.screen = "▌ Atlas\n❯";
  w.onEnterStatus = "working";
  const clock = fakeClock(1000);
  const waits: number[] = [];
  const base = depsFor(w, { ...clock, sleep: async (ms) => { waits.push(ms); } }, join(cwd, "state"));
  const run = fakeRunner(w);
  const deps = { ...base, run: async (args: readonly string[]) => {
    if (args[2] === "process-info") return { code: 0, out: '{"result":{}}', err: "" };
    if (args[2] === "create") {
      w.panes.push({ pane_id: "p1", workspace_id: "w", agent_status: "idle" });
      return { code: 0, out: JSON.stringify({ result: { root_pane: { pane_id: "p1" }, tab_id: "tab1" } }), err: "" };
    }
    if (args[2] === "close") w.panes = [];
    return run(args);
  } };
  return { input, plan, deps, w, waits, clock };
};

describe("plan routing", () => {
  test("a phase cannot declare the root lead and the digest binds the full bundle", async () => {
    const { input, deps, plan } = fixture();
    const phase = join(input.cwd, ".omo/plans/demo-phase1.md");
    const content = "## TL;DR\nExecution lead: atlas\nExecution rationale: phase only\n";
    writeFileSync(plan, "# Demo\n\n<!-- plan-phases:begin -->\n- [Phase 1 of 1](demo-phase1.md)\n<!-- plan-phases:end -->\n");
    writeFileSync(phase, "<!-- plan-bundle: demo phase 1 of 1 -->\n> Files: [demo.md](demo.md)\n<!-- /plan-bundle -->\n\n" + content);
    writeFileSync(join(input.cwd, ".omo/plans/demo-phases.json"), JSON.stringify({
      version: 1, root: "demo.md", sourceSha256: sha256("# Demo\n" + content),
      files: [{ path: "demo-phase1.md", sha256: digest(phase), bytes: readFileSync(phase).length }],
    }));
    expect(await prepareLaunch(deps, input)).toMatchObject({
      agent: "sisyphus", source: "legacy", bundleSha256: readPlanBundle(plan).sha256,
    });
  });
  test("reject a symlink even when its target is a valid plan", async () => {
    const { input, deps, plan } = fixture();
    symlinkSync(plan, join(input.cwd, ".omo/plans/linked.md"), "file");
    await expect(prepareLaunch(deps, { ...input, plan: "linked" })).rejects.toBeInstanceOf(LaunchError);
  });
  test("an invalid pane status cannot confirm even a matching goal and role", async () => {
    const { input, deps, w } = fixture();
    w.onEnterStatus = "blocked";
    w.screen = "▌ Atlas\nPursuing goal";
    expect((await launchLane(deps, input)).lane.status).toBe("paused");
  });
  test("a delayed ordinary switch accepts the tenth footer before sending the prompt", async () => {
    const { input, deps, w, waits } = fixture("# Ordinary job");
    w.screens = Array(10).fill("▌ Sisyphus");
    w.screen = "▌ Hephaestus\nPursuing goal";
    expect((await launchLane(deps, { ...input, agent: "hephaestus" })).startup).toStartWith("STARTUP_OK");
    expect(waits.slice(0, 11)).toEqual(Array(11).fill(1500));
    expect(sent(w)).toHaveLength(2);
  });
  for (const text of ["/skill:ulw-execute demo", "/ulw-execute", "Plan: .omo/plans/demo.md",
    "## Execution Plan\n- `.omo/plans/demo.md`", "# Execution Plan: demo",
    "~~~\n/ulw-execute bad\n~~~\n<!--\nPlan: bad\n-->\nPlan: demo",
    "```\n<!--\n```\n/ulw-execute demo\nPlan: bad"]) test(`discovers ${text} without side effects`, async () => {
    const { input, plan, deps, w } = fixture(text);
    const route = await prepareLaunch(deps, input);
    expect(route).toMatchObject({ kind: "execute", agent: "atlas", source: "declared", slug: "demo", bundleSha256: digest(plan) });
    expect(w.calls).toEqual([]);
    expect(existsSync(deps.config.stateDir)).toBe(false);
    expect(readFileSync(input.brief, "utf8")).toBe(text);
  });
  test("ignored examples and a sole root do not hijack ordinary work", async () => {
    const { input, deps } = fixture("```\n/ulw-execute demo\n```\n<!--\n/ulw-execute\n-->\n~~~\nPlan: demo\n~~~");
    expect(await prepareLaunch(deps, input)).toMatchObject({ kind: "ordinary", agent: "sisyphus", source: "ordinary" });
  });
  test("explicit plan overrides the brief; explicit role overrides the declared lead", async () => {
    const { input, deps } = fixture("/ulw-execute wrong");
    expect(await prepareLaunch(deps, { ...input, plan: ".omo/plans/demo.md", agent: "hephaestus" }))
      .toMatchObject({ agent: "hephaestus", source: "explicit", declaredLead: "atlas" });
  });
  test("planning targets a new canonical file", async () => {
    const { input, deps } = fixture("/skill:ulw-plan");
    expect(await prepareLaunch(deps, { ...input, plan: "new-plan" })).toMatchObject({
      kind: "plan", agent: "prometheus", relativePlan: ".omo/plans/new-plan.md",
    });
  });
  for (const plan of ["../demo", "demo-phase1.md", "Upper", "missing", "a".repeat(81)]) test(`rejects ${plan}`, async () => {
    const { input, deps } = fixture();
    await expect(prepareLaunch(deps, { ...input, plan })).rejects.toBeInstanceOf(LaunchError);
  });
  for (const bad of ["`", "$(", "\n", '"']) test(`rejects unsafe attempt path ${JSON.stringify(bad)}`, async () => {
    const { input, deps } = fixture();
    await expect(prepareLaunch({ ...deps, config: { ...deps.config, stateDir: deps.config.stateDir + bad } }, input)).rejects.toBeInstanceOf(LaunchError);
  });
  for (const reason of ["alias", "lead", "prometheus", "ambiguous"]) test(`fails closed on ${reason}`, async () => {
    const { input, plan, deps } = fixture("/ulw-execute", reason === "lead" ? "invalid" : "atlas");
    if (reason === "ambiguous") writeFileSync(join(input.cwd, ".omo/plans/other.md"), "# Old");
    await expect(prepareLaunch(deps, { ...input, brief: reason === "alias" ? plan : input.brief,
      plan: reason === "alias" ? "demo" : undefined, agent: reason === "prometheus" ? "prometheus" : undefined })).rejects.toBeInstanceOf(LaunchError);
  });
  for (const lead of ["atlas", "hephaestus", "sisyphus", ""]) test(`idle boot and single hash-bound delivery for ${lead || "legacy"}`, async () => {
    const { input, deps, plan, w } = fixture(undefined, lead);
    const agent = lead || "sisyphus";
    w.screens = [w.screen, `▌ ${agent} (대기)\nPursuing goal`, `▌ \x1b[32m${agent}\x1b[0m\n\nPursuing goal\nline\n❯`];
    const result = await launchLane(deps, input);
    expect(result.startup).toBe("STARTUP_OK test-run p1");
    expect(w.calls.find(c => c[2] === "run")?.slice(4)).toEqual(["omo"]);
    expect(result.lane.brief).toBe(join(deps.config.stateDir, "lanes/test-run/brief-attempt-1000.md"));
    expect(sent(w)).toEqual([`/skill:ulw-execute demo --expected-plan-sha256 ${digest(plan)} --brief "${result.lane.brief}"`]);
    expect(readFileSync(result.lane.brief, "utf8")).toContain("/ulw-execute demo");
  });
  test("explicit model and agent reach the two distinct transports", async () => {
    const { input, deps, w } = fixture();
    w.screens = [w.screen, "▌ Sisyphus\nPursuing goal"];
    const result = await launchLane(deps, { ...input, agent: "sisyphus", model: "provider/model" });
    expect(result.startup).toStartWith("STARTUP_OK");
    expect(w.calls.find(c => c[2] === "run")?.slice(4)).toEqual(["omo", "--model", "provider/model"]);
    expect(sent(w)[0]).toStartWith("/skill:ulw-execute demo --agent sisyphus --expected-plan-sha256 ");
  });
  test("before submission close and verify absence, remove reservation and attempt only", async () => {
    const { input, deps, w } = fixture();
    w.screen = "No API key";
    await expect(launchLane(deps, input)).rejects.toBeInstanceOf(LaunchError);
    expect(sent(w)).toEqual([]);
    expect(w.panes).toEqual([]);
    expect(w.calls.at(-1)?.[2]).toBe("list");
    expect(await deps.registry.read(input.key)).toBeNull();
    expect(existsSync(join(deps.config.stateDir, "lanes/test-run/brief-attempt-1000.md"))).toBe(false);
    expect(readFileSync(input.brief, "utf8")).toBe("/ulw-execute demo");
  });
  for (const screen of ["▌ Atlas (대기)\nPursuing goal", "▌ Atlas", "▌ Atlas\n1\n2\n3\nPursuing goal", "▌ Sisyphus\nPursuing goal"])
    test(`ambiguous submission quarantines without resend: ${screen}`, async () => {
      const { input, deps, w, waits, clock } = fixture();
      w.screens = [w.screen];
      w.screen = screen;
      const { lane, startup } = await launchLane(deps, input);
      expect(startup).toStartWith("STARTUP_UNCONFIRMED");
      expect(waits).toEqual(Array(11).fill(1500));
      expect(lane.status).toBe("paused");
      expect(lane.quarantineReason).toBeTruthy();
      expect(lane.history?.at(-1)?.note).toContain(lane.quarantineReason ?? "missing");
      clock.at += 3600000;
      expect((await freshnessTick(deps, input.cwd)).filter(a => a.kind === "nudged")).toEqual([]);
      expect(sent(w)).toHaveLength(1);
      expect((await syncRegistry(deps, true)).rows[0]?.status).toBe("paused");
      expect(reconcilePanes([lane], w.panes).lanes[0]?.status).toBe("paused");
      expect((await retireLane(deps, lane, "abort")).closed).toBe(false);
      w.panes = [];
      expect((await retireLane(deps, lane, "abort")).closed).toBe(true);
    });
});

describe("launchLane --agent", () => {
  test("default launch sends {prompt} in agentCommand", async () => {
    const state = withState();
    cleanup = state.done;
    const brief = join(state.dir, "brief.md");
    writeFileSync(brief, "# Brief\n");

    const w = newWorld();
    w.screen = "Pursuing goal\n❯";
    const orig = (await import("./fakes.ts")).fakeRunner(w);
    const deps = {
      ...depsFor(w, fakeClock(1000), state.dir),
      run: async (argv: readonly string[]) => {
        if (argv[0] === "herdr" && argv[1] === "tab" && argv[2] === "create") {
          w.calls.push([...argv]);
          w.panes.push({ pane_id: "w2:p99", workspace_id: "w2", agent_status: "working" });
          return { code: 0, out: JSON.stringify({ result: { tab_id: "w2:t99", root_pane: { pane_id: "w2:p99", tab_id: "w2:t99" } } }), err: "" };
        }
        return orig(argv);
      },
    };

    const res = await launchLane(deps, {
      key: "demo-lane",
      title: "Demo",
      brief,
      done: "file /tmp/x",
      model: "gpt-6.3-astra",
    });

    expect(res.startup).toBe("STARTUP_OK demo-lane w2:p99");
    const runCall = w.calls.find((c) => c[0] === "herdr" && c[1] === "pane" && c[2] === "run");
    expect(runCall?.slice(4, 7)).toEqual(["omo", "--model", "gpt-6.3-astra"]);
    expect(runCall?.[7]).toContain("Read and execute the lane brief");
    expect(sent(w)).toEqual([]);
  });

  test("--agent Hephaestus boots idle without {prompt}, switches agent once, then delivers prompt cleanly", async () => {
    const state = withState();
    cleanup = state.done;
    const brief = join(state.dir, "brief.md");
    writeFileSync(brief, "# Brief\n");

    const w = newWorld();
    w.screen = "▌ Hephaestus  gpt-6.3-astra · high\nPursuing goal\n❯\n";
    w.onEnterStatus = "working";
    const orig = (await import("./fakes.ts")).fakeRunner(w);
    let listCount = 0;
    const deps = {
      ...depsFor(w, fakeClock(1000), state.dir),
      run: async (argv: readonly string[]) => {
        if (argv[0] === "herdr" && argv[1] === "tab" && argv[2] === "create") {
          w.calls.push([...argv]);
          w.panes.push({ pane_id: "w2:p99", workspace_id: "w2", agent_status: "unknown" });
          return { code: 0, out: JSON.stringify({ result: { tab_id: "w2:t99", root_pane: { pane_id: "w2:p99", tab_id: "w2:t99" } } }), err: "" };
        }
        if (argv[0] === "herdr" && argv[1] === "pane" && argv[2] === "list") {
          listCount++;
          if (listCount >= 2 && w.panes[0] && w.panes[0].agent_status === "unknown") {
            w.panes[0].agent_status = "idle";
          }
          if (w.calls.some((c) => c[0] === "herdr" && c[2] === "send-text" && c[4] === "/agent Hephaestus") &&
              !w.calls.some((c) => c[0] === "herdr" && c[2] === "send-text" && c[4]?.includes("Read and execute"))) {
            if (w.panes[0]) w.panes[0].agent_status = "idle";
          }
        }
        return orig(argv);
      },
    };

    const res = await launchLane(deps, {
      key: "demo-heph",
      title: "Demo Hephaestus",
      brief,
      done: "file /tmp/x",
      model: "chatgpt-subscription/gpt-6.3-astra",
      agent: "Hephaestus",
    });

    expect(res.startup).toBe("STARTUP_OK demo-heph w2:p99");
    const runCall = w.calls.find((c) => c[0] === "herdr" && c[1] === "pane" && c[2] === "run");
    expect(runCall?.slice(4)).toEqual(["omo", "--model", "chatgpt-subscription/gpt-6.3-astra"]);
    const texts = sent(w);
    expect(texts[0]).toBe("/agent Hephaestus");
    expect(texts[1]).toContain("Read and execute the lane brief");
    expect(w.calls.some((c) => c[0] === "herdr" && c[2] === "send-keys" && c[4] === "Escape")).toBe(false);
  });

  test("--agent prometheus submits /skill:ulw-plan directly without Tab and confirms ▌ Prometheus", async () => {
    const state = withState();
    cleanup = state.done;
    const brief = join(state.dir, "brief-plan.md");
    writeFileSync(brief, "# Task: Demo Plan (ulw-plan)\n");

    const w = newWorld();
    w.screen = "▌ Sisyphus  gemini-4-hydrogen · high\n❯\n";
    w.onEnterStatus = "working";
    const orig = (await import("./fakes.ts")).fakeRunner(w);
    let listCount = 0;
    const deps = {
      ...depsFor(w, fakeClock(1000), state.dir),
      run: async (argv: readonly string[]) => {
        if (argv[0] === "herdr" && argv[1] === "tab" && argv[2] === "create") {
          w.calls.push([...argv]);
          w.panes.push({ pane_id: "w2:p99", workspace_id: "w2", agent_status: "unknown" });
          return { code: 0, out: JSON.stringify({ result: { tab_id: "w2:t99", root_pane: { pane_id: "w2:p99", tab_id: "w2:t99" } } }), err: "" };
        }
        if (argv[0] === "herdr" && argv[1] === "pane" && argv[2] === "list") {
          listCount++;
          if (listCount >= 2 && w.panes[0] && w.panes[0].agent_status === "unknown") {
            w.panes[0].agent_status = "idle";
          }
        }
        if (argv[0] === "herdr" && argv[1] === "pane" && argv[2] === "send-text" && argv[4]?.startsWith("/skill:ulw-plan ")) {
          w.screen = "▌ Prometheus  gemini-4-neon · xhigh\nPursuing goal\n❯\n";
        }
        return orig(argv);
      },
    };

    const res = await launchLane(deps, {
      key: "demo-plan",
      title: "Demo Plan",
      brief,
      done: "file /tmp/x",
      agent: "prometheus",
    });

    expect(res.startup).toBe("STARTUP_OK demo-plan w2:p99");
    expect(w.calls.some((c) => c[0] === "herdr" && c[2] === "send-keys" && c[4] === "Tab")).toBe(false);
    const texts = sent(w);
    expect(texts.length).toBe(1);
    expect(texts[0]?.startsWith("/skill:ulw-plan ")).toBe(true);
  });

  test("--agent prometheus fails closed when footer stays Sisyphus after /skill:ulw-plan", async () => {
    const state = withState();
    cleanup = state.done;
    const brief = join(state.dir, "brief-plan-fail.md");
    writeFileSync(brief, "# Task: Demo Plan (ulw-plan)\n");

    const w = newWorld();
    w.screen = "▌ Sisyphus  gemini-4-hydrogen · high\n❯\n";
    w.onEnterStatus = "working";
    const orig = (await import("./fakes.ts")).fakeRunner(w);
    let listCount = 0;
    const deps = {
      ...depsFor(w, fakeClock(1000), state.dir),
      run: async (argv: readonly string[]) => {
        if (argv[0] === "herdr" && argv[1] === "tab" && argv[2] === "create") {
          w.calls.push([...argv]);
          w.panes.push({ pane_id: "w2:p99", workspace_id: "w2", agent_status: "unknown" });
          return { code: 0, out: JSON.stringify({ result: { tab_id: "w2:t99", root_pane: { pane_id: "w2:p99", tab_id: "w2:t99" } } }), err: "" };
        }
        if (argv[0] === "herdr" && argv[1] === "pane" && argv[2] === "list") {
          listCount++;
          if (listCount >= 2 && w.panes[0] && w.panes[0].agent_status === "unknown") {
            w.panes[0].agent_status = "idle";
          }
        }
        return orig(argv);
      },
    };

    const res = await launchLane(deps, {
      key: "demo-plan-fail",
      title: "Demo Plan Fail",
      brief,
      done: "file /tmp/x",
      agent: "prometheus",
    });

    expect(res.startup).toContain("STARTUP_UNCONFIRMED demo-plan-fail w2:p99: footer did not switch to prometheus after /skill:ulw-plan");
    const texts = sent(w);
    expect(texts.length).toBe(1);
    expect(texts[0]?.startsWith("/skill:ulw-plan ")).toBe(true);
  });

  test("ulw-plan brief without --agent auto-enforces /skill:ulw-plan and confirms Prometheus", async () => {
    const state = withState();
    cleanup = state.done;
    const brief = join(state.dir, "brief-auto-plan.md");
    writeFileSync(brief, "# Task: Auto Plan (ulw-plan)\nRun /skill:ulw-plan workflow.\n");

    const w = newWorld();
    w.screen = "▌ Sisyphus  gemini-4-hydrogen · high\n❯\n";
    w.onEnterStatus = "working";
    const orig = (await import("./fakes.ts")).fakeRunner(w);
    let listCount = 0;
    const deps = {
      ...depsFor(w, fakeClock(1000), state.dir),
      run: async (argv: readonly string[]) => {
        if (argv[0] === "herdr" && argv[1] === "tab" && argv[2] === "create") {
          w.calls.push([...argv]);
          w.panes.push({ pane_id: "w2:p99", workspace_id: "w2", agent_status: "unknown" });
          return { code: 0, out: JSON.stringify({ result: { tab_id: "w2:t99", root_pane: { pane_id: "w2:p99", tab_id: "w2:t99" } } }), err: "" };
        }
        if (argv[0] === "herdr" && argv[1] === "pane" && argv[2] === "list") {
          listCount++;
          if (listCount >= 2 && w.panes[0] && w.panes[0].agent_status === "unknown") {
            w.panes[0].agent_status = "idle";
          }
        }
        if (argv[0] === "herdr" && argv[1] === "pane" && argv[2] === "send-text" && argv[4]?.startsWith("/skill:ulw-plan ")) {
          w.screen = "▌ Prometheus  gemini-4-neon · xhigh\nPursuing goal\n❯\n";
        }
        return orig(argv);
      },
    };

    const res = await launchLane(deps, {
      key: "demo-auto-plan",
      title: "Demo Auto Plan",
      brief,
      done: "file /tmp/x",
    });

    expect(res.startup).toBe("STARTUP_OK demo-auto-plan w2:p99");
    const texts = sent(w);
    expect(texts.length).toBe(1);
    expect(texts[0]?.startsWith("/skill:ulw-plan ")).toBe(true);
  });

  test("research brief mentioning /skill:ulw-plan in body bullets stays Sisyphus without hijacking to Prometheus", async () => {
    const state = withState();
    cleanup = state.done;
    const brief = join(state.dir, "brief-research.md");
    writeFileSync(brief, "# Task: Loop Research (ulw-research)\n\n## Cases\n- Mentioned /skill:ulw-plan switch bug in passing.\n- Recommended next plan.\n");

    const w = newWorld();
    w.screen = "Pursuing goal\n❯";
    const orig = (await import("./fakes.ts")).fakeRunner(w);
    const deps = {
      ...depsFor(w, fakeClock(1000), state.dir),
      run: async (argv: readonly string[]) => {
        if (argv[0] === "herdr" && argv[1] === "tab" && argv[2] === "create") {
          w.calls.push([...argv]);
          w.panes.push({ pane_id: "w2:p99", workspace_id: "w2", agent_status: "working" });
          return { code: 0, out: JSON.stringify({ result: { tab_id: "w2:t99", root_pane: { pane_id: "w2:p99", tab_id: "w2:t99" } } }), err: "" };
        }
        return orig(argv);
      },
    };

    const res = await launchLane(deps, {
      key: "demo-research",
      title: "Self-Improving Loop Research",
      brief,
      done: "file /tmp/x",
      model: "dori-google/gemini-4-hydrogen",
    });

    expect(res.startup).toBe("STARTUP_OK demo-research w2:p99");
    const runCall = w.calls.find((c) => c[0] === "herdr" && c[1] === "pane" && c[2] === "run");
    expect(runCall?.slice(4, 7)).toEqual(["omo", "--model", "dori-google/gemini-4-hydrogen"]);
    expect(runCall?.[7]).toContain("Read and execute the lane brief");
    expect(runCall?.[7]).not.toContain("/skill:ulw-plan");
  });
});
