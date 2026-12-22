import type { Tools } from "../agents/context.js";
import type { RunFailure, RunOk } from "../tools/exec.js";
import type { OutdatedPackage } from "../tools/npm.js";
import { sessionIdFor, type FixOptions, type TirionResult } from "../tools/tirion.js";
import type { Printer } from "./printer.js";
import { DEMO_PACKAGES, DEMO_REPO_SLUG, findDemoPackage, type DemoPackage } from "./scenario.js";

/** How the fake tools show themselves: print a line, then wait `steps` demo steps. */
export interface Stage {
  printer: Printer;
  step: (steps?: number) => Promise<void>;
}

const REPAIR_STEPS = 3;

const ok: RunOk = { ok: true, stdout: "", stderr: "", durationMs: 1, truncated: false };

function testsFailed(pkg: DemoPackage): RunFailure {
  const stdout = `FAIL test/${pkg.name}.test.js\n  3 tests failed after ${pkg.name} ${pkg.current} -> ${pkg.latest}`;
  return { ok: false, reason: "nonzero-exit", exitCode: 1, stdout, stderr: "", durationMs: 1, truncated: false };
}

function tirionResult(sessionId: string, finalText: string): TirionResult {
  return {
    ok: true,
    reason: "ok",
    sessionId,
    finalText,
    exitCode: 0,
    exitClassification: "success",
    toolCalls: 3,
    estimatedUsd: 0,
    subscriptionCoveredUsd: 0,
    permissionLines: [],
    durationMs: 1,
    raw: {},
    callsUsed: 1,
    message: "",
    rawText: "",
  };
}

function outdatedPackages(): OutdatedPackage[] {
  return DEMO_PACKAGES.map((entry) => ({ name: entry.name, current: entry.current, wanted: entry.current, latest: entry.latest, bump: entry.bump }));
}

const FIRST_PR = 101;

/** A PR number fixed by the package's place in the scenario, so a restarted demo never reuses one. */
export function prUrlFor(branch: string): string {
  const index = DEMO_PACKAGES.findIndex((entry) => branch.startsWith(`nightshift/${entry.name}-`));
  return `https://example.invalid/${DEMO_REPO_SLUG}/pull/${FIRST_PR + Math.max(index, 0)}`;
}

/** The package on the current upgrade branch and the ones Tirion has fixed; in memory, so a crash forgets them. */
class World {
  current: DemoPackage | undefined;
  private readonly fixed = new Set<string>();

  isRed(pkg: DemoPackage | undefined): pkg is DemoPackage {
    return pkg?.tests === "red" && !this.fixed.has(pkg.name);
  }

  fix(pkg: DemoPackage): void {
    this.fixed.add(pkg.name);
  }

  snapshot(): string {
    const name = this.current?.name ?? "main";
    return `${name}-${this.fixed.has(name) ? "fixed" : "clean"}`;
  }
}

/** A repair when the package's tests are red, else the review of a green upgrade. */
async function tirion(stage: Stage, world: World, options: FixOptions, resumed: boolean): Promise<TirionResult> {
  const sessionId = sessionIdFor(options.runId, options.pkg, options.from, options.to);
  const pkg = findDemoPackage(options.pkg);
  if (!world.isRed(pkg)) {
    stage.printer.say("tirion", `reviewing ${options.pkg} (session ${sessionId}): no change needed`);
    await stage.step();
    return tirionResult(sessionId, "Reviewed the upgrade; no code change needed.");
  }
  const verb = resumed ? "continuing" : "repairing";
  stage.printer.say("tirion", `${verb} ${pkg.name} (session ${sessionId})`);
  await stage.step(REPAIR_STEPS);
  if (pkg.tirion !== "fixes") {
    return tirionResult(sessionId, `${pkg.name} ${pkg.latest} removed an API the routes rely on; that needs a design decision, so I changed nothing.`);
  }
  world.fix(pkg);
  return tirionResult(sessionId, `Moved the code to the ${pkg.name} ${pkg.latest} API.`);
}

async function runScript(stage: Stage, world: World, script: string): Promise<RunOk | RunFailure> {
  if (script !== "test") {
    return ok;
  }
  const pkg = world.current;
  if (pkg === undefined) {
    stage.printer.say("scout", "main is green before any upgrade (build, lint, test)");
    await stage.step();
    return ok;
  }
  const red = world.isRed(pkg);
  stage.printer.say("upgrade", `${pkg.name} ${pkg.current} -> ${pkg.latest}  tests ${red ? "red" : "green"}`);
  await stage.step();
  return red ? testsFailed(pkg) : ok;
}

