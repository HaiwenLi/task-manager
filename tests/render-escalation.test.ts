import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../src/render.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/render.js")>();
  const { executionOf } = await import("./helpers/render-fixture.js");
  const checkRender = vi.fn();
  // The worker starts the check as an execution; a suite that controls the
  // check's result mocks `checkRender` and gets that result wrapped.
  const startRender = vi.fn((...args: Parameters<typeof actual.startRender>) => executionOf(checkRender(...args)));
  return { ...actual, checkRender, startRender };
});

vi.mock("../src/runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/runtime.js")>();
  return {
    ...actual,
    writeRuntime: async (tasksDir: string, id: string, name: string, record: unknown) => {
      const written = await actual.writeRuntime(tasksDir, id, name, record);
      // The one pass-through seam this suite needs: a stop that lands after the
      // render check returned and before its judgement has no adapter seam to
      // fire from, so the record's own write asks for it.
      if (name === "render.json") stopWhenRenderRecorded?.();
      return written;
    },
  };
});

let stopWhenRenderRecorded: (() => void) | undefined;

import { checkRender, startRender, type RenderCheck } from "../src/render.js";
import { executionOf } from "./helpers/render-fixture.js";
import { readAttempt, readRuntime } from "../src/runtime.js";
import { readJournal } from "../src/journal.js";
import { latestNote } from "../src/handoff.js";
import { runTask, type WorkerConfig, type WorkerEvent } from "../src/worker.js";
import { TaskStore } from "../src/task-store.js";
import { serializeTaskFile } from "../src/task-file.js";
import { buildTaskFile } from "./helpers/task-fixture.js";
import { manualStopNow } from "./helpers/stop-fixture.js";
import { markDoneTask } from "./helpers/watch-fixture.js";

let root: string;
let tasks: string;
let work: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "taskctl-render-escalation-"));
  tasks = join(root, "tasks");
  work = join(root, "work");
  await mkdir(tasks);
  await mkdir(work);
});

afterEach(async () => {
  vi.restoreAllMocks();
  stopWhenRenderRecorded = undefined;
  await rm(root, { recursive: true, force: true });
});

describe("escalated render verification", () => {
  it("enters independent review instead of stranding the task in running", async () => {
    const task = buildTaskFile({
      id: "a", status: "open", verify: "render", renderTargets: ["index.html"],
      criteria: ["C1 page works"], execution: "continuous", complexity: "simple",
    });
    await writeFile(join(tasks, "a.md"), serializeTaskFile(task), "utf8");
    await writeFile(join(work, "index.html"), "<h1>ok</h1>", "utf8");
    vi.mocked(checkRender).mockResolvedValue({
      ok: true, browser: "fake", at: new Date().toISOString(),
      views: [{ target: join(work, "index.html"), viewport: "1440x900", ok: true, problems: [], screenshot: "shot.png", measurements: { scrollWidth: 100, clientWidth: 100, textLength: 2, images: 0, brokenImages: 0 } }],
    });
    const store = new TaskStore(tasks);
    const review = vi.fn(async () => ({
      verdict: "pass" as const,
      criteria: [{ id: "C1", pass: true, evidence: "render evidence exists" }],
      externalChanges: [], defects: [], summary: "ok",
    }));
    const cfg: WorkerConfig = {
      tasksDir: tasks, workdir: work, agent: "fixture", contextThreshold: 0.8,
      retryLimit: 1, lockTtlMs: 5_000, heartbeatMs: 50,
    };

    const outcome = await runTask(cfg, {
      store,
      adapter: {
        prompt: async () => {
          await mkdir(join(tasks, "a"), { recursive: true });
          await writeFile(join(tasks, "a", "done.requested"), "done");
          return { sessionId: "s", exitCode: 0, text: "ESCALATE: visual evidence is not enough" };
        },
        contextUsage: async () => 0,
        contextLimit: async () => 100,
      },
      review,
    }, task, "w1");

    expect(outcome).toBe("done");
    expect(review).toHaveBeenCalledTimes(1);
    expect((await store.get("a")).status).toBe("done");
  });
});

