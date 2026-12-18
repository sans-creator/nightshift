import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  applyAndSave,
  failItem,
  finishItem,
  clearTirionChild,
  loadOrCreate,
  recordTirionChild,
  MAX_RESTART_ATTEMPTS,
  recordTirionSession,
  recover,
  saveState,
  skipItem,
  startItem,
  statePath,
  withQueue,
  type RunState,
  type Transition,
} from "./state.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nightshift-state-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const queue = [
  { pkg: "a", from: "1.0.0", to: "1.0.1", bump: "patch" },
  { pkg: "b", from: "1.0.0", to: "1.1.0", bump: "minor" },
  { pkg: "c", from: "1.0.0", to: "2.0.0", bump: "major" },
] as const;

async function fresh(): Promise<RunState> {
  return withQueue(await loadOrCreate("night-1", dir), queue);
}

function must(result: Transition): RunState {
  if (!result.ok) throw new Error(result.message);
  return result.state;
}

function item(state: RunState, pkg: string) {
  const found = state.items.find((candidate) => candidate.pkg === pkg);
  if (!found) throw new Error(`no ${pkg}`);
  return found;
}

describe("persistence", () => {
  it("creates, saves and reloads state, leaving valid JSON and no temp files", async () => {
    const state = await fresh();
    await saveState(state, dir);
    expect(JSON.parse(readFileSync(statePath(dir), "utf8"))).toEqual(state);
    expect(readdirSync(dir)).toEqual(["state.json"]);
    expect(await loadOrCreate("night-1", dir)).toEqual(state);
  });

  it("gives each created run its own instanceId, kept on resume and renewed after a finished run", async () => {
    const first = await loadOrCreate("night-1", dir);
    expect(first.instanceId).toMatch(/^[0-9a-f]{8}$/);
    expect((await loadOrCreate("night-1", dir)).instanceId).toBe(first.instanceId);
    await saveState({ ...first, status: "finished" }, dir);
    const again = await loadOrCreate("night-1", dir);
    expect(again.instanceId).not.toBe(first.instanceId);
    expect(again.status).toBe("running");
  });

  it("records and clears the Tirion child on an in_progress item only", async () => {
    const started = must(startItem(await fresh(), "a"));
    const withChild = must(recordTirionChild(started, "a", { pid: 5, startTime: "9" }));
    expect(withChild.items[0]?.tirionChild).toEqual({ pid: 5, startTime: "9" });
    expect(must(clearTirionChild(withChild, "a")).items[0]).not.toHaveProperty("tirionChild");
    expect(recordTirionChild(await fresh(), "a", { pid: 5, startTime: "9" })).toMatchObject({ ok: false });
  });

  it("starts a new state when the saved one belongs to another run", async () => {
    await saveState(await fresh(), dir);
    const next = await loadOrCreate("night-2", dir);
    expect(next).toMatchObject({ runId: "night-2", items: [] });
  });

  it("throws on a state file that fails validation", async () => {
    writeFileSync(statePath(dir), "{\"runId\": 1}");
    await expect(loadOrCreate("night-1", dir)).rejects.toThrow();
  });
});

describe("transitions", () => {
  it("walks pending -> in_progress -> done", async () => {
    const now = new Date("2026-12-19T23:00:00Z");
    let state = must(startItem(await fresh(), "a", now));
    expect(item(state, "a")).toMatchObject({
      status: "in_progress",
      attempts: 1,
      startedAt: now.toISOString(),
    });
    state = must(finishItem(state, "a", { branch: "nightshift/a-1.0.1", prUrl: "u" }, now));
    expect(item(state, "a")).toMatchObject({ status: "done", prUrl: "u", finishedAt: now.toISOString() });
  });

  it("skips and fails with a trimmed reason", async () => {
    const state = await fresh();
    expect(item(must(skipItem(state, "a", " Sonar gate failed ")), "a")).toMatchObject({
      status: "skipped",
      reason: "Sonar gate failed",
    });
    expect(item(must(failItem(must(startItem(state, "b")), "b", "tests broke")), "b").status).toBe("failed");
  });

  it("refuses skip/fail without a reason", async () => {
    const state = await fresh();
    expect(skipItem(state, "a", "  ")).toMatchObject({ ok: false, error: "missing-reason" });
    expect(failItem(state, "a", "")).toMatchObject({ ok: false, error: "missing-reason" });
  });

  it("refuses invalid transitions and unknown items", async () => {
    const state = await fresh();
    expect(finishItem(state, "a")).toMatchObject({ ok: false, error: "invalid-transition" });
    expect(recordTirionSession(state, "a", "s")).toMatchObject({ error: "invalid-transition" });
    expect(startItem(state, "zzz")).toMatchObject({ ok: false, error: "unknown-item" });
    const done = must(finishItem(must(startItem(state, "a")), "a"));
    expect(startItem(done, "a")).toMatchObject({ error: "invalid-transition" });
    expect(skipItem(done, "a", "late")).toMatchObject({ error: "invalid-transition" });
    expect(failItem(done, "a", "late")).toMatchObject({ error: "invalid-transition" });
  });

  it("rejects an empty Tirion session id", async () => {
    const state = must(startItem(await fresh(), "a"));
    expect(recordTirionSession(state, "a", " ")).toMatchObject({ ok: false });
  });
});

