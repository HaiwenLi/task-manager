import { beforeEach, describe, expect, it } from "vitest";
import type { AgentAdapter, CatalogueModel } from "../src/adapters/types.js";
import {
  baseRef, CATALOGUE_TIMEOUT_MS, catalogueOf, classify, defaultRefOf, effectiveChain, judgeRefs,
  newGuardState, noteReported, policyOf, renderVerdicts, resetGuardState, reviewerModels, workerModels,
} from "../src/budget.js";
import type { Task } from "../src/task-file.js";
import type { WorkerConfig } from "../src/worker.js";
import { reviewerChain } from "../src/models.js";
import { CATALOGUE, DISABLED, FREE, PAID, UNKNOWN, adapterOf, entry } from "./helpers/catalogue-fixture.js";

describe("budget guard", () => {
  beforeEach(() => {
    resetGuardState();
  });

  const free = FREE; const paid = PAID; const unknown = UNKNOWN; const disabled = DISABLED; const catalogue = CATALOGUE;
  const cfg = { model: "cfg/two", reviewerModel: "cfg/review" } as WorkerConfig;
  const task = { id: "t" } as Task;

  it("strips the variant suffix", () => { expect(baseRef("plan/m#high")).toBe("plan/m"); expect(baseRef("plan/m")).toBe("plan/m"); });
  it("classifies free, paid, unknown and absent", () => {
    expect(classify("plan/m", catalogue, {}).costClass).toBe("free");
    expect(classify("plan/m#high", catalogue, {}).costClass).toBe("free");
    expect(classify("zen/p", catalogue, {}).dollarsPerMillion).toBe(15);
    expect(classify("kimi/k", catalogue, {}).costClass).toBe("unknown");
    expect(classify("nope/x", catalogue, {})).toMatchObject({ costClass: "unknown", enabled: null, providerID: "nope" });
  });
  it("finds a model by id or by modelID", () => {
    expect(classify("p/k-alias", [entry("p/k", [{ input: 0, output: 0 }], { modelID: "k-alias" })], {}).costClass).toBe("free");
  });
  it("refuses what was not explicitly allowed", () => {
    expect(classify("zen/p", catalogue, {}).allowed).toBe(false);
    expect(classify("kimi/k", catalogue, {}).allowed).toBe(false);
    expect(classify("plan/m", catalogue, { allowedProviders: ["kimi"] }).allowed).toBe(false);
  });
  it("allows what was explicitly allowed", () => {
    expect(classify("zen/p", catalogue, { allowedModels: ["zen/p"] }).allowed).toBe(true);
    expect(classify("zen/p", catalogue, { allowPaidModels: true }).allowed).toBe(true);
    expect(classify("zen/p", catalogue, { maxCostPerMillion: 15 }).allowed).toBe(true);
    expect(classify("zen/p", catalogue, { maxCostPerMillion: 0 }).allowed).toBe(false);
    expect(classify("kimi/k", catalogue, { allowedProviders: ["kimi"] }).allowed).toBe(true);
    expect(classify("kimi/k", catalogue, { allowedModels: ["kimi/k"] }).allowed).toBe(true);
    expect(classify("plan/m", catalogue, { allowedProviders: ["plan"] }).allowed).toBe(true);
  });
  it("keeps the paid blanket and the provider fence on their own classes", async () => {
    // README「推荐配置」: `allowedProviders 放行不了按量模型` — naming the paid
    // model's provider is not an authorization; and the paid blanket is no
    // fence for a free model whose provider is not listed.
    expect(await judgeRefs(["zen/p"], { allowPaidModels: true, allowedProviders: ["plan"] }, adapterOf(catalogue), newGuardState(1_000)))
      .toMatchObject([{ ref: "zen/p", allowed: true }]);
    expect(await judgeRefs(["zen/p"], { allowedProviders: ["zen"] }, adapterOf(catalogue), newGuardState(1_000)))
      .toMatchObject([{ ref: "zen/p", allowed: false }]);
    expect(await judgeRefs(["plan/m"], { allowPaidModels: true, allowedProviders: ["zen"] }, adapterOf(catalogue), newGuardState(1_000)))
      .toMatchObject([{ ref: "plan/m", allowed: false }]);
  });
  it("never allows a disabled model", () => {
    expect(classify("plan/m", [disabled], { allowedProviders: ["plan"], allowedModels: ["plan/m"], allowPaidModels: true }).allowed).toBe(false);
    expect(classify("plan/m", [disabled], {}).reason).toBe("后端里已禁用");
  });
  it("collects the worker and reviewer models of a task", () => {
    // The worker's real chain: a task with its own model never runs the configured `model`, so it is not judged.
    expect(workerModels(cfg, { ...task, model: "task/one#low" })).toEqual(["task/one"]);
    // What may follow the task's model is the configured chain, then the fallbacks.
    expect(workerModels({ ...cfg, modelChain: ["cfg/two", "cfg/three"] }, { ...task, model: "task/one#low" })).toEqual(["task/one", "cfg/two", "cfg/three"]);
    expect(workerModels(cfg, task)).toEqual(["cfg/two"]);
    expect(reviewerModels(cfg)).toEqual(["cfg/review"]);
  });
  it("passes a declared chain through when the adapter cannot list models", async () => {
    expect(await effectiveChain(["zen/p#high"], {}, {} as AgentAdapter)).toEqual({ models: ["zen/p#high"], excluded: [], refused: false });
    expect(await judgeRefs(["zen/p"], {}, {} as AgentAdapter)).toEqual([]);
    expect(classify("zen/p", null, {}).allowed).toBe(true);
  });
  it("keeps the authorized entries in order and excludes the rest", async () => {
    const chain = await effectiveChain(["plan/m#high", "zen/p", "kimi/k"], {}, adapterOf(catalogue), newGuardState(1_000));
    // The dispatcher's form is kept: a variant is the same model at another effort.
    expect(chain.models).toEqual(["plan/m#high"]);
    expect(chain.excluded.map((v) => v.ref)).toEqual(["zen/p", "kimi/k"]);
    expect(chain.refused).toBe(false);
    expect(chain.excluded[0].reason).toBeTruthy();
  });
  it("keeps the entries after an excluded one, in their relative order", async () => {
    const catalogueWithAnother = [free, paid, entry("plan/n", [{ input: 0, output: 0 }])];
    const chain = await effectiveChain(["zen/p", "plan/m", "plan/n"], {}, adapterOf(catalogueWithAnother), newGuardState(1_000));
    expect(chain.models).toEqual(["plan/m", "plan/n"]);
    expect(chain.excluded.map((v) => v.ref)).toEqual(["zen/p"]);
  });
  it("refuses a role only when no authorized entry remains", async () => {
    const chain = await effectiveChain(["zen/p", "kimi/k"], {}, adapterOf(catalogue), newGuardState(1_000));
    expect(chain).toMatchObject({ models: [], refused: true });
    expect(chain.excluded.map((v) => v.ref)).toEqual(["zen/p", "kimi/k"]);
  });
  it("judges the backend default when a chain is empty", async () => {
    expect(await effectiveChain([], {}, adapterOf(catalogue, "zen/p"), newGuardState(1_000)))
      .toMatchObject({ models: [], refused: true, excluded: [{ ref: "zen/p" }] });
    expect(await effectiveChain([], {}, adapterOf(catalogue, "plan/m"), newGuardState(1_000)))
      .toEqual({ models: [], excluded: [], refused: false });
  });
  it("refuses with a named reason when the backend default cannot be read", async () => {
    const chain = await effectiveChain([], {}, adapterOf(catalogue, null), newGuardState(1_000));
    expect(chain.excluded).toMatchObject([{ ref: "(backend default)", costClass: "unknown", reason: "后端默认模型无法确认" }]);
    expect(chain.refused).toBe(true);
  });
  it("keeps an exactly authorized entry runnable when the catalogue cannot be read", async () => {
    const state = newGuardState(1_000);
    const named = await effectiveChain(["zen/p"], { allowedModels: ["zen/p"] }, adapterOf([]), state);
    expect(named).toMatchObject({ models: ["zen/p"], excluded: [], refused: false });
    // The line says why it was let through on a read the guard could not make.
    expect(renderVerdicts(await judgeRefs(["zen/p"], { allowedModels: ["zen/p"] }, adapterOf([]), state)))
      .toContain("按 allowedModels 点名 放行");
  });
  it("honours a named provider and the paid blanket without a catalogue, but not a cost cap", async () => {
    expect((await effectiveChain(["kimi/k"], { allowedProviders: ["kimi"] }, adapterOf([]), newGuardState(1_000))).models).toEqual(["kimi/k"]);
    expect((await effectiveChain(["zen/p"], { allowPaidModels: true }, adapterOf([]), newGuardState(1_000))).models).toEqual(["zen/p"]);
    // A cap needs a price: a read that failed did not supply one.
    expect(await effectiveChain(["zen/p"], { maxCostPerMillion: 100 }, adapterOf([]), newGuardState(1_000)))
      .toMatchObject({ models: [], refused: true });
    // And an entry nobody authorized stays refused.
    expect(await effectiveChain(["zen/p"], {}, adapterOf([]), newGuardState(1_000)))
      .toMatchObject({ models: [], refused: true });
  });
  it("forgets a catalogue fetch that failed", async () => {
    let fail = true;
    let calls = 0;
    const flaky = { ...adapterOf(catalogue), modelCatalog: async () => { calls++; if (fail) { fail = false; throw new Error("service unreachable"); } return catalogue; } };
    const state = newGuardState(1_000);
    expect((await effectiveChain(["plan/m"], {}, flaky, state)).excluded[0]!.reason).toContain("模型目录读不到");
    expect((await effectiveChain(["plan/m"], {}, flaky, state)).models).toEqual(["plan/m"]);
    expect(calls).toBe(2);
  });
  it("gives up on a catalogue that never answers, and does not remember the timeout", async () => {
    const state = newGuardState(200);
    let hang = true;
    const once = { ...adapterOf([]), modelCatalog: () => hang ? (hang = false, new Promise<never>(() => {})) : Promise.resolve(catalogue) };
    const refused = await effectiveChain(["plan/m"], {}, once, state);
    expect(refused.models).toEqual([]);
    expect(refused.excluded[0]!.reason).toContain("模型目录读不到");
    expect((await effectiveChain(["plan/m"], {}, once, state)).models).toEqual(["plan/m"]);
  });
  it("forgets a backend default that could not be read", async () => {
    let fail = true;
    const flaky = { ...adapterOf(catalogue), defaultModelRef: async () => { if (fail) { fail = false; throw new Error("service unreachable"); } return "plan/m"; } };
    const state = newGuardState(1_000);
    expect((await effectiveChain([], {}, flaky, state)).excluded[0]!.ref).toBe("(backend default)");
    expect((await effectiveChain([], {}, flaky, state)).models).toEqual([]);
  });
  it("does not take an empty catalogue for truth", async () => {
    const chain = await effectiveChain(["plan/m"], {}, adapterOf([]), newGuardState(1_000));
    expect(chain.models).toEqual([]);
    expect(chain.excluded[0]!.reason).toContain("模型目录是空的");
  });
  it("judges every ref once, allowed or not", async () => {
    const verdicts = await judgeRefs(["plan/m#high", "zen/p", "zen/p", "nope/x"], {}, adapterOf(catalogue), newGuardState(1_000));
    expect(verdicts.map((v) => [v.ref, v.allowed])).toEqual([["plan/m", true], ["zen/p", false], ["nope/x", false]]);
    expect(verdicts[0].variants).toEqual(["high"]);
    expect((await judgeRefs([], {}, adapterOf(catalogue, "zen/p"), newGuardState(1_000))).map((v) => v.ref)).toEqual(["zen/p"]);
  });
  it("renders verdicts without credential-bearing fields", () => {
    const text = renderVerdicts([classify("plan/m", catalogue, {}), classify("zen/p", catalogue, {})]);
    expect(text).toContain("- plan/m  provider=plan  enabled=true  variants=high  放行（免费）");
    expect(text).toContain("拒绝：按量计费，约 $15 / 百万 token；未列入 allowedModels");
    expect(text).not.toMatch(/apiKey|headers/);
  });

  // Beyond the plan's list: what it states in the rules that the tests above
  // only touch in passing.

  it("reads the policy off the configuration and keeps a zero price cap", () => {
    expect(policyOf({})).toStrictEqual({});
    expect(policyOf({ allowedProviders: ["plan"], maxCostPerMillion: 0 })).toStrictEqual({ allowedProviders: ["plan"], maxCostPerMillion: 0 });
  });

  it("forgets what was reported and fetched, the module's own state included", async () => {
    expect(CATALOGUE_TIMEOUT_MS).toBe(30_000);
    const state = newGuardState();
    expect(state.timeoutMs).toBe(CATALOGUE_TIMEOUT_MS);
    expect(newGuardState(250).timeoutMs).toBe(250);

    // One fetch per adapter for as long as it holds; none across a reset.
    let calls = 0;
    const counting = { ...adapterOf(catalogue), modelCatalog: async () => { calls++; return catalogue; } };
    await catalogueOf(counting);
    await catalogueOf(counting);
    expect(calls).toBe(1);
    resetGuardState();
    await catalogueOf(counting);
    expect(calls).toBe(2);

    state.reported.add("a\n[]");
    resetGuardState(state);
    expect(state.reported.size).toBe(0);
  });

  it("notes a reported refusal once per task and refs, until the state is reset", () => {
    const state = newGuardState(1_000);
    expect(noteReported("a", ["zen/p"], state)).toBe(true);
    expect(noteReported("a", ["zen/p"], state)).toBe(false);
    expect(noteReported("a", ["zen/p"], state)).toBe(false);
    // Another refusal of the same task, and the same refs of another task, are each reported once too.
    expect(noteReported("a", ["kimi/k"], state)).toBe(true);
    expect(noteReported("b", ["zen/p"], state)).toBe(true);
    expect(noteReported("a", ["kimi/k", "zen/p"], state)).toBe(true);     // the refs are the key's order as given
    resetGuardState(state);
    expect(noteReported("a", ["zen/p"], state)).toBe(true);

    // With no state it is the module's own, so `resetGuardState()` is what forgets it.
    expect(noteReported("a", ["zen/p"])).toBe(true);
    expect(noteReported("a", ["zen/p"])).toBe(false);
    expect(noteReported("a", ["kimi/k"])).toBe(true);
    expect(noteReported("b", ["zen/p"])).toBe(true);
    resetGuardState();
    expect(noteReported("a", ["zen/p"])).toBe(true);
  });

  it("answers null when the adapter cannot list models or name a default", async () => {
    expect(await catalogueOf({} as AgentAdapter)).toBeNull();
    const noDefault = { modelCatalog: async () => catalogue } as unknown as AgentAdapter;
    expect(await defaultRefOf(noDefault)).toBeNull();
    // An empty chain on an adapter that cannot name the default: unconfirmed, so refused.
    expect((await effectiveChain([], {}, noDefault, newGuardState(1_000))).excluded.map((v) => v.ref)).toEqual(["(backend default)"]);
  });

  it("answers every ref it was asked about, once, when it fails closed", async () => {
    const refused = (await effectiveChain(["plan/m#high", "zen/p"], {}, adapterOf([]), newGuardState(1_000))).excluded;
    expect(refused.map((v) => v.ref)).toEqual(["plan/m", "zen/p"]);
    for (const verdict of refused) {
      expect(verdict).toStrictEqual({
        ref: verdict.ref, providerID: verdict.ref.slice(0, verdict.ref.indexOf("/")), costClass: "unknown", dollarsPerMillion: null,
        enabled: null, variants: [], allowed: false, reason: "模型目录是空的（后端没有报出任何模型）",
      });
    }
    // The first 200 characters of the error, never more.
    const long = { ...adapterOf(catalogue), modelCatalog: async () => { throw new Error(`x${"y".repeat(500)}z`); } };
    const reason = (await effectiveChain(["plan/m"], {}, long, newGuardState(1_000))).excluded[0]!.reason ?? "";
    expect(reason).toMatch(/^模型目录读不到（xy{199}）$/);
  });

  it("names the reason for each refusal, and nothing for a model that may run", () => {
    const unknownReason = "成本未知（目录里没有它，或它不报成本）；未列入 allowedModels，provider 也不在 allowedProviders 里";
    expect(classify("plan/m", catalogue, { allowedProviders: ["kimi"] }).reason).toBe("provider plan 不在 allowedProviders 里");
    expect(classify("nope/x", catalogue, {}).reason).toBe(unknownReason);
    expect(classify("kimi/k", catalogue, {}).reason).toBe(unknownReason);
    expect(classify("zen/p", catalogue, {}).reason).toBe("按量计费，约 $15 / 百万 token；未列入 allowedModels");
    expect(classify("zen/p", catalogue, { allowPaidModels: true })).not.toHaveProperty("reason");
    expect(classify("plan/m", catalogue, {})).not.toHaveProperty("reason");
    // A ref without a provider has no provider to vouch for it.
    expect(classify("k", catalogue, {})).toMatchObject({ ref: "k", providerID: "", allowed: false });
    // Its model is the whole ref, so it still matches an entry that names no provider either.
    expect(classify("k#high", [entry("/k", [{ input: 0, output: 0 }])], {})).toMatchObject({ ref: "k", providerID: "", costClass: "free", allowed: true });
  });

  it("does not refuse a backend default that may run", async () => {
    expect(await effectiveChain([], {}, adapterOf(catalogue, "plan/m"), newGuardState(1_000))).toMatchObject({ models: [], excluded: [], refused: false });
    expect(await judgeRefs([], {}, adapterOf(catalogue, "plan/m"), newGuardState(1_000))).toMatchObject([{ ref: "plan/m", allowed: true }]);
    // The default is judged as if it were in the chain: once, beside the refs that were asked about.
    expect((await effectiveChain(["zen/p#high"], {}, adapterOf(catalogue, "zen/p"), newGuardState(1_000))).excluded.map((v) => v.ref)).toEqual(["zen/p"]);
    expect(await effectiveChain(["plan/m"], {}, adapterOf(catalogue, "zen/p"), newGuardState(1_000))).toMatchObject({ models: ["plan/m"], refused: false });
  });

  it("gives up on a backend default that never answers, and does not remember the timeout", async () => {
    const state = newGuardState(200);
    let hang = true;
    const once = { ...adapterOf(catalogue), defaultModelRef: () => hang ? (hang = false, new Promise<never>(() => {})) : Promise.resolve("plan/m") };
    expect(await judgeRefs([], {}, once, state)).toMatchObject([{ ref: "(backend default)", reason: "后端默认模型无法确认" }]);
    expect((await judgeRefs([], {}, once, state)).map((v) => v.ref)).toEqual(["plan/m"]);
  });

  it("turns an unexpected error into a refusal with a named reason instead of throwing", async () => {
    // An adapter whose catalogue is not a list at all.
    const broken = { ...adapterOf(catalogue), modelCatalog: async () => ({ no: "list" }) as unknown as CatalogueModel[] };
    const refused = (await effectiveChain(["plan/m"], {}, broken, newGuardState(1_000))).excluded;
    expect(refused).toMatchObject([{ ref: "plan/m", costClass: "unknown", enabled: null, variants: [], allowed: false }]);
    expect(refused[0].reason).toMatch(/^护栏无法判定（.+）$/);
    // A sync throw inside the adapter is a failed read, not a crash.
    const throwing = { ...adapterOf(catalogue), modelCatalog: (() => { throw new Error("boom"); }) as unknown as AgentAdapter["modelCatalog"] };
    expect((await effectiveChain(["plan/m"], {}, throwing, newGuardState(1_000))).excluded[0]!.reason).toBe("模型目录读不到（boom）");
  });

  it("refuses the unnamed backend default under the paid blanket when an adapter answers garbage", async () => {
    // The catch branch of judgeRefs is the only path that hands the unnamed
    // default to exactAuthorization — and only when an adapter resolves
    // malformed data (a rejecting, timing-out or empty catalogue is settled
    // inside judge). A named default is classified and refused there; this
    // ref the readable paths always refuse through unconfirmedDefault().
    const broken = { ...adapterOf(catalogue, "plan/m"), modelCatalog: async () => ({ no: "list" }) as unknown as CatalogueModel[] };
    const verdicts = await judgeRefs([], { allowPaidModels: true }, broken, newGuardState(1_000));
    expect(verdicts).toHaveLength(1);
    expect(verdicts[0]).toMatchObject({ ref: "(backend default)", allowed: false });
    expect(verdicts[0].reason).toMatch(/^护栏无法判定（.+）$/);
  });

  it("collects the whole chain a role may run on, the task's own model first", () => {
    const chained = {
      model: "cfg/one", modelChain: ["chain/one", "chain/two#high"], modelFallbacks: ["chain/two", "fb/one"],
      reviewerModel: "r/one", reviewerModelFallbacks: ["r/one#low", "r/two"],
    } as WorkerConfig;
    expect(workerModels(chained, task)).toEqual(["chain/one", "chain/two", "fb/one"]);
    expect(workerModels(chained, { ...task, model: "task/one" })).toEqual(["task/one", "chain/one", "chain/two", "fb/one"]);
    expect(workerModels({ ...chained, modelChain: undefined }, task)).toEqual(["cfg/one", "chain/two", "fb/one"]);
    // With no configured chain the task's model is followed by the fallbacks alone: still never by the configured `model`.
    expect(workerModels({ ...chained, modelChain: undefined }, { ...task, model: "task/one" })).toEqual(["task/one", "chain/two", "fb/one"]);
    // One definition of the reviewer's chain, shared with the worker that dispatches on it: the guard judges it
    // with the variant suffix dropped and repeats removed.
    expect(reviewerChain(chained)).toEqual(["r/one", "r/one#low", "r/two"]);
    expect(reviewerChain({})).toEqual([]);
    expect(reviewerModels(chained)).toEqual(["r/one", "r/two"]);
    expect(workerModels({ reviewerModel: "r" } as WorkerConfig, { ...task, model: "task/one" })).toEqual(["task/one"]);
    expect(workerModels({} as WorkerConfig, task)).toEqual([]);
  });

  it("keeps the catalogue per directory: the same model is judged by the directory it runs in", async () => {
    // The real service answers by the directory it is asked in (2026-11-25), so a model can be free in one project
    // and cost in another.
    const free = "/work/free";
    const paid = "/work/paid";
    const asked: Array<string | undefined> = [];
    const byDirectory = {
      ...adapterOf(catalogue),
      modelCatalog: async (cwd?: string) => {
        asked.push(cwd);
        return cwd === paid ? [entry("plan/m", [{ input: 3, output: 12 }])] : catalogue;
      },
    };
    const state = newGuardState(1_000);
    expect(await judgeRefs(["plan/m"], {}, byDirectory, state, free)).toMatchObject([{ ref: "plan/m", allowed: true }]);
    expect(await judgeRefs(["plan/m"], {}, byDirectory, state, paid)).toMatchObject([{ ref: "plan/m", allowed: false, costClass: "paid" }]);
    // Each directory is asked once, however often it is judged.
    await judgeRefs(["plan/m"], {}, byDirectory, state, paid);
    await judgeRefs(["plan/m"], {}, byDirectory, state, free);
    expect(asked).toEqual([free, paid]);

    // The caller asks in the directory the session would run in: the task's own workdir.
    expect((await effectiveChain(["plan/m"], {}, byDirectory, state, paid)).excluded).toMatchObject([{ ref: "plan/m", allowed: false }]);
    expect(await effectiveChain(["plan/m"], {}, byDirectory, state, free)).toMatchObject({ models: ["plan/m"] });
    expect(asked).toEqual([free, paid]);
  });

  it("forgets a failed answer for its directory alone, and keeps the backend's default per directory", async () => {
    const free = "/work/free";
    const paid = "/work/paid";
    let failFree = true;
    const asked: Array<string | undefined> = [];
    const flaky = {
      ...adapterOf(catalogue),
      modelCatalog: async (cwd?: string) => {
        asked.push(cwd);
        if (cwd === free && failFree) {
          failFree = false;
          throw new Error("service unreachable");
        }
        return catalogue;
      },
    };
    const state = newGuardState(1_000);
    expect((await effectiveChain(["plan/m"], {}, flaky, state, free)).excluded[0]!.reason).toContain("模型目录读不到");
    // The other directory is asked once and remembered, while the first is asked again.
    expect(await effectiveChain(["plan/m"], {}, flaky, state, paid)).toMatchObject({ models: ["plan/m"] });
    expect(await effectiveChain(["plan/m"], {}, flaky, state, free)).toMatchObject({ models: ["plan/m"] });
    expect(await effectiveChain(["plan/m"], {}, flaky, state, paid)).toMatchObject({ models: ["plan/m"] });
    expect(asked).toEqual([free, paid, free]);

    // The backend's default is kept per directory too: the paid model in one, the free one in the other.
    const defaults: Array<string | undefined> = [];
    const byDirectory = {
      ...adapterOf(catalogue),
      defaultModelRef: async (cwd?: string) => { defaults.push(cwd); return cwd === paid ? "zen/p" : "plan/m"; },
    };
    expect(await judgeRefs([], {}, byDirectory, state, paid)).toMatchObject([{ ref: "zen/p", allowed: false }]);
    expect(await judgeRefs([], {}, byDirectory, state, free)).toMatchObject([{ ref: "plan/m", allowed: true }]);
    await judgeRefs([], {}, byDirectory, state, paid);
    expect(defaults).toEqual([paid, free]);
  });
});
