import { beforeEach, describe, expect, it, vi } from "vitest";
import { runCommand, type RunFailure, type RunResult } from "./exec.js";
import {
  checkout,
  commitAll,
  createBranch,
  currentBranch,
  deleteBranch,
  deleteRemoteBranch,
  isClean,
  push,
  resetHard,
  treeSnapshot,
  changedFiles,
  detectBaseBranch,
  trackedFiles,
  cleanUntracked,
  inspectChanges,
} from "./git.js";

vi.mock("./exec.js", () => ({ runCommand: vi.fn() }));

const limits = { timeoutMs: 1000 };
const run = vi.mocked(runCommand);

function ok(stdout = ""): RunResult {
  return { ok: true, stdout, stderr: "", durationMs: 3, truncated: false };
}

function fail(over: Partial<RunFailure> = {}): RunFailure {
  return {
    ok: false,
    reason: "nonzero-exit",
    exitCode: 1,
    stdout: "",
    stderr: "",
    durationMs: 3,
    truncated: false,
    ...over,
  };
}

function onBranch(branch: string): void {
  run.mockImplementation(async (_file, args) =>
    args[0] === "rev-parse" ? ok(`${branch}\n`) : ok(),
  );
}

function calledArgs(): string[][] {
  return run.mock.calls.map(([, args]) => [...args]);
}

beforeEach(() => {
  vi.resetAllMocks();
});

describe("changedFiles", () => {
  it("lists modified, deleted, renamed and untracked paths", async () => {
    run.mockResolvedValue(ok(' M a.ts\n D test/x.js\nR  old.js -> new.js\n?? "u v.js"\n'));
    expect(await changedFiles("/r", limits)).toMatchObject({ ok: true, files: ["a.ts", "test/x.js", "old.js", "new.js", "u v.js"] });
  });

  it("returns the failure", async () => {
    run.mockResolvedValue(fail());
    expect(await changedFiles("/r", limits)).toMatchObject({ ok: false });
  });
});

describe("treeSnapshot", () => {
  it("combines status and the diff against HEAD", async () => {
    run.mockImplementation(async (_file, args) => (args[0] === "status" ? ok(" M a.ts\n") : ok("+line")));
    expect(await treeSnapshot("/r", limits)).toMatchObject({ ok: true, snapshot: " M a.ts\n\n--\n+line" });
    expect(calledArgs()).toEqual([["status", "--porcelain", "--untracked-files=all"], ["diff", "HEAD"]]);
  });

  it("returns the failure of either command", async () => {
    run.mockResolvedValueOnce(fail({ stderr: "no repo" }));
    expect(await treeSnapshot("/r", limits)).toMatchObject({ ok: false, stderr: "no repo" });
    run.mockResolvedValueOnce(ok()).mockResolvedValueOnce(fail({ stderr: "bad diff" }));
    expect(await treeSnapshot("/r", limits)).toMatchObject({ ok: false, stderr: "bad diff" });
  });
});

describe("currentBranch / isClean", () => {
  it("returns the trimmed branch name", async () => {
    run.mockResolvedValue(ok("feature/x\n"));
    expect(await currentBranch("/r", limits)).toMatchObject({ ok: true, branch: "feature/x" });
    expect(run).toHaveBeenCalledWith("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: "/r",
      ...limits,
    });
  });

  it("passes failures through", async () => {
    run.mockResolvedValue(fail({ reason: "timeout", exitCode: null }));
    expect(await currentBranch("/r", limits)).toMatchObject({ ok: false, reason: "timeout" });
    expect(await isClean("/r", limits)).toMatchObject({ ok: false, reason: "timeout" });
  });

  it("reports clean and dirty worktrees", async () => {
    run.mockResolvedValueOnce(ok(""));
    expect(await isClean("/r", limits)).toMatchObject({ ok: true, clean: true });
    run.mockResolvedValueOnce(ok(" M src/a.ts\n"));
    expect(await isClean("/r", limits)).toMatchObject({ ok: true, clean: false });
  });
});

