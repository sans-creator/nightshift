import { describe, expect, it } from "vitest";
import type { ItemView, Summary, TimelineEvent } from "./format.js";
import {
  activityBuckets, activityLevel, activitySummary, bentoTiles, chartLane, donutSegments, featureKeys, foldTiles, hasPulls, hasSecurity, hasSonar, hasTrain, heatmapColumns, isQuiet,
  labelStride, maxGapMs, navSections, nightCard, outcomeCounts, pullsCount, pullsUrl, runsUrl, severityBars, sparklinePoints, statusPill, timelineChart,
} from "./charts.js";

const item = (over: Partial<ItemView>): ItemView => ({ pkg: "a", from: "1", to: "2", bump: "patch", status: "pr_opened", needsYou: false, fixedByTirion: false, rolledBack: false, ...over });
const event = (ts: string, lane: TimelineEvent["lane"], type: string, label = type): TimelineEvent => ({ ts: `2026-12-18T${ts}:00Z`, lane, type, label });

const base = {
  night: { runId: "r", startedAt: "2026-12-18T17:07:00Z", finishedAt: "2026-12-18T18:15:00Z", durationMs: 68 * 60_000, status: "finished" },
  hero: { packagesChecked: 5, prsOpened: 2, fixedByTirion: 1, rolledBack: 1, skipped: 1, needsYou: 1, tirionCalls: 3, costUsd: 0.4708 },
  items: [
    item({ pkg: "a" }),
    item({ pkg: "b", fixedByTirion: true }),
    item({ pkg: "c", status: "failed", needsYou: true }),
    item({ pkg: "d", status: "skipped", reason: "PR already open: https://github.com/o/r/pull/7" }),
    item({ pkg: "e", status: "skipped" }),
  ],
  timeline: [
    event("17:07", "system", "job_started"),
    event("17:12", "system", "heartbeat"),
    event("17:13", "upgrader", "pr_opened", "PR for a"),
    event("17:14", "upgrader", "tests_failed"),
    event("17:15", "system", "janitor_issue_fixed"),
    event("17:45", "system", "heartbeat"),
    event("18:15", "system", "job_finished"),
  ],
  markers: [],
  beforeAfter: { outdatedBefore: 5, outdatedIfMerged: 2, sonarBaseline: {} },
} as Summary;

describe("timelineChart", () => {
  it("puts janitor and patrol events in their own lane and heartbeats apart", () => {
    expect(chartLane(event("17:00", "system", "patrol_cycle_started"))).toBe("patrol");
    expect(chartLane(event("17:00", "scout", "janitor_x"))).toBe("scout");
    const chart = timelineChart(base);
    expect(chart.dots.map((dot) => [dot.laneName, dot.kind, dot.time])).toEqual([
      ["system", "info", "17:07"], ["upgrader", "pr", "17:13"], ["upgrader", "failure", "17:14"], ["patrol", "sonar", "17:15"], ["system", "info", "18:15"],
    ]);
    expect(chart.dots[0]?.x).toBe(0);
    expect(chart.dots.at(-1)?.x).toBe(100);
    expect(chart.heartbeats).toHaveLength(2);
    expect(chart.markers).toEqual([]);
    expect(chart.ticks.length).toBeGreaterThan(0);
  });

  it("keeps resume markers and collapses gaps into bands", () => {
    const chart = timelineChart({ ...base, markers: [{ ts: "2026-12-18T17:45:00Z", kind: "gap", label: "", durationMs: 20 * 60_000 }, { ts: "2026-12-18T17:46:00Z", kind: "resumed", label: "r" }] });
    expect(chart.markers).toEqual([{ x: expect.any(Number), label: "resumed after crash", kind: "resumed" }]);
    expect(chart.bands).toHaveLength(1);
  });
});

