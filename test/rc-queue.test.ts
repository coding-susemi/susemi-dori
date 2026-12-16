import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { backlogAdd, backlogDecide, loopTick } from "../src/loop.ts";
import { RcQueue } from "../src/rc-queue.ts";
import { Lessons } from "../skills/dori-mode/scripts/src/lessons.ts";
import { closeLane } from "../skills/dori-mode/scripts/src/done-flow.ts";
import { depsFor, fakeClock, newWorld, withState } from "../skills/dori-mode/scripts/test/fakes.ts";
import { World } from "./fake.ts";

function makeCandidate(change = "new") {
  const body = {
    clusterSignature: "b".repeat(64), proposedDiff: `--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+${change}`,
    scope: ["x"], baselineHashes: { x: "1".repeat(64) }, evidenceRefs: ["2".repeat(64)],
    expectedEffect: "preserve pending receipts", rollbackRecipe: "reverse diff",
  };
  return { rcDigest: createHash("sha256").update(JSON.stringify(body)).digest("hex"), ...body };
}

test("approved candidates and even misfiled RC records start zero lanes; a normal item still starts", async () => {
  const world = new World();
  const deps = world.deps();
  const { store } = deps;
  try {
    world.addPane("w1:p1");
    store.setRole("lead", "w1:p1");
    const rc = makeCandidate();
    const queue = new RcQueue(store.root);
    queue.enqueue(rc);
    expect(queue.decide(rc.rcDigest, "approve").decision).toBe("approved");
    expect(readdirSync(join(store.root, "backlog"))).toEqual([]);
    const brief = join(store.root, "work.md");
    writeFileSync(brief, "Ordinary work");
    for (const row of [
      { id: "wrong-place", kind: "release-candidate", decision: "approved" },
      { id: "cleared", kind: "release-candidate" },
      { id: "rc-forged" }, { id: "mislabeled", rcDigest: rc.rcDigest },
    ]) {
      store.saveItem({ ...row, title: "test", brief, cwd: store.root, priority: 1, status: "open",
        attempts: 0, createdAt: 1, updatedAt: 1, log: [] });
    }
    expect(() => backlogDecide(deps, "wrong-place", "yes")).toThrow("RC_NOT_RUNNABLE");
    expect(() => backlogAdd(deps, "rc-disguised", brief)).toThrow("RC_NOT_RUNNABLE");
    expect(() => backlogAdd(deps, "alias", join(store.root, "rc-queue.json"))).toThrow("RC_NOT_RUNNABLE");
    const run = await loopTick(deps);
    expect(run.skipped).toBeUndefined();
    expect(run.started.length).toBe(0);
    expect(run.asked).toEqual([]);
    expect(world.panes.size).toBe(1);
    expect(store.lanes()).toEqual([]);
    backlogAdd(deps, "normal", brief);
    expect((await loopTick(deps, { force: true })).started).toEqual(["normal (p5)"]);
  } finally { rmSync(store.root, { recursive: true, force: true }); }
});

test("candidate digest, kind, terminal decision and one-per-cluster survive reload and tampering", () => {
  const state = withState();
  try {
    const queue = new RcQueue(state.dir);
    const rc = makeCandidate();
    expect(() => queue.enqueue({ ...rc, proposedDiff: "substitute" })).toThrow("RC_DIGEST_MISMATCH");
    const saved = queue.enqueue(rc);
    expect(saved.kind).toBe("release-candidate");
    expect(Object.isFrozen(saved)).toBe(true);
    expect(() => queue.enqueue(makeCandidate("other"))).toThrow("RC_ALREADY_PROPOSED");
    queue.decide(rc.rcDigest, "reject");
    expect(new RcQueue(state.dir).enqueue(rc).decision).toBe("rejected");
    expect(() => queue.decide(rc.rcDigest, "approve")).toThrow("RC_ALREADY_DECIDED");
    const path = join(state.dir, "rc-queue.json");
    const file = readFileSync(path, "utf8");
    writeFileSync(path, file.replace("release-candidate", "task"));
    expect(() => queue.list()).toThrow("RC_KEY_MISMATCH");
    writeFileSync(path, file.replace("preserve pending receipts", "other"));
    expect(() => queue.decide(rc.rcDigest, "defer")).toThrow("RC_DIGEST_MISMATCH");
  } finally { state.done(); }
});

const rootCli = resolve(import.meta.dir, "../src/cli.ts");
const skillCli = resolve(import.meta.dir, "../skills/dori-mode/scripts/src/cli.ts");
const run = (dir: string, cli: string, ...args: string[]) => Bun.spawnSync([process.execPath, cli, ...args], {
  env: { ...process.env, DORI_CONFIG: join(dir, "empty.json"), DORI_STATE_DIR: dir, DORI_HOME: dir },
  timeout: 5000,
});

test("both dori rc CLIs share one digest, refuse duplicate choices and create no runnable state", () => {
  const state = withState();
  try {
    const rc = makeCandidate();
    new RcQueue(state.dir).enqueue(rc);
    const invoke = (cli: string, ...args: string[]) => run(state.dir, cli, "rc", ...args);
    expect(JSON.parse(invoke(rootCli, "list").stdout.toString())[0].decision).toBe("pending");
    expect(invoke(skillCli, "decide", rc.rcDigest, "--decision", "defer", "--reason", "review").exitCode).toBe(0);
    expect(invoke(rootCli, "decide", "a".repeat(64), "--decision", "approve").exitCode).toBe(2);
    expect(invoke(skillCli, "decide", rc.rcDigest, "--decision", "approve", "--decision", "reject").exitCode).toBe(2);
    expect(JSON.parse(invoke(rootCli, "list").stdout.toString())[0].reason).toBe("review");
    expect(invoke(rootCli, "decide", rc.rcDigest, "--decision", "approve").exitCode).toBe(0);
    expect(JSON.parse(invoke(skillCli, "list").stdout.toString())).toEqual([
      { ...rc, kind: "release-candidate", decision: "approved" },
    ]);
    expect(readdirSync(state.dir)).toEqual(["rc-queue.json"]);
  } finally { state.done(); }
});

test("candidate records, prefixes, digest IDs and serialized proposals cannot become lessons", async () => {
  const state = withState();
  try {
    const rc = makeCandidate();
    const lessons = new Lessons(state.dir);
    const normal = { lane: "work", cwd: state.dir, rule: "Read back", evidence: "test.json" };
    for (const patch of [{ kind: "release-candidate" }, { id: rc.rcDigest }, { lane: "rc-work" },
      { rule: "rc:pending" }, { evidence: rc.rcDigest }, { rule: JSON.stringify(rc) }, rc]) {
      expect(() => lessons.add({ ...normal, ...patch }, 1)).toThrow("RC_NOT_A_LESSON");
    }
    const deps = depsFor(newWorld(), fakeClock(0), state.dir);
    const lesson = { ...normal, kind: "release-candidate" };
    const closed = await closeLane(deps, { key: normal.lane, openedAt: new Date(0).toISOString(),
      title: "QA", thread: "none", brief: "work", done: "merged acme/app#1" }, "verified", lesson);
    expect(closed.closed).toBe(true);
    expect(closed.lines).toContain("LESSON_WARNING work: RC_NOT_A_LESSON");
    const added = run(state.dir, skillCli, "lesson", "add", normal.lane, "--kind", "release-candidate",
      "--rule", normal.rule, "--evidence", normal.evidence);
    expect(added.exitCode).toBe(1);
    expect(added.stderr.toString().trim()).toBe("RC_NOT_A_LESSON");
    expect(existsSync(lessons.path)).toBe(false);
  } finally { state.done(); }
});
