import { createHash } from "node:crypto";
import { findDiagnosis, recordDiagnosis } from "../state/diagnoses.js";
import { addJanitorUse } from "../state/state.js";
import { isLockfile } from "../tools/lockfile.js";
import { describeFinding, findingIdentity as identity, issueUrl, newFindings, type MetricDiff, type OpenIssue } from "../tools/sonar.js";
import {
  buildJanitorFeedbackPrompt,
  buildJanitorPrompt,
  isTerminalForRun,
  type FixOptions,
  type TirionResult,
} from "../tools/tirion.js";
import { GIT_LIMITS, INSTALL_LIMITS, NETWORK_GIT_LIMITS, redact, sessionScope, transition, type RunContext } from "./context.js";
import { verdictFor } from "./gatekeeper.js";
import { ensureManager, managerOf } from "./manager.js";
import { behaviourChange, janitorBody } from "./pr-body.js";
import { report } from "./reporter.js";
import { restoreDependencies, returnToMain, rollback } from "./rollback.js";
import { isTestFile } from "./test-guard.js";
import { remainingCalls, tirionBlocked } from "./upgrader.js";
import { outputOf, runChecks } from "./verify.js";
import type { PatrolJob } from "./patrol.js";

export const SEVERITIES = ["BLOCKER", "CRITICAL", "MAJOR", "MINOR", "INFO"] as const;
export const TYPES = ["VULNERABILITY", "BUG", "CODE_SMELL"] as const;
const TYPE_METRIC: Readonly<Record<string, string>> = {
  VULNERABILITY: "vulnerabilities",
  BUG: "bugs",
  CODE_SMELL: "code_smells",
};
const MAX_ATTEMPTS = 2;
const FORBIDDEN_MARKERS = ["nosonar", "eslint-disable"] as const;
const NOTE_MAX = 1500;

export interface IssueGroup {
  rule: string;
  file: string;
  type: string;
  issues: OpenIssue[];
}

const rank = (list: readonly string[], value: string): number => {
  const at = list.indexOf(value);
  return at < 0 ? list.length : at;
};

/** Vulnerabilities, then bugs, then code smells; the most severe first within each. */
export function orderIssues(issues: readonly OpenIssue[]): OpenIssue[] {
  return [...issues].sort(
    (a, b) =>
      rank(TYPES, a.type) - rank(TYPES, b.type) ||
      rank(SEVERITIES, a.severity) - rank(SEVERITIES, b.severity) ||
      a.file.localeCompare(b.file, "en") ||
      (a.line ?? 0) - (b.line ?? 0),
  );
}

/** Issues of one rule in one file share a root cause and get one PR. */
export function groupIssues(ordered: readonly OpenIssue[]): IssueGroup[] {
  const groups = new Map<string, IssueGroup>();
  for (const issue of ordered) {
    const key = `${issue.rule}\0${issue.file}`;
    const group = groups.get(key) ?? { rule: issue.rule, file: issue.file, type: issue.type, issues: [] };
    group.issues.push(issue);
    groups.set(key, group);
  }
  return [...groups.values()];
}

export function truncateGroup(group: IssueGroup, max: number): IssueGroup {
  return group.issues.length <= max ? group : { ...group, issues: group.issues.slice(0, max) };
}

const shortHash = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 8);

export function groupBranch(group: Pick<IssueGroup, "rule" | "file">): string {
  return `nightshift/sonar/${group.rule.replace(/[^A-Za-z0-9._-]/g, "-")}-${shortHash(`${group.rule}\0${group.file}`)}`;
}

/** The suppression marker a fix added, if any: a suppression is not a fix. */
export function forbiddenAddition(added: string): string | undefined {
  const lower = added.toLowerCase();
  return FORBIDDEN_MARKERS.find((marker) => lower.includes(marker));
}

type Step = "fixed" | "failed" | "skipped" | "stop";

interface Job {
  group: IssueGroup;
  branch: string;
  hash: string;
  fingerprint: string;
  ruleName: string;
  /** The rule's description for the prompt; empty when SonarQube could not say. */
  ruleDescription: string;
  title: string;
  snippet: string;
  scripts: string[];
  baseline: OpenIssue[];
  note: string;
  sessionId: string | undefined;
  costUsd: number;
  durationMs: number;
}

