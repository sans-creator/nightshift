import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadSummary, pickSummaryPath } from "./load.js";

let dir = "";
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
});

describe("pickSummaryPath", () => {
  it("prefers SUMMARY_PATH, then ../data/summary.json, else the demo", () => {
    expect(pickSummaryPath({ SUMMARY_PATH: "/x/s.json" }, "/w", () => true)).toBe("/x/s.json");
    expect(pickSummaryPath({}, "/w/web", () => true)).toBe(resolve("/w/web", "../data/summary.json"));
    expect(pickSummaryPath({}, "/w/web", () => false)).toBe("/w/web/demo/summary.json");
  });
});

describe("loadSummary", () => {
  it("reads the file it picked, falling back to the committed demo", () => {
    dir = mkdtempSync(join(tmpdir(), "ns-web-"));
    mkdirSync(join(dir, "demo"));
    writeFileSync(join(dir, "demo", "summary.json"), '{"hero":{"prsOpened":7}}');
    expect(loadSummary({}, dir).hero.prsOpened).toBe(7);
  });

  it("loads the real committed demo snapshot", () => {
    const demo = loadSummary({ SUMMARY_PATH: "/nonexistent/summary.json" }, join(import.meta.dirname, ".."));
    expect(demo.items.length).toBeGreaterThan(0);
    expect(JSON.stringify(demo)).not.toMatch(/squ_|ghp_|sk-|SONAR_TOKEN/);
  });
});
