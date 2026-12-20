import { open, readdir, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { PRIVATE_FILE_MODE, makePrivateDir } from "./private.js";

/** Temp files of an earlier, interrupted write of the same target (`<name>.<pid>.tmp`). */
async function removeStaleTemps(path: string): Promise<void> {
  const prefix = `${basename(path)}.`;
  for (const entry of await readdir(dirname(path))) {
    if (entry.startsWith(prefix) && entry.endsWith(".tmp")) {
      await rm(join(dirname(path), entry), { force: true });
    }
  }
}

async function syncDirectory(dir: string): Promise<void> {
  try {
    const handle = await open(dir, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // directory fsync is unsupported on some platforms; the rename is still atomic
  }
}

/**
 * Writes JSON to a temp file next to the target, fsyncs it, renames it into place and fsyncs the
 * directory, so a power cut leaves the old file or the new one, never an empty one. No temp file
 * is left behind, even when the write fails. The file is owner-only (0600), and a directory it
 * has to create is 0700.
 */
export async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  await makePrivateDir(dirname(path));
  await removeStaleTemps(path);
  const temp = `${path}.${process.pid}.tmp`;
  try {
    const handle = await open(temp, "w", PRIVATE_FILE_MODE);
    try {
      await handle.writeFile(text);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
  await syncDirectory(dirname(path));
}
