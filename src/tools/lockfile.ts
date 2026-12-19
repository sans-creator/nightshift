import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { PackageManager } from "./npm.js";
import { errorMessage } from "./util.js";

export const LOCKFILE_OF: Readonly<Record<PackageManager, string>> = {
  pnpm: "pnpm-lock.yaml",
  yarn: "yarn.lock",
  npm: "package-lock.json",
};

const OTHER_LOCKFILES: readonly string[] = ["npm-shrinkwrap.json", "bun.lockb", "bun.lock"];
const ALL_LOCKFILES: ReadonlySet<string> = new Set([...Object.values(LOCKFILE_OF), ...OTHER_LOCKFILES]);

export function isLockfile(path: string): boolean {
  return ALL_LOCKFILES.has(basename(path));
}

/** The manager whose lockfile is tracked on the base branch; pnpm, then yarn, then npm. */
export function managerFromTracked(files: readonly string[]): PackageManager | undefined {
  const names = new Set(files);
  return (["pnpm", "yarn", "npm"] as const).find((manager) => names.has(LOCKFILE_OF[manager]));
}

export type Versions = Record<string, string>;

const VERSION = /\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/;

const unquote = (text: string): string => text.trim().replace(/^["']|["']$/g, "");

/** package-lock.json: lockfileVersion 2/3 `packages`, or the v1 `dependencies` tree. */
export function parseNpmLock(text: string): Versions {
  const parsed = JSON.parse(text) as {
    packages?: Record<string, { version?: string }>;
    dependencies?: Record<string, { version?: string }>;
  };
  const out: Versions = {};
  for (const [name, entry] of Object.entries(parsed.dependencies ?? {})) {
    if (entry.version !== undefined) out[name] = entry.version;
  }
  for (const [key, entry] of Object.entries(parsed.packages ?? {})) {
    const prefix = "node_modules/";
    if (key.startsWith(prefix) && !key.includes(prefix, prefix.length) && entry.version !== undefined) {
      out[key.slice(prefix.length)] = entry.version;
    }
  }
  return out;
}

const indentOf = (line: string): number => line.length - line.trimStart().length;

/** pnpm-lock.yaml: the root importer's direct dependencies (v6+/v9, or the older flat form). */
export function parsePnpmLock(text: string): Versions {
  const lines = text.split("\n");
  const hasImporters = lines.includes("importers:");
  const out: Versions = {};
  let importer: string | undefined;
  let depsIndent = -1;
  let name: string | undefined;
  for (const line of lines) {
    const trimmed = line.trim();
    const indent = indentOf(line);
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    if (hasImporters && indent === 2 && trimmed.endsWith(":")) importer = unquote(trimmed.slice(0, -1));
    const inRoot = !hasImporters || importer === ".";
    if (/^(dependencies|devDependencies|optionalDependencies):$/.test(trimmed)) {
      depsIndent = inRoot ? indent : -1;
      name = undefined;
      continue;
    }
    if (depsIndent < 0 || indent <= depsIndent) {
      depsIndent = -1;
      continue;
    }
    if (indent === depsIndent + 2) {
      const at = trimmed.lastIndexOf(": ");
      const key = at < 0 ? trimmed.replace(/:$/, "") : trimmed.slice(0, at);
      name = unquote(key);
      const inline = at < 0 ? undefined : VERSION.exec(trimmed.slice(at + 2))?.[0];
      if (inline !== undefined) out[name] = inline;
    } else if (name !== undefined && trimmed.startsWith("version:")) {
      const found = VERSION.exec(trimmed.slice(8))?.[0];
      if (found !== undefined) out[name] = found;
    }
  }
  return out;
}

/** yarn.lock (classic): the version of the block whose header lists `name@spec`. */
export function parseYarnLock(text: string, specs: Readonly<Record<string, string>>): Versions {
  const byKey = new Map<string, string>();
  let keys: string[] = [];
  for (const line of text.split("\n")) {
    if (line !== "" && !line.startsWith(" ") && !line.startsWith("#") && line.endsWith(":")) {
      keys = line.slice(0, -1).split(",").map(unquote);
    } else if (line.startsWith("  version ")) {
      const version = unquote(line.slice(10));
      for (const key of keys) byKey.set(key, version);
    }
  }
  const out: Versions = {};
  for (const [name, spec] of Object.entries(specs)) {
    const found = byKey.get(`${name}@${spec}`);
    if (found !== undefined) out[name] = found;
  }
  return out;
}

export type LockedResult = { ok: true; versions: Versions } | { ok: false; message: string };

/** The versions the lockfile resolves for the package.json specs (what is really pinned). */
export async function readLocked(cwd: string, manager: PackageManager, specs: Readonly<Record<string, string>>): Promise<LockedResult> {
  try {
    const text = await readFile(join(cwd, LOCKFILE_OF[manager]), "utf8");
    if (manager === "npm") return { ok: true, versions: parseNpmLock(text) };
    return { ok: true, versions: manager === "pnpm" ? parsePnpmLock(text) : parseYarnLock(text, specs) };
  } catch (error) {
    return { ok: false, message: errorMessage(error) };
  }
}

/** Direct dependencies whose installed version differs from what the lockfile pins. */
export async function installedMismatches(cwd: string, locked: Versions, names: readonly string[]): Promise<string[]> {
  const wrong: string[] = [];
  for (const name of names) {
    const want = locked[name];
    if (want === undefined) continue;
    let have = "not installed";
    try {
      have = (JSON.parse(await readFile(join(cwd, "node_modules", name, "package.json"), "utf8")) as { version?: string }).version ?? "unknown";
    } catch {
      // stays "not installed"
    }
    if (have !== want) wrong.push(`${name}: node_modules has ${have}, the lockfile pins ${want}`);
  }
  return wrong;
}
