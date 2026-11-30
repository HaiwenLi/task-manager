import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reconcileTask, retryTask } from "../src/reconcile.js";
import { modelCooldown, noteModelRefusal } from "../src/model-cooldown.js";
import { readModelWait, writeModelWait } from "../src/model-wait.js";
import { writeRuntime } from "../src/runtime.js";
import { serializeTaskFile, type TaskStatus } from "../src/task-file.js";
import { reserveWorkspace } from "../src/workspace.js";
import { buildTaskFile } from "./helpers/task-fixture.js";

let root: string;
let tasksDir: string;
let registryDir: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "taskctl-reconcile-"));
  tasksDir = join(root, "tasks");
  registryDir = join(root, "registry");
  await mkdir(tasksDir, { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function writeTask(
  status: TaskStatus,
  extra: { retries?: number; reviewRounds?: number; workdir?: string } = {},
): Promise<void> {
  await writeFile(join(tasksDir, "t1.md"), serializeTaskFile(buildTaskFile({ id: "t1", title: "t1", status, ...extra })), "utf8");
}

async function writeAttempt(
  phase: "active" | "uncertain" | "settled",
  pid?: number,
  workspace: string | null = join(root, "work"),
): Promise<void> {
  await mkdir(join(tasksDir, "t1"), { recursive: true });
  await writeRuntime(tasksDir, "t1", "attempt.json", {
    attemptId: "a1",
    backend: "opencode",
    ...(workspace === null ? {} : { workspace }),
    startedAt: "2026-11-16T08:00:00.000Z",
    updatedAt: "2026-11-16T08:00:00.000Z",
    phase,
    operation: "agent turn",
    ...(pid === undefined ? {} : { pid }),
  });
}

describe("reconcile", () => {
  it("offers a retry when nothing is left to run", async () => {
    await writeTask("blocked");
    // Without an attempt, the owned path comes from the configured base workdir.
    const findings = await reconcileTask(tasksDir, "t1", { registryDir, baseWorkdir: root });
    expect(findings.verdict).toBe("retry-allowed");
    expect(findings.workspace).toBe(root);
  });

  it("never points at a kill when a settled attempt's pid happens to be alive", async () => {
    await writeTask("blocked");
    await writeAttempt("settled", process.pid);
    const findings = await reconcileTask(tasksDir, "t1", { registryDir });
    expect(findings.pidAlive).toBe(true);
    // A settled attempt with a live pid is PID reuse, not a running execution.
    expect(findings.verdict).toBe("retry-allowed");
    expect(findings.notes.join(" ")).toContain("PID reuse");
  });

  it("does not offer a retry for an active attempt", async () => {
    await writeTask("blocked");
    await writeAttempt("active");
    const findings = await reconcileTask(tasksDir, "t1", { registryDir });
    expect(findings.verdict).toBe("manual-review");
  });

  it("reports an unknown owned path instead of pretending it checked", async () => {
    await writeTask("blocked");
    await writeAttempt("settled", undefined, null);
    const findings = await reconcileTask(tasksDir, "t1", { registryDir });
    expect(findings.workspace).toBeNull();
    expect(findings.verdict).toBe("manual-review");
  });

  it("names a done.requested no live attempt will consume", async () => {
    await writeTask("blocked");
    await writeAttempt("settled");
    // An orphaned backend session finished after the stop and wrote its
    // completion request into the already-blocked task's directory.
    await writeFile(join(tasksDir, "t1", "done.requested"), new Date().toISOString(), "utf8");
    const findings = await reconcileTask(tasksDir, "t1", { registryDir });
    expect(findings.verdict).toBe("retry-allowed");
    expect(findings.notes.join(" ")).toContain("done.requested");
  });

  it("agrees with retry on a deferred open task instead of demanding hand reconciliation", async () => {
    // `taskctl retry` reopens exactly this state (design §6: the deferral is
    // not a status). The read-only verdict used to say "manual-review" for
    // it — two commands disagreeing on the same board state, the diagnostic
    // one the more alarming of the two.
    await writeTask("open");
    await writeModelWait(tasksDir, "t1", {
      runId: "run", stage: "worker", rounds: 3, firstRefusedAt: "2026-11-30T10:00:00.000Z",
      refusals: [{ model: "q/one", at: "2026-11-30T10:00:00.000Z", reason: "Error: 503", source: "turn" }],
      chain: ["q/one"], nextAt: "2026-11-30T10:01:00.000Z", updatedAt: "2026-11-30T10:00:00.000Z",
    });
    const findings = await reconcileTask(tasksDir, "t1", { registryDir, baseWorkdir: root });
    expect(findings.verdict).toBe("retry-allowed");
  });
});

describe("retry", () => {
  it("still refuses an open task that carries no deferral", async () => {
    await writeTask("open");
    const outcome = await retryTask(tasksDir, "t1", { registryDir, baseWorkdir: root });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.reason).toContain("open");
  });

  it("reopens an open task that is only deferred, and starts its rounds again", async () => {
    await writeTask("open");
    await writeModelWait(tasksDir, "t1", {
      runId: "run", stage: "worker", rounds: 3, firstRefusedAt: "2026-11-25T10:00:00.000Z",
      refusals: [], nextAt: "2026-11-25T10:05:00.000Z", updatedAt: "2026-11-25T10:01:00.000Z",
    });

    const outcome = await retryTask(tasksDir, "t1", { registryDir, baseWorkdir: root });

    expect(outcome.ok).toBe(true);
    // The window is kept; the count and the first-refusal time start over.
    expect(await readModelWait(tasksDir, "t1")).toMatchObject({
      rounds: 0, firstRefusedAt: null, nextAt: "2026-11-25T10:05:00.000Z",
    });
  });

  it("refuses to replay an unsettled attempt", async () => {
    await writeTask("blocked");
    await writeAttempt("active");
    const outcome = await retryTask(tasksDir, "t1", { registryDir });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.reason).toContain("active");
  });

  it("refuses while a live task lock is held", async () => {
    await writeTask("blocked");
    await mkdir(join(tasksDir, "t1"), { recursive: true });
    await writeFile(join(tasksDir, "t1", "lock.json"), JSON.stringify({ worker: "w", heartbeat: Date.now() }), "utf8");
    const outcome = await retryTask(tasksDir, "t1", { ttlMs: 600_000, registryDir });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.reason).toContain("lock");
  });

  it("refuses while the owned workspace is still reserved", async () => {
    const workspace = join(root, "work");
    await mkdir(workspace, { recursive: true });
    const holder = await reserveWorkspace(workspace, "holder", registryDir);
    expect(holder).not.toBeNull();
    await writeTask("blocked");
    await writeAttempt("settled", undefined, workspace);

    const outcome = await retryTask(tasksDir, "t1", { registryDir });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.reason).toContain("still reserved");

    await holder!.release();
    const after = await retryTask(tasksDir, "t1", { registryDir });
    expect(after.ok).toBe(true);
  });

  it("refuses when the owned path cannot be determined", async () => {
    await writeTask("blocked");
    await writeAttempt("settled", undefined, null);
    const outcome = await retryTask(tasksDir, "t1", { registryDir });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.reason).toContain("cannot be determined");
  });

  it("archives a settled attempt and reopens the task", async () => {
    await writeTask("blocked", { retries: 2, reviewRounds: 1 });
    await writeAttempt("settled");
    await writeRuntime(tasksDir, "t1", "acceptance.json", { passed: false });
    await writeRuntime(tasksDir, "t1", "review.json", { verdict: "fail" });
    // A rotation file an older version left behind: not evidence, and not the
    // tool's any more (P6), so a retry neither archives nor reads it.
    await writeRuntime(tasksDir, "t1", "models.json", { worker: { index: 1, model: "w/two" } });

    const outcome = await retryTask(tasksDir, "t1", {
      registryDir,
      now: new Date("2026-11-16T08:00:00.000Z"),
    });
    expect(outcome.ok).toBe(true);

    const archived = await readdir(join(tasksDir, "t1", "archive", "2026-11-16T08-00-00-000Z"));
    expect(archived.sort()).toEqual(["acceptance.json", "attempt.json", "review.json"]);
    const remaining = await readdir(join(tasksDir, "t1"));
    expect(remaining).not.toContain("attempt.json");
    expect(JSON.parse(await readFile(join(tasksDir, "t1", "models.json"), "utf8"))).toEqual({ worker: { index: 1, model: "w/two" } });

    const rendered = await readFile(join(tasksDir, "t1.md"), "utf8");
    expect(rendered).toContain("status: open");
    expect(rendered).toContain("retries: 0");
    expect(rendered).toContain("review_rounds: 0");
  });

  it("keeps the earliest time of a deferral, starts its rounds again, and leaves the shared table alone", async () => {
    await writeTask("blocked", { retries: 2 });
    await writeAttempt("settled");
    const nextAt = new Date(Date.now() + 60_000).toISOString();
    await writeModelWait(tasksDir, "t1", {
      runId: "run", stage: "worker", rounds: 4, firstRefusedAt: new Date(Date.now() - 60_000).toISOString(),
      refusals: [], nextAt, updatedAt: new Date().toISOString(),
    });
    await noteModelRefusal(tasksDir, "q/one", { reason: "rate limited", cooldownMs: 600_000 });

    const outcome = await retryTask(tasksDir, "t1", { registryDir, now: new Date("2026-11-25T08:00:00.000Z") });

    expect(outcome.ok).toBe(true);
    expect(await readdir(join(tasksDir, "t1", "archive", "2026-11-25T08-00-00-000Z"))).not.toContain("model-wait.json");
    expect(await readModelWait(tasksDir, "t1")).toMatchObject({ rounds: 0, firstRefusedAt: null, nextAt });
    expect(await modelCooldown(tasksDir, "q/one")).not.toBeNull();
  });

  it("reopens a blocked task that has no evidence directory yet", async () => {
    await writeTask("blocked");
    expect(await readdir(tasksDir)).toEqual(["t1.md"]);
    const outcome = await retryTask(tasksDir, "t1", { registryDir, baseWorkdir: root });
    expect(outcome.ok).toBe(true);
  });

  it("archives an orphaned done.requested with the dead attempt's evidence", async () => {
    await writeTask("blocked");
    await writeAttempt("settled");
    // Written by a backend session that outlived its controller; the reopened
    // attempt must never read it as a completion request of its own.
    await writeFile(join(tasksDir, "t1", "done.requested"), new Date().toISOString(), "utf8");

    const outcome = await retryTask(tasksDir, "t1", {
      registryDir,
      now: new Date("2026-11-30T08:00:00.000Z"),
    });
    expect(outcome.ok).toBe(true);

    const archived = await readdir(join(tasksDir, "t1", "archive", "2026-11-30T08-00-00-000Z"));
    expect(archived).toContain("done.requested");
    expect(await readdir(join(tasksDir, "t1"))).not.toContain("done.requested");
  });

  it("resolves the owned path from the task's own workdir", async () => {
    await writeTask("blocked", { workdir: "sub" });
    await writeAttempt("settled", undefined, null);
    const findings = await reconcileTask(tasksDir, "t1", { registryDir, baseWorkdir: root });
    expect(findings.workspace).toBe(join(root, "sub"));
  });

  it("refuses tasks that are not blocked", async () => {
    await writeTask("done");
    const outcome = await retryTask(tasksDir, "t1", { registryDir });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.reason).toContain("done");
  });
});
