import { afterEach, describe, expect, it } from "vitest";
import { countAudit, holdBackHalf, newTrain, resumable, withCoverageCall, withEntry, withSonar, withTirionCall, type TrainEntry } from "../state/train.js";
import { buildCoveragePrompt } from "../tools/tirion.js";
import { CONFIG, makeHarness, type Harness } from "./test-support.js";
import { trainBody, trainTitle, versionText, vulnerabilityText } from "./train-body.js";
import { bumpOf, eligiblePrs, isTestTooling, orderCandidates, severityFor } from "./train-candidates.js";
import { isCoverageOnly } from "./train-sonar.js";
import { checkReason, conflictReason, failingTest, installReason, lintRule, versionClash } from "./train-reasons.js";
import { trainBudgetBlocked, trainDeadline, trainTirionBlocked, type TrainRun } from "./train-run.js";

const entry = (over: Partial<TrainEntry>): TrainEntry => ({
  number: 1, title: "t", url: "u1", head: "nightshift/x-1", status: "added", packages: [], byTirion: false, files: [], ...over,
});

describe("train reasons", () => {
  it("names the ESLint rule and the failing test", () => {
    expect(lintRule("/x.js\n  3:7  error  'y' is defined but never used  no-unused-vars\n")).toBe("rule no-unused-vars (3:7 'y' is defined but never used)");
    expect(lintRule("all good")).toBeUndefined();
    expect(failingTest("PASS a\n  ✕ cart › adds (5 ms)\n")).toBe("cart › adds (5 ms)");
    expect(failingTest("Error: boom")).toBe("Error: boom");
  });

  it("describes each kind of failed check", () => {
    expect(checkReason({ failure: "tests-failed", output: "  ● a › b\n" })).toBe("tests fail: a › b");
    expect(checkReason({ failure: "lint-failed", output: "Oops! Something went wrong" })).toBe("lint fails: Oops! Something went wrong");
    expect(checkReason({ failure: "build-failed", output: "$ build\nError: TS2345 nope" })).toBe("build fails: Error: TS2345 nope");
    expect(checkReason({ failure: "environment", output: "" })).toBe("environment: environment");
  });

  it("finds whom a conflict, a version clash or a peer conflict is with", () => {
    const entries = [entry({ number: 3, files: ["src/x.js"], packages: [{ pkg: "react", from: "17.0.0", to: "18.0.0" }] }), entry({ number: 4, status: "excluded", files: ["src/x.js"] })];
    expect(conflictReason(entries, ["src/x.js"], "master")).toBe("conflict with #3 in src/x.js");
    expect(conflictReason(entries, ["src/y.js"], "master")).toBe("conflict with master in src/y.js");
    expect(versionClash(entries, [{ pkg: "react", to: "19.0.0" }])).toBe("conflict with #3: both change react (18.0.0 vs 19.0.0)");
    expect(versionClash(entries, [{ pkg: "react", to: "18.0.0" }, { pkg: "vue" }])).toBeUndefined();
    const peer = "npm error code ERESOLVE\nnpm error While resolving: react-dom@17.0.2\nnpm error Found: react@18.0.0\nnpm error   react@\"18.0.0\" from the root project";
    expect(installReason(entries, peer)).toMatch(/^dependency conflict with #3: /);
    expect(installReason(entries, "network down")).toBe("the dependencies do not install together: network down");
  });
});

describe("train title and body", () => {
  const before = countAudit(["critical", "high", "high"]);
  const after = countAudit([]);

  it("puts the counts in the title, n/a when unknown", () => {
    expect(trainTitle(2, before, after)).toBe("merge train: 2 PRs, vulnerabilities 3 -> 0 (critical 1 -> 0)");
    expect(trainTitle(1, undefined, after)).toBe("merge train: 1 PRs, vulnerabilities n/a -> 0 (critical n/a -> 0)");
    expect(versionText([{ pkg: "a", to: "1.0.0" }, { pkg: "b", from: "1.0.0" }])).toBe("(new) → 1.0.0, 1.0.0 → (removed)");
    expect(versionText([])).toBe("-");
  });

  it("lists included and excluded PRs, the audit, Sonar and Tirion's notes", () => {
    const body = trainBody({
      base: "master",
      included: [entry({ number: 3, packages: [{ pkg: "a|b", from: "1", to: "2" }], severity: "high", byTirion: true, note: "Rounded\nthe totals." })],
      excluded: [entry({ number: 4, status: "excluded", reason: "tests fail: x" })],
      superseded: [entry({ number: 5, status: "superseded", reason: "superseded by #3: it moves a to 2" })],
      held: [entry({ number: 6, status: "held", reason: "held back: Sonar (sonar: bugs 0 -> 1)" })],
      before,
      after,
      diffs: [{ metric: "bugs", baseline: 0, candidate: 0, regressed: false }],
    });
    expect(body).toContain("| [#3](u1) | a\\|b | 1 → 2 | high |");
    expect(body).toContain("Merging this PR is equivalent to merging the 1 PRs above; Night Shift merges nothing itself.");
    expect(body).toContain("| [#4](u1) | (no dependency change) | tests fail: x |");
    expect(body).toContain("### Superseded (1)\n| PR | Package | Superseded by |");
    expect(body).toContain("| [#5](u1) | (no dependency change) | superseded by #3: it moves a to 2 |");
    expect(body).toContain("### Held back by SonarQube (1)");
    expect(body).toContain("| [#6](u1) | (no dependency change) | held back: Sonar (sonar: bugs 0 -> 1) |");
    expect(body).toContain("| high | 2 | 0 |");
    expect(body).toContain("| bugs | 0 | 0 | ok |");
    expect(body).toContain("- #3: Rounded the totals.");
    const empty = trainBody({ base: "m", included: [entry({})], excluded: [], superseded: [], held: [], before: undefined, after: undefined, diffs: [] });
    expect(empty).toContain("None: every eligible PR is on the train.");
    expect(empty).toContain("No measures to compare.");
    expect(empty).toContain("None: no two PRs bump the same package.");
    expect(empty).toContain("None: SonarQube accepted every combined PR.");
    expect(empty).toContain("Every PR combined cleanly; Tirion changed nothing.");
  });
});

describe("train candidates", () => {
  it("keeps green nightshift/ PRs and never the train's own", () => {
    const prs = [
      { number: 1, title: "", url: "", head: "nightshift/a-1", green: true },
      { number: 2, title: "", url: "", head: "nightshift/merge-train-2026-12-17", green: true },
      { number: 3, title: "", url: "", head: "feature/x", green: true },
      { number: 4, title: "", url: "", head: "nightshift/b-1", green: false },
    ];
    expect(eligiblePrs(prs).map((pr) => pr.number)).toEqual([1]);
  });

  it("orders security first, then patch, minor, major, then number", () => {
    const list = [
      { number: 9, bump: "patch" as const },
      { number: 2, bump: "major" as const },
      { number: 5, bump: "minor" as const, severity: "high" as const },
      { number: 7 },
      { number: 4, bump: "patch" as const },
      { number: 8, bump: "major" as const, severity: "critical" as const },
    ];
    expect(orderCandidates(list).map((c) => c.number)).toEqual([8, 5, 4, 9, 2, 7]);
  });

  it("puts test tooling (jest, jest-*, test config files) before everything else", () => {
    const dep = (pkg: string) => [{ section: "devDependencies" as const, pkg, from: "1.0.0", to: "2.0.0" }];
    const list = [
      { number: 1, severity: "critical" as const, changes: dep("express") },
      { number: 2, bump: "major" as const, changes: dep("jest-environment-node") },
      { number: 3, bump: "patch" as const, changes: dep("cors"), files: ["jest.setup.js"] },
      { number: 4, bump: "patch" as const, changes: dep("cors-x"), files: ["src/app.js"] },
      { number: 5, bump: "major" as const, changes: dep("@jest/globals") },
    ];
    expect(orderCandidates(list).map((c) => c.number)).toEqual([3, 2, 5, 1, 4]);
    expect(isTestTooling({ changes: dep("jest") })).toBe(true);
    expect(isTestTooling({ files: ["config/jest.config.js", "src/x.js"] })).toBe(true);
    expect(isTestTooling({ changes: dep("jestful"), files: ["src/jest.js"] })).toBe(false);
    expect(isTestTooling({})).toBe(false);
  });

  it("takes the largest bump and the recorded severity", async () => {
    expect(bumpOf([{ section: "dependencies", pkg: "a", from: "^1.0.0", to: "1.0.1" }, { section: "dependencies", pkg: "b", from: "1.0.0", to: "1.2.0" }])).toBe("minor");
    expect(bumpOf([{ section: "dependencies", pkg: "a", to: "1.0.0" }])).toBeUndefined();
    const h = await makeHarness();
    expect(severityFor(h.ctx, { head: "nightshift/axios-1.7.9", title: "security: bump" })).toBe("high");
    expect(severityFor(h.ctx, { head: "nightshift/axios-1.7.9", title: "chore" })).toBeUndefined();
    h.cleanup();
  });
});

describe("train Sonar stage", () => {
  const train = newTrain({ runId: "n", date: "2026-12-17", branch: "b", base: "main", now: new Date("2026-12-17T06:00:00Z") });
  const kept = (numbers: number[]) => numbers.reduce((next, number) => withEntry(next, entry({ number }), `sha${number}`), train);
  const diff = (metric: string, regressed: boolean) => ({ metric, baseline: 1, candidate: 2, regressed });

  it("holds back the most recently added half and resets to the last PR kept", () => {
    const five = withEntry(kept([1, 2, 3, 4, 5]), entry({ number: 9, status: "superseded" }));
    const staged = withSonar(five, { scans: 1, coverageAsked: true, coverage: { commit: "tests", note: "n" } });
    const plan = holdBackHalf(staged, "held back: Sonar (x)");
    expect(plan?.held.map((held) => held.number)).toEqual([4, 5]);
    expect(plan?.train.head).toBe("sha3");
    expect(plan?.train.entries.map((held) => held.status)).toEqual(["added", "added", "added", "held", "held", "superseded"]);
    expect(plan?.train.entries[3]?.reason).toBe("held back: Sonar (x)");
    expect(plan?.train.sonar).toEqual({ scans: 1, coverageAsked: true });
    expect(holdBackHalf(kept([1, 2]), "r")?.train.head).toBe("sha1");
    expect(holdBackHalf(kept([1]), "r")).toBeUndefined();
    expect(holdBackHalf(withEntry(withEntry(train, entry({ number: 1 })), entry({ number: 2 }), "sha2"), "r")).toBeUndefined();
  });

  it("counts the coverage call against the train's Tirion calls before it is made", () => {
    expect(withCoverageCall(train)).toMatchObject({ tirionCalls: 1, sonar: { scans: 0, coverageAsked: true } });
  });

  it("recovers with tests only when coverage is the one measured regression", () => {
    expect(isCoverageOnly({ regression: true, diffs: [diff("coverage", true), diff("bugs", false)] })).toBe(true);
    expect(isCoverageOnly({ regression: true, diffs: [diff("coverage", true), diff("bugs", true)] })).toBe(false);
    expect(isCoverageOnly({ regression: false, diffs: [] })).toBe(false);
  });

  it("says vulnerabilities before -> after from the audit and Sonar, n/a when unknown", () => {
    const sonar = [{ metric: "vulnerabilities", baseline: 6, candidate: 1, regressed: false }];
    expect(vulnerabilityText(countAudit(["critical", "high"]), countAudit(["low"]), sonar)).toBe(
      "vulnerabilities before -> after: npm audit 2 -> 1 (critical 1 -> 0, high 1 -> 0, moderate 0 -> 0, low 0 -> 1); Sonar 6 -> 1",
    );
    expect(vulnerabilityText(undefined, undefined, [])).toBe(
      "vulnerabilities before -> after: npm audit n/a -> n/a (critical n/a -> n/a, high n/a -> n/a, moderate n/a -> n/a, low n/a -> n/a); Sonar n/a -> n/a",
    );
  });

  it("asks Tirion for real tests, never suppressions or source changes", () => {
    const prompt = buildCoveragePrompt({ onTrain: ["#1 a", "#2 b"], baseline: 82.7, candidate: 81, tolerancePct: 1 });
    expect(prompt).toContain("(a merge train): #1 a; #2 b.");
    expect(prompt).toContain("fell from 82.7% to 81%; at most 1 percentage point(s)");
    expect(prompt).toContain("no istanbul/c8 ignore comments");
    expect(buildCoveragePrompt({ onTrain: [], baseline: undefined, candidate: 80, tolerancePct: 0.5 })).toContain("(a merge train): (none).\nSonarQube refused it only because test coverage fell from n/a to 80%; at most 0.5");
  });
});

describe("train state and budget", () => {
  let h: Harness | undefined;
  afterEach(() => h?.cleanup());

  it("records entries, Tirion calls and counts by severity", () => {
    const train = newTrain({ runId: "night-1", date: "2026-12-17", branch: "b", base: "main", now: new Date("2026-12-17T06:00:00Z") });
    expect(resumable(train, "night-1")).toBe(true);
    expect(resumable(train, "night-2")).toBe(false);
    expect(resumable(undefined, "night-1")).toBe(false);
    const next = withTirionCall(withEntry(train, entry({}), "sha1"), 1);
    expect(next).toMatchObject({ head: "sha1", tirionCalls: 1, tirionTried: [1], entries: [{ number: 1 }] });
    expect(withEntry(next, entry({ number: 2 })).head).toBe("sha1");
    expect(next.entries[0]?.commit).toBe("sha1");
    expect(withEntry(train, entry({ status: "excluded" }), "sha2").entries[0]?.commit).toBeUndefined();
    expect(countAudit(["low", "low", "moderate"])).toEqual({ critical: 0, high: 0, moderate: 1, low: 2, total: 3 });
  });

  it("blocks Tirion per PR, at the train's cap, at the USD budget and when the night's calls are spent", async () => {
    const { ctx } = (h = await makeHarness([]));
    const train = newTrain({ runId: "night-1", date: "2026-12-17", branch: "b", base: "main", now: new Date("2026-12-17T06:00:00Z") });
    const run: TrainRun = { train, scripts: [], spentUsd: 0 };
    expect(trainTirionBlocked(ctx, run, 5)).toBeUndefined();
    expect(trainTirionBlocked(ctx, { ...run, train: { ...train, tirionTried: [5] } }, 5)).toMatch(/already asked/);
    expect(trainTirionBlocked(ctx, { ...run, train: { ...train, tirionCalls: 3 } }, 5)).toBe("the train's 3 Tirion call(s) are spent");
    expect(trainTirionBlocked(ctx, { ...run, spentUsd: CONFIG.RUN_BUDGET_USD }, 5)).toBe("the run's USD budget is spent");
    ctx.config = { ...CONFIG, MAX_TIRION_CALLS_PER_RUN: 1 };
    expect(trainTirionBlocked(ctx, { ...run, train: { ...train, tirionCalls: 1 } }, 5)).toBe("The night's Tirion call budget is spent.");
    expect(trainDeadline(ctx, run)).toBe(Date.parse("2026-12-17T06:00:00Z") + 120 * 60_000);
  });

  it("keeps the last Tirion call for coverage tests: conflicts get at most MERGE_TRAIN_MAX_TIRION - 1", async () => {
    const { ctx } = (h = await makeHarness([]));
    const train = newTrain({ runId: "night-1", date: "2026-12-17", branch: "b", base: "main", now: new Date("2026-12-17T06:00:00Z") });
    const two: TrainRun = { train: withTirionCall(withTirionCall(train, 1), 2), scripts: [], spentUsd: 0 };
    expect(trainTirionBlocked(ctx, { ...two, train: withTirionCall(train, 1) }, 5)).toBeUndefined();
    expect(trainTirionBlocked(ctx, two, 5)).toBe("the train's last of 3 Tirion call(s) is kept for coverage tests");
    expect(trainBudgetBlocked(ctx, two)).toBeUndefined();
    const asked = withCoverageCall(withTirionCall(train, 1));
    expect(trainTirionBlocked(ctx, { ...two, train: asked }, 5)).toBeUndefined();
    ctx.config = { ...CONFIG, MERGE_TRAIN_MAX_TIRION: 1 };
    expect(trainTirionBlocked(ctx, { ...two, train }, 5)).toBe("the train's last of 1 Tirion call(s) is kept for coverage tests");
    ctx.config = { ...CONFIG, MAX_TIRION_CALLS_PER_RUN: 2 };
    expect(trainTirionBlocked(ctx, { ...two, train: withTirionCall(train, 1) }, 5)).toBe("the night's last Tirion call is kept for the train's coverage tests");
  });
});
