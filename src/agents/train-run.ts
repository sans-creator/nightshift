import { readEvents } from "../state/events.js";
import { saveTrain, type TrainState } from "../state/train.js";
import type { RunContext } from "./context.js";
import { nightEnd } from "./patrol.js";
import { remainingCalls, tirionBlocked } from "./upgrader.js";

/** The train being built: its durable state plus what this process read once. */
export interface TrainRun {
  train: TrainState;
  /** The target's script names (lint, test, ...). */
  scripts: string[];
  /** USD the night spent before the train's own Tirion calls. */
  spentUsd: number;
}

/** Saves the train state at once: a kill -9 after this resumes from it. */
export async function persist(ctx: RunContext, run: TrainRun, next: TrainState): Promise<void> {
  await saveTrain(next, ctx.dataDir);
  run.train = next;
}

/** What this run's events cost so far, the train's own events left out (train.json counts those). */
export async function spentBeforeTrain(ctx: RunContext): Promise<number> {
  const { events } = await readEvents(ctx.eventsPath);
  return events
    .filter((event) => event.runId === ctx.runId && !event.type.startsWith("train_"))
    .reduce((total, event) => total + (event.costUsd ?? 0), 0);
}

/** Tirion calls the train may still make: its own cap and what the night has left. */
export function trainCallsLeft(ctx: RunContext, run: TrainRun): number {
  const used = run.train.tirionCalls;
  return Math.min(ctx.config.MERGE_TRAIN_MAX_TIRION - used, remainingCalls(ctx) - used);
}

/** Why Tirion may not be asked about PR `number` (a conflict or a failing combination), else undefined. */
export function trainTirionBlocked(ctx: RunContext, run: TrainRun, number: number): string | undefined {
  if (run.train.tirionTried.includes(number)) {
    return "Tirion was already asked about this PR before a restart";
  }
  return trainBudgetBlocked(ctx, run) ?? coverageReserve(ctx, run);
}

/**
 * Combination fixes may use at most MERGE_TRAIN_MAX_TIRION - 1 calls: the last one stays for the coverage
 * tests, so a coverage-only Sonar refusal is not settled by holding back PRs. Nothing is kept once asked.
 */
function coverageReserve(ctx: RunContext, run: TrainRun): string | undefined {
  if (run.train.sonar?.coverageAsked === true) {
    return undefined;
  }
  const max = ctx.config.MERGE_TRAIN_MAX_TIRION;
  if (run.train.tirionCalls >= max - 1) {
    return `the train's last of ${max} Tirion call(s) is kept for coverage tests`;
  }
  return trainCallsLeft(ctx, run) <= 1 ? "the night's last Tirion call is kept for the train's coverage tests" : undefined;
}

/** Why the train may not make another Tirion call (its cap, the USD budget, the night's calls), else undefined. */
export function trainBudgetBlocked(ctx: RunContext, run: TrainRun): string | undefined {
  const max = ctx.config.MERGE_TRAIN_MAX_TIRION;
  if (run.train.tirionCalls >= max) {
    return `the train's ${max} Tirion call(s) are spent`;
  }
  if (run.spentUsd + run.train.costUsd >= ctx.config.RUN_BUDGET_USD) {
    return "the run's USD budget is spent";
  }
  return tirionBlocked(ctx) ?? (trainCallsLeft(ctx, run) <= 0 ? "The night's Tirion call budget is spent." : undefined);
}

/** The train stops adding PRs this long after the later of the night window's end and its own start. */
export function trainDeadline(ctx: RunContext, run: TrainRun): number {
  const from = Math.max(nightEnd(ctx), Date.parse(run.train.startedAt));
  return from + ctx.config.MERGE_TRAIN_MAX_MINUTES * 60_000;
}
