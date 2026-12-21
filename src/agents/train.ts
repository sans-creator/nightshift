import { countAudit, entriesWith, newTrain, readTrain, resumable, type AuditCounts } from "../state/train.js";
import type { OpenPullRequest } from "../tools/gh.js";
import { managerFromTracked } from "../tools/lockfile.js";
import type { MetricDiff } from "../tools/sonar.js";
import { errorMessage } from "../tools/util.js";
import { AUDIT_LIMITS, GIT_LIMITS, NETWORK_GIT_LIMITS, redact, type RunContext } from "./context.js";
import { NO_TEST_SCRIPT_REASON } from "./failure-class.js";
import { managerOf } from "./manager.js";
import { report } from "./reporter.js";
import { returnToMain } from "./rollback.js";
import { trainBody, trainTitle, vulnerabilityText } from "./train-body.js";
import { dedupeCandidates } from "./train-dedupe.js";
import { eligiblePrs, excludedEntry, loadCandidate, orderCandidates, trainBranch, type Candidate } from "./train-candidates.js";
import { record, reportMissing } from "./train-events.js";
import { tryCandidate } from "./train-pr.js";
import { scanTrain } from "./train-sonar.js";
import { checkReason } from "./train-reasons.js";
import { persist, spentBeforeTrain, trainDeadline, type TrainRun } from "./train-run.js";
import { outputOf, runChecks } from "./verify.js";

export type TrainOutcome = { status: "skipped" | "done"; message: string; prUrl?: string };

export interface TrainOptions {
  /** Build a new train even when this night's train already finished (the CLI does). */
  restart?: boolean;
}

export const TIME_BOX_REASON = "not tried: the merge train's time box after the night window ended";

const repoOf = (ctx: RunContext): string => ctx.config.TARGET_REPO_PATH;

/** The manager from the base branch's lockfile, kept in memory only: the CLI must not create a state file. */
async function trainManager(ctx: RunContext): Promise<void> {
  if (managerOf(ctx) !== undefined) {
    return;
  }
  const listed = await ctx.tools.trackedFiles(repoOf(ctx), ctx.baseBranch, GIT_LIMITS);
  const manager = listed.ok ? managerFromTracked(listed.files) : undefined;
  if (manager !== undefined) {
    ctx.holder.state = { ...ctx.holder.state, packageManager: manager };
  }
}

/** Advisories by severity; undefined (with a warning) when the audit cannot run. */
async function auditNow(ctx: RunContext): Promise<AuditCounts | undefined> {
  const result = await ctx.tools.audit(repoOf(ctx), AUDIT_LIMITS, managerOf(ctx));
  if (!result.ok) {
    await report(ctx, "system", "warning", { message: `merge train: the audit is unavailable (${result.reason}): ${result.message}` });
    return undefined;
  }
  return countAudit(result.advisories.map((advisory) => advisory.severity));
}

interface Finish {
  prUrl?: string;
  diffs?: MetricDiff[];
  after?: AuditCounts;
}

/** Reported first, then saved: a crash in between re-runs the (idempotent) publication. */
async function finish(ctx: RunContext, run: TrainRun, message: string, extra: Finish = {}): Promise<TrainOutcome> {
  const before = run.train.baseline?.audit;
  const measured = extra.after !== undefined || extra.diffs !== undefined;
  const vulnerabilities = measured ? vulnerabilityText(before, extra.after, extra.diffs ?? []) : undefined;
  await report(ctx, "system", "train_done", {
    message: vulnerabilities === undefined ? message : `${message}; ${vulnerabilities}`,
    ...(vulnerabilities === undefined ? {} : { vulnerabilities }),
    included: entriesWith(run.train, "added").length,
    excluded: entriesWith(run.train, "excluded").length,
    superseded: entriesWith(run.train, "superseded").length,
    heldBack: entriesWith(run.train, "held").length,
    branch: run.train.branch,
    ...(extra.prUrl === undefined ? {} : { prUrl: extra.prUrl }),
    ...(before === undefined ? {} : { auditBefore: before }),
    ...(extra.after === undefined ? {} : { auditAfter: extra.after }),
    ...(extra.diffs === undefined ? {} : { diffs: extra.diffs }),
  });
  await persist(ctx, run, { ...run.train, status: "done", ...(extra.prUrl === undefined ? {} : { prUrl: extra.prUrl }) });
  return { status: "done", message, ...(extra.prUrl === undefined ? {} : { prUrl: extra.prUrl }) };
}

