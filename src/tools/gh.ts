import { runCommand, type Limits, type RunFailure } from "./exec.js";

export interface PullRequestInput {
  /** owner/name of the repository the PR is opened against. */
  repoSlug: string;
  branch: string;
  title: string;
  body: string;
  base?: string;
}

export type PullRequestResult = { ok: true; url: string } | RunFailure;

/** Opens a PR with the gh CLI. The head must be a nightshift/* branch, never main. */
export async function openPullRequest(
  cwd: string,
  input: PullRequestInput,
  limits: Limits,
): Promise<PullRequestResult> {
  const result = await runCommand(
    "gh",
    [
      "pr",
      "create",
      "--repo",
      input.repoSlug,
      "--head",
      input.branch,
      "--base",
      input.base ?? "main",
      "--title",
      input.title,
      "--body",
      input.body,
    ],
    { cwd, ...limits },
  );
  if (!result.ok) {
    return result;
  }
  const url = result.stdout.trim().split("\n").at(-1) ?? "";
  return { ok: true, url };
}
