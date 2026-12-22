import type { Summary } from "../../src/agents/summary.js";

export type { Summary };
export type ItemView = Summary["items"][number];
export type TimelineEvent = Summary["timeline"][number];
export type Marker = Summary["markers"][number];

export const LANES = ["scout", "upgrader", "gatekeeper", "reporter", "system"] as const;
export type Lane = (typeof LANES)[number];

/** 2150185 -> "36m", 45000 -> "45s", 7_500_000 -> "2h 5m". */
export function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.round(totalSec / 60);
  if (totalMin < 60) return `${totalMin}m`;
  const hours = Math.floor(totalMin / 60);
  const minutes = totalMin % 60;
  return minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`;
}

export function formatCost(usd: number): string {
  return `$${usd.toFixed(2)}`;
}

function plural(count: number, one: string, many: string = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** Sonar issues the janitor fixed tonight (derived from summary.janitor; the contract is unchanged). */
export function sonarFixed(summary: Summary): number {
  return (summary.janitor ?? []).filter((row) => row.status === "fixed").length;
}

/** The headline without the duration: what was checked, opened, fixed and what needs you. */
export function headlineParts(summary: Summary): string[] {
  const train = trainOnly(summary) ? trainView(summary) : undefined;
  if (train !== undefined) return trainParts(train);
  const { hero } = summary;
  const sonar = sonarFixed(summary);
  const quiet = sonar > 0 && hero.prsOpened === 0 && hero.fixedByTirion === 0;
  return [
    `${plural(hero.packagesChecked, "package")} checked`,
    ...(quiet ? [] : [`${plural(hero.prsOpened, "PR")} opened`, `${hero.fixedByTirion} fixed by Tirion`]),
    ...(sonar > 0 ? [`${plural(sonar, "Sonar issue")} fixed by Tirion`] : []),
    `${hero.needsYou} ${hero.needsYou === 1 ? "needs" : "need"} you`,
  ];
}

/** A night that only ran the merge train (`pnpm train`): no queue, no packages checked, no janitor work. */
export function trainOnly(summary: Summary): boolean {
  const idle = summary.hero.packagesChecked === 0 && summary.items.length === 0 && (summary.janitor ?? []).length === 0;
  return idle && summary.train !== undefined;
}

function trainParts(train: TrainView): string[] {
  return [
    `${plural(train.included.length, "PR")} combined`,
    `${train.leftOut.length} left out`,
    ...(train.superseded.length > 0 ? [`${train.superseded.length} superseded`] : []),
    ...(train.heldBack.length > 0 ? [`${train.heldBack.length} held back`] : []),
  ];
}

/** "Merge 1 PR to land 31 upgrades: vulnerabilities 107 -> 23, critical 10 -> 0"; undefined unless a train PR was opened. */
export function trainHeadline(summary: Summary): string | undefined {
  const train = summary.train;
  if (train?.prUrl === undefined || train.included.length === 0) return undefined;
  const lead = `Merge 1 PR to land ${plural(train.included.length, "upgrade")}`;
  const { auditBefore: before, auditAfter: after } = train;
  if (before === undefined || after === undefined) return lead;
  return `${lead}: vulnerabilities ${before.total} -> ${after.total}, critical ${before.critical} -> ${after.critical}`;
}

/** The night on its own: "While you slept: 6h, 39 packages checked, ...". */
export function nightSentence(summary: Summary): string {
  return [`While you slept: ${formatDuration(summary.night.durationMs)}`, ...headlineParts(summary)].join(", ");
}

/** The night's headline; when a merge train PR exists, it leads. */
export function heroSentence(summary: Summary): string {
  const night = nightSentence(summary);
  const train = trainHeadline(summary);
  return train === undefined ? night : `${train}. ${night}`;
}

type TrainPackage = NonNullable<Summary["train"]>["included"][number]["packages"][number];

const packageList = (packages: readonly TrainPackage[]): string => packages.map((entry) => entry.pkg).join(", ") || "(no dependency change)";
const versionList = (packages: readonly TrainPackage[]): string => packages.map((entry) => `${entry.from ?? "(new)"} → ${entry.to ?? "(removed)"}`).join(", ") || "-";

export interface TrainView {
  headline: string | undefined;
  message: string | undefined;
  prUrl: string | undefined;
  running: boolean;
  included: Array<{ number: number; url: string; packages: string; versions: string; security: string; byTirion: boolean; note: string | undefined }>;
  /** Left out for a conflict or failing checks. */
  leftOut: TrainOutRow[];
  /** A higher bump of the same package is in another PR. */
  superseded: TrainOutRow[];
  /** Held back by the Sonar bisection. */
  heldBack: TrainOutRow[];
  /** Severity rows, before and after; empty when the audit never ran. */
  audit: Array<{ severity: string; before: string; after: string }>;
  diffs: DiffRow[];
}

export interface TrainOutRow {
  number: number;
  url: string;
  packages: string;
  reason: string;
}

export type TrainOutcome = "leftOut" | "superseded" | "heldBack";

/** summary.json keeps every PR not in the train in one list; the train's own reason wording tells them apart. */
export function outcomeOf(reason: string): TrainOutcome {
  if (reason.startsWith("superseded by #")) return "superseded";
  if (reason.startsWith("held back: ")) return "heldBack";
  return "leftOut";
}

const AUDIT_ROWS = ["critical", "high", "moderate", "low", "total"] as const;

/** The Merge train section; undefined for nights (and older summaries) without a train. */
export function trainView(summary: Summary): TrainView | undefined {
  const train = summary.train;
  if (train === undefined) return undefined;
  const { auditBefore: before, auditAfter: after } = train;
  const count = (value: number | undefined): string => (value === undefined ? "n/a" : String(value));
  const out = train.excluded.map((row): TrainOutRow => ({ number: row.number, url: row.url, packages: packageList(row.packages), reason: row.reason }));
  const outOf = (outcome: TrainOutcome): TrainOutRow[] => out.filter((row) => outcomeOf(row.reason) === outcome);
  return {
    headline: trainHeadline(summary),
    message: train.message,
    prUrl: train.prUrl,
    running: train.status === "running",
    included: train.included.map((row) => ({ number: row.number, url: row.url, packages: packageList(row.packages), versions: versionList(row.packages), security: row.severity ?? "-", byTirion: row.byTirion, note: row.note })),
    leftOut: outOf("leftOut"),
    superseded: outOf("superseded"),
    heldBack: outOf("heldBack"),
    audit: before === undefined && after === undefined ? [] : AUDIT_ROWS.map((severity) => ({ severity, before: count(before?.[severity]), after: count(after?.[severity]) })),
    diffs: diffRows(train.diffs),
  };
}

const STATUS_LABELS: Record<ItemView["status"], string> = {
  pending: "Not started",
  in_progress: "In progress",
  pr_opened: "PR opened",
  skipped: "Skipped",
  failed: "Failed",
};

/** Text and a glyph, so status never relies on colour alone. */
export function statusLabel(item: ItemView): { glyph: string; text: string } {
  if (item.rolledBack && item.status === "skipped") return { glyph: "↩", text: "Rolled back" };
  const glyphs: Record<ItemView["status"], string> = { pending: "…", in_progress: "…", pr_opened: "✓", skipped: "–", failed: "✕" };
  return { glyph: glyphs[item.status], text: STATUS_LABELS[item.status] };
}

export function needsYouItems(items: readonly ItemView[]): ItemView[] {
  return items.filter((item) => item.needsYou);
}

const STATUS_ORDER: Record<ItemView["status"], number> = { pr_opened: 0, failed: 1, skipped: 2, in_progress: 3, pending: 4 };

/** PRs first, then trouble, then quiet skips; ties by name. */
export function sortItems(items: readonly ItemView[]): ItemView[] {
  return [...items].sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || a.pkg.localeCompare(b.pkg));
}

export function shortPr(url: string): string {
  const match = /\/pull\/(\d+)/.exec(url);
  return match ? `PR #${match[1]}` : url;
}

