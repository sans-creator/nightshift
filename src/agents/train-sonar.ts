import { holdBackHalf, withSonar, type TrainScan } from "../state/train.js";
import { COVERAGE_METRIC, type MetricDiff } from "../tools/sonar.js";
import { INSTALL_LIMITS, redact, type RunContext } from "./context.js";
import { verdictFor, type Outcome } from "./gatekeeper.js";
import { managerOf } from "./manager.js";
import { report } from "./reporter.js";
import { coverageFix } from "./train-coverage.js";
import { reportEntry } from "./train-events.js";
import { resetTo } from "./train-pr.js";
import { persist, trainDeadline, type TrainRun } from "./train-run.js";
import { outputOf } from "./verify.js";

/** Accepted with the last scan's measures, or why not (with the measures when a scan was judged). */
export type Scanned = { ok: true; diffs: MetricDiff[] } | { ok: false; message: string; diffs?: MetricDiff[] };

type HeadScan = { ok: true; scan: TrainScan } | { ok: false; message: string };

const repoOf = (ctx: RunContext): string => ctx.config.TARGET_REPO_PATH;

/** True when coverage is the only metric that got worse (measured, not a scan that failed). */
export function isCoverageOnly(outcome: Pick<Outcome, "diffs" | "regression">): boolean {
  const worse = outcome.diffs.filter((diff) => diff.regressed);
  return outcome.regression && worse.length > 0 && worse.every((diff) => diff.metric === COVERAGE_METRIC);
}

const diffsOf = (scan: TrainScan): MetricDiff[] =>
  scan.diffs.map((diff) => ({ metric: diff.metric, baseline: diff.baseline, candidate: diff.candidate, regressed: diff.regressed }));

/** A clean install from the train's lockfile, and the lockfile must satisfy package.json. */
async function integrity(ctx: RunContext): Promise<string | undefined> {
  const manager = managerOf(ctx);
  const installed = await ctx.tools.install(repoOf(ctx), INSTALL_LIMITS, { manager });
  const synced = installed.ok ? await ctx.tools.verifyLockfile(repoOf(ctx), INSTALL_LIMITS, manager) : installed;
  return synced.ok ? undefined : outputOf(synced).slice(-300);
}

/** The staging scan of the train's head, saved at once; a resume on the same head reuses it. */
async function scanHead(ctx: RunContext, run: TrainRun): Promise<HeadScan> {
  const head = run.train.head ?? "";
  const last = run.train.sonar?.last;
  if (last?.head === head) {
    return { ok: true, scan: last };
  }
  const broken = await integrity(ctx);
  if (broken !== undefined) {
    return { ok: false, message: `Lockfile integrity check failed for the train: ${broken}` };
  }
  const outcome = await verdictFor(ctx);
  const scan: TrainScan = { head, reasons: outcome.reasons, diffs: outcome.diffs, coverageOnly: isCoverageOnly(outcome) };
  await persist(ctx, run, withSonar(run.train, { scans: (run.train.sonar?.scans ?? 0) + 1, last: scan }));
  return { ok: true, scan };
}

/** Why no further scan may run: MERGE_TRAIN_MAX_SCANS or the time box; else undefined. */
function recoveryStop(ctx: RunContext, run: TrainRun): string | undefined {
  const max = ctx.config.MERGE_TRAIN_MAX_SCANS;
  if ((run.train.sonar?.scans ?? 0) >= max) {
    return `no Sonar scans left: MERGE_TRAIN_MAX_SCANS=${max}`;
  }
  return ctx.now().getTime() >= trainDeadline(ctx, run) ? "the merge train's time box ended" : undefined;
}

/** Holds back the most recently added half of the PRs (saved, then reported) and resets to the last PR kept. */
async function bisect(ctx: RunContext, run: TrainRun, scan: TrainScan): Promise<string | undefined> {
  const plan = holdBackHalf(run.train, `held back: Sonar (${scan.reasons.join("; ")})`);
  if (plan === undefined) {
    return "no smaller set of PRs is left to try";
  }
  await persist(ctx, run, plan.train);
  for (const entry of plan.held) {
    await reportEntry(ctx, entry);
  }
  await resetTo(ctx, plan.train.head ?? "");
  return undefined;
}

/** After a refusal: Tirion's coverage tests when coverage alone is the reason (once), else the bisection. Returns why it stops. */
async function recover(ctx: RunContext, run: TrainRun, scan: TrainScan): Promise<string | undefined> {
  const stop = recoveryStop(ctx, run);
  if (stop !== undefined) {
    return stop;
  }
  if (scan.coverageOnly && run.train.sonar?.coverageAsked !== true) {
    const refused = await coverageFix(ctx, run, scan);
    if (refused === undefined) {
      return undefined;
    }
    await report(ctx, "system", "warning", { message: redact(ctx, `merge train: ${refused}`) });
  }
  return bisect(ctx, run, scan);
}

/**
 * Scans the train until SonarQube accepts it. A refusal for coverage alone gets one Tirion call for tests;
 * anything else, or still refused, holds back the newer half of the PRs and scans again, up to
 * MERGE_TRAIN_MAX_SCANS. Every step is saved first, so a crash resumes where it stopped.
 */
export async function scanTrain(ctx: RunContext, run: TrainRun): Promise<Scanned> {
  for (;;) {
    const scanned = await scanHead(ctx, run);
    if (!scanned.ok) {
      return scanned;
    }
    const { scan } = scanned;
    if (scan.reasons.length === 0) {
      return { ok: true, diffs: diffsOf(scan) };
    }
    const stop = await recover(ctx, run, scan);
    if (stop !== undefined) {
      return { ok: false, message: `SonarQube refused the train: ${scan.reasons.join("; ")} (${stop})`, diffs: diffsOf(scan) };
    }
  }
}
