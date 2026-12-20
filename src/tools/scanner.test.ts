import { mkdtemp, readFile, rm } from "node:fs/promises";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { runCommand, type RunFailure, type RunResult } from "./exec.js";
import { readScanDirs, findTaskId, lastLines, scanCandidate, sourceArgs, type ScanOptions } from "./scanner.js";

vi.mock("./exec.js", () => ({ runCommand: vi.fn() }));
vi.mock("node:fs/promises", () => ({ readFile: vi.fn(), mkdtemp: vi.fn(), rm: vi.fn() }));

const run = vi.mocked(runCommand);
const read = vi.mocked(readFile);
const WORK = "/tmp/nightshift-scan-abc";

const options: ScanOptions = {
  repoPath: "/r",
  organization: "org",
  projectKey: "org_staging",
  token: "squ_secret",
  coverageLimits: { timeoutMs: 111 },
  scanLimits: { timeoutMs: 222 },
};

const ok = (stdout = "", stderr = ""): RunResult => ({ ok: true, stdout, stderr, durationMs: 1, truncated: false });
const fail = (over: Partial<RunFailure> = {}): RunFailure => ({
  ok: false,
  reason: "nonzero-exit",
  exitCode: 2,
  stdout: "",
  stderr: "",
  durationMs: 1,
  truncated: false,
  ...over,
});

