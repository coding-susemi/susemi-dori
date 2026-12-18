import { terminalBackend } from "./backend.ts";
import type { FlowDeps } from "./done-flow.ts";
import type { PreparedRoute } from "./launch.ts";
import { LaunchError, type Route } from "./launch-route.ts";
import { readScreen, statusLookup } from "./panes.ts";
import { type Lane, withStatus } from "./registry.ts";
import { iso } from "./run.ts";

export const STARTUP_FAILURE = /Cannot find module|All fallback models failed|No API key|model_not_available|usage limit|rate limit|quota|Session crashed|unknown provider/i;

export const awaitIdle = async (deps: FlowDeps, pane: string): Promise<void> => {
  for (let attempt = 0; attempt < 30; attempt++) {
    await deps.clock.sleep(1500);
    const screen = Bun.stripANSI(await readScreen(deps.run, pane, 40));
    const failure = STARTUP_FAILURE.exec(screen);
    if (failure) throw new LaunchError(`startup failed: ${failure[0]}`);
    if (/\b(Sisyphus|Hephaestus|Prometheus|Atlas)\b/i.test(screen)
      && (await statusLookup(deps.run, pane)).status === "idle") return;
  }
  throw new LaunchError(`pane ${pane} did not reach idle`);
};

export const confirmed = async (deps: FlowDeps, pane: string, route: Route): Promise<boolean> => {
  const role = route.agent.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const footer = new RegExp(`▌\\s*${role}\\b`, "i");
  for (let poll = 0; poll < 10; poll++) {
    await deps.clock.sleep(1500);
    const lines = Bun.stripANSI(await readScreen(deps.run, pane, 40)).split(/\r?\n/).filter(line => line.trim()).slice(-4);
    const { status } = await statusLookup(deps.run, pane);
    if (status !== "idle" && status !== "working") continue;
    if (!lines.some(line => footer.test(line) && !line.includes("(대기)"))) continue;
    if (route.kind !== "execute" || lines.some(line => line.includes("Pursuing goal"))) return true;
  }
  return false;
};

export const deliverExecution = async (deps: FlowDeps, route: PreparedRoute, lane: Lane & { readonly pane: string }) => {
  const { pane, key } = lane;
  let reason = `could not confirm ${route.agent} footer and active goal after submission`;
  // A lost acknowledgement cannot distinguish a failed paste from a submitted command.
  try {
    const accepted = await terminalBackend(deps.run).submit(pane, route.prompt);
    if (accepted && await confirmed(deps, pane, route)) return { lane, startup: `STARTUP_OK ${key} ${pane}` };
    if (!accepted) reason = "execution submission not acknowledged";
  } catch (error) {
    reason = `execution confirmation failed: ${error instanceof Error ? error.message : String(error)}`;
  }
  const latest = await deps.registry.read(key) ?? lane;
  const paused = withStatus(latest, "paused", `Quarantined: ${reason}`, iso(deps.clock), { quarantineReason: reason });
  await deps.registry.write(paused);
  return { lane: paused, startup: `STARTUP_UNCONFIRMED ${key} ${pane}: ${reason}` };
};
