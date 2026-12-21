import { describe, expect, it } from "vitest";
import type { Summary } from "../../src/agents/summary.js";
import type { Night } from "./nights.js";
import { allNightsTotals, elsewhere, nightWith, overviewTiles } from "./overview.js";

const HOUR = 3_600_000;

const night = (slug: string, over: Partial<Summary> & { hero?: Partial<Summary["hero"]> } = {}): Night => ({
  slug,
  summary: {
    items: [],
    markers: [],
    timeline: [],
    ...over,
    night: { runId: slug, startedAt: `${slug}T17:00:00Z`, durationMs: 6 * HOUR, status: "finished" },
    hero: { packagesChecked: 39, prsOpened: 0, fixedByTirion: 0, rolledBack: 0, skipped: 0, needsYou: 0, tirionCalls: 0, costUsd: 0, ...over.hero },
  } as unknown as Summary,
});

const overnight = night("2026-12-18", { hero: { prsOpened: 29, fixedByTirion: 8 }, train: { status: "done", included: [], excluded: [], diffs: [] } });
const janitor = night("2026-12-19", {
  janitor: [
    { rule: "r1", file: "a.ts", status: "fixed", issues: [] },
    { rule: "r2", file: "b.ts", status: "fixed", issues: [] },
    { rule: "r3", file: "c.ts", status: "failed", issues: [] },
  ],
});
const nights = [janitor, overnight];

describe("allNightsTotals / overviewTiles", () => {
  it("sums every night", () => {
    expect(allNightsTotals(nights)).toEqual({ prsOpened: 29, sonarFixed: 2, tirionFixes: 8, durationMs: 12 * HOUR, nights: 2 });
    expect(allNightsTotals([])).toEqual({ prsOpened: 0, sonarFixed: 0, tirionFixes: 0, durationMs: 0, nights: 0 });
  });

  it("gives one tile per total", () => {
    const tiles = overviewTiles(nights);
    expect(tiles.map((tile) => [tile.key, tile.value])).toEqual([["prs", "29"], ["sonar", "2"], ["tirion", "8"], ["hours", "12h"], ["nights", "2"]]);
    expect(tiles[0]?.context).toBe("across 2 nights");
    expect(overviewTiles([overnight])[3]?.context).toBe("across 1 night");
  });
});

describe("nightWith / elsewhere", () => {
  it("points a night without the data at the newest other night that has it", () => {
    expect(nightWith(nights, "train", janitor.slug)).toEqual({ slug: overnight.slug, date: expect.any(String) });
    expect(nightWith(nights, "train", overnight.slug)).toBeUndefined();
    expect(nightWith(nights, "sonar", overnight.slug)?.slug).toBe(janitor.slug);
    expect(nightWith(nights, "security", janitor.slug)).toBeUndefined();
  });

  it("collects every section another night has", () => {
    expect(Object.keys(elsewhere(nights, janitor.slug))).toEqual(["train"]);
    expect(Object.keys(elsewhere(nights, overnight.slug))).toEqual(["sonar"]);
    expect(elsewhere([], "x")).toEqual({});
  });
});
