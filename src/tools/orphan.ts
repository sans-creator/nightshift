import { readFileSync } from "node:fs";

export const TERM_WAIT_MS = 10_000;
const POLL_MS = 200;

export interface ChildRef {
  pid: number;
  /** Field 22 of /proc/<pid>/stat: clock ticks after boot, unique enough to tell a reused pid apart. */
  startTime: string;
}

export interface ProcessProbe {
  /** Start time of a live (non-zombie) process; undefined when it is gone. */
  startTime(pid: number): string | undefined;
  cmdline(pid: number): string | undefined;
  signalGroup(pid: number, signal: "SIGTERM" | "SIGKILL"): void;
  sleep(ms: number): Promise<void>;
}

/** Parses /proc/<pid>/stat; the comm field may contain spaces and parentheses, so cut at the last ")". */
export function parseStat(stat: string): { state: string; startTime: string } | undefined {
  const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const [state, , , , , , , , , , , , , , , , , , , startTime] = rest;
  return state === undefined || startTime === undefined ? undefined : { state, startTime };
}

function readOrUndefined(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

export function readStartTime(pid: number): string | undefined {
  const text = readOrUndefined(`/proc/${pid}/stat`);
  const parsed = text === undefined ? undefined : parseStat(text);
  return parsed === undefined || parsed.state === "Z" ? undefined : parsed.startTime;
}

export const realProbe: ProcessProbe = {
  startTime: readStartTime,
  cmdline: (pid) => readOrUndefined(`/proc/${pid}/cmdline`)?.replaceAll("\0", " "),
  signalGroup(pid, signal) {
    try {
      process.kill(-pid, signal);
    } catch {
      // already gone
    }
  },
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export type OrphanOutcome =
  | { action: "gone" }
  | { action: "skipped"; reason: string }
  | { action: "killed" };

async function waitForExit(child: ChildRef, probe: ProcessProbe, waitMs: number): Promise<boolean> {
  for (let waited = 0; waited < waitMs; waited += POLL_MS) {
    if (probe.startTime(child.pid) !== child.startTime) {
      return true;
    }
    await probe.sleep(POLL_MS);
  }
  return probe.startTime(child.pid) !== child.startTime;
}

/**
 * Kills a Tirion child left behind by a crashed parent, but only when the pid is alive, its start
 * time matches the recorded one AND its command line carries our session id.
 */
export async function reapOrphan(child: ChildRef, sessionId: string, probe: ProcessProbe = realProbe, waitMs = TERM_WAIT_MS): Promise<OrphanOutcome> {
  const start = probe.startTime(child.pid);
  if (start === undefined) {
    return { action: "gone" };
  }
  if (start !== child.startTime) {
    return { action: "skipped", reason: `pid ${child.pid} was reused (start time differs)` };
  }
  if (!probe.cmdline(child.pid)?.includes(sessionId)) {
    return { action: "skipped", reason: `pid ${child.pid} does not carry session id ${sessionId}` };
  }
  probe.signalGroup(child.pid, "SIGTERM");
  if (!(await waitForExit(child, probe, waitMs))) {
    probe.signalGroup(child.pid, "SIGKILL");
    await waitForExit(child, probe, waitMs);
  }
  return { action: "killed" };
}
