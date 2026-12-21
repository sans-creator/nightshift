import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Summary } from "../../src/agents/summary.js";
import { elsewhere } from "./overview.js";
import { findNight, homeNight, loadNights, nightBlurb, nightsDir, sortNights, type Night } from "./nights.js";

let dir = "";
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
});

const night = (slug: string, startedAt: string): Night => ({ slug, summary: { night: { startedAt } } as Summary });
const write = (slug: string, body: unknown): void => {
  mkdirSync(join(dir, slug), { recursive: true });
  writeFileSync(join(dir, slug, "summary.json"), JSON.stringify(body));
};

describe("nightsDir", () => {
  it("prefers NIGHTS_DIR, else ../evidence", () => {
    expect(nightsDir({ NIGHTS_DIR: "/x/n" }, "/w/web")).toBe("/x/n");
    expect(nightsDir({}, "/w/web")).toBe(resolve("/w/web", "../evidence"));
  });
});

describe("sortNights / findNight", () => {
  it("sorts newest first, ties by slug", () => {
    const sorted = sortNights([night("a", "2026-12-18T10:00:00Z"), night("b", "2026-12-19T10:00:00Z"), night("c", "2026-12-18T10:00:00Z")]);
    expect(sorted.map((n) => n.slug)).toEqual(["b", "c", "a"]);
    expect(findNight(sorted, "c")?.slug).toBe("c");
    expect(findNight(sorted, "zzz")).toBeUndefined();
  });

  it("homeNight skips a train-only night, unless it is the only one", () => {
    const full = { slug: "full", summary: { hero: { packagesChecked: 3 }, items: [] } as unknown as Summary };
    const train = { slug: "train", summary: { hero: { packagesChecked: 0 }, items: [], train: { status: "done", included: [], excluded: [], diffs: [] } } as unknown as Summary };
    expect(homeNight([train, full])?.slug).toBe("full");
    expect(homeNight([train])?.slug).toBe("train");
    expect(homeNight([])).toBeUndefined();
  });
});

describe("loadNights", () => {
  it("loads every folder with a summary.json, newest first, ignoring the rest", () => {
    dir = mkdtempSync(join(tmpdir(), "ns-nights-"));
    write("old", { night: { startedAt: "2026-12-18T10:00:00Z" } });
    write("new", { night: { startedAt: "2026-12-19T10:00:00Z" } });
    mkdirSync(join(dir, "empty"));
    writeFileSync(join(dir, "README.md"), "x");
    expect(loadNights({ NIGHTS_DIR: dir }, "/").map((n) => n.slug)).toEqual(["new", "old"]);
  });

  it("fails loudly when the directory is missing or empty", () => {
    dir = mkdtempSync(join(tmpdir(), "ns-nights-"));
    expect(() => loadNights({ NIGHTS_DIR: dir }, "/")).toThrow("No summary.json");
    expect(() => loadNights({ NIGHTS_DIR: join(dir, "nope") }, "/")).toThrow("No nights directory");
  });

  it("loads the committed evidence: merge train newest, then janitor and overnight; home is the janitor night", () => {
    const nights = loadNights({}, join(import.meta.dirname, ".."));
    expect(nights.map((n) => n.slug)).toEqual(["2026-12-21-merge-train", "2026-12-19-janitor", "2026-12-18-overnight"]);
    expect(nights[0]?.summary.train).toMatchObject({ prUrl: "https://github.com/sans-creator/node-express-boilerplate/pull/50", auditBefore: { total: 174 }, auditAfter: { total: 122 } });
    expect(homeNight(nights)?.slug).toBe("2026-12-19-janitor");
    const links = elsewhere(nights, "2026-12-19-janitor");
    expect([links.train?.slug, links.security?.slug]).toEqual(["2026-12-21-merge-train", "2026-12-21-merge-train"]);
    expect(nights[1]?.summary.janitor?.filter((row) => row.status === "fixed")).toHaveLength(3);
    expect(nights[2]?.summary.hero.prsOpened).toBe(29);
    expect(JSON.stringify(nights)).not.toMatch(/squ_|ghp_|sk-|SONAR_TOKEN/);
  });
});

describe("nightBlurb", () => {
  const base = { night: { startedAt: "2026-12-19T10:00:00Z", durationMs: 33 * 60_000 }, hero: { packagesChecked: 1, prsOpened: 1, fixedByTirion: 1, needsYou: 1 } } as Summary;
  it("gives date, duration and the night's own headline", () => {
    expect(nightBlurb(base)).toBe("19 Dec 2026 · 33m: 1 package checked, 1 PR opened, 1 fixed by Tirion, 1 needs you");
    const many = { ...base, hero: { ...base.hero, prsOpened: 29, needsYou: 8 } } as Summary;
    expect(nightBlurb(many)).toContain("29 PRs opened");
  });
  it("leads with Sonar fixes on a janitor-only night", () => {
    const janitor = { ...base, hero: { packagesChecked: 39, prsOpened: 0, fixedByTirion: 0, needsYou: 4 }, night: { ...base.night, durationMs: 22_500_000 }, janitor: [{ status: "fixed" }, { status: "fixed" }, { status: "fixed" }, { status: "failed" }] } as Summary;
    expect(nightBlurb(janitor)).toBe("19 Dec 2026 · 6h 15m: 39 packages checked, 3 Sonar issues fixed by Tirion, 4 need you");
  });
});
