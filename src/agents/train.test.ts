import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RunState } from "../state/state.js";
import { readTrain } from "../state/train.js";
import type { OpenPullRequest } from "../tools/gh.js";
import type { DependencyChange } from "../tools/manifest.js";
import { BASE_MEASURES, CONFIG, failed, makeHarness, ok, tirionOk, type Harness } from "./test-support.js";
import { runMergeTrain, runNightTrain, TIME_BOX_REASON } from "./train.js";

const BASE = { dependencies: { a: "1.0.0", b: "1.0.0", c: "1.0.0" } };

const pr = (number: number, head: string, over: Partial<OpenPullRequest> = {}): OpenPullRequest => ({
  number, title: `chore(deps): ${head}`, head, url: `https://github.com/o/r/pull/${number}`, green: true, ...over,
});

const PRS: OpenPullRequest[] = [
  pr(11, "nightshift/a-2.0.0"),
  pr(12, "nightshift/b-1.0.1"),
  pr(13, "nightshift/c-1.1.0"),
  pr(14, "nightshift/merge-train-2026-12-16"),
  pr(15, "nightshift/d-2.0.0", { green: false }),
];

const MANIFESTS: Record<string, object> = {
  "origin/nightshift/a-2.0.0": { dependencies: { ...BASE.dependencies, a: "2.0.0" } },
  "origin/nightshift/b-1.0.1": { dependencies: { ...BASE.dependencies, b: "1.0.1" } },
  "origin/nightshift/c-1.1.0": { dependencies: { ...BASE.dependencies, c: "1.1.0" } },
};

interface FakeRepo {
  head: string;
  work: Set<string>;
  commits: Map<string, Set<string>>;
  messages: string[];
  markers: string[];
}

interface Setup {
  patches?: Record<string, { patch: string; files: string[] }>;
  conflicts?: string[];
  testsFail?: (work: Set<string>) => string | undefined;
  lintFail?: (work: Set<string>) => string | undefined;
}

/** Wires the mocked tools to a tiny model of the target: commits, a working tree, resets. */
function fakeRepo(h: Harness, setup: Setup = {}): FakeRepo {
  const repo: FakeRepo = { head: "base-sha", work: new Set(), commits: new Map([["base-sha", new Set()]]), messages: [], markers: [] };
  const { tools } = h;
  const moveTo = (sha: string): void => {
    repo.head = sha;
    repo.work = new Set(repo.commits.get(sha) ?? []);
  };
  const refOf = (ref: string): string => (ref === "HEAD" ? repo.head : ref === "main" ? "base-sha" : ref);
  tools.listOpenPullRequests.mockResolvedValue({ ok: true, prs: PRS });
  tools.showFile.mockImplementation(async (_cwd, ref) => ({ ...ok, text: JSON.stringify(MANIFESTS[ref] ?? BASE) }));
  tools.branchPatch.mockImplementation(async (_cwd, _base, ref) => ({ ...ok, patch: "", files: [], ...setup.patches?.[ref] }));
  tools.applyPatch.mockImplementation(async (_cwd, patch) => {
    if (setup.conflicts?.includes(patch) === true) {
      repo.markers = ["src/x.js"];
      return failed;
    }
    repo.work.add(patch);
    return ok;
  });
  tools.conflictMarkers.mockImplementation(async () => repo.markers);
  tools.applyDependencyChanges.mockImplementation(async (_cwd: string, changes: readonly DependencyChange[]) => {
    for (const change of changes) repo.work.add(`${change.pkg}@${change.to ?? "-"}`);
    return { ok: true };
  });
  tools.commitAll.mockImplementation(async (_cwd, message) => {
    const sha = `c${repo.commits.size}`;
    repo.commits.set(sha, new Set(repo.work));
    repo.messages.push(message);
    repo.head = sha;
    return ok;
  });
  tools.headCommit.mockImplementation(async () => ({ ...ok, sha: repo.head }));
  tools.resetHard.mockImplementation(async (_cwd, ref) => (moveTo(refOf(ref)), ok));
  tools.checkout.mockImplementation(async (_cwd, ref) => (moveTo(refOf(ref)), ok));
  tools.createBranch.mockImplementation(async (_cwd, _name, from) => (moveTo(refOf(from)), ok));
  tools.changedFiles.mockImplementation(async () => {
    const committed = repo.commits.get(repo.head) ?? new Set();
    const changed = [...repo.work].filter((key) => !committed.has(key));
    const deps = changed.some((key) => key.includes("@")) ? ["package.json", "package-lock.json"] : [];
    return { ...ok, files: [...deps, ...changed.filter((key) => !key.includes("@")).map((key) => `src/${key}.js`)] };
  });
  tools.runScript.mockImplementation(async (_cwd, script) => {
    const why = script === "test" ? setup.testsFail?.(repo.work) : script === "lint" ? setup.lintFail?.(repo.work) : undefined;
    return why === undefined ? ok : { ...failed, stdout: why };
  });
  tools.audit
    .mockResolvedValueOnce({ ok: true, durationMs: 1, advisories: [
      { id: "GHSA-1", pkg: "c", severity: "critical", title: "t", url: "u" },
      { id: "GHSA-2", pkg: "b", severity: "high", title: "t", url: "u" },
    ] })
    .mockResolvedValue({ ok: true, durationMs: 1, advisories: [] });
  return repo;
}

const SECURITY_ITEM: RunState["items"][number] = {
  pkg: "c", from: "1.0.0", to: "1.1.0", bump: "minor", status: "done", attempts: 1, restartAttempts: 0, tirionCallsUsed: 0,
  branch: "nightshift/c-1.1.0", prUrl: "https://github.com/o/r/pull/13",
  security: { severity: "critical", advisories: [{ id: "GHSA-1", severity: "critical", title: "t", url: "u", certainty: "resolved" }] },
};

