/**
 * Model fallback chains.
 *
 * A provider rejection (429 / quota / auth / 5xx) says nothing about the work:
 * it is a statement about one account. Retrying the same exhausted model until
 * `retryLimit` is the one failure mode a single-model setup cannot escape, so
 * each role may declare a chain of alternatives after its primary model.
 *
 * Where the chain stands belongs to the attempt, not to the task directory.
 * A round is one pass over the chain, and a round is one attempt: the position
 * and the wrap count live in the attempt's memory (`ModelRotation` on the
 * worker's `Run`) and die with it. Nothing is written down. A position that
 * outlived its round was only ever read back to be reset, so removing the file
 * (`tasks/<id>/models.json`) removes dead weight and one more thing that could
 * be damaged; a file an older version left there is ignored.
 *
 * A position records *which model it chose*, not just an index. The chain can be
 * edited between attempts, and an old index would silently select a fallback
 * that no longer means what it did; `chainPosition` re-anchors on mismatch, so
 * an edited head is tried first.
 */
export type ModelRole = "worker" | "reviewer";

/** How far down the chain a role has moved, and the model that position was chosen for. */
export type RotationEntry = { index: number; model: string };
/**
 * How many times each role has wrapped around to the head of the chain. A wrap
 * is a re-probe of models that refused earlier — their quota window may have
 * reset while the chain was walking — so the budget is per attempt, not forever.
 */
export type ModelRotation = {
  worker?: RotationEntry;
  reviewer?: RotationEntry;
  cycles?: Partial<Record<ModelRole, number>>;
};
export type Handover = { role: ModelRole; from: string; to: string };

/**
 * Primary first, then the declared fallbacks; blanks and repeats are dropped.
 *
 * Without a primary the chain is empty: fallbacks are additive, never a way to
 * choose a model that nobody configured. A task's own `model` counts as the
 * primary, so a per-task model still gets the configured fallbacks.
 */
export function modelChain(primary: string | undefined, fallbacks: readonly string[] | undefined): string[] {
  const head = typeof primary === "string" ? primary.trim() : "";
  if (head === "") return [];
  const chain = [head];
  for (const candidate of fallbacks ?? []) {
    if (typeof candidate !== "string") continue;
    const name = candidate.trim();
    if (name !== "" && !chain.includes(name)) chain.push(name);
  }
  return chain;
}

/**
 * The chain a configuration describes.
 *
 * `modelChain` is the whole ordered chain when it is set — its head is the
 * primary, the rest are the alternatives — and its absence is equivalent to a
 * one-element chain `[model]`, which is what every config written before the key
 * existed means. `modelFallbacks` still appends after either form, so the two
 * ways of declaring alternatives compose instead of competing.
 */
export function configChain(
  primary: string | undefined,
  chain: readonly string[] | undefined,
  fallbacks: readonly string[] | undefined,
): string[] {
  if (chain !== undefined && chain.length > 0) {
    return modelChain(chain[0], [...chain.slice(1), ...(fallbacks ?? [])]);
  }
  return modelChain(primary, fallbacks);
}

/**
 * The chain a task's worker dispatches on: the task's own model, else the
 * configured chain, then fallbacks. With a task model the configured `model`
 * is not an alternative: the task named the model its work runs on, so that
 * one is the head, and what may follow it is the rest of the configured chain
 * and the fallbacks. The budget guard judges exactly this list.
 */
export function taskChain(
  cfg: { model?: string; modelChain?: string[]; modelFallbacks?: string[] },
  task: { model?: string },
): string[] {
  return task.model === undefined
    ? configChain(cfg.model, cfg.modelChain, cfg.modelFallbacks)
    : modelChain(task.model, [...(cfg.modelChain ?? []), ...(cfg.modelFallbacks ?? [])]);
}

/**
 * The chain the reviewer dispatches on: its own model, then its fallbacks,
 * when one is configured — never the task's or the worker's then. With no
 * reviewer model the chain is the worker's (`taskChain`), so a review that
 * inherits it starts at the task's own model. Review independence is a fresh
 * session, not a different model: the backend's default is never chosen on the
 * reviewer's behalf. One definition of it, for the worker and for the budget
 * guard.
 */
export function reviewerChain(
  cfg: { reviewerModel?: string; reviewerModelFallbacks?: string[]; model?: string; modelChain?: string[]; modelFallbacks?: string[] },
  task: { model?: string } = {},
): string[] {
  const own = modelChain(cfg.reviewerModel, cfg.reviewerModelFallbacks);
  return own.length > 0 ? own : taskChain(cfg, task);
}

/** The one model a session that runs on a single model uses: `model`, else the head of `modelChain`; the backend's default when neither is set. */
export function directModel(cfg: { model?: string; modelChain?: string[] }): string | undefined {
  return cfg.model ?? cfg.modelChain?.find((model) => model.trim().length > 0)?.trim();
}

/** Where the chain actually stands: a position recorded for a different model is stale. */
export function chainPosition(chain: readonly string[], entry: RotationEntry | undefined): number {
  if (entry === undefined) return 0;
  return chain[entry.index] === entry.model ? entry.index : 0;
}

/**
 * Advance one role to the next model in its chain, or report that the chain is
 * spent.
 *
 * With `maxCycles > 0` the chain is a cycle, not a queue: reaching the tail
 * wraps back to the head (a model that refused earlier may have recovered —
 * quota windows reset while the chain walks) until the wrap budget is spent.
 * Only then is the round over: the caller ends it with a deferral
 * (`refusedRound` in `./worker.js`) instead of spending a retry.
 *
 * The rotation is the attempt's, and this advances it in place: there is no
 * write that could fail, so a handover that is reported has stuck.
 */
export function rotateModel(
  rotation: ModelRotation,
  role: ModelRole,
  chain: readonly string[],
  maxCycles = 0,
): Handover | null {
  const index = chainPosition(chain, rotation[role]);
  const next = index + 1;
  const cycles = rotation.cycles?.[role] ?? 0;
  if (next >= chain.length) {
    if (chain.length === 0 || cycles >= maxCycles) return null;
    const to = chain[0]!;
    rotation[role] = { index: 0, model: to };
    rotation.cycles = { ...rotation.cycles, [role]: cycles + 1 };
    return { role, from: chain[index]!, to };
  }
  const to = chain[next]!;
  rotation[role] = { index: next, model: to };
  return { role, from: chain[index]!, to };
}

/**
 * Put a role back at the head of its chain with a fresh wrap budget: every
 * round is one pass over the chain, from its head.
 */
export function resetRotation(rotation: ModelRotation, role: ModelRole): void {
  rotation[role] = undefined;
  if (rotation.cycles !== undefined) rotation.cycles[role] = 0;
}
