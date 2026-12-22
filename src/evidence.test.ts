import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { computeStats, humanDuration, parseEvents, statsForFile } from "./evidence.js";

const ROOT = join(import.meta.dirname, "..", "runs");
const dirs = readdirSync(ROOT, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
/** Merge trains ship a train.json; 6-hour runs ship a summary.json; the crash drills ship only events.jsonl and run.log. */
const trains = dirs.filter((dir) => existsSync(join(ROOT, dir, "train.json")));
const runs = dirs.filter((dir) => !trains.includes(dir) && existsSync(join(ROOT, dir, "summary.json")));
const drills = dirs.filter((dir) => !runs.includes(dir) && !trains.includes(dir));
const SECRETS = /squ_|sqp_|ghp_|gho_|github_pat_|mongodb:\/\/|\/root|\.secrets|[\w.+-]+@[\w-]+\.[a-z]{2,}/;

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

describe("committed runs/ folder", () => {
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
      expect(text).not.toMatch(SECRETS);
    }
  });
});

describe("merge train evidence", () => {
  const readme = readFileSync(join(ROOT, "README.md"), "utf8");
  type Audit = Record<"critical" | "high" | "moderate" | "low" | "total", number>;
  type Done = { type: string; included: number; excluded: number; superseded: number; heldBack: number; prUrl: string; auditBefore: Audit; auditAfter: Audit };
  const read = (dir: string, file: string) => readFileSync(join(ROOT, dir, file), "utf8");
  const doneOf = (dir: string) => (parseEvents(read(dir, "events.jsonl")) as unknown as Done[]).find((event) => event.type === "train_done");

  it("has the merge train night", () => {
    expect(trains).toEqual(["2026-12-21-merge-train"]);
  });

  it.each(trains)("%s: README numbers match events.jsonl, train.json and summary.json", (dir) => {
    const stats = statsForFile(join(ROOT, dir, "events.jsonl"));
    const section = readme.slice(readme.indexOf(`### ${dir}`));
    for (const value of [stats.start, stats.end, `${stats.durationMs} ms`, `${stats.maxGapMs} ms`, `${stats.events} events`]) expect(section).toContain(value);
    for (const [type, count] of Object.entries(stats.counts)) expect(section).toContain(`| \`${type}\` | ${count} |`);
    const done = doneOf(dir);
    expect(done).toBeDefined();
    const train = JSON.parse(read(dir, "train.json")) as { prUrl: string; baseline: { audit: Audit }; entries: Array<{ status: string }> };
    const status = (name: string) => train.entries.filter((entry) => entry.status === name).length;
    const rows: Array<[string, number, number | undefined]> = [
      ["included", status("added"), done?.included],
      ["left out (conflict)", status("excluded"), done?.excluded],
      ["superseded", status("superseded"), done?.superseded],
      ["held back: Sonar", status("held"), done?.heldBack],
    ];
    for (const [label, count, fromEvent] of rows) {
      expect(fromEvent).toBe(count);
      expect(section).toContain(`| ${label} | ${count} |`);
    }
    expect(train.prUrl).toBe(done?.prUrl);
    expect(train.baseline.audit).toEqual(done?.auditBefore);
    for (const severity of ["critical", "high", "moderate", "low", "total"] as const) {
      expect(section).toContain(`| ${severity} | ${done?.auditBefore[severity]} | ${done?.auditAfter[severity]} |`);
    }
    const summary = JSON.parse(read(dir, "summary.json")) as { night: { durationMs: number }; train: { prUrl: string; included: unknown[]; excluded: unknown[] } };
    expect(summary.train.prUrl).toBe(done?.prUrl);
    expect(summary.train.included).toHaveLength(status("added"));
    expect(summary.train.excluded).toHaveLength(train.entries.length - status("added"));
    expect(Math.abs(summary.night.durationMs - stats.durationMs)).toBeLessThan(60_000);
  });

  it.each(trains)("%s: has no secrets, emails or absolute paths", (dir) => {
    for (const file of ["events.jsonl", "run.log", "train.json", "diagnoses.json", "summary.json"]) expect(read(dir, file)).not.toMatch(SECRETS);
  });
});

