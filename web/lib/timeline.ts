import type { Marker, TimelineEvent } from "./format.js";

export type Kind = "failure" | "tirion" | "sonar" | "pr" | "skip" | "info";

export const KINDS: ReadonlyArray<{ kind: Kind; label: string; shape: string }> = [
  { kind: "failure", label: "Failure", shape: "✕" },
  { kind: "tirion", label: "Tirion", shape: "◆" },
  { kind: "sonar", label: "Sonar", shape: "■" },
  { kind: "pr", label: "PR", shape: "▲" },
  { kind: "skip", label: "Skip", shape: "–" },
  { kind: "info", label: "Info", shape: "●" },
];

export function eventKind(type: string): Kind {
  if (type === "tests_failed" || type === "item_failed" || type === "tirion_unavailable") return "failure";
  if (type === "janitor_issue_failed") return "failure";
  if (type.startsWith("janitor_")) return "sonar";
  if (type.startsWith("tirion_") || type.startsWith("sonar_feedback")) return "tirion";
  if (type === "sonar_passed" || type === "sonar_failed") return "sonar";
  if (type === "pr_opened") return "pr";
  if (type === "item_skipped" || type === "package_unclassified") return "skip";
  return "info";
}

export const GAP_WIDTH_PCT = 6;

export interface Band {
  left: number;
  width: number;
  label: string;
}

export interface Layout {
  position(ts: string): number;
  bands: Band[];
  ticks: Array<{ pct: number; label: string }>;
}

const MINUTE = 60_000;
const STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 240];

function hhmm(ms: number): string {
  return new Date(ms).toISOString().slice(11, 16);
}

/** Gaps collapse into fixed-width bands, so the active time keeps the rest of the width. */
export function layoutTimeline(startTs: string, endTs: string, markers: readonly Marker[]): Layout {
  const start = Date.parse(startTs);
  const end = Math.max(Date.parse(endTs), start + 1);
  const gaps = markers
    .filter((marker) => marker.kind === "gap" && marker.durationMs !== undefined)
    .map((marker) => ({ from: Date.parse(marker.ts) - (marker.durationMs ?? 0), to: Date.parse(marker.ts), label: marker.durationMs ?? 0 }))
    .sort((a, b) => a.from - b.from);
  const active = Math.max(end - start - gaps.reduce((sum, gap) => sum + (gap.to - gap.from), 0), 1);
  const scale = (100 - gaps.length * GAP_WIDTH_PCT) / active;
  const position = (ts: string): number => {
    const at = Math.min(Math.max(Date.parse(ts), start), end);
    let skipped = 0;
    let bands = 0;
    for (const gap of gaps) {
      if (at >= gap.to) {
        skipped += gap.to - gap.from;
        bands += 1;
      } else if (at > gap.from) {
        skipped += at - gap.from;
      }
    }
    return Math.min(100, (at - start - skipped) * scale + bands * GAP_WIDTH_PCT);
  };
  const bands = gaps.map((gap): Band => ({
    left: position(new Date(gap.from).toISOString()),
    width: GAP_WIDTH_PCT,
    label: `asleep ${Math.round(gap.label / MINUTE)}m`,
  }));
  const step = (STEPS.find((minutes) => active / (minutes * MINUTE) <= 6) ?? 240) * MINUTE;
  const ticks: Layout["ticks"] = [];
  for (let at = Math.ceil(start / step) * step; at <= end; at += step) {
    if (!gaps.some((gap) => at > gap.from && at < gap.to)) {
      ticks.push({ pct: position(new Date(at).toISOString()), label: hhmm(at) });
    }
  }
  return { position, bands, ticks };
}

export function markerLabel(marker: Marker): string {
  if (marker.kind === "resumed") return "resumed after crash";
  return marker.kind === "gap" ? "" : marker.label;
}

/** Tooltips near the right edge open leftwards so they stay inside the container. */
export function tipSide(pct: number): "left" | "right" {
  return pct > 60 ? "right" : "left";
}

export function laneDots(events: readonly TimelineEvent[], layout: Layout): Array<{ event: TimelineEvent; pct: number; kind: Kind }> {
  return events.map((event) => ({ event, pct: layout.position(event.ts), kind: eventKind(event.type) }));
}
