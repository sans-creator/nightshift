import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { forbiddenAddition, groupBranch, groupIssues, orderIssues, sonarJanitorJob, truncateGroup } from "./janitor.js";
import { BASE_MEASURES, failed, makeHarness, ok, tirionFailed, tirionOk, type Harness } from "./test-support.js";
import type { OpenIssue } from "../tools/sonar.js";

let h: Harness;
afterEach(() => h?.cleanup());

const STAGING = "sans-creator_orders-api-staging";
const issue = (over: Partial<OpenIssue> = {}): OpenIssue => ({
  key: "K1", rule: "jssecurity:S5147", type: "VULNERABILITY", severity: "BLOCKER", file: "src/a.js", line: 10, endLine: 12, message: "NoSQL injection", ...over,
});
const types = (): string[] => h.events().map((e) => e.type);

/** Sonar answers: `base` issues on the target, `staging` issues in the staging project, measures per project. */
async function setup(base: OpenIssue[], staging: OpenIssue[] = [], stagingMeasures: Record<string, number> = {}): Promise<void> {
  h = await makeHarness([]);
  h.ctx.config = { ...h.ctx.config, JANITOR_MAX_ISSUES_PER_RUN: 5 };
  h.tools.changedFiles.mockResolvedValue({ ...ok, files: ["src/a.js"] });
  h.tools.getOpenIssues.mockImplementation(async (key: string) => ({ ok: true as const, issues: key === STAGING ? staging : base }));
  h.tools.getMeasures.mockImplementation(async (key: string) => ({
    ok: true as const,
    measures: key === STAGING ? { ...BASE_MEASURES, vulnerabilities: 2, bugs: 2, code_smells: 4, ...stagingMeasures } : { ...BASE_MEASURES, vulnerabilities: 3, bugs: 2, code_smells: 4 },
  }));
}

describe("ordering and grouping", () => {
  it("orders vulnerability, bug, smell, then severity, and groups by rule and file", () => {
    const list = [
      issue({ key: "s", type: "CODE_SMELL", severity: "BLOCKER", rule: "x:1" }),
      issue({ key: "b", type: "BUG", severity: "MAJOR", rule: "x:2" }),
      issue({ key: "v2", severity: "MINOR", rule: "x:3", file: "b.js" }),
      issue({ key: "v1", line: 20 }),
      issue({ key: "v0", line: 5 }),
      issue({ key: "u", type: "UNKNOWN", severity: "WEIRD", rule: "x:4" }),
    ];
    expect(orderIssues(list).map((i) => i.key)).toEqual(["v0", "v1", "v2", "b", "s", "u"]);
    const groups = groupIssues(orderIssues(list));
    expect(groups.map((g) => g.issues.map((i) => i.key))).toEqual([["v0", "v1"], ["v2"], ["b"], ["s"], ["u"]]);
    expect(truncateGroup(groups[0]!, 1).issues).toHaveLength(1);
    expect(truncateGroup(groups[0]!, 9).issues).toHaveLength(2);
  });

  it("names the branch by rule and a short hash", () => {
    expect(groupBranch({ rule: "jssecurity:S5147", file: "a.js" })).toMatch(/^nightshift\/sonar\/jssecurity-S5147-[0-9a-f]{8}$/);
    expect(groupBranch({ rule: "r", file: "a" })).not.toBe(groupBranch({ rule: "r", file: "b" }));
    expect(forbiddenAddition("x // NOSONAR")).toBe("nosonar");
    expect(forbiddenAddition("/* eslint-disable */")).toBe("eslint-disable");
    expect(forbiddenAddition("ok()")).toBeUndefined();
  });
});

