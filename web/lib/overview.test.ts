import { describe, expect, it } from "vitest";
import type { Summary } from "../../src/agents/summary.js";
import type { Night } from "./nights.js";
import { allNightsTotals, elsewhere, morningAction, nightWith, overviewTiles, sectionSource } from "./overview.js";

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

  it("borrows a section the home night lacks from the newest night that has it", () => {
    expect(sectionSource(nights, "train", janitor)).toEqual({ summary: overnight.summary, from: { slug: overnight.slug, date: "18 Dec 2026" } });
    expect(sectionSource(nights, "train", overnight)).toEqual({ summary: overnight.summary, from: undefined });
    expect(sectionSource(nights, "security", janitor)).toEqual({ summary: janitor.summary, from: undefined });
  });

  it("collects every section another night has", () => {
    expect(Object.keys(elsewhere(nights, janitor.slug))).toEqual(["train"]);
    expect(Object.keys(elsewhere(nights, overnight.slug))).toEqual(["sonar"]);
    expect(elsewhere([], "x")).toEqual({});
  });
});

describe("morningAction", () => {
  const audit = (total: number, critical: number) => ({ critical, high: total - critical, moderate: 0, low: 0, total });
  const row = (number: number) => ({ number, title: `t${number}`, url: `https://x/pull/${number}`, packages: [], byTirion: false });
  const train = { status: "done", prUrl: "https://github.com/o/r/pull/50", included: [row(1), row(2)], excluded: [], diffs: [], auditBefore: audit(174, 9), auditAfter: audit(122, 6) };
  const trainNight = night("2026-12-21", { train } as Partial<Summary>);
  const needy = (count: number) => Array.from({ length: count }, (_, index) => ({ pkg: `p${index}`, from: "1", to: "2", bump: "major", status: "failed", needsYou: true, fixedByTirion: false, rolledBack: false }));
  const home = night("2026-12-19", { items: needy(4) } as Partial<Summary>);

  it("leads with the newest train PR from another night and the home night's needs-you", () => {
    expect(morningAction([trainNight, home, overnight], home)).toEqual({
      headline: "1 merge-train PR ready to review: 2 upgrades, npm audit 174 → 122, critical 9 → 6 · 4 need you",
      prUrl: "https://github.com/o/r/pull/50",
      prLabel: "PR #50",
      needs: 4,
      from: { slug: "2026-12-21", date: "21 Dec 2026" },
    });
  });

  it("uses the home night's own train, without a from", () => {
    const own = night("2026-12-20", { train: { ...train, included: [row(1)], auditBefore: undefined }, items: needy(1) } as Partial<Summary>);
    expect(morningAction([trainNight, own], own)).toMatchObject({ headline: "1 merge-train PR ready to review: 1 upgrade · 1 needs you", needs: 1, from: undefined });
  });

  it("says nothing needs you when that is true", () => {
    expect(morningAction([trainNight, janitor], janitor)?.headline).toBe("1 merge-train PR ready to review: 2 upgrades, npm audit 174 → 122, critical 9 → 6 · nothing needs you");
  });

  it("is undefined when no night opened a train PR", () => {
    expect(morningAction([home], home)).toBeUndefined();
    expect(morningAction([janitor, overnight], janitor)).toBeUndefined();
    const empty = night("2026-12-21", { train: { ...train, included: [] } } as Partial<Summary>);
    expect(morningAction([empty, home], home)).toBeUndefined();
  });
});
