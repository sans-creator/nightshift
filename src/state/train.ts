import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { writeJsonAtomic } from "./atomic.js";
import { severitySchema, type Severity } from "./security.js";

export const TRAIN_FILE_NAME = "train.json";

const count = z.number().int().nonnegative();

/** Audit advisories by severity, plus their total. */
export const auditCountsSchema = z.object({ critical: count, high: count, moderate: count, low: count, total: count });
export type AuditCounts = z.infer<typeof auditCountsSchema>;

export const metricDiffSchema = z.object({
  metric: z.string(),
  baseline: z.number().optional(),
  candidate: z.number().optional(),
  regressed: z.boolean(),
});

/** One staging scan of the train: the commit scanned and what Sonar said. */
const scanSchema = z.object({
  head: z.string(),
  reasons: z.array(z.string()),
  diffs: z.array(metricDiffSchema),
  /** True when coverage is the only metric that got worse. */
  coverageOnly: z.boolean(),
});
export type TrainScan = z.infer<typeof scanSchema>;

/** The Sonar stage after every PR was tried: scans, the one coverage call, the bisection's progress. */
const sonarStageSchema = z.object({
  scans: count,
  /** Set before Tirion is asked for coverage tests, so a crash never asks twice. */
  coverageAsked: z.boolean(),
  /** The last scan; a resume on the same head reuses it instead of scanning again. */
  last: scanSchema.optional(),
  /** Tirion's tests commit while it is still on the train. */
  coverage: z.object({ commit: z.string(), note: z.string() }).optional(),
});
export type SonarStage = z.infer<typeof sonarStageSchema>;

export const trainPackageSchema = z.object({ pkg: z.string().min(1), from: z.string().optional(), to: z.string().optional() });
export type TrainPackage = z.infer<typeof trainPackageSchema>;

const entrySchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  url: z.string(),
  head: z.string(),
  /** superseded: another open PR moves the same package higher; held: dropped by the Sonar bisection. */
  status: z.enum(["added", "excluded", "superseded", "held"]),
  reason: z.string().optional(),
  /** The train's commit once this PR was kept: the Sonar bisection resets to it. */
  commit: z.string().optional(),
  packages: z.array(trainPackageSchema),
  severity: severitySchema.optional(),
  bump: z.enum(["patch", "minor", "major"]).optional(),
  byTirion: z.boolean(),
  note: z.string().optional(),
  /** What Tirion cost for this PR, when it was asked. */
  costUsd: z.number().nonnegative().optional(),
  /** Files the PR changes besides the manifest and lockfiles: who a later conflict is with. */
  files: z.array(z.string()),
});
export type TrainEntry = z.infer<typeof entrySchema>;

const trainSchema = z.object({
  runId: z.string().min(1),
  date: z.string().min(1),
  branch: z.string().min(1),
  base: z.string().min(1),
  startedAt: z.string(),
  status: z.enum(["running", "done"]),
  /** Set once the base branch passed its checks; a resume does not check it again. */
  baseline: z.object({ audit: auditCountsSchema.optional() }).optional(),
  /** The train branch's last kept commit: a resume resets to it. */
  head: z.string().optional(),
  tirionCalls: count,
  /** PRs Tirion was already asked about (once per PR, even across a crash). */
  tirionTried: z.array(z.number().int().positive()),
  costUsd: z.number().nonnegative(),
  entries: z.array(entrySchema),
  sonar: sonarStageSchema.optional(),
  prUrl: z.string().optional(),
});
export type TrainState = z.infer<typeof trainSchema>;

export function trainPath(dataDir: string): string {
  return join(dataDir, TRAIN_FILE_NAME);
}

export async function readTrain(dataDir: string): Promise<TrainState | undefined> {
  try {
    const parsed = trainSchema.safeParse(JSON.parse(await readFile(trainPath(dataDir), "utf8")));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export async function saveTrain(train: TrainState, dataDir: string): Promise<void> {
  await writeJsonAtomic(trainPath(dataDir), trainSchema.parse(train));
}

export function newTrain(input: { runId: string; date: string; branch: string; base: string; now: Date }): TrainState {
  const { runId, date, branch, base, now } = input;
  return { runId, date, branch, base, startedAt: now.toISOString(), status: "running", tirionCalls: 0, tirionTried: [], costUsd: 0, entries: [] };
}

/** True when `saved` is this night's train and not finished: it resumes (on its own branch, even after midnight). */
export function resumable(saved: TrainState | undefined, runId: string): saved is TrainState {
  return saved?.runId === runId && saved.status === "running";
}

/** Pure: the entry recorded; a kept PR moves the head. */
export function withEntry(train: TrainState, entry: TrainEntry, head?: string): TrainState {
  const recorded = head === undefined || entry.status !== "added" ? entry : { ...entry, commit: head };
  return { ...train, entries: [...train.entries, recorded], ...(head === undefined ? {} : { head }) };
}

export type EntryStatus = TrainEntry["status"];

export const entriesWith = (train: Pick<TrainState, "entries">, status: EntryStatus): TrainEntry[] =>
  train.entries.filter((entry) => entry.status === status);

const NO_SONAR_STAGE: SonarStage = { scans: 0, coverageAsked: false };

/** Pure: the Sonar stage with `patch` applied (started when it had not yet). */
export function withSonar(train: TrainState, patch: Partial<SonarStage>): TrainState {
  return { ...train, sonar: { ...(train.sonar ?? NO_SONAR_STAGE), ...patch } };
}

/** Pure: the one coverage call counted against the train's Tirion calls before it is made. */
export function withCoverageCall(train: TrainState): TrainState {
  return withSonar({ ...train, tirionCalls: train.tirionCalls + 1 }, { coverageAsked: true });
}

/**
 * Pure: the most recently added half of the kept PRs held back with `reason`, the head moved to the
 * commit of the last PR still kept (Tirion's coverage tests go with it). Undefined when fewer than two
 * PRs are kept or that commit is unknown.
 */
export function holdBackHalf(train: TrainState, reason: string): { train: TrainState; held: TrainEntry[] } | undefined {
  const added = entriesWith(train, "added");
  const dropped = new Set(added.slice(added.length - Math.floor(added.length / 2)).map((entry) => entry.number));
  const head = added.at(-dropped.size - 1)?.commit;
  if (dropped.size === 0 || head === undefined) {
    return undefined;
  }
  const entries = train.entries.map((entry): TrainEntry => (dropped.has(entry.number) ? { ...entry, status: "held", reason } : entry));
  const stage = train.sonar ?? NO_SONAR_STAGE;
  const sonar: SonarStage = { scans: stage.scans, coverageAsked: stage.coverageAsked, ...(stage.last === undefined ? {} : { last: stage.last }) };
  return { train: { ...train, entries, head, sonar }, held: entries.filter((entry) => dropped.has(entry.number)) };
}

export function withTirionCall(train: TrainState, number: number): TrainState {
  return { ...train, tirionCalls: train.tirionCalls + 1, tirionTried: [...train.tirionTried, number] };
}

export function countAudit(severities: readonly Severity[]): AuditCounts {
  const counts: AuditCounts = { critical: 0, high: 0, moderate: 0, low: 0, total: severities.length };
  for (const severity of severities) {
    counts[severity] += 1;
  }
  return counts;
}
