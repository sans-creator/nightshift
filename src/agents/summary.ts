import { z } from "zod";
import { SEVERITY_RANK, highestSeverity, securitySchema, severitySchema, type Severity } from "../state/security.js";
import { metricDiffSchema, type NightEvent } from "../state/events.js";
import type { Item, RunState } from "../state/state.js";
import { auditCountsSchema, trainPackageSchema } from "../state/train.js";
import { conflictingPackages, tidyInstallReason } from "../tools/peer.js";
import { issueUrl } from "../tools/sonar.js";
import { oneLineSummary } from "./pr-body.js";

const lane = z.enum(["scout", "upgrader", "gatekeeper", "reporter", "system"]);
const diff = metricDiffSchema;

const itemSummary = z.object({
  pkg: z.string(),
  from: z.string(),
  to: z.string(),
  bump: z.enum(["patch", "minor", "major"]),
  status: z.enum(["pending", "in_progress", "pr_opened", "skipped", "failed"]),
  reason: z.string().optional(),
  prUrl: z.string().optional(),
  branch: z.string().optional(),
  needsYou: z.boolean(),
  fixedByTirion: z.boolean(),
  /** The Tirion review of an upgrade that passed without a repair. */
  review: z.object({ outcome: z.enum(["changed", "no-change", "skipped"]), note: z.string() }).optional(),
  /** What a human should decide; present exactly when needsYou. */
  decision: z.string().optional(),
  /** First failing line of the first failed check, when one failed. */
  firstFailure: z.string().optional(),
  rolledBack: z.boolean(),
  tirion: z
    .object({
      sessionId: z.string().optional(),
      attempts: z.number(),
      durationMs: z.number(),
      costUsd: z.number(),
      summary: z.string().max(300),
      testsTouched: z.array(z.string()),
    })
    .optional(),
  sonar: z
    .object({
      verdict: z.enum(["accepted", "rejected"]),
      diffs: z.array(diff),
      feedbackIssues: z.array(z.string()),
    })
    .optional(),
  /** Advisories the target version resolves; absent in older summaries. */
  security: securitySchema.optional(),
  replacedBy: z.object({ kind: z.enum(["replaced", "removed"]), with: z.string().optional() }).optional(),
});

const trainRow = z.object({
  number: z.number(),
  title: z.string(),
  url: z.string(),
  packages: z.array(trainPackageSchema),
  severity: severitySchema.optional(),
  bump: z.enum(["patch", "minor", "major"]).optional(),
});

/** The merge train: one PR combining the night's PRs, what it left out and why, the audit before and after. */
const trainSummary = z.object({
  status: z.enum(["running", "done"]),
  branch: z.string().optional(),
  prUrl: z.string().optional(),
  message: z.string().optional(),
  included: z.array(trainRow.extend({ byTirion: z.boolean(), note: z.string().optional() })),
  excluded: z.array(trainRow.extend({ reason: z.string() })),
  auditBefore: auditCountsSchema.optional(),
  auditAfter: auditCountsSchema.optional(),
  diffs: z.array(diff),
});

export const summarySchema = z.object({
  night: z.object({
    runId: z.string(),
    targetRepo: z.string().optional(),
    instanceId: z.string().optional(),
    startedAt: z.string(),
    finishedAt: z.string().optional(),
    durationMs: z.number(),
    status: z.enum(["running", "finished"]),
  }),
  hero: z.object({
    packagesChecked: z.number(),
    prsOpened: z.number(),
    fixedByTirion: z.number(),
    rolledBack: z.number(),
    skipped: z.number(),
    needsYou: z.number(),
    tirionCalls: z.number(),
    costUsd: z.number(),
  }),
  items: z.array(itemSummary),
  /** Advisories resolved by opened PRs and advisory-carrying packages that wait; absent when nothing had advisories. */
  security: z
    .object({
      resolved: z.number(),
      mayResolve: z.number(),
      highest: severitySchema.optional(),
      waiting: z.array(z.object({ pkg: z.string(), severity: severitySchema, count: z.number(), state: z.enum(["open-pr", "needs-you"]), prUrl: z.string().optional() })),
    })
    .optional(),
  /** Things that stopped the night before any package: shown first under "Needs you". */
  blockers: z.array(z.object({ kind: z.literal("baseline_failed"), title: z.string(), reason: z.string(), decision: z.string() })).optional(),
  /** Sonar issues the janitor fixed (or gave up on) tonight. */
  janitor: z
    .array(
      z.object({
        rule: z.string(),
        ruleName: z.string().optional(),
        file: z.string(),
        status: z.enum(["fixed", "failed"]),
        issues: z.array(z.object({ key: z.string(), url: z.string() })),
        prUrl: z.string().optional(),
        explanation: z.string().optional(),
        reason: z.string().optional(),
      }),
    )
    .optional(),
  /** Absent in older summaries and on nights without a train. */
  train: trainSummary.optional(),
  timeline: z.array(
    z.object({ ts: z.string(), lane, type: z.string(), pkg: z.string().optional(), label: z.string() }),
  ),
  markers: z.array(
    z.object({ ts: z.string(), kind: z.enum(["resumed", "orphan_killed", "gap"]), label: z.string(), durationMs: z.number().optional() }),
  ),
  beforeAfter: z.object({
    outdatedBefore: z.number(),
    outdatedIfMerged: z.number(),
    sonarBaseline: z.record(z.string(), z.number()),
  }),
});

