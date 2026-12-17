import { beforeEach, describe, expect, it, vi } from "vitest";
import { runCommand, type RunFailure, type RunResult } from "./exec.js";
import {
  checkout,
  commitAll,
  createBranch,
  currentBranch,
  deleteBranch,
  isClean,
  push,
  resetHard,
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
  it("creates a branch from a ref", async () => {
    run.mockResolvedValue(ok());
    await createBranch("/r", "nightshift/axios-1.7.9", "main", limits);
    expect(calledArgs()).toEqual([["checkout", "-b", "nightshift/axios-1.7.9", "main"]]);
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

describe("commitAll", () => {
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
    expect(calledArgs()[1]).toEqual(["reset", "--hard", "HEAD~1"]);
  });

  it("refuses on main", async () => {
    onBranch("main");
    expect(await resetHard("/r", "HEAD~1", limits)).toMatchObject({ reason: "protected-branch" });
    expect(calledArgs()).toHaveLength(1);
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

  it.each(["main", "master", "refs/heads/master"])("refuses to delete %s", async (name) => {
    expect(await deleteBranch("/r", name, limits)).toMatchObject({ reason: "protected-branch" });
    expect(run).not.toHaveBeenCalled();
  });
});

describe("push", () => {
  it("pushes a feature branch to origin", async () => {
    run.mockResolvedValue(ok());
    expect(await push("/r", "nightshift/x", limits)).toMatchObject({ ok: true });
    expect(calledArgs()).toEqual([["push", "--set-upstream", "origin", "nightshift/x"]]);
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
