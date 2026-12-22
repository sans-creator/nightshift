import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { recordTirionSession, startItem, withQueue, type Item } from "../state/state.js";
import { branchFor } from "./context.js";
import { AXIOS, failed, isReview, makeHarness, ok, tirionFailed, tirionOk, type Harness } from "./test-support.js";
import { runUpgrader } from "./upgrader.js";

let h: Harness;
afterEach(() => h?.cleanup());

const item = (): Item => {
  const found = h.ctx.holder.state.items[0];
  if (!found) throw new Error("no item");
  return found;
};
/** Tirion calls that were repairs, not reviews. */
const repairCalls = (): number =>
  [...h.tools.startFix.mock.calls, ...h.tools.resumeFix.mock.calls].filter(([options]) => !isReview(options)).length;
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
    expect(h.tools.addExact).toHaveBeenCalledWith("/target", "axios", "1.7.9", expect.anything(), "npm");
    expect(h.tools.install).toHaveBeenCalledWith("/target", expect.anything(), { frozen: false, manager: "npm" });
    expect(h.tools.runScript.mock.calls.map((call) => call[1])).toEqual(["build", "lint", "test"]);
    expect(h.tools.commitAll).toHaveBeenCalled();
    expect(repairCalls()).toBe(0);
    expect(h.ctx.flags.ready).toBe(true);
    expect(item().status).toBe("in_progress");
    expect(types()).toEqual(["item_started", "installed", "tests_passed", "tirion_review_done"]);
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
    expect(h.events().find((e) => e.type === "tirion_fix_done")).toMatchObject({ costUsd: 0.02, durationMs: 5 });
  });

  it("skips a build step the target does not define; that is no failure", async () => {
    h = await makeHarness();
    h.tools.readScripts.mockResolvedValue({ ok: true, scripts: ["start", "test", "lint"] });
    await runUpgrader(h.ctx);
    expect(h.tools.runScript.mock.calls.map((call) => call[1])).toEqual(["lint", "test"]);
    expect(repairCalls()).toBe(0);
    expect(h.ctx.flags.ready).toBe(true);
    expect(item().status).toBe("in_progress");
    expect(types()).toEqual(["item_started", "installed", "tests_passed", "tirion_review_done"]);
  });

  it("skips without Tirion when the target has no test script", async () => {
    h = await makeHarness();
    h.tools.readScripts.mockResolvedValue({ ok: true, scripts: ["start", "build"] });
    await runUpgrader(h.ctx);
    expect(item().status).toBe("skipped");
    expect(item().reason).toBe("no test script \u2014 cannot verify the upgrade");
    expect(h.tools.runScript).not.toHaveBeenCalled();
    expect(h.tools.startFix).not.toHaveBeenCalled();
    expect(h.tools.deleteBranch).toHaveBeenCalled();
  });

  it("fails the item when the target's package.json cannot be read", async () => {
    h = await makeHarness();
    h.tools.readScripts.mockResolvedValue({ ok: false, reason: "manifest-unreadable", message: "ENOENT" });
    await runUpgrader(h.ctx);
    expect(item().status).toBe("failed");
    expect(item().reason).toBe("Could not read the target's package.json: ENOENT");
  });

  it("treats a Tirion call that changed no files as a diagnosis and stops", async () => {
    h = await makeHarness();
    h.tools.runScript.mockImplementation(async (_r, script) => (script === "test" ? failed : ok));
    h.tools.treeSnapshot.mockResolvedValue({ ...ok, snapshot: " M package.json" });
    h.tools.startFix.mockResolvedValue({ ...tirionOk(), finalText: "The upgrade is fine; nothing to fix." });
    await runUpgrader(h.ctx);
    expect(h.tools.startFix).toHaveBeenCalledTimes(1);
    expect(h.tools.resumeFix).not.toHaveBeenCalled();
    expect(h.tools.runScript.mock.calls.filter((call) => call[1] === "test")).toHaveLength(1);
    expect(item().status).toBe("skipped");
    expect(item().reason).toBe(
      "Tirion examined the failure and made no changes: The upgrade is fine; nothing to fix.",
    );
  });

  it("does not call Tirion for a missing script, an environment failure or an install failure", async () => {
    h = await makeHarness();
    h.tools.runScript.mockImplementation(async (_r, script) =>
      script === "test" ? { ...failed, stdout: "", stderr: 'npm error Missing script: "test"' } : ok,
    );
    await runUpgrader(h.ctx);
    expect(h.tools.startFix).not.toHaveBeenCalled();
    expect(item().status).toBe("skipped");
    expect(item().reason).toBe(
      'A script needed to verify axios 0.27.2 -> 1.7.9 is missing in the target: $ test\nnpm error Missing script: "test"',
    );
    h.cleanup();
    h = await makeHarness();
    h.tools.runScript.mockImplementation(async (_r, script) =>
      script === "test" ? { ...failed, reason: "timeout" as const, exitCode: null, stdout: "" } : ok,
    );
    await runUpgrader(h.ctx);
    expect(h.tools.startFix).not.toHaveBeenCalled();
    expect(item().reason).toContain("Environment problem (timeout, spawn failure or network)");
    expect(item().reason).not.toContain("breaks");
  });

  it("reports a failing build as a build failure", async () => {
    h = await makeHarness();
    h.tools.runScript.mockImplementation(async (_r, script) => (script === "build" ? failed : ok));
    await runUpgrader(h.ctx);
    expect(h.tools.startFix).toHaveBeenCalledTimes(1);
    expect(h.events().find((e) => e.type === "tests_failed")?.message).toMatch(/^\[build-failed\] /);
    expect(item().reason).toBe(
      "axios 0.27.2 -> 1.7.9 breaks the build. The build still failed after 2 Tirion attempt(s).",
    );
  });

  it("stops at once when the re-check after a fix fails for a non-code reason", async () => {
    h = await makeHarness();
    let calls = 0;
    h.tools.runScript.mockImplementation(async (_r, script) => {
      if (script !== "test") return ok;
      calls += 1;
      return calls === 1 ? failed : { ...failed, reason: "timeout" as const, exitCode: null };
    });
    await runUpgrader(h.ctx);
    expect(h.tools.startFix).toHaveBeenCalledTimes(1);
    expect(h.tools.resumeFix).not.toHaveBeenCalled();
    expect(item().reason).toContain("Environment problem");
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
    expect(item().reason).toBe(
      "axios 0.27.2 -> 1.7.9 breaks the tests. The tests still failed after 2 Tirion attempt(s).",
    );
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

  it("skips a package whose PR is already open, without touching its branch", async () => {
    h = await makeHarness();
    h.tools.findOpenPullRequest.mockResolvedValue({ ok: true, url: "https://github.com/o/r/pull/7" });
    await runUpgrader(h.ctx);
    expect(h.tools.findOpenPullRequest).toHaveBeenCalledWith(
      "/target",
      { repoSlug: "sans-creator/orders-api", branch: "nightshift/axios-1.7.9", base: "main" },
      expect.anything(),
    );
    expect(item().status).toBe("skipped");
    expect(item().reason).toBe("PR already open: https://github.com/o/r/pull/7");
    for (const touch of [h.tools.createBranch, h.tools.deleteBranch, h.tools.deleteRemoteBranch, h.tools.resetHard, h.tools.checkout]) {
      expect(touch).not.toHaveBeenCalled();
    }
    expect(h.ctx.flags.ready).toBe(false);
  });

  it("treats a gh failure as an honest skip, never as 'no PR'", async () => {
    h = await makeHarness();
    h.tools.findOpenPullRequest.mockResolvedValue({ ...failed, stderr: "gh: not logged in" });
    await runUpgrader(h.ctx);
    expect(item().status).toBe("skipped");
    expect(item().reason).toBe(
      "Could not check for an open PR (nonzero-exit: gh: not logged in); skipped without touching its branch.",
    );
    expect(h.tools.createBranch).not.toHaveBeenCalled();
    h.cleanup();
    h = await makeHarness();
    h.tools.findOpenPullRequest.mockResolvedValue({ ok: false, reason: "parse-failed", message: "bad json" });
    await runUpgrader(h.ctx);
    expect(item().reason).toContain("(parse-failed: bad json)");
  });

  it("returns to main after a skip: rollback checks main out and drops the branch", async () => {
    h = await makeHarness();
    h.tools.runScript.mockImplementation(async (_r, script) => (script === "test" ? failed : ok));
    await runUpgrader(h.ctx);
    expect(h.tools.checkout).toHaveBeenCalledWith("/target", "main", expect.anything());
    expect(h.tools.resetHard).toHaveBeenLastCalledWith("/target", "main", expect.anything());
  });

  it("runs lint, and a lint failure goes to Tirion and is re-verified", async () => {
    h = await makeHarness();
    let lints = 0;
    h.tools.runScript.mockImplementation(async (_r, script) => {
      if (script === "lint") lints += 1;
      return script === "lint" && lints === 1 ? { ...failed, stdout: "eslintrc ignored" } : ok;
    });
    await runUpgrader(h.ctx);
    expect(h.tools.startFix).toHaveBeenCalledTimes(1);
    expect(lints).toBe(2);
    expect(h.ctx.flags.ready).toBe(true);
  });

  it("rolls back with an honest lint reason when Tirion cannot fix lint", async () => {
    h = await makeHarness();
    h.tools.runScript.mockImplementation(async (_r, script) => (script === "lint" ? failed : ok));
    await runUpgrader(h.ctx);
    expect(item().reason).toBe("axios 0.27.2 -> 1.7.9 breaks the lint. The lint still failed after 2 Tirion attempt(s).");
    expect(h.tools.deleteBranch).toHaveBeenCalled();
  });

  it("rejects the candidate when Tirion modified tests", async () => {
    h = await makeHarness();
    failTestsOnce();
    h.tools.changedFiles
      .mockResolvedValueOnce({ ...ok, files: [] })
      .mockResolvedValue({ ...ok, files: ["src/a.js", "test/ids.test.js", "lib/x.spec.js"] });
    h.tools.treeSnapshot.mockResolvedValueOnce({ ...ok, snapshot: "a" }).mockResolvedValue({ ...ok, snapshot: "b" });
    await runUpgrader(h.ctx);
    expect(item().status).toBe("skipped");
    expect(item().reason).toBe("Tirion modified tests: test/ids.test.js, lib/x.spec.js");
    expect(h.ctx.flags.ready).toBe(false);
  });

  it("removes a package the repaired code no longer imports and retitles the PR", async () => {
    h = await makeHarness();
    failTestsOnce();
    h.tools.packageInUse.mockResolvedValue(false);
    h.tools.startFix.mockResolvedValue({ ...tirionOk(), finalText: "Replaced axios with node:https." });
    await runUpgrader(h.ctx);
    expect(h.tools.uninstall).toHaveBeenCalledWith("/target", "axios", expect.anything(), "npm");
    expect(h.ctx.flags.prTitle).toBe("chore(deps): replace axios with node:https");
    expect(h.tools.commitAll).toHaveBeenCalledWith("/target", "chore(deps): replace axios with node:https", expect.anything());
    expect(h.ctx.flags.ready).toBe(true);
  });

  it("uses 'remove unused' when Tirion names no replacement, and gives up if removal breaks verification", async () => {
    h = await makeHarness();
    failTestsOnce();
    h.tools.packageInUse.mockResolvedValue(false);
    h.tools.startFix.mockResolvedValue({ ...tirionOk(), finalText: "Dropped it." });
    await runUpgrader(h.ctx);
    expect(h.ctx.flags.prTitle).toBe("chore(deps): remove unused axios");
    h.cleanup();
    h = await makeHarness();
    h.tools.packageInUse.mockResolvedValue(false);
    let tests = 0;
    h.tools.runScript.mockImplementation(async (_r, s) => {
      if (s === "test") tests += 1;
      return s === "test" && tests !== 2 ? failed : ok;
    });
    h.tools.startFix.mockResolvedValue({ ...tirionOk(), finalText: "x" });
    await runUpgrader(h.ctx);
    expect(item().reason).toContain("After removing the unused axios");
    h.cleanup();
    h = await makeHarness();
    failTestsOnce();
    h.tools.packageInUse.mockResolvedValue(false);
    h.tools.uninstall.mockResolvedValue(failed);
    await runUpgrader(h.ctx);
    expect(item().reason).toContain("Could not remove the unused axios");
  });

  it("builds session ids from the instance: same day, new instance -> new session; same instance -> same", async () => {
    h = await makeHarness();
    const withInstance = (id: string) => {
      h.ctx.holder.state = { ...h.ctx.holder.state, instanceId: id };
    };
    withInstance("aaaa1111");
    failTestsOnce();
    await runUpgrader(h.ctx);
    const first = h.tools.startFix.mock.calls[0]?.[0];
    expect(item().tirionSessionId).toBe("ns-night-1-aaaa1111-axios-0.27.2-1.7.9");
    expect(first?.runId).toBe("night-1-aaaa1111");
    h.cleanup();
    h = await makeHarness();
    withInstance("bbbb2222");
    failTestsOnce();
    await runUpgrader(h.ctx);
    expect(item().tirionSessionId).toBe("ns-night-1-bbbb2222-axios-0.27.2-1.7.9");
  });

  it("resumes without spending an attempt when Tirion reports a collision on a session this run recorded", async () => {
    h = await makeHarness();
    failTestsOnce();
    const state = h.ctx.holder.state;
    h.ctx.holder.state = {
      ...state,
      items: state.items.map((i) => ({ ...i, status: "pending" as const })),
    };
    // Recorded in state, but the item handed to callTirion is stale: the start call collides.
    h.tools.startFix.mockResolvedValueOnce({ ...tirionOk(), ok: false, reason: "session-collision", message: "already names session" });
    h.tools.resumeFix.mockResolvedValue(tirionOk());
    const sid = "ns-night-1-axios-0.27.2-1.7.9";
    h.ctx.holder.state = { ...h.ctx.holder.state, items: h.ctx.holder.state.items.map((i) => ({ ...i, tirionSessionId: sid, status: "in_progress" as const })) };
    const { callTirion } = await import("./upgrader.js");
    const stale = { ...item(), tirionSessionId: undefined };
    const result = await callTirion(h.ctx, stale, "out", 1);
    expect(result.ok).toBe(true);
    expect(h.tools.startFix).toHaveBeenCalledTimes(1);
    expect(h.tools.resumeFix).toHaveBeenCalledTimes(1);
  });

  it("reports a collision on a session this run did not create as such, without resuming", async () => {
    h = await makeHarness();
    failTestsOnce();
    const collision = { ...tirionOk(), ok: false as const, reason: "session-collision" as const, message: "already names session" };
    h.tools.startFix.mockResolvedValue(collision);
    h.tools.resumeFix.mockResolvedValue(collision);
    await runUpgrader(h.ctx);
    expect(h.tools.startFix).toHaveBeenCalledTimes(1);
    expect(item().reason).toContain("session-collision");
  });

  it("records the Tirion child's pid and start time before the call ends, then clears it", async () => {
    h = await makeHarness();
    failTestsOnce();
    h.tools.startFix.mockImplementation(async (options) => {
      options.onSpawn?.(process.pid);
      // The save is asynchronous (fsync + rename): wait for it rather than a fixed delay a loaded suite can outrun.
      await vi.waitFor(() => expect(item().tirionChild).toEqual({ pid: process.pid, startTime: expect.stringMatching(/^\d+$/) }), { timeout: 10_000 });
      return tirionOk();
    });
    await runUpgrader(h.ctx);
    expect(item().tirionChild).toBeUndefined();
  });

  it("hands a passing upgrade to Tirion for review; no change is a review note", async () => {
    h = await makeHarness();
    h.tools.startFix.mockResolvedValue({ ...tirionOk(), finalText: "Nothing in the changelog touches our usage." });
    await runUpgrader(h.ctx);
    const options = h.tools.startFix.mock.calls[0]?.[0];
    expect(options?.prompt).toContain("Review the upgrade of axios 0.27.2 -> 1.7.9 in this repo.");
    expect(options?.prompt).toContain("Do not modify tests.");
    expect(h.ctx.flags.review).toEqual({ outcome: "no-change", note: "Nothing in the changelog touches our usage." });
    expect(h.ctx.flags.repaired).toBe(false);
    expect(h.events().find((e) => e.type === "tirion_review_done")).toMatchObject({ outcome: "no-change", costUsd: 0.02 });
    expect(h.tools.runScript).toHaveBeenCalledTimes(3);
    expect(item().tirionCallsUsed).toBe(1);
    expect(h.ctx.flags.ready).toBe(true);
  });

  it("re-verifies, guards tests and prunes when the review changed code", async () => {
    h = await makeHarness();
    h.tools.startFix.mockImplementation(async (options) => {
      h.tools.treeSnapshot.mockResolvedValue({ ...ok, snapshot: `after-${options.prompt.length}` });
      return { ...tirionOk(), finalText: "Adjusted the call to the new signature." };
    });
    await runUpgrader(h.ctx);
    expect(h.ctx.flags.review).toMatchObject({ outcome: "changed" });
    expect(h.tools.runScript).toHaveBeenCalledTimes(6);
    expect(h.tools.packageInUse).toHaveBeenCalled();
    expect(h.ctx.flags.ready).toBe(true);
  });

  it("rejects a review change that edits tests or breaks the checks", async () => {
    h = await makeHarness();
    h.tools.treeSnapshot.mockResolvedValueOnce({ ...ok, snapshot: "a" }).mockResolvedValue({ ...ok, snapshot: "b" });
    h.tools.changedFiles.mockResolvedValueOnce({ ...ok, files: [] }).mockResolvedValue({ ...ok, files: ["test/x.test.js"] });
    await runUpgrader(h.ctx);
    expect(item().reason).toBe("Tirion modified tests: test/x.test.js");
    h.cleanup();
    h = await makeHarness();
    h.tools.treeSnapshot.mockResolvedValueOnce({ ...ok, snapshot: "a" }).mockResolvedValue({ ...ok, snapshot: "b" });
    let tests = 0;
    h.tools.runScript.mockImplementation(async (_r, s) => (s === "test" && (tests += 1) === 2 ? failed : ok));
    await runUpgrader(h.ctx);
    expect(item().reason).toContain("breaks the tests. After Tirion's review change.");
  });

  it("skips the review on budget or an unavailable Tirion, and never blocks the upgrade", async () => {
    h = await makeHarness();
    h.ctx.holder.state = { ...h.ctx.holder.state, items: h.ctx.holder.state.items.map((i) => ({ ...i, tirionCallsUsed: 10 })) };
    await runUpgrader(h.ctx);
    expect(h.tools.startFix).not.toHaveBeenCalled();
    expect(h.ctx.flags.review).toEqual({ outcome: "skipped", note: "not reviewed by Tirion: budget" });
    expect(h.ctx.flags.ready).toBe(true);
    h.cleanup();
    h = await makeHarness();
    h.ctx.flags.tirionDisabled = true;
    await runUpgrader(h.ctx);
    expect(h.ctx.flags.review?.note).toBe("not reviewed by Tirion: unavailable");
    h.cleanup();
    h = await makeHarness();
    h.tools.startFix.mockResolvedValue(tirionFailed("timeout"));
    await runUpgrader(h.ctx);
    expect(h.ctx.flags.review).toEqual({ outcome: "skipped", note: "not reviewed by Tirion: timeout" });
    expect(h.ctx.flags.ready).toBe(true);
  });

  it("remembers a no-change diagnosis and spends no Tirion call on the same failure later", async () => {
    h = await makeHarness();
    h.tools.runScript.mockImplementation(async (_r, script) => (script === "test" ? failed : ok));
    h.tools.treeSnapshot.mockResolvedValue({ ...ok, snapshot: "same" });
    h.tools.startFix.mockResolvedValue({ ...tirionOk(), finalText: "The test is obsolete." });
    await runUpgrader(h.ctx);
    const memory = JSON.parse(readFileSync(join(h.dir, "diagnoses.json"), "utf8")) as Record<string, unknown>;
    expect(memory["axios@0.27.2->1.7.9"]).toMatchObject({ verdict: "no-change", fingerprint: "fp-1", sessionId: expect.stringContaining("axios") });

    // The next night meets the same pkg@from->to with nothing changed.
    h.ctx.holder.state = withQueue(h.ctx.holder.state, [AXIOS]);
    h.tools.startFix.mockClear();
    h.tools.resumeFix.mockClear();
    h.tools.createBranch.mockClear();
    await runUpgrader(h.ctx);
    expect(h.tools.startFix).not.toHaveBeenCalled();
    expect(h.tools.resumeFix).not.toHaveBeenCalled();
    expect(h.tools.createBranch).not.toHaveBeenCalled();
    expect(item().status).toBe("skipped");
    expect(item().reason).toBe(
      "Needs you since 2026-12-17: Tirion examined the failure and made no changes: The test is obsolete.",
    );

    // Something changed (tests or lock entry): Tirion is asked again.
    h.ctx.holder.state = withQueue(h.ctx.holder.state, [AXIOS]);
    h.tools.fingerprintTarget.mockResolvedValue("fp-2");
    await runUpgrader(h.ctx);
    expect(h.tools.startFix.mock.calls.length + h.tools.resumeFix.mock.calls.length).toBe(1);
  });

  it("still works when the target cannot be fingerprinted", async () => {
    h = await makeHarness();
    h.tools.fingerprintTarget.mockResolvedValue(undefined);
    h.tools.runScript.mockImplementation(async (_r, script) => (script === "test" ? failed : ok));
    h.tools.treeSnapshot.mockResolvedValue({ ...ok, snapshot: "same" });
    await runUpgrader(h.ctx);
    expect(item().reason).toContain("made no changes");
    expect(existsSync(join(h.dir, "diagnoses.json"))).toBe(false);
  });

  it("branches from the configured base, looks for open PRs against it and rolls back to it", async () => {
    h = await makeHarness();
    h.ctx.baseBranch = "master";
    h.tools.runScript.mockImplementation(async (_r, script) => (script === "test" ? failed : ok));
    h.tools.treeSnapshot.mockResolvedValue({ ...ok, snapshot: "same" });
    await runUpgrader(h.ctx);
    expect(h.tools.createBranch).toHaveBeenCalledWith("/target", "nightshift/axios-1.7.9", "master", expect.anything());
    expect(h.tools.findOpenPullRequest).toHaveBeenCalledWith("/target", expect.objectContaining({ base: "master" }), expect.anything());
    expect(h.tools.checkout).toHaveBeenCalledWith("/target", "master", expect.anything());
  });

  it("counts a Tirion call once, however many stream retries it took", async () => {
    h = await makeHarness();
    failTestsOnce();
    h.tools.startFix.mockResolvedValue({ ...tirionOk(), callsUsed: 3 });
    await runUpgrader(h.ctx);
    expect(item().tirionCallsUsed).toBe(1);
    expect(h.events().filter((e) => e.type === "tirion_fix_started")).toHaveLength(1);
  });

  it("fails the item and opens no PR when a stray lockfile appeared (PR #23 case)", async () => {
    h = await makeHarness();
    h.tools.changedFiles.mockResolvedValue({ ...ok, files: ["package.json", "yarn.lock"] });
    await runUpgrader(h.ctx);
    expect(item().status).toBe("failed");
    expect(item().reason).toContain("Lockfile integrity check failed: yarn.lock");
    expect(h.tools.commitAll).not.toHaveBeenCalled();
    expect(h.ctx.flags.ready).toBe(false);
    expect(h.tools.cleanUntracked).toHaveBeenCalled();
  });

  it("puts git's stderr in the could-not-commit reason", async () => {
    h = await makeHarness();
    h.tools.commitAll.mockResolvedValue({ ...failed, stdout: "", stderr: "nothing to commit, working tree clean" });
    await runUpgrader(h.ctx);
    expect(item().reason).toBe("Could not commit the upgrade of axios: nothing to commit, working tree clean");
  });

  const CONFLICT = {
    ...failed,
    stdout: "",
    stderr: 'npm error code ERESOLVE\nnpm error While resolving: axios@1.7.9\nnpm error   dev lodash@"^4" from the root project\nnpm error   dev chalk@"^5" from the root project',
  };
  const setup = async (): Promise<void> => {
    h = await makeHarness(["axios", "lodash", "chalk"].map((pkg) => ({ ...AXIOS, pkg })));
    h.tools.addExact.mockResolvedValueOnce(CONFLICT);
  };

  it("skips a deprecated release without touching the branch", async () => {
    h = await makeHarness();
    h.tools.viewDeprecation.mockResolvedValue({ ok: true, deprecated: "Please use @faker-js/faker instead." });
    await runUpgrader(h.ctx);
    expect(item().status).toBe("skipped");
    expect(item().reason).toContain("Deprecated release: axios@1.7.9 is deprecated");
    expect(h.tools.createBranch).not.toHaveBeenCalled();
  });

  it("retries a peer conflict once as one group install and one PR title", async () => {
    await setup();
    await runUpgrader(h.ctx);
    expect(h.tools.addExactGroup).toHaveBeenCalledTimes(1);
    expect(h.tools.addExactGroup.mock.calls[0]?.[1].map((s) => s.pkg)).toEqual(["axios", "lodash", "chalk"]);
    expect(h.ctx.flags.prTitle).toBe("chore(deps): bump axios, lodash, chalk together");
    expect(h.ctx.flags.ready).toBe(true);
    expect(h.tools.commitAll).toHaveBeenCalledWith("/target", "chore(deps): bump axios, lodash, chalk together", expect.anything());
  });

  it("reports a group that still conflicts as needs-you for every member, with the conflict", async () => {
    await setup();
    h.tools.addExactGroup.mockResolvedValue(CONFLICT);
    await runUpgrader(h.ctx);
    const items = h.ctx.holder.state.items;
    expect(items.map((i) => i.status)).toEqual(["skipped", "skipped", "skipped"]);
    expect(items[0]?.reason).toContain("Peer dependency conflict:");
    expect(items[0]?.reason).toContain('dev lodash@"^4" from the root project');
    expect(items[1]?.reason).toContain("Group upgrade with axios did not go through: Peer dependency conflict");
    expect(h.ctx.flags.ready).toBe(false);
  });

  it("leaves a member with its own open PR out of the group", async () => {
    await setup();
    h.tools.findOpenPullRequest.mockImplementation(async (_c, input) => ({ ok: true as const, url: input.branch.includes("lodash") ? "https://x/pull/9" : undefined }));
    await runUpgrader(h.ctx);
    expect(h.tools.addExactGroup.mock.calls[0]?.[1].map((s) => s.pkg)).toEqual(["axios", "chalk"]);
  });

  it("does not group for a plain install failure", async () => {
    h = await makeHarness();
    h.tools.addExact.mockResolvedValueOnce({ ...failed, stderr: "npm error code E404" });
    await runUpgrader(h.ctx);
    expect(h.tools.addExactGroup).not.toHaveBeenCalled();
    expect(item().status).toBe("failed");
  });

  it("shows the deprecation even when a remembered diagnosis would short-circuit the item", async () => {
    h = await makeHarness();
    h.tools.viewDeprecation.mockResolvedValue({ ok: true, deprecated: "Please use @faker-js/faker instead." });
    const { recordDiagnosis } = await import("../state/diagnoses.js");
    await recordDiagnosis(h.dir, { pkg: "axios", from: "0.27.2", to: "1.7.9" }, { reason: "old", fingerprint: "fp-1", now: new Date() });
    await runUpgrader(h.ctx);
    expect(item().reason).toContain("Suggested replacement: @faker-js/faker");
    expect(item().reason).not.toContain("Needs you since");
  });

  it("does nothing when no item is left", async () => {
    h = await makeHarness([]);
    await runUpgrader(h.ctx);
    expect(h.tools.createBranch).not.toHaveBeenCalled();
  });
});
