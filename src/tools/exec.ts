import { spawn } from "node:child_process";

export const DEFAULT_MAX_BYTES = 1_000_000;

/**
 * Nightshift's own secrets. Children (install scripts of a freshly upgraded package, the target's
 * tests, Tirion) never inherit them; a caller that needs one passes it in `env` explicitly.
 */
export const PRIVATE_ENV_NAMES: readonly string[] = ["SONAR_TOKEN", "OMEGA_STORE_KEY"];

export interface Limits {
  /** Hard wall-clock timeout; the whole process tree is killed when it elapses. */
  timeoutMs: number;
  /** Cap per captured stream (stdout and stderr each). Defaults to ~1 MB. */
  maxBytes?: number;
}

export interface RunOptions extends Limits {
  cwd: string;
  /** Extra environment variables, merged over the parent's minus PRIVATE_ENV_NAMES (e.g. a token kept off argv). */
  env?: Readonly<Record<string, string>>;
  /** Called with the child pid right after it spawns. */
  onSpawn?: (pid: number) => void;
}

export type FailReason = "nonzero-exit" | "timeout" | "spawn-failed";

interface RunBase {
  stdout: string;
  stderr: string;
  durationMs: number;
  truncated: boolean;
}

export type RunOk = { ok: true } & RunBase;
export type RunFailure = {
  ok: false;
  reason: FailReason;
  exitCode: number | null;
} & RunBase;
export type RunResult = RunOk | RunFailure;

/** Returned when a caller-supplied argument is refused before anything runs. */
export interface ArgumentFailure {
  ok: false;
  reason: "invalid-argument" | "protected-branch";
  message: string;
}

interface Outcome {
  kind: "ok" | FailReason;
  exitCode: number | null;
}

class BoundedBuffer {
  truncated = false;
  private readonly chunks: Buffer[] = [];
  private size = 0;
  private readonly limit: number;

  constructor(limit: number) {
    this.limit = limit;
  }

  push(chunk: Buffer): void {
    const room = this.limit - this.size;
    if (chunk.length > room) {
      this.truncated = true;
    }
    if (room <= 0) {
      return;
    }
    const kept = chunk.length > room ? chunk.subarray(0, room) : chunk;
    this.chunks.push(kept);
    this.size += kept.length;
  }

  text(): string {
    return Buffer.concat(this.chunks).toString("utf8");
  }
}

const liveChildren = new Set<number>();
const listeners = new Set<(pids: number[]) => void>();

/** A failing observer (say, a lock write on a full disk) must never break a run or its bookkeeping. */
function notifyChildren(): void {
  const pids = liveChildPids();
  for (const listener of listeners) {
    try {
      listener(pids);
    } catch {
      // the observer is responsible for its own errors
    }
  }
}

function trackChild(pid: number | undefined): void {
  if (pid !== undefined) {
    liveChildren.add(pid);
    notifyChildren();
  }
}

function untrackChild(pid: number | undefined): void {
  if (pid !== undefined && liveChildren.delete(pid)) {
    notifyChildren();
  }
}

/** Pids (= process group ids) of every child currently running. */
export function liveChildPids(): number[] {
  return [...liveChildren];
}

/** Subscribes to changes of the live-child set; returns an unsubscribe function. */
export function onChildrenChanged(listener: (pids: number[]) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Kills the process tree of every live child. Synchronous so it is safe in signal handlers. */
export function killAllChildren(): void {
  const pids = liveChildPids();
  for (const pid of pids) {
    killProcessTree(pid);
  }
  liveChildren.clear();
  if (pids.length > 0) {
    notifyChildren();
  }
}

export function killProcessTree(pid: number | undefined): void {
  if (pid === undefined) {
    return;
  }
  try {
    // The child leads its own process group (detached), so -pid reaches descendants.
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
}

function buildResult(
  outcome: Outcome,
  out: BoundedBuffer,
  err: BoundedBuffer,
  started: number,
): RunResult {
  const base: RunBase = {
    stdout: out.text(),
    stderr: err.text(),
    durationMs: Date.now() - started,
    truncated: out.truncated || err.truncated,
  };
  if (outcome.kind === "ok") {
    return { ok: true, ...base };
  }
  return { ok: false, reason: outcome.kind, exitCode: outcome.exitCode, ...base };
}

function notifySpawn(options: RunOptions, pid: number): void {
  try {
    options.onSpawn?.(pid);
  } catch {
    // a faulty observer must not break the run
  }
}

function childEnv(extra: Readonly<Record<string, string>> | undefined): NodeJS.ProcessEnv {
  const inherited: NodeJS.ProcessEnv = { ...process.env };
  for (const name of PRIVATE_ENV_NAMES) {
    delete inherited[name];
  }
  return { ...inherited, ...extra };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Runs `file` with `args` (no shell, no interpolation). Never rejects: every
 * expected failure is returned as data.
 */
export function runCommand(
  file: string,
  args: readonly string[],
  options: RunOptions,
): Promise<RunResult> {
  const started = Date.now();
  const { cwd, timeoutMs, env, maxBytes = DEFAULT_MAX_BYTES } = options;
  const out = new BoundedBuffer(maxBytes);
  const err = new BoundedBuffer(maxBytes);

  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    err.push(Buffer.from("timeoutMs must be a positive finite number"));
    return Promise.resolve(
      buildResult({ kind: "spawn-failed", exitCode: null }, out, err, started),
    );
  }

  return new Promise<RunResult>((resolve) => {
    let timer: NodeJS.Timeout | undefined;
    let settled = false;
    const settle = (outcome: Outcome): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(buildResult(outcome, out, err, started));
    };
    const failToSpawn = (error: unknown): void => {
      err.push(Buffer.from(errorMessage(error)));
      settle({ kind: "spawn-failed", exitCode: null });
    };

    try {
      const child = spawn(file, [...args], {
        cwd,
        env: childEnv(env),
        detached: true,
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const pid = child.pid;
      trackChild(pid);
      if (pid !== undefined) {
        notifySpawn(options, pid);
      }
      timer = setTimeout(() => {
        killProcessTree(pid);
        untrackChild(pid);
        settle({ kind: "timeout", exitCode: null });
      }, timeoutMs);
      child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
      child.on("error", (error: unknown) => {
        untrackChild(pid);
        failToSpawn(error);
      });
      child.on("close", (code: number | null) => {
        untrackChild(pid);
        settle({ kind: code === 0 ? "ok" : "nonzero-exit", exitCode: code });
      });
    } catch (error) {
      failToSpawn(error);
    }
  });
}
