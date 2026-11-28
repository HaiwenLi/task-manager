import type { Execution } from "../../src/execution.js";
import type { RenderCheck } from "../../src/render.js";

/**
 * The execution `startRender` would return, built from the render result a
 * suite mocked: `inspect` turns exited when the result settles, and `cancel`
 * is the test's own.
 */
export function executionOf(
  result: Promise<RenderCheck>,
  cancel: () => Promise<boolean> = async () => true,
): Execution<RenderCheck> {
  let state: "running" | "exited" = "running";
  result.then(() => { state = "exited"; }, () => { state = "exited"; });
  return { result, inspect: () => ({ state }), cancel };
}
