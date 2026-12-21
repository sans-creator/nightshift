import { finishItem, skipItem, type Item } from "../state/state.js";
import {
  describeFinding,
  judge,
  newFindings,
  type Finding,
  type Measures,
  type MetricDiff,
  type SonarFailure,
} from "../tools/sonar.js";
import { feedbackBlocked, feedbackRound } from "./feedback.js";
import { groupDone } from "./group.js";
import { managerOf } from "./manager.js";
import { pullRequestBody, securityTitlePrefix } from "./pr-body.js";
import {
  COVERAGE_LIMITS,
  NETWORK_GIT_LIMITS,
  SCANNER_LIMITS,
  SONAR_POLL_MS,
  SONAR_WAIT_MS,
  activeItem,
  branchFor,
  findItem,
  itemFields,
  securityFields,
  redact,
  transition,
  type RunContext,
} from "./context.js";
import { report } from "./reporter.js";
import { returnToMain, rollback } from "./rollback.js";

/** Rolls the branch back and records why. Each reason is already the specific outcome. */
async function reject(ctx: RunContext, item: Item, reasons: string[]): Promise<void> {
  ctx.flags.ready = false;
  await rollback(ctx, branchFor(item));
  const reason = redact(ctx, reasons.join("; "));
  await transition(ctx, (state) => skipItem(state, item.pkg, reason, ctx.now()));
}

type Read = { ok: true; measures: Measures } | { ok: false; reasons: string[] };

async function measuresOf(ctx: RunContext, projectKey: string): Promise<Read> {
  const result = await ctx.tools.getMeasures(projectKey, ctx.sonar);
  if (result.ok) {
    return result;
  }
  return { ok: false, reasons: [`sonar: could not read measures of ${projectKey} (${result.reason}): ${result.message}`] };
}

export interface Outcome {
  reasons: string[];
  diffs: MetricDiff[];
  /** True only when judge() rejected real measures, which is what Tirion can be asked to fix. */
  regression: boolean;
}

const refused = (...reasons: string[]): Outcome => ({ reasons, diffs: [], regression: false });

function waitFailure(failure: SonarFailure): Outcome {
  return refused(`sonar: ${failure.message}`);
}

