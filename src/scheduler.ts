import { stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { MAX_REVIEW_ROUNDS_DEFAULT, runTask, settleExhausted, type WorkerConfig, type WorkerDeps } from "./worker.js";
import { boardChains, formatDuration, modelRoundsOf, modelWaitHolds, processRun, pruneModelWaits, type ModelWaitHold } from "./model-wait.js";
import { pruneGuardRefusals } from "./guard-refusals.js";
import type { Task } from "./task-file.js";
import { draftAncestor } from "./eligibility.js";

/** Where a task runs: its own `workdir` under the configured one, or the configured one. */
export function taskWorkdir(base: string, task: Task): string {
  return task.workdir === undefined ? base : resolve(base, task.workdir);
}

/**
 * The resource a workdir belongs to. Workspace reservation already treats a git
 * repository as one resource (its common dir is reserved), so the scheduler must
 * agree: two sibling task directories in one repo queue instead of colliding.
 */
export async function resourceKey(cwd: string): Promise<string> {
  let current = resolve(cwd);
  for (;;) {
    try {
      await stat(join(current, ".git"));
      return current;
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(cwd);
      current = parent;
    }
  }
}

/**
 * Reject unknown dependencies and cycles before anything runs. A cycle would
 * otherwise leave every participant permanently waiting, which looks like a
 * hang rather than an error. Parent links are checked the same way: an unknown
 * one is a broken board, and a cycle is a bundle that can never be approved.
 */
export function assertAcyclic(tasks: Task[]): void {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  for (const task of tasks) {
    for (const dependency of task.dependsOn) {
      if (!byId.has(dependency)) {
        throw new Error(`task ${task.id}: unknown task in depends_on: ${dependency}`);
      }
    }
    if (task.parentId !== undefined && !byId.has(task.parentId)) {
      throw new Error(`task ${task.id}: unknown task in parent_id: ${task.parentId}`);
    }
  }
  const state = new Map<string, "visiting" | "done">();
  const visit = (id: string, path: string[]): void => {
    const seen = state.get(id);
    if (seen === "done") return;
    if (seen === "visiting") {
      throw new Error(`dependency cycle: ${[...path, id].join(" -> ")}`);
    }
    state.set(id, "visiting");
    for (const dependency of byId.get(id)!.dependsOn) {
      visit(dependency, [...path, id]);
    }
    state.set(id, "done");
  };
  for (const task of tasks) visit(task.id, []);
  for (const task of tasks) {
    const path: string[] = [];
    let current: Task | undefined = task;
    while (current !== undefined && current.parentId !== undefined) {
      if (path.includes(current.id)) {
        throw new Error(`parent cycle: ${[...path.slice(path.indexOf(current.id)), current.id].join(" -> ")}`);
      }
      path.push(current.id);
      current = byId.get(current.parentId);
    }
  }
}

/** How many passes over the queue one `run` may take before giving up. */
const MAX_PASSES = 50;

/**
 * Open, with every dependency done and every ancestor approved. The last
 * condition is what holds a split bundle: its children are written as `open`,
 * and stay unclaimed until the parent is signed.
 *
 * The claim path checks the same thing again against a fresher board, so this
 * filter alone is not what keeps an unapproved child safe — it is what keeps
 * the scheduler from offering one.
 */
export function ready(tasks: Task[], done: Set<string>): Task[] {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  return tasks.filter(
    (task) => task.status === "open"
      && task.dependsOn.every((dependency) => done.has(dependency))
      && draftAncestor(task, byId) === null,
  );
}

/** Test seams for the pass loop; production callers pass neither. */
export type SchedulerOptions = {
  /** Stop after this many passes and report what is still ready. */
  maxPasses?: number;
  /**
   * How one offered task is run. Replacing it lets a test exercise the pass
   * loop — readiness, the budget, the report — without paying for a real
   * claim, workspace reservation and digest per level of a long chain.
   */
  run?: typeof runTask;
  /** Test seams for the wait; production passes neither. */
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
};

/** What one `run` took off the board. `refused` is present only when something was refused, `outage` only when the run stopped for one. */
export type SchedulerResult = {
  done: string[];
  blocked: string[];
  pending: string[];
  refused?: string[];
  outage?: { taskId: string };
  /** Tasks whose attempt was interrupted by the operator. Present only when there was at least one. */
  stopped?: string[];
};

/**
 * Run eligible tasks with up to `cfg.parallel` in flight, never two in the same
 * resource (a workdir, or the git repository it sits in). A task returned to
 * `open` by the reviewer is claimed again in the next pass, so one `taskctl run`
 * drives the rework loop until the retry limits stop it.
 *
 * `pending` lists ready tasks that were left unstarted because the pass budget
 * ran out. It is normally empty: the run ends because nothing is left to do.
 *
 * A task the budget guard refused (`src/budget.ts`) is offered once and is
 * not progress: it stays `open`, no model session was started for it, it is
 * unclaimed once the offer has returned, and the guard's answer will not
 * change while this run lasts. It is not offered again in a later pass, not
 * listed in `pending` (another `run` will not start it), and named once in
 * `refused`, which is present only when something was refused.
 *
 * A deferred task (a model-wait record whose window is still open) is left out
 * until its time has come, and when nothing else is runnable the run waits for
 * the nearest window and says so. A task that ran out of rounds ends the
 * offering: what is in flight settles, then the controller decides
 * (`settleExhausted`) — the result carries `outage` only when it declared one.
 */
export async function runScheduler(
  cfg: WorkerConfig,
  deps: WorkerDeps,
  options: SchedulerOptions = {},
): Promise<SchedulerResult> {
  const limit = Math.max(1, cfg.parallel ?? 2);
  const runOne = options.run ?? runTask;
  const now = options.now ?? (() => new Date());
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const run = cfg.run ?? processRun();
  const result: SchedulerResult = { done: [], blocked: [], pending: [] };
  const refused = new Set<string>();
  // Tasks a per-task stop ended here: the operator stopped them, so this run
  // does not offer them again (design §9). A board-wide stop ends the run.
  const stoppedHere = new Set<string>();
  let stopped: string[] | undefined;
  let ran = 0;
  let outage: { taskId: string } | undefined;

  for (;;) {
    // Once a stop is pending no pass starts: nothing is claimed, nothing judged.
    if (deps.stop !== undefined && (deps.stop.isRequested() || await deps.stop.check())) break;
    const snapshot = await deps.store.list();
    assertAcyclic(snapshot);
    await pruneGuardRefusals(cfg.tasksDir, snapshot);
    // The chains the board holds now. A deferral written on another one is
    // dropped before anything waits for it (design §7, §18 P11).
    const waitConfig = { tasksDir: cfg.tasksDir, run, modelRounds: modelRoundsOf(cfg), chains: boardChains(cfg, snapshot) };
    await pruneModelWaits(waitConfig, snapshot);
    const holdsOf = (ids: readonly string[]): Promise<Map<string, ModelWaitHold>> => modelWaitHolds(waitConfig, ids, now());

    const doneIds = new Set(snapshot.filter((task) => task.status === "done").map((task) => task.id));
    const eligible = ready(snapshot, doneIds).filter((task) => !refused.has(task.id) && !stoppedHere.has(task.id));
    const holds = await holdsOf(eligible.map((task) => task.id));
    const pending = new Map(eligible.filter((task) => !holds.has(task.id)).map((task) => [task.id, task]));
    const busy = new Set<string>();
    const inflight = new Map<string, Promise<void>>();
    let ranThisPass = 0;
    const deferred: string[] = [];
    let spent = false;

    const startAvailable = async (): Promise<void> => {
      for (const [id, task] of pending) {
        // The same stop check as the pass top, so no claim starts once the
        // operator asked. `startAvailable` runs again each time an in-flight
        // attempt settles, and that is where an interrupt which arrived while
        // nothing held the poll is read.
        if (inflight.size >= limit || spent || (deps.stop !== undefined && (deps.stop.isRequested() || await deps.stop.check()))) return;
        const workdir = taskWorkdir(cfg.workdir, task);
        const key = await resourceKey(workdir);
        if (busy.has(key)) continue;
        pending.delete(id);
        busy.add(key);
        const run = (async () => {
          try {
            const outcome = await runOne({ ...cfg, workdir }, deps, task, `worker-${process.pid}-${id}`);
            // A refused claim ran nothing: counting it as progress would offer
            // the same held task again until a pass count ran out. A task the
            // budget guard refused ran nothing either, so it is not progress
            // either; and it is not offered again in this run. A deferral is
            // not progress either: the task is exactly where it was, waiting
            // for a model window, and a pass whose every dispatch was a
            // deferral must not spend the pass budget (design §6, §18 P9).
            if (outcome !== "skipped" && outcome !== "refused" && outcome !== "open") ranThisPass += 1;
            if (outcome === "done" && !result.done.includes(id)) result.done.push(id);
            if (outcome === "blocked" && !result.blocked.includes(id)) result.blocked.push(id);
            if (outcome === "refused") refused.add(id);
            if (outcome === "stopped") { (stopped ??= []).push(id); stoppedHere.add(id); }
            if (outcome === "open") {
              deferred.push(id);
              // A task that ran out of rounds ends the offering: what is in
              // flight settles, then the controller decides (spec §6, step 5).
              if (!spent && (await holdsOf([id])).get(id)?.kind === "exhausted") spent = true;
            }
          } finally {
            busy.delete(key);
            inflight.delete(id);
          }
        })();
        inflight.set(id, run);
      }
    };

    while (pending.size > 0 || inflight.size > 0) {
      await startAvailable();
      if (inflight.size === 0) break;
      await Promise.race([...inflight.values()]);
    }
    // The attempts in flight have settled and nothing more is offered; the
    // controller's outage decision is not taken under a stop (D13b). One look
    // here per pass: a request that landed after the last look of the final
    // attempt is still seen before the decision.
    if (deps.stop !== undefined && (deps.stop.isRequested() || await deps.stop.check())) break;

    // The decision an attempt could not take (spec §6, step 5): nothing is in flight now.
    if (deferred.length > 0) {
      const settled = await settleExhausted(cfg, deps, snapshot, deferred, now());
      for (const id of settled.held) if (!result.blocked.includes(id)) result.blocked.push(id);
      // A task the decision held is blocked with its evidence: that pass did
      // terminal work, so it is not a pass that merely waited.
      if (settled.held.length > 0) ranThisPass += 1;
      if (settled.outage !== undefined) { outage = settled.outage; break; }
    }
    // Nothing ran: no eligible task left, so another pass would change nothing.
    // Progress is "did we run anything", not "did a status string change" — a
    // rework legitimately returns a task to the status it started in.
    if (ranThisPass === 0) {
      // …unless a deferral's time is still ahead: the run waits for the
      // nearest one, and says so, because a wait nobody can see is the anti-goal.
      // A deferral produced by this pass is not in `holds`, which was read
      // before the attempt ran; its record is what the wait is for.
      const holdsNow = new Map(holds);
      for (const [id, hold] of await holdsOf(deferred)) holdsNow.set(id, hold);
      const next = [...holdsNow]
        .filter((entry): entry is [string, Extract<ModelWaitHold, { kind: "window" }>] => entry[1].kind === "window")
        .sort((a, b) => Date.parse(a[1].nextAt) - Date.parse(b[1].nextAt))[0];
      if (next === undefined) break;
      const ms = Date.parse(next[1].nextAt) - now().getTime();
      if (ms > 0) {
        deps.onEvent?.({
          type: "model-wait", taskId: next[0],
          detail: `waiting ${formatDuration(ms)} for the next model window (round ${next[1].rounds}/${modelRoundsOf(cfg)}; next ${next[1].nextAt})`,
        });
        const before = now().getTime();
        // The wait ends at once on a stop, and a default sleep's timer is kept
        // so it can be cleared: a stopped run must not sit out the window
        // after it has returned (D13c). The run holds the stop source while it
        // waits — `hold()` is otherwise attempt-scoped — so its poll sees a
        // request written from another terminal and ends the wait at once, not
        // at the window's edge.
        let waitTimer: ReturnType<typeof setTimeout> | undefined;
        const release = deps.stop?.hold();
        try {
          await Promise.race([
            options.sleep === undefined ? new Promise<void>((resolve) => { waitTimer = setTimeout(resolve, ms); }) : sleep(ms),
            ...(deps.stop === undefined ? [] : [deps.stop.observed]),
          ]);
        } finally {
          if (waitTimer !== undefined) clearTimeout(waitTimer);
          release?.();
        }
        if (deps.stop?.isRequested()) break; // instead of the `continue` a pass that only waited takes
        // A sleep that did not move the clock would wait for ever.
        if (now().getTime() <= before) break;
      }
      continue; // a pass that only waited is not counted
    }
    ran += 1;
    // The backstop is not a statement about how long legitimate work takes. A
    // dependency chain costs one pass per level, so a fixed count used to cut
    // a valid deep chain off and leave the rest in `open` without a word.
    if (ran >= (options.maxPasses ?? passBudget(snapshot.length, cfg))) {
      const after = await deps.store.list();
      const doneNow = new Set(after.filter((task) => task.status === "done").map((task) => task.id));
      // A refused task is not work left for another `run`: that run would refuse it too.
      result.pending = ready(after, doneNow).filter((task) => !refused.has(task.id)).map((task) => task.id);
      break;
    }
  }
  // Present only when something was refused, so a caller that compares the whole object sees what it always did.
  if (refused.size > 0) result.refused = [...refused];
  if (outage !== undefined) result.outage = outage;
  if (stopped !== undefined) result.stopped = stopped;
  return result;
}

/**
 * Passes a run may take before it stops and says so. Every task can be offered
 * once, fail `retryLimit` times and go through its review rounds; twice that
 * per task leaves room for the dependency levels between those attempts. It is
 * a backstop against a loop that never settles, not a budget real work fits in.
 */
export function passBudget(taskCount: number, cfg: Pick<WorkerConfig, "retryLimit" | "maxReviewRounds">): number {
  const perTask = 1 + cfg.retryLimit + (cfg.maxReviewRounds ?? MAX_REVIEW_ROUNDS_DEFAULT);
  return MAX_PASSES + 2 * taskCount * perTask;
}