let h: Harness;

async function harness(config: Partial<typeof CONFIG> = {}): Promise<Harness> {
  h = await makeHarness([]);
  h.ctx.config = { ...CONFIG, MERGE_TRAIN: "on", ...config };
  h.ctx.holder.state = { ...h.ctx.holder.state, items: [SECURITY_ITEM] };
  h.ctx.now = () => new Date("2026-12-17T06:30:00Z");
  return h;
}

const types = (): string[] => h.events().map((event) => event.type).filter((type) => type.startsWith("train_"));
const ofType = (type: string) => h.events().filter((event) => event.type === type) as Array<Record<string, unknown>>;
const BOTH_A_AND_B = (work: Set<string>): string | undefined => (work.has("a@2.0.0") && work.has("b@1.0.1") && !work.has("tirion-fix") ? "FAIL test/orders.test.js\n  ● orders › totals add up\n" : undefined);

afterEach(() => h.cleanup());

describe("merge train", () => {
  it("adds every green PR greedily, security first, then patch, minor, major, and opens one PR", async () => {
    await harness();
    const repo = fakeRepo(h);
    const outcome = await runMergeTrain(h.ctx);
    expect(outcome.prUrl).toBe("https://github.com/o/r/pull/1");
    expect(repo.messages).toEqual(["train: add #13 chore(deps): nightshift/c-1.1.0", "train: add #12 chore(deps): nightshift/b-1.0.1", "train: add #11 chore(deps): nightshift/a-2.0.0"]);
    expect(types()).toEqual(["train_started", "train_item_added", "train_item_added", "train_item_added", "train_done"]);
    expect(ofType("train_started")[0]).toMatchObject({ count: 3, branch: "nightshift/merge-train-2026-12-17", base: "main" });
    expect(ofType("train_item_added")[0]).toMatchObject({ prNumber: 13, severity: "critical", bump: "minor", byTirion: false, packages: [{ pkg: "c", from: "1.0.0", to: "1.1.0" }] });
    const input = h.tools.openPullRequest.mock.calls[0]?.[1];
    expect(input?.title).toBe("merge train: 3 PRs, vulnerabilities 2 -> 0 (critical 1 -> 0)");
    expect(input?.branch).toBe("nightshift/merge-train-2026-12-17");
    expect(input?.base).toBe("main");
    expect(input?.body).toContain("Merging this PR is equivalent to merging the 3 PRs above; Night Shift merges nothing itself.");
    expect(input?.body).toContain("| [#13](https://github.com/o/r/pull/13) | c | 1.0.0 → 1.1.0 | critical |");
    expect(h.tools.push.mock.calls.map((call) => call[1])).toEqual(["nightshift/merge-train-2026-12-17"]);
    expect(h.tools.updateLockfile).toHaveBeenCalledTimes(3);
    expect(ofType("train_done")[0]).toMatchObject({ included: 3, excluded: 0, prUrl: "https://github.com/o/r/pull/1", auditBefore: { total: 2, critical: 1 }, auditAfter: { total: 0 } });
    expect((await readTrain(h.dir))?.status).toBe("done");
    expect(await runMergeTrain(h.ctx)).toMatchObject({ status: "skipped", prUrl: "https://github.com/o/r/pull/1" });
  });

  it("updates the train's open PR instead of opening a second one", async () => {
    await harness();
    fakeRepo(h);
    h.tools.findOpenPullRequest.mockResolvedValue({ ok: true, url: "https://github.com/o/r/pull/40" });
    expect((await runMergeTrain(h.ctx)).prUrl).toBe("https://github.com/o/r/pull/40");
    expect(h.tools.openPullRequest).not.toHaveBeenCalled();
    expect(h.tools.editPullRequest.mock.calls[0]?.[1]).toMatchObject({ url: "https://github.com/o/r/pull/40", title: expect.stringContaining("merge train: 3 PRs") });
  });

  it("excludes a PR whose changes conflict, naming the PR it conflicts with, and resets to the previous commit", async () => {
    await harness({ MERGE_TRAIN_MAX_TIRION: 0 });
    const repo = fakeRepo(h, {
      patches: { "origin/nightshift/b-1.0.1": { patch: "patch-b", files: ["src/x.js"] }, "origin/nightshift/a-2.0.0": { patch: "patch-a", files: ["src/x.js"] } },
      conflicts: ["patch-a"],
    });
    await runMergeTrain(h.ctx);
    expect(ofType("train_item_excluded")[0]).toMatchObject({
      prNumber: 11,
      message: "conflict with #12 in src/x.js (Tirion not asked: the train's 0 Tirion call(s) are spent)",
    });
    expect(h.tools.resetHard).toHaveBeenCalledWith("/target", "c2", expect.anything());
    expect(repo.messages).toHaveLength(2);
    expect(h.tools.startFix).not.toHaveBeenCalled();
    const body = h.tools.openPullRequest.mock.calls[0]?.[1].body ?? "";
    expect(body).toContain("| [#11](https://github.com/o/r/pull/11) | a | conflict with #12 in src/x.js");
    expect(ofType("train_done")[0]).toMatchObject({ included: 2, excluded: 1 });
  });

  it("excludes a PR that breaks the tests in combination when Tirion changes nothing, with the failing test's name", async () => {
    await harness();
    fakeRepo(h, { testsFail: BOTH_A_AND_B });
    h.tools.inspectChanges.mockResolvedValue({ ...ok, added: "", modified: [], deleted: [], patch: "" });
    await runMergeTrain(h.ctx);
    expect(h.tools.startFix).toHaveBeenCalledTimes(1);
    expect(h.tools.startFix.mock.calls[0]?.[0].prompt).toContain("● orders › totals add up");
    expect(ofType("train_item_excluded")[0]).toMatchObject({ prNumber: 11, message: "tests fail: orders › totals add up; Tirion's fix was refused: Tirion changed nothing", costUsd: 0.02 });
    const saved = await readTrain(h.dir);
    expect(saved?.tirionCalls).toBe(1);
    expect(saved?.tirionTried).toEqual([11]);
  });

  it("excludes a PR that breaks the lint, naming the rule", async () => {
    await harness({ MERGE_TRAIN_MAX_TIRION: 0 });
    fakeRepo(h, { lintFail: (work) => (work.has("a@2.0.0") ? "/t/src/x.js\n  3:7  error  'y' is defined but never used  no-unused-vars\n" : undefined) });
    await runMergeTrain(h.ctx);
    expect(ofType("train_item_excluded")[0]?.["message"]).toMatch(/^lint fails: rule no-unused-vars \(3:7 'y' is defined but never used\)/);
  });

  it("keeps a combination Tirion fixes, as a separate commit, with its note in the PR body", async () => {
    await harness();
    const repo = fakeRepo(h, { testsFail: BOTH_A_AND_B });
    h.tools.startFix.mockImplementation(async () => {
      repo.work.add("tirion-fix");
      return { ...tirionOk(), finalText: "Totals now round the new way." };
    });
    h.tools.inspectChanges.mockResolvedValue({ ...ok, added: "+round()", modified: ["src/orders.js"], deleted: [], patch: "fix" });
    await runMergeTrain(h.ctx);
    expect(repo.messages.slice(-2)).toEqual(["train: add #11 chore(deps): nightshift/a-2.0.0", "train: make #11 work with the train (Tirion)"]);
    expect(ofType("train_item_added")[2]).toMatchObject({ prNumber: 11, byTirion: true, note: "Totals now round the new way." });
    expect(h.tools.openPullRequest.mock.calls[0]?.[1].body).toContain("- #11: Totals now round the new way.");
    expect(h.tools.startFix.mock.calls[0]?.[0]).toMatchObject({ pkg: "merge-train", from: "pr-11", to: "2026-12-17", callsRemaining: 3 });
  });

  it("refuses a Tirion fix that weakens tests or adds a suppression", async () => {
    await harness();
    const repo = fakeRepo(h, { testsFail: BOTH_A_AND_B });
    h.tools.startFix.mockImplementation(async () => (repo.work.add("tirion-fix"), tirionOk()));
    h.tools.inspectChanges.mockResolvedValue({ ...ok, added: "+x", modified: ["test/orders.test.js"], deleted: [], patch: "fix" });
    await runMergeTrain(h.ctx);
    expect(ofType("train_item_excluded")[0]?.["message"]).toContain("Tirion's fix was refused: Tirion modified tests: test/orders.test.js");
  });

  it("resumes after a crash without redoing the PRs already decided", async () => {
    await harness();
    fakeRepo(h, { testsFail: (work) => {
      if (work.has("a@2.0.0")) throw new Error("killed");
      return undefined;
    } });
    await expect(runMergeTrain(h.ctx)).rejects.toThrow("killed");
    const saved = await readTrain(h.dir);
    expect(saved?.status).toBe("running");
    expect(saved?.entries.map((entry) => entry.number)).toEqual([13, 12]);
    const head = saved?.head;
    const { tools } = await makeHarnessTools();
    const repo = fakeRepo({ ...h, tools }, {});
    repo.commits.set(head ?? "", new Set(["c@1.1.0", "b@1.0.1"]));
    // The baseline audit is not run again: the only audit now is the train's.
    tools.audit.mockReset();
    tools.audit.mockResolvedValue({ ok: true, durationMs: 1, advisories: [] });
    h.ctx.tools = tools;
    const outcome = await runMergeTrain(h.ctx);
    expect(outcome.prUrl).toBe("https://github.com/o/r/pull/1");
    expect(tools.createBranch).toHaveBeenCalledWith("/target", "nightshift/merge-train-2026-12-17", head, expect.anything());
    expect(tools.applyDependencyChanges).toHaveBeenCalledTimes(1);
    expect(tools.runScript.mock.calls.some(([, script]) => script === "test")).toBe(true);
    expect(types().filter((type) => type === "train_started")).toHaveLength(1);
    expect(types().filter((type) => type === "train_item_added")).toHaveLength(3);
    expect(tools.openPullRequest.mock.calls[0]?.[1].title).toBe("merge train: 3 PRs, vulnerabilities 2 -> 0 (critical 1 -> 0)");
  });

  it("re-reports a decision saved just before a crash", async () => {
    await harness();
    fakeRepo(h, { testsFail: (work) => {
      if (work.has("a@2.0.0")) throw new Error("killed");
      return undefined;
    } });
    await expect(runMergeTrain(h.ctx)).rejects.toThrow("killed");
    const log = join(h.dir, "events.jsonl");
    const kept = readFileSync(log, "utf8").split("\n").filter((line) => !line.includes('"prNumber":12'));
    writeFileSync(log, kept.join("\n"));
    fakeRepo(h);
    await runMergeTrain(h.ctx);
    expect(ofType("train_item_added").map((event) => event["prNumber"])).toEqual([13, 12, 11]);
  });

  it("goes on without vulnerability counts when the audit is unavailable", async () => {
    await harness();
    fakeRepo(h);
    h.tools.audit.mockReset();
    h.tools.audit.mockResolvedValue({ ok: false, reason: "timeout", message: "npm audit timed out" });
    await runMergeTrain(h.ctx);
    expect(h.tools.openPullRequest.mock.calls[0]?.[1].title).toBe("merge train: 3 PRs, vulnerabilities n/a -> n/a (critical n/a -> n/a)");
    expect(h.tools.openPullRequest.mock.calls[0]?.[1].body).toContain("The audit could not run");
    expect(ofType("warning")[0]?.["message"]).toContain("audit is unavailable (timeout)");
    expect(ofType("train_done")[0]).not.toHaveProperty("auditBefore");
  });

  it("does nothing but say so when no PR is eligible", async () => {
    await harness();
    fakeRepo(h);
    h.tools.listOpenPullRequests.mockResolvedValue({ ok: true, prs: [PRS[3] as OpenPullRequest, PRS[4] as OpenPullRequest] });
    const outcome = await runMergeTrain(h.ctx);
    expect(outcome).toMatchObject({ status: "done", message: "no open nightshift/ PR with green checks: nothing to combine" });
    expect(types()).toEqual(["train_started", "train_done"]);
    expect(h.tools.createBranch).not.toHaveBeenCalled();
    expect(h.tools.push).not.toHaveBeenCalled();
  });

  it("stops when the PRs cannot be listed or the base branch is red", async () => {
    await harness();
    fakeRepo(h);
    h.tools.listOpenPullRequests.mockResolvedValue({ ok: false, reason: "parse-failed", message: "x" });
    expect((await runMergeTrain(h.ctx)).message).toBe("could not list the open PRs (parse-failed)");
    await harness();
    fakeRepo(h, { testsFail: () => "  ● base › broken\n" });
    expect((await runMergeTrain(h.ctx)).message).toBe("main fails its own checks, so no combination can be judged: tests fail: base › broken");
    expect(h.tools.createBranch).not.toHaveBeenCalled();
  });

  it("opens no PR when SonarQube finds a regression, the push fails, or nothing could be added", async () => {
    await harness();
    fakeRepo(h);
    h.tools.getMeasures.mockImplementation(async (key) => ({ ok: true, measures: { bugs: key === CONFIG.STAGING_SONAR_PROJECT_KEY ? 2 : 0 } }));
    expect((await runMergeTrain(h.ctx)).message).toMatch(/^SonarQube refused the train: /);
    expect(h.tools.push).not.toHaveBeenCalled();
    await harness();
    fakeRepo(h);
    h.tools.push.mockResolvedValue(failed);
    expect((await runMergeTrain(h.ctx)).message).toBe("the train branch could not be pushed (nonzero-exit); it stays local as nightshift/merge-train-2026-12-17");
    await harness({ MERGE_TRAIN_MAX_TIRION: 0 });
    fakeRepo(h, { testsFail: (work) => (work.size > 0 ? "● x › y" : undefined) });
    expect((await runMergeTrain(h.ctx)).message).toBe("no PR could be added to the train, so no PR was opened");
  });

  it("supersedes a PR another open PR moves higher, apart from the exclusions, and excludes one it cannot read", async () => {
    await harness();
    fakeRepo(h);
    MANIFESTS["origin/nightshift/a-3.0.0"] = { dependencies: { ...BASE.dependencies, a: "3.0.0" } };
    h.tools.listOpenPullRequests.mockResolvedValue({ ok: true, prs: [...PRS, pr(16, "nightshift/a-3.0.0"), pr(17, "nightshift/e-1.0.0")] });
    h.tools.fetchBranch.mockImplementation(async (_cwd, branch) => (branch === "nightshift/e-1.0.0" ? failed : ok));
    await runMergeTrain(h.ctx);
    delete MANIFESTS["origin/nightshift/a-3.0.0"];
    const excluded = ofType("train_item_excluded");
    expect(excluded.map((event) => [event["prNumber"], event["message"], event["outcome"]])).toEqual([
      [17, "could not fetch nightshift/e-1.0.0 (nonzero-exit)", undefined],
      [11, "superseded by #16: it moves a to 3.0.0 (this PR: 2.0.0)", "superseded"],
    ]);
    expect(ofType("train_item_added").map((event) => event["prNumber"])).toEqual([13, 12, 16]);
    expect(ofType("train_done")[0]).toMatchObject({ included: 3, excluded: 1, superseded: 1, heldBack: 0 });
    const body = h.tools.openPullRequest.mock.calls[0]?.[1].body ?? "";
    expect(body).toContain("### Left out (1)");
    expect(body).toContain("| [#11](https://github.com/o/r/pull/11) | a | superseded by #16: it moves a to 3.0.0 (this PR: 2.0.0) |");
    expect((await readTrain(h.dir))?.entries.find((entry) => entry.number === 11)?.status).toBe("superseded");
  });

  it("stops adding PRs once its time box after the night window has passed", async () => {
    await harness({ MERGE_TRAIN_MAX_MINUTES: 1 });
    const repo = fakeRepo(h);
    // The clock jumps two minutes once the first PR is committed.
    h.ctx.now = () => new Date(Date.parse("2026-12-17T06:30:00Z") + (repo.messages.length > 0 ? 120_000 : 0));
    await runMergeTrain(h.ctx);
    expect(ofType("train_item_added").map((event) => event["prNumber"])).toEqual([13]);
    expect(ofType("train_item_excluded").map((event) => [event["prNumber"], event["message"]])).toEqual([[12, TIME_BOX_REASON], [11, TIME_BOX_REASON]]);
  });

  it("runs at the end of the night only when MERGE_TRAIN is on, and never stops the night", async () => {
    await harness({ MERGE_TRAIN: "off" });
    fakeRepo(h);
    await runNightTrain(h.ctx);
    expect(h.tools.listOpenPullRequests).not.toHaveBeenCalled();
    await harness();
    fakeRepo(h);
    h.tools.listOpenPullRequests.mockRejectedValue(new Error("gh exploded"));
    await runNightTrain(h.ctx);
    expect(ofType("warning").at(-1)?.["message"]).toBe("merge train stopped: gh exploded");
  });
});

