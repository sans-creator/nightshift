import { afterEach, describe, expect, it } from "vitest";
import { startItem } from "../state/state.js";
import { runGatekeeper } from "./gatekeeper.js";
import { runReporter } from "./reporter.js";
import { failed, makeHarness, type Harness } from "./test-support.js";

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

describe("runGatekeeper", () => {
  it("pushes, waits for an analysis newer than the push, then opens a PR", async () => {
    await ready();
    await runGatekeeper(h.ctx);
    expect(h.tools.push).toHaveBeenCalledWith("/target", "nightshift/axios-1.7.9", expect.anything());
    expect(h.tools.waitForAnalysis).toHaveBeenCalledWith(
      expect.objectContaining({
        projectKey: "sans-creator_orders-api",
        branch: "nightshift/axios-1.7.9",
        since: new Date("2026-12-17T01:00:00Z"),
      }),
      { token: "tok" },
    );
    expect(h.tools.openPullRequest).toHaveBeenCalled();
    expect(item()).toMatchObject({ status: "done", prUrl: "https://github.com/o/r/pull/1" });
    expect(types()).toEqual(["sonar_passed", "pr_opened"]);
    expect(h.tools.deleteBranch).not.toHaveBeenCalled();
  });

  it("rolls back and skips with the human-readable reasons when the gate fails", async () => {
    await ready();
    h.tools.qualityGate.mockResolvedValue({
      ok: true,
      status: "ERROR",
      conditions: [{ metric: "new_coverage", status: "ERROR", actual: "42", threshold: "80", comparator: "LT" }],
    });
    await runGatekeeper(h.ctx);
    expect(item()?.status).toBe("skipped");
    expect(item()?.reason).toContain("new_coverage");
    expect(h.tools.resetHard).toHaveBeenCalled();
    expect(h.tools.deleteBranch).toHaveBeenCalledWith("/target", "nightshift/axios-1.7.9", expect.anything());
    expect(h.tools.deleteRemoteBranch).toHaveBeenCalledWith("/target", "nightshift/axios-1.7.9", expect.anything());
    expect(h.tools.openPullRequest).not.toHaveBeenCalled();
    expect(types()).toEqual(["sonar_failed"]);
    await runReporter(h.ctx, "axios");
    expect(types()).toEqual(["sonar_failed", "item_skipped"]);
  });

  it("rejects a new vulnerability even if the gate is OK", async () => {
    await ready();
    h.tools.newIssues.mockResolvedValue({ ok: true, total: 1, bySeverity: {}, byType: {}, vulnerabilities: 1, securityHotspots: 0 });
    await runGatekeeper(h.ctx);
    expect(item()?.reason).toContain("1 new security vulnerability");
  });

  it("rolls back when there is no fresh analysis", async () => {
    await ready();
    h.tools.waitForAnalysis.mockResolvedValue({ ok: false, reason: "timeout", message: "too slow" });
    await runGatekeeper(h.ctx);
    expect(item()?.reason).toContain("no fresh analysis");
    expect(h.tools.qualityGate).not.toHaveBeenCalled();
  });

  it("rolls back when the push fails or gh pr create fails", async () => {
    await ready();
    h.tools.push.mockResolvedValue(failed);
    await runGatekeeper(h.ctx);
    expect(item()?.reason).toContain("could not be pushed");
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