describe("activity", () => {
  it("levels by quarters of the busiest bucket", () => {
    expect([0, 1, 2, 3, 4, 5].map((count) => activityLevel(count, 4))).toEqual([0, 1, 2, 3, 4, 4]);
    expect(activityLevel(3, 0)).toBe(0);
  });

  it("buckets events per clock-aligned 10 minutes without heartbeats", () => {
    const buckets = activityBuckets(base);
    expect(buckets[0]).toEqual({ start: Date.parse("2026-12-18T17:00:00Z"), label: "17:00–17:10", count: 1, level: 2, col: 0, row: 0 });
    expect(buckets[1]).toMatchObject({ label: "17:10–17:20", count: 3, level: 4, row: 1 });
    expect(buckets.at(-1)).toMatchObject({ label: "18:10–18:20", count: 1, col: 1, row: 1 });
    expect(buckets).toHaveLength(8);
    expect(heatmapColumns(buckets)).toEqual([{ col: 0, label: "17:00" }, { col: 1, label: "18:00" }]);
    expect(heatmapColumns(buckets, 2)).toEqual([{ col: 0, label: "17:00" }]);
    expect(heatmapColumns(buckets, 0)).toHaveLength(2);
    expect(activitySummary(buckets)).toBe("5 events across 8 ten-minute windows; busiest 17:10–17:20 UTC with 3 events.");
  });

  it("copes with an empty night and unparsable times", () => {
    expect(activitySummary([])).toBe("0 events across 0 ten-minute windows.");
    expect(activityBuckets({ ...base, night: { ...base.night, startedAt: "x", finishedAt: "y" } })).toEqual([]);
    const quiet = activityBuckets({ ...base, timeline: [] });
    expect(quiet.every((bucket) => bucket.level === 0)).toBe(true);
  });
});

describe("statusPill", () => {
  it("reports duration, restarts and the longest silence", () => {
    expect(maxGapMs(base)).toBe(30 * 60_000);
    expect(statusPill(base)).toBe("1h 8m unattended · 0 restarts · max gap 30m");
    const resumed = { ...base, markers: [{ ts: "2026-12-18T17:30:00Z", kind: "resumed" as const, label: "" }], night: { ...base.night, status: "running" as const } };
    expect(statusPill(resumed)).toBe("running · 1h 8m so far · 1 restart · max gap 30m");
  });
});

describe("bentoTiles", () => {
  it("gives every tile a number from the summary and a context line", () => {
    const tiles = bentoTiles(base);
    expect(tiles.map((tile) => [tile.key, tile.value])).toEqual([["checked", "5"], ["prs", "2"], ["tirion", "1"], ["sonar", "0"], ["duration", "1h 8m"], ["cost", "$0.47"]]);
    expect(tiles[0]?.context).toBe("5 outdated → 2 if you merge");
    expect(tiles[1]?.context).toBe("1 already open · 1 needs you");
    expect(tiles[3]?.context).toBe("no janitor work tonight");
    expect(tiles[4]?.context).toBe("17:07–18:15 UTC");
    expect(tiles[5]?.context).toBe("est. model cost · 3 calls");
  });

  it("adds advisories and janitor context when present", () => {
    const tiles = bentoTiles({
      ...base,
      hero: { ...base.hero, needsYou: 2 },
      security: { resolved: 4, mayResolve: 1, highest: "high", waiting: [] },
      janitor: [{ rule: "r", file: "f", status: "fixed", issues: [] }],
    });
    expect(tiles.find((tile) => tile.key === "advisories")).toEqual({ key: "advisories", label: "advisories resolved", value: "4", context: "1 more may resolve · highest high" });
    expect(tiles.find((tile) => tile.key === "sonar")).toMatchObject({ value: "1", context: "1 issue attempted by the janitor" });
    expect(tiles[1]?.context).toContain("2 need you");
    const plain = bentoTiles({ ...base, security: { resolved: 1, mayResolve: 0, waiting: [] } });
    expect(plain.find((tile) => tile.key === "advisories")?.context).toBe("by the PRs opened tonight");
  });
});

