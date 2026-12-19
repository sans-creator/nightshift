import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { errorMessage } from "./util.js";

export type SnippetResult = { ok: true; text: string; hash: string } | { ok: false; message: string };

const MAX_LINES = 120;

/** The flagged lines with a few lines around them, numbered, plus a hash of the whole file. */
export async function readSnippet(repo: string, file: string, from: number, to: number, context = 5): Promise<SnippetResult> {
  if (isAbsolute(file) || file.split("/").includes("..")) {
    return { ok: false, message: `refusing the path "${file}": it must stay inside the repository` };
  }
  try {
    const raw = await readFile(join(repo, file), "utf8");
    const lines = raw.split("\n");
    const start = Math.max(1, from - context);
    const end = Math.min(lines.length, Math.min(to + context, start + MAX_LINES - 1));
    const text = lines
      .slice(start - 1, end)
      .map((line, index) => `${start + index}: ${line}`)
      .join("\n");
    return { ok: true, text, hash: createHash("sha256").update(raw).digest("hex") };
  } catch (error) {
    return { ok: false, message: errorMessage(error) };
  }
}
