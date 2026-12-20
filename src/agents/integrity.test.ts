import { afterEach, describe, expect, it } from "vitest";
import { commitProblem } from "./integrity.js";
import { ensureManager } from "./manager.js";
import { failed, makeHarness, ok, type Harness } from "./test-support.js";

let h: Harness;
afterEach(() => h?.cleanup());
const item = () => ({ ...h.ctx.holder.state.items[0]!, status: "in_progress" as const });

describe("commitProblem", () => {
  it("passes when only the expected lockfile changed and it is in sync", async () => {
    h = await makeHarness();
    expect(await commitProblem(h.ctx, item())).toBeUndefined();
    expect(h.tools.verifyLockfile).toHaveBeenCalledWith("/target", expect.anything(), "npm");
  });

  it("rejects a stray yarn.lock (the PR #23 case) before any commit", async () => {
    h = await makeHarness();
    h.tools.changedFiles.mockResolvedValue({ ...ok, files: ["package.json", "yarn.lock"] });
    expect(await commitProblem(h.ctx, item())).toContain("yarn.lock changed or was created, but this repository's lockfile is package-lock.json");
    expect(h.tools.verifyLockfile).not.toHaveBeenCalled();
  });

  it("rejects an out-of-sync lockfile with the manager's message", async () => {
    h = await makeHarness();
    h.tools.verifyLockfile.mockResolvedValue({ ...failed, stderr: "lock file's jest@26.6.3 does not satisfy jest@30.5.2" });
    expect(await commitProblem(h.ctx, item())).toContain("does not satisfy jest@30.5.2");
  });

  it("reports an empty tree as a vanished bump, and an unreadable status", async () => {
    h = await makeHarness();
    h.tools.changedFiles.mockResolvedValue({ ...ok, files: [] });
    expect(await commitProblem(h.ctx, item())).toContain("the bump itself vanished");
    h.tools.changedFiles.mockResolvedValue(failed);
    expect(await commitProblem(h.ctx, item())).toContain("could not read git status");
  });

  it("reports a reverted upgrade (faker back to ^5.1.0)", async () => {
    h = await makeHarness();
    h.tools.readPinned.mockResolvedValue({ ok: true, versions: { axios: "^0.27.2" } });
    h.tools.readLocked.mockResolvedValue({ ok: true, versions: { axios: "0.27.2" } });
    expect(await commitProblem(h.ctx, item())).toBe(
      "Lockfile integrity check failed: the upgrade of axios to 1.7.9 was reverted: package.json says ^0.27.2 and the lockfile resolves 0.27.2.",
    );
    h.tools.readLocked.mockResolvedValue({ ok: true, versions: { axios: "1.7.9" } });
    expect(await commitProblem(h.ctx, item())).toBeUndefined();
    h.tools.readPinned.mockResolvedValue({ ok: true, versions: {} });
    expect(await commitProblem(h.ctx, item())).toBeUndefined();
  });

  it("does not guess a revert when package.json or the lockfile cannot be read, but still verifies the lockfile", async () => {
    h = await makeHarness();
    h.tools.readPinned.mockResolvedValue({ ok: false, reason: "manifest-unreadable", message: "EACCES" });
    expect(await commitProblem(h.ctx, item())).toBeUndefined();
    expect(h.tools.readLocked).not.toHaveBeenCalled();
    h.tools.readPinned.mockResolvedValue({ ok: true, versions: { axios: "1.7.9" } });
    h.tools.readLocked.mockResolvedValue({ ok: false, message: "ENOENT" });
    h.tools.verifyLockfile.mockResolvedValue({ ...failed, stdout: "", stderr: "package.json and package-lock.json are not in sync" });
    expect(await commitProblem(h.ctx, item())).toBe(
      "Lockfile integrity check failed: the lockfile does not satisfy package.json: package.json and package-lock.json are not in sync",
    );
  });

  it("works without a known manager (no stray check)", async () => {
    h = await makeHarness();
    h.ctx.holder.state = { ...h.ctx.holder.state, packageManager: undefined };
    expect(await commitProblem(h.ctx, item())).toContain("lockfile is unknown");
  });
});

describe("ensureManager", () => {
  it("decides once from the base branch's tracked files and persists it", async () => {
    h = await makeHarness();
    h.ctx.holder.state = { ...h.ctx.holder.state, packageManager: undefined };
    h.tools.trackedFiles.mockResolvedValue({ ...ok, files: ["package.json", "yarn.lock"] });
    expect(await ensureManager(h.ctx)).toBe("yarn");
    h.tools.trackedFiles.mockClear();
    expect(await ensureManager(h.ctx)).toBe("yarn");
    expect(h.tools.trackedFiles).not.toHaveBeenCalled();
    expect(h.tools.trackedFiles).not.toHaveBeenCalled();
  });

  it("stays undecided when git cannot list the base", async () => {
    h = await makeHarness();
    h.ctx.holder.state = { ...h.ctx.holder.state, packageManager: undefined };
    h.tools.trackedFiles.mockResolvedValue(failed);
    expect(await ensureManager(h.ctx)).toBeUndefined();
  });
});
