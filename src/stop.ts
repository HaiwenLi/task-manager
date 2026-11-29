import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { renameWithRetry } from "./replace.js";
import { controlDir } from "./watch-lock.js";

/** A signal the operator sends the controller's process. `SIGBREAK` is Windows' Ctrl-Break. */
export type StopSignal = "SIGINT" | "SIGTERM" | "SIGBREAK";

/** How an interrupt reached the controller: a request on the board, or a signal. */
export type StopSource = "file" | StopSignal;

/** The graceful drain request `taskctl stop` has always written. */
export const stopRequestPath = (tasksDir: string): string => join(controlDir(tasksDir), "stop.requested");

/** The interrupt request beside it, written by `stop --now` and by a signal. */
export const stopNowRequestPath = (tasksDir: string): string => join(controlDir(tasksDir), "stop-now.requested");

/** How often a controller holding an attempt looks at the board for an interrupt request. */
export const STOP_POLL_MS = 250;

/** The per-task interrupt request `stop --now --task <id>` writes; it stops one attempt, not the board. */
export const taskStopNowPath = (tasksDir: string, id: string): string => join(controlDir(tasksDir), `stop-now.${id}.requested`);

/** Write the interrupt request for one task and nothing else: no graceful request, no board request. */
export async function requestTaskStop(tasksDir: string, id: string, at: Date = new Date()): Promise<string> {
  await mkdir(controlDir(tasksDir), { recursive: true });
  const path = taskStopNowPath(tasksDir, id);
  await writeFile(path, `${at.toISOString()}\n`, "utf8");
  return path;
}

