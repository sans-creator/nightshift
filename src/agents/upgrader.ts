import { readStartTime } from "../tools/orphan.js";
import { clearTirionChild, failItem, recordTirionChild, recordTirionSession, skipItem, startItem, type Item } from "../state/state.js";
import {
  buildFixPrompt,
  isTerminalForRun,
  sessionIdFor,
  type FixOptions,
  type TirionResult,
} from "../tools/tirion.js";
import {
  GIT_LIMITS,
  INSTALL_LIMITS,
  NETWORK_GIT_LIMITS,
  activeItem,
  branchFor,
  findItem,
  itemFields,
  securityFields,
  redact,
  serialTransitions,
  sessionScope,
  transition,
  type RunContext,
} from "./context.js";
import { report } from "./reporter.js";
import { rollback } from "./rollback.js";
import {
  NO_TEST_SCRIPT_REASON,
  classifyFailure,
  describeFailure,
  isCodeFailure,
} from "./failure-class.js";
import { findDiagnosis, recordDiagnosis } from "../state/diagnoses.js";
import { deprecationProblem } from "./deprecation.js";
import { groupFailed, groupMembers } from "./group.js";
import { conflictExcerpt, conflictingPackages, installDetail, isPeerConflict } from "../tools/peer.js";
import type { ManagedResult } from "../tools/npm.js";
import { commitProblem } from "./integrity.js";
import { ensureManager, managerOf } from "./manager.js";
import { reviewUpgrade } from "./review.js";
import { unusedDependency } from "./pr-body.js";
import { testsTouched } from "./test-guard.js";
import { durationOf, outputOf, runChecks, type Check, type FailedCheck } from "./verify.js";

export function remainingCalls(ctx: RunContext): number {
  const used = ctx.holder.state.items.reduce((sum, item) => sum + item.tirionCallsUsed, 0);
  return ctx.config.MAX_TIRION_CALLS_PER_RUN - used - (ctx.holder.state.janitor?.calls ?? 0);
}

export function tirionBlocked(ctx: RunContext): string | undefined {
  if (ctx.flags.tirionDisabled) {
    return "Tirion is unavailable for the rest of the night (rate limit or spent budget).";
  }
  return remainingCalls(ctx) <= 0 ? "The night's Tirion call budget is spent." : undefined;
}

function fixOptions(ctx: RunContext, item: Item, output: string, prompt?: string): FixOptions {
  return {
    ...itemFields(item),
    runId: sessionScope(ctx),
    repoPath: ctx.config.TARGET_REPO_PATH,
    prompt: redact(ctx, prompt ?? buildFixPrompt({ ...itemFields(item), testOutput: output })),
    timeoutSec: ctx.config.TIRION_TIMEOUT_SEC,
    callsRemaining: remainingCalls(ctx),
  };
}

async function reportTirion(
  ctx: RunContext,
  item: Item,
  result: TirionResult,
  attempt: number,
): Promise<void> {
  if (result.ok) {
    await report(ctx, "upgrader", "tirion_fix_done", {
      ...itemFields(item),
      attempt,
      sessionId: result.sessionId,
      costUsd: result.estimatedUsd,
      durationMs: result.durationMs,
      message: result.finalText.slice(0, 1000),
    });
    return;
  }
  const reason = `${result.reason}: ${result.message}\n${result.rawText}`.trim();
  await report(ctx, "upgrader", "tirion_unavailable", { reason, pkg: item.pkg });
}