describe("createBranch / checkout", () => {
  function branchExists(exists: boolean): void {
    run.mockImplementation(async (_file, args) =>
      args[0] === "rev-parse" && !exists ? fail({ exitCode: 1 }) : ok(),
    );
  }

  const verify = ["rev-parse", "--verify", "--quiet", "refs/heads/nightshift/axios-1.7.9"];

  it("creates a branch from a ref when it does not exist", async () => {
    branchExists(false);
    expect(await createBranch("/r", "nightshift/axios-1.7.9", "main", limits)).toMatchObject({
      ok: true,
    });
    expect(calledArgs()).toEqual([verify, ["checkout", "-b", "nightshift/axios-1.7.9", "main"]]);
  });

  it("checks out and hard-resets an existing branch left by a crashed attempt", async () => {
    branchExists(true);
    expect(await createBranch("/r", "nightshift/axios-1.7.9", "main", limits)).toMatchObject({
      ok: true,
    });
    expect(calledArgs()).toEqual([
      verify,
      ["checkout", "--force", "nightshift/axios-1.7.9"],
      ["reset", "--hard", "main"],
    ]);
  });

  it("does not reset when switching to the existing branch fails", async () => {
    run.mockImplementation(async (_file, args) =>
      args[0] === "checkout" ? fail({ stderr: "locked" }) : ok(),
    );
    expect(await createBranch("/r", "nightshift/axios-1.7.9", "main", limits)).toMatchObject({
      ok: false,
      stderr: "locked",
    });
    expect(calledArgs()).toHaveLength(2);
  });

  it("returns branch lookup failures other than not-found", async () => {
    run.mockResolvedValue(fail({ reason: "timeout", exitCode: null }));
    expect(await createBranch("/r", "a", "main", limits)).toMatchObject({ reason: "timeout" });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it.each(["main", "master", "refs/heads/main"])("refuses to create %s", async (name) => {
    expect(await createBranch("/r", name, "HEAD", limits)).toMatchObject({
      ok: false,
      reason: "protected-branch",
    });
    expect(run).not.toHaveBeenCalled();
  });

  it("rejects option-like refs", async () => {
    expect(await createBranch("/r", "-x", "main", limits)).toMatchObject({ reason: "invalid-argument" });
    expect(await createBranch("/r", "ok", "--orphan", limits)).toMatchObject({
      reason: "invalid-argument",
    });
    expect(await checkout("/r", "--force", limits)).toMatchObject({ reason: "invalid-argument" });
    expect(run).not.toHaveBeenCalled();
  });

  it("checks out a ref, including main (read-side)", async () => {
    run.mockResolvedValue(ok());
    expect(await checkout("/r", "main", limits)).toMatchObject({ ok: true });
    expect(calledArgs()).toEqual([["checkout", "main"]]);
  });

  it("returns git failures as data", async () => {
    run.mockResolvedValue(fail({ stderr: "already exists" }));
    expect(await createBranch("/r", "a", "main", limits)).toMatchObject({
      ok: false,
      reason: "nonzero-exit",
    });
  });
});

describe("detectBaseBranch", () => {
  it("reads origin/HEAD and strips the remote", async () => {
    run.mockResolvedValue(ok("origin/master\n"));
    expect(await detectBaseBranch("/r", limits)).toMatchObject({ ok: true, branch: "master" });
    expect(calledArgs()).toEqual([["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]]);
  });

  it("returns the git failure, and fails on an empty answer", async () => {
    run.mockResolvedValue(fail({ stderr: "no origin/HEAD" }));
    expect(await detectBaseBranch("/r", limits)).toMatchObject({ ok: false, stderr: "no origin/HEAD" });
    run.mockResolvedValue(ok("\n"));
    expect(await detectBaseBranch("/r", limits)).toMatchObject({ ok: false });
  });
});

describe("commitAll", () => {
  it("runs the commit with HUSKY=0 and never --no-verify", async () => {
    onBranch("nightshift/x");
    await commitAll("/r", "bump x", limits);
    const commit = run.mock.calls.find(([, args]) => args[0] === "commit");
    expect(commit?.[2]).toMatchObject({ cwd: "/r", env: { HUSKY: "0" } });
    expect(commit?.[1]).not.toContain("--no-verify");
  });

  it("stages and commits on a feature branch", async () => {
    onBranch("nightshift/x");
    expect(await commitAll("/r", "bump x", limits)).toMatchObject({ ok: true });
    expect(calledArgs()).toEqual([
      ["rev-parse", "--abbrev-ref", "HEAD"],
      ["add", "-A"],
      ["commit", "-m", "bump x"],
    ]);
  });

  it.each(["main", "master"])("refuses on %s", async (branch) => {
    onBranch(branch);
    expect(await commitAll("/r", "msg", limits)).toMatchObject({ reason: "protected-branch" });
    expect(calledArgs()).toEqual([["rev-parse", "--abbrev-ref", "HEAD"]]);
  });

  it("returns branch lookup failures", async () => {
    run.mockResolvedValue(fail({ stderr: "not a repo" }));
    expect(await commitAll("/r", "msg", limits)).toMatchObject({ ok: false, reason: "nonzero-exit" });
  });

  it("returns add failures without committing", async () => {
    run.mockImplementation(async (_f, args) =>
      args[0] === "rev-parse" ? ok("feat\n") : fail({ stderr: "add failed" }),
    );
    expect(await commitAll("/r", "msg", limits)).toMatchObject({ ok: false, stderr: "add failed" });
    expect(calledArgs()).toHaveLength(2);
  });

  it("rejects an empty message", async () => {
    expect(await commitAll("/r", "  ", limits)).toMatchObject({ reason: "invalid-argument" });
    expect(run).not.toHaveBeenCalled();
  });
});

describe("resetHard", () => {
  it("resets on a feature branch", async () => {
    onBranch("nightshift/x");
    expect(await resetHard("/r", "HEAD~1", limits)).toMatchObject({ ok: true });
    expect(calledArgs()).toEqual([["reset", "--hard", "HEAD~1"]]);
  });

  it.each(["main", "master"])("works on %s with a dirty worktree (crash recovery)", async (branch) => {
    run.mockImplementation(async (_file, args) => {
      if (args[0] === "rev-parse") return ok(`${branch}\n`);
      if (args[0] === "status") return ok(" M package.json\n");
      return ok();
    });
    expect(await isClean("/r", limits)).toMatchObject({ clean: false });
    expect(await resetHard("/r", "main", limits)).toMatchObject({ ok: true });
    expect(calledArgs().at(-1)).toEqual(["reset", "--hard", "main"]);
    expect(calledArgs().filter((args) => args[0] === "reset")).toHaveLength(1);
  });

  it("rejects option-like refs", async () => {
    expect(await resetHard("/r", "--merge", limits)).toMatchObject({ reason: "invalid-argument" });
    expect(run).not.toHaveBeenCalled();
  });
});

describe("deleteBranch", () => {
  it("force-deletes so a dirty worktree cannot block rollback", async () => {
    run.mockResolvedValue(ok());
    await deleteBranch("/r", "nightshift/x", limits);
    expect(calledArgs()).toEqual([["branch", "-D", "nightshift/x"]]);
  });

  it("succeeds when the branch does not exist, so a rollback can run twice", async () => {
    run.mockResolvedValue(fail({ stderr: "error: branch 'nightshift/x' not found\n" }));
    expect(await deleteBranch("/r", "nightshift/x", limits)).toMatchObject({ ok: true });
  });

  it("returns other failures, and a missing branch of another name, as data", async () => {
    run.mockResolvedValue(fail({ stderr: "error: cannot delete branch 'nightshift/x' used by worktree" }));
    expect(await deleteBranch("/r", "nightshift/x", limits)).toMatchObject({ ok: false });
    run.mockResolvedValue(fail({ stderr: "error: branch 'nightshift/y' not found" }));
    expect(await deleteBranch("/r", "nightshift/x", limits)).toMatchObject({ ok: false });
    run.mockResolvedValue(fail({ reason: "timeout", exitCode: null, stderr: "error: branch 'nightshift/x' not found" }));
    expect(await deleteBranch("/r", "nightshift/x", limits)).toMatchObject({ ok: false, reason: "timeout" });
  });

  it.each(["main", "master", "refs/heads/master"])("refuses to delete %s", async (name) => {
    expect(await deleteBranch("/r", name, limits)).toMatchObject({ reason: "protected-branch" });
    expect(run).not.toHaveBeenCalled();
  });
});

describe("deleteRemoteBranch", () => {
  it("deletes the branch on origin", async () => {
    run.mockResolvedValue(ok());
    expect(await deleteRemoteBranch("/r", "nightshift/x", limits)).toMatchObject({ ok: true });
    expect(calledArgs()).toEqual([["push", "origin", "--delete", "nightshift/x"]]);
  });

  it("succeeds when the remote branch is already gone", async () => {
    run.mockResolvedValue(fail({ stderr: "error: unable to delete 'nightshift/x': remote ref does not exist" }));
    expect(await deleteRemoteBranch("/r", "nightshift/x", limits)).toMatchObject({ ok: true });
  });

  it("returns other failures as data", async () => {
    run.mockResolvedValue(fail({ stderr: "fatal: could not read from remote" }));
    expect(await deleteRemoteBranch("/r", "nightshift/x", limits)).toMatchObject({ ok: false });
    run.mockResolvedValue(fail({ reason: "timeout", exitCode: null, stderr: "remote ref does not exist" }));
    expect(await deleteRemoteBranch("/r", "nightshift/x", limits)).toMatchObject({ ok: false });
  });

  it.each(["main", "master", "refs/heads/main", "--all"])("refuses %s", async (name) => {
    expect(await deleteRemoteBranch("/r", name, limits)).toMatchObject({ ok: false });
    expect(run).not.toHaveBeenCalled();
  });
});

describe("push", () => {
  it("pushes a feature branch to origin", async () => {
    run.mockResolvedValue(ok());
    expect(await push("/r", "nightshift/x", limits)).toMatchObject({ ok: true });
    expect(calledArgs()).toEqual([["push", "--force-with-lease", "--set-upstream", "origin", "nightshift/x"]]);
  });

  it("does not force a branch that is not ours", async () => {
    run.mockResolvedValue(ok());
    await push("/r", "feature/x", limits);
    expect(calledArgs()).toEqual([["push", "--set-upstream", "origin", "feature/x"]]);
  });

  it.each(["main", "master", "refs/heads/main"])("refuses to push %s", async (branch) => {
    expect(await push("/r", branch, limits)).toMatchObject({ reason: "protected-branch" });
    expect(run).not.toHaveBeenCalled();
  });

  it("rejects refspec tricks", async () => {
    expect(await push("/r", "+x:main", limits)).toMatchObject({ reason: "invalid-argument" });
    expect(await push("/r", "x:main", limits)).toMatchObject({ reason: "invalid-argument" });
    expect(run).not.toHaveBeenCalled();
  });

  it("returns timeouts as data", async () => {
    run.mockResolvedValue(fail({ reason: "timeout", exitCode: null }));
    expect(await push("/r", "x", limits)).toMatchObject({ ok: false, reason: "timeout" });
  });
});

describe("trackedFiles and cleanUntracked", () => {
  it("lists what the base branch tracks, and refuses option-like refs", async () => {
    run.mockResolvedValue(ok("package.json\npackage-lock.json\n"));
    expect(await trackedFiles("/r", "master", limits)).toMatchObject({ ok: true, files: ["package.json", "package-lock.json"] });
    expect(calledArgs()).toEqual([["ls-tree", "--name-only", "master"]]);
    expect(await trackedFiles("/r", "--all", limits)).toMatchObject({ reason: "invalid-argument" });
    run.mockResolvedValue(fail());
    expect(await trackedFiles("/r", "master", limits)).toMatchObject({ ok: false });
  });

  it("cleans untracked files with git clean -fd", async () => {
    run.mockResolvedValue(ok());
    await cleanUntracked("/r", limits);
    expect(calledArgs()).toEqual([["clean", "-fd"]]);
  });
});

describe("inspectChanges", () => {
  it("stages, then reports added lines, modified and deleted files", async () => {
    run.mockImplementation(async (_f, args) => {
      if (args.includes("--name-status")) return ok("M\tsrc/a.js\nD\ttest/x.js\nR100\told.js\tnew.js\nA\tnew.txt\n");
      if (args.includes("-U0")) return ok("+++ b/src/a.js\n+// NOSONAR\n-old\n+fixed\n");
      return ok();
    });
    expect(await inspectChanges("/r", limits)).toMatchObject({ ok: true, added: "// NOSONAR\nfixed", modified: ["src/a.js", "test/x.js", "old.js"], deleted: ["test/x.js", "old.js"] });
    expect(calledArgs()[0]).toEqual(["add", "-A"]);
  });

  it("returns the first failing git step", async () => {
    run.mockResolvedValueOnce(fail({ stderr: "add" }));
    expect(await inspectChanges("/r", limits)).toMatchObject({ stderr: "add" });
    run.mockResolvedValueOnce(ok()).mockResolvedValueOnce(fail({ stderr: "names" }));
    expect(await inspectChanges("/r", limits)).toMatchObject({ stderr: "names" });
    run.mockResolvedValueOnce(ok()).mockResolvedValueOnce(ok()).mockResolvedValueOnce(fail({ stderr: "patch" }));
    expect(await inspectChanges("/r", limits)).toMatchObject({ stderr: "patch" });
  });
});
