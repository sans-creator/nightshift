import { saveState, setBaselineFailed, skipItem, withQueue, type QueueItem, type RunState } from "../state/state.js";
import { classifyBump, type Bump, type OutdatedPackage } from "../tools/npm.js";
import { ensureManager, managerOf } from "./manager.js";
import { baselineProblem } from "./baseline.js";
import { NPM_LIMITS, transition, type RunContext } from "./context.js";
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
  await ensureManager(ctx);
  if (ctx.holder.state.items.length > 0 || ctx.holder.state.baselineFailed !== undefined) {
    return;
  }
  const problem = await baselineProblem(ctx);
  if (problem !== undefined) {
    const failed = { branch: ctx.baseBranch, reason: problem, at: ctx.now().toISOString() };
    await transition(ctx, (state) => setBaselineFailed(state, failed));
    await report(ctx, "scout", "baseline_failed", { branch: ctx.baseBranch, message: problem });
    return;
  }
  const result = await ctx.tools.outdated(ctx.config.TARGET_REPO_PATH, NPM_LIMITS);
  if (!result.ok) {
    throw new Error(`scout: could not list outdated packages (${result.reason})`);
  }
  const pinned = await withPinnedVersions(ctx, result.packages);
  const queue = buildQueue(pinned.packages, Number.MAX_SAFE_INTEGER);
  ctx.holder.state = skipBeyondCap(withQueue(ctx.holder.state, queue), maxItems, ctx.now());
  await saveState(ctx.holder.state, ctx.dataDir);
  await report(ctx, "scout", "queue_built", {
    count: Math.min(queue.length, maxItems),
    message: `${result.packages.length} outdated, ${result.unclassified.length + pinned.notOlder.length} unclassified, ${Math.min(queue.length, maxItems)} queued, ${Math.max(queue.length - maxItems, 0)} over the cap`,
  });
  for (const warning of pinned.warnings) {
    await report(ctx, "scout", "warning", warning);
  }
  for (const entry of pinned.notOlder) {
    await report(ctx, "scout", "package_unclassified", entry);
  }
  for (const entry of result.unclassified) {
    await report(ctx, "scout", "package_unclassified", {
      pkg: entry.name,
      message: `${entry.reason} (current ${entry.current ?? "unknown"}, latest ${entry.latest ?? "unknown"})`,
    });
  }
}

interface Pinned {
  packages: OutdatedPackage[];
  warnings: Array<{ pkg: string; message: string }>;
  /** Pinned version is not older than latest: nothing to upgrade, but recorded. */
  notOlder: Array<{ pkg: string; message: string }>;
}

/**
 * "from" is the version the lockfile resolves, not what node_modules holds (a stale node_modules
 * once made cors look up to date). A node_modules that disagrees with the lockfile is only a warning.
 */
export async function withPinnedVersions(ctx: RunContext, packages: readonly OutdatedPackage[]): Promise<Pinned> {
  const repo = ctx.config.TARGET_REPO_PATH;
  const manager = managerOf(ctx);
  const specs = await ctx.tools.readPinned(repo);
  const read = manager === undefined ? undefined : await ctx.tools.readLocked(repo, manager, specs.ok ? specs.versions : {});
  const locked = read?.ok ? read.versions : {};
  const out: Pinned = { packages: [], warnings: [], notOlder: [] };
  for (const pkg of packages) {
    const from = locked[pkg.name];
    if (from === undefined || from === pkg.current) {
      out.packages.push(pkg);
      continue;
    }
    out.warnings.push({ pkg: pkg.name, message: `node_modules has ${pkg.current} but the lockfile resolves ${from}; using ${from}` });
    const bump = classifyBump(from, pkg.latest);
    if (bump === undefined) {
      out.notOlder.push({ pkg: pkg.name, message: `not-newer (locked ${from}, latest ${pkg.latest})` });
    } else {
      out.packages.push({ ...pkg, current: from, bump });
    }
  }
  return out;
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
