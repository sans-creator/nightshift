import { afterEach, describe, expect, it } from "vitest";
import { startItem } from "../state/state.js";
import { runGatekeeper } from "./gatekeeper.js";
import { runReporter } from "./reporter.js";
import { BASE_MEASURES, failed, makeHarness, ok, tirionFailed, tirionOk, type Harness } from "./test-support.js";

let h: Harness;
afterEach(() => h.cleanup());

async function ready(): Promise<void> {
  h = await makeHarness();
  const started = startItem(h.ctx.holder.state, "axios");
  if (!started.ok) throw new Error(started.message);
  h.ctx.holder.state = started.state;
  h.ctx.flags.ready = true;
}
const item = () => h.ctx.holder.state.items[0];
const types = (): string[] => h.events().map((event) => event.type);

const measures = (over: Record<string, number>) => ({ ok: true as const, measures: { ...BASE_MEASURES, ...over } });

/** getMeasures answers the staging project with `candidate`, and the baseline with the defaults. */
function candidateMeasures(over: Record<string, number>): void {
  h.tools.getMeasures.mockImplementation(async (key: string) =>
    key === "sans-creator_orders-api-staging" ? measures(over) : measures({}),
  );
}

function expectRejectedBeforeGitHub(): void {
  expect(item()?.status).toBe("skipped");
  expect(h.tools.push).not.toHaveBeenCalled();
  expect(h.tools.openPullRequest).not.toHaveBeenCalled();
  expect(h.tools.deleteBranch).toHaveBeenCalledWith("/target", "nightshift/axios-1.7.9", expect.anything());
  expect(types()).toEqual(["sonar_failed"]);
}

