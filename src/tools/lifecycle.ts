import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { killAllChildren, killProcessTree, liveChildPids, onChildrenChanged } from "./exec.js";
import { readStartTime } from "./orphan.js";

export const LOCK_FILE_NAME = "nightshift.lock";
/** Owner-only, like everything in data/ (a new lock file; the startup pass tightens an old one). */
const LOCK_FILE_MODE = 0o600;
const DATA_DIR_MODE = 0o700;

export type Logger = (message: string) => void;

/** /proc start time of a live pid, undefined when it is gone or the platform cannot say. */
export type StartTimeOf = (pid: number) => string | undefined;

const pidSchema = z.number().int().positive();
/** A bare pid (older locks, or no /proc), or a pid with its start time so a reused pid is told apart. */
const childSchema = z.union([pidSchema, z.object({ pid: pidSchema, startTime: z.string().min(1) })]);
const lockSchema = z.object({
  pid: pidSchema,
  startTime: z.string().min(1).optional(),
  children: z.array(childSchema),
});
type LockContent = z.infer<typeof lockSchema>;
type ChildEntry = z.infer<typeof childSchema>;

export type AcquireResult =
  | { ok: true; recovered: boolean; reaped: number[]; release: () => void }
  | { ok: false; reason: "already-running"; pid: number };

/** True when a process with this pid exists (EPERM means it exists but is not ours). */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
}

function readLock(path: string): LockContent | "absent" | "corrupt" {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return "absent";
  }
  try {
    const parsed = lockSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : "corrupt";
  } catch {
    return "corrupt";
  }
}

function entryOf(pid: number, startTimeOf: StartTimeOf): ChildEntry {
  const startTime = startTimeOf(pid);
  return startTime === undefined ? pid : { pid, startTime };
}

function writeLock(path: string, children: number[], startTimeOf: StartTimeOf): void {
  const startTime = startTimeOf(process.pid);
  const content: LockContent = {
    pid: process.pid,
    ...(startTime === undefined ? {} : { startTime }),
    children: children.map((pid) => entryOf(pid, startTimeOf)),
  };
  writeFileSync(path, JSON.stringify(content), { mode: LOCK_FILE_MODE });
}

/** True when the recorded child is still that very process, not a later one that reused its pid. */
function isSameProcess(entry: ChildEntry, startTimeOf: StartTimeOf): boolean {
  if (typeof entry === "number") {
    return isProcessAlive(entry);
  }
  return startTimeOf(entry.pid) === entry.startTime;
}

/** Children of a crashed run are detached and survive SIGKILL: kill any still running. */
function reapOrphans(children: readonly ChildEntry[], log: Logger, startTimeOf: StartTimeOf): number[] {
  const killed: number[] = [];
  for (const entry of children) {
    const pid = typeof entry === "number" ? entry : entry.pid;
    if (isSameProcess(entry, startTimeOf)) {
      log(`killing orphaned child process group ${pid} left by the crashed run`);
      killProcessTree(pid);
      killed.push(pid);
    }
  }
  return killed;
}

function isOtherLiveOwner(lock: LockContent, startTimeOf: StartTimeOf): boolean {
  if (lock.pid === process.pid || !isProcessAlive(lock.pid)) {
    return false;
  }
  // A different start time means the owner died and its pid was reused (e.g. after a reboot).
  const now = lock.startTime === undefined ? undefined : startTimeOf(lock.pid);
  return now === undefined || now === lock.startTime;
}

/**
 * Claims the run lock in `dataDir`. A lock naming a dead process means the previous
 * run crashed (e.g. SIGKILL): it is logged, its orphaned children are killed, and the
 * lock is taken over. A lock naming a live process is refused. Pids are matched with their
 * start times, so a pid reused since the crash is never killed or mistaken for the owner.
 */
export function acquireRunLock(dataDir: string, log: Logger, startTimeOf: StartTimeOf = readStartTime): AcquireResult {
  mkdirSync(dataDir, { recursive: true, mode: DATA_DIR_MODE });
  const path = join(dataDir, LOCK_FILE_NAME);
  const previous = readLock(path);
  let reaped: number[] = [];
  if (typeof previous === "object") {
    if (isOtherLiveOwner(previous, startTimeOf)) {
      return { ok: false, reason: "already-running", pid: previous.pid };
    }
    log(`previous run (pid ${previous.pid}) is gone; treating it as crashed and recovering`);
    reaped = reapOrphans(previous.children, log, startTimeOf);
  } else if (previous === "corrupt") {
    log("unreadable run lock found; treating the previous run as crashed");
  }
  writeLock(path, liveChildPids(), startTimeOf);
  const stop = onChildrenChanged((children) => writeLock(path, children, startTimeOf));
  return {
    ok: true,
    recovered: previous !== "absent",
    reaped,
    release: () => {
      stop();
      rmSync(path, { force: true });
    },
  };
}

const SIGNAL_EXIT_CODES: ReadonlyArray<readonly [NodeJS.Signals, number]> = [
  ["SIGINT", 130],
  ["SIGTERM", 143],
];

export interface SignalOptions {
  /** Runs after children are killed, before exit (e.g. the lock's release). */
  beforeExit?: () => void;
  exit?: (code: number) => void;
}

/** Kills the child process trees on SIGINT/SIGTERM, then exits. Returns an uninstall function. */
export function installSignalHandlers(options: SignalOptions = {}): () => void {
  const { beforeExit, exit = (code: number) => process.exit(code) } = options;
  const installed = SIGNAL_EXIT_CODES.map(([signal, code]) => {
    const handler = (): void => {
      killAllChildren();
      beforeExit?.();
      exit(code);
    };
    process.on(signal, handler);
    return [signal, handler] as const;
  });
  return () => {
    for (const [signal, handler] of installed) {
      process.off(signal, handler);
    }
  };
}