describe("sonarJanitorJob", () => {
  it("fixes an issue: prompt with rule and snippet, verification, scan, PR with evidence and events", async () => {
    await setup([issue()]);
    const outcome = await sonarJanitorJob.run(h.ctx);
    expect(outcome.message).toBe("1 open issue(s): 1 fixed, 0 failed, 0 skipped");
    const options = h.tools.startFix.mock.calls[0]?.[0];
    expect(options?.prompt).toContain("jssecurity:S5147 (NoSQL injection)");
    expect(options?.prompt).toContain("src/a.js:10-12 NoSQL injection");
    expect(options?.prompt).toContain("12: bad();");
    expect(options?.prompt).toContain("no NOSONAR, no eslint-disable");
    expect(options?.prompt).toContain("Do not build queries from input.");
    expect(h.tools.getRule).toHaveBeenCalledTimes(1);
    expect(options?.prompt).not.toContain("tok");
    expect(h.tools.createBranch.mock.calls[0]?.[1]).toMatch(/^nightshift\/sonar\/jssecurity-S5147-/);
    expect(h.tools.runScript).toHaveBeenCalled();
    expect(h.tools.verifyLockfile).toHaveBeenCalled();
    expect(h.tools.scanCandidate).toHaveBeenCalledTimes(1);
    const pr = h.tools.openPullRequest.mock.calls[0]?.[1];
    expect(pr?.title).toBe("fix(sonar): NoSQL injection in src/a.js");
    expect(pr?.body).toContain("| vulnerabilities | 3 | 2 |");
    expect(pr?.body).toContain("[K1](https://sonarcloud.io/project/issues?id=sans-creator_orders-api&issues=K1&open=K1)");
    expect(pr?.body).toContain("### Tirion's explanation");
    expect(types()).toEqual(["janitor_issue_started", "janitor_issue_fixed"]);
    expect(h.events()[1]).toMatchObject({ rule: "jssecurity:S5147", file: "src/a.js", issueKeys: ["K1"], prUrl: "https://github.com/o/r/pull/1" });
    expect(h.ctx.holder.state.janitor).toEqual({ calls: 1, issues: 1 });
    expect(h.tools.checkout).toHaveBeenCalled();
  });

  it("does nothing when off, capped, or Sonar cannot be read", async () => {
    await setup([issue()]);
    h.ctx.config = { ...h.ctx.config, JANITOR_MAX_ISSUES_PER_RUN: 0 };
    expect(await sonarJanitorJob.run(h.ctx)).toEqual({ queued: 0, message: "off" });
    h.ctx.config = { ...h.ctx.config, JANITOR_MAX_ISSUES_PER_RUN: 1 };
    h.ctx.holder.state = { ...h.ctx.holder.state, janitor: { calls: 0, issues: 1 } };
    expect(await sonarJanitorJob.run(h.ctx)).toEqual({ queued: 0, message: "issue cap reached" });
    h.ctx.holder.state = { ...h.ctx.holder.state, janitor: undefined };
    h.tools.getOpenIssues.mockResolvedValue({ ok: false, reason: "http", message: "500" });
    expect((await sonarJanitorJob.run(h.ctx)).message).toBe("could not read Sonar issues (http): 500");
  });

  it("skips a group that already has an open janitor PR, or when the lookup fails", async () => {
    await setup([issue()]);
    h.tools.findOpenPullRequest.mockResolvedValue({ ok: true, url: "https://x/pull/5" });
    expect((await sonarJanitorJob.run(h.ctx)).message).toContain("1 skipped");
    expect(h.tools.startFix).not.toHaveBeenCalled();
    h.tools.findOpenPullRequest.mockResolvedValue(failed);
    await sonarJanitorJob.run(h.ctx);
    expect(types()).toEqual(["warning"]);
  });

  it("rejects suppressions, deleted files, modified tests and lockfile changes, remembering the attempt", async () => {
    const cases: Array<[string, () => void]> = [
      ['added "nosonar"', () => h.tools.inspectChanges.mockResolvedValue({ ...ok, added: "x // NOSONAR", modified: [], deleted: [], patch: "p" })],
      ["deleted src/a.js", () => h.tools.inspectChanges.mockResolvedValue({ ...ok, added: "", modified: ["src/a.js"], deleted: ["src/a.js"], patch: "p" })],
      ["Tirion modified tests: test/a.test.js", () => h.tools.inspectChanges.mockResolvedValue({ ...ok, added: "", modified: ["test/a.test.js"], deleted: [], patch: "p" })],
      ["must not change package-lock.json", () => h.tools.changedFiles.mockResolvedValue({ ...ok, files: ["package-lock.json"] })],
      ["Lockfile integrity check failed: out of sync", () => h.tools.verifyLockfile.mockResolvedValue({ ...failed, stdout: "", stderr: "out of sync" })],
    ];
    for (const [expected, arrange] of cases) {
      await setup([issue()]);
      arrange();
      await sonarJanitorJob.run(h.ctx);
      expect(h.events().at(-1)).toMatchObject({ type: "janitor_issue_failed" });
      expect(String((h.events().at(-1) as { message?: string }).message)).toContain(expected);
      expect(h.tools.openPullRequest).not.toHaveBeenCalled();
      const memory = JSON.parse(readFileSync(join(h.dir, "diagnoses.json"), "utf8")) as Record<string, { verdict: string }>;
      expect(Object.values(memory)[0]?.verdict).toBe("gave-up");
      h.cleanup();
    }
  });

  it("feeds a failing check back once, then gives up after two attempts", async () => {
    await setup([issue()]);
    h.tools.runScript.mockResolvedValue({ ...failed, stdout: "FAIL test x" });
    await sonarJanitorJob.run(h.ctx);
    expect(h.tools.startFix).toHaveBeenCalledTimes(1);
    expect(h.tools.resumeFix).toHaveBeenCalledTimes(1);
    expect(h.tools.resumeFix.mock.calls[0]?.[0].prompt).toContain("Your change was verified and is not accepted yet");
    expect(String((h.events().at(-1) as { message?: string }).message)).toMatch(/build-failed: .* after 2 Tirion attempts$/);
  });

  it("accepts the second attempt after Sonar feedback", async () => {
    await setup([issue()]);
    let scans = 0;
    h.tools.getOpenIssues.mockImplementation(async (key: string) => ({ ok: true as const, issues: key === STAGING ? (scans++ === 0 ? [issue({ line: 99 })] : []) : [issue()] }));
    await sonarJanitorJob.run(h.ctx);
    expect(h.tools.resumeFix.mock.calls[0]?.[0].prompt).toContain("still reported: jssecurity:S5147 src/a.js:10 NoSQL injection");
    expect(types().at(-1)).toBe("janitor_issue_fixed");
    expect(h.tools.scanCandidate).toHaveBeenCalledTimes(2);
  });

  it("rejects when the metric does not go down, when another metric regresses, and on new issues", async () => {
    await setup([issue()], [], { vulnerabilities: 3 });
    await sonarJanitorJob.run(h.ctx);
    expect(String((h.events().at(-1) as { message?: string }).message)).toContain("vulnerabilities did not go down");
    h.cleanup();
    await setup([issue()], [], { bugs: 3 });
    await sonarJanitorJob.run(h.ctx);
    expect(String((h.events().at(-1) as { message?: string }).message)).toContain("sonar: bugs 2 -> 3");
    h.cleanup();
    await setup([issue()], [issue({ key: "N", rule: "x:9", message: "fresh" })], { code_smells: 5 });
    await sonarJanitorJob.run(h.ctx);
    expect(h.tools.resumeFix.mock.calls[0]?.[0].prompt).toContain("new issue: x:9");
  });

  it("remembers a no-change diagnosis and does not ask Tirion again for the same code", async () => {
    await setup([issue()]);
    h.tools.inspectChanges.mockResolvedValue({ ...ok, added: "", modified: [], deleted: [], patch: "" });
    h.tools.startFix.mockResolvedValue({ ...tirionOk(), finalText: "The flagged value is validated upstream." });
    await sonarJanitorJob.run(h.ctx);
    expect(String((h.events().at(-1) as { message?: string }).message)).toContain("Tirion examined the issue and made no changes: The flagged value");
    h.tools.startFix.mockClear();
    const again = await sonarJanitorJob.run(h.ctx);
    expect(again.message).toContain("1 skipped");
    expect(h.tools.startFix).not.toHaveBeenCalled();
    expect(String((h.events().at(-1) as { message?: string }).message)).toMatch(/^Needs you since \d{4}-\d\d-\d\d: Tirion examined the issue/);
    await sonarJanitorJob.run(h.ctx);
    expect(h.events().filter((e) => String((e as { message?: string }).message).startsWith("Needs you since"))).toHaveLength(1);
    expect(existsSync(join(h.dir, "diagnoses.json"))).toBe(true);
  });

  it("stops the night's janitor when Tirion is unavailable, and on budget or failures", async () => {
    await setup([issue(), issue({ key: "K2", rule: "x:2", file: "b.js" })]);
    h.tools.startFix.mockResolvedValue(tirionFailed("rate-limited"));
    const outcome = await sonarJanitorJob.run(h.ctx);
    expect(outcome.message).toContain("stopped (Tirion unavailable)");
    expect(h.tools.startFix).toHaveBeenCalledTimes(1);
    h.cleanup();
    await setup([issue()]);
    h.ctx.config = { ...h.ctx.config, MAX_TIRION_CALLS_PER_RUN: 1 };
    h.ctx.holder.state = { ...h.ctx.holder.state, janitor: { calls: 1, issues: 0 } };
    await sonarJanitorJob.run(h.ctx);
    expect(String((h.events().at(-1) as { message?: string }).message)).toContain("budget");
    h.cleanup();
    await setup([issue()]);
    h.tools.startFix.mockResolvedValue(tirionFailed("timeout"));
    await sonarJanitorJob.run(h.ctx);
    expect(String((h.events().at(-1) as { message?: string }).message)).toContain("Tirion could not fix it (timeout)");
  });

  it("reports setup failures and an unmet staging read honestly", async () => {
    await setup([issue()]);
    h.tools.readScripts.mockResolvedValue({ ok: false, reason: "manifest-unreadable", message: "ENOENT" });
    await sonarJanitorJob.run(h.ctx);
    expect(String((h.events().at(-1) as { message?: string }).message)).toContain("Could not read the target's package.json");
    h.cleanup();
    await setup([issue()]);
    h.tools.createBranch.mockResolvedValue(failed);
    await sonarJanitorJob.run(h.ctx);
    expect(String((h.events().at(-1) as { message?: string }).message)).toContain("Could not create the branch");
    h.cleanup();
    await setup([issue()]);
    h.tools.getOpenIssues.mockImplementation(async (key: string) => (key === STAGING ? { ok: false as const, reason: "http" as const, message: "down" } : { ok: true as const, issues: [issue()] }));
    await sonarJanitorJob.run(h.ctx);
    expect(String((h.events().at(-1) as { message?: string }).message)).toContain("could not read the staging issues");
    h.cleanup();
    await setup([issue()]);
    h.tools.scanCandidate.mockResolvedValue({ ok: false, reason: "scanner-failed", message: "boom" });
    await sonarJanitorJob.run(h.ctx);
    expect(String((h.events().at(-1) as { message?: string }).message)).toBe("sonar: boom");
  });

  it("reports commit, push and PR failures, and an unreadable change inspection", async () => {
    for (const [arrange, expected] of [
      [() => h.tools.commitAll.mockResolvedValue(failed), "Could not commit the fix"],
      [() => h.tools.push.mockResolvedValue(failed), "could not be pushed"],
      [() => h.tools.openPullRequest.mockResolvedValue(failed), "gh pr create"],
      [() => h.tools.inspectChanges.mockResolvedValue(failed), "could not inspect"],
    ] as const) {
      await setup([issue()]);
      arrange();
      await sonarJanitorJob.run(h.ctx);
      expect(String((h.events().at(-1) as { message?: string }).message)).toContain(expected);
      h.cleanup();
    }
  });

  it("falls back to the rule key and an empty snippet when rule and file cannot be read", async () => {
    await setup([issue({ line: undefined, endLine: undefined })]);
    h.tools.getRule.mockResolvedValue({ ok: false, reason: "http", message: "x" });
    h.tools.readSnippet.mockResolvedValue({ ok: false, message: "ENOENT" });
    await sonarJanitorJob.run(h.ctx);
    expect(h.tools.startFix.mock.calls[0]?.[0].prompt).toContain("(not available)");
    expect(h.tools.openPullRequest.mock.calls[0]?.[1].title).toBe("fix(sonar): jssecurity:S5147 in src/a.js");
  });
});

