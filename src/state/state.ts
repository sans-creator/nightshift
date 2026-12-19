import { open, readFile, rename, mkdir } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";

export const MAX_RESTART_ATTEMPTS = 2;
export const DEFAULT_DATA_DIR = "data";
export const STATE_FILE_NAME = "state.json";

const itemSchema = z.object({
  pkg: z.string().min(1),
  from: z.string().min(1),
  to: z.string().min(1),
  bump: z.enum(["patch", "minor", "major"]),
  status: z.enum(["pending", "in_progress", "done", "skipped", "failed"]),
  attempts: z.number().int().nonnegative(),
  restartAttempts: z.number().int().nonnegative(),
  branch: z.string().optional(),
  prUrl: z.string().optional(),
  reason: z.string().optional(),
  startedAt: z.string().optional(),
  finishedAt: z.string().optional(),
  tirionSessionId: z.string().optional(),
  tirionCallsUsed: z.number().int().nonnegative(),
  /** The live Tirion child (pid + /proc start time), so a restart can find an orphan. */
  tirionChild: z.object({ pid: z.number().int().positive(), startTime: z.string().min(1) }).optional(),
});

const runStateSchema = z.object({
  runId: z.string().min(1),
  startedAt: z.string(),
  /** Random per created run, so a second run on the same date gets fresh Tirion sessions. */
  instanceId: z.string().min(1).optional(),
  /** Decided once per run from the base branch's lockfile. */
  packageManager: z.enum(["pnpm", "yarn", "npm"]).optional(),
  /** Sonar janitor use this night: Tirion calls and issues attempted (both count toward the caps). */
  janitor: z.object({ calls: z.number().int().nonnegative(), issues: z.number().int().nonnegative() }).optional(),
  /** Set when the base branch failed verification before any upgrade; the night then ends. */
  baselineFailed: z.object({ branch: z.string(), reason: z.string(), at: z.string() }).optional(),
  /** Patrol cycles finished so far and when the next one is due; survives a crash-resume. */
  patrol: z
    .object({
      done: z.number().int().nonnegative(),
      nextAt: z.string().optional(),
      last: z.object({ cycle: z.number().int().positive(), queued: z.number().int().nonnegative(), message: z.string() }).optional(),
    })
    .optional(),
  status: z.enum(["running", "finished"]),
  items: z.array(itemSchema),
});

export type Item = z.infer<typeof itemSchema>;
export type ItemStatus = Item["status"];
export type RunState = z.infer<typeof runStateSchema>;
export type QueueItem = Pick<Item, "pkg" | "from" | "to" | "bump">;

export interface TransitionError {
  ok: false;
  error: "unknown-item" | "invalid-transition" | "missing-reason";
  message: string;
}
export type Transition = { ok: true; state: RunState } | TransitionError;

// ---------- persistence ----------

export function statePath(dataDir: string = DEFAULT_DATA_DIR): string {
  return join(dataDir, STATE_FILE_NAME);
}

