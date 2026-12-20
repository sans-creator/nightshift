import { managerOf } from "./manager.js";
import { report } from "./reporter.js";
import { outputOf } from "./verify.js";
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
  const problem = await restoreDependencies(ctx);
  if (problem !== undefined) {
    await report(ctx, "system", "warning", { message: problem });
  }
}

/**
 * A clean install from the base branch's lockfile (the manager's frozen install), then a check that
 * the direct dependencies in node_modules are the versions the lockfile pins. A failed or rolled-back
 * install must never leak its node_modules into the next item.
 */
export async function restoreDependencies(ctx: RunContext): Promise<string | undefined> {
  const repo = ctx.config.TARGET_REPO_PATH;
  const manager = managerOf(ctx);
  const installed = await ctx.tools.install(repo, INSTALL_LIMITS, { manager });
  if (!installed.ok) {
    return `Could not restore node_modules from the ${ctx.baseBranch} lockfile: ${outputOf(installed).slice(-300)}`;
  }
  const pinned = await ctx.tools.readPinned(repo);
  if (manager === undefined || !pinned.ok) {
    return undefined;
  }
  const locked = await ctx.tools.readLocked(repo, manager, pinned.versions);
  if (!locked.ok) {
    return undefined;
  }
  const wrong = await ctx.tools.installedMismatches(repo, locked.versions, Object.keys(pinned.versions));
  return wrong.length === 0 ? undefined : `node_modules does not match the ${ctx.baseBranch} lockfile after a clean install: ${wrong.slice(0, 5).join("; ")}`;
}

type StepFailure = { ok: false; reason: string; message?: string; stderr?: string };
type Step = () => Promise<{ ok: true } | StepFailure>;

/** What went wrong: the refusal's message, git's stderr, or at least the reason (a timeout prints nothing). */
function failureDetail(result: StepFailure): string {
  const stderr = result.stderr?.trim() ?? "";
  return result.message ?? (stderr === "" ? result.reason : stderr);
}

async function runSteps(label: string, steps: Step[]): Promise<void> {
  for (const step of steps) {
    const result = await step();
    if (!result.ok) {
      throw new Error(`${label} failed: ${failureDetail(result)}`);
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
