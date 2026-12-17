import { finishItem, skipItem, type Item } from "../state/state.js";
import { passes } from "../tools/sonar.js";
import {
  NETWORK_GIT_LIMITS,
  SONAR_POLL_MS,
  SONAR_WAIT_MS,
  activeItem,
  branchFor,
  itemFields,
  transition,
  type RunContext,
} from "./context.js";
import { report } from "./reporter.js";
import { rollback } from "./rollback.js";

/** Rolls the branch back and records why, in words for a reader who was asleep. */
async function reject(ctx: RunContext, item: Item, reasons: string[]): Promise<void> {
  ctx.flags.ready = false;
  await rollback(ctx, branchFor(item));
  const reason = `${item.pkg} ${item.from} -> ${item.to} was not turned into a pull request. ${reasons.join(" ")}`;
  await transition(ctx, (state) => skipItem(state, item.pkg, reason, ctx.now()));
}

async function verdictFor(ctx: RunContext, item: Item, since: Date): Promise<string[]> {
  const { tools, sonar } = ctx;
  const target = { projectKey: ctx.config.TARGET_SONAR_PROJECT_KEY, branch: branchFor(item) };
  const analysis = await tools.waitForAnalysis(
    { ...target, since, timeoutMs: SONAR_WAIT_MS, pollMs: SONAR_POLL_MS },
    sonar,
  );
  if (!analysis.ok) {
    return [`SonarQube produced no fresh analysis of the branch (${analysis.reason}): ${analysis.message}`];
  }
  const gate = await tools.qualityGate(target, sonar);
  const issues = await tools.newIssues(target, sonar);
  return passes({ gate, issues }).reasons;
}

function pullRequestBody(item: Item): string {
  return [
    `Automated upgrade of \`${item.pkg}\` from ${item.from} to ${item.to} (${item.bump}).`,
    "",
    "Tests pass and the SonarQube quality gate passed with no new vulnerabilities.",
    item.tirionSessionId ? `Tirion repaired breakage (session \`${item.tirionSessionId}\`).` : "",
  ].join("\n");
}

async function openPr(ctx: RunContext, item: Item): Promise<void> {
  const branch = branchFor(item);
  const pr = await ctx.tools.openPullRequest(
    ctx.config.TARGET_REPO_PATH,
    {
      repoSlug: ctx.config.TARGET_REPO_SLUG,
      branch,
      title: `chore(deps): bump ${item.pkg} from ${item.from} to ${item.to}`,
      body: pullRequestBody(item),
    },
    NETWORK_GIT_LIMITS,
  );
  if (!pr.ok) {
    return reject(ctx, item, [`The branch passed SonarQube but \`gh pr create\` failed (${pr.reason}).`]);
  }
  await report(ctx, "gatekeeper", "pr_opened", { ...itemFields(item), prUrl: pr.url });
  await transition(ctx, (state) => finishItem(state, item.pkg, { branch, prUrl: pr.url }, ctx.now()));
}

/** Pushes the branch, waits for a Sonar analysis newer than the push, then opens a PR or rolls back. */
export async function runGatekeeper(ctx: RunContext): Promise<void> {
  const item = activeItem(ctx);
  if (!item || item.status !== "in_progress" || !ctx.flags.ready) {
    return;
  }
  const since = ctx.now();
  const pushed = await ctx.tools.push(ctx.config.TARGET_REPO_PATH, branchFor(item), NETWORK_GIT_LIMITS);
  if (!pushed.ok) {
    return reject(ctx, item, ["The upgrade branch could not be pushed, so it was never analysed."]);
  }
  const reasons = await verdictFor(ctx, item, since);
  if (reasons.length > 0) {
    await report(ctx, "gatekeeper", "sonar_failed", { ...itemFields(item), message: reasons.join(" ") });
    return reject(ctx, item, reasons);
  }
  await report(ctx, "gatekeeper", "sonar_passed", itemFields(item));
  await openPr(ctx, item);
}
