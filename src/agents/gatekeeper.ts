import { finishItem, skipItem, type Item } from "../state/state.js";
import { judge, type Measures, type MetricDiff, type SonarFailure } from "../tools/sonar.js";
import { pullRequestBody } from "./pr-body.js";
import {
  COVERAGE_LIMITS,
  NETWORK_GIT_LIMITS,
  SCANNER_LIMITS,
  SONAR_POLL_MS,
  SONAR_WAIT_MS,
  activeItem,
  branchFor,
  itemFields,
  transition,
  type RunContext,
} from "./context.js";
import { report } from "./reporter.js";
import { returnToMain, rollback } from "./rollback.js";

/** Rolls the branch back and records why. Each reason is already the specific outcome. */
async function reject(ctx: RunContext, item: Item, reasons: string[]): Promise<void> {
  ctx.flags.ready = false;
  await rollback(ctx, branchFor(item));
  await transition(ctx, (state) => skipItem(state, item.pkg, reasons.join("; "), ctx.now()));
}

type Read = { ok: true; measures: Measures } | { ok: false; reasons: string[] };

async function measuresOf(ctx: RunContext, projectKey: string): Promise<Read> {
  const result = await ctx.tools.getMeasures(projectKey, ctx.sonar);
  if (result.ok) {
    return result;
  }
  return { ok: false, reasons: [`sonar: could not read measures of ${projectKey} (${result.reason}): ${result.message}`] };
}

interface Outcome {
  reasons: string[];
  diffs: MetricDiff[];
}

const refused = (...reasons: string[]): Outcome => ({ reasons, diffs: [] });

function waitFailure(failure: SonarFailure): Outcome {
  return refused(`sonar: ${failure.message}`);
}

/** Scans the candidate into the staging project and compares it with the baseline; [] means accepted. */
async function verdictFor(ctx: RunContext): Promise<Outcome> {
  const { tools, sonar, config } = ctx;
  const scan = await tools.scanCandidate({
    repoPath: config.TARGET_REPO_PATH,
    organization: config.SONAR_ORG,
    projectKey: config.STAGING_SONAR_PROJECT_KEY,
    token: sonar.token,
    coverageLimits: COVERAGE_LIMITS,
    scanLimits: SCANNER_LIMITS,
  });
  if (!scan.ok) {
    return refused(`sonar: ${scan.message}`);
  }
  const task = await tools.waitForCeTask(scan.taskId, { timeoutMs: SONAR_WAIT_MS, pollMs: SONAR_POLL_MS }, sonar);
  if (!task.ok) {
    return waitFailure(task);
  }
  const candidate = await measuresOf(ctx, config.STAGING_SONAR_PROJECT_KEY);
  const baseline = await measuresOf(ctx, config.TARGET_SONAR_PROJECT_KEY);
  if (!candidate.ok || !baseline.ok) {
    return refused(...(candidate.ok ? [] : candidate.reasons), ...(baseline.ok ? [] : baseline.reasons));
  }
  const { reasons, diffs } = judge(baseline.measures, candidate.measures, config.COVERAGE_TOLERANCE_PCT);
  return { reasons, diffs };
}

async function openPr(ctx: RunContext, item: Item, diffs: MetricDiff[]): Promise<void> {
  const branch = branchFor(item);
  const pr = await ctx.tools.openPullRequest(
    ctx.config.TARGET_REPO_PATH,
    {
      repoSlug: ctx.config.TARGET_REPO_SLUG,
      branch,
      title: ctx.flags.prTitle ?? `chore(deps): bump ${item.pkg} from ${item.from} to ${item.to}`,
      body: pullRequestBody(item, diffs, ctx.flags.tirionSummary, ctx.flags.prNote),
    },
    NETWORK_GIT_LIMITS,
  );
  if (!pr.ok) {
    return reject(ctx, item, [`The branch passed SonarQube but \`gh pr create\` failed (${pr.reason}).`]);
  }
  await report(ctx, "gatekeeper", "pr_opened", { ...itemFields(item), prUrl: pr.url });
  await transition(ctx, (state) => finishItem(state, item.pkg, { branch, prUrl: pr.url }, ctx.now()));
  ctx.flags.ready = false;
  await returnToMain(ctx, branch);
}

/** Scans the candidate, and only if it is accepted pushes the branch and opens a PR; else rolls back. */
export async function runGatekeeper(ctx: RunContext): Promise<void> {
  const item = activeItem(ctx);
  if (!item || item.status !== "in_progress" || !ctx.flags.ready) {
    return;
  }
  const { reasons, diffs } = await verdictFor(ctx);
  if (reasons.length > 0) {
    await report(ctx, "gatekeeper", "sonar_failed", { ...itemFields(item), message: reasons.join("; ") });
    return reject(ctx, item, reasons);
  }
  await report(ctx, "gatekeeper", "sonar_passed", itemFields(item));
  const pushed = await ctx.tools.push(ctx.config.TARGET_REPO_PATH, branchFor(item), NETWORK_GIT_LIMITS);
  if (!pushed.ok) {
    return reject(ctx, item, ["The accepted upgrade branch could not be pushed."]);
  }
  await openPr(ctx, item, diffs);
}
