import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { NightEvent } from "../state/events.js";
import type { RunState } from "../state/state.js";
import { buildSummary, summarySchema, trainOf } from "./summary.js";

const fixture = (name: string): string => readFileSync(join(import.meta.dirname, "__fixtures__", name), "utf8");
const realEvents = fixture("run4.events.jsonl").trim().split("\n").map((line) => JSON.parse(line) as NightEvent);
const realState = JSON.parse(fixture("run4.state.json")) as RunState;
const runId = realState.runId;

const at = (minute: number): string => `2026-12-18T09:${String(40 + minute).padStart(2, "0")}:00.000Z`;
const item = (number: number) => ({ prNumber: number, prTitle: `bump ${number}`, prUrl: `https://x/pull/${number}`, packages: [{ pkg: `p${number}`, from: "1.0.0", to: "2.0.0" }] });
const counts = (total: number, critical: number) => ({ critical, high: total - critical, moderate: 0, low: 0, total });

const TRAIN: NightEvent[] = [
  { ts: at(0), runId, agent: "system", type: "train_started", branch: "nightshift/merge-train-2026-12-18", base: "master", count: 3 },
  { ts: at(1), runId, agent: "system", type: "train_item_added", ...item(3), severity: "critical", bump: "minor", byTirion: false },
  { ts: at(2), runId, agent: "system", type: "train_item_excluded", ...item(4), message: "tests fail: a › b" },
  { ts: at(3), runId, agent: "system", type: "train_item_added", ...item(5), byTirion: true, note: "Rounded\nthe totals.", costUsd: 0.5 },
  {
    ts: at(4), runId, agent: "system", type: "train_done", message: "opened", included: 2, excluded: 1, branch: "nightshift/merge-train-2026-12-18",
    prUrl: "https://x/pull/9", auditBefore: counts(107, 10), auditAfter: counts(23, 0), diffs: [{ metric: "bugs", baseline: 0, candidate: 0, regressed: false }],
  },
];

describe("the merge train in the summary", () => {
  it("folds the train events into an optional train block", () => {
    const summary = buildSummary([...realEvents, ...TRAIN], realState);
    expect(summarySchema.safeParse(summary).success).toBe(true);
    expect(summary.train).toEqual({
      status: "done",
      branch: "nightshift/merge-train-2026-12-18",
      prUrl: "https://x/pull/9",
      message: "opened",
      included: [
        { number: 3, title: "bump 3", url: "https://x/pull/3", packages: [{ pkg: "p3", from: "1.0.0", to: "2.0.0" }], severity: "critical", bump: "minor", byTirion: false },
        { number: 5, title: "bump 5", url: "https://x/pull/5", packages: [{ pkg: "p5", from: "1.0.0", to: "2.0.0" }], byTirion: true, note: "Rounded the totals." },
      ],
      excluded: [{ number: 4, title: "bump 4", url: "https://x/pull/4", packages: [{ pkg: "p4", from: "1.0.0", to: "2.0.0" }], reason: "tests fail: a › b" }],
      auditBefore: counts(107, 10),
      auditAfter: counts(23, 0),
      diffs: [{ metric: "bugs", baseline: 0, candidate: 0, regressed: false }],
    });
    expect(summary.timeline.at(-1)?.label).toBe("Merge train done: 2 in, 1 out, https://x/pull/9");
    expect(summary.timeline.map((row) => row.label)).toContain("Merge train: left out #4: tests fail: a › b");
  });

  it("shows a running train, and only the latest train of the night", () => {
    const rerun: NightEvent[] = [...TRAIN, { ts: at(5), runId, agent: "system", type: "train_started", branch: "b2", base: "master", count: 1 }, { ts: at(6), runId, agent: "system", type: "train_item_added", ...item(4), byTirion: false }];
    expect(trainOf(rerun)).toMatchObject({ status: "running", branch: "b2", included: [{ number: 4 }], excluded: [], diffs: [] });
    const decidedTwice: NightEvent[] = [TRAIN[0] as NightEvent, TRAIN[2] as NightEvent, { ts: at(7), runId, agent: "system", type: "train_item_added", ...item(4), byTirion: true }];
    expect(trainOf(decidedTwice)).toMatchObject({ included: [{ number: 4 }], excluded: [] });
  });

  it("leaves old summaries exactly as they were: no train key", () => {
    const summary = buildSummary(realEvents, realState);
    expect("train" in summary).toBe(false);
    expect(trainOf(realEvents)).toBeUndefined();
  });

  it("parses every committed evidence summary unchanged", () => {
    const root = join(import.meta.dirname, "..", "..", "evidence");
    const files = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && existsSync(join(root, entry.name, "summary.json")))
      .map((entry) => join(root, entry.name, "summary.json"));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      expect(summarySchema.parse(raw)).toEqual(raw);
      // Only a merge train night (it ships train.json) carries the optional train block; older summaries stay without it.
      const trainNight = existsSync(join(file, "..", "train.json"));
      expect(Object.hasOwn(raw, "train")).toBe(trainNight);
    }
  });
});
