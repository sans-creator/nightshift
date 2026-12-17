import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileDurableRunStore } from "@future-agi/omega-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONFIG, makeTools } from "./agents/test-support.js";
import { buildNight, recoverOnStartup, resolveRunId, startHeartbeat, submitOnce } from "./index.js";
import { readState, saveState } from "./state/state.js";

let dir: string;
const now = () => new Date("2026-12-17T23:14:00Z");
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nightshift-index-"));
  vi.stubEnv("OMEGA_HOME", join(dir, "omega-home"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const options = (over: Partial<typeof CONFIG> = {}) => ({
  config: { ...CONFIG, ...over },
  dataDir: dir,
  now,
  tools: makeTools(),
});

describe("trap guards", () => {
  it("(a) uses a FileDurableRunStore on data/runs.jsonl, not the in-memory default", async () => {
    const night = await buildNight(options());
    expect(night.store).toBeInstanceOf(FileDurableRunStore);
    expect(night.controller.store).toBe(night.store);
  });

  it("(b) gives the worker an idleTimeoutMs from configuration", async () => {
    const night = await buildNight(options({ WORKER_IDLE_TIMEOUT_SEC: 25200 }));
    expect(night.worker.idleTimeoutMs).toBe(25_200_000);
  });

  it("(c) derives an identical run id on two startups on the same date", async () => {
    const first = await buildNight(options());
    const second = await buildNight(options());
    expect(first.runId).toBe("night-2026-12-17");
    expect(second.runId).toBe(first.runId);
    expect(second.ctx.holder.state.runId).toBe(first.runId);
  });

  it("keeps the saved run id across midnight while the run is still running", async () => {
    await buildNight(options());
    expect(await resolveRunId(dir, new Date("2026-12-18T00:30:00Z"))).toBe("night-2026-12-17");
  });

  it("starts a new night's id once the previous run finished", async () => {
    const night = await buildNight(options());
    await saveState({ ...night.ctx.holder.state, status: "finished" }, dir);
    expect(await resolveRunId(dir, new Date("2026-12-18T22:00:00Z"))).toBe("night-2026-12-18");
  });
});

describe("one package through the Omega crew", () => {
  it("runs scout, upgrader, gatekeeper, reporter, then resubmission is a no-op", async () => {
    const night = await buildNight(options({ WORKER_IDLE_TIMEOUT_SEC: 0.3 }));
    expect(await recoverOnStartup(night)).toBe(false);
    expect(await submitOnce(night)).toBe(true);
    const result = await night.worker.run();
    expect(result.dispatched).toBe(1);

    const state = await readState(dir);
    expect(state?.status).toBe("finished");
    expect(state?.items).toMatchObject([{ pkg: "lodash", status: "done", prUrl: "https://github.com/o/r/pull/1" }]);
    const types = readFileSync(join(dir, "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => (JSON.parse(line) as { type: string }).type);
    expect(types).toEqual([
      "job_started", "queue_built", "item_started", "installed", "tests_passed", "sonar_passed", "pr_opened", "job_finished",
    ]);

    const restarted = await buildNight(options());
    expect(restarted.runId).toBe(night.runId);
    expect(await submitOnce(restarted)).toBe(false);
  });

  it("emits `resumed` naming the position after a crash", async () => {
    const night = await buildNight(options());
    const items = [{ pkg: "a", from: "1.0.0", to: "1.0.1", bump: "patch" as const, status: "in_progress" as const, attempts: 1, restartAttempts: 0, tirionCallsUsed: 0 }];
    night.ctx.holder.state = { ...night.ctx.holder.state, items };
    expect(await recoverOnStartup(night)).toBe(true);
    const line = JSON.parse(readFileSync(join(dir, "events.jsonl"), "utf8").trim()) as Record<string, unknown>;
    expect(line).toMatchObject({ type: "resumed", index: 1, total: 1 });
    expect(String(line["message"])).toContain("Resuming from item 1/1");
  });

  it("fails loudly in the orchestrator when the step throws (scout error)", async () => {
    const o = options({ WORKER_IDLE_TIMEOUT_SEC: 0.3 });
    o.tools.outdated.mockResolvedValue({ ok: false, reason: "timeout", exitCode: null, stdout: "", stderr: "", durationMs: 1, truncated: false });
    const night = await buildNight(o);
    await submitOnce(night);
    await night.worker.run();
    const runs = await night.store.list();
    expect(runs[0]?.status).not.toBe("succeeded");
  });
});

describe("heartbeat", () => {
  it("appends heartbeat events on the configured interval and stops", async () => {
    vi.useFakeTimers();
    try {
      const night = await buildNight(options({ HEARTBEAT_INTERVAL_SEC: 1 }));
      const stop = startHeartbeat(night);
      await vi.advanceTimersByTimeAsync(2100);
      stop();
      await vi.advanceTimersByTimeAsync(5000);
      vi.useRealTimers();
      await new Promise((resolve) => setTimeout(resolve, 50));
      const lines = readFileSync(join(dir, "events.jsonl"), "utf8").trim().split("\n");
      expect(lines.length).toBe(2);
      expect(lines.every((line) => line.includes('"heartbeat"'))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