describe("runGatekeeper", () => {
  it("scans the candidate into staging, compares with the baseline, then pushes and opens a PR", async () => {
    await ready();
    await runGatekeeper(h.ctx);
    expect(h.tools.scanCandidate).toHaveBeenCalledWith(
      expect.objectContaining({
        repoPath: "/target",
        organization: "sans-creator",
        projectKey: "sans-creator_orders-api-staging",
        token: "tok",
        manager: "npm",
      }),
    );
    expect(h.tools.waitForCeTask).toHaveBeenCalledWith("task-1", expect.anything(), { token: "tok" });
    expect(h.tools.getMeasures.mock.calls.map((call) => call[0])).toEqual([
      "sans-creator_orders-api-staging",
      "sans-creator_orders-api",
    ]);
    expect(h.tools.scanCandidate.mock.invocationCallOrder[0]).toBeLessThan(h.tools.push.mock.invocationCallOrder[0] ?? 0);
    expect(h.tools.push).toHaveBeenCalledWith("/target", "nightshift/axios-1.7.9", expect.anything());
    expect(item()).toMatchObject({ status: "done", prUrl: "https://github.com/o/r/pull/1" });
    expect(types()).toEqual(["sonar_passed", "pr_opened"]);
    expect(h.tools.openPullRequest).toHaveBeenCalledWith(
      "/target",
      expect.objectContaining({ body: expect.stringContaining("| vulnerabilities | 0 | 0 |") }),
      expect.anything(),
    );
  });

  it("leaves the target on main, clean, with the local PR branch gone (it lives on origin)", async () => {
    await ready();
    await runGatekeeper(h.ctx);
    expect(h.tools.checkout).toHaveBeenCalledWith("/target", "main", expect.anything());
    expect(h.tools.resetHard).toHaveBeenCalledWith("/target", "main", expect.anything());
    expect(h.tools.deleteBranch).toHaveBeenCalledWith("/target", "nightshift/axios-1.7.9", expect.anything());
    expect(h.tools.deleteRemoteBranch).not.toHaveBeenCalled();
    const order = (m: { mock: { invocationCallOrder: number[] } }) => m.mock.invocationCallOrder.at(-1) ?? 0;
    expect(h.tools.install).toHaveBeenCalledTimes(1);
    expect(order(h.tools.install)).toBeGreaterThan(order(h.tools.resetHard));
  });

  it("puts the Tirion review in the PR body", async () => {
    await ready();
    h.ctx.flags.review = { outcome: "skipped", note: "not reviewed by Tirion: budget" };
    await runGatekeeper(h.ctx);
    const body = h.tools.openPullRequest.mock.calls[0]?.[1].body ?? "";
    expect(body).toContain("### Tirion review");
    expect(body).toContain("not reviewed by Tirion: budget");
  });

  it("opens the PR against the configured base branch and returns to it", async () => {
    await ready();
    h.ctx.baseBranch = "master";
    await runGatekeeper(h.ctx);
    expect(h.tools.openPullRequest.mock.calls[0]?.[1]).toMatchObject({ base: "master" });
    expect(h.tools.checkout).toHaveBeenCalledWith("/target", "master", expect.anything());
    expect(h.tools.resetHard).toHaveBeenLastCalledWith("/target", "master", expect.anything());
  });

  it("marks group members as upgraded in the leader's PR", async () => {
    await ready();
    h.ctx.holder.state = { ...h.ctx.holder.state, items: [...h.ctx.holder.state.items, { ...h.ctx.holder.state.items[0]!, pkg: "lodash", status: "pending" as const }] };
    h.ctx.flags.group = ["lodash"];
    await runGatekeeper(h.ctx);
    expect(h.ctx.holder.state.items[1]).toMatchObject({ status: "skipped", reason: "Upgraded together with axios in https://github.com/o/r/pull/1" });
  });

  it("includes Tirion's session and a one-line summary in the PR body", async () => {
    await ready();
    h.ctx.holder.state = {
      ...h.ctx.holder.state,
      items: h.ctx.holder.state.items.map((i) => ({ ...i, tirionSessionId: "sess-1" })),
    };
    h.ctx.flags.tirionSummary = "Changed the call\nin client.js.";
    await runGatekeeper(h.ctx);
    const body = h.tools.openPullRequest.mock.calls[0]?.[1].body ?? "";
    expect(body).toContain("session `sess-1`");
    expect(body).toContain("What it changed: Changed the call in client.js.");
  });

  it.each([
    ["bugs", { bugs: 1 }, "sonar: bugs 0 -> 1"],
    ["vulnerabilities", { vulnerabilities: 2 }, "sonar: vulnerabilities 0 -> 2"],
    ["hotspots", { security_hotspots: 1 }, "sonar: security_hotspots 0 -> 1"],
    ["code smells", { code_smells: 4 }, "sonar: code_smells 3 -> 4"],
    ["a worse rating", { sqale_rating: 2 }, "sonar: sqale_rating 1 -> 2"],
    ["coverage just past the tolerance", { coverage: 87.3 }, "sonar: coverage 88.4 -> 87.3"],
  ])("rejects %s without ever reaching GitHub", async (_name, over, reason) => {
    await ready();
    candidateMeasures(over);
    await runGatekeeper(h.ctx);
    expectRejectedBeforeGitHub();
    expect(item()?.reason).toBe(`${reason} (no new Sonar issues to fix)`);
    expect(h.tools.deleteRemoteBranch).toHaveBeenCalled();
    await runReporter(h.ctx, "axios");
    expect(types()).toEqual(["sonar_failed", "item_skipped"]);
  });

  it("accepts coverage within the tolerance and an unchanged or better candidate", async () => {
    await ready();
    candidateMeasures({ coverage: 87.4, code_smells: 1 });
    await runGatekeeper(h.ctx);
    expect(item()?.status).toBe("done");
  });

  it("lists every regression in one reason", async () => {
    await ready();
    candidateMeasures({ bugs: 1, vulnerabilities: 2 });
    await runGatekeeper(h.ctx);
    expect(item()?.reason).toBe("sonar: bugs 0 -> 1; sonar: vulnerabilities 0 -> 2 (no new Sonar issues to fix)");
  });

  it("reports the scanner failure with its output and never reaches GitHub", async () => {
    await ready();
    h.tools.scanCandidate.mockResolvedValue({ ok: false, reason: "scanner-failed", message: "scanner exited with code 2" });
    await runGatekeeper(h.ctx);
    expectRejectedBeforeGitHub();
    expect(item()?.reason).toBe("sonar: scanner exited with code 2");
    expect(h.tools.waitForCeTask).not.toHaveBeenCalled();
  });

  it("reports the exact wait outcome", async () => {
    await ready();
    h.tools.waitForCeTask.mockResolvedValue({ ok: false, reason: "task-failed", message: "scan failed (CE task FAILED)" });
    await runGatekeeper(h.ctx);
    expect(item()?.reason).toBe("sonar: scan failed (CE task FAILED)");
    expect(h.tools.getMeasures).not.toHaveBeenCalled();
    h.cleanup();
    await ready();
    h.tools.waitForCeTask.mockResolvedValue({ ok: false, reason: "timeout", message: "no result after 30m" });
    await runGatekeeper(h.ctx);
    expect(item()?.reason).toBe("sonar: no result after 30m");
  });

  it("rejects when measures cannot be read, naming the project", async () => {
    await ready();
    h.tools.getMeasures.mockResolvedValue({ ok: false, reason: "http", message: "HTTP 500" });
    await runGatekeeper(h.ctx);
    expect(item()?.reason).toBe(
      "sonar: could not read measures of sans-creator_orders-api-staging (http): HTTP 500; " +
        "sonar: could not read measures of sans-creator_orders-api (http): HTTP 500",
    );
    expect(h.tools.push).not.toHaveBeenCalled();
  });

  it("names only the project whose measures could not be read", async () => {
    await ready();
    h.tools.getMeasures.mockImplementation(async (key: string) =>
      key === "sans-creator_orders-api" ? { ok: false as const, reason: "auth" as const, message: "HTTP 401" } : measures({}),
    );
    await runGatekeeper(h.ctx);
    expectRejectedBeforeGitHub();
    expect(item()?.reason).toBe("sonar: could not read measures of sans-creator_orders-api (auth): HTTP 401");
  });

  it("rolls back when the push fails or gh pr create fails", async () => {
    await ready();
    h.tools.push.mockResolvedValue(failed);
    await runGatekeeper(h.ctx);
    expect(item()?.reason).toContain("could not be pushed");
    expect(h.tools.openPullRequest).not.toHaveBeenCalled();
    h.cleanup();
    await ready();
    h.tools.openPullRequest.mockResolvedValue(failed);
    await runGatekeeper(h.ctx);
    expect(item()?.status).toBe("skipped");
    expect(item()?.reason).toContain("gh pr create");
  });

  it("throws when rollback itself fails so the run is retried", async () => {
    await ready();
    h.tools.push.mockResolvedValue(failed);
    h.tools.deleteBranch.mockResolvedValue({ ok: false, reason: "protected-branch", message: "nope" });
    await expect(runGatekeeper(h.ctx)).rejects.toThrow(/rollback/);
    h.ctx.flags.ready = true;
    h.tools.deleteBranch.mockResolvedValue(failed);
    await expect(runGatekeeper(h.ctx)).rejects.toThrow(/rollback/);
  });

  it("does nothing unless the upgrader marked the branch ready", async () => {
    await ready();
    h.ctx.flags.ready = false;
    await runGatekeeper(h.ctx);
    expect(h.tools.push).not.toHaveBeenCalled();
  });
});