/** Persists the session id BEFORE calling Tirion, then starts or resumes that session. */
export async function callTirion(
  ctx: RunContext,
  item: Item,
  output: string,
  attempt: number,
  prompt?: string,
  review = false,
): Promise<TirionResult> {
  const resume = item.tirionSessionId !== undefined;
  const sessionId = sessionIdFor(sessionScope(ctx), item.pkg, item.from, item.to);
  const ours = findItem(ctx, item.pkg)?.tirionSessionId === sessionId;
  await transition(ctx, (state) => recordTirionSession(state, item.pkg, sessionId));
  const type = resume && attempt === 1 ? "tirion_session_resumed" : "tirion_fix_started";
  if (!review) {
    await report(ctx, "upgrader", type, { ...itemFields(item), attempt, sessionId });
  }
  const children = serialTransitions(ctx);
  const options: FixOptions = {
    ...fixOptions(ctx, item, output, prompt),
    onSpawn: (pid) => {
      const startTime = readStartTime(pid);
      if (startTime !== undefined) {
        children.add((state) => recordTirionChild(state, item.pkg, { pid, startTime }));
      }
    },
  };
  let result = await (resume ? ctx.tools.resumeFix(options) : ctx.tools.startFix(options));
  if (result.reason === "session-collision" && !resume && ours) {
    // This run created the session earlier: resume it, without spending an attempt.
    result = await ctx.tools.resumeFix(options);
  }
  await children.settle();
  await transition(ctx, (state) => clearTirionChild(state, item.pkg));
  if (!review || !result.ok) {
    await reportTirion(ctx, item, result, attempt);
  }
  if (isTerminalForRun(result.reason)) {
    ctx.flags.tirionDisabled = true;
  }
  return result;
}

export async function reportTests(ctx: RunContext, item: Item, check: Check, attempt: number): Promise<void> {
  const type = check.ok ? "tests_passed" : "tests_failed";
  const message = check.ok ? undefined : `[${check.failure}] ${check.output.slice(-950)}`;
  await report(ctx, "upgrader", type, {
    ...itemFields(item),
    attempt,
    durationMs: check.durationMs,
    ...(message === undefined ? {} : { message }),
  });
}

type Repair = { fixed: true; byTirion: boolean } | { fixed: false; reason: string; diagnosis?: boolean };

const STILL_FAILING: Partial<Record<FailedCheck["failure"], string>> = {
  "build-failed": "The build",
  "lint-failed": "The lint",
  "tests-failed": "The tests",
};

type Outcome =
  | { kind: "retry"; reason: string }
  | { kind: "stop"; reason: string; diagnosis?: boolean }
  | { kind: "checked"; check: Check };

/** Files with uncommitted changes; empty when git cannot say. */
export async function changedNow(ctx: RunContext): Promise<string[]> {
  const result = await ctx.tools.changedFiles(ctx.config.TARGET_REPO_PATH, GIT_LIMITS);
  return result.ok ? result.files : [];
}

/** The reason to reject the candidate when Tirion touched the tests, else undefined. */
export async function touchedTests(ctx: RunContext, before: string[]): Promise<string | undefined> {
  const dirs = await ctx.tools.readScanDirs(ctx.config.TARGET_REPO_PATH);
  const files = testsTouched(before, await changedNow(ctx), dirs.tests);
  return files.length === 0 ? undefined : `Tirion modified tests: ${files.join(", ")}`;
}

/** The target's working tree as it is now; undefined when git cannot say. */
export async function snapshot(ctx: RunContext): Promise<string | undefined> {
  const result = await ctx.tools.treeSnapshot(ctx.config.TARGET_REPO_PATH, GIT_LIMITS);
  return result.ok ? result.snapshot : undefined;
}

function noChangeReason(finalText: string): string {
  const explanation = finalText.trim().slice(0, 1000) || "(no explanation given)";
  return `Tirion examined the failure and made no changes: ${explanation}`;
}

/** A Tirion call that leaves the working tree untouched is a diagnosis, so there is nothing to re-check. */
async function oneRepair(
  ctx: RunContext,
  item: Item,
  output: string,
  attempt: number,
  scripts: readonly string[],
): Promise<Outcome> {
  const fresh = findItem(ctx, item.pkg) ?? item;
  const before = await snapshot(ctx);
  const filesBefore = await changedNow(ctx);
  const result = await callTirion(ctx, fresh, output, attempt);
  if (result.ok) {
    ctx.flags.tirionSummary = result.finalText;
  }
  if (!result.ok) {
    return { kind: "retry", reason: `Tirion could not fix it (${result.reason}): ${result.message}` };
  }
  const after = await snapshot(ctx);
  if (before !== undefined && before === after) {
    return { kind: "stop", reason: noChangeReason(result.finalText), diagnosis: true };
  }
  const tampered = await touchedTests(ctx, filesBefore);
  if (tampered !== undefined) {
    return { kind: "stop", reason: tampered };
  }
  const check = await runChecks(ctx, scripts);
  await reportTests(ctx, item, check, attempt);
  return { kind: "checked", check };
}

function unfixed(item: Item, failure: FailedCheck["failure"], detail: string): Repair {
  return { fixed: false, reason: describeFailure(failure, item, detail) };
}