const lastMessage = (): string => String((h.events().at(-1) as { message?: string }).message);

describe("janitor: clean dependencies, branch diff, flows, behaviour label", () => {
  it("restores node_modules before asking Tirion and refuses to go on when it does not match", async () => {
    await setup([issue()]);
    await sonarJanitorJob.run(h.ctx);
    expect(h.tools.install.mock.invocationCallOrder[0]).toBeLessThan(h.tools.startFix.mock.invocationCallOrder[0] ?? 0);
    h.cleanup();
    await setup([issue()]);
    h.tools.installedMismatches.mockResolvedValue(["eslint: node_modules has 10.17.0, the lockfile pins 7.30.0"]);
    await sonarJanitorJob.run(h.ctx);
    expect(lastMessage()).toContain("node_modules does not match the main lockfile");
    expect(h.tools.startFix).not.toHaveBeenCalled();
    h.cleanup();
    await setup([issue()]);
    h.tools.install.mockResolvedValue({ ...failed, stdout: "", stderr: "ERESOLVE" });
    await sonarJanitorJob.run(h.ctx);
    expect(lastMessage()).toContain("Could not restore node_modules");
  });

  it("diffs the branch against the base, so an unchanged retry is not 'no changes'", async () => {
    await setup([issue()]);
    h.tools.runScript.mockResolvedValue({ ...failed, stdout: "FAIL x" });
    h.tools.inspectChanges.mockResolvedValue({ ...ok, added: "+x", modified: [], deleted: [], patch: "same" });
    await sonarJanitorJob.run(h.ctx);
    expect(lastMessage()).toContain("Tirion's retry changed nothing");
    expect(lastMessage()).not.toContain("made no changes");
    expect(h.tools.inspectChanges).toHaveBeenCalledWith("/target", expect.anything(), "main");
  });

  it("gives every flow step with file, line and code, and the still-reported flows on retry", async () => {
    const step = (file: string, line: number, message: string) => ({ component: `p:${file}`, file, line, endLine: line, message });
    const tainted = issue({ flows: [[step("src/in.js", 3, "source"), step("src/db.js", 9, "sink")]] });
    await setup([tainted], [tainted]);
    h.tools.getSourceLines.mockImplementation(async (component: string) => ({ ok: true as const, text: `1: code of ${component}` }));
    await sonarJanitorJob.run(h.ctx);
    const first = h.tools.startFix.mock.calls[0]?.[0].prompt ?? "";
    expect(first).toContain("Data flow reported by SonarQube");
    expect(first).toContain("1. src/in.js:3 source");
    expect(first).toContain("2. src/db.js:9 sink");
    expect(first).toContain("code of p:src/in.js");
    expect(h.tools.resumeFix.mock.calls[0]?.[0].prompt).toContain("2. src/db.js:9 sink");
  });

  it("labels a fix that changes runtime behaviour as needs-human at the top of the PR", async () => {
    await setup([issue()]);
    h.tools.startFix.mockResolvedValue({ ...tirionOk(), finalText: "**BEHAVIOUR CHANGE:** CORS now rejects unknown origins\nAdded an allowlist." });
    await sonarJanitorJob.run(h.ctx);
    expect(h.tools.startFix.mock.calls[0]?.[0].prompt).toContain("BEHAVIOUR CHANGE:");
    const body = h.tools.openPullRequest.mock.calls[0]?.[1].body ?? "";
    expect(body.startsWith("**needs-human:**")).toBe(true);
    expect(body).toContain("CORS now rejects unknown origins");
    h.cleanup();
    await setup([issue()]);
    h.tools.startFix.mockResolvedValue({ ...tirionOk(), finalText: "BEHAVIOUR CHANGE: none\nParameterised the query." });
    await sonarJanitorJob.run(h.ctx);
    expect(h.tools.openPullRequest.mock.calls[0]?.[1].body).not.toContain("needs-human");
  });
});
