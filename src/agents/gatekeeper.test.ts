import { afterEach, describe, expect, it } from "vitest";
import { startItem } from "../state/state.js";
import { runGatekeeper } from "./gatekeeper.js";
import { runReporter } from "./reporter.js";
import { BASE_MEASURES, failed, makeHarness, type Harness } from "./test-support.js";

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
    expect(item()?.reason).toBe(reason);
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
    expect(item()?.reason).toBe("sonar: bugs 0 -> 1; sonar: vulnerabilities 0 -> 2");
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
