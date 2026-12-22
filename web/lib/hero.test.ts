import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Summary } from "./format.js";
import { factRows, MERGE_RULE, nightKind, nightPills, pillLabel, runLead, shortDate } from "./hero.js";
import { homeNight, loadNights } from "./nights.js";

const base = {
  night: { runId: "r", startedAt: "2026-12-18T17:07:36Z", finishedAt: "2026-12-18T23:22:56Z", durationMs: 22_519_627, status: "finished" },
  hero: { packagesChecked: 5, prsOpened: 2, fixedByTirion: 1, rolledBack: 0, skipped: 1, needsYou: 1, tirionCalls: 3, costUsd: 0.248 },
  items: [],
  timeline: [
    { ts: "2026-12-18T17:07:36Z", lane: "system", type: "job_started", label: "" },
    { ts: "2026-12-18T17:12:36Z", lane: "system", type: "heartbeat", label: "" },
    { ts: "2026-12-18T23:22:56Z", lane: "system", type: "job_finished", label: "" },
  ],
  markers: [],
  beforeAfter: { outdatedBefore: 5, outdatedIfMerged: 2, sonarBaseline: {} },
} as Summary;

const janitorRow = { rule: "r", file: "f", status: "fixed" as const, issues: [] };
const train = { status: "done" as const, included: [], excluded: [], diffs: [] };

describe("nightKind", () => {
  it("names a train-only night, a janitor night and a full overnight run", () => {
    expect(nightKind(base)).toBe("overnight");
    expect(nightKind({ ...base, hero: { ...base.hero, packagesChecked: 0 }, train })).toBe("merge train");
    expect(nightKind({ ...base, hero: { ...base.hero, prsOpened: 0 }, janitor: [janitorRow] })).toBe("janitor");
    expect(nightKind({ ...base, janitor: [janitorRow] })).toBe("overnight");
    expect(nightKind({ ...base, hero: { ...base.hero, prsOpened: 0 }, janitor: [] })).toBe("overnight");
  });
});

describe("pillLabel / shortDate", () => {
  it("gives date, kind and duration", () => {
    expect(shortDate("2026-12-21T22:25:24Z")).toBe("21 Dec");
    expect(pillLabel(base)).toBe("18 Dec · overnight · 6h 15m");
  });
});

describe("nightPills", () => {
  it("keeps the given order and marks only the current night", () => {
    const nights = [{ slug: "b", summary: { ...base, night: { ...base.night, durationMs: 1_940_670 } } }, { slug: "a", summary: base }];
    expect(nightPills(nights, "a")).toEqual([
      { slug: "b", label: "18 Dec · overnight · 32m", current: false },
      { slug: "a", label: "18 Dec · overnight · 6h 15m", current: true },
    ]);
    expect(nightPills(nights, "zzz").some((pill) => pill.current)).toBe(false);
  });

  it("labels the committed runs newest first; the home night is current", () => {
    const nights = loadNights({}, join(import.meta.dirname, ".."));
    const pills = nightPills(nights, homeNight(nights)?.slug ?? "");
    expect(pills.map((pill) => pill.label)).toEqual(["21 Dec · merge train · 32m", "19 Dec · janitor · 6h 15m", "18 Dec · overnight · 6h 15m"]);
    expect(pills.filter((pill) => pill.current).map((pill) => pill.slug)).toEqual(["2026-12-19-janitor"]);
  });
});

describe("runLead", () => {
  it("says unattended once finished, so far while running", () => {
    expect(runLead(base)).toBe("6h 15m unattended");
    expect(runLead({ ...base, night: { ...base.night, status: "running" } })).toBe("running · 6h 15m so far");
  });
});

describe("MERGE_RULE", () => {
  it("states the rule, not a number", () => {
    expect(MERGE_RULE).toBe("humans merge · the crew never auto-merges");
    expect(MERGE_RULE).not.toMatch(/\d/);
  });
});

describe("factRows", () => {
  const values = (summary: Summary): Array<[string, string]> => factRows(summary).map((row) => [row.label, row.value]);

  it("reads every row from the summary", () => {
    const resumed = { ts: "2026-12-18T20:00:00Z", kind: "resumed" as const, label: "" };
    const gap = { ts: "2026-12-18T20:00:00Z", kind: "gap" as const, label: "" };
    const full = { ...base, night: { ...base.night, targetRepo: "o/r" }, markers: [resumed, gap] };
    expect(values(full)).toEqual([
      ["Started", "18 Dec, 17:07 UTC"],
      ["Finished", "18 Dec, 23:22 UTC"],
      ["Duration", "6h 15m"],
      ["Target repo", "o/r"],
      ["Restarts", "1"],
      ["Longest gap", "6h 10m"],
      ["Tirion calls / est. cost", "3 calls · $0.25"],
    ]);
    expect(factRows(full).find((row) => row.key === "repo")?.href).toBe("https://github.com/o/r");
  });

  it("hides rows whose data is missing", () => {
    const sparse = { ...base, night: { ...base.night, finishedAt: undefined, status: "running" as const }, timeline: [], hero: { ...base.hero, tirionCalls: 1, costUsd: 0 } } as Summary;
    expect(values(sparse)).toEqual([
      ["Started", "18 Dec, 17:07 UTC"],
      ["Duration", "6h 15m so far"],
      ["Restarts", "0"],
      ["Tirion calls / est. cost", "1 call · $0.00"],
    ]);
    expect(factRows(sparse).some((row) => row.href !== undefined)).toBe(false);
  });

  it("shows only data-backed rows for the committed merge-train night (no finish time, no target repo)", () => {
    const nights = loadNights({}, join(import.meta.dirname, ".."));
    const trainNight = nights.find((entry) => entry.slug === "2026-12-21-merge-train");
    expect(factRows(trainNight?.summary ?? base).map((row) => row.key)).toEqual(["started", "duration", "restarts", "gap", "tirion"]);
  });
});