export type Summary = z.infer<typeof summarySchema>;
export type ItemSummary = z.infer<typeof itemSummary>;

const DEFAULT_HEARTBEAT_SEC = 300;
const SUMMARY_MAX = 300;

/** Events of the latest instance: everything from the last job_started of the latest run. */
export function latestInstance(events: readonly NightEvent[]): NightEvent[] {
  const runId = events.at(-1)?.runId;
  const ofRun = events.filter((event) => event.runId === runId);
  const start = ofRun.map((event) => event.type).lastIndexOf("job_started");
  return start < 0 ? ofRun : ofRun.slice(start);
}

type OfType<T extends NightEvent["type"]> = Extract<NightEvent, { type: T }>;

function pkgOf(event: NightEvent): string | undefined {
  return "pkg" in event ? event.pkg : undefined;
}

/** Events of one queue item: patrol may queue a newer version of the same package. */
function forPkg(events: readonly NightEvent[], pkg: string, to?: string): NightEvent[] {
  return events.filter((event) => pkgOf(event) === pkg && (to === undefined || !("to" in event) || event.to === to));
}

function last<T extends NightEvent["type"]>(events: readonly NightEvent[], type: T): OfType<T> | undefined {
  return events.filter((event): event is OfType<T> => event.type === type).at(-1);
}

function all<T extends NightEvent["type"]>(events: readonly NightEvent[], type: T): OfType<T>[] {
  return events.filter((event): event is OfType<T> => event.type === type);
}

const sum = (values: readonly (number | undefined)[]): number => values.reduce<number>((total, value) => total + (value ?? 0), 0);

function tirionOf(item: Item, events: readonly NightEvent[], reason: string | undefined): ItemSummary["tirion"] {
  const fixes = all(events, "tirion_fix_done");
  const feedback = all(events, "sonar_feedback_done");
  const reviews = all(events, "tirion_review_done");
  if (item.tirionSessionId === undefined && fixes.length === 0 && item.tirionCallsUsed === 0) {
    return undefined;
  }
  const touched = /^Tirion modified tests: (.+)$/m.exec(reason ?? "")?.[1];
  const entries = [
    ...[...fixes, ...feedback].map((event) => ({ ts: event.ts, text: event.message ?? "", durationMs: event.durationMs, costUsd: event.costUsd })),
    ...reviews.map((event) => ({ ts: event.ts, text: event.note, durationMs: event.durationMs, costUsd: event.costUsd })),
  ].sort((a, b) => a.ts.localeCompare(b.ts));
  const summary = oneLineSummary(entries.at(-1)?.text ?? "").slice(0, SUMMARY_MAX);
  return {
    ...(item.tirionSessionId === undefined ? {} : { sessionId: item.tirionSessionId }),
    attempts: item.tirionCallsUsed,
    durationMs: sum(entries.map((entry) => entry.durationMs)),
    costUsd: sum(entries.map((entry) => entry.costUsd)),
    summary,
    testsTouched: touched === undefined ? [] : touched.split(", "),
  };
}

