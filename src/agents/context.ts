import type { Config } from "../config.js";
import {
  applyAndSave,
  type Item,
  type RunState,
  type Transition,
} from "../state/state.js";
import {
  checkout,
  commitAll,
  createBranch,
  deleteBranch,
  deleteRemoteBranch,
  push,
  resetHard,
  detectBaseBranch,
  treeSnapshot,
  changedFiles,
  trackedFiles,
  cleanUntracked,
  inspectChanges,
  fetchBranch,
  branchPatch,
  applyPatch,
  showFile,
  headCommit,
  conflictMarkers,
  mergeBase,
} from "../tools/git.js";
import { applyDependencyChanges } from "../tools/manifest.js";
import { audit } from "../tools/audit.js";
import { editPullRequest, findOpenPullRequest, listOpenPullRequests, openPullRequest } from "../tools/gh.js";
import { installedMismatches, readLocked } from "../tools/lockfile.js";
import { addExact, addExactGroup, viewDeprecation, install, outdated, readPinned, readScripts, runScript, uninstall, updateLockfile, verifyLockfile } from "../tools/npm.js";
import { packageInUse } from "../tools/usage.js";
import { fingerprintTarget } from "./fingerprint.js";
import { ensureLocalExcludes } from "../tools/exclude.js";
import { readScanDirs, scanCandidate } from "../tools/scanner.js";
import { readSnippet } from "../tools/snippet.js";
import { getHotspots, getIssues, getMeasures, getOpenIssues, getRule, getSourceLines, waitForCeTask, type SonarConfig } from "../tools/sonar.js";
import { resumeFix, startFix } from "../tools/tirion.js";
import { scrubSecrets } from "../tools/util.js";

export const GIT_LIMITS = { timeoutMs: 120_000 };
export const NETWORK_GIT_LIMITS = { timeoutMs: 180_000 };
export const NPM_LIMITS = { timeoutMs: 120_000 };
export const INSTALL_LIMITS = { timeoutMs: 15 * 60_000 };
export const SCRIPT_LIMITS = { timeoutMs: 20 * 60_000 };
export const COVERAGE_LIMITS = { timeoutMs: 20 * 60_000 };
export const SCANNER_LIMITS = { timeoutMs: 20 * 60_000 };
export const AUDIT_LIMITS = { timeoutMs: 90_000 };
export const SONAR_WAIT_MS = 30 * 60_000;
export const SONAR_POLL_MS = 15_000;

/** Every external effect the agents use, so tests can replace them. */
export interface Tools {
  audit: typeof audit;
  outdated: typeof outdated;
  createBranch: typeof createBranch;
  checkout: typeof checkout;
  resetHard: typeof resetHard;
  detectBaseBranch: typeof detectBaseBranch;
  deleteBranch: typeof deleteBranch;
  deleteRemoteBranch: typeof deleteRemoteBranch;
  push: typeof push;
  commitAll: typeof commitAll;
  addExact: typeof addExact;
  addExactGroup: typeof addExactGroup;
  viewDeprecation: typeof viewDeprecation;
  install: typeof install;
  runScript: typeof runScript;
  readScripts: typeof readScripts;
  treeSnapshot: typeof treeSnapshot;
  changedFiles: typeof changedFiles;
  trackedFiles: typeof trackedFiles;
  inspectChanges: typeof inspectChanges;
  readSnippet: typeof readSnippet;
  getOpenIssues: typeof getOpenIssues;
  getRule: typeof getRule;
  cleanUntracked: typeof cleanUntracked;
  readLocked: typeof readLocked;
  installedMismatches: typeof installedMismatches;
  getSourceLines: typeof getSourceLines;
  verifyLockfile: typeof verifyLockfile;
  uninstall: typeof uninstall;
  packageInUse: typeof packageInUse;
  readScanDirs: typeof readScanDirs;
  startFix: typeof startFix;
  resumeFix: typeof resumeFix;
  ensureLocalExcludes: typeof ensureLocalExcludes;
  fingerprintTarget: typeof fingerprintTarget;
  scanCandidate: typeof scanCandidate;
  waitForCeTask: typeof waitForCeTask;
  getMeasures: typeof getMeasures;
  getIssues: typeof getIssues;
  getHotspots: typeof getHotspots;
  readPinned: typeof readPinned;
  openPullRequest: typeof openPullRequest;
  findOpenPullRequest: typeof findOpenPullRequest;
  listOpenPullRequests: typeof listOpenPullRequests;
  editPullRequest: typeof editPullRequest;
  fetchBranch: typeof fetchBranch;
  branchPatch: typeof branchPatch;
  applyPatch: typeof applyPatch;
  showFile: typeof showFile;
  headCommit: typeof headCommit;
  conflictMarkers: typeof conflictMarkers;
  mergeBase: typeof mergeBase;
  updateLockfile: typeof updateLockfile;
  applyDependencyChanges: typeof applyDependencyChanges;
}

export const realTools: Tools = {
  audit,
  outdated,
  createBranch,
  checkout,
  resetHard,
  detectBaseBranch,
  deleteBranch,
  deleteRemoteBranch,
  push,
  commitAll,
  addExact,
  addExactGroup,
  viewDeprecation,
  install,
  runScript,
  readScripts,
  treeSnapshot,
  changedFiles,
  trackedFiles,
  inspectChanges,
  readSnippet,
  getOpenIssues,
  getRule,
  cleanUntracked,
  readLocked,
  installedMismatches,
  getSourceLines,
  verifyLockfile,
  uninstall,
  packageInUse,
  readScanDirs,
  startFix,
  resumeFix,
  ensureLocalExcludes,
  fingerprintTarget,
  scanCandidate,
  waitForCeTask,
  getMeasures,
  getIssues,
  getHotspots,
  readPinned,
  openPullRequest,
  findOpenPullRequest,
  listOpenPullRequests,
  editPullRequest,
  fetchBranch,
  branchPatch,
  applyPatch,
  showFile,
  headCommit,
  conflictMarkers,
  mergeBase,
  updateLockfile,
  applyDependencyChanges,
};

