import { access } from "node:fs/promises";
import { join } from "node:path";
import semver from "semver";
import { z } from "zod";
import {
  runCommand,
  type ArgumentFailure,
  type Limits,
  type RunFailure,
  type RunResult,
} from "./exec.js";

export type PackageManager = "pnpm" | "yarn" | "npm";
export type Bump = "patch" | "minor" | "major";

export interface OutdatedPackage {
  name: string;
  current: string;
  wanted: string;
  latest: string;
  bump: Bump;
}

export interface NoLockfile {
  ok: false;
  reason: "no-lockfile";
  message: string;
}

export interface ParseFailure {
  ok: false;
  reason: "parse-failed";
  message: string;
  stdout: string;
}

export type DetectResult = { ok: true; manager: PackageManager } | NoLockfile;
export type ManagedResult = RunResult | NoLockfile | ArgumentFailure;
export type OutdatedResult =
  | { ok: true; packages: OutdatedPackage[]; durationMs: number }
  | RunFailure
  | NoLockfile
  | ParseFailure;

const LOCKFILES: ReadonlyArray<readonly [string, PackageManager]> = [
  ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
  ["package-lock.json", "npm"],
];

interface ManagerCommands {
  outdated: string[];
  install: string[];
  add: string[];
  run: string[];
}

const COMMANDS: Record<PackageManager, ManagerCommands> = {
  npm: {
    outdated: ["outdated", "--json"],
    install: ["ci"],
    add: ["install", "--save-exact"],
    run: ["run"],
  },
  pnpm: {
    outdated: ["outdated", "--format", "json"],
    install: ["install", "--frozen-lockfile"],
    add: ["add", "--save-exact"],
    run: ["run"],
  },
  // Targets yarn classic (v1) output and flags.
  yarn: {
    outdated: ["outdated", "--json"],
    install: ["install", "--frozen-lockfile"],
    add: ["add", "--exact"],
    run: ["run"],
  },
};

const PACKAGE_NAME = /^(@[a-z0-9~][a-z0-9._~-]*\/)?[a-z0-9~][a-z0-9._~-]*$/;
const SCRIPT_NAME = /^[A-Za-z0-9_][A-Za-z0-9:_.-]*$/;

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export async function detectPackageManager(cwd: string): Promise<DetectResult> {
  for (const [file, manager] of LOCKFILES) {
    if (await exists(join(cwd, file))) {
      return { ok: true, manager };
    }
  }
  return { ok: false, reason: "no-lockfile", message: `no lockfile found in ${cwd}` };
}

const BUMP_BY_DIFF: Partial<Record<string, Bump>> = {
  major: "major",
  premajor: "major",
  minor: "minor",
  preminor: "minor",
  patch: "patch",
  prepatch: "patch",
  prerelease: "patch",
};

/** Classifies current -> latest; undefined when either is invalid or latest is not newer. */
export function classifyBump(current: string, latest: string): Bump | undefined {
  if (!semver.valid(current) || !semver.valid(latest) || !semver.gt(latest, current)) {
    return undefined;
  }
  const kind = semver.diff(current, latest);
  return kind ? BUMP_BY_DIFF[kind] : undefined;
}

interface RawRow {
  name: string;
  current?: string;
  wanted?: string;
  latest?: string;
}

const entrySchema = z.object({
  current: z.string().optional(),
  wanted: z.string().optional(),
  latest: z.string().optional(),
});
const mapSchema = z.record(z.string(), z.union([entrySchema, z.array(entrySchema).min(1)]));
const yarnLineSchema = z.object({
  type: z.string(),
  data: z.object({ body: z.array(z.array(z.string())) }),
});

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** npm and pnpm: an object keyed by package name. */
function rowsFromMap(stdout: string): RawRow[] | undefined {
  if (stdout.trim() === "") {
    return [];
  }
  const parsed = mapSchema.safeParse(safeJson(stdout));
  if (!parsed.success) {
    return undefined;
  }
  return Object.entries(parsed.data).map(([name, value]) => ({
    name,
    ...(Array.isArray(value) ? value[0] : value),
  }));
}