it("a stop during the render check cancels it, judges nothing, and returns the task to open", async () => {
  const task = buildTaskFile({ id: "a", status: "open", verify: "render", renderTargets: ["index.html"], criteria: ["C1 page works"], execution: "continuous", complexity: "simple" });
  await writeFile(join(tasks, "a.md"), serializeTaskFile(task), "utf8");
  let rejectCheck!: (err: Error) => void;
  const running = new Promise<RenderCheck>((_, reject) => { rejectCheck = reject; });
  const cancel = vi.fn(async () => { rejectCheck(new Error("browser killed")); return true; });
  vi.mocked(startRender).mockReturnValueOnce(executionOf(running, cancel));
  const store = new TaskStore(tasks);
  const cfg: WorkerConfig = { tasksDir: tasks, workdir: work, agent: "fixture", contextThreshold: 0.8, retryLimit: 1, lockTtlMs: 5_000, heartbeatMs: 50 };
  const stop = manualStopNow();
  const events: WorkerEvent[] = [];
  const outcome = runTask(cfg, {
    store, stop, onEvent: (event) => events.push(event),
    adapter: { prompt: async (args) => { await markDoneTask(args.text, tasks); return { sessionId: "s", exitCode: 0, text: "done" }; }, contextUsage: async () => 0, contextLimit: async () => 100 },
  }, await store.get("a"), "w1");

  await vi.waitFor(() => expect(startRender).toHaveBeenCalledOnce());
  stop.trigger("file");

  // The check is a cancellable execution now: the stop kills the browser and
  // confirms it, and the attempt settles at once instead of waiting for a
  // verdict it may no longer trust (design §9, P14).
  expect(await outcome).toBe("stopped");
  expect(cancel).toHaveBeenCalledOnce();
  expect(await store.get("a")).toMatchObject({ status: "open", retries: 0 });
  expect(await readRuntime(tasks, "a", "render.json")).toBeNull();
  expect(await readAttempt(tasks, "a")).toMatchObject({ phase: "settled", operation: "render check", reason: "stopped by operator" });
  expect(events.some((event) => event.type === "stop-requested")).toBe(false);
}, 10_000);

it("a render check whose cancellation cannot be confirmed leaves the attempt uncertain", async () => {
  const task = buildTaskFile({ id: "a", status: "open", verify: "render", renderTargets: ["index.html"], criteria: ["C1 page works"], execution: "continuous", complexity: "simple" });
  await writeFile(join(tasks, "a.md"), serializeTaskFile(task), "utf8");
  const running = new Promise<RenderCheck>(() => {});
  vi.mocked(startRender).mockReturnValueOnce(executionOf(running, async () => false));
  const store = new TaskStore(tasks);
  const cfg: WorkerConfig = { tasksDir: tasks, workdir: work, agent: "fixture", contextThreshold: 0.8, retryLimit: 1, lockTtlMs: 5_000, heartbeatMs: 50 };
  const stop = manualStopNow();
  const events: WorkerEvent[] = [];
  const outcome = runTask(cfg, {
    store, stop, onEvent: (event) => events.push(event),
    adapter: { prompt: async (args) => { await markDoneTask(args.text, tasks); return { sessionId: "s", exitCode: 0, text: "done" }; }, contextUsage: async () => 0, contextLimit: async () => 100 },
  }, await store.get("a"), "w1");

  await vi.waitFor(() => expect(startRender).toHaveBeenCalledOnce());
  stop.trigger("file");

  expect(await outcome).toBe("blocked");
  expect((await readAttempt(tasks, "a"))?.phase).toBe("uncertain");
  expect(events.some((event) => event.type === "stop-unconfirmed")).toBe(true);
  expect(await store.get("a")).toMatchObject({ status: "blocked" });
}, 10_000);

