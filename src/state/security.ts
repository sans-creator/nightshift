import { z } from "zod";

export const severitySchema = z.enum(["critical", "high", "moderate", "low"]);
export type Severity = z.infer<typeof severitySchema>;

/** Lower is worse; used to order the queue and to pick the highest severity. */
export const SEVERITY_RANK: Record<Severity, number> = { critical: 0, high: 1, moderate: 2, low: 3 };

/** "resolved": the target version is outside the vulnerable range. "may": the range was unusable. */
export const certaintySchema = z.enum(["resolved", "may"]);

export const advisorySchema = z.object({
  id: z.string().min(1),
  severity: severitySchema,
  title: z.string(),
  url: z.string(),
  certainty: certaintySchema,
});

export const securitySchema = z.object({
  severity: severitySchema,
  advisories: z.array(advisorySchema).min(1),
});

export type Advisory = z.infer<typeof advisorySchema>;
export type Security = z.infer<typeof securitySchema>;

export function highestSeverity(severities: readonly Severity[]): Severity | undefined {
  return [...severities].sort((a, b) => SEVERITY_RANK[a] - SEVERITY_RANK[b])[0];
}

/** True when the upgrade definitely resolves a critical or high advisory. */
export function resolvesCriticalOrHigh(security: Security | undefined): boolean {
  return security?.advisories.some((a) => a.certainty === "resolved" && SEVERITY_RANK[a.severity] <= SEVERITY_RANK.high) === true;
}
