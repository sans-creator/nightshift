import { withCoverageCall, withSonar, type TrainScan } from "../state/train.js";
import { COVERAGE_METRIC } from "../tools/sonar.js";
import { buildCoveragePrompt } from "../tools/tirion.js";
import { GIT_LIMITS, redact, type RunContext } from "./context.js";
import { forbiddenAddition } from "./janitor.js";
import { isTestFile } from "./test-guard.js";
import { callTrainTirion, onTrain, resetTo } from "./train-pr.js";
import { checkReason } from "./train-reasons.js";
import { persist, trainBudgetBlocked, trainCallsLeft, type TrainRun } from "./train-run.js";
import { changedNow } from "./upgrader.js";
import { outputOf, runChecks } from "./verify.js";

const NOTE_MAX = 1500;
const COVERAGE_IGNORE = /\b(istanbul|c8|v8)\s+ignore\b/i;

const repoOf = (ctx: RunContext): string => ctx.config.TARGET_REPO_PATH;

/** The suppression Tirion's tests added, if any: a coverage ignore comment counts too. */
function suppression(added: string): string | undefined {
  return forbiddenAddition(added) ?? COVERAGE_IGNORE.exec(added)?.[0];
}

/** Only new test files: no source, dependency or existing-file change, no suppression; the checks still pass. */
async function guardTests(ctx: RunContext, run: TrainRun): Promise<string | undefined> {
  const changes = await ctx.tools.inspectChanges(repoOf(ctx), GIT_LIMITS, "HEAD");
  if (!changes.ok) {
    return `could not inspect them: ${outputOf(changes).slice(-300)}`;
  }
  if (changes.patch.trim() === "") {
    return "Tirion changed nothing";
  }
  const marker = suppression(changes.added);
  if (marker !== undefined) {
    return `they add "${marker}": a suppression is not a test`;
  }
  if (changes.modified.length > 0) {
    return `they modify existing files (${changes.modified.join(", ")}); only new test files may be added`;
  }
  const dirs = await ctx.tools.readScanDirs(repoOf(ctx));
  const others = (await changedNow(ctx)).filter((file) => !isTestFile(file, dirs.tests));
  if (others.length > 0) {
    return `they add ${others.join(", ")}; only new test files may be added`;
  }
  const check = await runChecks(ctx, run.scripts);
  return check.ok ? undefined : checkReason(check);
}

async function commitTests(ctx: RunContext): Promise<{ ok: true; sha: string } | { ok: false; reason: string }> {
  const committed = await ctx.tools.commitAll(repoOf(ctx), "train: add tests to keep coverage (Tirion)", GIT_LIMITS);
  const head = committed.ok ? await ctx.tools.headCommit(repoOf(ctx), GIT_LIMITS) : committed;
  return head.ok ? { ok: true, sha: head.sha } : { ok: false, reason: `could not commit them: ${outputOf(head).slice(-300)}` };
}

function coveragePrompt(ctx: RunContext, run: TrainRun, scan: TrainScan): string {
  const coverage = scan.diffs.find((diff) => diff.metric === COVERAGE_METRIC);
  return buildCoveragePrompt({ onTrain: onTrain(run), baseline: coverage?.baseline, candidate: coverage?.candidate, tolerancePct: ctx.config.COVERAGE_TOLERANCE_PCT });
}

/**
 * The one Tirion call (counted in MERGE_TRAIN_MAX_TIRION) for real tests that bring coverage back within
 * the tolerance. Kept as a commit on the train when guarded, else reset. Returns why not, else undefined.
 */
export async function coverageFix(ctx: RunContext, run: TrainRun, scan: TrainScan): Promise<string | undefined> {
  const blocked = trainBudgetBlocked(ctx, run);
  const head = run.train.head;
  if (blocked !== undefined || head === undefined) {
    return `Tirion was not asked for coverage tests: ${blocked ?? "the train has no head commit"}`;
  }
  const left = trainCallsLeft(ctx, run);
  await persist(ctx, run, withCoverageCall(run.train));
  const result = await callTrainTirion(ctx, run, "coverage", coveragePrompt(ctx, run, scan), left);
  if (!result.ok) {
    await resetTo(ctx, head);
    return `Tirion could not add coverage tests (${result.reason})`;
  }
  const refused = await guardTests(ctx, run);
  const committed = refused === undefined ? await commitTests(ctx) : { ok: false as const, reason: refused };
  if (!committed.ok) {
    await resetTo(ctx, head);
    return `Tirion's coverage tests were refused: ${committed.reason}`;
  }
  const note = redact(ctx, result.finalText.trim().slice(0, NOTE_MAX));
  await persist(ctx, run, withSonar({ ...run.train, head: committed.sha }, { coverage: { commit: committed.sha, note } }));
  return undefined;
}