const fieldsOf = (ctx: RunContext, job: Pick<Job, "group" | "ruleName">): Record<string, unknown> => ({
  rule: job.group.rule,
  file: job.group.file,
  issueKeys: job.group.issues.map((issue) => issue.key),
  ruleName: job.ruleName,
  projectKey: ctx.config.TARGET_SONAR_PROJECT_KEY,
});

const diagnosisSubject = (group: IssueGroup): { pkg: string; from: string; to: string } => ({
  pkg: `sonar:${group.rule}`,
  from: group.file,
  to: "janitor",
});

type Verified =
  | { ok: true; diffs: MetricDiff[]; resolved: OpenIssue[] }
  | { ok: false; reason: string; retry?: string[]; remember: boolean };

const hard = (reason: string, remember = true): Verified => ({ ok: false, reason, remember });

/** Guards on what Tirion changed: no suppressions, no deleted file, no weakened tests. */
async function guardChanges(ctx: RunContext, job: Job): Promise<Verified | undefined> {
  const repo = ctx.config.TARGET_REPO_PATH;
  const changes = await ctx.tools.inspectChanges(repo, GIT_LIMITS, ctx.baseBranch);
  if (!changes.ok) {
    return hard(`could not inspect Tirion's change: ${outputOf(changes).slice(-300)}`, false);
  }
  const marker = forbiddenAddition(changes.added);
  if (marker !== undefined) {
    return hard(`Tirion's fix added "${marker}": a suppression is not a fix`);
  }
  if (changes.deleted.includes(job.group.file)) {
    return hard(`Tirion deleted ${job.group.file} instead of fixing it`);
  }
  const dirs = await ctx.tools.readScanDirs(repo);
  const tests = changes.modified.filter((path) => isTestFile(path, dirs.tests));
  return tests.length > 0 ? hard(`Tirion modified tests: ${tests.join(", ")}`) : undefined;
}

/** Lint and tests like an upgrade, and the lockfile must be untouched and in sync. */
async function checkChanges(ctx: RunContext, job: Job): Promise<Verified | undefined> {
  const repo = ctx.config.TARGET_REPO_PATH;
  const check = await runChecks(ctx, job.scripts);
  if (!check.ok) {
    const first = check.output.split("\n").find((line) => line.trim() !== "" && !line.startsWith("$ ")) ?? check.failure;
    return { ok: false, reason: `${check.failure}: ${first.trim().slice(0, 200)}`, retry: [`${check.failure}:\n${check.output.slice(-800)}`], remember: true };
  }
  const changed = await ctx.tools.changedFiles(repo, GIT_LIMITS);
  const locks = changed.ok ? changed.files.filter(isLockfile) : [];
  if (locks.length > 0) {
    return hard(`Lockfile integrity check failed: a Sonar fix must not change ${locks.join(", ")}`);
  }
  const synced = await ctx.tools.verifyLockfile(repo, INSTALL_LIMITS, managerOf(ctx));
  return synced.ok ? undefined : hard(`Lockfile integrity check failed: ${outputOf(synced).slice(-300)}`);
}

/** The staging scan: the issues must be gone, their metric down, and nothing else worse. */
async function scanChanges(ctx: RunContext, job: Job): Promise<Verified> {
  const outcome = await verdictFor(ctx);
  if (outcome.reasons.length > 0 && !outcome.regression) {
    return hard(outcome.reasons.join("; "), false);
  }
  const staging = await ctx.tools.getOpenIssues(ctx.config.STAGING_SONAR_PROJECT_KEY, ctx.sonar);
  if (!staging.ok) {
    return hard(`sonar: could not read the staging issues (${staging.reason}): ${staging.message}`, false);
  }
  const present = new Set(staging.issues.map(identity));
  const unresolved = job.group.issues.filter((issue) => present.has(identity(issue)));
  const resolved = job.group.issues.filter((issue) => !present.has(identity(issue)));
  const fresh = newFindings(staging.issues, job.baseline);
  const metric = TYPE_METRIC[job.group.type];
  const diff = outcome.diffs.find((entry) => entry.metric === metric);
  const notDown = diff !== undefined && !(diff.candidate !== undefined && diff.baseline !== undefined && diff.candidate < diff.baseline);
  const stillStaging = staging.issues.filter((s) => unresolved.some((u) => identity(u) === identity(s)));
  const flows = await flowLines(ctx, stillStaging);
  const lines = [
    ...outcome.reasons,
    ...fresh.map((f) => `new issue: ${describeFinding(f)}`),
    ...unresolved.map((f) => `still reported: ${describeFinding(f)}`),
    ...flows,
  ];
  if (outcome.regression || unresolved.length > 0 || notDown) {
    const why = outcome.regression ? outcome.reasons.join("; ") : unresolved.length > 0 ? `${unresolved.length} issue(s) still reported` : `${metric} did not go down`;
    return { ok: false, reason: `sonar: ${why}`, retry: lines.length > 0 ? lines : [`${metric} did not go down`], remember: true };
  }
  return { ok: true, diffs: outcome.diffs, resolved };
}

