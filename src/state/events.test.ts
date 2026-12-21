import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendEvent, readEvents, summarise, type NightEvent } from "./events.js";

let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nightshift-events-"));
  path = join(dir, "nested", "events.jsonl");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const common = { runId: "night-1", agent: "upgrader" } as const;
const axios = { pkg: "axios", from: "0.27.2", to: "1.7.9", bump: "major" } as const;

function at(ts: string, rest: Record<string, unknown>): NightEvent {
  return { ...common, ts, ...rest } as NightEvent;
}

const ts = "2026-12-19T23:14:02Z";
const allTypes: NightEvent[] = [
  at(ts, { type: "job_started" }),
  at(ts, { type: "queue_built", count: 3 }),
  at(ts, { type: "item_started", ...axios, index: 1, total: 3 }),
  at(ts, { type: "installed", ...axios, durationMs: 10 }),
  at(ts, { type: "tests_passed", ...axios, durationMs: 10 }),
  at(ts, { type: "tests_failed", ...axios, attempt: 1, message: "3 failed", costUsd: 0.012 }),
  at(ts, { type: "tirion_fix_started", ...axios, sessionId: "s1" }),
  at(ts, { type: "tirion_fix_done", ...axios, sessionId: "s1", costUsd: 0.1 }),
  at(ts, { type: "sonar_passed", ...axios }),
  at(ts, { type: "sonar_failed", ...axios, message: "new vulnerability" }),
  at(ts, { type: "pr_opened", ...axios, prUrl: "https://github.com/o/r/pull/1" }),
  at(ts, { type: "item_skipped", ...axios, message: "too risky" }),
  at(ts, { type: "item_failed", ...axios, message: "crashed" }),
  at(ts, { type: "resumed", message: "Resuming from item 7/23", index: 7, total: 23 }),
  at(ts, { type: "job_finished" }),
  at(ts, { type: "heartbeat" }),
  at(ts, { type: "baseline_failed", branch: "master", message: "master is red before any upgrade: x" }),
  at(ts, { type: "tirion_review_done", ...axios, outcome: "no-change", note: "Nothing to change.", costUsd: 0.1 }),
  at(ts, { type: "patrol_cycle_started", cycle: 1 }),
  at(ts, { type: "patrol_cycle_done", cycle: 1, queued: 2, message: "queued 2" }),
  at(ts, { type: "orphan_killed", pkg: "x", pid: 42 }),
  at(ts, { type: "orphan_check_skipped", pkg: "x", message: "pid reused" }),
  at(ts, { type: "sonar_feedback_started", ...axios, sessionId: "s1", issueKeys: ["K1"] }),
  at(ts, { type: "sonar_feedback_done", ...axios, sessionId: "s1", issueKeys: ["K1"], costUsd: 0.1 }),
  at(ts, { type: "warning", pkg: "x", message: "installed 1 but package.json pins 2" }),
  at(ts, { type: "package_unclassified", pkg: "x", message: "invalid-semver (current 1, latest 2)" }),
  at(ts, { type: "tirion_unavailable", reason: "rate limited" }),
  at(ts, { type: "tirion_session_resumed", ...axios, sessionId: "s1" }),
];

