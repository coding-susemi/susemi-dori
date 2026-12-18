import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { terminalBackend } from "./backend.ts";
import { type DoriConfig, fill } from "./config.ts";
import type { FlowDeps } from "./done-flow.ts";
import { readScreen, sendVerified, statusLookup } from "./panes.ts";
import { LANE_KEY, type Lane } from "./registry.ts";
import { awaitIdle, confirmed, deliverExecution, STARTUP_FAILURE } from "./launch-confirm.ts";
import { LaunchError, resolveRoute, type Route } from "./launch-route.ts";
import { protectedPane } from "./pane-close.ts";
import { iso } from "./run.ts";
import { Reports } from "./reports.ts";
import { doneSyntaxErrors } from "./signals.ts";
import type { BudgetLimits } from "./supervision.ts";
import { Lessons, renderLessons } from "./lessons.ts";

export type LaunchInput = {
  readonly key: string;
  readonly title: string;
  readonly brief: string;
  readonly done: string;
  readonly thread?: string;
  readonly model?: string;
  readonly agent?: string;
  readonly plan?: string;
  readonly cwd?: string;
  readonly budget?: BudgetLimits;
  readonly activityPaths?: readonly string[];
};

export { LaunchError };
export type PreparedRoute = Route & {
  readonly lane: Lane;
  readonly preamble: string;
  readonly rawBrief: string;
  readonly warnings: string[];
  readonly prompt: string;
};

const agentFooterShown = (screen: string, agent: string): boolean =>
  new RegExp(`▌\\s*${agent.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(screen);
// `goalMarker` is the agent's status text while a goal is active (omo: `Pursuing goal`). A lane that starts but never
// sets its goal stops after its first turn, so a ready status alone is not a good start. The status line shares its row
// with other extensions' status text, so the marker is matched in the footer (the last lines), never in agent output
// that quotes it. An empty marker turns the check off.
const GOAL_CHECKS = 6;
const goalShown = (screen: string, marker: string): boolean =>
  screen.split("\n").filter((s) => s.trim()).slice(-3).join("\n").includes(marker);

export const validateLaunch = async (deps: FlowDeps, input: LaunchInput): Promise<void> => {
  if (!LANE_KEY.test(input.key)) throw new LaunchError(`key must match ${LANE_KEY}`);
  if (await deps.registry.read(input.key)) throw new LaunchError(`lane ${input.key} is already registered`);
  const errors = doneSyntaxErrors(input.done);
  if (errors.length) throw new LaunchError(`Done line is not checkable: ${errors.join("; ")}`);
  for (const [name, value] of Object.entries(input.budget ?? {})) {
    if (value != null && (!Number.isFinite(value) || value < 0)) throw new LaunchError(`invalid ${name} ceiling`);
  }
};

// The footer names this CLI by path: a bare `dori` can resolve to the root harness, whose `report` accepts unknown
// flags and writes no journal, so a jsonl-v1 lane would read NO-REPORT for its whole life.
export const shellQuote = (s: string): string => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`);
export const cliCommand = (path: string = fileURLToPath(new URL("./cli.ts", import.meta.url))): string => `bun ${shellQuote(path)}`;
const CLI = cliCommand();

const FOOTER_HEADING = "## Lane footer (written by dori launch)";
const BRIEF_START = "<!-- dori launch: the brief starts below -->";
const FOOTER_START = "<!-- dori launch: footer start -->";
const FOOTER_END = "<!-- dori launch: footer end -->";

// Older launches overwrote their input. Strip only a complete generated footer on a retry.
const originalBrief = (text: string): string => {
  const brief = text.replace(/\s*$/, "");
  const foot = brief.endsWith(FOOTER_END) ? brief.lastIndexOf(`\n${FOOTER_START}\n`) : -1;
  if (foot === -1) return brief;
  const start = brief.indexOf(`${BRIEF_START}\n`);
  return brief.slice(start === -1 || start > foot ? 0 : start + BRIEF_START.length + 1, foot).replace(/\s*$/, "");
};