function rowFromCells(cells: string[]): RawRow | undefined {
  const [name, current, wanted, latest] = cells;
  return name === undefined ? undefined : { name, current, wanted, latest };
}

/** yarn classic: newline-delimited JSON, one of which is the table. */
function rowsFromYarn(stdout: string): RawRow[] {
  const rows: RawRow[] = [];
  for (const line of stdout.split("\n")) {
    const parsed = yarnLineSchema.safeParse(safeJson(line));
    if (!parsed.success || parsed.data.type !== "table") {
      continue;
    }
    for (const cells of parsed.data.data.body) {
      const row = rowFromCells(cells);
      if (row) {
        rows.push(row);
      }
    }
  }
  return rows;
}

function toPackage(row: RawRow): OutdatedPackage | undefined {
  const { name, current, latest } = row;
  if (!current || !latest) {
    return undefined;
  }
  const bump = classifyBump(current, latest);
  return bump ? { name, current, wanted: row.wanted ?? current, latest, bump } : undefined;
}

function parseOutdated(manager: PackageManager, stdout: string): OutdatedPackage[] | undefined {
  const rows = manager === "yarn" ? rowsFromYarn(stdout) : rowsFromMap(stdout);
  return rows?.map(toPackage).filter((pkg): pkg is OutdatedPackage => pkg !== undefined);
}

/** `outdated` exits 1 when packages ARE outdated; that is success when JSON was printed. */
function isOutdatedExit(failure: RunFailure): boolean {
  return (
    failure.reason === "nonzero-exit" &&
    failure.exitCode === 1 &&
    failure.stdout.trim() !== ""
  );
}

export async function outdated(cwd: string, limits: Limits): Promise<OutdatedResult> {
  const detected = await detectPackageManager(cwd);
  if (!detected.ok) {
    return detected;
  }
  const { manager } = detected;
  const result = await runCommand(manager, COMMANDS[manager].outdated, { cwd, ...limits });
  if (!result.ok && !isOutdatedExit(result)) {
    return result;
  }
  const packages = parseOutdated(manager, result.stdout);
  if (!packages) {
    return {
      ok: false,
      reason: "parse-failed",
      message: `could not parse ${manager} outdated output`,
      stdout: result.stdout,
    };
  }
  return { ok: true, packages, durationMs: result.durationMs };
}

async function runManaged(
  cwd: string,
  limits: Limits,
  buildArgs: (commands: ManagerCommands) => string[],
): Promise<ManagedResult> {
  const detected = await detectPackageManager(cwd);
  if (!detected.ok) {
    return detected;
  }
  const args = buildArgs(COMMANDS[detected.manager]);
  return runCommand(detected.manager, args, { cwd, ...limits });
}

function invalid(message: string): ArgumentFailure {
  return { ok: false, reason: "invalid-argument", message };
}

export function install(cwd: string, limits: Limits): Promise<ManagedResult> {
  return runManaged(cwd, limits, (commands) => commands.install);
}

export async function addExact(
  cwd: string,
  pkg: string,
  version: string,
  limits: Limits,
): Promise<ManagedResult> {
  if (!PACKAGE_NAME.test(pkg)) {
    return invalid(`invalid package name "${pkg}"`);
  }
  const exact = semver.valid(version);
  if (!exact) {
    return invalid(`version "${version}" is not an exact semver version`);
  }
  return runManaged(cwd, limits, (commands) => [...commands.add, `${pkg}@${exact}`]);
}

export async function runScript(
  cwd: string,
  script: string,
  limits: Limits,
): Promise<ManagedResult> {
  if (!SCRIPT_NAME.test(script)) {
    return invalid(`invalid script name "${script}"`);
  }
  return runManaged(cwd, limits, (commands) => [...commands.run, script]);
}
