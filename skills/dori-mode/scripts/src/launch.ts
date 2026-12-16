import { unlinkSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { terminalBackend } from "./backend.ts";
import { type DoriConfig, fill } from "./config.ts";
import type { FlowDeps } from "./done-flow.ts";
import { readScreen, sendVerified, statusLookup } from "./panes.ts";
import { LANE_KEY, type Lane } from "./registry.ts";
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
  readonly cwd?: string;
  readonly budget?: BudgetLimits;
  readonly activityPaths?: readonly string[];
};

export class LaunchError extends Error {}

const STARTUP_FAILURE = /Cannot find module|All fallback models failed|No API key|model_not_available|usage limit|rate limit|quota|Session crashed|unknown provider/i;

const isUlwPlanTask = (input: LaunchInput, briefText: string): boolean => {
  if (/\/skill:ulw-execute\b|\bulw-execute\b/i.test(input.title) || /^#\s*Task:.*\bulw-execute\b/im.test(briefText)) {
    return false;
  }
  if (input.agent?.trim().toLowerCase() === "prometheus") return true;
  if (/\bulw-plan\b/i.test(input.title)) return true;
  const heading = briefText.split(/\r?\n/, 6).join("\n");
  return /^#.*(?:\/skill:ulw-plan\b|\(ulw-plan\)|\bPlanning Only\b)/im.test(heading)
    || /^\s*\/skill:ulw-plan\b/im.test(briefText);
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

// startLane writes the launch text over the brief before the tab exists, so a retry after a failed tab create reads a
// brief that already has lessons and a footer. Rebuild from the text between the markers launch wrote, so a retry ships
// what a first launch would. Only a file that ends with launch's footer is cut: the owner's text may quote the heading.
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

export const prepareLaunch = async (deps: FlowDeps, input: LaunchInput): Promise<{ readonly lane: Lane; readonly preamble: string; readonly rawBrief: string; readonly warnings: string[] }> => {
  await validateLaunch(deps, input);
  const model = input.model ?? deps.config.defaultModel;
  const cwd = input.cwd ?? deps.config.defaultCwd;
  const briefFile = Bun.file(input.brief);
  if (!(await briefFile.exists())) throw new LaunchError(`brief not found: ${input.brief}`);
  const draft: Lane = {
    key: input.key, title: input.title, thread: input.thread ?? "none", brief: input.brief, done: input.done, cwd, model,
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
  const rawBrief = originalBrief(await briefFile.text());
  return { lane: draft, rawBrief, warnings: problems.map((problem) => `LESSON_WARNING ${problem}`), preamble: `${renderLessons(lessons)}${BRIEF_START}\n${rawBrief}\n${footer(draft, deps.config.leadPane, deps.config.repoIdentities)}` };
};

export const launchLane = async (deps: FlowDeps, input: LaunchInput): Promise<{ readonly lane: Lane; readonly startup: string; readonly warnings: string[] }> => {
  const prepared = await prepareLaunch(deps, input);
  return { ...(await startLane(deps, input, prepared.lane, prepared.preamble, prepared.rawBrief)), warnings: prepared.warnings };
};

const startLane = async (deps: FlowDeps, input: LaunchInput, draft: Lane, preamble: string, rawBrief: string): Promise<{ readonly lane: Lane; readonly startup: string }> => {
  const model = input.model ?? deps.config.defaultModel;
  const cwd = input.cwd ?? deps.config.defaultCwd;
  await Bun.write(input.brief, preamble);
  const isPlanTask = isUlwPlanTask(input, rawBrief);
  const basePrompt = `${deps.config.launchKeywords}. Read and execute the lane brief at ${input.brief} in full. You are the ${input.key} lane; report as the brief's footer says.`;
  const explicitAgent = input.agent?.trim();
  const targetAgent = explicitAgent || (isPlanTask ? "prometheus" : undefined);
  const switchAgent = Boolean(targetAgent && targetAgent.toLowerCase() !== "sisyphus");
  const isPlanTarget = targetAgent?.toLowerCase() === "prometheus" || isPlanTask;
  const prompt = isPlanTarget ? `/skill:ulw-plan ${basePrompt}` : basePrompt;
  const startTemplate = switchAgent
    ? deps.config.agentCommand.filter((part) => !part.includes("{prompt}"))
    : deps.config.agentCommand;
  const argv = fill(startTemplate, { model, prompt });
  let lane = draft;
  let reserved = false;
  try {
    await terminalBackend(deps.run).launch({ key: input.key, cwd, workspace: deps.config.laneWorkspace, argv }, async (target) => {
      const firstPane = !lane.pane;
      lane = { ...(reserved || lane.pane ? await deps.registry.read(input.key) ?? draft : draft), ...target };
      await deps.registry.write(lane);
      reserved = !lane.pane;
      // Launch activity starts the journal but is never posted as the lane's own report.
      if (firstPane && lane.pane) new Reports(deps.config.stateDir).append({ type: "activity", key: lane.key, at: iso(deps.clock), state: "running", text: `lane launched in ${lane.pane}` });
    });
  } catch (e) {
    if (reserved && !lane.pane) unlinkSync(deps.registry.path(input.key));
    throw new LaunchError(e instanceof Error ? e.message : String(e));
  }
  const pane = lane.pane;
  if (!pane) throw new LaunchError("terminal launch returned no pane");
  if (switchAgent && targetAgent) {
    let screen = "";
    let ready = false;
    for (let attempt = 0; attempt < 30; attempt++) {
      await deps.clock.sleep(1500);
      screen = await readScreen(deps.run, pane, 40);
      const bad = STARTUP_FAILURE.exec(screen);
      if (bad) return { lane, startup: `STARTUP_ERROR ${input.key} ${pane}: ${bad[0]}` };
      const { status } = await statusLookup(deps.run, pane);
      const readyUi = screen.includes("Sisyphus") || screen.includes("Hephaestus") || screen.includes("Prometheus");
      if (readyUi && (status === "idle" || /\b(?:Sisyphus|Hephaestus|Prometheus)\s+done\b/.test(screen))) {
        ready = true;
        break;
      }
    }
    if (!ready) {
      const { status, error } = await statusLookup(deps.run, pane);
      const why = error ? `status lookup failed: ${error}` : `pane did not reach idle before switch (${status ?? "none"})`;
      return { lane, startup: `STARTUP_UNCONFIRMED ${input.key} ${pane}: ${why}; last lines: ${lastLines(screen)}` };
    }
    if (isPlanTarget) {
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
      await deps.clock.sleep(1500);
      const afterAgent = await readScreen(deps.run, pane, 15);
      if (!agentFooterShown(afterAgent, targetAgent)) {
        return { lane, startup: `STARTUP_UNCONFIRMED ${input.key} ${pane}: footer did not switch to ${targetAgent}; last lines: ${lastLines(afterAgent)}` };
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
