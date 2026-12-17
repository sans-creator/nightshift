import { BASE_BRANCH, GIT_LIMITS, NETWORK_GIT_LIMITS, type RunContext } from "./context.js";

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
    () => tools.checkout(repo, BASE_BRANCH, GIT_LIMITS),
    () => tools.resetHard(repo, BASE_BRANCH, GIT_LIMITS),
    () => tools.deleteBranch(repo, branch, GIT_LIMITS),
    () => tools.deleteRemoteBranch(repo, branch, NETWORK_GIT_LIMITS),
  ];
  for (const step of steps) {
    const result = await step();
    if (!result.ok) {
      const detail = "message" in result ? result.message : result.stderr;
      throw new Error(`rollback of ${branch} failed: ${detail}`);
    }
  }
}