export function formatMetric(metric: string, value: number | undefined): string {
  if (value === undefined) return "n/a";
  return metric === "coverage" ? `${value}%` : String(value);
}

export interface DiffRow {
  metric: string;
  before: string;
  after: string;
  regressed: boolean;
}

export function diffRows(diffs: readonly { metric: string; baseline?: number | undefined; candidate?: number | undefined; regressed: boolean }[]): DiffRow[] {
  return diffs.map((diff) => ({
    metric: diff.metric.replaceAll("_", " "),
    before: formatMetric(diff.metric, diff.baseline),
    after: formatMetric(diff.metric, diff.candidate),
    regressed: diff.regressed,
  }));
}

export function sonarBadge(sonar: NonNullable<ItemView["sonar"]>): string {
  return sonar.verdict === "accepted" ? "✓ Sonar accepted" : "✕ Sonar rejected";
}

export function groupByLane(events: readonly TimelineEvent[]): Record<Lane, TimelineEvent[]> {
  const lanes = Object.fromEntries(LANES.map((lane) => [lane, [] as TimelineEvent[]])) as Record<Lane, TimelineEvent[]>;
  for (const event of events) lanes[event.lane].push(event);
  return lanes;
}

/** Position of a timestamp on the night, as a percentage (0-100). */
export function positionPct(ts: string, startTs: string, endTs: string): number {
  const start = Date.parse(startTs);
  const span = Date.parse(endTs) - start;
  if (span <= 0) return 0;
  return Math.min(100, Math.max(0, ((Date.parse(ts) - start) / span) * 100));
}