export interface RunContext {
  config: Config;
  runId: string;
  /** The target's base branch (config or detected); every reset, branch and PR base uses it. */
  baseBranch: string;
  dataDir: string;
  eventsPath: string;
  tools: Tools;
  sonar: SonarConfig;
  now: () => Date;
  holder: { state: RunState };
  flags: {
    tirionDisabled: boolean;
    ready: boolean;
    /** Set once job_finished is being written; heartbeats stop, the state flips when all is on disk. */
    finishing?: boolean | undefined;
    tirionSummary?: string | undefined;
    prTitle?: string | undefined;
    prNote?: string | undefined;
    /** True when Tirion repaired a failure (not merely reviewed the upgrade). */
    repaired?: boolean | undefined;
    /** The Tirion review of the current candidate; undefined until the reviewer has run. */
    review?: { outcome: "changed" | "no-change" | "skipped"; note: string } | undefined;
    /** The patrol cycle being run, for its step. */
    patrolCycle?: number | undefined;
    /** Janitor groups already reported as left alone this run (no repeat events). */
    janitorNoted?: Set<string> | undefined;
    /** Packages upgraded together with the current item (peer-dependency group). */
    group?: string[] | undefined;
    /** Fingerprint of the target (tests + lock entry) taken on main before this item's branch. */
    fingerprint?: string | undefined;
  };
  /** Injectable for tests; defaults to a real timer. */
  sleep?: (ms: number) => Promise<void>;
}

/** Applies a pure transition and persists it; an invalid transition is a bug, so it throws. */
export async function transition(
  ctx: RunContext,
  change: (state: RunState) => Transition,
): Promise<void> {
  const result = await applyAndSave(ctx.holder.state, change, ctx.dataDir);
  if (!result.ok) {
    throw new Error(`invalid state transition: ${result.message}`);
  }
  ctx.holder.state = result.state;
}

export interface SerialTransitions {
  /** Queues a transition behind the ones already added; returns at once. */
  add(change: (state: RunState) => Transition): void;
  /** Waits for every queued transition; rethrows the first failure. */
  settle(): Promise<void>;
}

/**
 * Transitions fired from a synchronous callback (e.g. a child's spawn), applied one at a time in
 * order: none reads a state an earlier one is still saving, and a failure is never an unhandled
 * rejection while the caller is busy elsewhere.
 */
export function serialTransitions(ctx: RunContext): SerialTransitions {
  let chain: Promise<void> = Promise.resolve();
  const errors: Error[] = [];
  return {
    add(change) {
      chain = chain
        .then(() => transition(ctx, change))
        .catch((error: unknown) => {
          errors.push(error instanceof Error ? error : new Error(String(error)));
        });
    },
    async settle() {
      await chain;
      const [first] = errors;
      if (first !== undefined) {
        throw first;
      }
    },
  };
}

/** Nightshift's own secrets, as configured: never in an event, a Tirion prompt, a PR or a commit. */
export function secretsOf(ctx: Pick<RunContext, "config" | "sonar">): string[] {
  return [ctx.config.SONAR_TOKEN, ctx.config.OMEGA_STORE_KEY, ctx.sonar.token];
}

/** Free text (test output, Tirion's notes, a skip reason) with every configured secret masked. */
export function redact(ctx: Pick<RunContext, "config" | "sonar">, text: string): string {
  return scrubSecrets(text, secretsOf(ctx));
}

/** Scope for Tirion session ids: the run plus its random instance, so reruns never share sessions. */
export function sessionScope(ctx: Pick<RunContext, "runId" | "holder">): string {
  const { instanceId } = ctx.holder.state;
  return instanceId === undefined ? ctx.runId : `${ctx.runId}-${instanceId}`;
}

/** The one package currently being processed: the first item that is not finished. */
export function activeItem(ctx: RunContext): Item | undefined {
  return ctx.holder.state.items.find(
    (item) => item.status === "pending" || item.status === "in_progress",
  );
}

export function findItem(ctx: RunContext, pkg: string, to?: string): Item | undefined {
  return ctx.holder.state.items.findLast((item) => item.pkg === pkg && (to === undefined || item.to === to));
}

export function itemFields(item: Item): Pick<Item, "pkg" | "from" | "to" | "bump"> {
  return { pkg: item.pkg, from: item.from, to: item.to, bump: item.bump };
}

/** The optional severity/advisories fields for events about an item; empty when it has none. */
export function securityFields(item: Pick<Item, "security">): { severity?: NonNullable<Item["security"]>["severity"]; advisories?: NonNullable<Item["security"]>["advisories"] } {
  return item.security === undefined ? {} : { severity: item.security.severity, advisories: item.security.advisories };
}

export function branchFor(item: Pick<Item, "pkg" | "to">): string {
  const raw = `nightshift/${item.pkg.replace(/^@/, "")}-${item.to}`;
  return raw.replace(/[^A-Za-z0-9._/-]/g, "-");
}