describe("foldTiles", () => {
  it("keeps tiles with a number and folds the zeros into one honest line", () => {
    const quietNight = { ...base, hero: { ...base.hero, prsOpened: 0, fixedByTirion: 0, costUsd: 0 } };
    const folded = foldTiles(bentoTiles(quietNight));
    expect(folded.tiles.map((tile) => tile.key)).toEqual(["checked", "duration"]);
    expect(folded.quiet).toBe("0 PRs opened (1 already open) · 0 Tirion fixes of broken upgrades (1 rolled back) · no janitor work · $0.00 Tirion cost");
  });

  it("drops the parentheses when there is nothing to add, and says how many Sonar issues were tried", () => {
    const items = base.items.filter((entry) => entry.pkg !== "d");
    const tiles = bentoTiles({ ...base, items, hero: { ...base.hero, prsOpened: 0, fixedByTirion: 0, rolledBack: 0 }, janitor: [{ rule: "r", file: "f", status: "failed", issues: [] }] });
    expect(foldTiles(tiles).quiet).toBe("0 PRs opened · 0 Tirion fixes of broken upgrades · 0 of 1 Sonar issue fixed");
  });

  it("leaves a busy night whole, with no quiet line", () => {
    const tiles = bentoTiles({ ...base, janitor: [{ rule: "r", file: "f", status: "fixed", issues: [] }] });
    expect(foldTiles(tiles)).toEqual({ tiles, quiet: "" });
    expect(foldTiles([{ key: "k", label: "things", value: "0", context: "" }]).quiet).toBe("0 things");
  });
});

describe("featureKeys", () => {
  it("widens just enough tiles to fill rows of four", () => {
    const tiles = bentoTiles(base);
    expect([...featureKeys(tiles)]).toEqual(["prs", "tirion"]);
    expect([...featureKeys(tiles.slice(0, 4))]).toEqual([]);
    expect([...featureKeys([...tiles, { key: "x", label: "", value: "", context: "" }])]).toEqual(["prs"]);
  });

  it("never widens a zero tile, falling back to the next tile with a number", () => {
    const tiles = bentoTiles({ ...base, hero: { ...base.hero, prsOpened: 0, fixedByTirion: 0 } });
    expect([...featureKeys(tiles)]).toEqual(["checked", "duration"]);
  });

  it("treats zero values as quiet", () => {
    const tile = (value: string) => ({ key: "k", label: "", value, context: "" });
    expect(["0", "$0.00", "$0"].map((value) => isQuiet(tile(value)))).toEqual([true, true, true]);
    expect(["10", "$0.47", "1h 8m", "0m"].map((value) => isQuiet(tile(value)))).toEqual([false, false, false, false]);
  });
});

describe("labelStride", () => {
  it("skips columns until a label fits", () => {
    expect(labelStride(16, 30)).toBe(2);
    expect(labelStride(40, 30)).toBe(1);
    expect(labelStride(8, 30)).toBe(4);
    expect(labelStride(0, 30)).toBe(1);
  });
});

describe("outcomes", () => {
  it("puts every item in one outcome and builds donut segments", () => {
    const counts = outcomeCounts(base.items);
    expect(counts).toEqual({ opened: 1, fixed: 1, needs: 1, waiting: 1, skipped: 1 });
    const segments = donutSegments(counts);
    expect(segments.map((segment) => [segment.key, segment.pct, segment.offset])).toEqual([["opened", 20, 0], ["fixed", 20, 20], ["needs", 20, 40], ["waiting", 20, 60], ["skipped", 20, 80]]);
    expect(donutSegments({ opened: 0, fixed: 0, needs: 0, waiting: 0, skipped: 0 })).toEqual([]);
    expect(donutSegments({ opened: 3, fixed: 0, needs: 1, waiting: 0, skipped: 0 }).map((segment) => segment.key)).toEqual(["opened", "needs"]);
  });
});