/** Up to MAX_TIRION_ATTEMPTS_PER_PKG attempts, each continuing the same Tirion session. Only code failures reach Tirion. */
async function repairWithTirion(
  ctx: RunContext,
  item: Item,
  first: FailedCheck,
  scripts: readonly string[],
): Promise<Repair> {
  if (!isCodeFailure(first.failure)) {
    return unfixed(item, first.failure, first.output.slice(-500));
  }
  let failed = first;
  let detail = "Tirion was not called.";
  for (let attempt = 1; attempt <= ctx.config.MAX_TIRION_ATTEMPTS_PER_PKG; attempt++) {
    const blocked = tirionBlocked(ctx);
    if (blocked) {
      return unfixed(item, failed.failure, blocked);
    }
    const outcome = await oneRepair(ctx, item, failed.output, attempt, scripts);
    if (outcome.kind === "stop") {
      return { fixed: false, reason: outcome.reason, diagnosis: outcome.diagnosis === true };
    }
    if (outcome.kind === "retry") {
      detail = outcome.reason;
      continue;
    }
    if (outcome.check.ok) {
      return { fixed: true, byTirion: true };
    }
    failed = outcome.check;
    if (!isCodeFailure(failed.failure)) {
      return unfixed(item, failed.failure, failed.output.slice(-500));
    }
    const what = STILL_FAILING[failed.failure] ?? "The check";
    detail = `${what} still failed after ${attempt} Tirion attempt(s).`;
  }
  return unfixed(item, failed.failure, detail);
}

async function giveUp(ctx: RunContext, item: Item, kind: "skip" | "fail", raw: string): Promise<void> {
  // The reason often carries test output; it lands in state.json and so in summary.json.
  const reason = redact(ctx, raw);
  await rollback(ctx, branchFor(item));
  const change = kind === "skip" ? skipItem : failItem;
  await transition(ctx, (state) => change(state, item.pkg, reason, ctx.now()));
  await groupFailed(ctx, item, reason);
}

interface Problem {
  kind: "fail" | "skip";
  reason: string;
}

type Recovered = Problem | Extract<ManagedResult, { ok: true }>;

