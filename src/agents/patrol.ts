import { readEvents } from "../state/events.js";
import { appendQueue, setPatrol } from "../state/state.js";
import { NPM_LIMITS, sessionScope, transition, type RunContext } from "./context.js";
import { sonarJanitorJob } from "./janitor.js";
import { report } from "./reporter.js";
import { buildQueue, withPinnedVersions } from "./scout.js";

export const WAIT_CHUNK_MS = 10_000;
const HOUR_MS = 3_600_000;

export interface PatrolOutcome {
  queued: number;
  message: string;
}

export interface PatrolJob {
  name: string;
  run(ctx: RunContext): Promise<PatrolOutcome>;
}

/** Packages that got a newer version since the queue was built are queued under the same rules. */
export const newerVersionsJob: PatrolJob = {
  name: "newer-versions",
  async run(ctx) {
    const result = await ctx.tools.outdated(ctx.config.TARGET_REPO_PATH, NPM_LIMITS);
    if (!result.ok) {
      return { queued: 0, message: `could not list outdated packages (${result.reason})` };
    }
    const pinned = await withPinnedVersions(ctx, result.packages);
    const known = new Set(ctx.holder.state.items.map((item) => `${item.pkg}@${item.to}`));
    const fresh = pinned.packages.filter((pkg) => !known.has(`${pkg.name}@${pkg.latest}`));
    const queue = buildQueue(fresh, ctx.config.MAX_ITEMS_PER_RUN);
    if (queue.length === 0) {
      return { queued: 0, message: "no newer versions" };
    }
    await transition(ctx, (state) => ({ ok: true, state: appendQueue(state, queue) }));
    return { queued: queue.length, message: `queued ${queue.map((entry) => `${entry.pkg} ${entry.from} -> ${entry.to}`).join(", ")}` };
  },
};

/** The cycle is a list of jobs; later tasks add to it. */
export const PATROL_JOBS: readonly PatrolJob[] = [newerVersionsJob, sonarJanitorJob];

/** Runs every job and records what the cycle did in state, so a replayed step still knows. */
export async function runPatrolJobs(ctx: RunContext, cycle: number, jobs: readonly PatrolJob[] = PATROL_JOBS): Promise<PatrolOutcome> {
  const outcomes: Array<{ name: string; outcome: PatrolOutcome }> = [];
  for (const job of jobs) {
    outcomes.push({ name: job.name, outcome: await job.run(ctx) });
  }
  const queued = outcomes.reduce((sum, entry) => sum + entry.outcome.queued, 0);
  const message = outcomes.map((entry) => `${entry.name}: ${entry.outcome.message}`).join("; ");
  await transition(ctx, (state) => setPatrol(state, { ...(state.patrol ?? { done: 0 }), last: { cycle, queued, message } }));
  return { queued, message };
}

/** The night ends at its persisted start plus the window, so a resume keeps the original end. */
export function nightEnd(ctx: RunContext): number {
  return Date.parse(ctx.holder.state.startedAt) + ctx.config.NIGHT_WINDOW_HOURS * HOUR_MS;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Sleeps in short chunks (heartbeats and signals stay responsive) until the target time. */
export async function waitUntil(ctx: RunContext, targetMs: number): Promise<void> {
  const sleep = ctx.sleep ?? defaultSleep;
  for (;;) {
    const left = targetMs - ctx.now().getTime();
    if (left <= 0) {
      return;
    }
    await sleep(Math.min(left, WAIT_CHUNK_MS));
  }
}

/** Execution id of a patrol cycle's kickoff: stable, so a finished cycle replays instead of repeating. */
export function patrolExecutionId(ctx: RunContext, cycle: number): string {
  return `${sessionScope(ctx)}-patrol-${cycle}`;
}

/**
 * Runs cycles until the window ends. `nextAt` is persisted, so a resume waits for the original
 * time; a window that ends mid-wait ends the night without another cycle.
 */
export async function runPatrolWindow(ctx: RunContext, runCycle: (cycle: number) => Promise<void>): Promise<void> {
  const end = nightEnd(ctx);
  const intervalMs = ctx.config.PATROL_INTERVAL_MIN * 60_000;
  while (ctx.now().getTime() < end) {
    const patrol = ctx.holder.state.patrol ?? { done: 0 };
    const nextAt = patrol.nextAt ?? new Date(ctx.now().getTime() + intervalMs).toISOString();
    if (patrol.nextAt === undefined) {
      await transition(ctx, (state) => setPatrol(state, { ...patrol, nextAt }));
    }
    await waitUntil(ctx, Math.min(Date.parse(nextAt), end));
    if (ctx.now().getTime() >= end) {
      return;
    }
    const cycle = patrol.done + 1;
    await runCycle(cycle);
    const following = new Date(ctx.now().getTime() + intervalMs).toISOString();
    await transition(ctx, (state) => setPatrol(state, { ...(state.patrol ?? { done: 0 }), done: cycle, nextAt: following }));
  }
}

/** True when this night's log already holds the cycle event (a replayed cycle must not repeat it). */
export async function cycleEventSeen(ctx: RunContext, type: "patrol_cycle_started" | "patrol_cycle_done", cycle: number): Promise<boolean> {
  const { events } = await readEvents(ctx.eventsPath);
  return events.some((event) => event.type === type && event.cycle === cycle && event.runId === ctx.runId && Date.parse(event.ts) >= Date.parse(ctx.holder.state.startedAt));
}

export async function reportCycle(ctx: RunContext, type: "patrol_cycle_started" | "patrol_cycle_done", cycle: number, extra: Record<string, unknown> = {}): Promise<void> {
  if (!(await cycleEventSeen(ctx, type, cycle))) {
    await report(ctx, "system", type, { cycle, ...extra });
  }
}

const clockUtc = (ms: number): string => `${new Date(ms).toISOString().slice(11, 19)} UTC`;

/** What a recovery with no interrupted item tells the reader. */
export function resumeMessage(ctx: RunContext): string {
  const { patrol } = ctx.holder.state;
  if (patrol?.nextAt === undefined) {
    return "Resumed after a crash; no package was interrupted.";
  }
  return `Resumed after a crash during the patrol wait: next cycle ${patrol.done + 1} at ${clockUtc(Date.parse(patrol.nextAt))}, window ends ${clockUtc(nightEnd(ctx))}`;
}
