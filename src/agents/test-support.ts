import { mkdtempSync, rmSync } from "node:fs";
import { readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi, type Mock } from "vitest";
import type { Config } from "../config.js";
import { saveState, withQueue, type QueueItem, type RunState } from "../state/state.js";
import type { NightEvent } from "../state/events.js";
import type { RunFailure, RunOk } from "../tools/exec.js";
import type { TirionResult } from "../tools/tirion.js";
import type { RunContext, Tools } from "./context.js";

export const CONFIG: Config = {
  TARGET_REPO_PATH: "/target",
  TARGET_REPO_SLUG: "sans-creator/orders-api",
  SONAR_TOKEN: "tok",
  SONAR_ORG: "sans-creator",
  SONAR_REGION: "eu",
  SONAR_PROJECT_KEY: "sans-creator_nightshift",
  TARGET_SONAR_PROJECT_KEY: "sans-creator_orders-api",
  STAGING_SONAR_PROJECT_KEY: "sans-creator_orders-api-staging",
  MAX_ITEMS_PER_RUN: 50,
  JANITOR_MAX_ISSUES_PER_RUN: 5,
  NIGHT_WINDOW_HOURS: 0,
  PATROL_INTERVAL_MIN: 30,
  COVERAGE_TOLERANCE_PCT: 1,
  TIRION_TIMEOUT_SEC: 600,
  MAX_TIRION_CALLS_PER_RUN: 10,
  MAX_TIRION_ATTEMPTS_PER_PKG: 2,
  MERGE_TRAIN: "off",
  MERGE_TRAIN_MAX_TIRION: 3,
  MERGE_TRAIN_MAX_MINUTES: 120,
  MERGE_TRAIN_MAX_SCANS: 4,
  RUN_BUDGET_USD: 5,
  HEARTBEAT_INTERVAL_SEC: 300,
  WORKER_IDLE_TIMEOUT_SEC: 25200,
  OMEGA_STORE_KEY: Buffer.alloc(32, 7).toString("base64"),
};

export const BASE_MEASURES = {
  bugs: 0,
  vulnerabilities: 0,
  security_hotspots: 0,
  code_smells: 3,
  reliability_rating: 1,
  security_rating: 1,
  sqale_rating: 1,
  coverage: 88.4,
};

export const AXIOS: QueueItem = { pkg: "axios", from: "0.27.2", to: "1.7.9", bump: "major" };

export const ok: RunOk = { ok: true, stdout: "", stderr: "", durationMs: 1, truncated: false };
export const failed: RunFailure = {
  ok: false,
  reason: "nonzero-exit",
  exitCode: 1,
  stdout: "3 tests failed",
  stderr: "",
  durationMs: 1,
  truncated: false,
};

/** A Tirion call made in review mode (see buildReviewPrompt). */
export const isReview = (options: { prompt: string } | undefined): boolean => options?.prompt.startsWith("Review the upgrade") === true;

export function tirionOk(): TirionResult {
  return {
    ok: true,
    reason: "ok",
    sessionId: "s",
    finalText: "fixed",
    exitCode: 0,
    exitClassification: "success",
    toolCalls: 1,
    estimatedUsd: 0.02,
    subscriptionCoveredUsd: 0,
    permissionLines: [],
    durationMs: 5,
    raw: {},
    callsUsed: 1,
    message: "",
    rawText: "",
  };
}

export function tirionFailed(reason: "rate-limited" | "timeout"): TirionResult {
  return { ...tirionOk(), ok: false, reason, message: "boom", rawText: "raw" };
}

export type MockTools = { [K in keyof Tools]: Mock<Tools[K]> };

