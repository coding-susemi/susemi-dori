import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { launchLane } from "../src/launch.ts";
import type { Runner } from "../src/run.ts";
import { depsFor, fakeClock, newWorld, withState } from "./fakes.ts";

const vars = ["DORI_TERM_BACKEND", "HC_TERMINAL_ID", "HERDR_PANE_ID"] as const;
const saved = new Map<string, string | undefined>();
let state: ReturnType<typeof withState>;

beforeEach(() => {
  state = withState();
  for (const name of vars) {
    saved.set(name, process.env[name]);
    delete process.env[name];
  }
});

afterEach(() => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  state.done();
});

const hcFixture = (initialScreen: string, initialStatus = "idle") => {
  const w = newWorld();
  const base = depsFor(w, fakeClock(1000), state.dir, { supervision: { gitActivity: false } });
  const calls: string[][] = [];
  const sends: string[] = [];
  const terminal = {
    id: "t99",
    state: "live",
    labels: { workspace: "work", tab: "demo" },
    title: "Demo",
    cwd: base.config.defaultCwd,
    status: { state: initialStatus, app: "omo" },
  };
  const mock = { screen: initialScreen, getCount: 0, onSend: undefined as ((text: string) => void) | undefined };
  const run: Runner = async (argv, opts) => {
    if (argv[0] !== "hc") return base.run(argv, opts);
    calls.push([...argv]);
    const ok = (data: unknown = {}) => ({ code: 0, out: JSON.stringify(data), err: "" });
    switch (argv[1]) {
      case "run":
        return ok(terminal);
      case "get":
        mock.getCount++;
        return ok({ ...terminal, created_ms: 1000 });
      case "read":
        return ok({ how: "screen", text: mock.screen, complete: true });
      case "send": {
        const text = argv[3] === "--" ? (argv[4] ?? "") : (argv[3] ?? "");
        sends.push(text);
        terminal.status.state = "working";
        mock.onSend?.(text);
        return ok();
      }
      case "keys":
        return ok();
      default:
        throw new Error(`unexpected hc call: ${argv.join(" ")}`);
    }
  };
  return { deps: { ...base, run }, calls, sends, terminal, mock };
};

