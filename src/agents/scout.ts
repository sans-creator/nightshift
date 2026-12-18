import { saveState, withQueue, type QueueItem } from "../state/state.js";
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
  const queue = buildQueue(result.packages, maxItems);
  ctx.holder.state = withQueue(ctx.holder.state, queue);
  await saveState(ctx.holder.state, ctx.dataDir);
  await report(ctx, "scout", "queue_built", {
    count: queue.length,
    message: `${result.packages.length} outdated, ${result.unclassified.length} unclassified, ${queue.length} queued`,
  });
}
