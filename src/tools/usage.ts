import { readdir, readFile } from "node:fs/promises";
import { extname, join } from "node:path";

const SOURCE_EXTENSIONS: ReadonlySet<string> = new Set([".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"]);
const SKIPPED_DIRS: ReadonlySet<string> = new Set(["node_modules", ".git", "coverage", ".scannerwork"]);

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** require('X'), import('X'), from 'X' and a bare import 'X', including subpaths X/... */
export function importPattern(pkg: string): RegExp {
  const name = escapeRegExp(pkg);
  return new RegExp(`(?:require\\s*\\(|import\\s*\\(|from\\s|import\\s)\\s*['"]${name}(?:/[^'"]*)?['"]`);
}

async function filesUnder(dir: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        return SKIPPED_DIRS.has(entry.name) ? [] : filesUnder(path);
      }
      return SOURCE_EXTENSIONS.has(extname(entry.name)) ? [path] : [];
    }),
  );
  return nested.flat();
}

async function scriptsMention(repoPath: string, pkg: string): Promise<boolean> {
  try {
    const manifest = JSON.parse(await readFile(join(repoPath, "package.json"), "utf8")) as { scripts?: Record<string, string> };
    return Object.values(manifest.scripts ?? {}).some((command) => command.includes(pkg));
  } catch {
    return false;
  }
}

/**
 * Static scan: does anything under `dirs` import the package, or does a package.json script run
 * it (tooling such as eslint is used without being imported)? @types/* packages are always kept.
 */
export async function packageInUse(repoPath: string, pkg: string, dirs: readonly string[]): Promise<boolean> {
  if (pkg.startsWith("@types/") || (await scriptsMention(repoPath, pkg))) {
    return true;
  }
  const pattern = importPattern(pkg);
  const files = (await Promise.all(dirs.map((dir) => filesUnder(join(repoPath, dir))))).flat();
  for (const file of files) {
    if (pattern.test(await readFile(file, "utf8"))) {
      return true;
    }
  }
  return false;
}
