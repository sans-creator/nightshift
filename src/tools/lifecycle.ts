import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { killAllChildren, killProcessTree, liveChildPids, onChildrenChanged } from "./exec.js";

export const LOCK_FILE_NAME = "nightshift.lock";

export type Logger = (message: string) => void;

const lockSchema = z.object({
  pid: z.number().int().positive(),
  children: z.array(z.number().int().positive()),
});
type LockContent = z.infer<typeof lockSchema>;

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

function writeLock(path: string, children: number[]): void {
  const content: LockContent = { pid: process.pid, children };
  writeFileSync(path, JSON.stringify(content));
}

/** Children of a crashed run are detached and survive SIGKILL: kill any still running. */
function reapOrphans(children: number[], log: Logger): number[] {
  const killed: number[] = [];
  for (const pid of children) {
    if (isProcessAlive(pid)) {
      log(`killing orphaned child process group ${pid} left by the crashed run`);
      killProcessTree(pid);
      killed.push(pid);
    }
  }
  return killed;
}

function isOtherLiveOwner(lock: LockContent): boolean {
  return lock.pid !== process.pid && isProcessAlive(lock.pid);
}

/**
 * Claims the run lock in `dataDir`. A lock naming a dead process means the previous
 * run crashed (e.g. SIGKILL): it is logged, its orphaned children are killed, and the
 * lock is taken over. A lock naming a live process is refused.
 */
export function acquireRunLock(dataDir: string, log: Logger): AcquireResult {
  mkdirSync(dataDir, { recursive: true });
  const path = join(dataDir, LOCK_FILE_NAME);
  const previous = readLock(path);
  let reaped: number[] = [];
  if (typeof previous === "object") {
    if (isOtherLiveOwner(previous)) {
      return { ok: false, reason: "already-running", pid: previous.pid };
    }
    log(`previous run (pid ${previous.pid}) is gone; treating it as crashed and recovering`);
    reaped = reapOrphans(previous.children, log);
  } else if (previous === "corrupt") {
    log("unreadable run lock found; treating the previous run as crashed");
  }
  writeLock(path, liveChildPids());
  const stop = onChildrenChanged((children) => writeLock(path, children));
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
