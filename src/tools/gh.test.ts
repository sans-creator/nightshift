import { beforeEach, describe, expect, it, vi } from "vitest";
import { runCommand } from "./exec.js";
import { findOpenPullRequest, openPullRequest } from "./gh.js";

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
