import { withTirionCall, type TrainEntry } from "../state/train.js";
import { MANIFEST_FILES } from "../tools/git.js";
import { isLockfile, LOCKFILE_OF } from "../tools/lockfile.js";
import { buildTrainPrompt, isTerminalForRun, type FixOptions, type TirionResult } from "../tools/tirion.js";
import { GIT_LIMITS, INSTALL_LIMITS, redact, sessionScope, type RunContext } from "./context.js";
import { forbiddenAddition } from "./janitor.js";
import { managerOf } from "./manager.js";
import { report } from "./reporter.js";
import { excludedEntry, packagesOf, type Candidate } from "./train-candidates.js";
import { checkReason, conflictReason, installReason, versionClash } from "./train-reasons.js";
import { persist, trainCallsLeft, trainTirionBlocked, type TrainRun } from "./train-run.js";
import { isTestFile } from "./test-guard.js";
import { changedNow } from "./upgrader.js";
import { outputOf, runChecks, type FailedCheck } from "./verify.js";

const NOTE_MAX = 1500;

type Problem = { kind: "conflict"; files: string[] } | { kind: "check"; check: FailedCheck };
type Kept = { ok: true; head: string; byTirion: boolean; note?: string; costUsd?: number } | { ok: false; reason: string; costUsd?: number };
type Applied = { ok: true; conflicts: string[] } | { ok: false; reason: string };

const repoOf = (ctx: RunContext): string => ctx.config.TARGET_REPO_PATH;

export const addMessage = (candidate: Pick<Candidate, "number" | "title">): string => `train: add #${candidate.number} ${candidate.title}`;

/** Lockfile-only resolve with every version so far, then a clean install from that lockfile. */
async function relock(ctx: RunContext, run: TrainRun): Promise<string | undefined> {
  const manager = managerOf(ctx);
  const updated = await ctx.tools.updateLockfile(repoOf(ctx), INSTALL_LIMITS, manager);
  const installed = updated.ok ? await ctx.tools.install(repoOf(ctx), INSTALL_LIMITS, { manager }) : updated;
  return installed.ok ? undefined : installReason(run.train.entries, outputOf(installed));
}

/** Applies the PR's other changes (3-way), sets its dependency versions, and regenerates the lockfile. */
async function applyChanges(ctx: RunContext, run: TrainRun, candidate: Candidate): Promise<Applied> {
  const repo = repoOf(ctx);
  let conflicts: string[] = [];
  if (candidate.patch.trim() !== "") {
    const applied = await ctx.tools.applyPatch(repo, candidate.patch, GIT_LIMITS);
    conflicts = applied.ok ? [] : await ctx.tools.conflictMarkers(repo, candidate.files);
    if (!applied.ok && conflicts.length === 0) {
      return { ok: false, reason: `its changes do not apply: ${outputOf(applied).slice(-300)}` };
    }
  }
  const deps = await ctx.tools.applyDependencyChanges(repo, candidate.changes);
  if (!deps.ok) {
    return { ok: false, reason: `could not set its dependency versions: ${deps.message}` };
  }
  const lock = await relock(ctx, run);
  return lock === undefined ? { ok: true, conflicts } : { ok: false, reason: lock };
}

/** Only this repository's lockfile may change, something must, and the lockfile must satisfy package.json. */
async function lockfileProblem(ctx: RunContext): Promise<string | undefined> {
  const changed = await changedNow(ctx);
  if (changed.length === 0) {
    return "it adds nothing on top of the PRs already on the train";
  }
  const manager = managerOf(ctx);
  const expected = manager === undefined ? undefined : LOCKFILE_OF[manager];
  const stray = changed.filter((file) => isLockfile(file) && file !== expected);
  if (stray.length > 0) {
    return `Lockfile integrity check failed: ${stray.join(", ")} changed, but this repository's lockfile is ${expected ?? "unknown"}`;
  }
  const synced = await ctx.tools.verifyLockfile(repoOf(ctx), INSTALL_LIMITS, manager);
  return synced.ok ? undefined : `Lockfile integrity check failed: ${outputOf(synced).slice(-300)}`;
}