describe("runReporter", () => {
  it("reports failed items and ignores done or unknown ones", async () => {
    await ready();
    await runReporter(h.ctx, undefined);
    await runReporter(h.ctx, "nope");
    await runReporter(h.ctx, "axios");
    expect(h.events()).toEqual([]);
    h.ctx.holder.state = {
      ...h.ctx.holder.state,
      items: h.ctx.holder.state.items.map((i) => ({ ...i, status: "failed" as const })),
    };
    await runReporter(h.ctx, "axios");
    expect(h.events()).toMatchObject([{ type: "item_failed", message: "no reason recorded" }]);
  });
});

describe("Sonar -> Tirion feedback loop", () => {
  const STAGING = "sans-creator_orders-api-staging";
  const SESSION = "ns-night-1-axios-0.27.2-1.7.9";
  const bug = { key: "K1", rule: "javascript:S1234", file: "src/fixtures.js", line: 12, message: "Fix this" };
  const BUG_LINE = "javascript:S1234 src/fixtures.js:12 Fix this";

  /** The staging project's measures, one entry per scan; the last repeats. */
  function stagingSequence(...overs: Array<Record<string, number>>): void {
    let scans = 0;
    h.tools.getMeasures.mockImplementation(async (key: string) =>
      key === STAGING ? measures(overs[Math.min(scans++, overs.length - 1)] ?? {}) : measures({}),
    );
  }

  function stagingIssues(...issues: Array<typeof bug>): void {
    h.tools.getIssues.mockImplementation(async (key: string) => ({ ok: true as const, findings: key === STAGING ? issues : [] }));
  }

  async function withSession(): Promise<void> {
    await ready();
    h.ctx.holder.state = {
      ...h.ctx.holder.state,
      items: h.ctx.holder.state.items.map((i) => ({ ...i, tirionSessionId: SESSION, tirionCallsUsed: 1 })),
    };
  }

  it("resumes the same session, re-verifies, rescans and opens a PR listing the findings", async () => {
    await withSession();
    stagingSequence({ bugs: 1 }, {});
    stagingIssues(bug);
    await runGatekeeper(h.ctx);
    expect(h.tools.resumeFix).toHaveBeenCalledTimes(1);
    expect(h.tools.startFix).not.toHaveBeenCalled();
    const options = h.tools.resumeFix.mock.calls[0]?.[0];
    expect(options?.prompt).toContain(BUG_LINE);
    expect(options?.prompt).toContain("Fix these without changing behaviour or tests; all scripts must still pass.");
    expect(item()?.tirionSessionId).toBe(SESSION);
    expect(h.tools.scanCandidate).toHaveBeenCalledTimes(2);
    expect(h.tools.runScript).toHaveBeenCalled();
    expect(h.tools.commitAll).toHaveBeenCalled();
    expect(item()).toMatchObject({ status: "done" });
    const body = h.tools.openPullRequest.mock.calls[0]?.[1].body ?? "";
    expect(body).toContain("### Sonar findings fixed by Tirion");
    expect(body).toContain(`- \`${BUG_LINE}\``);
    const events = h.events();
    expect(events.find((e) => e.type === "sonar_feedback_started")).toMatchObject({ issueKeys: ["K1"], sessionId: SESSION });
    expect(events.find((e) => e.type === "sonar_feedback_done")).toMatchObject({ issueKeys: ["K1"], costUsd: 0.02 });
    expect(types()).toContain("pr_opened");
  });

  it("ignores line shifts: an issue the baseline already has is not new", async () => {
    await withSession();
    stagingSequence({ bugs: 1 });
    h.tools.getIssues.mockImplementation(async (key: string) => ({
      ok: true as const,
      findings: [key === STAGING ? { ...bug, line: 99 } : bug],
    }));
    await runGatekeeper(h.ctx);
    expect(h.tools.resumeFix).not.toHaveBeenCalled();
    expect(item()?.reason).toBe("sonar: bugs 0 -> 1 (no new Sonar issues to fix)");
    expect(h.tools.openPullRequest).not.toHaveBeenCalled();
  });

  it("fetches hotspots only when hotspots regressed", async () => {
    await withSession();
    stagingSequence({ security_hotspots: 1 }, {});
    h.tools.getHotspots.mockImplementation(async (key: string) => ({
      ok: true as const,
      findings: key === STAGING ? [{ ...bug, key: "H1", rule: "javascript:S5122", message: "Review" }] : [],
    }));
    await runGatekeeper(h.ctx);
    expect(h.tools.getHotspots).toHaveBeenCalledWith(STAGING, expect.anything());
    expect(h.tools.resumeFix.mock.calls[0]?.[0].prompt).toContain("javascript:S5122 src/fixtures.js:12 Review");
    h.cleanup();
    await withSession();
    h.tools.getHotspots.mockClear();
    stagingSequence({ bugs: 1 });
    await runGatekeeper(h.ctx);
    expect(h.tools.getHotspots).not.toHaveBeenCalled();
  });

  it("rolls back with the issue text when attempts or the run budget are spent", async () => {
    await ready();
    h.ctx.holder.state = {
      ...h.ctx.holder.state,
      items: h.ctx.holder.state.items.map((i) => ({ ...i, tirionCallsUsed: 2 })),
    };
    stagingSequence({ bugs: 1 });
    stagingIssues(bug);
    await runGatekeeper(h.ctx);
    expect(item()?.reason).toBe(`sonar: bugs 0 -> 1 (${BUG_LINE}) after 2 Tirion attempts`);
    expect(h.tools.startFix).not.toHaveBeenCalled();
    expect(h.tools.push).not.toHaveBeenCalled();
    h.cleanup();
    await ready();
    h.ctx.flags.tirionDisabled = true;
    stagingSequence({ bugs: 1 });
    stagingIssues(bug);
    await runGatekeeper(h.ctx);
    expect(item()?.reason).toContain(`(${BUG_LINE}). Tirion is unavailable`);
  });

  it("gives up honestly when the second verdict is still rejected after the last attempt", async () => {
    await withSession();
    stagingSequence({ bugs: 1 });
    stagingIssues(bug);
    await runGatekeeper(h.ctx);
    expect(h.tools.resumeFix).toHaveBeenCalledTimes(1);
    expect(item()?.status).toBe("skipped");
    expect(item()?.reason).toBe(`sonar: bugs 0 -> 1 (${BUG_LINE}) after 2 Tirion attempts`);
    expect(h.tools.openPullRequest).not.toHaveBeenCalled();
  });

  it("rolls back, never opening a PR, when fetching issues fails", async () => {
    await withSession();
    stagingSequence({ bugs: 1 });
    h.tools.getIssues.mockResolvedValue({ ok: false, reason: "http", message: "HTTP 500" });
    await runGatekeeper(h.ctx);
    expect(item()?.reason).toBe("sonar: bugs 0 -> 1 (could not read the Sonar issues: HTTP 500)");
    h.cleanup();
    await withSession();
    stagingSequence({ bugs: 1 });
    h.tools.getIssues.mockImplementation(async (key: string) =>
      key === STAGING ? { ok: true as const, findings: [bug] } : { ok: false as const, reason: "http" as const, message: "baseline down" },
    );
    await runGatekeeper(h.ctx);
    expect(item()?.reason).toContain("baseline down");
    expect(h.tools.resumeFix).not.toHaveBeenCalled();
    expect(h.tools.openPullRequest).not.toHaveBeenCalled();
  });

  it("rolls back when Tirion's feedback repair fails, changes nothing, or breaks the checks", async () => {
    await withSession();
    stagingSequence({ bugs: 1 });
    stagingIssues(bug);
    h.tools.resumeFix.mockResolvedValue(tirionFailed("timeout"));
    await runGatekeeper(h.ctx);
    expect(item()?.reason).toContain("Tirion could not fix the Sonar findings (timeout)");
    h.cleanup();

    await withSession();
    stagingSequence({ bugs: 1 });
    stagingIssues(bug);
    h.tools.treeSnapshot.mockResolvedValue({ ...ok, snapshot: "same" });
    h.tools.resumeFix.mockResolvedValue({ ...tirionOk(), finalText: "Looks fine." });
    await runGatekeeper(h.ctx);
    expect(item()?.reason).toContain("Tirion examined the Sonar findings and made no changes: Looks fine.");
    h.cleanup();

    await withSession();
    stagingSequence({ bugs: 1 });
    stagingIssues(bug);
    h.tools.runScript.mockResolvedValue(failed);
    await runGatekeeper(h.ctx);
    expect(item()?.reason).toContain("After fixing Sonar findings.");
    h.cleanup();

    await withSession();
    stagingSequence({ bugs: 1 });
    stagingIssues(bug);
    h.tools.changedFiles.mockResolvedValueOnce({ ...ok, files: [] }).mockResolvedValue({ ...ok, files: ["test/a.test.js"] });
    await runGatekeeper(h.ctx);
    expect(item()?.reason).toContain("Tirion modified tests: test/a.test.js");
    h.cleanup();

    await withSession();
    stagingSequence({ bugs: 1 });
    stagingIssues(bug);
    h.tools.commitAll.mockResolvedValue(failed);
    await runGatekeeper(h.ctx);
    expect(item()?.reason).toContain("Could not commit the Sonar fixes for axios:");
    expect(h.tools.openPullRequest).not.toHaveBeenCalled();
  });

  it("rolls back when package.json cannot be read or a removal breaks things", async () => {
    await withSession();
    stagingSequence({ bugs: 1 });
    stagingIssues(bug);
    h.tools.readScripts.mockResolvedValue({ ok: false, reason: "manifest-unreadable", message: "ENOENT" });
    await runGatekeeper(h.ctx);
    expect(item()?.reason).toContain("could not read the target's package.json: ENOENT");
    h.cleanup();
    await withSession();
    stagingSequence({ bugs: 1 });
    stagingIssues(bug);
    h.tools.packageInUse.mockResolvedValue(false);
    h.tools.uninstall.mockResolvedValue(failed);
    await runGatekeeper(h.ctx);
    expect(item()?.reason).toContain("Could not remove the unused axios");
  });

  it("does not ask Tirion about a scan failure", async () => {
    await withSession();
    h.tools.scanCandidate.mockResolvedValue({ ok: false, reason: "scanner-failed", message: "boom" });
    await runGatekeeper(h.ctx);
    expect(h.tools.resumeFix).not.toHaveBeenCalled();
    expect(item()?.reason).toBe("sonar: boom");
  });
});