describe("appendEvent", () => {
  it("creates the log 0600 in a 0700 directory", async () => {
    expect(await appendEvent(allTypes[0]!, path)).toEqual({ ok: true });
    expect(statSync(join(dir, "nested")).mode & 0o777).toBe(0o700);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("accepts every event type, one newline-terminated line each", async () => {
    for (const event of allTypes) {
      expect(await appendEvent(event, path)).toEqual({ ok: true });
    }
    const raw = readFileSync(path, "utf8");
    expect(raw.endsWith("\n")).toBe(true);
    expect(raw.split("\n")).toHaveLength(allTypes.length + 1);
    const { events, malformed } = await readEvents(path);
    expect(malformed).toBe(0);
    expect(events.map((event) => event.type)).toEqual(allTypes.map((event) => event.type));
  });

  it.each([
    ["unknown type", { type: "nope" }],
    ["bad timestamp", { type: "heartbeat", ts: "yesterday" }],
    ["missing sessionId", { type: "tirion_fix_started", ...axios }],
    ["missing pkg", { type: "item_started" }],
    ["missing reason", { type: "item_skipped", ...axios }],
    ["bad bump", { type: "installed", ...axios, bump: "huge", durationMs: 1 }],
  ])("rejects %s without writing", async (_name, over) => {
    const result = await appendEvent(at(ts, over), path);
    expect(result.ok).toBe(false);
    expect((await readEvents(path)).events).toHaveLength(0);
  });

  it("does not interleave concurrent writers", async () => {
    const writes = Array.from({ length: 50 }, (_, i) =>
      appendEvent(at(ts, { type: "queue_built", count: i }), path),
    );
    await Promise.all(writes);
    const { events, malformed } = await readEvents(path);
    expect(malformed).toBe(0);
    expect(events).toHaveLength(50);
  });
});

describe("readEvents", () => {
  it("returns nothing for a missing file", async () => {
    expect(await readEvents(path)).toEqual({ events: [], malformed: 0 });
  });

  it("skips and counts a torn final line and other garbage", async () => {
    await appendEvent(at(ts, { type: "heartbeat" }), path);
    appendFileSync(path, "\n{\"not\":\"an event\"}\n");
    appendFileSync(path, '{"ts":"2026-12-19T23:1');
    const { events, malformed } = await readEvents(path);
    expect(events).toHaveLength(1);
    expect(malformed).toBe(2);
  });

  it("rethrows unexpected read errors", async () => {
    await expect(readEvents(dir)).rejects.toThrow();
  });
});

describe("summarise", () => {
  const other = { pkg: "lodash", from: "4.17.20", to: "4.17.21", bump: "patch" };
  const third = { pkg: "left-pad", from: "1.0.0", to: "2.0.0", bump: "major" };
  const night: NightEvent[] = [
    at("2026-12-19T22:00:00Z", { type: "job_started" }),
    at("2026-12-19T22:00:01Z", { type: "item_started", ...other }),
    at("2026-12-19T22:10:00Z", { type: "pr_opened", ...other, prUrl: "u1" }),
    at("2026-12-19T22:11:00Z", { type: "item_started", ...axios }),
    at("2026-12-19T22:12:00Z", { type: "tests_failed", ...axios, message: "x", costUsd: 0.01 }),
    at("2026-12-19T22:13:00Z", { type: "tirion_fix_started", ...axios, sessionId: "s1" }),
    at("2026-12-19T22:14:00Z", { type: "resumed", message: "Resuming from item 2/3" }),
    at("2026-12-19T22:15:00Z", { type: "tirion_session_resumed", ...axios, sessionId: "s1" }),
    at("2026-12-19T22:20:00Z", { type: "tirion_fix_done", ...axios, sessionId: "s1", costUsd: 0.5 }),
    at("2026-12-19T22:21:00Z", { type: "pr_opened", ...axios, prUrl: "u2" }),
    at("2026-12-19T22:22:00Z", { type: "item_skipped", ...third, message: "risky" }),
    at("2026-12-20T04:12:00Z", { type: "job_finished" }),
  ];

  it("derives the report figures in one pass", () => {
    expect(summarise(night)).toEqual({
      runId: "night-1",
      durationMs: 6 * 3_600_000 + 12 * 60_000,
      packagesSeen: 3,
      upgraded: 2,
      fixedByTirion: 1,
      skipped: 1,
      failed: 0,
      totalCostUsd: 0.51,
      resumes: ["2026-12-19T22:14:00Z"],
    });
  });

  it("lets a later outcome override an earlier one and counts failures", () => {
    const events = [
      at(ts, { type: "item_failed", ...axios, message: "boom" }),
      at(ts, { type: "item_failed", ...other, message: "boom" }),
      at(ts, { type: "pr_opened", ...other, prUrl: "u" }),
    ];
    expect(summarise(events)).toMatchObject({ failed: 1, upgraded: 1 });
  });

  it("handles an empty log", () => {
    expect(summarise([])).toMatchObject({ durationMs: 0, packagesSeen: 0, runId: undefined });
  });
});

describe("security fields", () => {
  const advisory = { id: "GHSA-1", severity: "critical", title: "t", url: "u", certainty: "resolved" };

  it("are optional on item_started, pr_opened and item_skipped and old events still load", async () => {
    const events = [
      at(ts, { type: "item_started", ...axios }),
      at(ts, { type: "item_started", ...axios, severity: "critical", advisories: [advisory] }),
      at(ts, { type: "pr_opened", ...axios, prUrl: "https://x/1", severity: "high", advisories: [advisory] }),
      at(ts, { type: "item_skipped", ...axios, message: "m", severity: "low", advisories: [advisory] }),
    ];
    for (const event of events) {
      expect(await appendEvent(event, path)).toEqual({ ok: true });
    }
    expect((await readEvents(path)).events).toHaveLength(4);
  });

  it("rejects an unknown severity", async () => {
    const bad = at(ts, { type: "item_started", ...axios, severity: "scary" });
    expect((await appendEvent(bad, path)).ok).toBe(false);
  });
});
