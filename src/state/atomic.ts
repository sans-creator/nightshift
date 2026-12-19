import { mkdir, open, readdir, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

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
 * is left behind, even when the write fails.
 */
export async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  await mkdir(dirname(path), { recursive: true });
  await removeStaleTemps(path);
  const temp = `${path}.${process.pid}.tmp`;
  try {
    const handle = await open(temp, "w");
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