async function commitKept(ctx: RunContext, message: string, extra: { byTirion: boolean; note?: string; costUsd?: number }): Promise<Kept> {
  const unsafe = await lockfileProblem(ctx);
  if (unsafe !== undefined) {
    return { ok: false, reason: unsafe, ...(extra.costUsd === undefined ? {} : { costUsd: extra.costUsd }) };
  }
  const committed = await ctx.tools.commitAll(repoOf(ctx), redact(ctx, message), GIT_LIMITS);
  const head = committed.ok ? await ctx.tools.headCommit(repoOf(ctx), GIT_LIMITS) : committed;
  if (!head.ok) {
    return { ok: false, reason: `could not commit it: ${outputOf(head).slice(-300)}` };
  }
  return { ok: true, head: head.sha, ...extra };
}

/** The PRs on the train as `#12 title`, for Tirion's prompts. */
export function onTrain(run: TrainRun): string[] {
  return run.train.entries.filter((entry) => entry.status === "added").map((entry) => `#${entry.number} ${entry.title}`);
}

async function askTirion(ctx: RunContext, run: TrainRun, candidate: Candidate, problem: Problem, callsRemaining: number): Promise<TirionResult> {
  const prompt = buildTrainPrompt({
    pr: `#${candidate.number} ${candidate.title}`,
    onTrain: onTrain(run),
    conflicts: problem.kind === "conflict" ? problem.files : [],
    output: problem.kind === "check" ? problem.check.output : "",
  });
  return callTrainTirion(ctx, run, `pr-${candidate.number}`, prompt, callsRemaining);
}

/** One Tirion call for the train in a session of its own per `from`; its cost is saved at once. */
export async function callTrainTirion(ctx: RunContext, run: TrainRun, from: string, prompt: string, callsRemaining: number): Promise<TirionResult> {
  const options: FixOptions = {
    runId: sessionScope(ctx),
    pkg: "merge-train",
    from,
    to: run.train.date,
    repoPath: repoOf(ctx),
    prompt: redact(ctx, prompt),
    timeoutSec: ctx.config.TIRION_TIMEOUT_SEC,
    callsRemaining,
  };
  let result = await ctx.tools.startFix(options);
  if (result.reason === "session-collision") {
    result = await ctx.tools.resumeFix(options); // this train's own earlier session
  }
  if (isTerminalForRun(result.reason)) {
    ctx.flags.tirionDisabled = true;
  }
  await persist(ctx, run, { ...run.train, costUsd: run.train.costUsd + result.estimatedUsd });
  if (!result.ok) {
    await report(ctx, "system", "tirion_unavailable", { reason: `${result.reason}: ${result.message}\n${result.rawText}`.trim(), pkg: "merge-train" });
  }
  return result;
}

/** The guards on Tirion's change: something changed, no suppression, no test or dependency edits, no markers left. */
async function guardFix(ctx: RunContext, problem: Problem): Promise<string | undefined> {
  const repo = repoOf(ctx);
  const changes = await ctx.tools.inspectChanges(repo, GIT_LIMITS, "HEAD");
  if (!changes.ok) {
    return `could not inspect it: ${outputOf(changes).slice(-300)}`;
  }
  if (changes.patch.trim() === "") {
    return "Tirion changed nothing";
  }
  const marker = forbiddenAddition(changes.added);
  if (marker !== undefined) {
    return `it added "${marker}": a suppression is not a fix`;
  }
  const dirs = await ctx.tools.readScanDirs(repo);
  const tests = changes.modified.filter((path) => isTestFile(path, dirs.tests));
  if (tests.length > 0) {
    return `Tirion modified tests: ${tests.join(", ")}`;
  }
  const manifests: readonly string[] = MANIFEST_FILES;
  const deps = (await changedNow(ctx)).filter((file) => manifests.includes(file) || isLockfile(file));
  if (deps.length > 0) {
    return `it changed ${deps.join(", ")}; a combination fix must not touch dependencies`;
  }
  const left = problem.kind === "conflict" ? await ctx.tools.conflictMarkers(repo, problem.files) : [];
  return left.length === 0 ? undefined : `conflict markers remain in ${left.join(", ")}`;
}

