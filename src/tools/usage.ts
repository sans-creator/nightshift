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

const DEPENDENCY_SECTIONS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies", "bundledDependencies", "bundleDependencies"];
const CONFIG_PREFIXES = [".eslintrc", "eslint.config", ".babelrc", "babel.config", "jest.", ".prettierrc", "prettier.config", ".lintstagedrc", "lint-staged.config", ".huskyrc", ".mocharc", ".nycrc", "commitlint.config", ".commitlintrc"];

/** Tools reference plugins and configs by a short name: "security" for eslint-plugin-security. */
export function shorthandNames(pkg: string): string[] {
  const scoped = pkg.startsWith("@") ? pkg.indexOf("/") : -1;
  const scope = scoped > 0 ? pkg.slice(0, scoped) : "";
  const name = scoped > 0 ? pkg.slice(scoped + 1) : pkg;
  const out: string[] = [];
  for (const kind of ["eslint-plugin", "eslint-config", "babel-plugin", "babel-preset", "prettier-plugin"]) {
    if (name === kind) {
      if (scope !== "") out.push(scope);
    } else if (name.startsWith(`${kind}-`)) {
      const short = name.slice(kind.length + 1);
      out.push(scope === "" ? short : `${scope}/${short}`);
    }
  }
  return out;
}

/** Quoted, or as plugin:<name>/..., or a path inside the package; never a bare word. */
function mentionsShorthand(text: string, name: string): boolean {
  return ['"', "'", "`"].some((quote) => text.includes(`${quote}${name}${quote}`) || text.includes(`${quote}${name}/`)) || text.includes(`plugin:${name}/`);
}

/** True when the text references the package by its full name or, if not too short to be a guess, a shorthand. */
export function referencesPackage(text: string, pkg: string): boolean {
  return text.includes(pkg) || shorthandNames(pkg).some((name) => mentionsShorthand(text, name));
}

async function readOrEmpty(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return "";
  }
}

async function manifestWithoutDependencies(repoPath: string): Promise<string> {
  try {
    const manifest = JSON.parse(await readFile(join(repoPath, "package.json"), "utf8")) as Record<string, unknown>;
    for (const section of DEPENDENCY_SECTIONS) delete manifest[section];
    return JSON.stringify(manifest);
  } catch {
    return "";
  }
}

async function listDir(path: string): Promise<string[]> {
  try {
    return await readdir(path);
  } catch {
    return [];
  }
}

async function configTexts(repoPath: string): Promise<string[]> {
  const names = (await listDir(repoPath)).filter((entry) => CONFIG_PREFIXES.some((prefix) => entry.startsWith(prefix)));
  const hooks = (await listDir(join(repoPath, ".husky"))).map((entry) => join(".husky", entry));
  return Promise.all([...names, ...hooks].map((name) => readOrEmpty(join(repoPath, name))));
}

/** package.json outside its dependency lists (scripts, jest, babel, lint-staged...) plus the tools' config files. */
async function configMentions(repoPath: string, pkg: string, extraFiles: readonly string[]): Promise<boolean> {
  const texts = [await manifestWithoutDependencies(repoPath), ...(await configTexts(repoPath))];
  for (const file of extraFiles) {
    if (!file.endsWith("package-lock.json") && !file.endsWith("yarn.lock") && !file.endsWith("pnpm-lock.yaml")) {
      texts.push(await readOrEmpty(join(repoPath, file)));
    }
  }
  return texts.some((text) => referencesPackage(text, pkg));
}

/**
 * Static scan: does anything under `dirs` import the package, or do package.json scripts, the tools'
 * config files (ESLint, Babel, Jest, Prettier, lint-staged, husky) or a file just changed by a fix
 * reference it, by full name or shorthand? When unsure the answer is "in use". @types/* are kept.
 */
export async function packageInUse(repoPath: string, pkg: string, dirs: readonly string[], changedFiles: readonly string[] = []): Promise<boolean> {
  if (pkg.startsWith("@types/") || (await configMentions(repoPath, pkg, changedFiles))) {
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
