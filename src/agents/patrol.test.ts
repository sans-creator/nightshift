import { afterEach, describe, expect, it } from "vitest";
import { cycleEventSeen, newerVersionsJob, nightEnd, patrolExecutionId, reportCycle, runPatrolJobs, runPatrolWindow, waitUntil } from "./patrol.js";
import { makeHarness, type Harness } from "./test-support.js";

let h: Harness;
afterEach(() => h?.cleanup());

const HOUR = 3_600_000;
const MIN = 60_000;

/** A harness whose clock only moves when the code sleeps. */
async function withClock(startOffsetMs: number, config: Record<string, number> = {}): Promise<{ now: () => number; slept: number[] }> {
  h = await makeHarness();
  const slept: number[] = [];
  let clock = Date.parse(h.ctx.holder.state.startedAt) + startOffsetMs;
  h.ctx.now = () => new Date(clock);
  h.ctx.sleep = async (ms) => {
    slept.push(ms);
    clock += ms;
  };
  h.ctx.config = { ...h.ctx.config, NIGHT_WINDOW_HOURS: 6, PATROL_INTERVAL_MIN: 30, ...config };
  return { now: () => clock, slept };
}

const outdatedWith = (...latest: string[]) => ({
  ok: true as const,
  durationMs: 1,
  unclassified: [],
  packages: latest.map((version) => ({ name: "axios", current: "1.7.9", wanted: "1.7.9", latest: version, bump: "patch" as const })),
});

describe("night window", () => {
  it("ends at the persisted start plus the window, so a resume keeps the original end", async () => {
    await withClock(HOUR);
    const end = nightEnd(h.ctx);
    expect(end).toBe(Date.parse("2026-12-17T00:00:00Z") + 6 * HOUR);
    h.ctx.now = () => new Date(end - 10 * MIN); // a restart much later in the night
    expect(nightEnd(h.ctx)).toBe(end);
  });

  it("runs a cycle every interval until the window ends, then stops", async () => {
    const clock = await withClock(HOUR);
    const cycles: number[] = [];
    await runPatrolWindow(h.ctx, async (n) => void cycles.push(n));
    expect(cycles).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(h.ctx.holder.state.patrol?.done).toBe(9);
    expect(clock.now()).toBe(nightEnd(h.ctx));
  });

  it("does not repeat finished cycles after a restart, and keeps the original next time", async () => {
    const clock = await withClock(5 * HOUR);
    const next = new Date(clock.now() + 10 * MIN).toISOString();
    h.ctx.holder.state = { ...h.ctx.holder.state, patrol: { done: 2, nextAt: next } };
    const cycles: number[] = [];
    await runPatrolWindow(h.ctx, async (n) => void cycles.push(n));
    expect(cycles[0]).toBe(3);
    expect(clock.slept.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(10 * MIN);
  });

  it("ends the night cleanly when the window ends in the middle of a wait", async () => {
    const clock = await withClock(6 * HOUR - 5 * MIN);
    const cycles: number[] = [];
    await runPatrolWindow(h.ctx, async (n) => void cycles.push(n));
    expect(cycles).toEqual([]);
    expect(clock.now()).toBe(nightEnd(h.ctx));
  });

  it("runs no patrol when the window is 0", async () => {
    await withClock(0, { NIGHT_WINDOW_HOURS: 0 });
    const cycles: number[] = [];
    await runPatrolWindow(h.ctx, async (n) => void cycles.push(n));
    expect(cycles).toEqual([]);
  });

  it("waits in short chunks and returns at once when the time has passed", async () => {
    const clock = await withClock(0);
    await waitUntil(h.ctx, clock.now() - 1);
    expect(clock.slept).toEqual([]);
    await waitUntil(h.ctx, clock.now() + 25_000);
    expect(clock.slept).toEqual([10_000, 10_000, 5000]);
  });

  it("names each cycle's kickoff with a stable id", async () => {
    h = await makeHarness();
    h.ctx.holder.state = { ...h.ctx.holder.state, instanceId: "ab12" };
    expect(patrolExecutionId(h.ctx, 3)).toBe("night-1-ab12-patrol-3");
  });
});

describe("patrol jobs", () => {
  it("queues a newer version of a package that already has an item, under the same rules", async () => {
    await withClock(0);
    h.tools.outdated.mockResolvedValue(outdatedWith("1.7.9", "1.7.10"));
    const outcome = await newerVersionsJob.run(h.ctx);
    expect(outcome).toEqual({ queued: 1, message: "queued axios 1.7.9 -> 1.7.10" });
    const items = h.ctx.holder.state.items;
    expect(items.map((i) => `${i.pkg}@${i.to}:${i.status}`)).toEqual(["axios@1.7.9:pending", "axios@1.7.10:pending"]);
    expect(await newerVersionsJob.run(h.ctx)).toEqual({ queued: 0, message: "no newer versions" });
  });

  it("reports an unreadable outdated list without queuing", async () => {
    await withClock(0);
    h.tools.outdated.mockResolvedValue({ ok: false, reason: "timeout", exitCode: null, stdout: "", stderr: "", durationMs: 1, truncated: false });
    expect(await newerVersionsJob.run(h.ctx)).toEqual({ queued: 0, message: "could not list outdated packages (timeout)" });
  });

  it("records what the cycle did in state", async () => {
    await withClock(0);
    h.tools.outdated.mockResolvedValue(outdatedWith("1.7.10"));
    const outcome = await runPatrolJobs(h.ctx, 4);
    expect(outcome.queued).toBe(1);
    expect(h.ctx.holder.state.patrol?.last).toMatchObject({ cycle: 4, queued: 1 });
    expect(h.ctx.holder.state.patrol?.last?.message).toContain("newer-versions: queued axios 1.7.9 -> 1.7.10; sonar-janitor: 0 open issue(s)");
  });
});

describe("cycle events", () => {
  it("are written once per cycle, even when a replayed cycle reports again", async () => {
    await withClock(0);
    await reportCycle(h.ctx, "patrol_cycle_started", 1);
    await reportCycle(h.ctx, "patrol_cycle_started", 1);
    await reportCycle(h.ctx, "patrol_cycle_done", 1, { queued: 0, message: "no newer versions" });
    expect(h.events().map((e) => e.type)).toEqual(["patrol_cycle_started", "patrol_cycle_done"]);
    expect(await cycleEventSeen(h.ctx, "patrol_cycle_started", 2)).toBe(false);
  });
});