function sonarOf(events: readonly NightEvent[]): ItemSummary["sonar"] {
  const passed = last(events, "sonar_passed");
  const failed = last(events, "sonar_failed");
  const verdictEvent = [passed, failed].filter((event) => event !== undefined).sort((a, b) => a.ts.localeCompare(b.ts)).at(-1);
  if (verdictEvent === undefined) {
    return undefined;
  }
  return {
    verdict: verdictEvent.type === "sonar_passed" ? "accepted" : "rejected",
    diffs: verdictEvent.diffs ?? [],
    feedbackIssues: [...new Set(all(events, "sonar_feedback_started").flatMap((event) => event.issueKeys))],
  };
}

function replacedByOf(events: readonly NightEvent[]): ItemSummary["replacedBy"] {
  const title = last(events, "pr_opened")?.title ?? "";
  const replaced = /^chore\(deps\): replace .+? with (.+)$/.exec(title)?.[1];
  if (replaced !== undefined) {
    return { kind: "replaced", with: replaced };
  }
  return /^chore\(deps\): remove unused /.test(title) ? { kind: "removed" } : undefined;
}

const NEEDS_YOU: ReadonlyArray<{ pattern: RegExp; decision: string }> = [
  { pattern: /^Deprecated release: /, decision: "This release is deprecated or the package has been replaced. Decide whether to migrate to the suggested replacement by hand." },
  { pattern: /Peer dependency conflict/, decision: "These packages cannot be upgraded one at a time or together because of conflicting peer dependencies. Upgrade the packages they depend on first, or pin them." },
  { pattern: /^Needs you since /, decision: "Tirion already examined this upgrade on an earlier night and found nothing to change; nothing has changed since. Decide whether to upgrade by hand or skip this version." },
  { pattern: /^Tirion examined .* made no changes/, decision: "Tirion found nothing to change. Read its explanation and decide whether to upgrade by hand or skip this version." },
  { pattern: /Tirion modified tests/, decision: "Tirion tried to change tests, which is refused. Decide whether those tests are really obsolete." },
  { pattern: /^sonar: .* -> /, decision: "SonarQube found a regression the upgrade introduced. Review the metric diff and fix it by hand or skip." },
  { pattern: /budget/i, decision: "The night's Tirion budget ran out. Raise the limit or run this package again." },
  { pattern: /Tirion is unavailable/, decision: "Tirion was unavailable (rate limit or spent budget). Run this package again later." },
  { pattern: /breaks the (build|tests|lint)/, decision: "Tirion could not repair the break. Fix it by hand or hold this version back." },
];

const FAILED_DECISION = "Nightshift could not finish this package. Read the reason and retry by hand.";

function specificDecision(reason: string, pkg: string | undefined): string | undefined {
  if (reason.startsWith("Deprecated release: ")) {
    const marker = "Suggested replacement: ";
    const at = reason.indexOf(marker);
    const named = at >= 0 ? reason.slice(at + marker.length).split(" ")[0]?.replace(/\.$/, "") : undefined;
    const replaced = reason.includes(" has been replaced by ") ? reason.split(" has been replaced by ")[1]?.split(",")[0] : undefined;
    const target = named ?? replaced;
    return target === undefined || target === "" ? undefined : `Switch to ${target}.`;
  }
  if (reason.includes("Peer dependency conflict") || (reason.startsWith("Installing ") && reason.includes("from the root project"))) {
    const others = conflictingPackages(reason).filter((name) => name !== pkg);
    return others.length === 0 ? undefined : `Upgrade together with ${others.join(", ")} or drop it.`;
  }
  if (/^Tirion examined .* made no changes|^Needs you since /.test(reason)) {
    return "Read Tirion's explanation and decide whether to upgrade by hand or skip this version.";
  }
  return undefined;
}

/** What a person should decide about a skipped or failed item; undefined when nothing is needed. */
export function decisionFor(status: ItemSummary["status"], reason: string | undefined, pkg?: string): string | undefined {
  if (status === "failed" || (status === "skipped" && reason !== undefined)) {
    const specific = reason === undefined ? undefined : specificDecision(reason, pkg);
    if (specific !== undefined && (status === "failed" || NEEDS_YOU.some((entry) => entry.pattern.test(reason ?? "")))) {
      return specific;
    }
  }
  if (status === "failed") {
    return FAILED_DECISION;
  }
  if (status !== "skipped" || reason === undefined) {
    return undefined;
  }
  return NEEDS_YOU.find((entry) => entry.pattern.test(reason))?.decision;
}