async function syncDirectory(dir: string): Promise<void> {
  try {
    const handle = await open(dir, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // directory fsync is unsupported on some platforms; the rename is still atomic
  }
}

/** Temp file in the same directory, fsync, rename over the target. */
export async function saveState(state: RunState, dataDir: string = DEFAULT_DATA_DIR): Promise<void> {
  await mkdir(dataDir, { recursive: true });
  const target = statePath(dataDir);
  const temp = `${target}.${process.pid}.tmp`;
  const handle = await open(temp, "w");
  try {
    await handle.writeFile(`${JSON.stringify(state, null, 2)}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temp, target);
  await syncDirectory(dataDir);
}

export async function readState(dataDir: string = DEFAULT_DATA_DIR): Promise<RunState | undefined> {
  try {
    return runStateSchema.parse(JSON.parse(await readFile(statePath(dataDir), "utf8")));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

/** Returns the saved state for this run, or creates and saves a fresh one. */
export async function loadOrCreate(
  runId: string,
  dataDir: string = DEFAULT_DATA_DIR,
  now: Date = new Date(),
): Promise<RunState> {
  const existing = await readState(dataDir);
  if (existing?.runId === runId && existing.status === "running") {
    return existing;
  }
  const instanceId = randomBytes(4).toString("hex");
  const fresh: RunState = { runId, instanceId, startedAt: now.toISOString(), status: "running", items: [] };
  await saveState(fresh, dataDir);
  return fresh;
}

export function finishRun(state: RunState): RunState {
  return { ...state, status: "finished" };
}

/** Runs a transition and persists the result before returning it. */
export async function applyAndSave(
  state: RunState,
  transition: (state: RunState) => Transition,
  dataDir: string = DEFAULT_DATA_DIR,
): Promise<Transition> {
  const result = transition(state);
  if (result.ok) {
    await saveState(result.state, dataDir);
  }
  return result;
}

// ---------- transitions (pure) ----------

function toItem(entry: QueueItem): Item {
  return { ...entry, status: "pending", attempts: 0, restartAttempts: 0, tirionCallsUsed: 0 };
}

export function withQueue(state: RunState, queue: readonly QueueItem[]): RunState {
  return { ...state, items: queue.map(toItem) };
}

/** Patrol: newer versions are appended after the existing items, which stay as they are. */
export function appendQueue(state: RunState, queue: readonly QueueItem[]): RunState {
  return { ...state, items: [...state.items, ...queue.map(toItem)] };
}

export function setBaselineFailed(state: RunState, failed: { branch: string; reason: string; at: string }): Transition {
  return { ok: true, state: { ...state, baselineFailed: failed } };
}

export function setPackageManager(state: RunState, packageManager: "pnpm" | "yarn" | "npm"): Transition {
  return { ok: true, state: { ...state, packageManager } };
}

export function addJanitorUse(state: RunState, use: { calls?: number; issues?: number }): Transition {
  const now = state.janitor ?? { calls: 0, issues: 0 };
  return { ok: true, state: { ...state, janitor: { calls: now.calls + (use.calls ?? 0), issues: now.issues + (use.issues ?? 0) } } };
}

export function setPatrol(state: RunState, patrol: NonNullable<RunState["patrol"]>): Transition {
  return { ok: true, state: { ...state, patrol } };
}

function fail(error: TransitionError["error"], message: string): TransitionError {
  return { ok: false, error, message };
}

function update(
  state: RunState,
  pkg: string,
  allowed: readonly ItemStatus[],
  change: (item: Item) => Item,
): Transition {
  // The latest item for a package: patrol may append a newer version after an older one.
  const current = state.items.findLast((candidate) => candidate.pkg === pkg);
  if (!current) {
    return fail("unknown-item", `no queue item for package "${pkg}"`);
  }
  if (!allowed.includes(current.status)) {
    return fail(
      "invalid-transition",
      `package "${pkg}" is ${current.status}; this step needs ${allowed.join(" or ")}`,
    );
  }
  const items = state.items.map((candidate) => (candidate === current ? change(current) : candidate));
  return { ok: true, state: { ...state, items } };
}

export function startItem(state: RunState, pkg: string, now: Date = new Date()): Transition {
  return update(state, pkg, ["pending"], (item) => ({
    ...item,
    status: "in_progress",
    attempts: item.attempts + 1,
    startedAt: now.toISOString(),
  }));
}

export function finishItem(
  state: RunState,
  pkg: string,
  details: { branch?: string; prUrl?: string } = {},
  now: Date = new Date(),
): Transition {
  return update(state, pkg, ["in_progress"], (item) => ({
    ...item,
    ...details,
    status: "done",
    finishedAt: now.toISOString(),
  }));
}

function closeItem(
  status: "skipped" | "failed",
  allowed: readonly ItemStatus[],
): (state: RunState, pkg: string, reason: string, now?: Date) => Transition {
  return (state, pkg, reason, now = new Date()) =>
    reason.trim() === ""
      ? fail("missing-reason", `${status} items need a human-readable reason (package "${pkg}")`)
      : update(state, pkg, allowed, (item) => ({
          ...item,
          status,
          reason: reason.trim(),
          finishedAt: now.toISOString(),
        }));
}

export const skipItem = closeItem("skipped", ["pending", "in_progress"]);
export const failItem = closeItem("failed", ["pending", "in_progress"]);

/** Call as soon as a Tirion call starts, then persist at once (see applyAndSave). */
export function recordTirionSession(state: RunState, pkg: string, sessionId: string): Transition {
  if (sessionId.trim() === "") {
    return fail("invalid-transition", "Tirion session id must not be empty");
  }
  return update(state, pkg, ["in_progress"], (item) => ({
    ...item,
    tirionSessionId: sessionId,
    tirionCallsUsed: item.tirionCallsUsed + 1,
  }));
}

export function recordTirionChild(state: RunState, pkg: string, child: { pid: number; startTime: string }): Transition {
  return update(state, pkg, ["in_progress"], (item) => ({ ...item, tirionChild: child }));
}

export function clearTirionChild(state: RunState, pkg: string): Transition {
  return update(state, pkg, ["in_progress"], (item) => {
    const rest = { ...item };
    delete rest.tirionChild;
    return rest;
  });
}

// ---------- recovery ----------

export interface RecoveredItem {
  pkg: string;
  restartAttempts: number;
  /** Present when a Tirion session can be resumed instead of starting over. */
  resumableSessionId?: string;
}

export interface RecoverySummary {
  /** 1-based position of the first unfinished item, e.g. 7 of 23. */
  position: { index: number; total: number } | undefined;
  reset: RecoveredItem[];
  failed: Array<{ pkg: string; reason: string }>;
  message: string;
}

function crashReason(item: Item): string {
  return (
    `Nightshift was interrupted ${item.restartAttempts} times while working on ${item.pkg} ` +
    `${item.from} -> ${item.to}, more than the ${MAX_RESTART_ATTEMPTS} restarts allowed. ` +
    `The package may hang or crash the machine; try the upgrade by hand.`
  );
}

function recoverItem(item: Item, now: Date): Item {
  const restartAttempts = item.restartAttempts + 1;
  if (restartAttempts > MAX_RESTART_ATTEMPTS) {
    const failed: Item = { ...item, restartAttempts, status: "failed" };
    return { ...failed, reason: crashReason(failed), finishedAt: now.toISOString() };
  }
  return { ...item, restartAttempts, status: "pending" };
}

function describe(summary: Omit<RecoverySummary, "message">): string {
  const { position, reset, failed } = summary;
  const where = position ? `Resuming from item ${position.index}/${position.total}` : "Nothing left to resume";
  const sessions = reset.filter((entry) => entry.resumableSessionId).length;
  return `${where}: ${reset.length} interrupted item(s) reset, ${sessions} with a resumable Tirion session, ${failed.length} failed after repeated crashes`;
}

/** Every in_progress item is a crash victim. Done items are never touched. */
export function recover(
  state: RunState,
  now: Date = new Date(),
): { state: RunState; summary: RecoverySummary } {
  const reset: RecoveredItem[] = [];
  const failed: Array<{ pkg: string; reason: string }> = [];
  const items = state.items.map((item) => {
    if (item.status !== "in_progress") {
      return item;
    }
    const next = recoverItem(item, now);
    if (next.status === "failed") {
      failed.push({ pkg: next.pkg, reason: next.reason ?? "" });
    } else {
      reset.push({
        pkg: next.pkg,
        restartAttempts: next.restartAttempts,
        ...(next.tirionSessionId ? { resumableSessionId: next.tirionSessionId } : {}),
      });
    }
    return next;
  });
  const firstOpen = items.findIndex((item) => item.status === "pending");
  const position = firstOpen < 0 ? undefined : { index: firstOpen + 1, total: items.length };
  const partial = { position, reset, failed };
  return {
    state: { ...state, items },
    summary: { ...partial, message: describe(partial) },
  };
}
