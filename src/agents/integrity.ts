import type { Item } from "../state/state.js";
import { LOCKFILE_OF, isLockfile } from "../tools/lockfile.js";
import { GIT_LIMITS, INSTALL_LIMITS, type RunContext } from "./context.js";
import { managerOf } from "./manager.js";
import { outputOf } from "./verify.js";

const PREFIX = "Lockfile integrity check failed: ";

/** The upgrade must still be what the lockfile resolves, or a fix or review reverted it. */
async function revertedReason(ctx: RunContext, item: Item): Promise<string | undefined> {
  const repo = ctx.config.TARGET_REPO_PATH;
  const manager = managerOf(ctx);
  const pinned = await ctx.tools.readPinned(repo);
  const spec = pinned.ok ? pinned.versions[item.pkg] : undefined;
  if (manager === undefined || spec === undefined) {
    return undefined; // not declared any more: removed or replaced on purpose, handled by the dead-dependency rule
  }
  const locked = await ctx.tools.readLocked(repo, manager, pinned.ok ? pinned.versions : {});
  const got = locked.ok ? locked.versions[item.pkg] : undefined;
  if (got === undefined || got === item.to) {
    return undefined;
  }
  return `the upgrade of ${item.pkg} to ${item.to} was reverted: package.json says ${spec} and the lockfile resolves ${got}.`;
}

/**
 * Before any commit: only the run's own lockfile may have changed, something must have changed,
 * the upgrade must still be in place, and the lockfile must satisfy package.json (what CI's
 * `npm ci` checks). Returns the honest reason to give the item up, else undefined.
 */
export async function commitProblem(ctx: RunContext, item: Item): Promise<string | undefined> {
  const repo = ctx.config.TARGET_REPO_PATH;
  const manager = managerOf(ctx);
  const changed = await ctx.tools.changedFiles(repo, GIT_LIMITS);
  if (!changed.ok) {
    return `${PREFIX}could not read git status: ${outputOf(changed).slice(-300)}`;
  }
  if (changed.files.length === 0) {
    return `Nothing to commit for ${item.pkg} ${item.from} -> ${item.to}: the working tree has no changes, so the bump itself vanished.`;
  }
  const expected = manager === undefined ? undefined : LOCKFILE_OF[manager];
  const stray = changed.files.filter((file) => isLockfile(file) && file !== expected);
  if (stray.length > 0) {
    return `${PREFIX}${stray.join(", ")} changed or was created, but this repository's lockfile is ${expected ?? "unknown"}.`;
  }
  const reverted = await revertedReason(ctx, item);
  if (reverted !== undefined) {
    return `${PREFIX}${reverted}`;
  }
  const synced = await ctx.tools.verifyLockfile(repo, INSTALL_LIMITS, manager);
  return synced.ok ? undefined : `${PREFIX}the lockfile does not satisfy package.json: ${outputOf(synced).slice(-300)}`;
}
