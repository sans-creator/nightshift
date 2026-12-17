import { z } from "zod";

const positiveNumber = z.coerce.number().positive();
const positiveInt = z.coerce.number().int().positive();

const configSchema = z.object({
  TARGET_REPO_PATH: z.string().min(1),
  TARGET_REPO_SLUG: z.string().regex(/^[^/\s]+\/[^/\s]+$/, "must be owner/name"),
  SONAR_TOKEN: z.string().min(1),
  SONAR_ORG: z.string().min(1),
  SONAR_REGION: z.string().min(1),
  SONAR_PROJECT_KEY: z.string().min(1),
  TARGET_SONAR_PROJECT_KEY: z.string().min(1),
  TIRION_TIMEOUT_SEC: positiveNumber,
  MAX_TIRION_CALLS_PER_RUN: positiveInt,
  MAX_TIRION_ATTEMPTS_PER_PKG: positiveInt,
  RUN_BUDGET_USD: positiveNumber,
  HEARTBEAT_INTERVAL_SEC: positiveNumber,
  WORKER_IDLE_TIMEOUT_SEC: positiveNumber,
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
