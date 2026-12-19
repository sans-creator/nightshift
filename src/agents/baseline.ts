import { GIT_LIMITS, INSTALL_LIMITS, type RunContext } from "./context.js";
import { managerOf } from "./manager.js";
import { classifyFailure } from "./failure-class.js";
import { failureLineOf } from "./summary.js";
import { outputOf, runChecks } from "./verify.js";

const NO_OUTPUT = "(no output)";

function lineOf(output: string): string {
  return failureLineOf(output) ?? (output.trim().split("\n")[0]?.trim().slice(0, 200) || NO_OUTPUT);
}

/**
 * Runs the same verification on the base branch before any upgrade. Returns the honest reason
 * when the base is already red (a dead service, a broken lint), else undefined.
 */
export async function baselineProblem(ctx: RunContext): Promise<string | undefined> {
  const repo = ctx.config.TARGET_REPO_PATH;
  const { tools, baseBranch } = ctx;
  const switched = await tools.checkout(repo, baseBranch, GIT_LIMITS);
  if (!switched.ok) {
    throw new Error(`baseline: could not check out ${baseBranch}`);
  }
  const red = (what: string): string => `${baseBranch} is red before any upgrade: ${what}`;
  const installed = await tools.install(repo, INSTALL_LIMITS, { manager: managerOf(ctx) });
  if (!installed.ok) {
    return red(`install failed (${classifyFailure("install", installed)}): ${lineOf(outputOf(installed))}`);
  }
  const scripts = await tools.readScripts(repo);
  if (!scripts.ok) {
    return red(`could not read package.json: ${scripts.message}`);
  }
  const check = await runChecks(ctx, scripts.scripts);
  return check.ok ? undefined : red(lineOf(check.output));
}