export function clock(ts: string): string {
  return ts.slice(11, 16);
}

export function nightBounds(summary: Summary): { start: string; end: string } {
  const start = summary.night.startedAt;
  const end = summary.night.finishedAt ?? summary.timeline.at(-1)?.ts ?? start;
  return { start, end };
}

export const NIGHTSHIFT_REPO = "https://github.com/sans-creator/nightshift";

export function repoUrl(slug: string | undefined): string | undefined {
  return slug === undefined ? undefined : `https://github.com/${slug}`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-12-18T09:34:00Z" -> "18 Dec 2026". */
export function nightDate(ts: string): string {
  const [year, month, day] = ts.slice(0, 10).split("-");
  return `${Number(day)} ${MONTHS[Number(month) - 1] ?? "?"} ${year}`;
}

export function subtitle(summary: Summary): string {
  const repo = summary.night.targetRepo;
  return ["Morning report", ...(repo === undefined ? [] : [repo]), `night of ${nightDate(summary.night.startedAt)}`].join(" · ");
}

export function heroTiles(summary: Summary): Array<{ label: string; value: string }> {
  const { hero, night } = summary;
  return [
    { label: "checked", value: String(hero.packagesChecked) },
    { label: "PRs opened", value: String(hero.prsOpened) },
    { label: "fixed by Tirion", value: String(hero.fixedByTirion) },
    { label: "Sonar issues fixed", value: String(sonarFixed(summary)) },
    { label: "needs you", value: String(hero.needsYou) },
    ...(summary.security === undefined ? [] : [{ label: "Security", value: String(summary.security.resolved + summary.security.mayResolve) }]),
    { label: "duration", value: formatDuration(night.durationMs) },
  ];
}

export interface SecurityView {
  resolved: number;
  mayResolve: number;
  highest: string | undefined;
  waiting: NonNullable<Summary["security"]>["waiting"];
}

/** The Security card and section data; undefined for summaries written before advisories were tracked. */
export function securityView(summary: Summary): SecurityView | undefined {
  const security = summary.security;
  return security === undefined ? undefined : { resolved: security.resolved, mayResolve: security.mayResolve, highest: security.highest, waiting: security.waiting };
}

export function costLine(summary: Summary): string {
  const { costUsd, tirionCalls } = summary.hero;
  return `est. model cost ${formatCost(costUsd)} · ${plural(tirionCalls, "Tirion call")}`;
}

const WAITING = "PR already open: ";

export interface WaitingRow {
  pkg: string;
  from: string;
  to: string;
  bump: string;
  url: string;
}

export function waitingRows(items: readonly ItemView[]): WaitingRow[] {
  return items
    .filter((item) => item.reason?.startsWith(WAITING) === true)
    .map((item) => ({ pkg: item.pkg, from: item.from, to: item.to, bump: item.bump, url: (item.reason as string).slice(WAITING.length).trim() }));
}

export interface Sections {
  needs: ItemView[];
  opened: ItemView[];
  waiting: WaitingRow[];
  other: ItemView[];
}

/** Needs you, opened tonight, already waiting, and the rest, each item in exactly one place. */
export function sections(items: readonly ItemView[]): Sections {
  const waitingPkgs = new Set(waitingRows(items).map((row) => row.pkg));
  const needs = sortItems(items.filter((item) => item.needsYou));
  const rest = items.filter((item) => !item.needsYou && !waitingPkgs.has(item.pkg));
  return {
    needs,
    opened: sortItems(rest.filter((item) => item.status === "pr_opened")),
    waiting: waitingRows(items.filter((item) => !item.needsYou)),
    other: sortItems(rest.filter((item) => item.status !== "pr_opened")),
  };
}

/** The needs-you section's count: items that need a decision plus blockers. */
export function needsYouCount(summary: Summary): number {
  return sections(summary.items).needs.length + (summary.blockers ?? []).length;
}

/** "Sonar: no regression" or "Sonar: bugs 0 -> 1"; undefined when Sonar did not run. */
export function sonarGlance(item: ItemView): { glyph: string; text: string } | undefined {
  if (item.sonar === undefined) return undefined;
  const bad = item.sonar.diffs.filter((diff) => diff.regressed);
  if (bad.length === 0) {
    return item.sonar.verdict === "accepted" ? { glyph: "✓", text: "Sonar: no regression" } : { glyph: "✕", text: "Sonar: rejected" };
  }
  const list = bad.map((diff) => `${diff.metric.replaceAll("_", " ")} ${formatMetric(diff.metric, diff.baseline)} -> ${formatMetric(diff.metric, diff.candidate)}`);
  return { glyph: "✕", text: `Sonar: ${list.join(", ")}` };
}

export function ratingLetter(value: number): string {
  return "ABCDE"[Math.round(value) - 1] ?? String(value);
}

export interface Bar {
  label: string;
  value: number;
  pct: number;
}

export function beforeAfterBars(summary: Summary): Bar[] {
  const { outdatedBefore, outdatedIfMerged } = summary.beforeAfter;
  const max = Math.max(outdatedBefore, outdatedIfMerged, 1);
  return [
    { label: "outdated now", value: outdatedBefore, pct: (outdatedBefore / max) * 100 },
    { label: "if you merge", value: outdatedIfMerged, pct: (outdatedIfMerged / max) * 100 },
  ];
}

export function beforeAfterHeadline(summary: Summary): string {
  const { outdatedBefore, outdatedIfMerged } = summary.beforeAfter;
  return `${outdatedBefore} outdated → ${outdatedIfMerged} if you merge`;
}

const RATINGS = ["reliability_rating", "security_rating", "sqale_rating"] as const;

/** Baseline ratings on main; an empty list means the row must be omitted. */
export function baselineRatings(summary: Summary): Array<{ label: string; letter: string }> {
  const baseline = summary.beforeAfter.sonarBaseline;
  return RATINGS.flatMap((metric) => {
    const value = baseline[metric];
    return value === undefined ? [] : [{ label: metric.replace("_rating", "").replace("sqale", "maintainability"), letter: ratingLetter(value) }];
  });
}

/** The Tirion review line of a card; undefined when no review was recorded. */
export function reviewLine(item: ItemView): { glyph: string; text: string } | undefined {
  const review = item.review;
  if (review === undefined) return undefined;
  if (review.outcome === "skipped") return { glyph: "–", text: review.note };
  const lead = review.outcome === "changed" ? "Tirion review: made a source change." : "Tirion review: nothing to change.";
  return { glyph: review.outcome === "changed" ? "◆" : "✓", text: `${lead} ${review.note}`.trim() };
}

/** The behaviour change declared on a `BEHAVIOUR CHANGE:` line (same rule as the PR body); undefined for none. */
export function declaredBehaviourChange(note: string): string | undefined {
  for (const raw of note.split("\n")) {
    const line = raw.trim().replaceAll("*", "").replaceAll("`", "").toLowerCase();
    if (line.startsWith("behaviour change:") || line.startsWith("behavior change:")) {
      const value = raw.slice(raw.indexOf(":") + 1).replaceAll("*", "").replaceAll("`", "").trim();
      return value === "" || value.toLowerCase().startsWith("none") ? undefined : value;
    }
  }
  return undefined;
}

export interface JanitorRow {
  title: string;
  rule: string;
  file: string;
  status: "fixed" | "failed";
  glyph: string;
  prUrl: string | undefined;
  issues: Array<{ key: string; url: string }>;
  note: string | undefined;
  /** What a person must review when the fix changes runtime behaviour (the PR is labelled needs-human). */
  needsHuman: string | undefined;
}

/** Sonar issues fixed tonight first, then the ones Tirion gave up on, each with its links and note. */
export function janitorRows(summary: Summary): JanitorRow[] {
  const rows = (summary.janitor ?? []).map((entry): JanitorRow => ({
    title: `${entry.ruleName ?? entry.rule} in ${entry.file}`,
    rule: entry.rule,
    file: entry.file,
    status: entry.status,
    glyph: entry.status === "fixed" ? "✓" : "✕",
    prUrl: entry.prUrl,
    issues: entry.issues.filter((issue) => issue.url !== ""),
    note: entry.status === "fixed" ? entry.explanation : entry.reason,
    needsHuman: entry.status === "fixed" && entry.explanation !== undefined ? declaredBehaviourChange(entry.explanation) : undefined,
  }));
  return [...rows.filter((row) => row.status === "fixed"), ...rows.filter((row) => row.status === "failed")];
}
