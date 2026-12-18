import {
  runCommand,
  type ArgumentFailure,
  type Limits,
  type RunFailure,
  type RunOk,
  type RunResult,
} from "./exec.js";

export type GitResult = RunResult | ArgumentFailure;
export type BranchResult = (RunOk & { branch: string }) | RunFailure;
export type CleanResult = (RunOk & { clean: boolean }) | RunFailure;

const PROTECTED_BRANCHES: ReadonlySet<string> = new Set(["main", "master"]);
const REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/~^@{}-]*$/;

function git(cwd: string, args: string[], limits: Limits): Promise<RunResult> {
  return runCommand("git", args, { cwd, ...limits });
}

function invalid(message: string): ArgumentFailure {
  return { ok: false, reason: "invalid-argument", message };
}

function isProtected(name: string): boolean {
  return PROTECTED_BRANCHES.has(name.replace(/^refs\/heads\//, ""));
}

function refusal(name: string): ArgumentFailure {
  return {
    ok: false,
    reason: "protected-branch",
    message: `refusing to write to protected branch "${name}"`,
  };
}

function checkRef(ref: string): ArgumentFailure | undefined {
  return REF_PATTERN.test(ref) ? undefined : invalid(`invalid ref "${ref}"`);
}

/** Validates a branch that is about to be written to. */
function checkWriteTarget(name: string): ArgumentFailure | undefined {
  const bad = checkRef(name);
  if (bad) {
    return bad;
  }
  return isProtected(name) ? refusal(name) : undefined;
}

export async function currentBranch(cwd: string, limits: Limits): Promise<BranchResult> {
  const result = await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"], limits);
  return result.ok ? { ...result, branch: result.stdout.trim() } : result;
}

export async function isClean(cwd: string, limits: Limits): Promise<CleanResult> {
  const result = await git(cwd, ["status", "--porcelain"], limits);
  return result.ok ? { ...result, clean: result.stdout.trim() === "" } : result;
}

export type ChangedResult = (RunOk & { files: string[] }) | RunFailure;

function porcelainPaths(stdout: string): string[] {
  const unquote = (path: string): string => path.replace(/^"(.*)"$/, "$1");
  return stdout
    .split("\n")
    .filter((line) => line.length > 3)
    .flatMap((line) => line.slice(3).split(" -> ").map(unquote));
}

/** Every path with uncommitted changes (modified, deleted, renamed or untracked). */
export async function changedFiles(cwd: string, limits: Limits): Promise<ChangedResult> {
  const status = await git(cwd, ["status", "--porcelain", "--untracked-files=all"], limits);
  return status.ok ? { ...status, files: porcelainPaths(status.stdout) } : status;
}

export type BaseBranchResult = (RunOk & { branch: string }) | RunFailure;

/** The remote default branch, from `git symbolic-ref refs/remotes/origin/HEAD`. */
export async function detectBaseBranch(cwd: string, limits: Limits): Promise<BaseBranchResult> {
  const result = await git(cwd, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], limits);
  if (!result.ok) {
    return result;
  }
  const branch = result.stdout.trim().replace(/^origin\//, "");
  return branch === "" ? { ok: false, reason: "nonzero-exit", exitCode: 0, stdout: result.stdout, stderr: "origin/HEAD names no branch", durationMs: result.durationMs, truncated: false } : { ...result, branch };
}

export type SnapshotResult = (RunOk & { snapshot: string }) | RunFailure;

/** A fingerprint of the working tree (status plus diff against HEAD), to detect whether files changed. */
export async function treeSnapshot(cwd: string, limits: Limits): Promise<SnapshotResult> {
  const status = await git(cwd, ["status", "--porcelain", "--untracked-files=all"], limits);
  if (!status.ok) {
    return status;
  }
  const diff = await git(cwd, ["diff", "HEAD"], limits);
  return diff.ok ? { ...diff, snapshot: `${status.stdout}\n--\n${diff.stdout}` } : diff;
}

/** Fails when the checked-out branch is protected (or cannot be determined). */
async function checkCurrentBranch(
  cwd: string,
  limits: Limits,
): Promise<RunFailure | ArgumentFailure | undefined> {
  const branch = await currentBranch(cwd, limits);
  if (!branch.ok) {
    return branch;
  }
  return isProtected(branch.branch) ? refusal(branch.branch) : undefined;
}

async function branchExists(
  cwd: string,
  name: string,
  limits: Limits,
): Promise<RunFailure | boolean> {
  const result = await git(cwd, ["rev-parse", "--verify", "--quiet", `refs/heads/${name}`], limits);
  if (result.ok) {
    return true;
  }
  return result.reason === "nonzero-exit" && result.exitCode === 1 ? false : result;
}

/** Leftover branch from an interrupted attempt: switch to it and discard its state. */
async function resetExisting(
  cwd: string,
  name: string,
  fromRef: string,
  limits: Limits,
): Promise<RunResult> {
  const switched = await git(cwd, ["checkout", "--force", name], limits);
  return switched.ok ? git(cwd, ["reset", "--hard", fromRef], limits) : switched;
}

/** Idempotent: ends on `name` at `fromRef` whether or not the branch already existed. */
export async function createBranch(
  cwd: string,
  name: string,
  fromRef: string,
  limits: Limits,
): Promise<GitResult> {
  const bad = checkWriteTarget(name) ?? checkRef(fromRef);
  if (bad) {
    return bad;
  }
  const exists = await branchExists(cwd, name, limits);
  if (typeof exists !== "boolean") {
    return exists;
  }
  return exists
    ? resetExisting(cwd, name, fromRef, limits)
    : git(cwd, ["checkout", "-b", name, fromRef], limits);
}

export async function checkout(cwd: string, ref: string, limits: Limits): Promise<GitResult> {
  const bad = checkRef(ref);
  if (bad) {
    return bad;
  }
  return git(cwd, ["checkout", ref], limits);
}

export async function commitAll(
  cwd: string,
  message: string,
  limits: Limits,
): Promise<GitResult> {
  if (message.trim() === "") {
    return invalid("commit message must not be empty");
  }
  const blocked = await checkCurrentBranch(cwd, limits);
  if (blocked) {
    return blocked;
  }
  const added = await git(cwd, ["add", "-A"], limits);
  if (!added.ok) {
    return added;
  }
  // HUSKY=0 keeps a developer's git hooks (husky, lint-staged) out of nightshift's commits; never --no-verify.
  return runCommand("git", ["commit", "-m", message], { cwd, env: { HUSKY: "0" }, ...limits });
}

/** A discard, not a write to any branch: allowed on main/master so crash recovery can reset. */
export async function resetHard(cwd: string, ref: string, limits: Limits): Promise<GitResult> {
  const bad = checkRef(ref);
  if (bad) {
    return bad;
  }
  return git(cwd, ["reset", "--hard", ref], limits);
}

export async function deleteBranch(
  cwd: string,
  name: string,
  limits: Limits,
): Promise<GitResult> {
  const bad = checkWriteTarget(name);
  if (bad) {
    return bad;
  }
  return git(cwd, ["branch", "-D", name], limits);
}

/** Our own upgrade branches: the only ones a push may overwrite. */
export const OWN_BRANCH_PREFIX = "nightshift/";

/**
 * Pushes a branch to origin. A `nightshift/*` branch is pushed with `--force-with-lease`, so a
 * retry after a crash replaces its own stale remote branch; main and master are never pushed.
 */
export async function push(cwd: string, branch: string, limits: Limits): Promise<GitResult> {
  const bad = checkWriteTarget(branch);
  if (bad) {
    return bad;
  }
  const lease = branch.startsWith(OWN_BRANCH_PREFIX) ? ["--force-with-lease"] : [];
  return git(cwd, ["push", ...lease, "--set-upstream", "origin", branch], limits);
}

/** A deletion git refused because the remote branch is already gone counts as done. */
function alreadyGone(result: RunResult): RunOk | undefined {
  if (result.ok || result.reason !== "nonzero-exit" || !/remote ref does not exist/i.test(result.stderr)) {
    return undefined;
  }
  const { stdout, stderr, durationMs, truncated } = result;
  return { ok: true, stdout, stderr, durationMs, truncated };
}

/** Idempotent: deletes a branch on origin, and succeeds when it is already gone. */
export async function deleteRemoteBranch(
  cwd: string,
  name: string,
  limits: Limits,
): Promise<GitResult> {
  const bad = checkWriteTarget(name);
  if (bad) {
    return bad;
  }
  const result = await git(cwd, ["push", "origin", "--delete", name], limits);
  return alreadyGone(result) ?? result;
}