describe("launchLane --agent and ulw-plan auto-switch (hc backend)", () => {
  test("default launch sends {prompt} in agentCommand via hc run", async () => {
    const brief = join(state.dir, "brief.md");
    writeFileSync(brief, "# Brief\n");

    const { deps, calls, sends } = hcFixture("Working\nPursuing goal\n", "working");
    const res = await launchLane(deps, {
      key: "demo-lane",
      title: "Demo",
      brief,
      done: "file /tmp/x",
      model: "gpt-6.3-astra",
    });

    expect(res.startup).toBe("STARTUP_OK demo-lane t99");
    expect((await deps.registry.read("demo-lane"))?.paneCreatedMs).toBe(1000);
    const runCall = calls.find((c) => c[0] === "hc" && c[1] === "run");
    expect(runCall?.at(-1)).toContain("Read and execute the lane brief");
    expect(sends).toEqual([]);
  });

  test("--agent Hephaestus boots idle without {prompt}, switches agent once, then delivers prompt cleanly", async () => {
    const brief = join(state.dir, "brief.md");
    writeFileSync(brief, "# Brief\n");

    const { deps, calls, sends, terminal, mock } = hcFixture("▌ Sisyphus  gpt-6.3-astra · high\n❯\n", "unknown");
    mock.onSend = (text) => {
      if (text === "/agent Hephaestus") {
        mock.screen = "▌ Hephaestus  gpt-6.3-astra · high\n❯\n";
        terminal.status.state = "idle";
      } else if (text.includes("Read and execute")) {
        mock.screen = "▌ Hephaestus  gpt-6.3-astra · high\nPursuing goal\n";
        terminal.status.state = "working";
      }
    };
    const origRun = deps.run;
    const wrappedDeps = {
      ...deps,
      run: async (argv: readonly string[], opts?: Parameters<Runner>[1]) => {
        if (argv[0] === "hc" && argv[1] === "get" && terminal.status.state === "unknown" && mock.getCount >= 1) {
          terminal.status.state = "idle";
        }
        return origRun(argv, opts);
      },
    };

    const res = await launchLane(wrappedDeps, {
      key: "demo-heph",
      title: "Demo Hephaestus",
      brief,
      done: "file /tmp/x",
      model: "chatgpt-subscription/gpt-6.3-astra",
      agent: "Hephaestus",
    });

    expect(res.startup).toBe("STARTUP_OK demo-heph t99");
    const runCall = calls.find((c) => c[0] === "hc" && c[1] === "run");
    expect(runCall?.some((a) => a.includes("Read and execute"))).toBe(false);
    expect(sends[0]).toBe("/agent Hephaestus");
    expect(sends[1]).toContain("Read and execute the lane brief");
    expect(calls.some((c) => c[0] === "hc" && c[1] === "keys" && c[3] === "esc")).toBe(false);
  });

  test("--agent prometheus submits /skill:ulw-plan directly and confirms ▌ Prometheus", async () => {
    const brief = join(state.dir, "brief-plan.md");
    writeFileSync(brief, "# Task: Demo Plan (ulw-plan)\n");

    const { deps, calls, sends, terminal, mock } = hcFixture("▌ Sisyphus  gemini-4-hydrogen · high\n❯\n", "unknown");
    mock.onSend = (text) => {
      if (text.startsWith("/skill:ulw-plan ")) {
        mock.screen = "▌ Prometheus  gemini-4-neon · xhigh\nPursuing goal\n";
      }
    };
    const origRun = deps.run;
    const wrappedDeps = {
      ...deps,
      run: async (argv: readonly string[], opts?: Parameters<Runner>[1]) => {
        if (argv[0] === "hc" && argv[1] === "get" && terminal.status.state === "unknown" && mock.getCount >= 1) {
          terminal.status.state = "idle";
        }
        return origRun(argv, opts);
      },
    };

    const res = await launchLane(wrappedDeps, {
      key: "demo-plan",
      title: "Demo Plan",
      brief,
      done: "file /tmp/x",
      agent: "prometheus",
    });

    expect(res.startup).toBe("STARTUP_OK demo-plan t99");
    expect(calls.some((c) => c[0] === "hc" && c[1] === "keys")).toBe(false);
    expect(sends.length).toBe(1);
    expect(sends[0]?.startsWith("/skill:ulw-plan ")).toBe(true);
  });

  test("--agent prometheus fails closed when footer stays Sisyphus after /skill:ulw-plan", async () => {
    const brief = join(state.dir, "brief-plan-fail.md");
    writeFileSync(brief, "# Task: Demo Plan (ulw-plan)\n");

    const { deps, sends, terminal, mock } = hcFixture("▌ Sisyphus  gemini-4-hydrogen · high\n❯\n", "unknown");
    const origRun = deps.run;
    const wrappedDeps = {
      ...deps,
      run: async (argv: readonly string[], opts?: Parameters<Runner>[1]) => {
        if (argv[0] === "hc" && argv[1] === "get" && terminal.status.state === "unknown" && mock.getCount >= 1) {
          terminal.status.state = "idle";
        }
        return origRun(argv, opts);
      },
    };

    const res = await launchLane(wrappedDeps, {
      key: "demo-plan-fail",
      title: "Demo Plan Fail",
      brief,
      done: "file /tmp/x",
      agent: "prometheus",
    });

    expect(res.startup).toContain("STARTUP_UNCONFIRMED demo-plan-fail t99: footer did not switch to prometheus after /skill:ulw-plan");
    expect(sends.length).toBe(1);
    expect(sends[0]?.startsWith("/skill:ulw-plan ")).toBe(true);
  });

  test("ulw-plan brief without --agent auto-enforces /skill:ulw-plan and confirms Prometheus", async () => {
    const brief = join(state.dir, "brief-auto-plan.md");
    writeFileSync(brief, "# Task: Auto Plan (ulw-plan)\nRun /skill:ulw-plan workflow.\n");

    const { deps, sends, terminal, mock } = hcFixture("▌ Sisyphus  gemini-4-hydrogen · high\n❯\n", "unknown");
    mock.onSend = (text) => {
      if (text.startsWith("/skill:ulw-plan ")) {
        mock.screen = "▌ Prometheus  gemini-4-neon · xhigh\nPursuing goal\n";
      }
    };
    const origRun = deps.run;
    const wrappedDeps = {
      ...deps,
      run: async (argv: readonly string[], opts?: Parameters<Runner>[1]) => {
        if (argv[0] === "hc" && argv[1] === "get" && terminal.status.state === "unknown" && mock.getCount >= 1) {
          terminal.status.state = "idle";
        }
        return origRun(argv, opts);
      },
    };

    const res = await launchLane(wrappedDeps, {
      key: "demo-auto-plan",
      title: "Demo Auto Plan",
      brief,
      done: "file /tmp/x",
    });

    expect(res.startup).toBe("STARTUP_OK demo-auto-plan t99");
    expect(sends.length).toBe(1);
    expect(sends[0]?.startsWith("/skill:ulw-plan ")).toBe(true);
  });

  test("research brief mentioning /skill:ulw-plan in body bullets stays Sisyphus without hijacking to Prometheus", async () => {
    const brief = join(state.dir, "brief-research.md");
    writeFileSync(brief, "# Task: Loop Research (ulw-research)\n\n## Cases\n- Mentioned /skill:ulw-plan switch bug in passing.\n- Recommended next plan.\n");

    const { deps, calls, sends } = hcFixture("▌ Sisyphus  gemini-4-hydrogen · high\nPursuing goal\n", "working");
    const res = await launchLane(deps, {
      key: "demo-research",
      title: "Self-Improving Loop Research",
      brief,
      done: "file /tmp/x",
      model: "dori-google/gemini-4-hydrogen",
    });

    expect(res.startup).toBe("STARTUP_OK demo-research t99");
    const runCall = calls.find((c) => c[0] === "hc" && c[1] === "run");
    expect(runCall?.at(-1)).toContain("Read and execute the lane brief");
    expect(runCall?.at(-1)).not.toContain("/skill:ulw-plan");
    expect(sends).toEqual([]);
  });

  test("ulw-execute brief stays Sisyphus even when body mentions ulw-plan", async () => {
    const brief = join(state.dir, "brief-exec.md");
    writeFileSync(brief, "# Task: Execute Plan (ulw-execute)\n\n/skill:ulw-plan is referenced here.\n");

    const { deps, calls, sends } = hcFixture("▌ Sisyphus  gemini-4-hydrogen · high\nPursuing goal\n", "working");
    const res = await launchLane(deps, {
      key: "demo-exec",
      title: "Execute Approved Plan (ulw-execute)",
      brief,
      done: "file /tmp/x",
    });

    expect(res.startup).toBe("STARTUP_OK demo-exec t99");
    const runCall = calls.find((c) => c[0] === "hc" && c[1] === "run");
    expect(runCall?.at(-1)).toContain("Read and execute the lane brief");
    expect(runCall?.at(-1)).not.toContain("/skill:ulw-plan");
    expect(sends).toEqual([]);
  });
});
