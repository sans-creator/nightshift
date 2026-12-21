import { createReadStream } from "node:fs";
import { appendFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import { advisorySchema, severitySchema } from "./security.js";
import { auditCountsSchema, metricDiffSchema, trainPackageSchema } from "./train.js";
import { PRIVATE_FILE_MODE, makePrivateDir } from "./private.js";

export const DEFAULT_EVENTS_PATH = join("data", "events.jsonl");

const agentSchema = z.enum(["scout", "upgrader", "gatekeeper", "reporter", "system"]);
const bumpSchema = z.enum(["patch", "minor", "major"]);

const base = z.object({
  ts: z.string().datetime(),
  runId: z.string().min(1),
  agent: agentSchema,
  message: z.string().optional(),
  durationMs: z.number().nonnegative().optional(),
  costUsd: z.number().nonnegative().optional(),
});

const item = base.extend({
  pkg: z.string().min(1),
  from: z.string().min(1),
  to: z.string().min(1),
  bump: bumpSchema,
  attempt: z.number().int().positive().optional(),
});

const sessionId = z.string().min(1);
export { metricDiffSchema };
const diffs = z.array(metricDiffSchema).optional();
const text = z.string().min(1);

/** Optional on item_started, pr_opened and item_skipped; older logs lack them. */
const securityFields = { severity: severitySchema.optional(), advisories: z.array(advisorySchema).optional() };

const janitorFields = {
  rule: text,
  file: text,
  issueKeys: z.array(z.string()),
  ruleName: z.string().optional(),
  projectKey: z.string().optional(),
};

/** One PR the merge train considered. */
const trainItemFields = {
  prNumber: z.number().int().positive(),
  prTitle: z.string(),
  prUrl: z.string(),
  packages: z.array(trainPackageSchema),
  severity: severitySchema.optional(),
  bump: bumpSchema.optional(),
};

export const eventSchema = z.discriminatedUnion("type", [
  base.extend({ type: z.literal("job_started") }),
  base.extend({ type: z.literal("queue_built"), count: z.number().int().nonnegative() }),
  item.extend({
    type: z.literal("item_started"),
    index: z.number().int().positive().optional(),
    total: z.number().int().positive().optional(),
    ...securityFields,
  }),
  item.extend({ type: z.literal("installed"), durationMs: z.number().nonnegative() }),
  item.extend({ type: z.literal("tests_passed"), durationMs: z.number().nonnegative() }),
  item.extend({ type: z.literal("tests_failed"), message: text }),
  item.extend({ type: z.literal("tirion_fix_started"), sessionId }),
  item.extend({ type: z.literal("tirion_fix_done"), sessionId }),
  item.extend({ type: z.literal("sonar_feedback_started"), sessionId, issueKeys: z.array(z.string()) }),
  item.extend({ type: z.literal("sonar_feedback_done"), sessionId, issueKeys: z.array(z.string()) }),
  base.extend({ type: z.literal("warning"), pkg: z.string().min(1).optional(), message: text }),
  item.extend({
    type: z.literal("tirion_review_done"),
    outcome: z.enum(["changed", "no-change", "skipped"]),
    note: text,
    sessionId: z.string().min(1).optional(),
  }),
  base.extend({ type: z.literal("patrol_cycle_started"), cycle: z.number().int().positive() }),
  base.extend({ type: z.literal("patrol_cycle_done"), cycle: z.number().int().positive(), queued: z.number().int().nonnegative(), message: text }),
  item.extend({ type: z.literal("sonar_passed"), diffs }),
  item.extend({ type: z.literal("sonar_failed"), message: text, diffs }),
  item.extend({ type: z.literal("pr_opened"), prUrl: text, title: z.string().optional(), ...securityFields }),
  item.extend({ type: z.literal("item_skipped"), message: text, ...securityFields }),
  item.extend({ type: z.literal("item_failed"), message: text }),
  base.extend({
    type: z.literal("resumed"),
    message: text,
    index: z.number().int().positive().optional(),
    total: z.number().int().positive().optional(),
  }),
  base.extend({ type: z.literal("package_unclassified"), pkg: z.string().min(1), message: text }),
  base.extend({ type: z.literal("orphan_killed"), pkg: z.string().min(1).optional(), pid: z.number().int().positive() }),
  base.extend({ type: z.literal("orphan_check_skipped"), pkg: z.string().min(1), message: text }),
  base.extend({ type: z.literal("baseline_failed"), message: text, branch: z.string().min(1) }),
  base.extend({ type: z.literal("janitor_issue_started"), ...janitorFields }),
  base.extend({ type: z.literal("janitor_issue_fixed"), ...janitorFields, prUrl: text }),
  base.extend({ type: z.literal("janitor_issue_failed"), ...janitorFields, message: text }),
  base.extend({ type: z.literal("job_finished") }),
  base.extend({ type: z.literal("heartbeat") }),
  base.extend({
    type: z.literal("tirion_unavailable"),
    reason: text,
    pkg: z.string().min(1).optional(),
  }),
  item.extend({ type: z.literal("tirion_session_resumed"), sessionId }),
  base.extend({ type: z.literal("train_started"), branch: text, base: text, count: z.number().int().nonnegative() }),
  base.extend({ type: z.literal("train_item_added"), ...trainItemFields, byTirion: z.boolean(), note: z.string().optional() }),
  base.extend({
    type: z.literal("train_item_excluded"),
    ...trainItemFields,
    message: text,
    /** Absent for a plain exclusion; superseded by a higher bump of the same package, or held back by Sonar. */
    outcome: z.enum(["superseded", "held"]).optional(),
  }),
  base.extend({
    type: z.literal("train_done"),
    message: text,
    included: z.number().int().nonnegative(),
    excluded: z.number().int().nonnegative(),
    superseded: z.number().int().nonnegative().optional(),
    heldBack: z.number().int().nonnegative().optional(),
    branch: z.string().optional(),
    prUrl: z.string().optional(),
    auditBefore: auditCountsSchema.optional(),
    auditAfter: auditCountsSchema.optional(),
    /** npm audit counts by severity and Sonar's vulnerabilities, before -> after, as one line. */
    vulnerabilities: z.string().optional(),
    diffs,
  }),
]);

export type NightEvent = z.infer<typeof eventSchema>;

export type AppendResult = { ok: true } | { ok: false; error: string };

/**
 * Validates, then appends exactly one newline-terminated line with O_APPEND in a
 * single write. Nothing is buffered across calls.
 */
export async function appendEvent(
  event: NightEvent,
  path: string = DEFAULT_EVENTS_PATH,
): Promise<AppendResult> {
  const parsed = eventSchema.safeParse(event);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.message };
  }
  await makePrivateDir(dirname(path));
  await appendFile(path, `${JSON.stringify(parsed.data)}\n`, { flag: "a", mode: PRIVATE_FILE_MODE });
  return { ok: true };
}