it("two render failures in a row spend two retries, then block, and both are journaled", async () => {
  const task = buildTaskFile({
    id: "a", status: "open", verify: "render", renderTargets: ["index.html"],
    criteria: ["C1 page works"], execution: "continuous", complexity: "simple",
  });
  await writeFile(join(tasks, "a.md"), serializeTaskFile(task), "utf8");
  await writeFile(join(work, "index.html"), "<h1>ok</h1>", "utf8");
  vi.mocked(checkRender).mockResolvedValue({
    ok: false, browser: "fake", at: new Date().toISOString(),
    views: [{ target: join(work, "index.html"), viewport: "1440x900", ok: false, problems: ["overflow"], screenshot: "shot.png", measurements: { scrollWidth: 200, clientWidth: 100, textLength: 2, images: 0, brokenImages: 0 } }],
  });
  const store = new TaskStore(tasks);
  const cfg: WorkerConfig = {
    tasksDir: tasks, workdir: work, agent: "fixture", contextThreshold: 0.8,
    retryLimit: 2, lockTtlMs: 5_000, heartbeatMs: 50,
  };
  const deps = {
    store,
    adapter: {
      prompt: async (args: { text: string }) => { await markDoneTask(args.text, tasks); return { sessionId: "s", exitCode: 0, text: "done" }; },
      contextUsage: async () => 0,
      contextLimit: async () => 100,
    },
  };

  expect(await runTask(cfg, deps, await store.get("a"), "w1")).toBe("blocked");
  expect(await store.get("a")).toMatchObject({ status: "blocked", retries: 2 });
  // Each failure was judged on its own: two lines, not one carried over.
  const failures = (await readJournal(tasks, "a"))
    .filter((line) => line.event === "acceptance" && String(line.detail).startsWith("render failed"));
  expect(failures).toHaveLength(2);
  expect(failures.every((line) => String(line.detail).length > "render failed: ".length)).toBe(true);
});

it("a stop after the render check returned judges nothing: no retry is spent on the verdict", async () => {
  const task = buildTaskFile({ id: "a", status: "open", verify: "render", renderTargets: ["index.html"], criteria: ["C1 page works"], execution: "continuous", complexity: "simple" });
  await writeFile(join(tasks, "a.md"), serializeTaskFile(task), "utf8");
  vi.mocked(checkRender).mockResolvedValue({ ok: false, browser: "fake", at: new Date().toISOString(),
    views: [{ target: join(work, "index.html"), viewport: "1440x900", ok: false, problems: ["blank"], screenshot: "shot.png", measurements: { scrollWidth: 100, clientWidth: 100, textLength: 0, images: 0, brokenImages: 0 } }] });
  const store = new TaskStore(tasks);
  const cfg: WorkerConfig = { tasksDir: tasks, workdir: work, agent: "fixture", contextThreshold: 0.8, retryLimit: 1, lockTtlMs: 5_000, heartbeatMs: 50 };
  const stop = manualStopNow();
  // The guard under test sits between the record's write and the judgement,
  // where no adapter seam fires: the record's own write asks for the stop.
  stopWhenRenderRecorded = () => stop.trigger("file");
  const outcome = runTask(cfg, {
    store, stop,
    adapter: { prompt: async (args) => { await markDoneTask(args.text, tasks); return { sessionId: "s", exitCode: 0, text: "done" }; }, contextUsage: async () => 0, contextLimit: async () => 100 },
  }, await store.get("a"), "w1");
  expect(await outcome).toBe("stopped");
  expect(await store.get("a")).toMatchObject({ status: "open", retries: 0, reviewRounds: 0 });
  // The check's own record stands; nothing was judged on it: no retry spent on
  // the failed verdict, no rework note, no review round.
  expect(await readRuntime(tasks, "a", "render.json")).toMatchObject({ ok: false });
  expect(await readAttempt(tasks, "a")).toMatchObject({ phase: "settled", operation: "render check", reason: "stopped by operator" });
  expect((await readJournal(tasks, "a")).map((line) => line.event)).not.toContain("rework");
  expect(await latestNote(tasks, "a")).toBeNull();
}, 10_000);