export const footer = (lane: Lane, leadPane: string, identities: DoriConfig["repoIdentities"] = {}): string => [
  "",
  FOOTER_START,
  FOOTER_HEADING,
  `- Key: ${lane.key}. Work thread: ${lane.thread}.`,
  `- Done = ${lane.done}. The lane closes only when every signal reads back live.`,
  `- Persist each milestone, blocker, question, halt and completion with ${CLI} report ${lane.key} --kind milestone|blocker|question|halted|done --text "what, with evidence links". It appends reports.jsonl and prints the human [REPORT] line; send that line to pane ${leadPane || "(lead pane)"} as an argv array, never a shell string.`,
  ...(Object.keys(identities).length ? [
    "- Before committing, set the repository's identity below for that command only; never change the global Git identity. For a repository not listed, ask the lead for its identity before the first commit.",
    ...Object.entries(identities).map(([repo, identity]) => `  - ${repo}: git -c user.name=${quoteForPane(identity.name)} -c user.email=${quoteForPane(identity.email)} commit ...`),
  ] : []),
  `- Before claiming PR work done, run ${CLI} verify-pr <owner/repo> <number>. A PR with source fix commits must change a test or carry a "No test: <reason>" line in its body; a fix commit without its own test is a warning. Run the printed UI test loop at the reported head before calling those tests stable.`,
  `- After each completed step: ${CLI} checkpoint ${lane.key} --step <unique-step> --result <result> --evidence <path-or-URL> [--remote-effect <completed-push/merge/deploy-receipt>] (one flag per receipt).`,
  `- On resume, run ${CLI} checkpoints ${lane.key} before doing work. Never repeat a recorded remote side effect. If a crash may have happened between the remote action and checkpoint, read the live remote receipt first and use the service's idempotency key; a local journal cannot make that remote action atomic.`,
  `- Supervision ceilings: ${JSON.stringify(lane.budget ?? {})}. A breach marks blocked and alerts; it never kills the agent. Report a blocker and wait for the lead's decision rather than overriding the ceiling.`,
  `- When done: ${CLI} claim-done ${lane.key} --evidence "<merge SHA, closed issue, version>". See references/done-protocol.md.`,
  FOOTER_END,
  "",
].join("\n");

export const adoptLane = async (deps: FlowDeps, input: LaunchInput & { readonly pane: string }): Promise<Lane> => {
  await validateLaunch(deps, input);
  const lane: Lane = { key: input.key, title: input.title, thread: input.thread ?? "none", pane: input.pane, brief: input.brief, done: input.done, cwd: input.cwd ?? deps.config.defaultCwd, openedAt: iso(deps.clock) };
  const backend = terminalBackend(deps.run);
  const paneCreatedMs = backend.name === "doriterm" ? (await backend.get(input.pane))?.paneCreatedMs : undefined;
  if (backend.name === "doriterm" && !paneCreatedMs) throw new LaunchError(`unknown live identity: ${input.pane}`);
  const adopted = { ...lane, paneCreatedMs };
  await deps.registry.write(adopted);
  return adopted;
};