/** One retry of a peer-dependency conflict as a single group install; anything else is a plain install failure. */
async function recoverInstall(ctx: RunContext, item: Item, failed: Exclude<ManagedResult, { ok: true }>): Promise<Recovered> {
  const text = outputOf(failed);
  if (!isPeerConflict(text)) {
    return { kind: "fail", reason: describeFailure(classifyFailure("install", failed), item, installDetail(text)) };
  }
  const repo = ctx.config.TARGET_REPO_PATH;
  const members = await groupMembers(ctx, item, conflictingPackages(text), (member) => openPrReason(ctx, member));
  const all = [item, ...members];
  ctx.flags.group = members.map((member) => member.pkg);
  const manager = managerOf(ctx);
  const added = await ctx.tools.addExactGroup(repo, all.map((entry) => ({ pkg: entry.pkg, version: entry.to })), INSTALL_LIMITS, manager);
  const done = added.ok ? await ctx.tools.install(repo, INSTALL_LIMITS, { frozen: false, manager }) : added;
  if (!done.ok) {
    const names = all.map((entry) => `${entry.pkg}@${entry.to}`).join(", ");
    return { kind: "skip", reason: `Peer dependency conflict: ${names} cannot be installed together. ${conflictExcerpt(outputOf(done))}` };
  }
  if (members.length > 0) {
    ctx.flags.prTitle = `chore(deps): bump ${all.map((entry) => entry.pkg).join(", ")} together`;
    ctx.flags.prNote = `These packages have peer dependencies on each other and were upgraded together: ${all.map((entry) => `\`${entry.pkg}\` ${entry.from} -> ${entry.to}`).join(", ")}.`;
  }
  return done;
}

async function prepareBranch(ctx: RunContext, item: Item): Promise<Problem | undefined> {
  const repo = ctx.config.TARGET_REPO_PATH;
  const { tools } = ctx;
  await ensureManager(ctx);
  const cleaned = await tools.cleanUntracked(repo, GIT_LIMITS);
  if (!cleaned.ok) {
    return { kind: "fail", reason: `Could not clear leftover files before branching: ${outputOf(cleaned).slice(-300)}` };
  }
  const branch = await tools.createBranch(repo, branchFor(item), ctx.baseBranch, GIT_LIMITS);
  if (!branch.ok) {
    return { kind: "fail", reason: `Could not create the upgrade branch ${branchFor(item)}.` };
  }
  const added = await tools.addExact(repo, item.pkg, item.to, INSTALL_LIMITS, managerOf(ctx));
  let installed = added.ok ? await tools.install(repo, INSTALL_LIMITS, { frozen: false, manager: managerOf(ctx) }) : added;
  if (!installed.ok) {
    const recovered = await recoverInstall(ctx, item, installed);
    if ("kind" in recovered) {
      return recovered;
    }
    installed = recovered;
  }
  await report(ctx, "upgrader", "installed", { ...itemFields(item), durationMs: durationOf(installed) });
  return undefined;
}

async function begin(ctx: RunContext, item: Item): Promise<Item> {
  if (item.status === "pending") {
    await transition(ctx, (state) => startItem(state, item.pkg, ctx.now()));
    const index = ctx.holder.state.items.findLastIndex((candidate) => candidate.pkg === item.pkg && candidate.to === item.to) + 1;
    await report(ctx, "upgrader", "item_started", {
      ...itemFields(item),
      index,
      total: ctx.holder.state.items.length,
      ...securityFields(item),
    });
  }
  return findItem(ctx, item.pkg) ?? item;
}

/** Why this package must be left alone because of an existing PR (or a failed lookup); undefined when clear. */
async function openPrReason(ctx: RunContext, item: Item): Promise<string | undefined> {
  const found = await ctx.tools.findOpenPullRequest(
    ctx.config.TARGET_REPO_PATH,
    { repoSlug: ctx.config.TARGET_REPO_SLUG, branch: branchFor(item), base: ctx.baseBranch },
    NETWORK_GIT_LIMITS,
  );
  if (!found.ok) {
    const detail = "message" in found ? found.message : found.stderr.trim().slice(-300);
    return `Could not check for an open PR (${found.reason}: ${detail}); skipped without touching its branch.`;
  }
  return found.url === undefined ? undefined : `PR already open: ${found.url}`;
}

/** Takes the target's fingerprint on main; returns the reason to skip when Tirion already diagnosed this. */
async function knownDiagnosis(ctx: RunContext, item: Item): Promise<string | undefined> {
  const repo = ctx.config.TARGET_REPO_PATH;
  const dirs = await ctx.tools.readScanDirs(repo);
  ctx.flags.fingerprint = await ctx.tools.fingerprintTarget(repo, item.pkg, dirs.tests);
  if (ctx.flags.fingerprint === undefined) {
    return undefined;
  }
  const found = await findDiagnosis(ctx.dataDir, item, ctx.flags.fingerprint);
  return found === undefined ? undefined : `Needs you since ${found.firstSeen.slice(0, 10)}: ${found.reason}`;
}

async function rememberDiagnosis(ctx: RunContext, item: Item, reason: string): Promise<void> {
  if (ctx.flags.fingerprint === undefined) {
    return;
  }
  const sessionId = findItem(ctx, item.pkg)?.tirionSessionId;
  await recordDiagnosis(ctx.dataDir, item, {
    reason: redact(ctx, reason),
    fingerprint: ctx.flags.fingerprint,
    now: ctx.now(),
    ...(sessionId === undefined ? {} : { sessionId }),
  });
}

/** The scripts the target defines; gives the item up (and returns undefined) when it cannot verify. */
async function definedScripts(ctx: RunContext, item: Item): Promise<string[] | undefined> {
  const read = await ctx.tools.readScripts(ctx.config.TARGET_REPO_PATH);
  if (!read.ok) {
    await giveUp(ctx, item, "fail", `Could not read the target's package.json: ${read.message}`);
    return undefined;
  }
  if (!read.scripts.includes("test")) {
    await giveUp(ctx, item, "skip", NO_TEST_SCRIPT_REASON);
    return undefined;
  }
  return read.scripts;
}

/**
 * After a Tirion repair: when the sources no longer import the package, remove it, re-verify and
 * retitle the PR. Returns a reason to give the item up, else undefined.
 */
