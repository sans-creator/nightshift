import { afterEach, describe, expect, it } from "vitest";
import { recordTirionSession, startItem, type Item } from "../state/state.js";
import { branchFor } from "./context.js";
import { failed, makeHarness, ok, tirionFailed, tirionOk, type Harness } from "./test-support.js";
import { runUpgrader } from "./upgrader.js";

let h: Harness;
afterEach(() => h?.cleanup());

const item = (): Item => {
  const found = h.ctx.holder.state.items[0];
  if (!found) throw new Error("no item");
  return found;
};
const types = (): string[] => h.events().map((event) => event.type);

/** Tests fail on the first run of `test`, then pass. */
function failTestsOnce(): void {
  let calls = 0;
  h.tools.runScript.mockImplementation(async (_repo, script) => {
    if (script === "test") calls += 1;
    return script === "test" && calls === 1 ? failed : ok;
  });
}

describe("branchFor", () => {
  it("is slug-safe for scoped packages", () => {
    expect(branchFor({ pkg: "@types/node", to: "22.1.0+x" })).toBe("nightshift/types/node-22.1.0-x");
  });
});

describe("runUpgrader", () => {
  it("happy path: branch, install, build+test, commit, no Tirion", async () => {
    h = await makeHarness();
    await runUpgrader(h.ctx);
    expect(h.tools.createBranch).toHaveBeenCalledWith("/target", "nightshift/axios-1.7.9", "main", expect.anything());
    expect(h.tools.addExact).toHaveBeenCalledWith("/target", "axios", "1.7.9", expect.anything());
    expect(h.tools.install).toHaveBeenCalledWith("/target", expect.anything(), { frozen: false });
    expect(h.tools.runScript.mock.calls.map((call) => call[1])).toEqual(["build", "test"]);
    expect(h.tools.commitAll).toHaveBeenCalled();
    expect(h.tools.startFix).not.toHaveBeenCalled();
    expect(h.ctx.flags.ready).toBe(true);
    expect(item().status).toBe("in_progress");
    expect(types()).toEqual(["item_started", "installed", "tests_passed"]);
  });

  it("calls Tirion when tests fail, persisting the session id before the call", async () => {
    h = await makeHarness();
    failTestsOnce();
    h.tools.startFix.mockImplementation(async () => {
      expect(item().tirionSessionId).toBe("ns-night-1-axios-0.27.2-1.7.9");
      return tirionOk();
    });
    await runUpgrader(h.ctx);
    expect(h.tools.startFix).toHaveBeenCalledTimes(1);
    expect(h.tools.resumeFix).not.toHaveBeenCalled();
    expect(h.ctx.flags.ready).toBe(true);
    expect(types()).toEqual([
      "item_started", "installed", "tests_failed", "tirion_fix_started", "tirion_fix_done", "tests_passed",
    ]);
    expect(h.events().find((e) => e.type === "tirion_fix_done")).toMatchObject({ costUsd: 0.02 });
  });

  it("resumes the interrupted Tirion session after a crash", async () => {
    h = await makeHarness();
    let state = h.ctx.holder.state;
    for (const change of [(s: typeof state) => startItem(s, "axios"), (s: typeof state) => recordTirionSession(s, "axios", "sess")]) {
      const result = change(state);
      if (!result.ok) throw new Error(result.message);
      state = result.state;
    }
    h.ctx.holder.state = { ...state, items: state.items.map((i) => ({ ...i, status: "pending" as const })) };
    failTestsOnce();
    await runUpgrader(h.ctx);
    expect(h.tools.resumeFix).toHaveBeenCalledTimes(1);
    expect(h.tools.startFix).not.toHaveBeenCalled();
    expect(types()).toContain("tirion_session_resumed");
  });

  it("skips with rollback when Tirion cannot fix it within the attempt cap", async () => {
    h = await makeHarness();
    h.tools.runScript.mockImplementation(async (_r, script) => (script === "test" ? failed : ok));
    await runUpgrader(h.ctx);
    expect(h.tools.startFix.mock.calls.length + h.tools.resumeFix.mock.calls.length).toBe(2);
    expect(item().status).toBe("skipped");
    expect(item().reason).toContain("breaks the tests");
    expect(h.tools.deleteBranch).toHaveBeenCalledWith("/target", "nightshift/axios-1.7.9", expect.anything());
    expect(h.ctx.flags.ready).toBe(false);
  });

  it("stops calling Tirion for the run once rate limited", async () => {
    h = await makeHarness();
    h.tools.runScript.mockImplementation(async (_r, script) => (script === "test" ? failed : ok));
    h.tools.startFix.mockResolvedValue(tirionFailed("rate-limited"));
    await runUpgrader(h.ctx);
    expect(h.ctx.flags.tirionDisabled).toBe(true);
    expect(h.tools.startFix).toHaveBeenCalledTimes(1);
    expect(item().reason).toContain("unavailable");
    expect(types()).toContain("tirion_unavailable");
  });

  it("does not call Tirion when the run's call budget is spent", async () => {
    h = await makeHarness();
    h.ctx.holder.state = { ...h.ctx.holder.state, items: h.ctx.holder.state.items.map((i) => ({ ...i, tirionCallsUsed: 10 })) };
    h.tools.runScript.mockImplementation(async (_r, script) => (script === "test" ? failed : ok));
    await runUpgrader(h.ctx);
    expect(h.tools.startFix).not.toHaveBeenCalled();
    expect(item().reason).toContain("budget");
  });

  it("keeps trying after a non-terminal Tirion failure", async () => {
    h = await makeHarness();
    failTestsOnce();
    h.tools.startFix.mockResolvedValueOnce(tirionFailed("timeout"));
    h.tools.resumeFix.mockResolvedValue(tirionOk());
    await runUpgrader(h.ctx);
    expect(h.ctx.flags.ready).toBe(true);
    expect(h.tools.resumeFix).toHaveBeenCalledTimes(1);
  });

  it("fails the item when the install fails or the branch cannot be made", async () => {
    h = await makeHarness();
    h.tools.install.mockResolvedValue(failed);
    await runUpgrader(h.ctx);
    expect(item().status).toBe("failed");
    expect(item().reason).toContain("Installing axios@1.7.9 failed");
    h.cleanup();
    h = await makeHarness();
    h.tools.createBranch.mockResolvedValue(failed);
    await runUpgrader(h.ctx);
    expect(item().reason).toContain("Could not create the upgrade branch");
  });

  it("fails the item when the commit fails, and reports argument failures", async () => {
    h = await makeHarness();
    h.tools.commitAll.mockResolvedValue(failed);
    await runUpgrader(h.ctx);
    expect(item().status).toBe("failed");
    h.cleanup();
    h = await makeHarness();
    h.tools.addExact.mockResolvedValue({ ok: false, reason: "invalid-argument", message: "bad name" });
    await runUpgrader(h.ctx);
    expect(item().reason).toContain("bad name");
  });

  it("does nothing when no item is left", async () => {
    h = await makeHarness([]);
    await runUpgrader(h.ctx);
    expect(h.tools.createBranch).not.toHaveBeenCalled();
  });
});