describe("severityBars", () => {
  it("is empty without both audits and scales to the largest count", () => {
    expect(severityBars(base)).toEqual([]);
    const train = { status: "done" as const, included: [], excluded: [], diffs: [], auditBefore: { critical: 10, high: 20, moderate: 5, low: 0, total: 35 }, auditAfter: { critical: 0, high: 4, moderate: 5, low: 0, total: 9 } };
    expect(severityBars({ ...base, train: { ...train, auditAfter: undefined } })).toEqual([]);
    const bars = severityBars({ ...base, train });
    expect(bars[0]).toEqual({ severity: "critical", before: 10, after: 0, beforePct: 50, afterPct: 0 });
    expect(bars.map((bar) => bar.severity)).toEqual(["critical", "high", "moderate", "low"]);
  });
});

describe("sparklinePoints / nightCard", () => {
  it("scales values into the box", () => {
    expect(sparklinePoints([], 100, 20)).toBe("");
    expect(sparklinePoints([2], 100, 20)).toBe("0,0 100,0");
    expect(sparklinePoints([0, 2, 1], 100, 20)).toBe("0,20 50,0 100,10");
  });

  it("summarizes a night for the list", () => {
    expect(nightCard("n1", base)).toEqual({ slug: "n1", date: "18 Dec 2026", duration: "1h 8m", headline: expect.stringContaining("5 packages checked"), activity: [1, 3, 0, 0, 0, 0, 0, 1] });
  });
});

describe("links and nav", () => {
  it("finds the pull request list from the target repo or a PR link", () => {
    expect(pullsUrl({ ...base, night: { ...base.night, targetRepo: "o/t" } })).toBe("https://github.com/o/t/pulls");
    expect(pullsUrl(base)).toBe("https://github.com/o/r/pulls");
    expect(pullsUrl({ ...base, items: [], janitor: [{ rule: "r", file: "f", status: "fixed", issues: [], prUrl: "https://github.com/o/j/pull/43" }] })).toBe("https://github.com/o/j/pulls");
    expect(pullsUrl({ ...base, items: [] })).toBeUndefined();
    expect(runsUrl("n1")).toBe("https://github.com/sans-creator/nightshift/tree/main/runs/n1");
    expect(runsUrl(undefined)).toBe("https://github.com/sans-creator/nightshift/tree/main/runs");
  });

  it("lists exactly the sections the page renders", () => {
    expect(navSections(base).map((entry) => entry.id)).toEqual(["tonight", "train", "security", "needs", "prs", "timeline", "nights"]);
    expect(navSections(base, { overview: true, sonarElsewhere: true }).map((entry) => entry.id)).toEqual(["all", "tonight", "train", "security", "needs", "sonar", "prs", "timeline", "nights"]);
    const full = navSections({ ...base, items: [], security: { resolved: 1, mayResolve: 0, waiting: [] }, janitor: [{ rule: "r", file: "f", status: "fixed", issues: [] }], train: { status: "done", included: [], excluded: [], diffs: [] } });
    expect(full.map((entry) => entry.id)).toEqual(["tonight", "train", "security", "needs", "sonar", "timeline", "nights"]);
  });

  it("knows which data sections a night has", () => {
    expect([hasTrain(base), hasSecurity(base), hasSonar(base), hasPulls(base)]).toEqual([false, false, false, true]);
    const full = { ...base, items: [], security: { resolved: 1, mayResolve: 0, waiting: [] }, janitor: [{ rule: "r", file: "f", status: "fixed" as const, issues: [] }], train: { status: "done" as const, included: [], excluded: [], diffs: [] } };
    expect([hasTrain(full), hasSecurity(full), hasSonar(full), hasPulls(full)]).toEqual([true, true, true, false]);
  });

  it("counts the PRs the table lists, new and already open", () => {
    expect(pullsCount(base)).toBe("2 new · 1 open");
    expect(pullsCount({ ...base, items: [item({ pkg: "x" })] })).toBe("1");
    expect(pullsCount({ ...base, items: [item({ pkg: "d", status: "skipped", reason: "PR already open: https://github.com/o/r/pull/7" })] })).toBe("0 new · 1 open");
  });
});
