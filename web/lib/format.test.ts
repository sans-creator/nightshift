import { describe, expect, it } from "vitest";
import type { Summary } from "../../src/agents/summary.js";
import {
  LANES, beforeAfterLines, clock, diffRows, formatCost, formatDuration, formatMetric, groupByLane, heroSentence,
  needsYouItems, nightBounds, positionPct, shortPr, sonarBadge, sortItems, statusLabel, type ItemView,
} from "./format.js";

const item = (over: Partial<ItemView>): ItemView => ({ pkg: "a", from: "1", to: "2", bump: "patch", status: "pr_opened", needsYou: false, rolledBack: false, ...over });

const summary = {
  night: { runId: "r", startedAt: "2026-12-18T10:00:00Z", durationMs: 33 * 60_000, status: "finished" },
  hero: { packagesChecked: 14, prsOpened: 3, fixedByTirion: 3, rolledBack: 0, skipped: 0, needsYou: 1, tirionCalls: 3, costUsd: 0.4708 },
  items: [],
  timeline: [{ ts: "2026-12-18T10:30:00Z", lane: "scout", type: "x", label: "L" }],
  markers: [],
  beforeAfter: { outdatedBefore: 14, outdatedIfMerged: 11, sonarBaseline: {} },
} as Summary;

describe("formatDuration / formatCost", () => {
  it("renders seconds, minutes and hours", () => {
    expect(formatDuration(-5)).toBe("0s");
    expect(formatDuration(45_000)).toBe("45s");
    expect(formatDuration(2_150_185)).toBe("36m");
    expect(formatDuration(3_600_000)).toBe("1h");
    expect(formatDuration(7_500_000)).toBe("2h 5m");
    expect(formatCost(0.4708)).toBe("$0.47");
  });
});

describe("heroSentence", () => {
  it("matches the spec sentence, pluralising", () => {
    expect(heroSentence(summary)).toBe("While you slept: 33m, 14 packages checked, 3 PRs opened, 3 fixed by Tirion, 1 needs you");
    const one = { ...summary, hero: { ...summary.hero, packagesChecked: 1, prsOpened: 1, needsYou: 2 } } as Summary;
    expect(heroSentence(one)).toContain("1 package checked, 1 PR opened");
    expect(heroSentence(one)).toContain("2 need you");
  });
});

describe("items", () => {
  it("labels status with a glyph and text", () => {
    expect(statusLabel(item({}))).toEqual({ glyph: "✓", text: "PR opened" });
    expect(statusLabel(item({ status: "skipped", rolledBack: true }))).toEqual({ glyph: "↩", text: "Rolled back" });
    expect(statusLabel(item({ status: "skipped" })).text).toBe("Skipped");
    expect(statusLabel(item({ status: "failed" })).glyph).toBe("✕");
  });

  it("sorts PRs first, then trouble, ties by name, and filters needsYou", () => {
    const list = [item({ pkg: "z", status: "skipped" }), item({ pkg: "b" }), item({ pkg: "a" }), item({ pkg: "f", status: "failed", needsYou: true })];
    expect(sortItems(list).map((entry) => entry.pkg)).toEqual(["a", "b", "f", "z"]);
    expect(needsYouItems(list).map((entry) => entry.pkg)).toEqual(["f"]);
  });

  it("shortens PR urls", () => {
    expect(shortPr("https://github.com/o/r/pull/12")).toBe("PR #12");
    expect(shortPr("https://x")).toBe("https://x");
  });
});

describe("sonar", () => {
  it("formats metrics and diff rows", () => {
    expect(formatMetric("coverage", 88.4)).toBe("88.4%");
    expect(formatMetric("bugs", 0)).toBe("0");
    expect(formatMetric("bugs", undefined)).toBe("n/a");
    expect(diffRows([{ metric: "code_smells", baseline: 1, candidate: 2, regressed: true }])).toEqual([{ metric: "code smells", before: "1", after: "2", regressed: true }]);
    expect(sonarBadge({ verdict: "accepted", diffs: [], feedbackIssues: [] })).toBe("✓ Sonar accepted");
    expect(sonarBadge({ verdict: "rejected", diffs: [], feedbackIssues: [] })).toBe("✕ Sonar rejected");
  });
});

describe("timeline helpers", () => {
  it("groups by lane, always listing every lane", () => {
    const lanes = groupByLane(summary.timeline);
    expect(Object.keys(lanes)).toEqual([...LANES]);
    expect(lanes.scout).toHaveLength(1);
    expect(lanes.system).toEqual([]);
  });

  it("positions timestamps within the night, clamped", () => {
    const start = "2026-12-18T10:00:00Z";
    const end = "2026-12-18T12:00:00Z";
    expect(positionPct("2026-12-18T11:00:00Z", start, end)).toBe(50);
    expect(positionPct("2026-12-18T09:00:00Z", start, end)).toBe(0);
    expect(positionPct("2026-12-18T13:00:00Z", start, end)).toBe(100);
    expect(positionPct("2026-12-18T11:00:00Z", start, start)).toBe(0);
    expect(clock("2026-12-18T10:37:22.437Z")).toBe("10:37");
  });

  it("finds the night's bounds and the before/after lines", () => {
    expect(nightBounds(summary)).toEqual({ start: "2026-12-18T10:00:00Z", end: "2026-12-18T10:30:00Z" });
    expect(nightBounds({ ...summary, night: { ...summary.night, finishedAt: "2026-12-18T10:40:00Z" } } as Summary).end).toBe("2026-12-18T10:40:00Z");
    expect(nightBounds({ ...summary, timeline: [] } as Summary).end).toBe("2026-12-18T10:00:00Z");
    expect(beforeAfterLines(summary)).toEqual(["14 outdated before", "11 if every PR is merged"]);
  });
});
