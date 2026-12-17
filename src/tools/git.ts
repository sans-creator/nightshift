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
  return git(cwd, ["checkout", "-b", name, fromRef], limits);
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
  return git(cwd, ["commit", "-m", message], limits);
}

export async function resetHard(cwd: string, ref: string, limits: Limits): Promise<GitResult> {
  const bad = checkRef(ref);
  if (bad) {
    return bad;
  }
  const blocked = await checkCurrentBranch(cwd, limits);
  if (blocked) {
    return blocked;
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

export async function push(cwd: string, branch: string, limits: Limits): Promise<GitResult> {
  const bad = checkWriteTarget(branch);
  if (bad) {
    return bad;
  }
  return git(cwd, ["push", "--set-upstream", "origin", branch], limits);
}