async function verifyFix(ctx: RunContext, job: Job): Promise<Verified> {
  const failure = (await guardChanges(ctx, job)) ?? (await checkChanges(ctx, job));
  if (failure !== undefined) {
    return failure;
  }
  const committed = await ctx.tools.commitAll(ctx.config.TARGET_REPO_PATH, job.title, GIT_LIMITS);
  if (!committed.ok) {
    return hard(`Could not commit the fix: ${outputOf(committed).slice(-300)}`, false);
  }
  return scanChanges(ctx, job);
}

const MAX_FLOWS = 3;
const MAX_STEPS = 12;

/** Every step of each issue's data flow with its file, line and code, as SonarQube reports it. */
export async function flowLines(ctx: RunContext, issues: readonly OpenIssue[]): Promise<string[]> {
  const lines: string[] = [];
  for (const issue of issues) {
    for (const [index, flow] of (issue.flows ?? []).slice(0, MAX_FLOWS).entries()) {
      lines.push(`Flow ${index + 1} of ${issue.rule} at ${issue.file}:${issue.line ?? "?"}:`);
      for (const [at, step] of flow.slice(0, MAX_STEPS).entries()) {
        const from = step.line ?? 1;
        const code = await ctx.tools.getSourceLines(step.component, from, step.endLine ?? from, ctx.sonar);
        lines.push(`  ${at + 1}. ${step.file}:${from}${step.message === "" ? "" : ` ${step.message}`}`);
        if (code.ok) {
          lines.push(...code.text.split("\n").map((line) => `     ${line}`));
        }
      }
    }
  }
  return lines;
}

async function ask(ctx: RunContext, job: Job, prompt: string, resume: boolean): Promise<TirionResult> {
  const options: FixOptions = {
    runId: sessionScope(ctx),
    pkg: `sonar-${job.group.rule.replace(/[^A-Za-z0-9._-]/g, "-")}`,
    from: job.hash,
    to: "janitor",
    repoPath: ctx.config.TARGET_REPO_PATH,
    prompt: redact(ctx, prompt),
    timeoutSec: ctx.config.TIRION_TIMEOUT_SEC,
    callsRemaining: remainingCalls(ctx),
  };
  await transition(ctx, (state) => addJanitorUse(state, { calls: 1 }));
  let result = await (resume ? ctx.tools.resumeFix(options) : ctx.tools.startFix(options));
  if (result.reason === "session-collision" && !resume) {
    result = await ctx.tools.resumeFix(options); // this run's own earlier session
  }
  if (isTerminalForRun(result.reason)) {
    ctx.flags.tirionDisabled = true;
  }
  job.sessionId = result.sessionId;
  job.costUsd += result.estimatedUsd;
  job.durationMs += result.durationMs;
  return result;
}

async function giveUp(ctx: RunContext, job: Job, raw: string, remember: "no-change" | "gave-up" | false, stop = false): Promise<Step> {
  const reason = redact(ctx, raw);
  await rollback(ctx, job.branch);
  await report(ctx, "system", "janitor_issue_failed", { ...fieldsOf(ctx, job), message: reason, costUsd: job.costUsd, durationMs: job.durationMs });
  if (remember !== false) {
    await recordDiagnosis(ctx.dataDir, diagnosisSubject(job.group), {
      reason,
      fingerprint: job.fingerprint,
      now: ctx.now(),
      verdict: remember,
      ...(job.sessionId === undefined ? {} : { sessionId: job.sessionId }),
    });
  }
  return stop ? "stop" : "failed";
}

