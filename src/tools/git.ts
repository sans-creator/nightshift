import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

export type TrackedResult = (RunOk & { files: string[] }) | RunFailure | ArgumentFailure;

/** Top-level paths tracked on `ref`, e.g. to see which lockfile the base branch has. */
export async function trackedFiles(cwd: string, ref: string, limits: Limits): Promise<TrackedResult> {
  const bad = checkRef(ref);
  if (bad) {
    return bad;
  }
  const result = await git(cwd, ["ls-tree", "--name-only", ref], limits);
  return result.ok ? { ...result, files: result.stdout.split("\n").filter((line) => line !== "") } : result;
}

/** Removes untracked, non-ignored files a failed or finished item left behind (a stray yarn.lock, say). */
export function cleanUntracked(cwd: string, limits: Limits): Promise<RunResult> {
  return git(cwd, ["clean", "-fd"], limits);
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
  if (!diff.ok) {
    return diff;
  }
  // `git diff` ignores untracked files, so their content is hashed in: editing one must show.
  const untracked = await untrackedHashes(cwd, status.stdout);
  return { ...diff, snapshot: `${status.stdout}\n--\n${diff.stdout}${untracked === "" ? "" : `\n--\n${untracked}`}` };
}

async function untrackedHashes(cwd: string, porcelain: string): Promise<string> {
  const paths = porcelain.split("\n").filter((line) => line.startsWith("?? ")).map((line) => line.slice(3).replace(/^"(.*)"$/, "$1"));
  const lines: string[] = [];
  for (const path of paths) {
    try {
      lines.push(`${path} ${createHash("sha256").update(await readFile(join(cwd, path))).digest("hex")}`);
    } catch {
      lines.push(`${path} unreadable`);
    }
  }
  return lines.join("\n");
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

/**
 * Idempotent: force-deletes a local branch, and succeeds when it does not exist (a rollback after a
 * failed `createBranch`, or a re-run of one that already deleted it).
 */
export async function deleteBranch(
  cwd: string,
  name: string,
  limits: Limits,
): Promise<GitResult> {
  const bad = checkWriteTarget(name);
  if (bad) {
    return bad;
  }
  const result = await git(cwd, ["branch", "-D", name], limits);
  return alreadyGone(result, (stderr) => stderr.includes(`branch '${name}' not found`)) ?? result;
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

/** A deletion git refused because the branch is already gone counts as done. */
function alreadyGone(result: RunResult, isMissing: (stderr: string) => boolean): RunOk | undefined {
  if (result.ok || result.reason !== "nonzero-exit" || !isMissing(result.stderr)) {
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
  return alreadyGone(result, (stderr) => /remote ref does not exist/i.test(stderr)) ?? result;
}

/** Fetches one branch of origin into refs/remotes/origin/<branch> (the PR branches live only there). */
export async function fetchBranch(cwd: string, branch: string, limits: Limits): Promise<GitResult> {
  const bad = checkRef(branch);
  if (bad) {
    return bad;
  }
  return git(cwd, ["fetch", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`], limits);
}

/** The manifest and the lockfiles: the merge train takes their changes another way. */
export const MANIFEST_FILES = ["package-lock.json", "yarn.lock", "pnpm-lock.yaml", "package.json"] as const;

export type PatchResult = (RunOk & { patch: string; files: string[] }) | RunFailure | ArgumentFailure;

/** What `ref` changed since it left `base` (`git diff base...ref`), without the manifest and lockfiles. */
export async function branchPatch(cwd: string, base: string, ref: string, limits: Limits): Promise<PatchResult> {
  const bad = checkRef(base) ?? checkRef(ref);
  if (bad) {
    return bad;
  }
  const scope = ["--", ".", ...MANIFEST_FILES.map((file) => `:!${file}`)];
  const patch = await git(cwd, ["diff", "--binary", `${base}...${ref}`, ...scope], limits);
  if (!patch.ok) {
    return patch;
  }
  const names = await git(cwd, ["diff", "--name-only", `${base}...${ref}`, ...scope], limits);
  if (!names.ok) {
    return names;
  }
  return { ...patch, patch: patch.stdout, files: names.stdout.split("\n").filter((line) => line !== "") };
}

/** `git apply --3way`: a conflict leaves markers in the files and fails; the patch goes through a temp file. */
export async function applyPatch(cwd: string, patch: string, limits: Limits): Promise<RunResult> {
  const dir = await mkdtemp(join(tmpdir(), "nightshift-patch-"));
  try {
    const file = join(dir, "change.patch");
    await writeFile(file, patch, { mode: 0o600 });
    return await git(cwd, ["apply", "--3way", "--whitespace=nowarn", file], limits);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export type ShowResult = (RunOk & { text: string }) | RunFailure | ArgumentFailure;

/** A file's content at `ref` (`git show ref:path`). */
export async function showFile(cwd: string, ref: string, path: string, limits: Limits): Promise<ShowResult> {
  const bad = checkRef(ref) ?? (/^[\w./-]+$/.test(path) ? undefined : invalid(`invalid path "${path}"`));
  if (bad) {
    return bad;
  }
  const result = await git(cwd, ["show", `${ref}:${path}`], limits);
  return result.ok ? { ...result, text: result.stdout } : result;
}

export type HeadResult = (RunOk & { sha: string }) | RunFailure;

/** The commit where `ref` left `base`: a PR's manifest is compared with the one it started from. */
export async function mergeBase(cwd: string, base: string, ref: string, limits: Limits): Promise<HeadResult | ArgumentFailure> {
  const bad = checkRef(base) ?? checkRef(ref);
  if (bad) {
    return bad;
  }
  const result = await git(cwd, ["merge-base", base, ref], limits);
  return result.ok ? { ...result, sha: result.stdout.trim() } : result;
}

export async function headCommit(cwd: string, limits: Limits): Promise<HeadResult> {
  const result = await git(cwd, ["rev-parse", "HEAD"], limits);
  return result.ok ? { ...result, sha: result.stdout.trim() } : result;
}

const CONFLICT_MARKER = /^(<{7}|>{7})( |$)/m;

/** Which of `files` still hold merge conflict markers; an unreadable (deleted) file holds none. */
export async function conflictMarkers(cwd: string, files: readonly string[]): Promise<string[]> {
  const marked: string[] = [];
  for (const file of files) {
    const text = await readFile(join(cwd, file), "utf8").catch(() => "");
    if (CONFLICT_MARKER.test(text)) {
      marked.push(file);
    }
  }
  return marked;
}

export type ChangesResult = (RunOk & { added: string; modified: string[]; deleted: string[]; patch: string }) | RunFailure;

/**
 * What the working tree changed against HEAD, new files included (they are staged first): the added
 * lines, the tracked files modified or deleted, and the files deleted.
 */
export async function inspectChanges(cwd: string, limits: Limits, ref = "HEAD"): Promise<ChangesResult> {
  const bad = checkRef(ref);
  if (bad) {
    return { ok: false, reason: "nonzero-exit", exitCode: null, stdout: "", stderr: bad.message, durationMs: 0, truncated: false };
  }
  const staged = await git(cwd, ["add", "-A"], limits);
  if (!staged.ok) {
    return staged;
  }
  const names = await git(cwd, ["diff", "--cached", "--name-status", "--no-color", ref], limits);
  if (!names.ok) {
    return names;
  }
  const patch = await git(cwd, ["diff", "--cached", "-U0", "--no-color", ref], limits);
  if (!patch.ok) {
    return patch;
  }
  const modified: string[] = [];
  const deleted: string[] = [];
  for (const line of names.stdout.split("\n")) {
    const [status = "", first = ""] = line.split("\t");
    if (status.startsWith("M")) modified.push(first);
    if (status.startsWith("D") || status.startsWith("R")) {
      modified.push(first);
      deleted.push(first);
    }
  }
  const added = patch.stdout
    .split("\n")
    .filter((line) => line.startsWith("+") && !line.startsWith("+++"))
    .map((line) => line.slice(1))
    .join("\n");
  return { ...patch, added, modified, deleted, patch: patch.stdout };
}
