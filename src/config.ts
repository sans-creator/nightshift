import { z } from "zod";

const positiveNumber = z.coerce.number().positive();
const positiveInt = z.coerce.number().int().positive();

const KEY_BYTES = 32;

/** Omega's store key: 32 bytes as 64 hex characters or base64, as Omega itself accepts. */
export function isStoreKey(text: string): boolean {
  const value = text.trim();
  if (/^[0-9a-fA-F]{64}$/.test(value)) {
    return true;
  }
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(value)) {
    return false;
  }
  const encoding = /[-_]/.test(value) ? "base64url" : "base64";
  return Buffer.from(value, encoding).length === KEY_BYTES;
}

/**
 * Required, never generated: the durable run store is encrypted with it, so a store written
 * before a crash can only be read after the restart with the same key.
 */
const storeKey = z.string().refine(isStoreKey, "must be 32 random bytes as base64 (openssl rand -base64 32)");

const configSchema = z.object({
  TARGET_REPO_PATH: z.string().min(1),
  TARGET_REPO_SLUG: z.string().regex(/^[^/\s]+\/[^/\s]+$/, "must be owner/name"),
  SONAR_TOKEN: z.string().min(1),
  SONAR_ORG: z.string().min(1),
  SONAR_REGION: z.string().min(1),
  SONAR_PROJECT_KEY: z.string().min(1),
  TARGET_SONAR_PROJECT_KEY: z.string().min(1),
  /** Branch upgrades start from and PRs target; detected from origin/HEAD when unset. */
  TARGET_BASE_BRANCH: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/, "must be a plain branch name").optional(),
  /** Most packages queued per night; the default is effectively all of them. */
  MAX_ITEMS_PER_RUN: positiveInt.default(50),
  /** Most Sonar issues the janitor tries to fix per night (0 turns it off). */
  JANITOR_MAX_ISSUES_PER_RUN: z.coerce.number().int().nonnegative().default(5),
  /** Candidates are scanned as the MAIN branch of this project (Free plan has no branch data). */
  STAGING_SONAR_PROJECT_KEY: z.string().min(1),
  /** Largest coverage drop (percentage points) a candidate may have against the baseline. */
  COVERAGE_TOLERANCE_PCT: z.coerce.number().nonnegative().default(1.0),
  TIRION_TIMEOUT_SEC: positiveNumber,
  /** Tirion calls per night, repairs and reviews together. */
  MAX_TIRION_CALLS_PER_RUN: positiveInt.default(40),
  /** The night lasts this long from the persisted start; 0 means no patrol after the queue drains. */
  NIGHT_WINDOW_HOURS: z.coerce.number().nonnegative().default(6),
  /** Minutes between patrol cycles. */
  PATROL_INTERVAL_MIN: positiveNumber.default(30),
  MAX_TIRION_ATTEMPTS_PER_PKG: positiveInt,
  /** The merge train runs at the end of the night unless this is "off". */
  MERGE_TRAIN: z
    .string()
    .default("on")
    .transform((value): "on" | "off" => (value.trim().toLowerCase() === "off" ? "off" : "on")),
  /** Tirion calls one merge train may spend (they count toward the night's too); the last is kept for coverage tests. */
  MERGE_TRAIN_MAX_TIRION: z.coerce.number().int().nonnegative().default(3),
  /** The train's time box in minutes, from the later of the night window's end and the train's start. */
  MERGE_TRAIN_MAX_MINUTES: positiveNumber.default(120),
  /** Staging Sonar scans one merge train may run: the first, the rescan after Tirion's coverage tests, and the bisection's. */
  MERGE_TRAIN_MAX_SCANS: positiveInt.default(4),
  RUN_BUDGET_USD: positiveNumber,
  HEARTBEAT_INTERVAL_SEC: positiveNumber,
  WORKER_IDLE_TIMEOUT_SEC: positiveNumber,
  OMEGA_STORE_KEY: storeKey,
});

export type Config = z.infer<typeof configSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = configSchema.safeParse(env);
  if (result.success) {
    return result.data;
  }
  const lines = result.error.issues.map(
    (issue) => `  - ${issue.path.join(".")}: ${issue.message}`,
  );
  throw new Error(`Invalid configuration:\n${lines.join("\n")}`);
}
