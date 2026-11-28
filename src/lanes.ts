import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { LANES, TEMPLATES, type ManagementLane, type TaskType } from "./intake.js";

/**
 * One operator-declared lane, kept as evidence: the material the later
 * classifier and the three description lists are built from. Written for every
 * `add` that put a task on the board, and never read back as state. The file is
 * the only store: nothing prints it until the deferred classifier exists
 * (design §12).
 */
export type LaneExample = {
  id: string;
  at: string;
  lane: ManagementLane;
  type: TaskType;
  title: string;
  intent: string;
  criteria: number;
};

/** The lane a task file declares: quick, else its complexity. */
export function declaredLaneOf(task: { quick: boolean; complexity: "simple" | "complex" }): ManagementLane {
  return task.quick ? "quick" : task.complexity === "complex" ? "complex" : "simple";
}

/** Longest intent kept, in code points. */
export const LANE_INTENT_LIMIT = 500;

const FILE = "lanes.jsonl";

/** `.taskctl/lanes.jsonl` next to the tasks dir, like the feedback and audit logs. */
export function lanesPath(tasksDir: string): string {
  return join(tasksDir, "..", ".taskctl", FILE);
}

/**
 * Append one example. The directory is created on first use and the intent is
 * bounded there, so a caller never has to know the limit. The file is never
 * compacted: it is the evidence, not a cache.
 */
export async function appendLaneExample(tasksDir: string, example: LaneExample): Promise<void> {
  const file = lanesPath(tasksDir);
  await mkdir(join(file, ".."), { recursive: true });
  await appendFile(file, `${JSON.stringify({ ...example, intent: boundedIntent(example.intent) })}\n`, "utf8");
}

/** The intent on one line of the file: trimmed, and cut at the limit with a marked tail. */
function boundedIntent(intent: string): string {
  const trimmed = intent.trim();
  const points = Array.from(trimmed);
  return points.length <= LANE_INTENT_LIMIT ? trimmed : `${points.slice(0, LANE_INTENT_LIMIT).join("")}…`;
}

/**
 * All examples, oldest first; a missing file reads as empty and a corrupt line
 * is skipped. The deferred classifier reads the log through this, and the
 * tests hold the format here while nothing prints the file.
 */
export async function readLaneExamples(tasksDir: string): Promise<LaneExample[]> {
  let raw: string;
  try {
    raw = await readFile(lanesPath(tasksDir), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const records: LaneExample[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (line.trim().length === 0) continue;
    let record: LaneExample | null = null;
    try {
      const parsed = JSON.parse(line) as Partial<LaneExample>;
      if (isLaneExample(parsed)) record = parsed;
    } catch {
      // A corrupt line is skipped: the file is evidence, not state.
    }
    if (record !== null) records.push(record);
  }
  return records;
}

function isLaneExample(value: Partial<LaneExample>): value is LaneExample {
  return isLane(value.lane)
    && typeof value.type === "string" && Object.hasOwn(TEMPLATES, value.type)
    && typeof value.id === "string" && typeof value.at === "string"
    && typeof value.title === "string" && typeof value.intent === "string"
    && typeof value.criteria === "number";
}

function isLane(value: unknown): value is ManagementLane {
  return typeof value === "string" && (LANES as readonly string[]).includes(value);
}