it("a task-level stop after the render check returned judges nothing either: no retry is spent on the verdict", async () => {
  const task = buildTaskFile({ id: "a", status: "open", verify: "render", renderTargets: ["index.html"], criteria: ["C1 page works"], execution: "continuous", complexity: "simple" });
  await writeFile(join(tasks, "a.md"), serializeTaskFile(task), "utf8");
  vi.mocked(checkRender).mockResolvedValue({ ok: false, browser: "fake", at: new Date().toISOString(),
    views: [{ target: join(work, "index.html"), viewport: "1440x900", ok: false, problems: ["blank"], screenshot: "shot.png", measurements: { scrollWidth: 100, clientWidth: 100, textLength: 0, images: 0, brokenImages: 0 } }] });
  const store = new TaskStore(tasks);
  const cfg: WorkerConfig = { tasksDir: tasks, workdir: work, agent: "fixture", contextThreshold: 0.8, retryLimit: 1, lockTtlMs: 5_000, heartbeatMs: 50 };
  // The board is quiet; only this task was told to stop. The render gate used
  // to look at the board alone, so a task-level stop in the judgement window
  // was judged anyway — spent a retry and settled as a failure.
  const board = manualStopNow();
  const taskStop = manualStopNow();
  const stop = { ...board, task: async () => ({ ...taskStop, close: async () => {} }) };
  stopWhenRenderRecorded = () => taskStop.trigger("file");
  const outcome = runTask(cfg, {
    store, stop,
    adapter: { prompt: async (args) => { await markDoneTask(args.text, tasks); return { sessionId: "s", exitCode: 0, text: "done" }; }, contextUsage: async () => 0, contextLimit: async () => 100 },
  }, await store.get("a"), "w1");
  expect(await outcome).toBe("stopped");
  expect(await store.get("a")).toMatchObject({ status: "open", retries: 0, reviewRounds: 0 });
  expect(await readRuntime(tasks, "a", "render.json")).toMatchObject({ ok: false });
  expect(await readAttempt(tasks, "a")).toMatchObject({ phase: "settled", operation: "render check", reason: "stopped by operator" });
  expect((await readJournal(tasks, "a")).map((line) => line.event)).not.toContain("rework");
}, 10_000);

it("a definition change during the render check is never judged: the task parks for a human, no retry spent", async () => {
  const task = buildTaskFile({ id: "a", status: "open", verify: "render", renderTargets: ["index.html"], criteria: ["C1 page works"], execution: "continuous", complexity: "simple" });
  await writeFile(join(tasks, "a.md"), serializeTaskFile(task), "utf8");
  // The browser "runs" for as long as a real one; while it does, the operator
  // widens the criteria. The gate must re-read the definition after the check
  // exactly as the acceptance gate does after its command window.
  vi.mocked(checkRender).mockImplementation(async () => {
    const current = await readFile(join(tasks, "a.md"), "utf8");
    await writeFile(join(tasks, "a.md"), current.replace("C1 page works", "C1 page works\n  - C2 a new rule the attempt never ran under"), "utf8");
    return { ok: true, browser: "fake", at: new Date().toISOString(),
      views: [{ target: join(work, "index.html"), viewport: "1440x900", ok: true, problems: [], screenshot: "shot.png", measurements: { scrollWidth: 100, clientWidth: 100, textLength: 5, images: 0, brokenImages: 0 } }] };
  });
  const store = new TaskStore(tasks);
  const cfg: WorkerConfig = { tasksDir: tasks, workdir: work, agent: "fixture", contextThreshold: 0.8, retryLimit: 1, lockTtlMs: 5_000, heartbeatMs: 50 };
  const outcome = runTask(cfg, {
    store,
    adapter: { prompt: async (args) => { await markDoneTask(args.text, tasks); return { sessionId: "s", exitCode: 0, text: "done" }; }, contextUsage: async () => 0, contextLimit: async () => 100 },
  }, await store.get("a"), "w1");
  expect(await outcome).toBe("blocked");
  // Nothing was judged on the drifted definition: no record written, no retry
  // spent, no finish — the attempt settles for a human instead.
  expect(await readRuntime(tasks, "a", "render.json")).toBeNull();
  expect(await store.get("a")).toMatchObject({ status: "blocked", retries: 0 });
  const journal = (await readJournal(tasks, "a")).map((line) => line.event);
  expect(journal).toContain("definition-drift");
  expect(journal).not.toContain("acceptance");
  expect(await readAttempt(tasks, "a")).toMatchObject({ phase: "settled" });
}, 10_000);
