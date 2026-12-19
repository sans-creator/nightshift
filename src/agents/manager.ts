import { setPackageManager } from "../state/state.js";
import { managerFromTracked } from "../tools/lockfile.js";
import type { PackageManager } from "../tools/npm.js";
import { GIT_LIMITS, transition, type RunContext } from "./context.js";

/** The run's package manager, as decided once from the lockfile tracked on the base branch. */
export function managerOf(ctx: Pick<RunContext, "holder">): PackageManager | undefined {
  return ctx.holder.state.packageManager;
}

/**
 * Decides the manager once per run. It reads the base branch's tracked files, never the working
 * tree, so a stray lockfile an earlier item left behind cannot change the answer.
 */
export async function ensureManager(ctx: RunContext): Promise<PackageManager | undefined> {
  const known = managerOf(ctx);
  if (known !== undefined) {
    return known;
  }
  const listed = await ctx.tools.trackedFiles(ctx.config.TARGET_REPO_PATH, ctx.baseBranch, GIT_LIMITS);
  const manager = listed.ok ? managerFromTracked(listed.files) : undefined;
  if (manager !== undefined) {
    await transition(ctx, (state) => setPackageManager(state, manager));
  }
  return manager;
}