/** Tools that touch nothing: no network, git, npm, Sonar or Tirion. Shapes follow the real ones. */
export function createFakeTools(stage: Stage): Tools {
  const world = new World();
  const git = async (): Promise<RunOk> => ok;
  return {
    audit: async () => ({ ok: true, advisories: [], durationMs: 1 }),
    outdated: async () => {
      stage.printer.say("scout", `found ${DEMO_PACKAGES.length} outdated packages`);
      await stage.step();
      return { ok: true, durationMs: 1, unclassified: [], packages: outdatedPackages() };
    },
    createBranch: git,
    // Back on the base branch (rollback, or after the PR): its reinstall is not an upgrade.
    checkout: async () => {
      world.current = undefined;
      return ok;
    },
    resetHard: git,
    detectBaseBranch: async () => ({ ...ok, branch: "main" }),
    deleteBranch: git,
    deleteRemoteBranch: git,
    push: git,
    commitAll: git,
    addExact: async (_cwd, pkg) => {
      world.current = findDemoPackage(pkg);
      return ok;
    },
    addExactGroup: git,
    viewDeprecation: async () => ({ ok: true, deprecated: undefined }),
    install: async () => {
      if (world.current !== undefined) {
        stage.printer.say("upgrade", `${world.current.name}@${world.current.latest} installed on its own branch`);
        await stage.step();
      }
      return ok;
    },
    runScript: async (_cwd, script) => runScript(stage, world, script),
    readScripts: async () => ({ ok: true, scripts: ["build", "lint", "test"] }),
    treeSnapshot: async () => ({ ...ok, snapshot: world.snapshot() }),
    changedFiles: async () => ({ ...ok, files: ["package.json", "package-lock.json"] }),
    trackedFiles: async () => ({ ...ok, files: ["package.json", "package-lock.json", "src"] }),
    inspectChanges: async () => ({ ...ok, added: "", modified: [], deleted: [], patch: world.snapshot() }),
    readSnippet: async () => ({ ok: true, text: "", hash: "demo" }),
    getOpenIssues: async () => ({ ok: true, issues: [] }),
    getRule: async () => ({ ok: true, rule: { name: "demo", description: "demo" } }),
    cleanUntracked: git,
    readLocked: async () => ({ ok: true, versions: {} }),
    installedMismatches: async () => [],
    getSourceLines: async () => ({ ok: true, text: "" }),
    verifyLockfile: git,
    uninstall: git,
    packageInUse: async () => true,
    readScanDirs: async () => ({ sources: ["src"], tests: ["test"] }),
    startFix: async (options) => tirion(stage, world, options, false),
    resumeFix: async (options) => tirion(stage, world, options, true),
    ensureLocalExcludes: async () => ({ ok: true, added: [] }),
    fingerprintTarget: async (_repo, pkg) => `demo-${pkg}`,
    scanCandidate: async () => {
      stage.printer.say("sonar", `scanning ${world.current?.name ?? "the candidate"} into the staging project`);
      await stage.step();
      return { ok: true, taskId: "demo-task" };
    },
    waitForCeTask: async () => ({ ok: true }),
    getMeasures: async () => ({ ok: true, measures: { bugs: 0, vulnerabilities: 0, security_hotspots: 0, code_smells: 3, reliability_rating: 1, security_rating: 1, sqale_rating: 1, coverage: 88 } }),
    getIssues: async () => ({ ok: true, findings: [] }),
    getHotspots: async () => ({ ok: true, findings: [] }),
    readPinned: async () => ({ ok: true, versions: {} }),
    openPullRequest: async (_cwd, input) => ({ ok: true, url: prUrlFor(input.branch) }),
    findOpenPullRequest: async () => ({ ok: true, url: undefined }),
    listOpenPullRequests: async () => ({ ok: true, prs: [] }),
    editPullRequest: async (_cwd, input) => ({ ok: true, url: input.url }),
    fetchBranch: git,
    branchPatch: async () => ({ ...ok, patch: "", files: [] }),
    applyPatch: git,
    showFile: async () => ({ ...ok, text: "{}" }),
    headCommit: async () => ({ ...ok, sha: "demo-sha" }),
    conflictMarkers: async () => [],
    mergeBase: async () => ({ ...ok, sha: "demo-sha" }),
    updateLockfile: git,
    applyDependencyChanges: async () => ({ ok: true }),
  };
}
