import { readFileSync } from "node:fs";

export interface EvidenceStats {
  events: number;
  start: string;
  end: string;
  durationMs: number;
  maxGapMs: number;
  /** Timestamp of the event before the longest gap. */
  maxGapAfter: string;
  counts: Record<string, number>;
}

interface EventLike {
  ts: string;
  type: string;
}

export function parseEvents(jsonl: string): EventLike[] {
  return jsonl
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as EventLike);
}

/** Duration (first to last event), longest gap between consecutive events, and counts by type. */
export function computeStats(events: readonly EventLike[]): EvidenceStats {
  const first = events[0];
  const last = events.at(-1);
  if (first === undefined || last === undefined) throw new Error("no events");
  const times = events.map((event) => Date.parse(event.ts));
  let maxGapMs = 0;
  let maxGapAfter = first.ts;
  for (let i = 1; i < events.length; i++) {
    const gap = (times[i] ?? 0) - (times[i - 1] ?? 0);
    if (gap > maxGapMs) {
      maxGapMs = gap;
      maxGapAfter = events[i - 1]?.ts ?? first.ts;
    }
  }
  const counts: Record<string, number> = {};
  for (const event of events) counts[event.type] = (counts[event.type] ?? 0) + 1;
  return {
    events: events.length,
    start: first.ts,
    end: last.ts,
    durationMs: (times.at(-1) ?? 0) - (times[0] ?? 0),
    maxGapMs,
    maxGapAfter,
    counts,
  };
}

export function statsForFile(path: string): EvidenceStats {
  return computeStats(parseEvents(readFileSync(path, "utf8")));
}

/** `1h 02m 03s` style. */
export function humanDuration(ms: number): string {
  const total = Math.floor(ms / 1000);
  const pad = (n: number): string => String(n).padStart(2, "0");
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  return hours > 0 ? `${hours}h ${pad(minutes)}m ${pad(seconds)}s` : `${minutes}m ${pad(seconds)}s`;
}
