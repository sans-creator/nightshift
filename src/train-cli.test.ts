import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CONFIG, failed, makeTools } from "./agents/test-support.js";
import { readEvents } from "./state/events.js";
import { saveState } from "./state/state.js";
import { LOCK_FILE_NAME } from "./tools/lifecycle.js";
import { run, trainContext } from "./train-cli.js";

let dir = "";
const env = (): NodeJS.ProcessEnv => Object.fromEntries(Object.entries(CONFIG).map(([key, value]) => [key, String(value)]));
const now = () => new Date("2026-12-19T07:00:00Z");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ns-train-cli-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("pnpm train", () => {
  it("runs the train even with MERGE_TRAIN off, under its own id when no night is on disk, and writes no state", async () => {
    const logs: string[] = [];
    const tools = makeTools();
    expect(await run({ env: env(), dataDir: dir, now, tools, log: (line) => logs.push(line) })).toBe(0);
    expect(logs).toEqual(["no open nightshift/ PR with green checks: nothing to combine"]);
    const { events } = await readEvents(join(dir, "events.jsonl"));
    expect(events.map((event) => [event.runId, event.type])).toEqual([["night-2026-12-19", "train_started"], ["night-2026-12-19", "train_done"]]);
    expect(existsSync(join(dir, "state.json"))).toBe(false);
    expect(existsSync(join(dir, "train.json"))).toBe(true);
  });

  it("joins the latest night and refreshes its summary", async () => {
    await saveState({ runId: "night-2026-12-18", startedAt: "2026-12-18T23:00:00Z", status: "finished", items: [], packageManager: "npm" }, dir);
    const logs: string[] = [];
    expect(await run({ env: env(), dataDir: dir, now, tools: makeTools(), log: (line) => logs.push(line) })).toBe(0);
    expect(logs.at(-1)).toBe(`wrote ${join(dir, "summary.json")}`);
    const ctx = await trainContext(CONFIG, dir, now, makeTools());
    expect(ctx.runId).toBe("night-2026-12-18");
  });

  it("refuses to run beside a live night", async () => {
    writeFileSync(join(dir, LOCK_FILE_NAME), JSON.stringify({ pid: process.ppid, children: [] }));
    const logs: string[] = [];
    expect(await run({ env: env(), dataDir: dir, now, tools: makeTools(), log: (line) => logs.push(line) })).toBe(1);
    expect(logs).toEqual([`another nightshift run is active (pid ${process.ppid})`]);
  });

  it("reports a failure and exits 1", async () => {
    const tools = makeTools();
    tools.detectBaseBranch.mockResolvedValue(failed);
    const logs: string[] = [];
    expect(await run({ env: env(), dataDir: dir, now, tools, log: (line) => logs.push(line) })).toBe(1);
    expect(logs.at(-1)).toMatch(/could not detect the base branch/);
  });
});