/** A skipped or rolled-back item needs a human when its reason says something only a person can act on. */
export function needsYou(status: ItemSummary["status"], reason: string | undefined): boolean {
  return decisionFor(status, reason) !== undefined;
}

function errorLine(line: string): boolean {
  const at = line.indexOf("Error: ");
  return at >= 0 && line.length > at + 7 && /^\w*$/.test(line.slice(0, at));
}

const FAILURE_PICKS: ReadonlyArray<(line: string) => boolean> = [
  errorLine,
  (line) => line.startsWith("● ") && line.length > 2,
  (line) => line.startsWith("FAIL ") && line.length > 5 && !/\s/.test(line.charAt(5)),
  (line) => line.startsWith("Oops!"),
];

/** A fallback line must not be the tail of a word cut by log truncation. */
const LINE_START = /^[A-Z0-9●>$[(]/;

/**
 * The most meaningful line of the first failed check: an Error line, a jest "●" title, a
 * "FAIL <file>" line, an ESLint "Oops!" line, else the first whole line. Never mid-word.
 */
export function firstFailureLine(events: readonly NightEvent[]): string | undefined {
  const message = events.find((event) => event.type === "tests_failed")?.message;
  return message === undefined ? undefined : failureLineOf(message);
}

/** The meaningful line of one failure message or log. */
export function failureLineOf(message: string): string | undefined {
  const text = message.replace(/^\[[a-z-]+\]\s*/, "");
  const lines = text.split("\n").map((line) => line.trim());
  for (const matches of FAILURE_PICKS) {
    const found = lines.find(matches);
    if (found !== undefined) {
      return found.slice(0, 200);
    }
  }
  const line = text.split("\n").map((entry) => entry.trim()).find((entry) => LINE_START.test(entry) && !entry.startsWith("$ "));
  return line?.slice(0, 200);
}

function baselineBlocker(failed: { branch: string; reason: string }): NonNullable<Summary["blockers"]>[number] {
  return {
    kind: "baseline_failed",
    title: `${failed.branch} is red before any upgrade`,
    reason: failed.reason,
    decision: `Nothing was upgraded. Fix ${failed.branch} (or the service its tests need), then run the night again.`,
  };
}

function statusOf(item: Item): ItemSummary["status"] {
  return item.status === "done" ? "pr_opened" : item.status;
}

function itemOf(item: Item, events: readonly NightEvent[]): ItemSummary {
  const own = forPkg(events, item.pkg, item.to);
  const status = statusOf(item);
  const sonar = sonarOf(own);
  const replacedBy = replacedByOf(own);
  const tirion = tirionOf(item, own, item.reason);
  const reviewEvent = last(own, "tirion_review_done");
  const fixedByTirion = all(own, "tirion_fix_done").length > 0 || reviewEvent?.outcome === "changed";
  const decision = decisionFor(status, item.reason, item.pkg);
  const firstFailure = firstFailureLine(own);
  const rolledBack = (status === "skipped" || status === "failed") && own.some((event) => event.type === "installed");
  return {
    pkg: item.pkg,
    from: item.from,
    to: item.to,
    bump: item.bump,
    status,
    ...(item.reason === undefined ? {} : { reason: tidyInstallReason(item.reason) }),
    ...(item.prUrl === undefined ? {} : { prUrl: item.prUrl }),
    ...(item.branch === undefined ? {} : { branch: item.branch }),
    needsYou: decision !== undefined,
    fixedByTirion,
    ...(reviewEvent === undefined ? {} : { review: { outcome: reviewEvent.outcome, note: oneLineSummary(reviewEvent.note) } }),
    ...(decision === undefined ? {} : { decision }),
    ...(firstFailure === undefined ? {} : { firstFailure }),
    rolledBack,
    ...(tirion === undefined ? {} : { tirion }),
    ...(sonar === undefined ? {} : { sonar }),
    ...(replacedBy === undefined ? {} : { replacedBy }),
    ...(item.security === undefined ? {} : { security: item.security }),
  };
}

const PR_OPEN = "PR already open: ";

/** Advisories the opened PRs resolve, and advisory-carrying items that have an open PR or need a person. */
export function securityOf(items: readonly ItemSummary[]): Summary["security"] {
  const withAdvisories = items.filter((item) => item.security !== undefined);
  if (withAdvisories.length === 0) {
    return undefined;
  }
  const opened = withAdvisories.filter((item) => item.status === "pr_opened").flatMap((item) => item.security?.advisories ?? []);
  const unique = [...new Map(opened.map((a) => [a.id, a])).values()];
  const waiting: NonNullable<Summary["security"]>["waiting"] = [];
  for (const item of withAdvisories) {
    const state = item.reason?.startsWith(PR_OPEN) === true ? "open-pr" : item.needsYou ? "needs-you" : undefined;
    if (item.security !== undefined && state !== undefined && item.status !== "pr_opened") {
      waiting.push({ pkg: item.pkg, severity: item.security.severity, count: item.security.advisories.length, state, ...(state === "open-pr" && item.reason !== undefined ? { prUrl: item.reason.slice(PR_OPEN.length) } : {}) });
    }
  }
  waiting.sort((a: { severity: Severity }, b: { severity: Severity }) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]);
  const highest = highestSeverity(unique.map((a) => a.severity));
  return {
    resolved: unique.filter((a) => a.certainty === "resolved").length,
    mayResolve: unique.filter((a) => a.certainty === "may").length,
    ...(highest === undefined ? {} : { highest }),
    waiting,
  };
}

const minutes = (ms: number): string => `${Math.round(ms / 60_000)}m`;

const LABELS: { [K in NightEvent["type"]]: (event: OfType<K>) => string } = {
  job_started: () => "Night started",
  queue_built: (e) => `Queue built: ${e.message ?? `${e.count} package(s)`}`,
  item_started: (e) => `Started ${e.pkg} ${e.from} -> ${e.to}`,
  installed: (e) => `Installed ${e.pkg}@${e.to}`,
  tests_passed: (e) => `Checks passed for ${e.pkg}`,
  tests_failed: (e) => `Checks failed for ${e.pkg}`,
  tirion_fix_started: (e) => `Tirion started fixing ${e.pkg}`,
  tirion_fix_done: (e) => `Tirion finished a fix attempt on ${e.pkg}`,
  tirion_session_resumed: (e) => `Tirion session resumed for ${e.pkg}`,
  sonar_feedback_started: (e) => `Sonar findings sent to Tirion for ${e.pkg} (${e.issueKeys.length})`,
  sonar_feedback_done: (e) => `Tirion answered Sonar's findings for ${e.pkg}`,
  sonar_passed: (e) => `Sonar accepted ${e.pkg}`,
  sonar_failed: (e) => `Sonar rejected ${e.pkg}: ${e.message}`,
  pr_opened: (e) => `Opened PR for ${e.pkg}: ${e.prUrl}`,
  item_skipped: (e) => `Skipped ${e.pkg}: ${e.message}`,
  item_failed: (e) => `Failed ${e.pkg}: ${e.message}`,
  resumed: (e) => e.message,
  job_finished: () => "Night finished",
  baseline_failed: (e) => `Baseline check failed: ${e.message}`,
  heartbeat: () => "Heartbeat",
  tirion_unavailable: (e) => `Tirion unavailable: ${e.reason}`,
  package_unclassified: (e) => `${e.pkg} not classified: ${e.message}`,
  warning: (e) => `Warning: ${e.message}`,
  tirion_review_done: (e) => `Tirion reviewed ${e.pkg}: ${e.outcome}`,
  patrol_cycle_started: (e) => `Patrol cycle ${e.cycle} started`,
  patrol_cycle_done: (e) => `Patrol cycle ${e.cycle} done: ${e.message}`,
  janitor_issue_started: (e) => `Janitor started on ${e.rule} in ${e.file}`,
  janitor_issue_fixed: (e) => `Janitor fixed ${e.rule} in ${e.file}: ${e.prUrl}`,
  janitor_issue_failed: (e) => `Janitor left ${e.rule} in ${e.file}: ${e.message}`,
  orphan_killed: (e) => `Killed orphaned process ${e.pid}${e.pkg === undefined ? "" : ` (${e.pkg})`}`,
  orphan_check_skipped: (e) => `Orphan check skipped for ${e.pkg}: ${e.message}`,
  train_started: (e) => `Merge train started on ${e.branch}: ${e.count} eligible PR(s)`,
  train_item_added: (e) => `Merge train: added #${e.prNumber}${e.byTirion ? " (fixed by Tirion)" : ""}`,
  train_item_excluded: (e) => `Merge train: left out #${e.prNumber}: ${e.message}`,
  train_done: (e) => `Merge train done: ${e.included} in, ${e.excluded} out${e.prUrl === undefined ? "" : `, ${e.prUrl}`}`,
};

function labelOf(event: NightEvent): string {
  return (LABELS[event.type] as (e: NightEvent) => string)(event);
}

function markersOf(events: readonly NightEvent[], heartbeatSec: number): Summary["markers"] {
  const markers: Summary["markers"] = [];
  let previous: NightEvent | undefined;
  for (const event of events) {
    if (event.type === "resumed" || event.type === "orphan_killed") {
      markers.push({ ts: event.ts, kind: event.type, label: labelOf(event) });
    }
    // Any two consecutive events: a long silence means the machine slept or paused.
    const gap = previous === undefined ? 0 : Date.parse(event.ts) - Date.parse(previous.ts);
    if (gap > 2 * heartbeatSec * 1000) {
      markers.push({ ts: event.ts, kind: "gap", label: `machine asleep or paused for ${minutes(gap)}`, durationMs: gap });
    }
    previous = event;
  }
  return markers;
}

/** The latest outcome per rule and file: fixed (with its PR) or failed (with the reason). */
export function janitorOf(events: readonly NightEvent[]): NonNullable<Summary["janitor"]> {
  const latest = new Map<string, NonNullable<Summary["janitor"]>[number]>();
  for (const e of events) {
    if (e.type !== "janitor_issue_fixed" && e.type !== "janitor_issue_failed") continue;
    const project = e.projectKey;
    latest.set(`${e.rule}\0${e.file}`, {
      rule: e.rule,
      ...(e.ruleName === undefined ? {} : { ruleName: e.ruleName }),
      file: e.file,
      status: e.type === "janitor_issue_fixed" ? "fixed" : "failed",
      issues: e.issueKeys.map((key) => ({ key, url: project === undefined ? "" : issueUrl(project, key) })),
      ...(e.type === "janitor_issue_fixed" ? { prUrl: e.prUrl, explanation: e.message ?? "" } : { reason: e.message }),
    });
  }
  return [...latest.values()];
}

type TrainItemEvent = OfType<"train_item_added"> | OfType<"train_item_excluded">;

function trainRowOf(event: TrainItemEvent): z.infer<typeof trainRow> {
  return {
    number: event.prNumber,
    title: event.prTitle,
    url: event.prUrl,
    packages: event.packages,
    ...(event.severity === undefined ? {} : { severity: event.severity }),
    ...(event.bump === undefined ? {} : { bump: event.bump }),
  };
}

/** The latest train of the night, from its events: the last decision per PR wins. */
export function trainOf(events: readonly NightEvent[]): Summary["train"] {
  const start = events.map((event) => event.type).lastIndexOf("train_started");
  const own = events.slice(Math.max(start, 0)).filter((event) => event.type.startsWith("train_"));
  if (own.length === 0) {
    return undefined;
  }
  const decided = new Map<number, TrainItemEvent>();
  for (const event of own) {
    if (event.type === "train_item_added" || event.type === "train_item_excluded") {
      decided.set(event.prNumber, event);
    }
  }
  const rows = [...decided.values()];
  const done = last(own, "train_done");
  const included = rows.flatMap((e) => (e.type === "train_item_added" ? [{ ...trainRowOf(e), byTirion: e.byTirion, ...(e.note === undefined ? {} : { note: oneLineSummary(e.note) }) }] : []));
  const excluded = rows.flatMap((e) => (e.type === "train_item_excluded" ? [{ ...trainRowOf(e), reason: e.message }] : []));
  const branch = done?.branch ?? last(own, "train_started")?.branch;
  return {
    status: done === undefined ? "running" : "done",
    ...(branch === undefined ? {} : { branch }),
    ...(done?.prUrl === undefined ? {} : { prUrl: done.prUrl }),
    ...(done === undefined ? {} : { message: done.message }),
    included,
    excluded,
    ...(done?.auditBefore === undefined ? {} : { auditBefore: done.auditBefore }),
    ...(done?.auditAfter === undefined ? {} : { auditAfter: done.auditAfter }),
    diffs: done?.diffs ?? [],
  };
}

/** The merge train's Tirion calls: one per PR whose decision carries a cost, once per train however often it was re-reported. */
export function trainTirionCalls(events: readonly NightEvent[]): number {
  const asked = new Set<string>();
  let train = 0;
  for (const event of events) {
    if (event.type === "train_started") {
      train += 1;
    } else if ((event.type === "train_item_added" || event.type === "train_item_excluded") && event.costUsd !== undefined) {
      asked.add(`${train}:${event.prNumber}`);
    }
  }
  return asked.size;
}

function outdatedOf(events: readonly NightEvent[], fallback: number): number {
  const message = last(events, "queue_built")?.message;
  const found = message === undefined ? undefined : countBefore(message, " outdated");
  return found === undefined ? fallback : Number(found);
}

/** The run of digits directly before the first occurrence of `marker`, if any. */
function countBefore(text: string, marker: string): string | undefined {
  let from = 0;
  for (;;) {
    const at = text.indexOf(marker, from);
    if (at < 0) return undefined;
    let start = at;
    while (start > 0 && text.charCodeAt(start - 1) >= 48 && text.charCodeAt(start - 1) <= 57) start -= 1;
    if (start < at) return text.slice(start, at);
    from = at + 1;
  }
}

export interface SummaryOptions {
  /** owner/name of the target repository. */
  targetRepo?: string;
  heartbeatIntervalSec?: number;
}

/** Pure: the morning report's whole data contract, from the event log and the saved state. */
export function buildSummary(allEvents: readonly NightEvent[], state: RunState, options: SummaryOptions = {}): Summary {
  const events = latestInstance(allEvents.filter((event) => event.runId === state.runId));
  const items = state.items.map((item) => itemOf(item, events));
  const finished = last(events, "job_finished");
  const startedAt = events[0]?.ts ?? state.startedAt;
  const endedAt = finished?.ts ?? events.at(-1)?.ts ?? startedAt;
  const janitor = janitorOf(events);
  const blockers = state.baselineFailed === undefined ? [] : [baselineBlocker(state.baselineFailed)];
  const prs = items.filter((item) => item.status === "pr_opened");
  const alreadyOpen = items.filter((item) => item.reason?.startsWith("PR already open") === true);
  const outdatedBefore = outdatedOf(events, items.length);
  const security = securityOf(items);
  const train = trainOf(events);
  const baseline: Record<string, number> = {};
  for (const diffs of items.map((item) => item.sonar?.diffs ?? [])) {
    for (const entry of diffs) {
      if (entry.baseline !== undefined) baseline[entry.metric] = entry.baseline;
    }
  }
  const summary: Summary = {
    night: {
      runId: state.runId,
      ...(options.targetRepo === undefined ? {} : { targetRepo: options.targetRepo }),
      ...(state.instanceId === undefined ? {} : { instanceId: state.instanceId }),
      startedAt,
      ...(finished === undefined ? {} : { finishedAt: finished.ts }),
      durationMs: Date.parse(endedAt) - Date.parse(startedAt),
      status: state.status,
    },
    hero: {
      packagesChecked: outdatedBefore,
      prsOpened: prs.length,
      fixedByTirion: prs.filter((item) => item.fixedByTirion).length,
      rolledBack: items.filter((item) => item.rolledBack).length,
      skipped: items.filter((item) => item.status === "skipped" && !item.rolledBack).length,
      needsYou: items.filter((item) => item.needsYou).length + blockers.length,
      tirionCalls: sum(state.items.map((item) => item.tirionCallsUsed)) + (state.janitor?.calls ?? 0) + trainTirionCalls(events),
      costUsd: sum(events.map((event) => event.costUsd)),
    },
    items,
    ...(security === undefined ? {} : { security }),
    ...(blockers.length === 0 ? {} : { blockers }),
    ...(janitor.length === 0 ? {} : { janitor }),
    ...(train === undefined ? {} : { train }),
    timeline: events.map((event) => ({
      ts: event.ts,
      lane: event.agent,
      type: event.type,
      ...(pkgOf(event) === undefined ? {} : { pkg: pkgOf(event) as string }),
      label: labelOf(event),
    })),
    markers: markersOf(events, options.heartbeatIntervalSec ?? DEFAULT_HEARTBEAT_SEC),
    beforeAfter: {
      outdatedBefore,
      outdatedIfMerged: Math.max(0, outdatedBefore - prs.length - alreadyOpen.length),
      sonarBaseline: baseline,
    },
  };
  return summarySchema.parse(summary);
}