export interface ReadResult {
  events: NightEvent[];
  malformed: number;
}

function parseLine(line: string): NightEvent | undefined {
  try {
    const parsed = eventSchema.safeParse(JSON.parse(line));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/** Streams the log; malformed lines (e.g. a torn final line) are skipped and counted. */
export async function readEvents(path: string = DEFAULT_EVENTS_PATH): Promise<ReadResult> {
  const result: ReadResult = { events: [], malformed: 0 };
  const stream = createReadStream(path, { encoding: "utf8" });
  try {
    for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
      if (line.trim() === "") {
        continue;
      }
      const event = parseLine(line);
      if (event) {
        result.events.push(event);
      } else {
        result.malformed += 1;
      }
    }
  } catch (error) {
    if (!isMissingFile(error)) {
      throw error;
    }
  }
  return result;
}

export type ItemOutcome = "upgraded" | "skipped" | "failed";

export interface Summary {
  runId: string | undefined;
  durationMs: number;
  packagesSeen: number;
  upgraded: number;
  fixedByTirion: number;
  skipped: number;
  failed: number;
  totalCostUsd: number;
  resumes: string[];
}

const OUTCOMES: Partial<Record<NightEvent["type"], ItemOutcome>> = {
  pr_opened: "upgraded",
  item_skipped: "skipped",
  item_failed: "failed",
};

function wallClockMs(events: readonly NightEvent[]): number {
  const times = events.map((event) => Date.parse(event.ts));
  return times.length === 0 ? 0 : Math.max(...times) - Math.min(...times);
}

function countOutcome(outcomes: ReadonlyMap<string, ItemOutcome>, wanted: ItemOutcome): number {
  return [...outcomes.values()].filter((outcome) => outcome === wanted).length;
}

/** Pure, single pass over the log. The last terminal event for a package wins. */
export function summarise(events: readonly NightEvent[]): Summary {
  const seen = new Set<string>();
  const fixed = new Set<string>();
  const outcomes = new Map<string, ItemOutcome>();
  const resumes: string[] = [];
  let totalCostUsd = 0;
  for (const event of events) {
    totalCostUsd += event.costUsd ?? 0;
    if (event.type === "resumed") {
      resumes.push(event.ts);
    }
    if (!("pkg" in event) || event.pkg === undefined) {
      continue;
    }
    seen.add(event.pkg);
    if (event.type === "tirion_fix_done") {
      fixed.add(event.pkg);
    }
    const outcome = OUTCOMES[event.type];
    if (outcome) {
      outcomes.set(event.pkg, outcome);
    }
  }
  const upgraded = [...outcomes].filter(([, outcome]) => outcome === "upgraded");
  return {
    runId: events[0]?.runId,
    durationMs: wallClockMs(events),
    packagesSeen: seen.size,
    upgraded: upgraded.length,
    fixedByTirion: upgraded.filter(([pkg]) => fixed.has(pkg)).length,
    skipped: countOutcome(outcomes, "skipped"),
    failed: countOutcome(outcomes, "failed"),
    totalCostUsd,
    resumes,
  };
}