export async function pruneUnused(ctx: RunContext, item: Item, scripts: readonly string[]): Promise<string | undefined> {
  const repo = ctx.config.TARGET_REPO_PATH;
  const dirs = await ctx.tools.readScanDirs(repo);
  if (await ctx.tools.packageInUse(repo, item.pkg, [...dirs.sources, ...dirs.tests], await changedNow(ctx))) {
    return undefined;
  }
  const removed = await ctx.tools.uninstall(repo, item.pkg, INSTALL_LIMITS, managerOf(ctx));
  if (!removed.ok) {
    return `Could not remove the unused ${item.pkg}: ${outputOf(removed).slice(-300)}`;
  }
  const check = await runChecks(ctx, scripts);
  await reportTests(ctx, item, check, 1);
  if (!check.ok) {
    return describeFailure(check.failure, item, `After removing the unused ${item.pkg}. ${check.output.slice(-300)}`);
  }
  const replacement = unusedDependency(item.pkg, ctx.flags.tirionSummary);
  ctx.flags.prTitle = replacement.title;
  ctx.flags.prNote = replacement.note;
  return undefined;
}

/** Clears what the previous item left in the per-item flags. */
function resetItemFlags(ctx: RunContext): void {
  ctx.flags.ready = false;
  ctx.flags.tirionSummary = undefined;
  ctx.flags.fingerprint = undefined;
  ctx.flags.repaired = undefined;
  ctx.flags.review = undefined;
  ctx.flags.group = undefined;
  ctx.flags.prTitle = undefined;
  ctx.flags.prNote = undefined;
}

/** Why the item is skipped before anything is installed: an open PR, a deprecation or a known diagnosis. */
async function preflightSkip(ctx: RunContext, item: Item): Promise<string | undefined> {
  // The deprecation (and the replacement it names) comes first: a remembered diagnosis must not hide it.
  return (await openPrReason(ctx, item)) ?? (await deprecationProblem(ctx, item)) ?? (await knownDiagnosis(ctx, item));
}

/** The integrity checks, then the commit; the reason to fail the item, else undefined. */
async function commitUpgrade(ctx: RunContext, item: Item): Promise<string | undefined> {
  const unsafe = await commitProblem(ctx, item);
  if (unsafe !== undefined) {
    return unsafe;
  }
  const committed = await ctx.tools.commitAll(
    ctx.config.TARGET_REPO_PATH,
    redact(ctx, ctx.flags.prTitle ?? `chore(deps): bump ${item.pkg} from ${item.from} to ${item.to}`),
    GIT_LIMITS,
  );
  return committed.ok ? undefined : `Could not commit the upgrade of ${item.pkg}: ${outputOf(committed).slice(-500)}`;
}

/** Bumps one package on its own branch, gets the tests green (with Tirion if needed), commits. */
export async function runUpgrader(ctx: RunContext): Promise<void> {
  resetItemFlags(ctx);
  const queued = activeItem(ctx);
  if (!queued) {
    return;
  }
  const item = await begin(ctx, queued);
  const skip = await preflightSkip(ctx, item);
  if (skip !== undefined) {
    return transition(ctx, (state) => skipItem(state, item.pkg, redact(ctx, skip), ctx.now()));
  }
  const problem = await prepareBranch(ctx, item);
  if (problem) {
    return giveUp(ctx, item, problem.kind, problem.reason);
  }
  const scripts = await definedScripts(ctx, item);
  if (!scripts) {
    return;
  }
  const check = await runChecks(ctx, scripts);
  await reportTests(ctx, item, check, 1);
  const repair: Repair = check.ok ? { fixed: true, byTirion: false } : await repairWithTirion(ctx, item, check, scripts);
  if (!repair.fixed) {
    if (repair.diagnosis) {
      await rememberDiagnosis(ctx, item, repair.reason);
    }
    return giveUp(ctx, item, "skip", repair.reason);
  }
  ctx.flags.repaired = repair.byTirion;
  const pruned = repair.byTirion ? await pruneUnused(ctx, item, scripts) : await reviewUpgrade(ctx, item, scripts);
  if (pruned !== undefined) {
    return giveUp(ctx, item, "skip", pruned);
  }
  const failure = await commitUpgrade(ctx, item);
  if (failure !== undefined) {
    return giveUp(ctx, item, "fail", failure);
  }
  ctx.flags.ready = true;
}