export const prepareLaunch = async (deps: FlowDeps, input: LaunchInput): Promise<PreparedRoute> => {
  await validateLaunch(deps, input);
  const cwd = input.cwd ?? deps.config.defaultCwd;
  const briefFile = Bun.file(input.brief);
  if (!(await briefFile.exists())) throw new LaunchError(`brief not found: ${input.brief}`);
  const rawBrief = originalBrief(await briefFile.text());
  let route: Route;
  try {
    route = resolveRoute(input, rawBrief, cwd);
  } catch (error) {
    if (error instanceof LaunchError) throw error;
    throw new LaunchError(error instanceof Error ? error.message : String(error), { cause: error });
  }
  const model = route.explicitModel ?? (route.kind === "execute" ? undefined : deps.config.defaultModel);
  const brief = resolve(deps.config.stateDir, "lanes", input.key, `brief-attempt-${deps.clock.now()}.md`);
  if (/[`"\x00-\x1f\x7f-\x9f]|\$\(/.test(brief)) throw new LaunchError("unsafe attempt brief path");
  const draft: Lane = {
    key: input.key, title: input.title, thread: input.thread ?? "none", brief, done: input.done, cwd, model,
    openedAt: iso(deps.clock), reportProtocol: "jsonl-v1",
    budget: {
      ...deps.config.supervision.defaults, ...deps.config.supervision.lanes?.[input.key],
      // An undefined field is absent, so it keeps the configured ceiling; only null turns one off.
      ...Object.fromEntries(Object.entries(input.budget ?? {}).filter(([, value]) => value !== undefined)),
    },
    activityPaths: input.activityPaths ?? [],
  };
  // A damaged journal line is a warning: it must not keep a lane from starting or hide the lessons around it.
  const { lessons, problems } = new Lessons(deps.config.stateDir).forRepo(cwd);
  const base = `${deps.config.launchKeywords}. Read and execute the lane brief at "${brief}" in full. You are the ${input.key} lane; report as the brief's footer says.`;
  const prompt = route.kind === "execute"
    ? `/skill:ulw-execute ${route.slug}${route.source === "explicit" ? ` --agent ${route.agent}` : ""} --expected-plan-sha256 ${route.bundleSha256} --brief "${brief}"`
    : route.kind === "plan" ? `/skill:ulw-plan ${route.relativePlan ? `${route.relativePlan} ` : ""}${base}` : base;
  return { ...route, prompt, lane: draft, rawBrief, warnings: problems.map((problem) => `LESSON_WARNING ${problem}`),
    preamble: `${renderLessons(lessons)}${BRIEF_START}\n${rawBrief}\n${footer(draft, deps.config.leadPane, deps.config.repoIdentities)}` };
};

export const launchLane = async (deps: FlowDeps, input: LaunchInput): Promise<{ readonly lane: Lane; readonly startup: string; readonly warnings: string[] }> => {
  const prepared = await prepareLaunch(deps, input);
  return { ...(await startLane(deps, prepared)), warnings: prepared.warnings };
};

const startLane = async (deps: FlowDeps, route: PreparedRoute): Promise<{ readonly lane: Lane; readonly startup: string }> => {
  const { lane: draft, prompt, agent: targetAgent } = route;
  const { key, brief } = draft;
  const cwd = draft.cwd ?? deps.config.defaultCwd;
  const backend = terminalBackend(deps.run);
  const template = deps.config.agentCommand;
  const argv = fill(template.filter((part, i) => {
    if (route.delivery !== "argv" && part.includes("{prompt}")) return false;
    if (route.kind !== "execute") return true;
    return !part.includes("{model}") && !part.startsWith("--model=") && part !== "--model" && template[i - 1] !== "--model";
  }), { model: draft.model ?? "", prompt });
  if (route.kind === "execute" && route.explicitModel) argv.push("--model", route.explicitModel);
  let lane = draft;
  let reserved = false;
  let written = false;
  try {
    mkdirSync(dirname(brief), { recursive: true, mode: 0o700 });
    writeFileSync(brief, route.preamble, { flag: "wx", mode: 0o600 });
    written = true;
    await backend.launch({ key, cwd, workspace: deps.config.laneWorkspace, argv }, async (target) => {
      const firstPane = !lane.pane;
      lane = { ...(reserved ? await deps.registry.read(key) ?? draft : draft), ...target };
      await deps.registry.write(lane);
      reserved = true;
      // Launch activity starts the journal but is never posted as the lane's own report.
      if (firstPane && lane.pane) new Reports(deps.config.stateDir).append({ type: "activity", key: lane.key, at: iso(deps.clock), state: "running", text: `lane launched in ${lane.pane}` });
    });
    if (!lane.pane) throw new LaunchError("terminal launch returned no pane");
    if (route.delivery !== "argv") await awaitIdle(deps, lane.pane);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (lane.pane) {
      const id = lane.pane;
      const live = (await backend.list()).find(p => p.pane_id === id);
      if (live && (live.agent_status !== "idle" || protectedPane(id) || id === deps.config.leadPane
        || deps.config.ignorePanes.includes(id) || (live.tab_id && lane.tab && live.tab_id !== lane.tab)
        || (lane.paneCreatedMs && live.paneCreatedMs !== lane.paneCreatedMs)))
        throw new LaunchError(`${reason}; refusing to close unverified or busy pane ${id}`);
      if (live) {
        const closed = await backend.close(lane, deps.clock);
        if (!closed.ok || (await backend.list()).some(p => p.pane_id === id))
          throw new LaunchError(`${reason}; pane removal unconfirmed: ${id}`);
      }
    }
    if (reserved) unlinkSync(deps.registry.path(key));
    if (written) unlinkSync(brief);
    throw new LaunchError(reason, { cause: error });
  }
  const pane = lane.pane;
  const input = draft;
  if (route.kind === "execute") return deliverExecution(deps, route, { ...lane, pane });
  if (route.delivery !== "argv") {
    if (route.kind === "plan") {
      const delivery = await sendVerified(deps.run, deps.clock, pane, prompt);
      if (delivery === "failed") return { lane, startup: `STARTUP_UNCONFIRMED ${input.key} ${pane}: prompt delivery failed` };
      let afterPlan = await readScreen(deps.run, pane, 40);
      for (let poll = 0; poll < 10 && !agentFooterShown(afterPlan, "prometheus"); poll++) {
        await deps.clock.sleep(1500);
        afterPlan = await readScreen(deps.run, pane, 40);
        const bad = STARTUP_FAILURE.exec(afterPlan);
        if (bad) return { lane, startup: `STARTUP_ERROR ${input.key} ${pane}: ${bad[0]}` };
      }
      if (!agentFooterShown(afterPlan, "prometheus")) {
        return { lane, startup: `STARTUP_UNCONFIRMED ${input.key} ${pane}: footer did not switch to prometheus after /skill:ulw-plan; last lines: ${lastLines(afterPlan)}` };
      }
    } else {
      if (!(await terminalBackend(deps.run).submit(pane, `/agent ${targetAgent}`))) {
        return { lane, startup: `STARTUP_UNCONFIRMED ${input.key} ${pane}: /agent ${targetAgent} delivery failed` };
      }
      if (!await confirmed(deps, pane, route)) {
        return { lane, startup: `STARTUP_UNCONFIRMED ${key} ${pane}: footer did not switch to ${targetAgent}` };
      }
      const delivery = await sendVerified(deps.run, deps.clock, pane, prompt);
      if (delivery === "failed") return { lane, startup: `STARTUP_UNCONFIRMED ${input.key} ${pane}: prompt delivery failed` };
      await deps.clock.sleep(1500);
    }
  } else {
    await deps.clock.sleep(20_000);
  }
  const screen = await readScreen(deps.run, pane, 40);
  const bad = STARTUP_FAILURE.exec(screen);
  if (bad) return { lane, startup: `STARTUP_ERROR ${input.key} ${pane}: ${bad[0]}` };
  const { status, error } = await statusLookup(deps.run, pane);
  if (status === "idle" || status === "working") {
    const marker = deps.config.goalMarker;
    let shown = screen;
    for (let check = 0; marker && !goalShown(shown, marker); check++) {
      if (check === GOAL_CHECKS) return { lane, startup: `STARTUP_NO_GOAL ${input.key} ${pane}: the agent is running but shows no goal after ${20 + GOAL_CHECKS * 10} s; last lines: ${lastLines(shown)}` };
      await deps.clock.sleep(10_000);
      shown = await readScreen(deps.run, pane, 40);
      // The goal is only good news while the agent is still running: re-check the status on every re-read.
      const again = await statusLookup(deps.run, pane);
      if (again.status !== "idle" && again.status !== "working") {
        const lost = again.error ? `status lookup failed: ${again.error}` : `agent status became ${again.status ?? "none"}`;
        return { lane, startup: `STARTUP_UNCONFIRMED ${input.key} ${pane}: ${lost} while waiting for its goal; last lines: ${lastLines(shown)}` };
      }
      // A late failure stops the agent. A working agent's own output may quote these phrases (a file or log it reads),
      // so only an idle agent with no goal is checked for one.
      const failed = again.status === "idle" && !goalShown(shown, marker) ? STARTUP_FAILURE.exec(shown) : null;
      if (failed) return { lane, startup: `STARTUP_ERROR ${input.key} ${pane}: ${failed[0]}` };
    }
    return { lane, startup: `STARTUP_OK ${input.key} ${pane}` };
  }
  const why = error ? `status lookup failed: ${error}` : `no ready agent status (${status ?? "none"})`;
  return { lane, startup: `STARTUP_UNCONFIRMED ${input.key} ${pane}: ${why}; last lines: ${lastLines(screen)}` };
};

const lastLines = (screen: string): string =>
  screen.split("\n").map((s) => s.trim()).filter(Boolean).slice(-3).join(" / ").replace(/\/(Users|home|Volumes|private)\/\S+/g, "(local path)").slice(0, 240) || "(blank)";

// Panes on Windows run PowerShell, where a single quote inside a single-quoted string is doubled rather than
// closed with bash's '\'' — using the bash form leaves the shell waiting at a continuation prompt.
export const quoteForPane = (arg: string): string => {
  if (/^[\w./:@=-]+$/.test(arg)) return arg;
  if (process.platform === "win32") return `'${arg.replace(/'/g, "''")}'`;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
};
