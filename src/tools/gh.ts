import { z } from "zod";
import { runCommand, type Limits, type RunFailure } from "./exec.js";
import { parseJsonOrUndefined } from "./util.js";

export interface PullRequestInput {
  /** owner/name of the repository the PR is opened against. */
  repoSlug: string;
  branch: string;
  title: string;
  body: string;
  base: string;
}

export type PullRequestResult = { ok: true; url: string } | RunFailure;

export interface ListFailure {
  ok: false;
  reason: "parse-failed";
  message: string;
}

export type OpenPrLookup = { ok: true; url: string | undefined } | RunFailure | ListFailure;

/** The URL of an OPEN PR from `branch`, if any. A gh failure is a failure, never "no PR". */
export async function findOpenPullRequest(
  cwd: string,
  input: { repoSlug: string; branch: string; base: string },
  limits: Limits,
): Promise<OpenPrLookup> {
  const result = await runCommand(
    "gh",
    ["pr", "list", "--repo", input.repoSlug, "--head", input.branch, "--base", input.base, "--state", "open", "--json", "url"],
    { cwd, ...limits },
  );
  if (!result.ok) {
    return result;
  }
  const parsed = z.array(z.object({ url: z.string() })).safeParse(parseJsonOrUndefined(result.stdout));
  if (!parsed.success) {
    return { ok: false, reason: "parse-failed", message: "could not parse `gh pr list` output" };
  }
  return { ok: true, url: parsed.data[0]?.url };
}

/** One open PR as `gh pr list` reports it; `green` is true when no check failed or is still running. */
export interface OpenPullRequest {
  number: number;
  title: string;
  head: string;
  url: string;
  green: boolean;
}

export type PullRequestList = { ok: true; prs: OpenPullRequest[] } | RunFailure | ListFailure;

const checkSchema = z.looseObject({ conclusion: z.string().nullish(), state: z.string().nullish() });
const listedSchema = z.array(
  z.object({
    number: z.number().int().positive(),
    title: z.string(),
    headRefName: z.string(),
    url: z.string(),
    statusCheckRollup: z.array(checkSchema).nullish(),
  }),
);

const GREEN = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);

/** Every check passed (a check run's conclusion, a status context's state); none at all counts as green. */
export function checksGreen(checks: ReadonlyArray<{ conclusion?: string | null | undefined; state?: string | null | undefined }>): boolean {
  return checks.every((check) => GREEN.has((check.conclusion ?? check.state ?? "").toUpperCase()));
}

export const PR_LIST_LIMIT = 200;

/** The open PRs against `base`, with whether their checks are green. */
export async function listOpenPullRequests(cwd: string, input: { repoSlug: string; base: string }, limits: Limits): Promise<PullRequestList> {
  const fields = "number,title,headRefName,url,statusCheckRollup";
  const args = ["pr", "list", "--repo", input.repoSlug, "--base", input.base, "--state", "open", "--limit", String(PR_LIST_LIMIT), "--json", fields];
  const result = await runCommand("gh", args, { cwd, ...limits });
  if (!result.ok) {
    return result;
  }
  const parsed = listedSchema.safeParse(parseJsonOrUndefined(result.stdout));
  if (!parsed.success) {
    return { ok: false, reason: "parse-failed", message: "could not parse `gh pr list` output" };
  }
  const prs = parsed.data.map((pr) => ({ number: pr.number, title: pr.title, head: pr.headRefName, url: pr.url, green: checksGreen(pr.statusCheckRollup ?? []) }));
  return { ok: true, prs };
}

/** Replaces the title and body of an existing PR (the merge train updates its one PR). */
export async function editPullRequest(
  cwd: string,
  input: { repoSlug: string; url: string; title: string; body: string },
  limits: Limits,
): Promise<PullRequestResult> {
  const result = await runCommand("gh", ["pr", "edit", input.url, "--repo", input.repoSlug, "--title", input.title, "--body", input.body], { cwd, ...limits });
  return result.ok ? { ok: true, url: input.url } : result;
}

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
      input.base,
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
