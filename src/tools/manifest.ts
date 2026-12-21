import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { errorMessage } from "./util.js";

export const DEPENDENCY_SECTIONS = ["dependencies", "devDependencies", "optionalDependencies"] as const;
export type DependencySection = (typeof DEPENDENCY_SECTIONS)[number];

/** One dependency a branch changed in package.json: `from` absent means added, `to` absent means removed. */
export interface DependencyChange {
  section: DependencySection;
  pkg: string;
  from?: string;
  to?: string;
}

const specs = z.record(z.string(), z.string()).optional();
const manifestSchema = z.looseObject({ dependencies: specs, devDependencies: specs, optionalDependencies: specs });

function parseManifest(text: string): z.infer<typeof manifestSchema> | undefined {
  try {
    const parsed = manifestSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function sectionChanges(section: DependencySection, before: Record<string, string>, after: Record<string, string>): DependencyChange[] {
  const names = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort((a, b) => a.localeCompare(b, "en"));
  return names
    .filter((pkg) => before[pkg] !== after[pkg])
    .map((pkg) => ({
      section,
      pkg,
      ...(before[pkg] === undefined ? {} : { from: before[pkg] }),
      ...(after[pkg] === undefined ? {} : { to: after[pkg] }),
    }));
}

/** The dependency specs `afterText` changed against `beforeText`; undefined when either is not a manifest. */
export function dependencyChanges(beforeText: string, afterText: string): DependencyChange[] | undefined {
  const before = parseManifest(beforeText);
  const after = parseManifest(afterText);
  if (before === undefined || after === undefined) {
    return undefined;
  }
  return DEPENDENCY_SECTIONS.flatMap((section) => sectionChanges(section, before[section] ?? {}, after[section] ?? {}));
}

function indentOf(text: string): string {
  return /^([ \t]+)"/m.exec(text)?.[1] ?? "  ";
}

/** Pure: the manifest text with the changes set (or removed), keeping its indentation and final newline. */
export function withDependencyChanges(text: string, changes: readonly DependencyChange[]): string | undefined {
  if (parseManifest(text) === undefined) {
    return undefined;
  }
  // The raw object, not zod's output: key order in package.json must not change.
  const next = JSON.parse(text) as Record<string, unknown>;
  for (const change of changes) {
    const section: Record<string, string> = { ...(next[change.section] as Record<string, string> | undefined) };
    if (change.to === undefined) {
      delete section[change.pkg];
    } else {
      section[change.pkg] = change.to;
    }
    next[change.section] = section;
  }
  const ending = text.endsWith("\n") ? "\n" : "";
  return `${JSON.stringify(next, null, indentOf(text))}${ending}`;
}

export type ManifestWrite = { ok: true } | { ok: false; message: string };

/** Sets the dependency changes in the package.json of `cwd`. */
export async function applyDependencyChanges(cwd: string, changes: readonly DependencyChange[]): Promise<ManifestWrite> {
  const path = join(cwd, "package.json");
  try {
    const next = withDependencyChanges(await readFile(path, "utf8"), changes);
    if (next === undefined) {
      return { ok: false, message: "package.json is not a valid manifest" };
    }
    await writeFile(path, next);
    return { ok: true };
  } catch (error) {
    return { ok: false, message: errorMessage(error) };
  }
}
