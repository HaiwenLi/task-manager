import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { modelCooldown } from "./model-cooldown.js";
import { reviewerChain, taskChain } from "./models.js";
import { readRuntime, writeRuntime } from "./runtime.js";

/** The runtime file a deferral is written to, beside `attempt.json`. */
export const MODEL_WAIT_FILE = "model-wait.json";

export const MODEL_ROUNDS_DEFAULT = 4;
export const MODEL_COOLDOWN_MS_DEFAULT = 60_000;

/** The one model a run serves when no chain is configured, as the evidence keys it. */
export const DEFAULT_MODEL_KEY = "(default)";

export type ModelWaitStage = "worker" | "review";

export type ModelRefusal = { model: string; at: string; reason: string; source: "turn" | "table" };

export type ModelWaitRecord = {
  runId: string;
  stage: ModelWaitStage;
  /** Rounds in which this task itself was refused by every model it tried, per stage, across runs. Only a manual retry clears it. */
  rounds: number;
  /**
   * When the task was first refused at this stage — anchored across runs, not
   * per-run: stopping and restarting the queue keeps it, so the settle rule
   * ("did anything serve after the first refusal?") applies as in one process
   * (README 2026-11-30; design §6). Only a manual retry nulls it. Null while
   * the task itself was never refused.
   */
  firstRefusedAt: string | null;
  /** The latest refusal of each model tried or skipped in the last round, in the order first tried. */
  refusals: ModelRefusal[];
  /**
   * The chain the refusals were recorded on, in order. A window belongs to the
   * models that refused; if the owner edits the chain, the next controller sees
   * a different one and the window says nothing (design §7, §18 P11). Absent in
   * a record an older version wrote, and then the window is all there is.
   */
  chain?: string[];
  /** Earliest time at which the task may be claimed again. */
  nextAt: string;
  updatedAt: string;
};

export type ModelWaitHold = { kind: "window"; nextAt: string; rounds: number } | { kind: "exhausted"; rounds: number };

/** What one `run` / `watch` / `retry` process remembers across its tasks. */
export type RunContext = { id: string; accepted: Map<string, number> };

/** The worker and reviewer chains as the board holds them now, for one task. */
export type DeferralChains = { worker: string[]; review: string[] };

export type ModelWaitConfig = {
  tasksDir: string;
  run?: RunContext;
  modelRounds?: number;
  /** The current chains of a task, when a hold or a prune must judge a changed one. */
  chains?: (id: string) => DeferralChains | undefined;
};

/** The configuration a chain is derived from: the worker's and the reviewer's keys. */
export type ChainConfig = {
  model?: string;
  modelChain?: string[];
  modelFallbacks?: string[];
  reviewerModel?: string;
  reviewerModelFallbacks?: string[];
};

/** The chains a deferral's record can name, for the task as the board holds it now. */
export function deferralChains(cfg: ChainConfig, task: { model?: string }): DeferralChains {
  return { worker: taskChain(cfg, task), review: reviewerChain(cfg, task) };
}

/** The `chains` callback for one board: each task's chains as the board holds them now. */
export function boardChains(
  cfg: ChainConfig,
  board: readonly { id: string; model?: string }[],
): (id: string) => DeferralChains | undefined {
  return (id) => {
    const task = board.find((candidate) => candidate.id === id);
    return task === undefined ? undefined : deferralChains(cfg, task);
  };
}

/** What a holds config is derived from: where the records live, this process's run, and the chain keys. */
export type ModelWaitSource = ChainConfig & { tasksDir: string; run?: RunContext; modelRounds?: number };

/** The holds config of one board: each task's chains as the board holds them now. */
export function waitConfigOf(cfg: ModelWaitSource, board: readonly { id: string; model?: string }[]): ModelWaitConfig {
  return {
    tasksDir: cfg.tasksDir, run: cfg.run, modelRounds: modelRoundsOf(cfg),
    chains: boardChains(cfg, board),
  };
}

/**
 * One board's deferral state, built in one place: the records written on a
 * chain the board no longer holds are dropped, and the holds of any id set are
 * read against the same config, so no caller can assemble a config the prune
 * did not judge (design §7, P11).
 *
 * The drop is advisory and never throws; the hold check judges the same chain
 * again at the claim. A controller calls this once per pass. The worker's own
 * settle uses `waitConfigOf` alone: a board-wide drop is the controller's write,
 * and a worker holds a claim on one task, not on the board.
 */
export async function refreshModelWaits(
  cfg: ModelWaitSource,
  board: readonly { id: string; model?: string; status: string }[],
): Promise<{ config: ModelWaitConfig; hold: (ids: readonly string[], now?: Date) => Promise<Map<string, ModelWaitHold>> }> {
  const config = waitConfigOf(cfg, board);
  await pruneModelWaits(config, board);
  return { config, hold: (ids, now) => modelWaitHolds(config, ids, now) };
}


