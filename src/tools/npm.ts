import { access, readFile } from "node:fs/promises";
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
import { errorMessage, parseJsonOrUndefined } from "./util.js";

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
export type UnclassifiedReason = "missing-version" | "invalid-semver" | "not-newer" | "unknown-diff";

export interface Unclassified {
  name: string;
  current: string | null;
  latest: string | null;
  reason: UnclassifiedReason;
}

interface Split {
  packages: OutdatedPackage[];
  unclassified: Unclassified[];
}

export type OutdatedResult =
  | ({ ok: true; durationMs: number } & Split)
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
  installLoose: string[];
  add: string[];
  remove: string[];
  run: string[];
  /** Checks that the lockfile satisfies package.json without changing it where the manager allows. */
  verify: string[];
  /** Rewrites the lockfile from package.json, without installing where the manager allows. */
  lockOnly: string[];
}

const COMMANDS: Record<PackageManager, ManagerCommands> = {
  npm: {
    outdated: ["outdated", "--json"],
    install: ["ci"],
    installLoose: ["install"],
    add: ["install", "--save-exact"],
    remove: ["uninstall"],
    run: ["run"],
    verify: ["ci", "--dry-run", "--ignore-scripts"],
    lockOnly: ["install", "--package-lock-only", "--ignore-scripts"],
  },
  pnpm: {
    outdated: ["outdated", "--format", "json"],
    install: ["install", "--frozen-lockfile"],
    installLoose: ["install", "--no-frozen-lockfile"],
    add: ["add", "--save-exact"],
    remove: ["remove"],
    run: ["run"],
    verify: ["install", "--frozen-lockfile", "--lockfile-only", "--ignore-scripts"],
    lockOnly: ["install", "--no-frozen-lockfile", "--lockfile-only", "--ignore-scripts"],
  },
  // Targets yarn classic (v1) output and flags.
  yarn: {
    outdated: ["outdated", "--json"],
    install: ["install", "--frozen-lockfile"],
    installLoose: ["install"],
    add: ["add", "--exact"],
    remove: ["remove"],
    run: ["run"],
    verify: ["install", "--frozen-lockfile", "--ignore-scripts"],
    // yarn classic has no lockfile-only mode: a plain install rewrites yarn.lock.
    lockOnly: ["install", "--ignore-scripts"],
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

type Classification = { bump: Bump } | { reason: UnclassifiedReason };

function classify(current: string, latest: string): Classification {
  if (!semver.valid(current) || !semver.valid(latest)) {
    return { reason: "invalid-semver" };
  }
  if (!semver.gt(latest, current)) {
    return { reason: "not-newer" };
  }
  const kind = semver.diff(current, latest);
  const bump = kind ? BUMP_BY_DIFF[kind] : undefined;
  return bump ? { bump } : { reason: "unknown-diff" };
}

/** Classifies current -> latest; undefined when either is invalid or latest is not newer. */
export function classifyBump(current: string, latest: string): Bump | undefined {
  const result = classify(current, latest);
  return "bump" in result ? result.bump : undefined;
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

/** npm and pnpm: an object keyed by package name. */
function rowsFromMap(stdout: string): RawRow[] | undefined {
  if (stdout.trim() === "") {
    return [];
  }
  const parsed = mapSchema.safeParse(parseJsonOrUndefined(stdout));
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
    const parsed = yarnLineSchema.safeParse(parseJsonOrUndefined(line));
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

function classifyRow(row: RawRow): OutdatedPackage | Unclassified {
  const { name, current, latest } = row;
  if (!current || !latest) {
    return { name, current: current ?? null, latest: latest ?? null, reason: "missing-version" };
  }
  const result = classify(current, latest);
  if ("reason" in result) {
    return { name, current, latest, reason: result.reason };
  }
  return { name, current, wanted: row.wanted ?? current, latest, bump: result.bump };
}

function splitRows(rows: RawRow[]): Split {
  const split: Split = { packages: [], unclassified: [] };
  for (const row of rows) {
    const item = classifyRow(row);
    if ("reason" in item) {
      split.unclassified.push(item);
    } else {
      split.packages.push(item);
    }
  }
  return split;
}

function parseOutdated(manager: PackageManager, stdout: string): Split | undefined {
  const rows = manager === "yarn" ? rowsFromYarn(stdout) : rowsFromMap(stdout);
  return rows && splitRows(rows);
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
  const parsed = parseOutdated(manager, result.stdout);
  if (!parsed) {
    return {
      ok: false,
      reason: "parse-failed",
      message: `could not parse ${manager} outdated output`,
      stdout: result.stdout,
    };
  }
  return { ok: true, ...parsed, durationMs: result.durationMs };
}

async function runManaged(
  cwd: string,
  limits: Limits,
  buildArgs: (commands: ManagerCommands) => string[],
  manager?: PackageManager,
): Promise<ManagedResult> {
  const detected: DetectResult = manager === undefined ? await detectPackageManager(cwd) : { ok: true, manager };
  if (!detected.ok) {
    return detected;
  }
  const args = buildArgs(COMMANDS[detected.manager]);
  return runCommand(detected.manager, args, { cwd, ...limits });
}

function invalid(message: string): ArgumentFailure {
  return { ok: false, reason: "invalid-argument", message };
}

export interface InstallOptions {
  /** Use the lockfile-frozen form (`npm ci` etc). Defaults to true. */
  frozen?: boolean;
  /** The manager decided once per run from the base branch's lockfile; detected when unset. */
  manager?: PackageManager;
}

export function install(
  cwd: string,
  limits: Limits,
  options: InstallOptions = {},
): Promise<ManagedResult> {
  const { frozen = true, manager } = options;
  return runManaged(cwd, limits, (commands) => (frozen ? commands.install : commands.installLoose), manager);
}

export async function addExact(
  cwd: string,
  pkg: string,
  version: string,
  limits: Limits,
  manager?: PackageManager,
): Promise<ManagedResult> {
  if (!PACKAGE_NAME.test(pkg)) {
    return invalid(`invalid package name "${pkg}"`);
  }
  const exact = semver.valid(version);
  if (!exact) {
    return invalid(`version "${version}" is not an exact semver version`);
  }
  return runManaged(cwd, limits, (commands) => [...commands.add, `${pkg}@${exact}`], manager);
}

export interface GroupSpec {
  pkg: string;
  version: string;
}

/** Several upgrades in one install, for packages whose peer dependencies must move together. */
export async function addExactGroup(cwd: string, specs: readonly GroupSpec[], limits: Limits, manager?: PackageManager): Promise<ManagedResult> {
  const args: string[] = [];
  for (const { pkg, version } of specs) {
    const exact = semver.valid(version);
    if (!PACKAGE_NAME.test(pkg) || !exact) {
      return invalid(`cannot install ${pkg}@${version}`);
    }
    args.push(`${pkg}@${exact}`);
  }
  return runManaged(cwd, limits, (commands) => [...commands.add, ...args], manager);
}

export type DeprecationResult = { ok: true; deprecated: string | undefined } | RunFailure | ArgumentFailure;

/** The deprecation message of one published version (`npm view pkg@version deprecated`), if any. */
export async function viewDeprecation(cwd: string, pkg: string, version: string, limits: Limits): Promise<DeprecationResult> {
  const exact = semver.valid(version);
  if (!PACKAGE_NAME.test(pkg) || !exact) {
    return invalid(`cannot look up ${pkg}@${version}`);
  }
  const result = await runCommand("npm", ["view", `${pkg}@${exact}`, "deprecated", "--json"], { cwd, ...limits });
  if (!result.ok) {
    return result;
  }
  const parsed = parseJsonOrUndefined(result.stdout.trim());
  return { ok: true, deprecated: typeof parsed === "string" && parsed !== "" ? parsed : undefined };
}

export async function uninstall(cwd: string, pkg: string, limits: Limits, manager?: PackageManager): Promise<ManagedResult> {
  if (!PACKAGE_NAME.test(pkg)) {
    return invalid(`invalid package name "${pkg}"`);
  }
  return runManaged(cwd, limits, (commands) => [...commands.remove, pkg], manager);
}

/** Fails when package.json and the lockfile disagree (what CI's `npm ci` would reject). */
export function verifyLockfile(cwd: string, limits: Limits, manager?: PackageManager): Promise<ManagedResult> {
  return runManaged(cwd, limits, (commands) => commands.verify, manager);
}

/** Re-resolves the lockfile from package.json (`npm install --package-lock-only` and the like). */
export function updateLockfile(cwd: string, limits: Limits, manager?: PackageManager): Promise<ManagedResult> {
  return runManaged(cwd, limits, (commands) => commands.lockOnly, manager);
}

export type PinnedResult = { ok: true; versions: Record<string, string> } | { ok: false; reason: "manifest-unreadable"; message: string };

const depMap = z.record(z.string(), z.string()).optional();
const depsSchema = z.object({ dependencies: depMap, devDependencies: depMap, optionalDependencies: depMap });

/** The version specs package.json pins, by package name (not what node_modules happens to hold). */
export async function readPinned(cwd: string): Promise<PinnedResult> {
  try {
    const parsed = depsSchema.parse(JSON.parse(await readFile(join(cwd, "package.json"), "utf8")));
    return { ok: true, versions: { ...parsed.optionalDependencies, ...parsed.devDependencies, ...parsed.dependencies } };
  } catch (error) {
    return { ok: false, reason: "manifest-unreadable", message: errorMessage(error) };
  }
}

/** An exact version from a package.json spec (`1.2.3`, `^1.2.3`, `~1.2`), else undefined. */
export function pinnedVersion(spec: string | undefined): string | undefined {
  return spec === undefined ? undefined : (semver.valid(spec) ?? semver.coerce(spec)?.version);
}

export type ScriptsResult =
  | { ok: true; scripts: string[] }
  | { ok: false; reason: "manifest-unreadable"; message: string };

const manifestSchema = z.object({ scripts: z.record(z.string(), z.unknown()).optional() });

/** The script names the target's package.json defines. */
export async function readScripts(cwd: string): Promise<ScriptsResult> {
  try {
    const text = await readFile(join(cwd, "package.json"), "utf8");
    const parsed = manifestSchema.parse(JSON.parse(text));
    return { ok: true, scripts: Object.keys(parsed.scripts ?? {}) };
  } catch (error) {
    return { ok: false, reason: "manifest-unreadable", message: errorMessage(error) };
  }
}

export async function runScript(
  cwd: string,
  script: string,
  limits: Limits,
  manager?: PackageManager,
): Promise<ManagedResult> {
  if (!SCRIPT_NAME.test(script)) {
    return invalid(`invalid script name "${script}"`);
  }
  return runManaged(cwd, limits, (commands) => [...commands.run, script], manager);
}
