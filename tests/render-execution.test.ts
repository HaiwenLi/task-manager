import { afterEach, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startRender } from "../src/render.js";

let root: string | undefined;

afterEach(async () => {
  if (root !== undefined) await rm(root, { recursive: true, force: true });
  root = undefined;
});

it("starts the check as an interruptible execution, not a bare promise", async () => {
  root = await mkdtemp(join(tmpdir(), "taskctl-render-execution-"));
  const execution = startRender({
    targets: [join(root, "index.html")],
    evidenceDir: join(root, "evidence"),
    // A real executable that is not a browser: it refuses the flags and exits,
    // so the protocol fails fast and the execution's own shape is what is tested.
    chromeBin: process.execPath,
    timeoutMs: 2_000,
  });

  // The stop may race it: a check is not a cooperative execution.
  expect(execution.interruptible).not.toBe(false);
  expect(typeof execution.cancel).toBe("function");

  await execution.result.catch(() => {});
  expect(execution.inspect().state).toBe("exited");
}, 10_000);