/** Scans the candidate into the staging project and compares it with the baseline; no reasons means accepted. */
export async function verdictFor(ctx: RunContext): Promise<Outcome> {
  const { tools, sonar, config } = ctx;
  const scan = await tools.scanCandidate({
    repoPath: config.TARGET_REPO_PATH,
    organization: config.SONAR_ORG,
    projectKey: config.STAGING_SONAR_PROJECT_KEY,
    token: sonar.token,
    coverageLimits: COVERAGE_LIMITS,
    scanLimits: SCANNER_LIMITS,
    manager: managerOf(ctx),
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
  return { reasons, diffs, regression: reasons.length > 0 };
}

type Found = { ok: true; findings: Finding[] } | { ok: false; message: string };

/** Issues (and hotspots, if they regressed) the staging project has and the baseline lacks. */
async function findingsFor(ctx: RunContext, outcome: Outcome): Promise<Found> {
  const { tools, sonar, config } = ctx;
  const hotspots = outcome.diffs.some((diff) => diff.metric === "security_hotspots" && diff.regressed);
  const loaders = hotspots ? [tools.getIssues, tools.getHotspots] : [tools.getIssues];
  const found: Finding[] = [];
  for (const load of loaders) {
    const candidate = await load(config.STAGING_SONAR_PROJECT_KEY, sonar);
    const baseline = await load(config.TARGET_SONAR_PROJECT_KEY, sonar);
    if (!candidate.ok) {
      return { ok: false, message: candidate.message };
    }
    if (!baseline.ok) {
      return { ok: false, message: baseline.message };
    }
    found.push(...newFindings(candidate.findings, baseline.findings));
  }
  return { ok: true, findings: found };
}

type Step = { stop: string } | { fixed: string[] };

/** One turn of the Sonar -> Tirion loop: read what is new, and either ask Tirion or say why not. */
async function feedbackStep(ctx: RunContext, item: Item, outcome: Outcome): Promise<Step> {
  const said = outcome.reasons.join("; ");
  const found = await findingsFor(ctx, outcome);
  if (!found.ok) {
    return { stop: `${said} (could not read the Sonar issues: ${found.message})` };
  }
  const lines = found.findings.map(describeFinding);
  if (lines.length === 0) {
    return { stop: `${said} (no new Sonar issues to fix)` };
  }
  const detail = `${said} (${lines.join("; ")})`;
  const blocked = feedbackBlocked(ctx, findItem(ctx, item.pkg) ?? item);
  if (blocked !== undefined) {
    return { stop: `${detail}${blocked}` };
  }
  const scripts = await ctx.tools.readScripts(ctx.config.TARGET_REPO_PATH);
  if (!scripts.ok) {
    return { stop: `${detail}; could not read the target's package.json: ${scripts.message}` };
  }
  const failure = await feedbackRound(ctx, item, found.findings, scripts.scripts);
  return failure === undefined ? { fixed: lines } : { stop: `${detail}; ${failure}` };
}

type Verdict =
  | { accepted: true; diffs: MetricDiff[]; fixed: string[] }
  | { accepted: false; reasons: string[]; diffs: MetricDiff[] };

/** Scan and judge; on a regression let Tirion fix what Sonar found, then scan again. */
async function decide(ctx: RunContext, item: Item): Promise<Verdict> {
  const fixed: string[] = [];
  for (;;) {
    const outcome = await verdictFor(ctx);
    if (outcome.reasons.length === 0) {
      return { accepted: true, diffs: outcome.diffs, fixed };
    }
    if (!outcome.regression) {
      return { accepted: false, reasons: outcome.reasons, diffs: outcome.diffs };
    }
    const step = await feedbackStep(ctx, item, outcome);
    if ("stop" in step) {
      return { accepted: false, reasons: [step.stop], diffs: outcome.diffs };
    }
    fixed.push(...step.fixed);
  }
}

async function openPr(ctx: RunContext, item: Item, diffs: MetricDiff[], fixed: string[]): Promise<void> {
  const branch = branchFor(item);
  const title = redact(ctx, ctx.flags.prTitle ?? `${securityTitlePrefix(item)}chore(deps): bump ${item.pkg} from ${item.from} to ${item.to}`);
  const pr = await ctx.tools.openPullRequest(
    ctx.config.TARGET_REPO_PATH,
    {
      repoSlug: ctx.config.TARGET_REPO_SLUG,
      branch,
      base: ctx.baseBranch,
      title,
      body: redact(ctx, pullRequestBody(item, diffs, ctx.flags.tirionSummary, ctx.flags.prNote, fixed, ctx.flags.review, ctx.flags.repaired)),
    },
    NETWORK_GIT_LIMITS,
  );
  if (!pr.ok) {
    return reject(ctx, item, [`The branch passed SonarQube but \`gh pr create\` failed (${pr.reason}).`]);
  }
  await report(ctx, "gatekeeper", "pr_opened", { ...itemFields(item), ...securityFields(item), prUrl: pr.url, title });
  await transition(ctx, (state) => finishItem(state, item.pkg, { branch, prUrl: pr.url }, ctx.now()));
  ctx.flags.ready = false;
  await groupDone(ctx, item, pr.url);
  await returnToMain(ctx, branch);
}

/** Scans the candidate (letting Tirion fix Sonar's findings), and only if accepted pushes and opens a PR; else rolls back. */
export async function runGatekeeper(ctx: RunContext): Promise<void> {
  const item = activeItem(ctx);
  if (!item || item.status !== "in_progress" || !ctx.flags.ready) {
    return;
  }
  const verdict = await decide(ctx, item);
  if (!verdict.accepted) {
    await report(ctx, "gatekeeper", "sonar_failed", { ...itemFields(item), message: verdict.reasons.join("; "), diffs: verdict.diffs });
    return reject(ctx, item, verdict.reasons);
  }
  await report(ctx, "gatekeeper", "sonar_passed", { ...itemFields(item), diffs: verdict.diffs });
  const pushed = await ctx.tools.push(ctx.config.TARGET_REPO_PATH, branchFor(item), NETWORK_GIT_LIMITS);
  if (!pushed.ok) {
    return reject(ctx, item, ["The accepted upgrade branch could not be pushed."]);
  }
  await openPr(ctx, item, verdict.diffs, verdict.fixed);
}
