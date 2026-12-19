import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { errorMessage } from "./util.js";

export const LOCAL_EXCLUDES = [".scannerwork/", "coverage/"] as const;

export type ExcludeResult = { ok: true; added: string[] } | { ok: false; message: string };

async function existing(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return "";
  }
}

/**
 * Makes sure the target's .git/info/exclude (local, never committed) lists everything our
 * tools may leave behind. Appends only the missing lines, so it is idempotent.
 */
export async function ensureLocalExcludes(repoPath: string): Promise<ExcludeResult> {
  const path = join(repoPath, ".git", "info", "exclude");
  try {
    const text = await existing(path);
    const have = new Set(text.split("\n").map((line) => line.trim()));
    const added = LOCAL_EXCLUDES.filter((line) => !have.has(line));
    if (added.length > 0) {
      await mkdir(dirname(path), { recursive: true });
      const lead = text === "" || text.endsWith("\n") ? "" : "\n";
      await appendFile(path, `${lead}${added.join("\n")}\n`);
    }
    return { ok: true, added };
  } catch (error) {
    return { ok: false, message: errorMessage(error) };
  }
}