describe("merge train guards and failures", () => {
  const excludedMessage = (): unknown => ofType("train_item_excluded")[0]?.["message"];
  const tirionFixes = (repo: FakeRepo, inspect: { added?: string; modified?: string[]; patch?: string }) => {
    h.tools.startFix.mockImplementation(async () => (repo.work.add("tirion-fix"), (repo.markers = []), tirionOk()));
    h.tools.inspectChanges.mockResolvedValue({ ...ok, added: "+x", modified: ["src/orders.js"], deleted: [], patch: "fix", ...inspect });
  };

  it("excludes a PR whose dependencies do not install with the train's, naming the PR it conflicts with", async () => {
    await harness();
    const repo = fakeRepo(h);
    h.tools.install.mockImplementation(async () =>
      repo.work.has("a@2.0.0") ? { ...failed, stdout: "npm error code ERESOLVE\nnpm error While resolving: b@1.0.1\nnpm error   a@\"2.0.0\" from the root project" } : ok);
    await runMergeTrain(h.ctx);
    expect(excludedMessage()).toMatch(/^dependency conflict with #12: /);
    expect(h.tools.startFix).not.toHaveBeenCalled();
  });

  it("excludes a PR whose changes do not apply at all, or whose versions cannot be written", async () => {
    await harness();
    fakeRepo(h, { patches: { "origin/nightshift/a-2.0.0": { patch: "patch-a", files: ["src/x.js"] } } });
    h.tools.applyPatch.mockResolvedValue({ ...failed, stderr: "corrupt patch" });
    const write = h.tools.applyDependencyChanges.getMockImplementation();
    h.tools.applyDependencyChanges.mockImplementation(async (cwd, changes) => (changes[0]?.pkg === "b" ? { ok: false, message: "EACCES" } : (write?.(cwd, changes) ?? { ok: true })));
    await runMergeTrain(h.ctx);
    expect(ofType("train_item_excluded").map((event) => event["message"])).toEqual(["could not set its dependency versions: EACCES", "its changes do not apply: 3 tests failed\ncorrupt patch"]);
  });

  it("refuses a combination that changes another manager's lockfile, adds nothing, or leaves the lockfile out of sync", async () => {
    await harness();
    const repo = fakeRepo(h);
    const real = h.tools.changedFiles.getMockImplementation();
    h.tools.changedFiles.mockImplementation(async (...args) => {
      const result = await real?.(...args);
      return repo.work.has("c@1.1.0") && !repo.messages.some((m) => m.includes("#13")) ? { ...ok, files: ["yarn.lock"] } : (result ?? { ...ok, files: [] });
    });
    h.tools.verifyLockfile.mockImplementation(async () => (repo.work.has("a@2.0.0") ? { ...failed, stderr: "missing from lock" } : ok));
    MANIFESTS["origin/nightshift/b-1.0.1"] = BASE;
    await runMergeTrain(h.ctx);
    MANIFESTS["origin/nightshift/b-1.0.1"] = { dependencies: { ...BASE.dependencies, b: "1.0.1" } };
    expect(ofType("train_item_excluded").map((event) => event["message"])).toEqual([
      "Lockfile integrity check failed: yarn.lock changed, but this repository's lockfile is package-lock.json",
      "Lockfile integrity check failed: 3 tests failed\nmissing from lock",
      // #12 now changes no dependency, so it sorts after the major and adds nothing.
      "it adds nothing on top of the PRs already on the train",
    ]);
  });

  it("lets Tirion resolve a conflict, and refuses a resolution that leaves markers", async () => {
    await harness();
    const repo = fakeRepo(h, { patches: { "origin/nightshift/a-2.0.0": { patch: "patch-a", files: ["src/x.js"] } }, conflicts: ["patch-a"] });
    tirionFixes(repo, {});
    await runMergeTrain(h.ctx);
    expect(ofType("train_item_added").at(-1)).toMatchObject({ prNumber: 11, byTirion: true });
    expect(h.tools.startFix.mock.calls[0]?.[0].prompt).toContain("conflict markers in: src/x.js");
    await harness();
    fakeRepo(h, { patches: { "origin/nightshift/a-2.0.0": { patch: "patch-a", files: ["src/x.js"] } }, conflicts: ["patch-a"] });
    h.tools.inspectChanges.mockResolvedValue({ ...ok, added: "+x", modified: ["src/x.js"], deleted: [], patch: "fix" });
    await runMergeTrain(h.ctx);
    expect(excludedMessage()).toBe("conflict with main in src/x.js; Tirion's fix was refused: conflict markers remain in src/x.js");
  });

  it("refuses a Tirion fix that adds a suppression, touches dependencies, or still fails", async () => {
    const cases: Array<[{ added?: string; modified?: string[] }, string | undefined, RegExp]> = [
      [{ added: "+// eslint-disable-next-line" }, undefined, /it added "eslint-disable": a suppression is not a fix$/],
      [{}, "package.json", /it changed package.json, package-lock.json; a combination fix must not touch dependencies$/],
      [{}, "still", /tests fail: orders › totals add up \(still\)$/],
    ];
    for (const [inspect, extra, expected] of cases) {
      await harness();
      const repo = fakeRepo(h, { testsFail: extra === "still" ? (work) => (work.has("a@2.0.0") && work.has("b@1.0.1") ? "  ● orders › totals add up" : undefined) : BOTH_A_AND_B });
      tirionFixes(repo, inspect);
      if (extra === "package.json") h.tools.startFix.mockImplementation(async () => (repo.work.add("x@1"), tirionOk()));
      await runMergeTrain(h.ctx);
      expect(excludedMessage()).toMatch(expected);
      h.cleanup();
    }
    await harness();
  });

  it("handles Tirion failing, rate limits, a session collision and an uninspectable change", async () => {
    await harness();
    fakeRepo(h, { testsFail: BOTH_A_AND_B });
    h.tools.startFix.mockResolvedValue({ ...tirionOk(), ok: false, reason: "rate-limited", message: "slow down", rawText: "raw" });
    await runMergeTrain(h.ctx);
    expect(excludedMessage()).toBe("tests fail: orders › totals add up; Tirion could not fix it (rate-limited)");
    expect(h.ctx.flags.tirionDisabled).toBe(true);
    expect(ofType("tirion_unavailable")[0]).toMatchObject({ pkg: "merge-train" });
    await harness();
    fakeRepo(h, { testsFail: BOTH_A_AND_B });
    h.tools.startFix.mockResolvedValue({ ...tirionOk(), ok: false, reason: "session-collision", message: "exists" });
    h.tools.inspectChanges.mockResolvedValue(failed);
    await runMergeTrain(h.ctx);
    expect(h.tools.resumeFix).toHaveBeenCalledTimes(1);
    expect(excludedMessage()).toMatch(/Tirion's fix was refused: could not inspect it: /);
  });

  it("says why when the PR cannot even be committed for Tirion, and throws when it cannot reset", async () => {
    await harness();
    const repo = fakeRepo(h, { testsFail: BOTH_A_AND_B });
    const commit = h.tools.commitAll.getMockImplementation();
    h.tools.commitAll.mockImplementation(async (...args) => (repo.work.has("a@2.0.0") ? failed : (commit?.(...args) ?? ok)));
    await runMergeTrain(h.ctx);
    expect(excludedMessage()).toBe("tests fail: orders › totals add up (could not commit it for Tirion: 3 tests failed)");
    await harness();
    const again = fakeRepo(h, { testsFail: BOTH_A_AND_B });
    h.tools.resetHard.mockImplementation(async (_cwd, ref) => (ref === again.head || ref === "HEAD" || ref === "main" ? ok : failed));
    h.tools.inspectChanges.mockResolvedValue({ ...ok, added: "", modified: [], deleted: [], patch: "" });
    await expect(runMergeTrain(h.ctx)).rejects.toThrow(/could not reset to c2/);
  });

  it("stops on an unreadable manifest, a missing test script, a branch it cannot create, a final lockfile failure and a gh failure", async () => {
    await harness();
    fakeRepo(h);
    h.tools.readScripts.mockResolvedValue({ ok: false, reason: "manifest-unreadable", message: "ENOENT" });
    expect((await runMergeTrain(h.ctx)).message).toBe("could not read the target's package.json: ENOENT");
    await harness();
    fakeRepo(h);
    h.tools.readScripts.mockResolvedValue({ ok: true, scripts: ["lint"] });
    expect((await runMergeTrain(h.ctx)).message).toMatch(/no test script/);
    await harness();
    fakeRepo(h);
    h.tools.createBranch.mockResolvedValue(failed);
    await expect(runMergeTrain(h.ctx)).rejects.toThrow(/could not create nightshift\/merge-train-2026-12-17/);
    await harness();
    const repo = fakeRepo(h);
    h.tools.verifyLockfile.mockImplementation(async () => (repo.messages.length === 3 ? failed : ok));
    expect((await runMergeTrain(h.ctx)).message).toMatch(/^Lockfile integrity check failed for the train: /);
    await harness();
    fakeRepo(h);
    h.tools.findOpenPullRequest.mockResolvedValue(failed);
    expect((await runMergeTrain(h.ctx)).message).toBe("gh could not open or update the train PR (nonzero-exit)");
  });
});

describe("merge train Sonar recovery", () => {
  type Measures = Partial<typeof BASE_MEASURES>;
  const staging = (repo: FakeRepo, over: (work: Set<string>) => Measures, tools: Harness["tools"] = h.tools): void => {
    tools.getMeasures.mockImplementation(async (key) => ({
      ok: true, measures: { ...BASE_MEASURES, ...(key === CONFIG.STAGING_SONAR_PROJECT_KEY ? over(repo.work) : {}) },
    }));
  };
  const coverageTests = (repo: FakeRepo, inspect: { added?: string; modified?: string[] } = {}): void => {
    h.tools.startFix.mockImplementation(async () => (repo.work.add("orders.test"), { ...tirionOk(), finalText: "Covers the order totals." }));
    h.tools.inspectChanges.mockResolvedValue({ ...ok, added: "+expect(total).toBe(3)", modified: [], deleted: [], patch: "tests", ...inspect });
  };
  const lowCoverage = (work: Set<string>): Measures => (work.has("orders.test") ? {} : { coverage: 80 });
  const heldBack = () => ofType("train_item_excluded").filter((event) => event["outcome"] === "held").map((event) => [event["prNumber"], event["message"]]);

  it("asks Tirion once for tests when coverage alone is refused, rescans, and opens the PR with its note", async () => {
    await harness();
    const repo = fakeRepo(h);
    staging(repo, lowCoverage);
    coverageTests(repo);
    const outcome = await runMergeTrain(h.ctx);
    expect(outcome.prUrl).toBe("https://github.com/o/r/pull/1");
    expect(h.tools.startFix).toHaveBeenCalledTimes(1);
    expect(h.tools.startFix.mock.calls[0]?.[0]).toMatchObject({ pkg: "merge-train", from: "coverage" });
    expect(h.tools.startFix.mock.calls[0]?.[0].prompt).toContain("fell from 88.4% to 80%; at most 1 percentage point(s)");
    expect(repo.messages.at(-1)).toBe("train: add tests to keep coverage (Tirion)");
    expect(h.tools.scanCandidate).toHaveBeenCalledTimes(2);
    const body = h.tools.openPullRequest.mock.calls[0]?.[1].body ?? "";
    expect(body).toContain("- tests added to keep coverage: Covers the order totals.");
    expect(body).toContain("vulnerabilities before -> after: npm audit 2 -> 0 (critical 1 -> 0, high 1 -> 0, moderate 0 -> 0, low 0 -> 0); Sonar 0 -> 0");
    expect(ofType("train_done")[0]).toMatchObject({ included: 3, heldBack: 0, vulnerabilities: expect.stringContaining("npm audit 2 -> 0") });
    expect((await readTrain(h.dir))?.sonar).toMatchObject({ scans: 2, coverageAsked: true, coverage: { note: "Covers the order totals." } });
    expect((await readTrain(h.dir))?.tirionCalls).toBe(1);
  });

  it("holds back the newer half when Sonar refuses for another reason, and opens the PR for the prefix that passes", async () => {
    await harness();
    const repo = fakeRepo(h);
    staging(repo, (work) => (work.has("a@2.0.0") ? { bugs: 1 } : {}));
    await runMergeTrain(h.ctx);
    expect(h.tools.startFix).not.toHaveBeenCalled();
    expect(heldBack()).toEqual([[11, "held back: Sonar (sonar: bugs 0 -> 1)"]]);
    expect(h.tools.resetHard).toHaveBeenCalledWith("/target", "c2", expect.anything());
    const input = h.tools.openPullRequest.mock.calls[0]?.[1];
    expect(input?.title).toBe("merge train: 2 PRs, vulnerabilities 2 -> 0 (critical 1 -> 0)");
    expect(input?.body).toContain("### Held back by SonarQube (1)");
    expect(input?.body).toContain("| [#11](https://github.com/o/r/pull/11) | a | held back: Sonar (sonar: bugs 0 -> 1) |");
    expect(ofType("train_done")[0]).toMatchObject({ included: 2, excluded: 0, heldBack: 1, auditAfter: { total: 0 } });
  });

  it("bisects until no smaller set is left or the scans run out, and records the audit after either way", async () => {
    await harness();
    let repo = fakeRepo(h);
    staging(repo, (work) => (work.has("c@1.1.0") ? { bugs: 1 } : {}));
    const outcome = await runMergeTrain(h.ctx);
    expect(outcome.message).toBe("SonarQube refused the train: sonar: bugs 0 -> 1 (no smaller set of PRs is left to try)");
    expect(heldBack().map(([number]) => number)).toEqual([11, 12]);
    expect(h.tools.scanCandidate).toHaveBeenCalledTimes(3);
    expect(h.tools.push).not.toHaveBeenCalled();
    expect(ofType("train_done")[0]).toMatchObject({ included: 1, heldBack: 2, auditBefore: { total: 2 }, auditAfter: { total: 0 } });
    expect(ofType("train_done")[0]?.["message"]).toContain("; vulnerabilities before -> after: npm audit 2 -> 0");
    await harness({ MERGE_TRAIN_MAX_SCANS: 2 });
    repo = fakeRepo(h);
    staging(repo, (work) => (work.has("c@1.1.0") ? { bugs: 1 } : {}));
    expect((await runMergeTrain(h.ctx)).message).toBe("SonarQube refused the train: sonar: bugs 0 -> 1 (no Sonar scans left: MERGE_TRAIN_MAX_SCANS=2)");
    expect(h.tools.scanCandidate).toHaveBeenCalledTimes(2);
    expect(ofType("train_done")[0]).toMatchObject({ auditAfter: { total: 0 } });
    await harness({ MERGE_TRAIN_MAX_MINUTES: 1 });
    repo = fakeRepo(h);
    staging(repo, (work) => (work.has("c@1.1.0") ? { bugs: 1 } : {}));
    // The clock passes the time box once the first scan ran.
    h.ctx.now = () => new Date(Date.parse("2026-12-17T06:30:00Z") + (h.tools.scanCandidate.mock.calls.length > 0 ? 120_000 : 0));
    expect((await runMergeTrain(h.ctx)).message).toBe("SonarQube refused the train: sonar: bugs 0 -> 1 (the merge train's time box ended)");
    expect(h.tools.scanCandidate).toHaveBeenCalledTimes(1);
  });

  it("bisects when Tirion's tests do not bring coverage back, dropping them with the held PRs", async () => {
    await harness();
    const repo = fakeRepo(h);
    staging(repo, (work) => (work.has("a@2.0.0") ? { coverage: 80 } : {}));
    coverageTests(repo);
    await runMergeTrain(h.ctx);
    expect(h.tools.startFix).toHaveBeenCalledTimes(1);
    expect(heldBack()).toEqual([[11, "held back: Sonar (sonar: coverage 88.4 -> 80)"]]);
    expect(h.tools.openPullRequest.mock.calls[0]?.[1].body).not.toContain("tests added to keep coverage");
    expect((await readTrain(h.dir))?.sonar).toMatchObject({ scans: 3, coverageAsked: true });
    expect((await readTrain(h.dir))?.sonar?.coverage).toBeUndefined();
  });

  it("refuses coverage tests that change existing files, and skips Tirion when its calls are spent", async () => {
    await harness();
    const repo = fakeRepo(h);
    staging(repo, (work) => (work.has("a@2.0.0") && !work.has("orders.test") ? { coverage: 80 } : {}));
    coverageTests(repo, { modified: ["src/orders.js"] });
    await runMergeTrain(h.ctx);
    expect(ofType("warning").at(-1)?.["message"]).toBe("merge train: Tirion's coverage tests were refused: they modify existing files (src/orders.js); only new test files may be added");
    expect(heldBack().map(([number]) => number)).toEqual([11]);
    await harness({ MERGE_TRAIN_MAX_TIRION: 0 });
    staging(fakeRepo(h), lowCoverage);
    await runMergeTrain(h.ctx);
    expect(h.tools.startFix).not.toHaveBeenCalled();
    expect(ofType("warning").at(-1)?.["message"]).toBe("merge train: Tirion was not asked for coverage tests: the train's 0 Tirion call(s) are spent");
  });

  it("refuses coverage tests that cannot be inspected, change nothing, suppress, add non-test files, or never come", async () => {
    const cases: Array<[(repo: FakeRepo) => void, string]> = [
      [() => h.tools.inspectChanges.mockResolvedValue(failed), "Tirion's coverage tests were refused: could not inspect them: 3 tests failed"],
      [() => h.tools.inspectChanges.mockResolvedValue({ ...ok, added: "", modified: [], deleted: [], patch: "" }), "Tirion's coverage tests were refused: Tirion changed nothing"],
      [(repo) => coverageTests(repo, { added: "+/* istanbul ignore next */" }), `Tirion's coverage tests were refused: they add "istanbul ignore": a suppression is not a test`],
      [(repo) => {
        coverageTests(repo);
        h.tools.startFix.mockImplementation(async () => (repo.work.add("helper"), tirionOk()));
      }, "Tirion's coverage tests were refused: they add src/helper.js; only new test files may be added"],
      [() => h.tools.startFix.mockResolvedValue({ ...tirionOk(), ok: false, reason: "rate-limited", message: "slow" }), "Tirion could not add coverage tests (rate-limited)"],
    ];
    for (const [setup, expected] of cases) {
      await harness();
      const repo = fakeRepo(h);
      staging(repo, (work) => (work.has("a@2.0.0") ? { coverage: 80 } : {}));
      setup(repo);
      await runMergeTrain(h.ctx);
      expect(ofType("warning").at(-1)?.["message"]).toBe(`merge train: ${expected}`);
      expect(heldBack().map(([number]) => number)).toEqual([11]);
      h.cleanup();
    }
    await harness();
  });

  it("resumes a crash mid-bisect from the journal without re-adding PRs", async () => {
    await harness();
    const repo = fakeRepo(h);
    staging(repo, (work) => (work.has("a@2.0.0") ? { bugs: 1 } : {}));
    h.tools.scanCandidate.mockResolvedValueOnce({ ok: true, taskId: "t1" }).mockRejectedValueOnce(new Error("killed"));
    await expect(runMergeTrain(h.ctx)).rejects.toThrow("killed");
    const saved = await readTrain(h.dir);
    expect(saved?.entries.map((entry) => [entry.number, entry.status])).toEqual([[13, "added"], [12, "added"], [11, "held"]]);
    const { tools } = await makeHarnessTools();
    const again = fakeRepo({ ...h, tools });
    again.commits.set(saved?.head ?? "", new Set(["c@1.1.0", "b@1.0.1"]));
    tools.audit.mockReset();
    tools.audit.mockResolvedValue({ ok: true, durationMs: 1, advisories: [] });
    h.ctx.tools = tools;
    staging(again, (work) => (work.has("a@2.0.0") ? { bugs: 1 } : {}), tools);
    expect((await runMergeTrain(h.ctx)).prUrl).toBe("https://github.com/o/r/pull/1");
    expect(tools.applyDependencyChanges).not.toHaveBeenCalled();
    expect(tools.scanCandidate).toHaveBeenCalledTimes(1);
    expect(tools.createBranch).toHaveBeenCalledWith("/target", "nightshift/merge-train-2026-12-17", saved?.head, expect.anything());
    expect(heldBack()).toHaveLength(1);
    expect((await readTrain(h.dir))?.sonar?.scans).toBe(2);
  });

  it("never asks Tirion for coverage twice after a crash during the call, and reuses the saved scan", async () => {
    await harness();
    const onlyA = (work: Set<string>): Measures => (work.has("a@2.0.0") ? { coverage: 80 } : {});
    staging(fakeRepo(h), onlyA);
    h.tools.startFix.mockRejectedValue(new Error("killed"));
    await expect(runMergeTrain(h.ctx)).rejects.toThrow("killed");
    const saved = await readTrain(h.dir);
    expect(saved).toMatchObject({ tirionCalls: 1, sonar: { scans: 1, coverageAsked: true } });
    const { tools } = await makeHarnessTools();
    const again = fakeRepo({ ...h, tools });
    again.commits.set(saved?.head ?? "", new Set(["c@1.1.0", "b@1.0.1", "a@2.0.0"]));
    h.ctx.tools = tools;
    staging(again, onlyA, tools);
    expect((await runMergeTrain(h.ctx)).prUrl).toBe("https://github.com/o/r/pull/1");
    expect(tools.startFix).not.toHaveBeenCalled();
    expect(tools.scanCandidate).toHaveBeenCalledTimes(1);
    expect(ofType("train_item_excluded").filter((event) => event["outcome"] === "held").map((event) => event["prNumber"])).toEqual([11]);
  });
});

async function makeHarnessTools(): Promise<Pick<Harness, "tools">> {
  const other = await makeHarness([]);
  other.cleanup();
  vi.clearAllMocks();
  return { tools: other.tools };
}
