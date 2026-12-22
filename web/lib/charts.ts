import type { ItemView, Marker, Summary, TimelineEvent } from "./format";
import { NIGHTSHIFT_REPO, clock, formatCost, formatDuration, headlineParts, janitorRows, nightBounds, nightDate, sections, securityView, sonarFixed, trainView } from "./format";
import { eventKind, layoutTimeline, markerLabel, type Band, type Kind } from "./timeline";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
export const BUCKET_MS = 10 * MINUTE;

function plural(count: number, one: string, many: string = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

const round2 = (value: number): number => Math.round(value * 100) / 100;

function hhmm(ms: number): string {
  return new Date(ms).toISOString().slice(11, 16);
}

export function isHeartbeat(event: TimelineEvent): boolean {
  return event.type === "heartbeat";
}

/** Display lanes: janitor and patrol events live in the summary's system lane but get a lane of their own. */
export const CHART_LANES = ["scout", "upgrader", "gatekeeper", "patrol", "reporter", "system"] as const;
export type ChartLane = (typeof CHART_LANES)[number];

export function chartLane(event: TimelineEvent): ChartLane {
  if (event.lane === "system" && /^(janitor_|patrol_)/.test(event.type)) return "patrol";
  return event.lane;
}

export interface ChartDot {
  id: number;
  /** 0-100 along the night (sleep gaps collapsed). */
  x: number;
  lane: number;
  laneName: ChartLane;
  kind: Kind;
  time: string;
  label: string;
}

export interface TimelineChart {
  lanes: readonly ChartLane[];
  dots: ChartDot[];
  heartbeats: number[];
  bands: Band[];
  markers: Array<{ x: number; label: string; kind: Marker["kind"] }>;
  ticks: Array<{ x: number; label: string }>;
}

/** Serializable timeline data: one dot per event (heartbeats as faint ticks), crash and resume markers, axis ticks. */
export function timelineChart(summary: Summary): TimelineChart {
  const { start, end } = nightBounds(summary);
  const layout = layoutTimeline(start, end, summary.markers);
  const events = summary.timeline.filter((event) => !isHeartbeat(event)).sort((a, b) => a.ts.localeCompare(b.ts));
  return {
    lanes: CHART_LANES,
    dots: events.map((event, id) => {
      const laneName = chartLane(event);
      return { id, x: round2(layout.position(event.ts)), lane: CHART_LANES.indexOf(laneName), laneName, kind: eventKind(event.type), time: clock(event.ts), label: event.label };
    }),
    heartbeats: summary.timeline.filter(isHeartbeat).map((event) => round2(layout.position(event.ts))),
    bands: layout.bands.map((band) => ({ ...band, left: round2(band.left) })),
    markers: summary.markers.filter((marker) => marker.kind !== "gap").map((marker) => ({ x: round2(layout.position(marker.ts)), label: markerLabel(marker), kind: marker.kind })),
    ticks: layout.ticks.map((tick) => ({ x: round2(tick.pct), label: tick.label })),
  };
}

export type Level = 0 | 1 | 2 | 3 | 4;

/** GitHub-style intensity: 0 for none, then quarters of the busiest bucket. */
export function activityLevel(count: number, max: number): Level {
  if (count <= 0 || max <= 0) return 0;
  return Math.min(4, Math.ceil((count / max) * 4)) as Level;
}

export interface Bucket {
  /** Bucket start, epoch ms, aligned to the clock (17:00, 17:10, ...). */
  start: number;
  label: string;
  count: number;
  level: Level;
  /** Hour column, counted from the night's first hour. */
  col: number;
  /** Ten-minute row within the hour (0-5). */
  row: number;
}

/** Events (heartbeats excluded) per clock-aligned 10-minute bucket, from the night's start to its end. */
export function activityBuckets(summary: Summary): Bucket[] {
  const { start, end } = nightBounds(summary);
  const first = Math.floor(Date.parse(start) / BUCKET_MS);
  const last = Math.max(first, Math.floor(Date.parse(end) / BUCKET_MS));
  if (!Number.isFinite(first) || !Number.isFinite(last)) return [];
  const counts = new Map<number, number>();
  for (const event of summary.timeline) {
    const key = Math.floor(Date.parse(event.ts) / BUCKET_MS);
    if (!isHeartbeat(event) && key >= first && key <= last) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const max = Math.max(0, ...counts.values());
  const hour0 = Math.floor((first * BUCKET_MS) / HOUR) * HOUR;
  const buckets: Bucket[] = [];
  for (let key = first; key <= last; key += 1) {
    const at = key * BUCKET_MS;
    const count = counts.get(key) ?? 0;
    buckets.push({ start: at, label: `${hhmm(at)}–${hhmm(at + BUCKET_MS)}`, count, level: activityLevel(count, max), col: Math.floor((at - hour0) / HOUR), row: new Date(at).getUTCMinutes() / 10 });
  }
  return buckets;
}

/** One label per hour column ("17:00"), or per `every` columns when labels would not fit. */
export function heatmapColumns(buckets: readonly Bucket[], every = 1): Array<{ col: number; label: string }> {
  const columns = new Map<number, string>();
  for (const bucket of buckets) {
    if (!columns.has(bucket.col)) columns.set(bucket.col, `${hhmm(bucket.start).slice(0, 2)}:00`);
  }
  const step = Math.max(1, Math.floor(every));
  return [...columns].filter(([col]) => col % step === 0).map(([col, label]) => ({ col, label }));
}

/** How many columns one axis label needs, so labels `labelWidth` wide never overlap at `pitch` per column. */
export function labelStride(pitch: number, labelWidth: number): number {
  return pitch <= 0 ? 1 : Math.max(1, Math.ceil(labelWidth / pitch));
}

/** The heatmap's text alternative. */
export function activitySummary(buckets: readonly Bucket[]): string {
  const total = buckets.reduce((sum, bucket) => sum + bucket.count, 0);
  const busiest = buckets.reduce<Bucket | undefined>((best, bucket) => (bucket.count > (best?.count ?? 0) ? bucket : best), undefined);
  const lead = `${plural(total, "event")} across ${plural(buckets.length, "ten-minute window")}`;
  return busiest === undefined ? `${lead}.` : `${lead}; busiest ${busiest.label} UTC with ${plural(busiest.count, "event")}.`;
}

/** Longest silence between consecutive timeline entries (heartbeats included) and the night's end. */
export function maxGapMs(summary: Summary): number {
  const { start, end } = nightBounds(summary);
  const times = [start, ...summary.timeline.map((event) => event.ts), end].map((ts) => Date.parse(ts)).filter(Number.isFinite).sort((a, b) => a - b);
  let gap = 0;
  for (let index = 1; index < times.length; index += 1) gap = Math.max(gap, (times[index] ?? 0) - (times[index - 1] ?? 0));
  return gap;
}

/** "6h 15m unattended · 0 restarts · max gap 5m". */
export function statusPill(summary: Summary): string {
  const restarts = summary.markers.filter((marker) => marker.kind === "resumed").length;
  const duration = formatDuration(summary.night.durationMs);
  const lead = summary.night.status === "running" ? `running · ${duration} so far` : `${duration} unattended`;
  return `${lead} · ${plural(restarts, "restart")} · max gap ${formatDuration(maxGapMs(summary))}`;
}

export interface Tile {
  key: string;
  label: string;
  value: string;
  context: string;
  /** How the tile reads when its zero is folded into the quiet line; defaults to "<value> <label>". */
  quiet?: string;
}

function securityTile(summary: Summary): Tile[] {
  const security = summary.security;
  if (security === undefined) return [];
  const more = security.mayResolve > 0 ? `${security.mayResolve} more may resolve` : "by the PRs opened tonight";
  return [{ key: "advisories", label: "advisories resolved", value: String(security.resolved), context: security.highest === undefined ? more : `${more} · highest ${security.highest}` }];
}

/** The bento grid: big numbers, each with one line of context, all from summary.json. */
export function bentoTiles(summary: Summary): Tile[] {
  const { hero, night, beforeAfter } = summary;
  const { waiting } = sections(summary.items);
  const { start, end } = nightBounds(summary);
  const janitor = summary.janitor ?? [];
  return [
    { key: "checked", label: "packages checked", value: String(hero.packagesChecked), context: `${beforeAfter.outdatedBefore} outdated → ${beforeAfter.outdatedIfMerged} if you merge` },
    {
      key: "prs", label: "PRs opened", value: String(hero.prsOpened), context: `${waiting.length} already open · ${hero.needsYou} ${hero.needsYou === 1 ? "needs" : "need"} you`,
      quiet: `0 PRs opened${waiting.length > 0 ? ` (${waiting.length} already open)` : ""}`,
    },
    {
      key: "tirion", label: "Tirion fixes", value: String(hero.fixedByTirion), context: `broken upgrades repaired · ${hero.rolledBack} rolled back`,
      quiet: `0 Tirion fixes of broken upgrades${hero.rolledBack > 0 ? ` (${hero.rolledBack} rolled back)` : ""}`,
    },
    {
      key: "sonar", label: "Sonar issues fixed", value: String(sonarFixed(summary)), context: janitor.length === 0 ? "no janitor work tonight" : `${plural(janitor.length, "issue")} attempted by the janitor`,
      quiet: janitor.length === 0 ? "no janitor work" : `0 of ${plural(janitor.length, "Sonar issue")} fixed`,
    },
    ...securityTile(summary),
    { key: "duration", label: "duration", value: formatDuration(night.durationMs), context: `${clock(start)}–${clock(end)} UTC` },
    { key: "cost", label: "Tirion cost", value: formatCost(hero.costUsd), context: `est. model cost · ${plural(hero.tirionCalls, "call")}` },
  ];
}

/** A tile whose number is zero ("0", "$0.00"): shown muted and small, never as a hero number. */
export function isQuiet(tile: Tile): boolean {
  return /^\$?0(\.0+)?$/.test(tile.value);
}

/** The tiles worth a full card, and the zero tiles folded into one quiet line ("" when there are none). */
export function foldTiles(tiles: readonly Tile[]): { tiles: Tile[]; quiet: string } {
  return {
    tiles: tiles.filter((tile) => !isQuiet(tile)),
    quiet: tiles.filter(isQuiet).map((tile) => tile.quiet ?? `${tile.value} ${tile.label}`).join(" · "),
  };
}

const FEATURE_ORDER = ["prs", "tirion", "checked", "sonar", "advisories", "duration", "cost"];

/** Tiles shown double-width, so a four-column bento grid has no holes (cells = tiles + features, a multiple of 4); never a quiet tile. */
export function featureKeys(tiles: readonly Tile[]): Set<string> {
  const wanted = (4 - (tiles.length % 4)) % 4;
  return new Set(FEATURE_ORDER.filter((key) => tiles.some((tile) => tile.key === key && !isQuiet(tile))).slice(0, wanted));
}

export type OutcomeKey = "opened" | "fixed" | "needs" | "waiting" | "skipped";

export const OUTCOMES: ReadonlyArray<{ key: OutcomeKey; label: string }> = [
  { key: "opened", label: "PR opened" },
  { key: "fixed", label: "Fixed by Tirion" },
  { key: "needs", label: "Needs you" },
  { key: "waiting", label: "PR already open" },
  { key: "skipped", label: "Skipped" },
];

/** Every item in exactly one outcome, using the same split as the report's sections. */
export function outcomeCounts(items: readonly ItemView[]): Record<OutcomeKey, number> {
  const { needs, opened, waiting, other } = sections(items);
  const fixed = opened.filter((item) => item.fixedByTirion).length;
  return { opened: opened.length - fixed, fixed, needs: needs.length, waiting: waiting.length, skipped: other.length };
}

export interface Segment {
  key: OutcomeKey;
  label: string;
  count: number;
  /** Share of the total, 0-100. */
  pct: number;
  /** Where the segment starts, 0-100. */
  offset: number;
}

/** Donut segments (zero counts dropped); pct and offset are percentages of the circle. */
export function donutSegments(counts: Record<OutcomeKey, number>): Segment[] {
  const total = OUTCOMES.reduce((sum, outcome) => sum + counts[outcome.key], 0);
  if (total === 0) return [];
  let offset = 0;
  return OUTCOMES.filter((outcome) => counts[outcome.key] > 0).map((outcome) => {
    const pct = (counts[outcome.key] / total) * 100;
    const segment = { ...outcome, count: counts[outcome.key], pct: round2(pct), offset: round2(offset) };
    offset += pct;
    return segment;
  });
}

export interface SeverityBar {
  severity: "critical" | "high" | "moderate" | "low";
  before: number;
  after: number;
  beforePct: number;
  afterPct: number;
}

const SEVERITIES = ["critical", "high", "moderate", "low"] as const;

/** Vulnerabilities per severity, base branch versus the merge train; empty unless both audits ran. */
export function severityBars(summary: Summary): SeverityBar[] {
  const before = summary.train?.auditBefore;
  const after = summary.train?.auditAfter;
  if (before === undefined || after === undefined) return [];
  const max = Math.max(1, ...SEVERITIES.flatMap((severity) => [before[severity], after[severity]]));
  return SEVERITIES.map((severity) => ({ severity, before: before[severity], after: after[severity], beforePct: round2((before[severity] / max) * 100), afterPct: round2((after[severity] / max) * 100) }));
}

/** SVG polyline points for a sparkline in a width x height box; empty for no data. */
export function sparklinePoints(values: readonly number[], width: number, height: number): string {
  if (values.length === 0) return "";
  const series = values.length === 1 ? [values[0] ?? 0, values[0] ?? 0] : values;
  const max = Math.max(1, ...series);
  const step = width / (series.length - 1);
  return series.map((value, index) => `${round2(index * step)},${round2(height - (value / max) * height)}`).join(" ");
}

export interface NightCard {
  slug: string;
  date: string;
  duration: string;
  headline: string;
  activity: number[];
}

export function nightCard(slug: string, summary: Summary): NightCard {
  return { slug, date: nightDate(summary.night.startedAt), duration: formatDuration(summary.night.durationMs), headline: headlineParts(summary).join(", "), activity: activityBuckets(summary).map((bucket) => bucket.count) };
}

const PR_REPO = /^(https:\/\/github\.com\/[^/\s]+\/[^/\s]+)\/pull\/\d+/;

/** The target repo's pull request list: from targetRepo, else from the first PR link in the summary. */
export function pullsUrl(summary: Summary): string | undefined {
  if (summary.night.targetRepo !== undefined) return `https://github.com/${summary.night.targetRepo}/pulls`;
  const links = [
    summary.train?.prUrl,
    ...summary.items.map((item) => item.prUrl ?? item.reason?.split(" ").at(-1)),
    ...(summary.janitor ?? []).map((row) => row.prUrl),
  ];
  const repo = links.map((link) => (link === undefined ? undefined : PR_REPO.exec(link)?.[1])).find((match) => match !== undefined);
  return repo === undefined ? undefined : `${repo}/pulls`;
}

/** The committed raw logs on GitHub: the runs/ folder, or one night's folder in it. */
export function runsUrl(slug: string | undefined): string {
  return `${NIGHTSHIFT_REPO}/tree/main/runs${slug === undefined ? "" : `/${slug}`}`;
}

export const hasTrain = (summary: Summary): boolean => trainView(summary) !== undefined;
export const hasSecurity = (summary: Summary): boolean => securityView(summary) !== undefined || severityBars(summary).length > 0;
export const hasSonar = (summary: Summary): boolean => janitorRows(summary).length > 0;

export function hasPulls(summary: Summary): boolean {
  const { opened, waiting, other } = sections(summary.items);
  return opened.length + waiting.length + other.length > 0;
}

/** The pull requests heading count: PRs listed, split into new and already open when both kinds exist ("0 new · 35 open"). */
export function pullsCount(summary: Summary): string {
  const { opened, waiting } = sections(summary.items);
  return waiting.length === 0 ? String(opened.length) : `${opened.length} new · ${waiting.length} open`;
}

export interface NavOptions {
  /** The page starts with the all-nights band. */
  overview?: boolean;
  /** Another night has Sonar fixes, so this night shows an empty state that links there. */
  sonarElsewhere?: boolean;
}

/** Section anchors for the sticky nav, exactly the sections the page renders (merge train and security always render, empty or not). */
export function navSections(summary: Summary, options: NavOptions = {}): Array<{ id: string; label: string }> {
  return [
    ...(options.overview === true ? [{ id: "all", label: "all nights" }] : []),
    { id: "tonight", label: "tonight" },
    { id: "train", label: "merge train" },
    { id: "security", label: "security" },
    { id: "needs", label: "needs you" },
    ...(hasSonar(summary) || options.sonarElsewhere === true ? [{ id: "sonar", label: "sonar fixes" }] : []),
    ...(hasPulls(summary) ? [{ id: "prs", label: "pull requests" }] : []),
    { id: "timeline", label: "timeline" },
    { id: "nights", label: "nights" },
  ];
}