describe("Tirion session continuity", () => {
  it("persists the session id mid-call, before the call finishes", async () => {
    let state = await fresh();
    state = must(await applyAndSave(state, (s) => startItem(s, "a"), dir));
    must(await applyAndSave(state, (s) => recordTirionSession(s, "a", "sess-42"), dir));
    // process dies here: the call never finishes. Reload from disk only.
    const reloaded = await loadOrCreate("night-1", dir);
    expect(item(reloaded, "a")).toMatchObject({
      status: "in_progress",
      tirionSessionId: "sess-42",
      tirionCallsUsed: 1,
    });
    const { state: recovered, summary } = recover(reloaded);
    expect(item(recovered, "a")).toMatchObject({ status: "pending", tirionSessionId: "sess-42" });
    expect(summary.reset).toEqual([{ pkg: "a", restartAttempts: 1, resumableSessionId: "sess-42" }]);
  });

  it("does not save when the transition is invalid", async () => {
    const state = await fresh();
    const result = await applyAndSave(state, (s) => finishItem(s, "a"), dir);
    expect(result.ok).toBe(false);
    expect(readdirSync(dir)).toEqual(["state.json"]);
  });
});

describe("recover", () => {
  it("resets in_progress, leaves others alone and reports the position", async () => {
    let state = await fresh();
    state = must(finishItem(must(startItem(state, "a")), "a"));
    state = must(startItem(state, "b"));
    const { state: after, summary } = recover(state);
    expect(item(after, "a")).toEqual(item(state, "a"));
    expect(item(after, "b")).toMatchObject({ status: "pending", restartAttempts: 1 });
    expect(item(after, "c").status).toBe("pending");
    expect(summary.position).toEqual({ index: 2, total: 3 });
    expect(summary.message).toContain("Resuming from item 2/3");
    expect(summary.reset).toEqual([{ pkg: "b", restartAttempts: 1 }]);
  });

  it("reports nothing to resume when everything is finished", async () => {
    const state = must(skipItem(await fresh(), "a", "r"));
    const all = must(skipItem(must(skipItem(state, "b", "r")), "c", "r"));
    expect(recover(all).summary.position).toBeUndefined();
    expect(recover(all).summary.message).toContain("Nothing left to resume");
  });

  it("fails an item that keeps crashing instead of retrying forever", async () => {
    let state = await fresh();
    state = must(startItem(state, "a"));
    state = must(recordTirionSession(state, "a", "sess-1"));
    for (let crash = 1; crash <= MAX_RESTART_ATTEMPTS; crash++) {
      state = recover(state).state;
      expect(item(state, "a")).toMatchObject({ status: "pending", restartAttempts: crash });
      state = must(startItem(state, "a"));
    }
    const { state: last, summary } = recover(state);
    expect(item(last, "a")).toMatchObject({
      status: "failed",
      restartAttempts: 3,
      tirionSessionId: "sess-1",
    });
    expect(item(last, "a").reason).toContain("interrupted 3 times");
    expect(summary.failed).toHaveLength(1);
    expect(summary.reset).toHaveLength(0);
    expect(recover(last).state).toEqual(last);
  });
});