/** Order matters: a reordered chain is a different chain. */
export function sameChain(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((model, index) => model === b[index]);
}

/**
 * The chain a deferral's stage belongs to. One definition, because the hold
 * check and the prune must pick the same one: a stage judged against the other
 * role's chain either holds a task nobody waits for or drops the record of a
 * task that is still waiting (design §7, P11).
 */
export function chainOfStage(stage: ModelWaitStage, chains: DeferralChains): string[] {
  return stage === "review" ? chains.review : chains.worker;
}

/** A run's context: its id is its start time, so a record names the run that wrote it. */
export function newRunContext(now: Date = new Date()): RunContext {
  return { id: now.toISOString(), accepted: new Map() };
}

let processContext: RunContext | null = null;

/** The one context callers that pass none share, so a forgotten context can never defer a task forever. */
export function processRun(): RunContext {
  processContext ??= newRunContext();
  return processContext;
}

/** The unnamed default model is one model, keyed like every entry of a chain. */
export const modelKey: (model: string | undefined) => string = (model) => model ?? DEFAULT_MODEL_KEY;

/** A chain with no entries still names one model to ask about: the default. */
export function chainKeys(chain: readonly string[]): string[] {
  return chain.length === 0 ? [DEFAULT_MODEL_KEY] : chain.map(modelKey);
}

export function modelRoundsOf(cfg: { modelRounds?: number }): number {
  return cfg.modelRounds ?? MODEL_ROUNDS_DEFAULT;
}

export function modelCooldownMsOf(cfg: { modelCooldownMs?: number }): number {
  return cfg.modelCooldownMs ?? MODEL_COOLDOWN_MS_DEFAULT;
}

/**
 * What a refused turn said, without naming the model twice: the first
 * non-empty line of its output (or `no output`), after the exit code and, when
 * the duration is known, the time it took.
 */
export function refusalReason(result: { exitCode: number; text?: string; durationMs?: number }): string {
  const first = (result.text ?? "").split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0) ?? "no output";
  const exit = result.durationMs === undefined ? `exit ${result.exitCode}` : `exit ${result.exitCode} in ${result.durationMs}ms`;
  return `${exit}, ${first.slice(0, 240)}`;
}

/** One refusal per model: the latest, in the order first tried. */
export function addRefusal(list: readonly ModelRefusal[], refusal: ModelRefusal): ModelRefusal[] {
  const next = [...list];
  const index = next.findIndex((entry) => entry.model === refusal.model);
  if (index === -1) next.push(refusal);
  else next[index] = refusal;
  return next;
}

/** What this task tried comes first; the models already cooling follow, once each. */
export function mergeRefusals(tried: readonly ModelRefusal[], cooling: readonly ModelRefusal[]): ModelRefusal[] {
  const triedModels = new Set(tried.map((entry) => entry.model));
  return [...tried, ...cooling.filter((entry) => !triedModels.has(entry.model))];
}

/** The first model of the chain another turn was accepted on strictly after `since`, else null. */
export function servedSince(run: RunContext, chain: readonly string[], since: number): string | null {
  for (const key of chainKeys(chain)) {
    const acceptedAt = run.accepted.get(key);
    if (acceptedAt !== undefined && acceptedAt > since) return key;
  }
  return null;
}

/**
 * The first model any turn was accepted on strictly after `since`, whichever
 * chain it belongs to: evidence that the backend is alive, and nothing about
 * the task's own models (design §6, step 5, the second branch).
 */
export function servedAnywhere(run: RunContext, since: number): string | null {
  for (const [key, acceptedAt] of run.accepted) {
    if (acceptedAt > since) return key;
  }
  return null;
}