export function makeTools(): MockTools {
  let patches = 0;
  const git = () => vi.fn().mockResolvedValue(ok);
  const repairCalls = (): number =>
    [...tools.startFix.mock.calls, ...tools.resumeFix.mock.calls].filter(([options]) => !isReview(options)).length;
  const tools = {
    audit: vi.fn().mockResolvedValue({ ok: true, advisories: [], durationMs: 1 }),
    outdated: vi.fn().mockResolvedValue({
      ok: true,
      durationMs: 1,
      unclassified: [],
      packages: [
        { name: "zod", current: "3.0.0", wanted: "3.0.0", latest: "4.0.0", bump: "major" },
        { name: "lodash", current: "4.17.20", wanted: "4.17.21", latest: "4.17.21", bump: "patch" },
        { name: "chalk", current: "5.0.0", wanted: "5.1.0", latest: "5.1.0", bump: "minor" },
      ],
    }),
    createBranch: git(),
    checkout: git(),
    resetHard: git(),
    detectBaseBranch: vi.fn().mockResolvedValue({ ...ok, branch: "main" }),
    deleteBranch: git(),
    deleteRemoteBranch: git(),
    push: git(),
    commitAll: git(),
    addExact: git(),
    addExactGroup: git(),
    viewDeprecation: vi.fn().mockResolvedValue({ ok: true, deprecated: undefined }),
    install: git(),
    runScript: git(),
    readScripts: vi.fn().mockResolvedValue({ ok: true, scripts: ["start", "test", "lint", "build"] }),
    treeSnapshot: vi.fn().mockImplementation(async () => ({ ...ok, snapshot: `snapshot-${repairCalls()}` })),
    startFix: vi.fn().mockResolvedValue(tirionOk()),
    resumeFix: vi.fn().mockResolvedValue(tirionOk()),
    changedFiles: vi.fn().mockResolvedValue({ ...ok, files: ["package.json", "package-lock.json"] }),
    trackedFiles: vi.fn().mockResolvedValue({ ...ok, files: ["package.json", "package-lock.json", "src"] }),
    cleanUntracked: git(),
    inspectChanges: vi.fn().mockImplementation(async () => ({ ...ok, added: "+fixed", modified: [], deleted: [], patch: `patch-${(patches += 1)}` })),
    installedMismatches: vi.fn().mockResolvedValue([]),
    getSourceLines: vi.fn().mockResolvedValue({ ok: true, text: "5: code" }),
    readSnippet: vi.fn().mockResolvedValue({ ok: true, text: "12: bad();", hash: "filehash1" }),
    getOpenIssues: vi.fn().mockResolvedValue({ ok: true, issues: [] }),
    getRule: vi.fn().mockResolvedValue({ ok: true, rule: { name: "NoSQL injection", description: "Do not build queries from input." } }),
    readLocked: vi.fn().mockResolvedValue({ ok: true, versions: {} }),
    verifyLockfile: git(),
    uninstall: git(),
    packageInUse: vi.fn().mockResolvedValue(true),
    readScanDirs: vi.fn().mockResolvedValue({ sources: ["src"], tests: ["test"] }),
    findOpenPullRequest: vi.fn().mockResolvedValue({ ok: true, url: undefined }),
    fingerprintTarget: vi.fn().mockResolvedValue("fp-1"),
    ensureLocalExcludes: vi.fn().mockResolvedValue({ ok: true, added: [] }),
    scanCandidate: vi.fn().mockResolvedValue({ ok: true, taskId: "task-1" }),
    waitForCeTask: vi.fn().mockResolvedValue({ ok: true }),
    getIssues: vi.fn().mockResolvedValue({ ok: true, findings: [] }),
    getHotspots: vi.fn().mockResolvedValue({ ok: true, findings: [] }),
    readPinned: vi.fn().mockResolvedValue({ ok: true, versions: {} }),
    getMeasures: vi.fn().mockResolvedValue({ ok: true, measures: { ...BASE_MEASURES } }),
    openPullRequest: vi.fn().mockResolvedValue({ ok: true, url: "https://github.com/o/r/pull/1" }),
    listOpenPullRequests: vi.fn().mockResolvedValue({ ok: true, prs: [] }),
    editPullRequest: vi.fn().mockImplementation(async (_cwd: string, input: { url: string }) => ({ ok: true, url: input.url })),
    fetchBranch: git(),
    branchPatch: vi.fn().mockResolvedValue({ ...ok, patch: "", files: [] }),
    applyPatch: git(),
    showFile: vi.fn().mockResolvedValue({ ...ok, text: "{}" }),
    headCommit: vi.fn().mockResolvedValue({ ...ok, sha: "base-sha" }),
    conflictMarkers: vi.fn().mockResolvedValue([]),
    mergeBase: vi.fn().mockResolvedValue({ ...ok, sha: "base-sha" }),
    updateLockfile: git(),
    applyDependencyChanges: vi.fn().mockResolvedValue({ ok: true }),
  };
  return tools as unknown as MockTools;
}

export interface Harness {
  ctx: RunContext;
  tools: MockTools;
  dir: string;
  events: () => NightEvent[];
  cleanup: () => void;
}

/** A real temp data dir (no fs mocking) with mocked tools; `queue` pre-populates state. */
export async function makeHarness(queue: readonly QueueItem[] = [AXIOS]): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "nightshift-agent-"));
  const tools = makeTools();
  const base: RunState = { packageManager: "npm", runId: "night-1", startedAt: "2026-12-17T00:00:00Z", status: "running", items: [] };
  const state = withQueue(base, queue);
  await saveState(state, dir);
  const eventsPath = join(dir, "events.jsonl");
  const ctx: RunContext = {
    config: CONFIG,
    runId: "night-1",
    baseBranch: "main",
    dataDir: dir,
    eventsPath,
    tools,
    sonar: { token: "tok" },
    now: () => new Date("2026-12-17T01:00:00Z"),
    holder: { state },
    flags: { tirionDisabled: false, ready: false },
  };
  const events = (): NightEvent[] =>
    existsSync(eventsPath)
      ? readFileSync(eventsPath, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as NightEvent)
      : [];
  return { ctx, tools, dir, events, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
