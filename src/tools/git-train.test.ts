import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCommand, type RunResult } from "./exec.js";
import { applyPatch, branchPatch, conflictMarkers, fetchBranch, headCommit, mergeBase, showFile } from "./git.js";

vi.mock("./exec.js", () => ({ runCommand: vi.fn() }));

const limits = { timeoutMs: 1000 };
const run = vi.mocked(runCommand);
const ok = (stdout = ""): RunResult => ({ ok: true, stdout, stderr: "", durationMs: 1, truncated: false });
const failure: RunResult = { ok: false, reason: "nonzero-exit", exitCode: 1, stdout: "", stderr: "bad", durationMs: 1, truncated: false };

let dir = "";
beforeEach(() => {
  vi.resetAllMocks();
  dir = mkdtempSync(join(tmpdir(), "ns-git-train-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("merge train git tools", () => {
  it("fetches one branch into its remote-tracking ref and refuses odd refs", async () => {
    run.mockResolvedValue(ok());
    await fetchBranch("/r", "nightshift/a-1", limits);
    expect(run).toHaveBeenCalledWith("git", ["fetch", "origin", "+refs/heads/nightshift/a-1:refs/remotes/origin/nightshift/a-1"], { cwd: "/r", ...limits });
    expect(await fetchBranch("/r", "-x", limits)).toMatchObject({ ok: false, reason: "invalid-argument" });
  });

  it("diffs a branch from its merge base without the manifest and lockfiles", async () => {
    run.mockImplementation(async (_file, args) => (args.includes("--name-only") ? ok("src/a.js\nsrc/b.js\n") : ok("PATCH")));
    const result = await branchPatch("/r", "master", "origin/nightshift/a-1", limits);
    expect(result).toMatchObject({ ok: true, patch: "PATCH", files: ["src/a.js", "src/b.js"] });
    expect(run.mock.calls[0]?.[1]).toEqual([
      "diff", "--binary", "master...origin/nightshift/a-1", "--", ".",
      ":!package-lock.json", ":!yarn.lock", ":!pnpm-lock.yaml", ":!package.json",
    ]);
  });

  it("passes on a failing diff", async () => {
    run.mockResolvedValueOnce(failure);
    expect(await branchPatch("/r", "master", "x", limits)).toEqual(failure);
    run.mockResolvedValueOnce(ok("P")).mockResolvedValueOnce(failure);
    expect(await branchPatch("/r", "master", "x", limits)).toEqual(failure);
    expect(await branchPatch("/r", "-m", "x", limits)).toMatchObject({ reason: "invalid-argument" });
  });

  it("applies a patch 3-way from a temp file", async () => {
    run.mockResolvedValue(ok());
    expect((await applyPatch("/r", "diff --git a b\n", limits)).ok).toBe(true);
    const args = run.mock.calls[0]?.[1] ?? [];
    expect(args.slice(0, 3)).toEqual(["apply", "--3way", "--whitespace=nowarn"]);
    expect(args[3]).toMatch(/change\.patch$/);
  });

  it("shows a file at a ref, the head commit and the merge base", async () => {
    run.mockResolvedValue(ok("abc\n"));
    expect(await showFile("/r", "origin/x", "package.json", limits)).toMatchObject({ ok: true, text: "abc\n" });
    expect(run).toHaveBeenLastCalledWith("git", ["show", "origin/x:package.json"], { cwd: "/r", ...limits });
    expect(await headCommit("/r", limits)).toMatchObject({ ok: true, sha: "abc" });
    expect(await mergeBase("/r", "master", "origin/x", limits)).toMatchObject({ ok: true, sha: "abc" });
    expect(await showFile("/r", "x", "../etc passwd", limits)).toMatchObject({ reason: "invalid-argument" });
    expect(await mergeBase("/r", "-x", "y", limits)).toMatchObject({ reason: "invalid-argument" });
    run.mockResolvedValue(failure);
    expect(await showFile("/r", "x", "package.json", limits)).toEqual(failure);
    expect(await headCommit("/r", limits)).toEqual(failure);
    expect(await mergeBase("/r", "a", "b", limits)).toEqual(failure);
  });

  it("finds files that still hold conflict markers", async () => {
    writeFileSync(join(dir, "a.js"), "x\n<<<<<<< ours\na\n=======\nb\n>>>>>>> theirs\n");
    writeFileSync(join(dir, "b.js"), "const s = '<<<<<<<';\n");
    expect(await conflictMarkers(dir, ["a.js", "b.js", "gone.js"])).toEqual(["a.js"]);
  });
});
