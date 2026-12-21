import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RunState } from "../state/state.js";
import { readTrain } from "../state/train.js";
import type { OpenPullRequest } from "../tools/gh.js";
import type { DependencyChange } from "../tools/manifest.js";
import { CONFIG, failed, makeHarness, ok, tirionOk, type Harness } from "./test-support.js";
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

  it("excludes a PR that moves a package another PR on the train already moved, and one it cannot read", async () => {
    await harness();
    fakeRepo(h);
    MANIFESTS["origin/nightshift/a-3.0.0"] = { dependencies: { ...BASE.dependencies, a: "3.0.0" } };
    h.tools.listOpenPullRequests.mockResolvedValue({ ok: true, prs: [...PRS, pr(16, "nightshift/a-3.0.0"), pr(17, "nightshift/e-1.0.0")] });
    h.tools.fetchBranch.mockImplementation(async (_cwd, branch) => (branch === "nightshift/e-1.0.0" ? failed : ok));
    await runMergeTrain(h.ctx);
    delete MANIFESTS["origin/nightshift/a-3.0.0"];
    const excluded = ofType("train_item_excluded");
    expect(excluded.map((event) => [event["prNumber"], event["message"]])).toEqual([
      [17, "could not fetch nightshift/e-1.0.0 (nonzero-exit)"],
      [16, "conflict with #11: both change a (2.0.0 vs 3.0.0)"],
    ]);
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

async function makeHarnessTools(): Promise<Pick<Harness, "tools">> {
  const other = await makeHarness([]);
  other.cleanup();
  vi.clearAllMocks();
  return { tools: other.tools };
}
