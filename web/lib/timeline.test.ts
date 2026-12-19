import { describe, expect, it } from "vitest";
import type { Marker } from "./format.js";
import { GAP_WIDTH_PCT, eventKind, laneDots, layoutTimeline, markerLabel, tipSide } from "./timeline.js";

const start = "2026-12-18T10:34:46Z";
const end = "2026-12-18T11:10:36Z";
const gap: Marker = { ts: "2026-12-18T11:03:10Z", kind: "gap", label: "x", durationMs: 26 * 60_000 };

describe("eventKind", () => {
  it("maps every family to a kind", () => {
    expect(["tests_failed", "tirion_fix_done", "sonar_feedback_done", "sonar_passed", "pr_opened", "item_skipped", "heartbeat", "tirion_unavailable", "janitor_issue_fixed", "janitor_issue_failed"].map(eventKind))
      .toEqual(["failure", "tirion", "tirion", "sonar", "pr", "skip", "info", "failure", "sonar", "failure"]);
  });
});

describe("layoutTimeline", () => {
  it("without gaps is linear and starts at 0", () => {
    const layout = layoutTimeline("2026-12-18T10:00:00Z", "2026-12-18T11:00:00Z", []);
    expect(layout.position("2026-12-18T10:30:00Z")).toBeCloseTo(50);
    expect(layout.position("2026-12-18T09:00:00Z")).toBe(0);
    expect(layout.bands).toEqual([]);
    expect(layout.ticks.map((t) => t.label)).toEqual(["10:00", "10:10", "10:20", "10:30", "10:40", "10:50", "11:00"]);
  });

  it("collapses a sleep gap into a fixed band and keeps the rest wide", () => {
    const layout = layoutTimeline(start, end, [gap]);
    expect(layout.bands).toEqual([{ left: expect.any(Number), width: GAP_WIDTH_PCT, label: "asleep 26m" }]);
    const before = layout.position("2026-12-18T10:37:00Z");
    const after = layout.position("2026-12-18T11:03:10Z");
    expect(after - before).toBeGreaterThan(GAP_WIDTH_PCT);
    expect(layout.position("2026-12-18T11:10:36Z")).toBeCloseTo(100);
    expect(layout.ticks.every((t) => t.pct <= 100)).toBe(true);
    expect(layout.ticks.some((t) => t.label === "10:45")).toBe(false);
  });

  it("copes with an empty span and gaps without a duration", () => {
    const layout = layoutTimeline(start, start, [{ ts: start, kind: "gap", label: "" }]);
    expect(layout.bands).toEqual([]);
    expect(layout.position(start)).toBe(0);
  });
});

describe("labels and dots", () => {
  it("labels markers and picks the tooltip side", () => {
    expect(markerLabel({ ts: start, kind: "resumed", label: "Resuming" })).toBe("resumed after crash");
    expect(markerLabel({ ts: start, kind: "orphan_killed", label: "Killed 7" })).toBe("Killed 7");
    expect(markerLabel(gap)).toBe("");
    expect(tipSide(10)).toBe("left");
    expect(tipSide(90)).toBe("right");
  });

  it("positions each event on its lane", () => {
    const layout = layoutTimeline("2026-12-18T10:00:00Z", "2026-12-18T11:00:00Z", []);
    const dots = laneDots([{ ts: "2026-12-18T10:30:00Z", lane: "scout", type: "pr_opened", label: "L" }], layout);
    expect(dots[0]).toMatchObject({ kind: "pr", pct: 50 });
  });
});
