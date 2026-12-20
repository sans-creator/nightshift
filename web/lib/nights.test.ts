import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Summary } from "../../src/agents/summary.js";
import { findNight, loadNights, nightBlurb, nightsDir, sortNights, type Night } from "./nights.js";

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

  it("loads the committed evidence: overnight and janitor nights, janitor newest", () => {
    const nights = loadNights({}, join(import.meta.dirname, ".."));
    expect(nights.map((n) => n.slug)).toEqual(["2026-12-19-janitor", "2026-12-18-overnight"]);
    expect(nights[0]?.summary.janitor?.filter((row) => row.status === "fixed")).toHaveLength(3);
    expect(nights[1]?.summary.hero.prsOpened).toBe(29);
    expect(JSON.stringify(nights)).not.toMatch(/squ_|ghp_|sk-|SONAR_TOKEN/);
  });
});

describe("nightBlurb", () => {
  const base = { night: { startedAt: "2026-12-19T10:00:00Z" }, hero: { prsOpened: 1, needsYou: 1 } } as Summary;
  it("pluralises and mentions Sonar fixes only when there are some", () => {
    expect(nightBlurb(base)).toBe("19 Dec 2026: 1 PR opened, 1 needs you");
    const many = { ...base, hero: { prsOpened: 29, needsYou: 8 }, janitor: [{ status: "fixed" }, { status: "fixed" }, { status: "failed" }] } as Summary;
    expect(nightBlurb(many)).toBe("19 Dec 2026: 29 PRs opened, 2 Sonar issues fixed, 8 need you");
    expect(nightBlurb({ ...many, janitor: [{ status: "fixed" }] } as Summary)).toContain("1 Sonar issue fixed");
  });
});
