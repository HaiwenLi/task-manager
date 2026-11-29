import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearTaskStop,
  createStopNow,
  processSignalSource,
  readStopNowRequest,
  readTaskStopNow,
  requestStop,
  requestTaskStop,
  stopNowRequestPath,
  stopRequestPath,
  taskStopNowPath,
} from "../src/stop.js";
import { manualSignals } from "./helpers/stop-fixture.js";

let root: string;
let tasks: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "taskctl-stop-"));
  tasks = join(root, "tasks");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it("stop --now writes the graceful request and then the interrupt request", async () => {
  const at = new Date("2026-11-25T10:00:00.000Z");
  expect(await requestStop(tasks, "now", at)).toBe(stopNowRequestPath(tasks));
  expect(await readFile(stopRequestPath(tasks), "utf8")).toBe(`${at.toISOString()}\n`);
  expect(await readFile(stopNowRequestPath(tasks), "utf8")).toBe(`${at.toISOString()}\n`);
  expect(await readStopNowRequest(tasks)).toBe(`${at.toISOString()}\n`);
});

it("a plain stop writes only the graceful request and never touches an existing interrupt", async () => {
  expect(await requestStop(tasks, "graceful", new Date("2026-11-25T10:00:00.000Z"))).toBe(stopRequestPath(tasks));
  expect(await readStopNowRequest(tasks)).toBeNull();
  await requestStop(tasks, "now", new Date("2026-11-25T10:00:01.000Z"));
  await requestStop(tasks, "graceful", new Date("2026-11-25T10:00:05.000Z"));
  expect(await readFile(stopNowRequestPath(tasks), "utf8")).toBe("2026-11-25T10:00:01.000Z\n");
});

it("an interrupt written while an attempt is held is observed from the file", async () => {
  const stop = await createStopNow(tasks, { pollMs: 10 });
  try {
    const release = stop.hold();
    await requestStop(tasks, "now");
    expect(await stop.observed).toBe("file");
    expect(stop.isRequested()).toBe(true);
    release();
  } finally { await stop.close(); }
});

it("an interrupt older than the controller is ignored; a newer one is seen", async () => {
  await requestStop(tasks, "now", new Date("2026-11-25T10:00:00.000Z"));
  const stop = await createStopNow(tasks, { pollMs: 10 });
  try {
    const release = stop.hold();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(stop.isRequested()).toBe(false);
    expect(await stop.check()).toBe(false);
    await requestStop(tasks, "now", new Date("2026-11-25T10:00:01.000Z"));
    expect(await stop.check()).toBe(true);
    expect(await stop.observed).toBe("file");
    release();
  } finally { await stop.close(); }
});

it("a request removed after the controller started is not a stop", async () => {
  await requestStop(tasks, "now", new Date("2026-11-25T10:00:00.000Z"));
  const stop = await createStopNow(tasks, { pollMs: 10 });
  try {
    const release = stop.hold();
    await rm(stopNowRequestPath(tasks), { force: true }); // what watch --resume does
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(stop.isRequested()).toBe(false);
    expect(await stop.check()).toBe(false);
    release();
  } finally { await stop.close(); }
});

