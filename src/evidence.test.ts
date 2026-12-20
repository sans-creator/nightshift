import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { computeStats, humanDuration, parseEvents, statsForFile } from "./evidence.js";

const ROOT = join(import.meta.dirname, "..", "evidence");
const runs = readdirSync(ROOT, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);

describe("computeStats", () => {
  it("measures duration, longest gap and counts", () => {
    const events = parseEvents(
      '{"ts":"2026-01-01T00:00:00.000Z","type":"a"}\n{"ts":"2026-01-01T00:01:00.000Z","type":"b"}\n\n{"ts":"2026-01-01T00:01:30.000Z","type":"a"}\n',
    );
    expect(computeStats(events)).toEqual({
      events: 3,
      start: "2026-01-01T00:00:00.000Z",
      end: "2026-01-01T00:01:30.000Z",
      durationMs: 90_000,
      maxGapMs: 60_000,
      maxGapAfter: "2026-01-01T00:00:00.000Z",
      counts: { a: 2, b: 1 },
    });
  });

  it("rejects an empty log", () => {
    expect(() => computeStats([])).toThrow("no events");
  });
});

describe("humanDuration", () => {
  it("formats minutes and hours", () => {
    expect(humanDuration(300_002)).toBe("5m 00s");
    expect(humanDuration(22_519_627)).toBe("6h 15m 19s");
  });
});

describe("committed evidence", () => {
  const readme = readFileSync(join(ROOT, "README.md"), "utf8");

  it("has at least one run of 6h or more, per the hackathon rule", () => {
    expect(runs.length).toBeGreaterThanOrEqual(2);
    for (const run of runs) expect(statsForFile(join(ROOT, run, "events.jsonl")).durationMs).toBeGreaterThanOrEqual(6 * 3_600_000);
  });

  it.each(runs)("%s: README numbers match events.jsonl and summary.json", (run) => {
    const stats = statsForFile(join(ROOT, run, "events.jsonl"));
    const summary = JSON.parse(readFileSync(join(ROOT, run, "summary.json"), "utf8")) as { night: { durationMs: number } };
    const section = readme.slice(readme.indexOf(`### ${run}`));
    expect(section).toContain(stats.start);
    expect(section).toContain(stats.end);
    expect(section).toContain(`${stats.durationMs} ms`);
    expect(section).toContain(`${stats.maxGapMs} ms`);
    expect(section).toContain(`${stats.events} events`);
    for (const [type, count] of Object.entries(stats.counts)) expect(section).toContain(`| \`${type}\` | ${count} |`);
    expect(Math.abs(summary.night.durationMs - stats.durationMs)).toBeLessThan(60_000);
  });

  it.each(runs)("%s: has no secrets, emails or absolute paths", (run) => {
    for (const file of ["events.jsonl", "summary.json"]) {
      const text = readFileSync(join(ROOT, run, file), "utf8");
      expect(text).not.toMatch(/squ_|sqp_|ghp_|gho_|github_pat_|mongodb:\/\/|\/root|\.secrets|[\w.+-]+@[\w-]+\.[a-z]{2,}/);
    }
  });
});