/** One Tirion call for a combination that conflicts or fails; the PR's state is committed first, so its diff is Tirion's alone. */
async function combinationFix(ctx: RunContext, run: TrainRun, candidate: Candidate, problem: Problem): Promise<Kept> {
  const why = problem.kind === "conflict" ? conflictReason(run.train.entries, problem.files, ctx.baseBranch) : checkReason(problem.check);
  const blocked = trainTirionBlocked(ctx, run, candidate.number);
  if (blocked !== undefined) {
    return { ok: false, reason: `${why} (Tirion not asked: ${blocked})` };
  }
  const left = trainCallsLeft(ctx, run);
  const wip = await ctx.tools.commitAll(repoOf(ctx), redact(ctx, addMessage(candidate)), GIT_LIMITS);
  if (!wip.ok) {
    return { ok: false, reason: `${why} (could not commit it for Tirion: ${outputOf(wip).slice(-200)})` };
  }
  await persist(ctx, run, withTirionCall(run.train, candidate.number));
  const result = await askTirion(ctx, run, candidate, problem, left);
  const costUsd = result.estimatedUsd;
  if (!result.ok) {
    return { ok: false, reason: `${why}; Tirion could not fix it (${result.reason})`, costUsd };
  }
  const refused = (await guardFix(ctx, problem)) ?? (await stillFailing(ctx, run));
  if (refused !== undefined) {
    return { ok: false, reason: `${why}; Tirion's fix was refused: ${refused}`, costUsd };
  }
  const note = result.finalText.trim().slice(0, NOTE_MAX);
  return commitKept(ctx, `train: make #${candidate.number} work with the train (Tirion)`, { byTirion: true, note, costUsd });
}

async function stillFailing(ctx: RunContext, run: TrainRun): Promise<string | undefined> {
  const check = await runChecks(ctx, run.scripts);
  return check.ok ? undefined : `${checkReason(check)} (still)`;
}

async function keep(ctx: RunContext, run: TrainRun, candidate: Candidate): Promise<Kept> {
  const applied = await applyChanges(ctx, run, candidate);
  if (!applied.ok) {
    return applied;
  }
  if (applied.conflicts.length > 0) {
    return combinationFix(ctx, run, candidate, { kind: "conflict", files: applied.conflicts });
  }
  const check = await runChecks(ctx, run.scripts);
  if (!check.ok) {
    return combinationFix(ctx, run, candidate, { kind: "check", check });
  }
  return commitKept(ctx, addMessage(candidate), { byTirion: false });
}

/** Throws when the reset fails, so the durable run retries instead of building on a dirty tree. */
export async function resetTo(ctx: RunContext, sha: string): Promise<void> {
  const reset = await ctx.tools.resetHard(repoOf(ctx), sha, GIT_LIMITS);
  const cleaned = reset.ok ? await ctx.tools.cleanUntracked(repoOf(ctx), GIT_LIMITS) : reset;
  if (!cleaned.ok) {
    throw new Error(`merge train: could not reset to ${sha}: ${outputOf(cleaned).slice(-300)}`);
  }
}

/** Adds one PR on top of the train, or resets to the previous commit and says exactly why not. */
export async function tryCandidate(ctx: RunContext, run: TrainRun, candidate: Candidate): Promise<{ entry: TrainEntry; head?: string }> {
  const clash = versionClash(run.train.entries, candidate.changes);
  if (clash !== undefined) {
    return { entry: excludedEntry(candidate, clash) };
  }
  const previous = run.train.head;
  if (previous === undefined) {
    throw new Error("merge train: the branch has no head commit recorded");
  }
  const kept = await keep(ctx, run, candidate);
  const cost = kept.costUsd === undefined ? {} : { costUsd: kept.costUsd };
  if (!kept.ok) {
    await resetTo(ctx, previous);
    return { entry: { ...excludedEntry(candidate, kept.reason), ...cost, byTirion: false } };
  }
  const entry: TrainEntry = {
    number: candidate.number, title: candidate.title, url: candidate.url, head: candidate.head, status: "added",
    packages: packagesOf(candidate.changes), byTirion: kept.byTirion, files: candidate.files, ...cost,
    ...(candidate.severity === undefined ? {} : { severity: candidate.severity }),
    ...(candidate.bump === undefined ? {} : { bump: candidate.bump }),
    ...(kept.note === undefined ? {} : { note: kept.note }),
  };
  return { entry, head: kept.head };
}
