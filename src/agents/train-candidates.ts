import { SEVERITY_RANK, type Severity } from "../state/security.js";
import type { TrainEntry, TrainPackage } from "../state/train.js";
import type { OpenPullRequest } from "../tools/gh.js";
import { OWN_BRANCH_PREFIX } from "../tools/git.js";
import { dependencyChanges, type DependencyChange } from "../tools/manifest.js";
import { classifyBump, pinnedVersion, type Bump } from "../tools/npm.js";
import { GIT_LIMITS, NETWORK_GIT_LIMITS, branchFor, type RunContext } from "./context.js";

export const TRAIN_PREFIX = `${OWN_BRANCH_PREFIX}merge-train-`;

export function trainBranch(date: string): string {
  return `${TRAIN_PREFIX}${date}`;
}

/** One open PR, read: what it changes in package.json and elsewhere. */
export interface Candidate {
  number: number;
  title: string;
  url: string;
  head: string;
  changes: DependencyChange[];
  severity?: Severity;
  bump?: Bump;
  patch: string;
  files: string[];
}

/** Night Shift's own PRs with green checks, never the train's own. */
export function eligiblePrs(prs: readonly OpenPullRequest[]): OpenPullRequest[] {
  return prs.filter((pr) => pr.green && pr.head.startsWith(OWN_BRANCH_PREFIX) && !pr.head.startsWith(TRAIN_PREFIX));
}

const BUMP_RANK: Readonly<Record<Bump, number>> = { patch: 0, minor: 1, major: 2 };
const LAST = 9;

const TEST_PACKAGE = /^(jest|jest-.+|@jest\/.+|babel-jest|ts-jest|@types\/jest|vitest|@vitest\/.+|mocha|@types\/mocha|chai|sinon|nyc|c8|supertest|ava|jasmine)$/;
const TEST_CONFIG = /(^|\/)(jest|vitest|karma|ava)\.(config|setup)[^/]*$|(^|\/)\.(mocharc|nycrc|c8rc)[^/]*$|(^|\/)setupTests\.[^/]+$/;

/** A PR that upgrades a test runner or its plugins, or changes test configuration. */
export function isTestTooling(candidate: Partial<Pick<Candidate, "changes" | "files">>): boolean {
  return (candidate.changes ?? []).some((change) => TEST_PACKAGE.test(change.pkg)) || (candidate.files ?? []).some((file) => TEST_CONFIG.test(file));
}

type Orderable = Pick<Candidate, "number" | "severity" | "bump"> & Partial<Pick<Candidate, "changes" | "files">>;

/**
 * Test tooling first (later PRs then build on the new test config and conflict less), then security
 * (most severe first), then patch, minor, major, then PR number.
 */
export function orderCandidates<T extends Orderable>(list: readonly T[]): T[] {
  const tooling = (entry: T): number => (isTestTooling(entry) ? 0 : 1);
  const severity = (entry: T): number => (entry.severity === undefined ? LAST : SEVERITY_RANK[entry.severity]);
  const bump = (entry: T): number => (entry.bump === undefined ? LAST : BUMP_RANK[entry.bump]);
  return [...list].sort((a, b) => tooling(a) - tooling(b) || severity(a) - severity(b) || bump(a) - bump(b) || a.number - b.number);
}

/** The largest bump among the changed dependencies; undefined when none is a plain upgrade. */
export function bumpOf(changes: readonly DependencyChange[]): Bump | undefined {
  const bumps = changes.flatMap((change) => {
    const from = pinnedVersion(change.from);
    const to = pinnedVersion(change.to);
    const bump = from === undefined || to === undefined ? undefined : classifyBump(from, to);
    return bump === undefined ? [] : [bump];
  });
  return bumps.sort((a, b) => BUMP_RANK[b] - BUMP_RANK[a])[0];
}

/** The severity the night recorded for the PR's item; a `security:` title alone means at least high. */
export function severityFor(ctx: Pick<RunContext, "holder">, pr: Pick<OpenPullRequest, "head" | "title">): Severity | undefined {
  const item = ctx.holder.state.items.findLast((entry) => (entry.branch ?? branchFor(entry)) === pr.head && entry.security !== undefined);
  if (item?.security !== undefined) {
    return item.security.severity;
  }
  return pr.title.startsWith("security:") ? "high" : undefined;
}

export function packagesOf(changes: readonly DependencyChange[]): TrainPackage[] {
  return changes.map((change) => ({
    pkg: change.pkg,
    ...(change.from === undefined ? {} : { from: change.from }),
    ...(change.to === undefined ? {} : { to: change.to }),
  }));
}

export type Loaded = { ok: true; candidate: Candidate } | { ok: false; reason: string };

function failed(what: string, result: { reason: string; message?: string; stderr?: string }): Loaded {
  const detail = result.message ?? result.stderr?.trim().slice(-300) ?? "";
  return { ok: false, reason: `${what} (${result.reason}${detail === "" ? "" : `: ${detail}`})` };
}

/** Fetches the PR's branch and reads its dependency changes (against where it started) and its other changes. */
export async function loadCandidate(ctx: RunContext, pr: OpenPullRequest): Promise<Loaded> {
  const repo = ctx.config.TARGET_REPO_PATH;
  const fetched = await ctx.tools.fetchBranch(repo, pr.head, NETWORK_GIT_LIMITS);
  if (!fetched.ok) {
    return failed(`could not fetch ${pr.head}`, fetched);
  }
  const ref = `origin/${pr.head}`;
  const start = await ctx.tools.mergeBase(repo, ctx.baseBranch, ref, GIT_LIMITS);
  if (!start.ok) {
    return failed(`could not find where ${pr.head} left ${ctx.baseBranch}`, start);
  }
  const before = await ctx.tools.showFile(repo, start.sha, "package.json", GIT_LIMITS);
  const after = await ctx.tools.showFile(repo, ref, "package.json", GIT_LIMITS);
  const changes = before.ok && after.ok ? dependencyChanges(before.text, after.text) : undefined;
  if (changes === undefined) {
    return { ok: false, reason: `could not read the package.json of ${pr.head}` };
  }
  const patch = await ctx.tools.branchPatch(repo, ctx.baseBranch, ref, GIT_LIMITS);
  if (!patch.ok) {
    return failed(`could not diff ${pr.head}`, patch);
  }
  const severity = severityFor(ctx, pr);
  const bump = bumpOf(changes);
  const candidate: Candidate = {
    number: pr.number, title: pr.title, url: pr.url, head: pr.head, changes, patch: patch.patch, files: patch.files,
    ...(severity === undefined ? {} : { severity }),
    ...(bump === undefined ? {} : { bump }),
  };
  return { ok: true, candidate };
}

/** The record of a PR left out of the train, with the reason. */
export function excludedEntry(candidate: Pick<Candidate, "number" | "title" | "url" | "head"> & Partial<Candidate>, reason: string): TrainEntry {
  return {
    number: candidate.number, title: candidate.title, url: candidate.url, head: candidate.head,
    status: "excluded", reason, packages: packagesOf(candidate.changes ?? []), byTirion: false, files: candidate.files ?? [],
    ...(candidate.severity === undefined ? {} : { severity: candidate.severity }),
    ...(candidate.bump === undefined ? {} : { bump: candidate.bump }),
  };
}