/** The base branch checked out and installed; its checks and audit once per train. Returns why the train cannot run. */
async function prepareBase(ctx: RunContext, run: TrainRun): Promise<string | undefined> {
  await returnToMain(ctx);
  const scripts = await ctx.tools.readScripts(repoOf(ctx));
  if (!scripts.ok) {
    return `could not read the target's package.json: ${scripts.message}`;
  }
  if (!scripts.scripts.includes("test")) {
    return NO_TEST_SCRIPT_REASON;
  }
  run.scripts = scripts.scripts;
  if (run.train.baseline !== undefined) {
    return undefined;
  }
  const check = await runChecks(ctx, run.scripts);
  if (!check.ok) {
    return `${ctx.baseBranch} fails its own checks, so no combination can be judged: ${checkReason(check)}`;
  }
  const audit = await auditNow(ctx);
  await persist(ctx, run, { ...run.train, baseline: audit === undefined ? {} : { audit } });
  return undefined;
}

/** Reads every PR not yet decided; one that cannot be read is excluded with the reason. */
async function loadAll(ctx: RunContext, run: TrainRun, prs: readonly OpenPullRequest[]): Promise<Candidate[]> {
  const decided = new Set(run.train.entries.map((entry) => entry.number));
  const candidates: Candidate[] = [];
  for (const pr of prs.filter((entry) => !decided.has(entry.number))) {
    const loaded = await loadCandidate(ctx, pr);
    if (loaded.ok) {
      candidates.push(loaded.candidate);
    } else {
      await record(ctx, run, excludedEntry(pr, loaded.reason));
    }
  }
  return supersede(ctx, run, candidates);
}

/** Records every PR another open PR supersedes (same package, higher target); returns the rest. */
async function supersede(ctx: RunContext, run: TrainRun, candidates: readonly Candidate[]): Promise<Candidate[]> {
  const { kept, superseded } = dedupeCandidates(candidates);
  for (const { candidate, reason } of superseded) {
    await record(ctx, run, { ...excludedEntry(candidate, reason), status: "superseded" });
  }
  return kept;
}

/** The train branch at its last kept commit (the base branch the first time). */
async function openBranch(ctx: RunContext, run: TrainRun): Promise<void> {
  const repo = repoOf(ctx);
  const created = await ctx.tools.createBranch(repo, run.train.branch, run.train.head ?? ctx.baseBranch, GIT_LIMITS);
  if (!created.ok) {
    throw new Error(`merge train: could not create ${run.train.branch}: ${outputOf(created).slice(-300)}`);
  }
  if (run.train.head === undefined) {
    const head = await ctx.tools.headCommit(repo, GIT_LIMITS);
    if (!head.ok) {
      throw new Error(`merge train: could not read the head of ${run.train.branch}`);
    }
    await persist(ctx, run, { ...run.train, head: head.sha });
  }
}

async function addAll(ctx: RunContext, run: TrainRun, candidates: readonly Candidate[]): Promise<void> {
  for (const candidate of candidates) {
    if (ctx.now().getTime() >= trainDeadline(ctx, run)) {
      await record(ctx, run, excludedEntry(candidate, TIME_BOX_REASON));
      continue;
    }
    const { entry, head } = await tryCandidate(ctx, run, candidate);
    await record(ctx, run, entry, head);
  }
}

/** Updates the train's open PR when there is one, else opens it. */
async function upsertPr(ctx: RunContext, run: TrainRun, title: string, body: string): Promise<{ ok: true; url: string } | { ok: false; reason: string }> {
  const repo = repoOf(ctx);
  const slug = ctx.config.TARGET_REPO_SLUG;
  const found = await ctx.tools.findOpenPullRequest(repo, { repoSlug: slug, branch: run.train.branch, base: ctx.baseBranch }, NETWORK_GIT_LIMITS);
  if (!found.ok) {
    return { ok: false, reason: found.reason };
  }
  const input = { title: redact(ctx, title), body: redact(ctx, body) };
  const pr = found.url === undefined
    ? await ctx.tools.openPullRequest(repo, { repoSlug: slug, branch: run.train.branch, base: ctx.baseBranch, ...input }, NETWORK_GIT_LIMITS)
    : await ctx.tools.editPullRequest(repo, { repoSlug: slug, url: found.url, ...input }, NETWORK_GIT_LIMITS);
  return pr.ok ? pr : { ok: false, reason: pr.reason };
}

/** The staging Sonar scan (with its recovery) and the audit of what was scanned last; then the PR when accepted. */
async function publish(ctx: RunContext, run: TrainRun): Promise<TrainOutcome> {
  if (entriesWith(run.train, "added").length === 0) {
    return finish(ctx, run, "no PR could be added to the train, so no PR was opened");
  }
  const scanned = await scanTrain(ctx, run);
  if (scanned.ok) {
    return openTrainPr(ctx, run, await measure(ctx, scanned.diffs));
  }
  return finish(ctx, run, scanned.message, scanned.diffs === undefined ? {} : await measure(ctx, scanned.diffs));
}

