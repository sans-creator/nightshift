import { execFile, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileDurableRunStore } from "@future-agi/omega-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONFIG, makeTools } from "./agents/test-support.js";
import { buildNight, main, recoverOnStartup, resolveRunId, startHeartbeat, submitOnce, untilFinished } from "./index.js";
import { readEvents } from "./state/events.js";
import { readState, saveState, withQueue } from "./state/state.js";
import { LOCK_FILE_NAME } from "./tools/lifecycle.js";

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

  it("uses the production timing by default, and an injected prefix and timing when given", async () => {
    const night = await buildNight(options());
    expect(night.worker.pollIntervalMs).toBe(2000);
    expect(night.worker.recoverStaleAfterMs).toBe(60_000);
    rmSync(join(dir, "state.json"));
    const timing = { pollIntervalMs: 100, staleRunMs: 1500, heartbeatMs: 500 };
    const demo = await buildNight({ ...options(), runPrefix: "demo", timing });
    expect(demo.runId).toBe("demo-2026-12-17");
    expect(demo.worker.pollIntervalMs).toBe(100);
    expect(demo.worker.recoverStaleAfterMs).toBe(1500);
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
    expect(state?.items.map((item) => [item.pkg, item.status])).toEqual([
      ["lodash", "done"],
      ["chalk", "done"],
      ["zod", "done"],
    ]);
    expect(state?.items[0]).toMatchObject({ prUrl: "https://github.com/o/r/pull/1" });
    const types = readFileSync(join(dir, "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => (JSON.parse(line) as { type: string }).type);
    const perItem = ["item_started", "installed", "tests_passed", "tirion_review_done", "sonar_passed", "pr_opened"];
    expect(types).toEqual(["job_started", "queue_built", ...perItem, ...perItem, ...perItem, "job_finished"]);

    const restarted = await buildNight(options());
    expect(restarted.runId).toBe(night.runId);
    expect(await submitOnce(restarted)).toBe(false);
  });

  it("runs the merge train once at the end of the night, just before job_finished, when MERGE_TRAIN is on", async () => {
    const o = options({ WORKER_IDLE_TIMEOUT_SEC: 0.3, MERGE_TRAIN: "on" });
    const night = await buildNight(o);
    await submitOnce(night);
    await night.worker.run();
    const types = (await readEvents(join(dir, "events.jsonl"))).events.map((event) => event.type);
    expect(types.slice(-3)).toEqual(["train_started", "train_done", "job_finished"]);
    expect(o.tools.listOpenPullRequests).toHaveBeenCalledTimes(1);
    const summary = JSON.parse(readFileSync(join(dir, "summary.json"), "utf8")) as { train?: { status: string; included: unknown[] } };
    expect(summary.train).toMatchObject({ status: "done", included: [] });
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

const run = promisify(execFile);
const KEY_A = Buffer.alloc(32, 3).toString("base64");
const KEY_B = Buffer.alloc(32, 4).toString("base64");
const READER = [
  'import { FileDurableRunStore } from "@future-agi/omega-core";',
  "const runs = await new FileDurableRunStore(process.env.STORE_PATH).list();",
  "console.log(JSON.stringify(runs.map((r) => r.metadata?.runId)));",
].join("\n");

/** Lists the run store from a separate Node process that has only OMEGA_STORE_KEY to go on. */
async function readInChild(key: string): Promise<string[]> {
  const env = { PATH: process.env["PATH"], OMEGA_HOME: join(dir, "other-home"), OMEGA_STORE_KEY: key, STORE_PATH: join(dir, "runs.jsonl") };
  const { stdout } = await run(process.execPath, ["--input-type=module", "-e", READER], { cwd: process.cwd(), env });
  return JSON.parse(stdout) as string[];
}

describe("OMEGA_STORE_KEY across restarts", () => {
  it("a store written by one process is readable by a second with the same key only", async () => {
    vi.stubEnv("OMEGA_STORE_KEY", KEY_A);
    const night = await buildNight(options());
    await submitOnce(night);
    expect(readFileSync(join(dir, "runs.jsonl"), "utf8")).not.toContain(night.runId);

    expect(await readInChild(KEY_A)).toEqual([night.runId]);
    await expect(readInChild(KEY_B)).rejects.toThrow(/OMEGA_STORE_KEY_MISMATCH|different store key/);
  }, 30_000);
});

describe("main startup", () => {
  const env = (over: Record<string, string> = {}): NodeJS.ProcessEnv => ({
    ...Object.fromEntries(Object.entries(CONFIG).map(([key, value]) => [key, String(value)])),
    WORKER_IDLE_TIMEOUT_SEC: "0.3",
    HEARTBEAT_INTERVAL_SEC: "0.05",
    ...over,
  });

  async function seedCrashedRun(): Promise<void> {
    const state = withQueue(
      { runId: "night-2026-12-17", startedAt: "2026-12-17T22:00:00Z", status: "running", items: [] },
      [{ pkg: "lodash", from: "4.17.20", to: "4.17.21", bump: "patch" }],
    );
    const items = state.items.map((item) => ({ ...item, status: "in_progress" as const, attempts: 1 }));
    await saveState({ ...state, items }, dir);
  }

  it("persists an orphan_killed event for a child the lock reaper killed", async () => {
    const orphan = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    orphan.unref();
    writeFileSync(join(dir, LOCK_FILE_NAME), JSON.stringify({ pid: 2 ** 22 + 99, children: [orphan.pid] }));
    const logs: string[] = [];
    await main({ env: env({ WORKER_IDLE_TIMEOUT_SEC: "0.3" }), dataDir: dir, now, tools: makeTools(), log: (line) => logs.push(line), exit: vi.fn() });
    expect(logs.some((line) => line.includes("killing orphaned child process group"))).toBe(true);
    const events = (await readEvents(join(dir, "events.jsonl"))).events;
    expect(events.find((event) => event.type === "orphan_killed")).toMatchObject({ pid: orphan.pid });
  });

  it("takes the lock, installs signal handlers, recovers, logs resumed, beats and releases", async () => {
    await seedCrashedRun();
    const tools = makeTools();
    const before = process.listeners("SIGTERM");
    const seen: { handler?: () => void; locked?: boolean } = {};
    tools.createBranch.mockImplementation(async () => {
      seen.handler = process.listeners("SIGTERM").find((listener) => !before.includes(listener)) as () => void;
      seen.locked = existsSync(join(dir, LOCK_FILE_NAME));
      await new Promise((resolve) => setTimeout(resolve, 150));
      return { ok: true, stdout: "", stderr: "", durationMs: 1, truncated: false };
    });
    const logs: string[] = [];
    const exit = vi.fn();

    const code = await main({ env: env(), dataDir: dir, now, tools, log: (line) => logs.push(line), exit });

    expect(code).toBe(0);
    expect(seen.locked).toBe(true);
    expect(logs).toContain("resumed run night-2026-12-17");
    const types = (await readEvents(join(dir, "events.jsonl"))).events.map((event) => event.type);
    expect(types[0]).toBe("resumed");
    expect(types).toContain("heartbeat");
    expect(types).toContain("pr_opened");
    expect((await readState(dir))?.status).toBe("finished");
    // Cleanup: the lock is released and the signal handlers are gone.
    expect(existsSync(join(dir, LOCK_FILE_NAME))).toBe(false);
    expect(process.listeners("SIGTERM")).toEqual(before);
    // The handler main installed exits with 143 and releases the lock.
    writeFileSync(join(dir, LOCK_FILE_NAME), "{}");
    seen.handler?.();
    expect(exit).toHaveBeenCalledWith(143);
    expect(existsSync(join(dir, LOCK_FILE_NAME))).toBe(false);
  });

  it("does not log resumed on a clean start", async () => {
    const logs: string[] = [];
    const code = await main({ env: env(), dataDir: dir, now, tools: makeTools(), log: (line) => logs.push(line) });
    expect(code).toBe(0);
    expect(logs.some((line) => line.startsWith("resumed"))).toBe(false);
  });

  it("leaves data/ owner-only: 0700, and 0600 for every file, old ones included", async () => {
    chmodSync(dir, 0o755);
    writeFileSync(join(dir, "run.log"), "started\n", { mode: 0o644 });
    chmodSync(join(dir, "run.log"), 0o644);
    expect(await main({ env: env(), dataDir: dir, now, tools: makeTools(), log: () => undefined })).toBe(0);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    const files = readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name);
    expect(files).toEqual(expect.arrayContaining(["run.log", "state.json", "events.jsonl", "journal.jsonl", "runs.jsonl", "summary.json"]));
    for (const name of files) {
      expect([name, statSync(join(dir, name)).mode & 0o777]).toEqual([name, 0o600]);
    }
  });

  it("refuses to start while another live process holds the lock", async () => {
    writeFileSync(join(dir, LOCK_FILE_NAME), JSON.stringify({ pid: process.ppid, children: [] }));
    const logs: string[] = [];
    expect(await main({ env: env(), dataDir: dir, now, tools: makeTools(), log: (line) => logs.push(line) })).toBe(1);
    expect(logs).toEqual([`another nightshift run is active (pid ${process.ppid})`]);
  });

  it("fails on invalid configuration before taking the lock", async () => {
    await expect(main({ env: env({ OMEGA_STORE_KEY: "" }), dataDir: dir, tools: makeTools() })).rejects.toThrow(/OMEGA_STORE_KEY/);
    expect(existsSync(join(dir, LOCK_FILE_NAME))).toBe(false);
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

describe("night window with patrol cycles (real timers)", () => {
  it("keeps patrolling after the queue drains, queues a newer version and ends at the window", async () => {
    const o = options({ NIGHT_WINDOW_HOURS: 0.0016, PATROL_INTERVAL_MIN: 0.008, WORKER_IDLE_TIMEOUT_SEC: 0.3 });
    const packages = (extra: boolean) => [
      { name: "lodash", current: "4.17.20", wanted: "4.17.21", latest: "4.17.21", bump: "patch" as const },
      ...(extra ? [{ name: "lodash", current: "4.17.20", wanted: "4.17.21", latest: "4.17.22", bump: "patch" as const }] : []),
    ];
    o.tools.outdated.mockResolvedValueOnce({ ok: true, durationMs: 1, unclassified: [], packages: packages(false) });
    o.tools.outdated.mockResolvedValue({ ok: true, durationMs: 1, unclassified: [], packages: packages(true) });
    const night = await buildNight({ ...o, now: () => new Date() });
    await recoverOnStartup(night);
    await submitOnce(night);
    await night.worker.run();
    const state = await readState(dir);
    const events = (await readEvents(join(dir, "events.jsonl"))).events;
    expect(state?.status).toBe("finished");
    expect(state?.patrol?.done).toBeGreaterThanOrEqual(1);
    expect(events.filter((e) => e.type === "patrol_cycle_started").length).toBe(state?.patrol?.done);
    expect(events.filter((e) => e.type === "patrol_cycle_done")[0]).toMatchObject({ cycle: 1, queued: 1 });
    expect(state?.items.map((i) => `${i.pkg}@${i.to}:${i.status}`)).toEqual(["lodash@4.17.21:done", "lodash@4.17.22:done"]);
    expect(events.at(-1)?.type).toBe("job_finished");
  }, 40_000);
});

describe("recovery events and exit after the night", () => {
  const readTypes = async (): Promise<string[]> => (await readEvents(join(dir, "events.jsonl"))).events.map((event) => event.type);

  it("emits a resumed event for a crash that interrupted nothing, naming the patrol wait", async () => {
    const night = await buildNight(options({ NIGHT_WINDOW_HOURS: 6 }));
    expect(await recoverOnStartup(night)).toBe(false);
    expect(await readTypes()).toEqual([]);
    night.ctx.holder.state = { ...night.ctx.holder.state, patrol: { done: 1, nextAt: "2026-12-18T01:05:27Z" } };
    expect(await recoverOnStartup(night, true)).toBe(true);
    const [event] = (await readEvents(join(dir, "events.jsonl"))).events;
    expect(event).toMatchObject({
      type: "resumed",
      message: "Resumed after a crash during the patrol wait: next cycle 2 at 01:05:27 UTC, window ends 05:14:00 UTC",
    });
  });

  it("says plainly when no package was interrupted and no wait was under way", async () => {
    const night = await buildNight(options());
    expect(await recoverOnStartup(night, true)).toBe(true);
    expect((await readEvents(join(dir, "events.jsonl"))).events[0]).toMatchObject({
      type: "resumed",
      message: "Resumed after a crash; no package was interrupted.",
    });
  });

  it("never beats after job_finished", async () => {
    const night = await buildNight(options());
    night.ctx.holder.state = { ...night.ctx.holder.state, status: "finished" };
    night.ctx.config = { ...night.ctx.config, HEARTBEAT_INTERVAL_SEC: 0.02 };
    const stop = startHeartbeat(night);
    await new Promise((resolve) => setTimeout(resolve, 120));
    stop();
    expect(await readTypes()).toEqual([]);
  });

  it("stops the worker and returns once job_finished is written, with no heartbeat after it", async () => {
    const code = await main({
      env: { ...Object.fromEntries(Object.entries(CONFIG).map(([k, v]) => [k, String(v)])), WORKER_IDLE_TIMEOUT_SEC: "30", HEARTBEAT_INTERVAL_SEC: "0.05" },
      dataDir: dir,
      now,
      tools: makeTools(),
      log: () => undefined,
      exit: vi.fn(),
    });
    expect(code).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const types = await readTypes();
    expect(types.at(-1)).toBe("job_finished");
    expect(types.lastIndexOf("heartbeat")).toBeLessThan(types.indexOf("job_finished"));
  }, 20_000);

  it("untilFinished waits for the finished status", async () => {
    const night = await buildNight(options());
    const waiting = untilFinished(night, 10);
    night.ctx.holder.state = { ...night.ctx.holder.state, status: "finished" };
    await expect(waiting).resolves.toBeUndefined();
  });

  it("untilFinished stops polling when aborted, before or while it waits", async () => {
    const night = await buildNight(options());
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const waiting = untilFinished(night, 10, controller.signal);
      expect(vi.getTimerCount()).toBe(1);
      controller.abort();
      await expect(waiting).resolves.toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
      await expect(untilFinished(night, 10, controller.signal)).resolves.toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("base branch", () => {
  it("uses TARGET_BASE_BRANCH when set, else detects origin/HEAD, else fails loudly", async () => {
    const set = await buildNight(options({ TARGET_BASE_BRANCH: "develop" }));
    expect(set.ctx.baseBranch).toBe("develop");
    const detecting = options();
    detecting.tools.detectBaseBranch.mockResolvedValue({ ok: true, stdout: "", stderr: "", durationMs: 1, truncated: false, branch: "master" });
    expect((await buildNight(detecting)).ctx.baseBranch).toBe("master");
    const broken = options();
    broken.tools.detectBaseBranch.mockResolvedValue({ ok: false, reason: "nonzero-exit", exitCode: 1, stdout: "", stderr: "", durationMs: 1, truncated: false });
    await expect(buildNight(broken)).rejects.toThrow(/TARGET_BASE_BRANCH/);
  });
});
