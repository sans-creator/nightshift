import { saveState, skipItem, withQueue, type QueueItem, type RunState } from "../state/state.js";
import type { Bump, OutdatedPackage } from "../tools/npm.js";
import { NPM_LIMITS, type RunContext } from "./context.js";
import { report } from "./reporter.js";

const BUMP_ORDER: Record<Bump, number> = { patch: 0, minor: 1, major: 2 };

/** Patch first, then minor, then major; ties by name so the order is deterministic. */
export function buildQueue(packages: readonly OutdatedPackage[], maxItems: number): QueueItem[] {
  return [...packages]
    .sort((a, b) => BUMP_ORDER[a.bump] - BUMP_ORDER[b.bump] || a.name.localeCompare(b.name))
    .slice(0, maxItems)
    .map((pkg) => ({ pkg: pkg.name, from: pkg.current, to: pkg.latest, bump: pkg.bump }));
}

/** Builds and persists the queue once; a resumed run keeps the queue it already has. */
export async function runScout(ctx: RunContext, maxItems = ctx.config.MAX_ITEMS_PER_RUN): Promise<void> {
  const excludes = await ctx.tools.ensureLocalExcludes(ctx.config.TARGET_REPO_PATH);
  if (!excludes.ok) {
    throw new Error(`scout: could not update the target's .git/info/exclude: ${excludes.message}`);
  }
  if (ctx.holder.state.items.length > 0) {
    return;
  }
  const result = await ctx.tools.outdated(ctx.config.TARGET_REPO_PATH, NPM_LIMITS);
  if (!result.ok) {
    throw new Error(`scout: could not list outdated packages (${result.reason})`);
  }
  const queue = buildQueue(result.packages, Number.MAX_SAFE_INTEGER);
  ctx.holder.state = skipBeyondCap(withQueue(ctx.holder.state, queue), maxItems, ctx.now());
  await saveState(ctx.holder.state, ctx.dataDir);
  await report(ctx, "scout", "queue_built", {
    count: Math.min(queue.length, maxItems),
    message: `${result.packages.length} outdated, ${result.unclassified.length} unclassified, ${Math.min(queue.length, maxItems)} queued, ${Math.max(queue.length - maxItems, 0)} over the cap`,
  });
  for (const entry of result.unclassified) {
    await report(ctx, "scout", "package_unclassified", {
      pkg: entry.name,
      message: `${entry.reason} (current ${entry.current ?? "unknown"}, latest ${entry.latest ?? "unknown"})`,
    });
  }
}

/** Nothing is dropped silently: packages past MAX_ITEMS_PER_RUN stay in the state as skips with the reason. */
function skipBeyondCap(state: RunState, maxItems: number, now: Date): RunState {
  let next = state;
  for (const item of state.items.slice(maxItems)) {
    const skipped = skipItem(next, item.pkg, `Not queued tonight: over MAX_ITEMS_PER_RUN (${maxItems}).`, now);
    next = skipped.ok ? skipped.state : next;
  }
  return next;
}