/** The audit of the branch scanned last, with that scan's measures; also when Sonar refused it. */
async function measure(ctx: RunContext, diffs: MetricDiff[]): Promise<Finish & { diffs: MetricDiff[] }> {
  const after = await auditNow(ctx);
  return { diffs, ...(after === undefined ? {} : { after }) };
}

/** Pushes the train branch (the largest prefix Sonar accepted) and opens or updates its one PR. */
async function openTrainPr(ctx: RunContext, run: TrainRun, measured: Finish & { diffs: MetricDiff[] }): Promise<TrainOutcome> {
  const { after, diffs } = measured;
  const included = entriesWith(run.train, "added");
  const pushed = await ctx.tools.push(repoOf(ctx), run.train.branch, NETWORK_GIT_LIMITS);
  if (!pushed.ok) {
    return finish(ctx, run, `the train branch could not be pushed (${pushed.reason}); it stays local as ${run.train.branch}`, measured);
  }
  const before = run.train.baseline?.audit;
  const title = trainTitle(included.length, before, after);
  const body = trainBody({
    base: ctx.baseBranch, included, excluded: entriesWith(run.train, "excluded"), superseded: entriesWith(run.train, "superseded"),
    held: entriesWith(run.train, "held"), before, after, diffs,
    ...(run.train.sonar?.coverage === undefined ? {} : { coverageNote: run.train.sonar.coverage.note }),
  });
  const pr = await upsertPr(ctx, run, title, body);
  if (!pr.ok) {
    return finish(ctx, run, `gh could not open or update the train PR (${pr.reason})`, measured);
  }
  return finish(ctx, run, `${title}: ${pr.url}`, { ...measured, prUrl: pr.url });
}

async function build(ctx: RunContext, run: TrainRun, resumed: boolean): Promise<TrainOutcome> {
  const listed = await ctx.tools.listOpenPullRequests(repoOf(ctx), { repoSlug: ctx.config.TARGET_REPO_SLUG, base: ctx.baseBranch }, NETWORK_GIT_LIMITS);
  const prs = listed.ok ? eligiblePrs(listed.prs) : [];
  if (resumed) {
    await reportMissing(ctx, run);
  } else {
    const open = listed.ok ? listed.prs.length : 0;
    await report(ctx, "system", "train_started", { branch: run.train.branch, base: ctx.baseBranch, count: prs.length, message: `${prs.length} of ${open} open PR(s) are Night Shift's with green checks` });
  }
  if (!listed.ok) {
    return finish(ctx, run, `could not list the open PRs (${listed.reason})`);
  }
  if (prs.length === 0) {
    return finish(ctx, run, "no open nightshift/ PR with green checks: nothing to combine");
  }
  const blocked = await prepareBase(ctx, run);
  if (blocked !== undefined) {
    return finish(ctx, run, blocked);
  }
  // Once the Sonar stage began, the set of PRs is settled: a resume only goes on scanning.
  const candidates = run.train.sonar === undefined ? await loadAll(ctx, run, prs) : [];
  await openBranch(ctx, run);
  await addAll(ctx, run, orderCandidates(candidates));
  return publish(ctx, run);
}

/**
 * Combines the open Night Shift PRs into one branch, one PR at a time, keeping each only when the
 * checks pass; then opens one PR. Durable: data/train.json is saved after each PR. Never pushes the
 * base branch, never merges or closes a PR.
 */
export async function runMergeTrain(ctx: RunContext, options: TrainOptions = {}): Promise<TrainOutcome> {
  const saved = await readTrain(ctx.dataDir);
  if (saved?.status === "done" && saved.runId === ctx.runId && options.restart !== true) {
    return { status: "skipped", message: `the merge train already ran for ${ctx.runId}`, ...(saved.prUrl === undefined ? {} : { prUrl: saved.prUrl }) };
  }
  const resumed = resumable(saved, ctx.runId);
  const date = ctx.now().toISOString().slice(0, 10);
  const train = resumed ? saved : newTrain({ runId: ctx.runId, date, branch: trainBranch(date), base: ctx.baseBranch, now: ctx.now() });
  const run: TrainRun = { train, scripts: [], spentUsd: await spentBeforeTrain(ctx) };
  await persist(ctx, run, train);
  await trainManager(ctx);
  try {
    return await build(ctx, run, resumed);
  } finally {
    await returnToMain(ctx);
  }
}

/** The night's last step before job_finished; a train failure never keeps the night from finishing. */
export async function runNightTrain(ctx: RunContext): Promise<void> {
  if (ctx.config.MERGE_TRAIN === "off" || ctx.holder.state.baselineFailed !== undefined) {
    return;
  }
  try {
    await runMergeTrain(ctx);
  } catch (error) {
    await report(ctx, "system", "warning", { message: redact(ctx, `merge train stopped: ${errorMessage(error)}`) });
  }
}
