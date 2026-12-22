import type { Night } from "./nights";
import { maxGapMs } from "./charts";
import { clock, formatCost, formatDuration, nightDate, trainOnly, type Summary } from "./format";

export type NightKind = "merge train" | "janitor" | "overnight";

/** What the night was: a merge-train-only run, a Sonar janitor night (no upgrade PRs), or a full overnight run. */
export function nightKind(summary: Summary): NightKind {
  if (trainOnly(summary)) return "merge train";
  const janitor = (summary.janitor ?? []).length > 0;
  return janitor && summary.hero.prsOpened === 0 ? "janitor" : "overnight";
}

/** "2026-12-21T22:25:24Z" -> "21 Dec". */
export function shortDate(ts: string): string {
  return nightDate(ts).split(" ").slice(0, 2).join(" ");
}

/** "21 Dec · merge train · 32m". */
export function pillLabel(summary: Summary): string {
  return [shortDate(summary.night.startedAt), nightKind(summary), formatDuration(summary.night.durationMs)].join(" · ");
}

export interface NightPill {
  slug: string;
  label: string;
  current: boolean;
}

/** One switcher tab per archived night, in the order given (loadNights: newest first). */
export function nightPills(nights: readonly Night[], current: string): NightPill[] {
  return nights.map((night) => ({ slug: night.slug, label: pillLabel(night.summary), current: night.slug === current }));
}

/** "6h 15m unattended", or "running · 32m so far" while the night is still going. */
export function runLead(summary: Summary): string {
  const duration = formatDuration(summary.night.durationMs);
  return summary.night.status === "running" ? `running · ${duration} so far` : `${duration} unattended`;
}

/**
 * The crew opens PRs and never merges one (SPEC: it never merges, closes or pushes to the base branch).
 * summary.json has no merge count, so the panel states the rule instead of inventing a number.
 */
export const MERGE_RULE = "humans merge · the crew never auto-merges";

export interface FactRow {
  key: string;
  label: string;
  value: string;
  href?: string;
}

/** "21 Dec, 22:25 UTC". */
function utcStamp(ts: string): string {
  return `${shortDate(ts)}, ${clock(ts)} UTC`;
}

const plural = (count: number, one: string): string => `${count} ${count === 1 ? one : `${one}s`}`;

/** The facts panel: every value read from summary.json; a row whose data is missing is left out. */
export function factRows(summary: Summary): FactRow[] {
  const { night, hero, markers, timeline } = summary;
  const finished = night.finishedAt === undefined ? undefined : { key: "finished", label: "Finished", value: utcStamp(night.finishedAt) };
  const repo = night.targetRepo === undefined ? undefined : { key: "repo", label: "Target repo", value: night.targetRepo, href: `https://github.com/${night.targetRepo}` };
  const restarts = markers.filter((marker) => marker.kind === "resumed").length;
  const rows: Array<FactRow | undefined> = [
    { key: "started", label: "Started", value: utcStamp(night.startedAt) },
    finished,
    { key: "duration", label: "Duration", value: night.status === "running" ? `${formatDuration(night.durationMs)} so far` : formatDuration(night.durationMs) },
    repo,
    { key: "restarts", label: "Restarts", value: String(restarts) },
    timeline.length === 0 ? undefined : { key: "gap", label: "Longest gap", value: formatDuration(maxGapMs(summary)) },
    { key: "tirion", label: "Tirion calls / est. cost", value: `${plural(hero.tirionCalls, "call")} · ${formatCost(hero.costUsd)}` },
  ];
  return rows.filter((row): row is FactRow => row !== undefined);
}