function files(map: Record<string, string>): void {
  read.mockImplementation(async (path) => {
    const hit = Object.entries(map).find(([name]) => String(path).endsWith(name));
    if (!hit) throw new Error("ENOENT");
    return hit[1];
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  files({});
  vi.mocked(mkdtemp).mockResolvedValue(WORK);
  vi.mocked(rm).mockResolvedValue(undefined);
});

describe("sourceArgs", () => {
  it("defaults to src and test without a properties file", async () => {
    expect(await sourceArgs("/r")).toEqual(["-Dsonar.sources=src", "-Dsonar.tests=test"]);
  });

  it("reads sources and tests from the target's sonar-project.properties", async () => {
    files({ "sonar-project.properties": "# c\nsonar.sources = lib,app\n\nsonar.tests=spec\nnoequals\n=x\n" });
    expect(await sourceArgs("/r")).toEqual(["-Dsonar.sources=lib,app", "-Dsonar.tests=spec"]);
  });

  it("omits tests the file does not define and defaults sources", async () => {
    files({ "sonar-project.properties": "sonar.projectKey=x" });
    expect(await sourceArgs("/r")).toEqual(["-Dsonar.sources=src"]);
  });
});

describe("readScanDirs", () => {
  it("defaults to src and test, and reads lists from the properties file", async () => {
    expect(await readScanDirs("/r")).toEqual({ sources: ["src"], tests: ["test"] });
    files({ "sonar-project.properties": "sonar.sources=./lib/, app\nsonar.tests=spec" });
    expect(await readScanDirs("/r")).toEqual({ sources: ["lib", "app"], tests: ["spec"] });
  });
});

describe("findTaskId", () => {
  it("parses the id from the scanner output (stdout or stderr)", async () => {
    expect(await findTaskId(ok("INFO https://sonarcloud.io/api/ce/task?id=AX-1_b more"), WORK)).toBe("AX-1_b");
    expect(await findTaskId(ok("", "api/ce/task?id=zzz9"), WORK)).toBe("zzz9");
  });

  it("falls back to .scannerwork/report-task.txt", async () => {
    files({ "report-task.txt": "projectKey=p\nceTaskId=AX42\nserverUrl=x\n" });
    expect(await findTaskId(ok("nothing"), WORK)).toBe("AX42");
  });

  it("is undefined when neither source has it", async () => {
    expect(await findTaskId(ok("nothing"), WORK)).toBeUndefined();
    files({ "report-task.txt": "projectKey=p\n" });
    expect(await findTaskId(ok("nothing"), WORK)).toBeUndefined();
  });
});

describe("lastLines", () => {
  it("keeps the last N lines", () => {
    const text = Array.from({ length: 30 }, (_, i) => `l${i + 1}`).join("\n");
    expect(lastLines(text).split("\n")).toHaveLength(20);
    expect(lastLines(text).startsWith("l11")).toBe(true);
    expect(lastLines(text, 2)).toBe("l29\nl30");
  });
});

describe("scanCandidate", () => {
  it("runs coverage, then the scanner with the token in env only, and returns the task id", async () => {
    run.mockResolvedValueOnce(ok()).mockResolvedValueOnce(ok("api/ce/task?id=T1"));
    expect(await scanCandidate(options)).toEqual({ ok: true, taskId: "T1" });
    expect(run).toHaveBeenNthCalledWith(1, "npm", ["test", "--", "--coverage"], { cwd: "/r", timeoutMs: 111 });
    const [file, args, opts] = run.mock.calls[1] ?? [];
    expect(file).toBe("npx");
    expect(args).toEqual([
      "--yes",
      "@sonar/scan",
      "-Dsonar.host.url=https://sonarcloud.io",
      "-Dsonar.organization=org",
      "-Dsonar.projectKey=org_staging",
      "-Dsonar.sources=src",
      "-Dsonar.tests=test",
      "-Dsonar.javascript.lcov.reportPaths=coverage/lcov.info",
      "-Dsonar.scm.disabled=true",
      `-Dsonar.working.directory=${WORK}`,
    ]);
    expect(JSON.stringify(args)).not.toContain("squ_secret");
    expect(opts).toEqual({ cwd: "/r", env: { SONAR_TOKEN: "squ_secret" }, timeoutMs: 222 });
  });

  it.each([
    ["npm", ["test", "--", "--coverage"]],
    ["pnpm", ["test", "--coverage"]],
    ["yarn", ["test", "--coverage"]],
  ] as const)("runs the coverage step with %s's own form of test --coverage", async (manager, args) => {
    run.mockResolvedValueOnce(ok()).mockResolvedValueOnce(ok("api/ce/task?id=T1"));
    expect(await scanCandidate({ ...options, manager })).toEqual({ ok: true, taskId: "T1" });
    expect(run).toHaveBeenNthCalledWith(1, manager, args, { cwd: "/r", timeoutMs: 111 });
    expect(run.mock.calls[1]?.[0]).toBe("npx");
  });

  it("names the coverage command that failed", async () => {
    run.mockResolvedValueOnce(fail({ stdout: "tests broke" }));
    const result = await scanCandidate({ ...options, manager: "pnpm" });
    expect(result.ok ? "" : result.message).toMatch(/^coverage run \(pnpm test --coverage\) exited with code 2/);
  });

  it("uses a custom host when given", async () => {
    run.mockResolvedValueOnce(ok()).mockResolvedValueOnce(ok("api/ce/task?id=T1"));
    await scanCandidate({ ...options, host: "https://example.test" });
    expect(run.mock.calls[1]?.[1]).toContain("-Dsonar.host.url=https://example.test");
  });

  it("classifies a coverage failure and does not scan", async () => {
    run.mockResolvedValueOnce(fail({ stdout: "tests broke" }));
    const result = await scanCandidate(options);
    expect(result).toMatchObject({ ok: false, reason: "coverage-failed" });
    expect(result.ok ? "" : result.message).toContain("exited with code 2");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("includes the last 20 lines of a failing scanner, scrubbed of the token", async () => {
    const out = Array.from({ length: 30 }, (_, i) => `line${i + 1}`).join("\n");
    run.mockResolvedValueOnce(ok()).mockResolvedValueOnce(fail({ stdout: out, stderr: "token squ_secret" }));
    const result = await scanCandidate(options);
    const message = result.ok ? "" : result.message;
    expect(result).toMatchObject({ ok: false, reason: "scanner-failed" });
    expect(message).toContain("scanner exited with code 2");
    expect(message).toContain("line30");
    expect(message).not.toContain("line10\n");
    expect(message).not.toContain("squ_secret");
  });

  it("classifies a scanner timeout and a spawn failure", async () => {
    run.mockResolvedValueOnce(ok()).mockResolvedValueOnce(fail({ reason: "timeout", exitCode: null }));
    expect(await scanCandidate(options)).toMatchObject({ message: expect.stringContaining("scanner timed out") });
    run.mockResolvedValueOnce(ok()).mockResolvedValueOnce(fail({ reason: "spawn-failed", exitCode: null }));
    expect(await scanCandidate({ ...options, token: "" })).toMatchObject({ message: expect.stringContaining("could not start") });
  });

  it("reads the task id from report-task.txt, and fails clearly when there is none", async () => {
    files({ "report-task.txt": "ceTaskId=FILE1\n" });
    run.mockResolvedValueOnce(ok()).mockResolvedValueOnce(ok("done"));
    expect(await scanCandidate(options)).toEqual({ ok: true, taskId: "FILE1" });
    files({});
    run.mockResolvedValueOnce(ok()).mockResolvedValueOnce(ok("done"));
    expect(await scanCandidate(options)).toMatchObject({ ok: false, reason: "no-task-id" });
  });

  it("scans in a fresh temp dir outside the repo and removes it on success and on failure", async () => {
    run.mockResolvedValueOnce(ok()).mockResolvedValueOnce(ok("api/ce/task?id=T1"));
    await scanCandidate(options);
    expect(WORK.startsWith("/r")).toBe(false);
    expect(vi.mocked(rm)).toHaveBeenCalledWith(WORK, { recursive: true, force: true });
    vi.mocked(rm).mockClear();
    run.mockResolvedValueOnce(ok()).mockResolvedValueOnce(fail());
    expect(await scanCandidate(options)).toMatchObject({ ok: false, reason: "scanner-failed" });
    expect(vi.mocked(rm)).toHaveBeenCalledWith(WORK, { recursive: true, force: true });
  });

  it("never reads a report-task.txt left inside the repo", async () => {
    files({ "/r/.scannerwork/report-task.txt": "ceTaskId=STALE\n" });
    run.mockResolvedValueOnce(ok()).mockResolvedValueOnce(ok("done"));
    expect(await scanCandidate(options)).toMatchObject({ ok: false, reason: "no-task-id" });
    expect(read.mock.calls.every(([path]) => !String(path).startsWith("/r/.scannerwork"))).toBe(true);
  });
});

describe("tidy dirs", () => {
  it("strips ./ and trailing slashes quickly", async () => {
    files({ "sonar-project.properties": `sonar.sources=./lib///, ${"/".repeat(50_000)}x/` });
    const started = performance.now();
    expect(await readScanDirs("/r")).toEqual({ sources: ["lib", `${"/".repeat(50_000)}x`], tests: ["test"] });
    expect(performance.now() - started).toBeLessThan(50);
  });
});
