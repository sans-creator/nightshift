import type { Summary } from "../../src/agents/summary.js";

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

export function heroSentence(summary: Summary): string {
  const { hero, night } = summary;
  return [
    `While you slept: ${formatDuration(night.durationMs)}`,
    `${plural(hero.packagesChecked, "package")} checked`,
    `${plural(hero.prsOpened, "PR")} opened`,
    `${hero.fixedByTirion} fixed by Tirion`,
    `${hero.needsYou} ${hero.needsYou === 1 ? "needs" : "need"} you`,
  ].join(", ");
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

export function beforeAfterLines(summary: Summary): string[] {
  const { outdatedBefore, outdatedIfMerged } = summary.beforeAfter;
  return [`${outdatedBefore} outdated before`, `${outdatedIfMerged} if every PR is merged`];
}
