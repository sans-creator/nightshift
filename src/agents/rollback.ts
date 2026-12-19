import { managerOf } from "./manager.js";
import { GIT_LIMITS, INSTALL_LIMITS, NETWORK_GIT_LIMITS, type RunContext } from "./context.js";

/**
 * Discards a package's work: resets the dirty worktree, returns to main, deletes the local
 * branch and the pushed one on origin, so a retry never meets a stale remote branch. Throws if any step fails, so the durable run retries instead of leaving
 * the target repository half-rolled-back.
 */
export async function rollback(ctx: RunContext, branch: string): Promise<void> {
  const repo = ctx.config.TARGET_REPO_PATH;
  const { tools } = ctx;
  const steps = [
    () => tools.resetHard(repo, "HEAD", GIT_LIMITS),
    () => tools.checkout(repo, ctx.baseBranch, GIT_LIMITS),
    () => tools.resetHard(repo, ctx.baseBranch, GIT_LIMITS),
    () => tools.cleanUntracked(repo, GIT_LIMITS),
    () => tools.deleteBranch(repo, branch, GIT_LIMITS),
    () => tools.deleteRemoteBranch(repo, branch, NETWORK_GIT_LIMITS),
  ];
  await runSteps(`rollback of ${branch}`, steps);
}

type Step = () => Promise<{ ok: true } | { ok: false; reason: string; message?: string; stderr?: string }>;

async function runSteps(label: string, steps: Step[]): Promise<void> {
  for (const step of steps) {
    const result = await step();
    if (!result.ok) {
      throw new Error(`${label} failed: ${result.message ?? result.stderr ?? result.reason}`);
    }
  }
}

/**
 * Leaves the target checked out on main with a clean tree and `npm ci` dependencies. A finished PR branch already lives on
 * origin, so its local copy is deleted. Throws on failure so the durable run retries.
 */
export async function returnToMain(ctx: RunContext, branch?: string): Promise<void> {
  const repo = ctx.config.TARGET_REPO_PATH;
  const { tools } = ctx;
  const steps: Step[] = [
    () => tools.resetHard(repo, "HEAD", GIT_LIMITS),
    () => tools.checkout(repo, ctx.baseBranch, GIT_LIMITS),
    () => tools.resetHard(repo, ctx.baseBranch, GIT_LIMITS),
    () => tools.cleanUntracked(repo, GIT_LIMITS),
    ...(branch === undefined ? [] : [() => tools.deleteBranch(repo, branch, GIT_LIMITS)]),
    // node_modules must match main's lockfile again, not the candidate's.
    () => tools.install(repo, INSTALL_LIMITS, { manager: managerOf(ctx) }),
  ];
  await runSteps("returning the target to main", steps);
}
