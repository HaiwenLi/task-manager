import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli.js";
import { reserveWorkspace as reserveIn } from "../src/workspace.js";

let root: string;
let registryDir: string;
const lines: string[] = [];
const errors: string[] = [];
const log = (line: string): void => { lines.push(line); };
const err = (line: string): void => { errors.push(line); };
const run = (argv: string[]): Promise<number> => runCli([...argv, "--registry", registryDir], { log, err });

async function reserve(cwd: string, attemptId: string): Promise<void> {
  await mkdir(cwd, { recursive: true });
  const held = await reserveIn(cwd, attemptId, registryDir);
  if (held === null) throw new Error(`reservation for ${cwd} was refused`);
}

const markerPath = (cwd: string, token: string): string => join(cwd, ".taskctl-workspace.lock", `${token}.json`);
const registryPath = (): string => join(registryDir, "reservations.json");
const records = async (): Promise<Array<{ token: string; cwd: string }>> =>
  JSON.parse(await readFile(registryPath(), "utf8")) as Array<{ token: string; cwd: string }>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "taskctl-workspace-cli-"));
  registryDir = join(root, "registry");
  lines.length = 0;
  errors.length = 0;
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe("taskctl workspace", () => {
  it("lists nothing when the registry does not exist, and creates nothing", async () => {
    expect(await run(["workspace", "list"])).toBe(0);

    expect(lines.join("\n")).toContain("no workspace reservations");
    // A read-only diagnosis never leaves a registry behind.
    expect(await readFile(join(registryDir, "initialized"), "utf8").catch(() => null)).toBeNull();
  });

  it("lists each reservation with its attempt and its marker", async () => {
    const one = join(root, "one");
    await reserve(one, "attempt-one");

    expect(await run(["workspace", "list"])).toBe(0);

    const text = lines.join("\n");
    expect(text).toContain(one);
    expect(text).toContain("attempt-one");
    expect(text).toContain("marker present");
  });

  it("refuses to prune without --yes, and changes nothing", async () => {
    const one = join(root, "one");
    await reserve(one, "attempt-one");
    const [record] = await records();
    await rm(markerPath(one, record!.token));

    expect(await run(["workspace", "prune"])).toBe(2);

    expect(errors.join("\n")).toContain("--yes");
    expect(await records()).toHaveLength(1);
  });

  it("prunes only the reservations whose marker is gone", async () => {
    const gone = join(root, "gone");
    const held = join(root, "held");
    await reserve(gone, "attempt-gone");
    await reserve(held, "attempt-held");
    const [first] = await records();
    await rm(markerPath(gone, first!.token));

    // Before pruning, the operator can see which record lost its owner.
    expect(await run(["workspace", "list"])).toBe(0);
    expect(lines.join("\n")).toContain("marker missing");
    lines.length = 0;

    expect(await run(["workspace", "prune", "--yes"])).toBe(0);

    expect(lines.join("\n")).toContain("removed 1 leaked reservation(s); kept 1");
    const left = await records();
    expect(left).toHaveLength(1);
    expect(left[0]!.cwd.toLowerCase()).toContain("held");
    // The surviving reservation still lists, with its marker and attempt.
    lines.length = 0;
    expect(await run(["workspace", "list"])).toBe(0);
    expect(lines.join("\n")).toContain("attempt-held");
  });

  it("prunes a reservation whose workspace no longer exists", async () => {
    const one = join(root, "one");
    await reserve(one, "attempt-one");
    await rm(one, { recursive: true, force: true });

    expect(await run(["workspace", "prune", "--yes"])).toBe(0);

    expect(lines.join("\n")).toContain("removed 1 leaked reservation(s); kept 0");
    expect(await records()).toEqual([]);
  });

  it("says there is nothing to prune when every marker is there", async () => {
    await reserve(join(root, "one"), "attempt-one");

    expect(await run(["workspace", "prune", "--yes"])).toBe(0);

    expect(lines.join("\n")).toContain("no leaked workspace reservations");
    expect(await records()).toHaveLength(1);
  });

  it("keeps a reservation whose marker is there but half-written", async () => {
    const one = join(root, "one");
    await reserve(one, "attempt-one");
    const [record] = await records();
    // A writer died between creating the marker and finishing its content: the
    // file is still its marker, so the record must survive the prune (§4).
    await writeFile(markerPath(one, record!.token), "{ not json", "utf8");

    expect(await run(["workspace", "list"])).toBe(0);
    expect(lines.join("\n")).toContain("marker present");
    lines.length = 0;

    expect(await run(["workspace", "prune", "--yes"])).toBe(0);
    expect(lines.join("\n")).toContain("no leaked workspace reservations");
    expect(await records()).toHaveLength(1);
  });

  it("fails closed on a registry it cannot read, and changes nothing", async () => {
    const one = join(root, "one");
    await reserve(one, "attempt-one");
    await writeFile(registryPath(), "{ not json", "utf8");

    expect(await run(["workspace", "prune", "--yes"])).toBe(1);

    expect(errors.join("\n")).toContain("taskctl:");
    // The unreadable state is left alone: no partial rewrite.
    expect(await readFile(registryPath(), "utf8")).toBe("{ not json");
  });

  it("rejects an unknown subcommand with the usage line", async () => {
    expect(await run(["workspace", "sweep"])).toBe(2);

    expect(errors.join("\n")).toContain("unknown workspace subcommand");
  });
});
