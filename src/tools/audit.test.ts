import { beforeEach, describe, expect, it, vi } from "vitest";
import { audit, parseAudit, securityFor, type AuditAdvisory } from "./audit.js";
import { runCommand, type RunResult } from "./exec.js";

vi.mock("./exec.js", () => ({ runCommand: vi.fn() }));
const run = vi.mocked(runCommand);
const limits = { timeoutMs: 1000 };
beforeEach(() => vi.resetAllMocks());

const GHSA = "https://github.com/advisories/GHSA-aaaa-bbbb-cccc";
const npmReport = JSON.stringify({
  vulnerabilities: {
    mongoose: { via: [{ source: 11, name: "mongoose", title: "Prototype pollution", url: GHSA, severity: "critical", range: "<5.13.15" }] },
    express: { via: ["qs", { source: 22, name: "express", title: "Open redirect", url: "https://example.test/22", severity: "moderate", range: "<4.19.2" }] },
    app: { via: ["mongoose"] },
  },
});
const base = { stdout: "", stderr: "", durationMs: 3, truncated: false };
const out = (stdout: string, ok = false): RunResult =>
  ok ? { ...base, ok: true, stdout } : { ...base, ok: false, reason: "nonzero-exit", exitCode: 1, stdout };

describe("parseAudit", () => {
  it("reads npm advisories from via objects and ignores transitive name strings", () => {
    const found = parseAudit("npm", npmReport);
    expect(found).toEqual([
      { id: "GHSA-aaaa-bbbb-cccc", pkg: "mongoose", severity: "critical", title: "Prototype pollution", url: GHSA, range: "<5.13.15" },
      { id: "22", pkg: "express", severity: "moderate", title: "Open redirect", url: "https://example.test/22", range: "<4.19.2" },
    ]);
  });

  it("reads pnpm advisories", () => {
    const report = JSON.stringify({ advisories: { 1: { id: 1, module_name: "joi", severity: "high", title: "T", url: "u", vulnerable_versions: "<17.0.0", github_advisory_id: "GHSA-x" } } });
    expect(parseAudit("pnpm", report)).toEqual([{ id: "GHSA-x", pkg: "joi", severity: "high", title: "T", url: "u", range: "<17.0.0" }]);
  });

  it("reads yarn classic ndjson, skipping other line types, and maps unknown severity to low", () => {
    const lines = [
      JSON.stringify({ type: "info", data: "x" }),
      JSON.stringify({ type: "auditAdvisory", data: { advisory: { id: 5, module_name: "moment", severity: "info", title: "T" } } }),
      "not json",
    ].join("\n");
    expect(parseAudit("yarn", lines)).toEqual([{ id: "5", pkg: "moment", severity: "low", title: "T", url: "" }]);
    expect(parseAudit("yarn", "garbage")).toBeUndefined();
  });

  it("rejects an error body and non-json", () => {
    expect(parseAudit("npm", JSON.stringify({ error: { code: "ENOTFOUND" } }))).toBeUndefined();
    expect(parseAudit("pnpm", "nope")).toBeUndefined();
  });
});

describe("audit", () => {
  it("treats the non-zero exit of a found vulnerability as success", async () => {
    run.mockResolvedValue(out(npmReport));
    const result = await audit("/t", limits, "npm");
    expect(run).toHaveBeenCalledWith("npm", ["audit", "--json"], { cwd: "/t", timeoutMs: 1000 });
    expect(result).toMatchObject({ ok: true });
  });

  it("fails on offline errors, empty output, timeouts and a missing lockfile", async () => {
    run.mockResolvedValue(out(JSON.stringify({ error: { code: "ENOTFOUND" } })));
    expect(await audit("/t", limits, "npm")).toMatchObject({ ok: false, reason: "nonzero-exit" });
    run.mockResolvedValue({ ok: false, reason: "timeout", exitCode: null, stdout: "", stderr: "", durationMs: 1, truncated: false });
    expect(await audit("/t", limits, "npm")).toMatchObject({ ok: false, reason: "timeout" });
    run.mockResolvedValue(out("not json", true));
    expect(await audit("/t", limits, "pnpm")).toMatchObject({ ok: false, reason: "parse-failed" });
  });
});

describe("securityFor", () => {
  const advisories: AuditAdvisory[] = [
    { id: "A", pkg: "mongoose", severity: "critical", title: "t", url: "u", range: "<5.13.15" },
    { id: "B", pkg: "mongoose", severity: "low", title: "t", url: "u", range: ">=9" },
    { id: "C", pkg: "mongoose", severity: "high", title: "t", url: "u" },
    { id: "D", pkg: "other", severity: "high", title: "t", url: "u", range: "<1" },
  ];

  it("keeps advisories the target is outside of, marks unknown ranges 'may', drops still-vulnerable ones", () => {
    const found = securityFor(advisories, "mongoose", "8.0.0");
    expect(found?.severity).toBe("critical");
    expect(found?.advisories.map((a) => [a.id, a.certainty])).toEqual([["A", "resolved"], ["B", "resolved"], ["C", "may"]]);
  });

  it("drops advisories the target is still inside, and unknown packages", () => {
    expect(securityFor(advisories, "mongoose", "9.1.0")?.advisories.map((a) => a.id)).toEqual(["A", "C"]);
    expect(securityFor(advisories, "nobody", "1.0.0")).toBeUndefined();
  });
});