/** Whole seconds: below a minute `<s>s`, else `<m>m <ss>s` with the seconds padded to two. */
export function formatDuration(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

/** A chain model's active table entry, read as a refusal of this task. */
export async function coolingRefusals(tasksDir: string, chain: readonly string[], now: Date = new Date()): Promise<ModelRefusal[]> {
  const entries = await Promise.all(chain.map(async (model) => ({ model, cooling: await modelCooldown(tasksDir, model, now) })));
  return entries.flatMap(({ model, cooling }) =>
    cooling === null ? [] : [{ model, at: cooling.observedAt, reason: cooling.reason, source: "table" as const }],
  );
}

/**
 * A record that cannot be read is no deferral: a missing file, an unparsable
 * one and a malformed one all read as null, like every other reader of a
 * runtime record.
 */
export async function readModelWait(tasksDir: string, id: string): Promise<ModelWaitRecord | null> {
  let parsed: unknown;
  try {
    parsed = await readRuntime<unknown>(tasksDir, id, MODEL_WAIT_FILE);
  } catch (err) {
    if (err instanceof SyntaxError) return null;
    throw err;
  }
  return isModelWaitRecord(parsed) ? parsed : null;
}

export async function writeModelWait(tasksDir: string, id: string, record: ModelWaitRecord): Promise<void> {
  await mkdir(join(tasksDir, id), { recursive: true });
  await writeRuntime(tasksDir, id, MODEL_WAIT_FILE, record);
}

/** Cleared without a trace, whether or not a record exists. */
export async function clearModelWait(tasksDir: string, id: string): Promise<void> {
  await rm(join(tasksDir, id, MODEL_WAIT_FILE), { force: true });
}

/**
 * What keeps a task from being offered now, in this order: a record written on
 * a chain the board no longer holds says nothing, so it is no hold; then
 * exhausted when this run itself spent the rounds; else a window while `nextAt`
 * is later than now; else nothing. Exhausted is not a verdict — it only keeps
 * the task from being offered between the attempt that ran out of rounds and
 * the controller's decision.
 */
export function modelWaitHold(
  record: ModelWaitRecord | null, runId: string, modelRounds: number, now: Date, chains?: DeferralChains,
): ModelWaitHold | null {
  if (record === null) return null;
  // A window belongs to the models that refused. Editing the chain clears it:
  // waiting for a model the owner has replaced helps nobody (design §7, P11).
  if (record.chain !== undefined && chains !== undefined
    && !sameChain(record.chain, chainOfStage(record.stage, chains))) return null;
  if (record.rounds >= modelRounds && record.runId === runId) return { kind: "exhausted", rounds: record.rounds };
  const nextAt = Date.parse(record.nextAt);
  if (Number.isFinite(nextAt) && nextAt > now.getTime()) return { kind: "window", nextAt: record.nextAt, rounds: record.rounds };
  return null;
}

/** The held tasks of a board, by id, and nothing else. */
export async function modelWaitHolds(cfg: ModelWaitConfig, ids: readonly string[], now: Date = new Date()): Promise<Map<string, ModelWaitHold>> {
  const records = await Promise.all(ids.map((id) => readModelWait(cfg.tasksDir, id)));
  const runId = cfg.run?.id ?? processRun().id;
  const modelRounds = modelRoundsOf(cfg);
  const holds = new Map<string, ModelWaitHold>();
  records.forEach((record, index) => {
    const hold = modelWaitHold(record, runId, modelRounds, now, cfg.chains?.(ids[index]));
    if (hold !== null) holds.set(ids[index], hold);
  });
  return holds;
}

/**
 * Drop the deferrals written on a chain the board no longer holds: the owner
 * edited the chain, and the window belongs to models that are gone (design §7,
 * §18 P11). Only `open` tasks: a blocked one's deferral is evidence for the
 * retry, and a record an older version wrote carries no chain and is kept.
 * Never throws, and no record is rewritten unless it is dropped.
 */
export async function pruneModelWaits(
  cfg: ModelWaitConfig,
  board: readonly { id: string; status: string }[],
): Promise<void> {
  if (cfg.chains === undefined) return;
  for (const task of board) {
    if (task.status !== "open") continue;
    try {
      const record = await readModelWait(cfg.tasksDir, task.id);
      const chains = cfg.chains(task.id);
      if (record?.chain === undefined || chains === undefined) continue;
      if (sameChain(record.chain, chainOfStage(record.stage, chains))) continue;
      await clearModelWait(cfg.tasksDir, task.id);
    } catch {
      // Advisory: a record that cannot be cleared changes nothing here; the
      // hold check judges the same chain again at the claim.
    }
  }
}

function isModelWaitRecord(value: unknown): value is ModelWaitRecord {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record.runId === "string"
    && (record.stage === "worker" || record.stage === "review")
    && typeof record.rounds === "number"
    && Number.isInteger(record.rounds)
    && record.rounds >= 0
    && (typeof record.firstRefusedAt === "string" || record.firstRefusedAt === null)
    && Array.isArray(record.refusals)
    && record.refusals.every(isModelRefusal)
    && (record.chain === undefined || (Array.isArray(record.chain) && record.chain.every((model) => typeof model === "string")))
    && typeof record.nextAt === "string"
    && typeof record.updatedAt === "string";
}

function isModelRefusal(value: unknown): value is ModelRefusal {
  if (typeof value !== "object" || value === null) return false;
  const refusal = value as Record<string, unknown>;
  return typeof refusal.model === "string"
    && typeof refusal.at === "string"
    && typeof refusal.reason === "string"
    && (refusal.source === "turn" || refusal.source === "table");
}