async function publish(ctx: RunContext, job: Job, verified: Extract<Verified, { ok: true }>): Promise<Step> {
  const repo = ctx.config.TARGET_REPO_PATH;
  const pushed = await ctx.tools.push(repo, job.branch, NETWORK_GIT_LIMITS);
  if (!pushed.ok) {
    return giveUp(ctx, job, "The fixed branch could not be pushed.", false);
  }
  const project = ctx.config.TARGET_SONAR_PROJECT_KEY;
  const body = janitorBody({
    ruleKey: job.group.rule,
    ruleName: job.ruleName,
    file: job.group.file,
    diffs: verified.diffs,
    resolved: verified.resolved.map((issue) => ({ key: issue.key, line: issue.line, message: issue.message, url: issueUrl(project, issue.key) })),
    explanation: job.note.slice(0, NOTE_MAX),
    behaviourChange: behaviourChange(job.note),
  });
  const pr = await ctx.tools.openPullRequest(
    repo,
    { repoSlug: ctx.config.TARGET_REPO_SLUG, branch: job.branch, base: ctx.baseBranch, title: redact(ctx, job.title), body: redact(ctx, body) },
    NETWORK_GIT_LIMITS,
  );
  if (!pr.ok) {
    return giveUp(ctx, job, `The fix passed SonarQube but \`gh pr create\` failed (${pr.reason}).`, false);
  }
  await report(ctx, "system", "janitor_issue_fixed", {
    ...fieldsOf(ctx, job),
    prUrl: pr.url,
    message: job.note.slice(0, 1000) || "(no explanation)",
    costUsd: job.costUsd,
    durationMs: job.durationMs,
  });
  await returnToMain(ctx, job.branch);
  return "fixed";
}

/** The branch's whole change against the base branch (commits and working tree); undefined when git cannot say. */
async function branchPatch(ctx: RunContext): Promise<string | undefined> {
  const changes = await ctx.tools.inspectChanges(ctx.config.TARGET_REPO_PATH, GIT_LIMITS, ctx.baseBranch);
  return changes.ok ? changes.patch : undefined;
}

async function attempts(ctx: RunContext, job: Job, firstPrompt: string): Promise<Step> {
  let prompt = firstPrompt;
  let lastReason = "";
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const blocked = tirionBlocked(ctx);
    if (blocked !== undefined) {
      return giveUp(ctx, job, blocked, false, true);
    }
    const before = await branchPatch(ctx);
    const result = await ask(ctx, job, prompt, attempt > 1);
    if (!result.ok) {
      return giveUp(ctx, job, `Tirion could not fix it (${result.reason}): ${result.message}`, false, ctx.flags.tirionDisabled);
    }
    job.note = result.finalText.trim();
    const after = await branchPatch(ctx);
    if (after === "") {
      return giveUp(ctx, job, `Tirion examined the issue and made no changes: ${job.note.slice(0, 600) || "(no explanation given)"}`, "no-change");
    }
    if (attempt > 1 && before !== undefined && before === after) {
      return giveUp(ctx, job, `${lastReason}; Tirion's retry changed nothing`, "gave-up");
    }
    const verified = await verifyFix(ctx, job);
    if (verified.ok) {
      return publish(ctx, job, verified);
    }
    if (verified.retry === undefined || attempt === MAX_ATTEMPTS) {
      const suffix = verified.retry === undefined ? "" : ` after ${attempt} Tirion attempt${attempt === 1 ? "" : "s"}`;
      return giveUp(ctx, job, `${verified.reason}${suffix}`, verified.remember ? "gave-up" : false);
    }
    lastReason = verified.reason;
    prompt = buildJanitorFeedbackPrompt(verified.retry);
  }
  return "failed";
}

/** Once per run, say why an already-diagnosed group is left alone. */
async function noteSkipped(ctx: RunContext, job: Job, message: string): Promise<void> {
  const seen = (ctx.flags.janitorNoted ??= new Set<string>());
  if (!seen.has(job.branch)) {
    seen.add(job.branch);
    await report(ctx, "system", "janitor_issue_failed", { ...fieldsOf(ctx, job), message });
  }
}

