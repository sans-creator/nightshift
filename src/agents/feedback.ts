import type { Item } from "../state/state.js";
import { describeFinding, type Finding } from "../tools/sonar.js";
import { buildSonarPrompt, sessionIdFor } from "../tools/tirion.js";
import { GIT_LIMITS, findItem, itemFields, sessionScope, type RunContext } from "./context.js";
import { describeFailure } from "./failure-class.js";
import { report } from "./reporter.js";
import { callTirion, changedNow, pruneUnused, reportTests, snapshot, tirionBlocked, touchedTests } from "./upgrader.js";
import { commitProblem } from "./integrity.js";
import { outputOf, runChecks } from "./verify.js";

/** Why Tirion may not be asked again, as a suffix for the skip reason; undefined when it may. */
export function feedbackBlocked(ctx: RunContext, item: Item): string | undefined {
  const used = item.tirionCallsUsed;
  if (used >= ctx.config.MAX_TIRION_ATTEMPTS_PER_PKG) {
    return ` after ${used} Tirion attempt${used === 1 ? "" : "s"}`;
  }
  const blocked = tirionBlocked(ctx);
  return blocked === undefined ? undefined : `. ${blocked}`;
}

/** What Tirion left behind, checked like a first repair; a reason when it must be given up. */
async function verifyRepair(ctx: RunContext, item: Item, scripts: readonly string[], attempt: number, filesBefore: string[]): Promise<string | undefined> {
  const tampered = await touchedTests(ctx, filesBefore);
  if (tampered !== undefined) {
    return tampered;
  }
  const check = await runChecks(ctx, scripts);
  await reportTests(ctx, item, check, attempt);
  if (!check.ok) {
    return describeFailure(check.failure, item, `After fixing Sonar findings. ${check.output.slice(-300)}`);
  }
  const pruned = await pruneUnused(ctx, item, scripts);
  if (pruned !== undefined) {
    return pruned;
  }
  const unsafe = await commitProblem(ctx, item);
  if (unsafe !== undefined) {
    return unsafe;
  }
  const committed = await ctx.tools.commitAll(
    ctx.config.TARGET_REPO_PATH,
    `fix: address Sonar findings after bumping ${item.pkg}`,
    GIT_LIMITS,
  );
  return committed.ok ? undefined : `Could not commit the Sonar fixes for ${item.pkg}: ${outputOf(committed).slice(-500)}`;
}

/**
 * Resumes the package's Tirion session with the new Sonar findings and re-verifies the result.
 * Returns undefined when the candidate is ready to be scanned again, else why it was given up.
 */
export async function feedbackRound(
  ctx: RunContext,
  item: Item,
  findings: readonly Finding[],
  scripts: readonly string[],
): Promise<string | undefined> {
  const fresh = findItem(ctx, item.pkg) ?? item;
  const attempt = fresh.tirionCallsUsed + 1;
  const issueKeys = findings.map((finding) => finding.key);
  const sessionId = sessionIdFor(sessionScope(ctx), item.pkg, item.from, item.to);
  await report(ctx, "gatekeeper", "sonar_feedback_started", { ...itemFields(item), attempt, sessionId, issueKeys });
  const filesBefore = await changedNow(ctx);
  const before = await snapshot(ctx);
  const prompt = buildSonarPrompt({ ...itemFields(item), findings: findings.map(describeFinding) });
  const result = await callTirion(ctx, fresh, "", attempt, prompt);
  if (!result.ok) {
    return `Tirion could not fix the Sonar findings (${result.reason}): ${result.message}`;
  }
  const after = await snapshot(ctx);
  if (before !== undefined && before === after) {
    const explanation = result.finalText.trim().slice(0, 300) || "(no explanation given)";
    return `Tirion examined the Sonar findings and made no changes: ${explanation}`;
  }
  const problem = await verifyRepair(ctx, item, scripts, attempt, filesBefore);
  if (problem !== undefined) {
    return problem;
  }
  await report(ctx, "gatekeeper", "sonar_feedback_done", {
    ...itemFields(item),
    attempt,
    sessionId: result.sessionId,
    issueKeys,
    costUsd: result.estimatedUsd,
    durationMs: result.durationMs,
    message: result.finalText.slice(0, 1000) || "(no summary)",
  });
  return undefined;
}
