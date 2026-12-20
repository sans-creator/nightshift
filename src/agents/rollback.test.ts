import { afterEach, describe, expect, it } from "vitest";
import { restoreDependencies, rollback } from "./rollback.js";
import { failed, makeHarness, type Harness } from "./test-support.js";

let h: Harness;
afterEach(() => h?.cleanup());

describe("restoreDependencies", () => {
  it("runs the manager's clean install and checks direct dependencies against the lockfile", async () => {
    h = await makeHarness();
    expect(await restoreDependencies(h.ctx)).toBeUndefined();
    expect(h.tools.install).toHaveBeenCalledWith("/target", expect.anything(), { manager: "npm" });
    h.tools.readPinned.mockResolvedValue({ ok: true, versions: { eslint: "^7.30.0" } });
    h.tools.readLocked.mockResolvedValue({ ok: true, versions: { eslint: "7.30.0" } });
    h.tools.installedMismatches.mockResolvedValue(["eslint: node_modules has 10.17.0, the lockfile pins 7.30.0"]);
    expect(await restoreDependencies(h.ctx)).toContain("node_modules does not match the main lockfile after a clean install: eslint");
    expect(h.tools.installedMismatches).toHaveBeenCalledWith("/target", { eslint: "7.30.0" }, ["eslint"]);
    h.tools.installedMismatches.mockResolvedValue([]);
    expect(await restoreDependencies(h.ctx)).toBeUndefined();
  });

  it("reports a failed install, and does not guess when the lockfile or manifest cannot be read", async () => {
    h = await makeHarness();
    h.tools.install.mockResolvedValue({ ...failed, stdout: "", stderr: "ERESOLVE" });
    expect(await restoreDependencies(h.ctx)).toContain("Could not restore node_modules from the main lockfile: ERESOLVE");
    h.tools.install.mockResolvedValue({ ...failed, ok: true } as never);
    h.tools.readLocked.mockResolvedValue({ ok: false, message: "x" });
    expect(await restoreDependencies(h.ctx)).toBeUndefined();
    h.tools.readPinned.mockResolvedValue({ ok: false, reason: "manifest-unreadable", message: "x" });
    expect(await restoreDependencies(h.ctx)).toBeUndefined();
  });
});

describe("rollback", () => {
  it("restores node_modules after discarding the branch, and warns instead of throwing when it cannot", async () => {
    h = await makeHarness();
    await rollback(h.ctx, "nightshift/x");
    expect(h.tools.install).toHaveBeenCalledTimes(1);
    expect(h.events()).toEqual([]);
    h.tools.install.mockResolvedValue({ ...failed, stdout: "", stderr: "ERESOLVE" });
    await rollback(h.ctx, "nightshift/x");
    expect(h.events()).toMatchObject([{ type: "warning", message: expect.stringContaining("Could not restore node_modules") }]);
  });

  it("throws with git's stderr, a refusal's message, or the reason when git printed nothing", async () => {
    h = await makeHarness();
    h.tools.checkout.mockResolvedValueOnce({ ...failed, stdout: "", stderr: "error: pathspec 'main' did not match\n" });
    await expect(rollback(h.ctx, "nightshift/x")).rejects.toThrow("rollback of nightshift/x failed: error: pathspec 'main' did not match");
    h.tools.deleteBranch.mockResolvedValueOnce({ ok: false, reason: "protected-branch", message: "refusing to write to protected branch \"main\"" });
    await expect(rollback(h.ctx, "main")).rejects.toThrow('rollback of main failed: refusing to write to protected branch "main"');
    h.tools.deleteRemoteBranch.mockResolvedValueOnce({ ...failed, reason: "timeout", exitCode: null, stdout: "", stderr: "" });
    await expect(rollback(h.ctx, "nightshift/x")).rejects.toThrow("rollback of nightshift/x failed: timeout");
  });
});