/** Content of the per-task interrupt request, or null when there is none. */
export async function readTaskStopNow(tasksDir: string, id: string): Promise<string | null> {
  try {
    return await readFile(taskStopNowPath(tasksDir, id), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Drop a per-task request the controller has acted on, so the next attempt is not haunted by it. */
export async function clearTaskStop(tasksDir: string, id: string): Promise<void> {
  await rm(taskStopNowPath(tasksDir, id), { force: true });
}

/**
 * Write a stop request. `now` writes the graceful request first, then the
 * interrupt request — a crash between the two leaves a graceful request, never
 * an interrupt without one — and returns the interrupt request's path. A plain
 * stop writes the graceful request only, never touching an existing interrupt,
 * and returns that request's path.
 */
export async function requestStop(
  tasksDir: string,
  mode: "graceful" | "now",
  at: Date = new Date(),
): Promise<string> {
  await mkdir(controlDir(tasksDir), { recursive: true });
  const content = `${at.toISOString()}\n`;
  const path = stopRequestPath(tasksDir);
  await writeFile(path, content, "utf8");
  if (mode === "graceful") return path;
  const nowPath = stopNowRequestPath(tasksDir);
  const temporary = `${nowPath}.tmp`;
  await writeFile(temporary, content, "utf8");
  await renameWithRetry(temporary, nowPath);
  return nowPath;
}

/** Content of the interrupt request, or null when there is none. */
export async function readStopNowRequest(tasksDir: string): Promise<string | null> {
  try {
    return await readFile(stopNowRequestPath(tasksDir), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** One attempt's view of `stop --now --task <id>`: a request that arrived during this attempt. */
export type TaskStopNow = {
  /** Settles once the request has been observed. Never rejects. */
  readonly observed: Promise<StopSource>;
  isRequested(): boolean;
  /** The attempt is about to run: watch until the returned function is called. */
  hold(): () => void;
  close(): Promise<void>;
};

/** One controller's view of the operator's interrupt. */
export type StopNow = {
  /** Settles once an interrupt has been observed. Never rejects. */
  readonly observed: Promise<StopSource>;
  isRequested(): boolean;
  source(): StopSource | undefined;
  /** One look at the board: did an interrupt arrive since this controller started, or since the last look? */
  check(): Promise<boolean>;
  /** An attempt is about to run: watch for an interrupt until the returned function is called. */
  hold(): () => void;
  /** A per-task interrupt source for one attempt; absent on sources that cannot serve one. */
  task?(taskId: string): Promise<TaskStopNow>;
};

/** Where SIGINT and SIGTERM come from; tests fire one by hand. */
export type SignalSource = { subscribe(listener: (signal: StopSignal) => void): () => void };

export type StopNowOptions = {
  /** Production uses {@link processSignalSource}; tests fire a manual source. */
  signals?: SignalSource;
  /** How often `hold` polls the board; production uses {@link STOP_POLL_MS}. */
  pollMs?: number;
  /** Called for every signal, first or repeated; its promise is awaited by `close()`. */
  onSignal?: (signal: StopSignal) => Promise<void> | void;
};

/**
 * Subscribe to the real process's signals: SIGINT and SIGTERM everywhere, and
 * SIGBREAK on Windows, where Ctrl-Break is the native interrupt and a SIGTERM
 * handler never fires. One listener per signal; the returned function removes
 * exactly the signals this platform subscribed.
 */
export function processSignalSource(platform: NodeJS.Platform = process.platform): SignalSource {
  const signals: StopSignal[] = platform === "win32" ? ["SIGINT", "SIGTERM", "SIGBREAK"] : ["SIGINT", "SIGTERM"];
  return {
    subscribe(listener) {
      for (const signal of signals) process.on(signal, listener);
      return () => {
        for (const signal of signals) process.off(signal, listener);
      };
    },
  };
}

/**
 * The interrupt source one run or watch controller holds. A request on the
 * board counts for this controller only when a file is there and its content
 * differs from what was already there when the controller started: that makes
 * a request older than the controller invisible without comparing clocks, and
 * a request `watch --resume` clears a moment after the start no request at
 * all. A signal counts at once and writes no file.
 */
export async function createStopNow(
  tasksDir: string,
  options: StopNowOptions = {},
): Promise<StopNow & { close(): Promise<void> }> {
  // The request, if any, that already existed when this controller started.
  // A read that fails here is no request either.
  const baseline = await readStopNowRequest(tasksDir).catch(() => null);
  const state = interruptState();
  const look = watchedRequest(() => readStopNowRequest(tasksDir), baseline, state.signal);
  const kept: Array<Promise<unknown>> = [];
  const poll = watchers(() => { void look(); }, options.pollMs ?? STOP_POLL_MS);
  const hold = poll.hold;
  const unsubscribe = options.signals?.subscribe((sig) => {
    kept.push(Promise.resolve(options.onSignal?.(sig)));
    state.signal(sig);
  });
  const close = async (): Promise<void> => {
    // Every later `hold()` must be inert: `close()` is the last clear there is.
    poll.stop();
    unsubscribe?.();
    await Promise.all(kept);
  };
  return {
    observed: state.observed,
    isRequested: state.isRequested,
    source: state.source,
    check: async () => {
      await look();
      return state.isRequested();
    },
    hold,
    task: (taskId: string) => createTaskStopNow(tasksDir, taskId, options.pollMs === undefined ? {} : { pollMs: options.pollMs }),
    close,
  };
}

/**
 * The per-task interrupt one attempt holds. A request older than the attempt is
 * its baseline and counts for nothing: the operator's request is only for work
 * that is running when it is written.
 */
export async function createTaskStopNow(
  tasksDir: string,
  taskId: string,
  options: { pollMs?: number } = {},
): Promise<TaskStopNow> {
  const baseline = await readTaskStopNow(tasksDir, taskId).catch(() => null);
  const state = interruptState();
  const look = watchedRequest(() => readTaskStopNow(tasksDir, taskId), baseline, state.signal);
  const poll = watchers(() => { void look(); }, options.pollMs ?? STOP_POLL_MS);
  return {
    observed: state.observed,
    isRequested: state.isRequested,
    hold: poll.hold,
    close: async () => poll.stop(),
  };
}

/**
 * The settle-once interrupt state both watchers share: the first source wins,
 * and a later one neither replaces it nor settles `observed` again.
 */
function interruptState(): {
  observed: Promise<StopSource>;
  signal(from: StopSource): void;
  isRequested(): boolean;
  source(): StopSource | undefined;
} {
  let source: StopSource | undefined;
  let settle!: (value: StopSource) => void;
  const observed = new Promise<StopSource>((resolve) => { settle = resolve; });
  return {
    observed,
    signal: (from) => {
      if (source !== undefined) return;
      source = from;
      settle(from);
    },
    isRequested: () => source !== undefined,
    source: () => source,
  };
}

/**
 * One look at one request file. A read that fails counts as the baseline: it is
 * never evidence of a request. A removed request is no request — `watch
 * --resume` clears the file a moment after the controller started, and that
 * must not read as a stop.
 */
function watchedRequest(
  read: () => Promise<string | null>,
  baseline: string | null,
  signal: (from: StopSource) => void,
): () => Promise<void> {
  return async () => {
    let content: string | null;
    try {
      content = await read();
    } catch {
      content = baseline;
    }
    if (content !== null && content !== baseline) signal("file");
  };
}

/**
 * The holder/timer mechanics both watchers share: one interval while at least
 * one attempt holds it, none once every hold is released or the watcher is
 * closed. A closed watcher never starts one again.
 */
function watchers(tick: () => void, pollMs: number): { hold(): () => void; stop(): void } {
  let timer: NodeJS.Timeout | undefined;
  let holders = 0;
  let closed = false;
  return {
    hold(): () => void {
      // A closed controller is over: a poll started after `close()` would never
      // be cleared again, and nothing would stop it looking at the board.
      if (closed) return () => {};
      holders += 1;
      if (holders === 1 && timer === undefined) {
        timer = setInterval(tick, pollMs);
        timer.unref();
      }
      let released = false;
      return () => {
        // A release acts once: a second call would take the holder count
        // below zero, and that hold would then start no poll at all.
        if (released) return;
        released = true;
        holders -= 1;
        if (holders === 0) {
          clearInterval(timer);
          timer = undefined;
        }
      };
    },
    stop(): void {
      closed = true;
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
    },
  };
}