async function prepare(ctx: RunContext, group: IssueGroup, baseline: OpenIssue[]): Promise<Job | Step> {
  const repo = ctx.config.TARGET_REPO_PATH;
  const branch = groupBranch(group);
  const open = await ctx.tools.findOpenPullRequest(repo, { repoSlug: ctx.config.TARGET_REPO_SLUG, branch, base: ctx.baseBranch }, NETWORK_GIT_LIMITS);
  if (!open.ok) {
    await report(ctx, "system", "warning", { message: `sonar-janitor: could not check for an open PR for ${branch}` });
    return "skipped";
  }
  if (open.url !== undefined) {
    return "skipped";
  }
  const first = Math.min(...group.issues.map((issue) => issue.line ?? 1));
  const last = Math.max(...group.issues.map((issue) => issue.endLine ?? issue.line ?? first + 30));
  const read = await ctx.tools.readSnippet(repo, group.file, first, last);
  const rule = await ctx.tools.getRule(group.rule, ctx.sonar);
  const ruleName = rule.ok ? rule.rule.name : group.rule;
  const hash = read.ok ? read.hash : "unreadable";
  const keys = group.issues.map((issue) => issue.key).sort((a, b) => a.localeCompare(b, "en")).join(",");
  const job: Job = {
    group, branch, hash: hash.slice(0, 8), fingerprint: shortHash(`${keys}\0${hash}`), ruleName,
    ruleDescription: rule.ok ? rule.rule.description : "",
    title: `fix(sonar): ${ruleName} in ${group.file}`, snippet: read.ok ? read.text : "", scripts: [], baseline,
    note: "", sessionId: undefined, costUsd: 0, durationMs: 0,
  };
  const known = await findDiagnosis(ctx.dataDir, diagnosisSubject(group), job.fingerprint);
  if (known !== undefined) {
    await noteSkipped(ctx, job, `Needs you since ${known.firstSeen.slice(0, 10)}: ${known.reason}`);
    return "skipped";
  }
  return job;
}

async function fixGroup(ctx: RunContext, group: IssueGroup, baseline: OpenIssue[]): Promise<Step> {
  const repo = ctx.config.TARGET_REPO_PATH;
  const prepared = await prepare(ctx, group, baseline);
  if (typeof prepared === "string") {
    return prepared;
  }
  const job = prepared;
  await report(ctx, "system", "janitor_issue_started", fieldsOf(ctx, job));
  const scripts = await ctx.tools.readScripts(repo);
  if (!scripts.ok) {
    return giveUp(ctx, job, `Could not read the target's package.json: ${scripts.message}`, false);
  }
  job.scripts = scripts.scripts;
  await ensureManager(ctx);
  const cleaned = await ctx.tools.cleanUntracked(repo, GIT_LIMITS);
  const branch = cleaned.ok ? await ctx.tools.createBranch(repo, job.branch, ctx.baseBranch, GIT_LIMITS) : cleaned;
  if (!branch.ok) {
    return giveUp(ctx, job, `Could not create the branch ${job.branch}.`, false);
  }
  const restored = await restoreDependencies(ctx);
  if (restored !== undefined) {
    return giveUp(ctx, job, restored, false);
  }
  const flows = await flowLines(ctx, group.issues);
  const prompt = buildJanitorPrompt({
    ruleKey: group.rule,
    ruleName: job.ruleName,
    description: job.ruleDescription,
    file: group.file,
    issues: group.issues.map((issue) => ({ line: issue.line, endLine: issue.endLine, message: issue.message })),
    snippet: job.snippet,
    flows,
  });
  return attempts(ctx, job, prompt);
}

/** Sonar issues on the base branch, fixed one root cause at a time, each proven by a staging scan. */
export const sonarJanitorJob: PatrolJob = {
  name: "sonar-janitor",
  async run(ctx) {
    const cap = ctx.config.JANITOR_MAX_ISSUES_PER_RUN;
    let left = cap - (ctx.holder.state.janitor?.issues ?? 0);
    if (left <= 0) {
      return { queued: 0, message: cap === 0 ? "off" : "issue cap reached" };
    }
    const fetched = await ctx.tools.getOpenIssues(ctx.config.TARGET_SONAR_PROJECT_KEY, ctx.sonar);
    if (!fetched.ok) {
      return { queued: 0, message: `could not read Sonar issues (${fetched.reason}): ${fetched.message}` };
    }
    const tally = { fixed: 0, failed: 0, skipped: 0 };
    let stopped = false;
    for (const group of groupIssues(orderIssues(fetched.issues))) {
      if (left <= 0 || stopped) break;
      const part = truncateGroup(group, left);
      const step = await fixGroup(ctx, part, fetched.issues);
      if (step === "skipped") {
        tally.skipped += 1;
        continue;
      }
      left -= part.issues.length;
      await transition(ctx, (state) => addJanitorUse(state, { issues: part.issues.length }));
      stopped = step === "stop";
      if (step === "fixed") tally.fixed += 1;
      else tally.failed += 1;
    }
    const total = fetched.issues.length;
    return { queued: 0, message: `${total} open issue(s): ${tally.fixed} fixed, ${tally.failed} failed, ${tally.skipped} skipped${stopped ? ", stopped (Tirion unavailable)" : ""}` };
  },
};