it("a signal is observed at once and writes no file", async () => {
  const signals = manualSignals();
  const stop = await createStopNow(tasks, { signals });
  try {
    signals.fire("SIGINT");
    expect(await stop.observed).toBe("SIGINT");
    expect(stop.source()).toBe("SIGINT");
    await expect(readFile(stopNowRequestPath(tasks), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  } finally { await stop.close(); }
});

it("the first source is kept; a later one does not replace it", async () => {
  const signals = manualSignals();
  const stop = await createStopNow(tasks, { signals, pollMs: 10 });
  try {
    const release = stop.hold();
    signals.fire("SIGTERM");
    await requestStop(tasks, "now");
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(stop.source()).toBe("SIGTERM");
    release();
  } finally { await stop.close(); }
});

it("nothing is polled while no attempt is held; a scheduling boundary still sees it", async () => {
  const stop = await createStopNow(tasks, { pollMs: 10 });
  try {
    const release = stop.hold();
    release();
    await requestStop(tasks, "now");
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(stop.isRequested()).toBe(false);
    expect(await stop.check()).toBe(true);
  } finally { await stop.close(); }
});

it("a release called twice does not silence the next hold", async () => {
  const stop = await createStopNow(tasks, { pollMs: 10 });
  try {
    const first = stop.hold();
    first();
    first();
    const second = stop.hold();
    await requestStop(tasks, "now");
    // A bound the test states: a run that never sees the request fails here
    // instead of waiting on the suite's timeout.
    const observed = await Promise.race([
      stop.observed,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("the interrupt was not observed within 2 s")), 2_000)),
    ]);
    expect(observed).toBe("file");
    second();
  } finally { await stop.close(); }
});

it("hold after close starts no poll", async () => {
  const stop = await createStopNow(tasks, { pollMs: 10 });
  const first = stop.hold();
  first();
  await stop.close();
  const second = stop.hold();
  await requestStop(tasks, "now");
  // Several poll intervals: a poll started here would have seen the request.
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(stop.isRequested()).toBe(false);
  second();
});

it("close unsubscribes from signals and awaits what a signal started", async () => {
  const signals = manualSignals();
  let calls = 0;
  let written = false;
  const stop = await createStopNow(tasks, {
    signals,
    onSignal: async () => { calls += 1; await new Promise((resolve) => setTimeout(resolve, 30)); written = true; },
  });
  signals.fire("SIGINT");
  await stop.close();
  expect(written).toBe(true);
  signals.fire("SIGTERM");
  // No signal reaches the controller after close(): the subscription is gone,
  // so the handler is not called again and the source cannot move.
  expect(calls).toBe(1);
  expect(stop.source()).toBe("SIGINT");
});

it("processSignalSource subscribes SIGINT and SIGTERM everywhere, SIGBREAK on Windows too, and removes exactly what it added", () => {
  const count = (signal: NodeJS.Signals): number => process.listenerCount(signal);
  const before = { int: count("SIGINT"), term: count("SIGTERM"), brk: count("SIGBREAK") };

  const windows = processSignalSource("win32");
  const stopWindows = windows.subscribe(() => {});
  expect(count("SIGINT")).toBe(before.int + 1);
  expect(count("SIGTERM")).toBe(before.term + 1);
  expect(count("SIGBREAK")).toBe(before.brk + 1);
  stopWindows();
  expect(count("SIGINT")).toBe(before.int);
  expect(count("SIGTERM")).toBe(before.term);
  expect(count("SIGBREAK")).toBe(before.brk);

  // SIGBREAK is a Windows signal; elsewhere subscribing to it would be a lie.
  const unix = processSignalSource("linux");
  const stopUnix = unix.subscribe(() => {});
  expect(count("SIGBREAK")).toBe(before.brk);
  stopUnix();
  expect(count("SIGINT")).toBe(before.int);
});

it("a per-task stop writes only that task's request, and clearing it removes only that", async () => {
  const path = await requestTaskStop(tasks, "001-a", new Date("2026-11-29T10:00:00.000Z"));
  expect(path).toBe(taskStopNowPath(tasks, "001-a"));
  expect(await readTaskStopNow(tasks, "001-a")).toBe("2026-11-29T10:00:00.000Z\n");
  expect(await readTaskStopNow(tasks, "002-b")).toBeNull();
  expect(await readStopNowRequest(tasks)).toBeNull(); // the board is not stopped
  expect(await readFile(stopRequestPath(tasks), "utf8").catch(() => null)).toBeNull();

  await clearTaskStop(tasks, "001-a");
  expect(await readTaskStopNow(tasks, "001-a")).toBeNull();
});

it("readStopNowRequest answers null when nothing was written", async () => {
  expect(await readStopNowRequest(tasks)).toBeNull();
});