describe("crash recovery evidence", () => {
  const readme = readFileSync(join(ROOT, "README.md"), "utf8");
  const section = readme.slice(readme.indexOf("## Crash recovery"));
  type Ev = { ts: string; type: string; sessionId?: string; message?: string };
  const load = (dir: string) => parseEvents(readFileSync(join(ROOT, dir, "events.jsonl"), "utf8")) as Ev[];
  const log = (dir: string) => readFileSync(join(ROOT, dir, "run.log"), "utf8");
  const resumedOf = (events: Ev[]) => {
    const index = events.findIndex((event) => event.type === "resumed");
    return { index, resumed: events[index], before: events[index - 1] };
  };

  it("has the three drills", () => {
    expect(drills).toEqual(["2026-12-18-orphan-reaped", "2026-12-18-pull-the-plug", "2026-12-18-window-crash"]);
  });

  it.each(drills)("%s: README states the resumed event and the last event before the crash", (dir) => {
    const { resumed, before } = resumedOf(load(dir));
    expect(resumed).toBeDefined();
    expect(section).toContain(`| \`${dir}\` | ${before?.ts} (\`${before?.type}\``);
    expect(section).toContain(`| ${resumed?.ts} |`);
    expect(log(dir)).toContain("is gone; treating it as crashed and recovering");
    expect(Date.parse(resumed?.ts ?? "")).toBeGreaterThan(Date.parse(before?.ts ?? ""));
  });

  it.each(["2026-12-18-pull-the-plug", "2026-12-18-orphan-reaped"])("%s: the same Tirion session continues after the restart", (dir) => {
    const events = load(dir);
    const { resumed } = resumedOf(events);
    expect(resumed?.message).toContain("1 with a resumable Tirion session");
    const started = events.find((event) => event.type === "tirion_fix_started");
    const continued = events.find((event) => event.type === "tirion_session_resumed");
    expect(started?.sessionId).toBeTruthy();
    expect(continued?.sessionId).toBe(started?.sessionId);
    expect(Date.parse(continued?.ts ?? "")).toBeGreaterThan(Date.parse(resumed?.ts ?? ""));
    expect(section).toContain(`\`${started?.sessionId}\` (\`tirion_fix_started\`), same id in \`tirion_session_resumed\` at ${continued?.ts}`);
  });

  it("orphan-reaped: the orphaned process group is killed before the run resumes", () => {
    const lines = log("2026-12-18-orphan-reaped").trim().split("\n");
    const reaped = lines.findIndex((line) => /^killing orphaned child process group \d+ left by the crashed run$/.test(line));
    expect(reaped).toBeGreaterThan(0);
    expect(lines[reaped + 1]).toMatch(/^resumed run /);
    expect(section).toContain(lines[reaped]?.replace("killing", '"killing').concat('"') ?? "");
  });

  it("window-crash: resumes at the next patrol cycle after a crash during the wait", () => {
    const events = load("2026-12-18-window-crash");
    const { resumed, before } = resumedOf(events);
    expect(before?.type).toBe("patrol_cycle_done");
    expect(resumed?.message).toContain("Resumed after a crash during the patrol wait: next cycle 2 at 13:43:52 UTC");
    const cycles = events.filter((event) => event.type === "patrol_cycle_started");
    expect(cycles).toHaveLength(2);
    expect(cycles[1]?.ts.startsWith("2026-12-18T13:43:52")).toBe(true);
    expect(events.at(-1)?.type).toBe("job_finished");
  });

  it.each(drills)("%s: has no secrets, emails or absolute paths", (dir) => {
    for (const file of ["events.jsonl", "run.log"]) {
      expect(readFileSync(join(ROOT, dir, file), "utf8")).not.toMatch(SECRETS);
    }
  });
});
