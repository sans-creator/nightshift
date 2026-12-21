import { beforeEach, describe, expect, it, vi } from "vitest";
import { runCommand } from "./exec.js";
import { checksGreen, editPullRequest, findOpenPullRequest, listOpenPullRequests, openPullRequest } from "./gh.js";

vi.mock("./exec.js", () => ({ runCommand: vi.fn() }));
const run = vi.mocked(runCommand);
const input = { repoSlug: "o/r", branch: "nightshift/x-1", base: "main", title: "t", body: "b" };

beforeEach(() => vi.resetAllMocks());

describe("openPullRequest", () => {
  it("passes args as an array and returns the URL", async () => {
    run.mockResolvedValue({ ok: true, stdout: "warn\nhttps://github.com/o/r/pull/9\n", stderr: "", durationMs: 1, truncated: false });
    expect(await openPullRequest("/t", input, { timeoutMs: 1000 })).toEqual({ ok: true, url: "https://github.com/o/r/pull/9" });
    expect(run).toHaveBeenCalledWith(
      "gh",
      ["pr", "create", "--repo", "o/r", "--head", "nightshift/x-1", "--base", "main", "--title", "t", "--body", "b"],
      { cwd: "/t", timeoutMs: 1000 },
    );
  });

  it("returns failures as data", async () => {
    const failure = { ok: false, reason: "nonzero-exit", exitCode: 1, stdout: "", stderr: "e", durationMs: 1, truncated: false } as const;
    run.mockResolvedValue(failure);
    expect(await openPullRequest("/t", { ...input, base: "dev" }, { timeoutMs: 1000 })).toEqual(failure);
  });

  it("tolerates empty output", async () => {
    run.mockResolvedValue({ ok: true, stdout: "", stderr: "", durationMs: 1, truncated: false });
    expect(await openPullRequest("/t", input, { timeoutMs: 1000 })).toEqual({ ok: true, url: "" });
  });
});

describe("merge train PR calls", () => {
  const out = (stdout: string) => ({ ok: true as const, stdout, stderr: "", durationMs: 1, truncated: false });

  it("lists open PRs against the base with their check state", async () => {
    const listed = [
      { number: 4, title: "a", headRefName: "nightshift/a-1", url: "u4", statusCheckRollup: [{ conclusion: "SUCCESS" }, { state: "SUCCESS" }] },
      { number: 5, title: "b", headRefName: "nightshift/b-1", url: "u5", statusCheckRollup: [{ conclusion: "FAILURE" }] },
      { number: 6, title: "c", headRefName: "feature", url: "u6", statusCheckRollup: null },
    ];
    run.mockResolvedValue(out(JSON.stringify(listed)));
    const result = await listOpenPullRequests("/t", { repoSlug: "o/r", base: "master" }, { timeoutMs: 1000 });
    expect(result).toEqual({
      ok: true,
      prs: [
        { number: 4, title: "a", head: "nightshift/a-1", url: "u4", green: true },
        { number: 5, title: "b", head: "nightshift/b-1", url: "u5", green: false },
        { number: 6, title: "c", head: "feature", url: "u6", green: true },
      ],
    });
    expect(run.mock.calls[0]?.[1]).toEqual(["pr", "list", "--repo", "o/r", "--base", "master", "--state", "open", "--limit", "200", "--json", "number,title,headRefName,url,statusCheckRollup"]);
  });

  it("reports unparseable output and gh failures as failures", async () => {
    run.mockResolvedValue(out("nope"));
    expect(await listOpenPullRequests("/t", { repoSlug: "o/r", base: "m" }, { timeoutMs: 1 })).toMatchObject({ ok: false, reason: "parse-failed" });
    const failure = { ok: false, reason: "timeout", exitCode: null, stdout: "", stderr: "", durationMs: 1, truncated: false } as const;
    run.mockResolvedValue(failure);
    expect(await listOpenPullRequests("/t", { repoSlug: "o/r", base: "m" }, { timeoutMs: 1 })).toEqual(failure);
    expect(await editPullRequest("/t", { repoSlug: "o/r", url: "u", title: "t", body: "b" }, { timeoutMs: 1 })).toEqual(failure);
  });

  it("counts a pending or failed check as not green, and no checks as green", () => {
    expect(checksGreen([])).toBe(true);
    expect(checksGreen([{ conclusion: "NEUTRAL" }, { conclusion: "skipped" }])).toBe(true);
    expect(checksGreen([{ conclusion: null, state: null }])).toBe(false);
    expect(checksGreen([{ state: "PENDING" }])).toBe(false);
  });

  it("edits an existing PR's title and body", async () => {
    run.mockResolvedValue(out(""));
    expect(await editPullRequest("/t", { repoSlug: "o/r", url: "https://x/pull/9", title: "t", body: "b" }, { timeoutMs: 1000 })).toEqual({ ok: true, url: "https://x/pull/9" });
    expect(run).toHaveBeenCalledWith("gh", ["pr", "edit", "https://x/pull/9", "--repo", "o/r", "--title", "t", "--body", "b"], { cwd: "/t", timeoutMs: 1000 });
  });
});

describe("findOpenPullRequest", () => {
  const lookup = { repoSlug: "o/r", branch: "nightshift/x-1", base: "master" };
  const out = (stdout: string) => ({ ok: true as const, stdout, stderr: "", durationMs: 1, truncated: false });

  it("returns the url of an open PR and asks gh for open PRs of exactly that head", async () => {
    run.mockResolvedValue(out('[{"url":"https://github.com/o/r/pull/3"}]'));
    expect(await findOpenPullRequest("/t", lookup, { timeoutMs: 1000 })).toEqual({ ok: true, url: "https://github.com/o/r/pull/3" });
    expect(run).toHaveBeenCalledWith(
      "gh",
      ["pr", "list", "--repo", "o/r", "--head", "nightshift/x-1", "--base", "master", "--state", "open", "--json", "url"],
      { cwd: "/t", timeoutMs: 1000 },
    );
  });

  it("returns no url when the list is empty", async () => {
    run.mockResolvedValue(out("[]"));
    expect(await findOpenPullRequest("/t", lookup, { timeoutMs: 1000 })).toEqual({ ok: true, url: undefined });
  });

  it("returns a gh failure and unparseable output as failures", async () => {
    const failure = { ok: false, reason: "nonzero-exit", exitCode: 1, stdout: "", stderr: "e", durationMs: 1, truncated: false } as const;
    run.mockResolvedValue(failure);
    expect(await findOpenPullRequest("/t", lookup, { timeoutMs: 1000 })).toEqual(failure);
    run.mockResolvedValue(out("not json"));
    expect(await findOpenPullRequest("/t", lookup, { timeoutMs: 1000 })).toMatchObject({ ok: false, reason: "parse-failed" });
    run.mockResolvedValue(out('{"url":1}'));
    expect(await findOpenPullRequest("/t", lookup, { timeoutMs: 1000 })).toMatchObject({ ok: false, reason: "parse-failed" });
  });
});
