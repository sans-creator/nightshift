import type { ManagedResult } from "../tools/npm.js";
import { SCRIPT_LIMITS, type RunContext } from "./context.js";
import { managerOf } from "./manager.js";
import { classifyFailure, type FailureClass } from "./failure-class.js";

export type Check =
  | { ok: true; output: string; durationMs: number }
  | { ok: false; failure: FailureClass; output: string; durationMs: number };

export type FailedCheck = Extract<Check, { ok: false }>;

export function outputOf(result: ManagedResult): string {
  if ("stdout" in result) {
    return `${result.stdout}\n${result.stderr}`.trim();
  }
  return result.message;
}

export function durationOf(result: ManagedResult): number {
  return "durationMs" in result ? result.durationMs : 0;
}

const STEPS = [
  { script: "build", phase: "build" },
  { script: "lint", phase: "lint" },
  { script: "test", phase: "test" },
] as const;

/**
 * Runs the target's build, lint and test scripts, in that order,, skipping any it does not define.
 * The first failure is classified and returned.
 */
export async function runChecks(ctx: RunContext, scripts: readonly string[]): Promise<Check> {
  const repo = ctx.config.TARGET_REPO_PATH;
  let durationMs = 0;
  for (const { script, phase } of STEPS) {
    if (!scripts.includes(script)) {
      continue;
    }
    const result = await ctx.tools.runScript(repo, script, SCRIPT_LIMITS, managerOf(ctx));
    durationMs += durationOf(result);
    if (!result.ok) {
      const failure = classifyFailure(phase, result);
      return { ok: false, failure, output: `$ ${script}\n${outputOf(result)}`, durationMs };
    }
  }
  return { ok: true, output: "", durationMs };
}
