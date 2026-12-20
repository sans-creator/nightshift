import { chmod, lstat, mkdir, open, readdir } from "node:fs/promises";
import { join } from "node:path";

/** data/ holds test logs and Tirion's answers: owner-only. */
export const PRIVATE_DIR_MODE = 0o700;
export const PRIVATE_FILE_MODE = 0o600;

/** Creates `dir` (and missing parents) owner-only; an existing directory keeps its mode (see secureDataDir). */
export async function makePrivateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
}

/** Creates an empty owner-only file when it is missing; an existing file is left as it is. */
async function touchPrivate(path: string): Promise<void> {
  const handle = await open(path, "a", PRIVATE_FILE_MODE);
  await handle.close();
}

/**
 * Makes `dataDir` 0700 and every regular file in it 0600: files written by an older version, by
 * Omega's journal store (which uses the default mode) or by a shell redirect such as `run.log`.
 * `ensure` names files to create empty first, so a library that appends to them later inherits
 * the owner-only mode. Symlinks are never followed.
 */
export async function secureDataDir(dataDir: string, ensure: readonly string[] = []): Promise<void> {
  await makePrivateDir(dataDir);
  await chmod(dataDir, PRIVATE_DIR_MODE);
  for (const name of ensure) {
    await touchPrivate(join(dataDir, name));
  }
  for (const entry of await readdir(dataDir)) {
    const path = join(dataDir, entry);
    const stats = await lstat(path);
    if (stats.isFile() && (stats.mode & 0o777) !== PRIVATE_FILE_MODE) {
      await chmod(path, PRIVATE_FILE_MODE);
    }
  }
}
