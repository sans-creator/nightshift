import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCommand, type Limits, type RunFailure, type RunResult } from "./exec.js";
import type { PackageManager } from "./npm.js";
import { SONAR_HOST } from "./sonar.js";
import { scrubSecret } from "./util.js";

export const LCOV_REPORT = "coverage/lcov.info";
export const OUTPUT_TAIL_LINES = 20;
const DEFAULT_SOURCES = "src";
const DEFAULT_TESTS = "test";
const TASK_URL = /api\/ce\/task\?id=([A-Za-z0-9_-]+)/;
const REPORT_TASK_ID = /^ceTaskId=(\S+)\s*$/m;

export interface ScanOptions {
  repoPath: string;
  organization: string;
  /** The staging project the candidate is scanned into as its main branch. */
  projectKey: string;
  /** Passed through the environment, never on argv. */
  token: string;
  host?: string;
  coverageLimits: Limits;
  scanLimits: Limits;
  /** The run's package manager; the coverage run uses its form of `test --coverage` (npm when unknown). */
  manager?: PackageManager | undefined;
}

/** `test` with `--coverage` passed on to the script: npm needs `--`, pnpm and yarn forward it as is. */
export const COVERAGE_ARGS: Readonly<Record<PackageManager, readonly string[]>> = {
  npm: ["test", "--", "--coverage"],
  pnpm: ["test", "--coverage"],
  yarn: ["test", "--coverage"],
};

export type ScanFailureReason = "coverage-failed" | "scanner-failed" | "no-task-id";
export type ScanResult =
  | { ok: true; taskId: string }
  | { ok: false; reason: ScanFailureReason; message: string };

export function lastLines(text: string, count: number = OUTPUT_TAIL_LINES): string {
  return text.trim().split("\n").slice(-count).join("\n");
}

function how(run: RunFailure): string {
  if (run.reason === "timeout") {
    return "timed out";
  }
  return run.reason === "spawn-failed" ? "could not start" : `exited with code ${run.exitCode}`;
}

function failure(reason: ScanFailureReason, label: string, run: RunFailure, token: string): ScanResult {
  const output = scrubSecret(lastLines(`${run.stdout}\n${run.stderr}`), token);
  return { ok: false, reason, message: `${label} ${how(run)}. Last ${OUTPUT_TAIL_LINES} lines:\n${output}` };
}

function parseProperties(text: string): Map<string, string> {
  const props = new Map<string, string>();
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    const at = line.indexOf("=");
    if (line === "" || line.startsWith("#") || at < 1) {
      continue;
    }
    props.set(line.slice(0, at).trim(), line.slice(at + 1).trim());
  }
  return props;
}

async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return undefined;
  }
}

export interface ScanDirs {
  sources: string[];
  tests: string[];
}

function tidyDir(raw: string): string {
  let dir = raw.trim();
  if (dir.startsWith("./")) dir = dir.slice(2);
  let end = dir.length;
  while (end > 0 && dir.charAt(end - 1) === "/") end -= 1;
  return dir.slice(0, end);
}

function dirList(value: string | undefined, fallback: string[]): string[] {
  if (value === undefined) {
    return fallback;
  }
  const dirs = value.split(",").map(tidyDir);
  return dirs.filter((dir) => dir !== "");
}

/** Source and test directories from the target's sonar-project.properties; src and test by default. */
export async function readScanDirs(repoPath: string): Promise<ScanDirs> {
  const text = await readOptional(join(repoPath, "sonar-project.properties"));
  const props = text === undefined ? new Map<string, string>() : parseProperties(text);
  return {
    sources: dirList(props.get("sonar.sources"), [DEFAULT_SOURCES]),
    tests: dirList(props.get("sonar.tests"), [DEFAULT_TESTS]),
  };
}

/** sonar.sources / sonar.tests from the target's own sonar-project.properties, else defaults. */
export async function sourceArgs(repoPath: string): Promise<string[]> {
  const text = await readOptional(join(repoPath, "sonar-project.properties"));
  if (text === undefined) {
    return [`-Dsonar.sources=${DEFAULT_SOURCES}`, `-Dsonar.tests=${DEFAULT_TESTS}`];
  }
  const props = parseProperties(text);
  const args = [`-Dsonar.sources=${props.get("sonar.sources") ?? DEFAULT_SOURCES}`];
  const tests = props.get("sonar.tests");
  return tests === undefined ? args : [...args, `-Dsonar.tests=${tests}`];
}

export async function scannerArgs(options: ScanOptions, workDir: string): Promise<string[]> {
  return [
    "--yes",
    "@sonar/scan",
    `-Dsonar.host.url=${options.host ?? SONAR_HOST}`,
    `-Dsonar.organization=${options.organization}`,
    `-Dsonar.projectKey=${options.projectKey}`,
    ...(await sourceArgs(options.repoPath)),
    `-Dsonar.javascript.lcov.reportPaths=${LCOV_REPORT}`,
    "-Dsonar.scm.disabled=true",
    `-Dsonar.working.directory=${workDir}`,
  ];
}

/** The CE task id the scanner printed, else the one in this scan's own working dir. */
export async function findTaskId(run: RunResult, workDir: string): Promise<string | undefined> {
  const printed = TASK_URL.exec(`${run.stdout}\n${run.stderr}`)?.[1];
  if (printed !== undefined) {
    return printed;
  }
  const report = await readOptional(join(workDir, "report-task.txt"));
  return report === undefined ? undefined : REPORT_TASK_ID.exec(report)?.[1];
}

async function scanInto(options: ScanOptions, workDir: string): Promise<ScanResult> {
  const { repoPath, token } = options;
  const scan = await runCommand("npx", await scannerArgs(options, workDir), {
    cwd: repoPath,
    env: { SONAR_TOKEN: token },
    ...options.scanLimits,
  });
  if (!scan.ok) {
    return failure("scanner-failed", "scanner", scan, token);
  }
  const taskId = await findTaskId(scan, workDir);
  if (taskId === undefined) {
    return { ok: false, reason: "no-task-id", message: "scan finished but no CE task id was found in its output or report-task.txt" };
  }
  return { ok: true, taskId };
}

/**
 * Runs the candidate's tests with coverage, then scans it as the MAIN branch of the staging
 * project (the Free plan refuses branch data). The scanner works in a fresh temp dir outside
 * the target repo, removed afterwards. Returns the CE task to wait on.
 */
export async function scanCandidate(options: ScanOptions): Promise<ScanResult> {
  const manager = options.manager ?? "npm";
  const args = COVERAGE_ARGS[manager];
  const coverage = await runCommand(manager, args, { cwd: options.repoPath, ...options.coverageLimits });
  if (!coverage.ok) {
    return failure("coverage-failed", `coverage run (${manager} ${args.join(" ")})`, coverage, options.token);
  }
  const workDir = await mkdtemp(join(tmpdir(), "nightshift-scan-"));
  try {
    return await scanInto(options, workDir);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}
