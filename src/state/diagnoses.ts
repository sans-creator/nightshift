import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { writeJsonAtomic } from "./atomic.js";

export const DIAGNOSES_FILE = "diagnoses.json";

const entrySchema = z.object({
  verdict: z.enum(["no-change", "gave-up"]),
  reason: z.string().min(1),
  firstSeen: z.string(),
  sessionId: z.string().optional(),
  /** Hash of the target's test files and the package's lock entry when Tirion diagnosed it. */
  fingerprint: z.string().min(1),
});

const fileSchema = z.record(z.string(), entrySchema);

export type Diagnosis = z.infer<typeof entrySchema>;

export const diagnosisKey = (item: { pkg: string; from: string; to: string }): string =>
  `${item.pkg}@${item.from}->${item.to}`;

/** Kept across nights; a missing or unreadable file is an empty memory, never a crash. */
export async function loadDiagnoses(dataDir: string): Promise<Record<string, Diagnosis>> {
  try {
    const parsed = fileSchema.safeParse(JSON.parse(await readFile(join(dataDir, DIAGNOSES_FILE), "utf8")));
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

/** The remembered diagnosis, only while the fingerprint still matches. */
export async function findDiagnosis(
  dataDir: string,
  item: { pkg: string; from: string; to: string },
  fingerprint: string,
): Promise<Diagnosis | undefined> {
  const found = (await loadDiagnoses(dataDir))[diagnosisKey(item)];
  return found?.fingerprint === fingerprint ? found : undefined;
}

export async function recordDiagnosis(
  dataDir: string,
  item: { pkg: string; from: string; to: string },
  entry: { reason: string; fingerprint: string; sessionId?: string; now: Date; verdict?: "no-change" | "gave-up" },
): Promise<void> {
  const all = await loadDiagnoses(dataDir);
  const key = diagnosisKey(item);
  const previous = all[key];
  const firstSeen = previous?.fingerprint === entry.fingerprint ? previous.firstSeen : entry.now.toISOString();
  all[key] = {
    verdict: entry.verdict ?? "no-change",
    reason: entry.reason,
    firstSeen,
    ...(entry.sessionId === undefined ? {} : { sessionId: entry.sessionId }),
    fingerprint: entry.fingerprint,
  };
  await writeJsonAtomic(join(dataDir, DIAGNOSES_FILE), all);
}
