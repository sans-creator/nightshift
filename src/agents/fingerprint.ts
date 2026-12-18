import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { isTestFile } from "./test-guard.js";

const SKIPPED = new Set(["node_modules", ".git", "coverage", ".scannerwork", ".next", "dist"]);
const OTHER_LOCKS = ["pnpm-lock.yaml", "yarn.lock"];

async function readOrUndefined(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return undefined;
  }
}

async function walk(root: string, dir: string, out: string[]): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED.has(entry.name)) await walk(root, path, out);
    } else {
      out.push(relative(root, path));
    }
  }
}

/** The package's lock entry; for lockfiles that are not JSON, the lines that mention it. */
async function lockEntry(repo: string, pkg: string): Promise<string> {
  const npm = await readOrUndefined(join(repo, "package-lock.json"));
  if (npm !== undefined) {
    try {
      const parsed = JSON.parse(npm) as { packages?: Record<string, unknown> };
      return JSON.stringify(parsed.packages?.[`node_modules/${pkg}`] ?? null);
    } catch {
      return npm;
    }
  }
  for (const name of OTHER_LOCKS) {
    const text = await readOrUndefined(join(repo, name));
    if (text !== undefined) return text.split("\n").filter((line) => line.includes(pkg)).join("\n");
  }
  return "";
}

/**
 * Hash of the target's test files and the package's lock entry, so a remembered diagnosis is
 * reused only while neither changed. Undefined when the target cannot be read.
 */
export async function fingerprintTarget(repo: string, pkg: string, testDirs: readonly string[]): Promise<string | undefined> {
  try {
    const files: string[] = [];
    await walk(repo, repo, files);
    const hash = createHash("sha256");
    for (const file of files.filter((path) => isTestFile(path, testDirs)).sort((a, b) => a.localeCompare(b, "en"))) {
      hash.update(`${file}\0${await readFile(join(repo, file), "utf8")}\0`);
    }
    hash.update(`lock\0${await lockEntry(repo, pkg)}`);
    return hash.digest("hex");
  } catch {
    return undefined;
  }
}
