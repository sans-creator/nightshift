import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildNight, recoverOnStartup } from "../index.js";
import { readState } from "../state/state.js";
import { journalPath, releaseInDoubtSteps, stepToolName } from "./crew.js";
import { runScout } from "./scout.js";
import { CONFIG, makeTools } from "./test-support.js";
import { runUpgrader } from "./upgrader.js";

// Spies that call through: Omega, the journal and the agents' code all run for real.
vi.mock("./scout.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./scout.js")>();
  return { ...actual, runScout: vi.fn(actual.runScout) };
});
vi.mock("./upgrader.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./upgrader.js")>();
  return { ...actual, runUpgrader: vi.fn(actual.runUpgrader) };
});

let dir: string;
const config = { ...CONFIG, MAX_ITEMS_PER_RUN: 1 };
const now = () => new Date("2026-12-17T23:14:00Z");
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nightshift-journal-"));
  vi.stubEnv("OMEGA_HOME", join(dir, "omega-home"));
  vi.mocked(runScout).mockClear();
  vi.mocked(runUpgrader).mockClear();
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function journalText(): string {
  return readFileSync(journalPath(dir), "utf8");
}

describe("Omega journal resume of the crew", () => {
  it("does not re-run scout after a crash in upgrader; upgrader runs again", async () => {
    const tools = makeTools();
    // The crash: upgrader's first git call never returns, as if the process died mid-step.
    tools.createBranch.mockImplementationOnce(() => new Promise(() => {}));
    const first = await buildNight({ config, dataDir: dir, now, tools });
    void first.crew.kickoff({}, { executionId: first.runId });
    // Generous: under a loaded parallel suite the first kickoff can take well over the default 1 s.
    await vi.waitFor(() => expect(tools.createBranch).toHaveBeenCalledTimes(1), { timeout: 15_000 });
    expect(runScout).toHaveBeenCalledTimes(1);
    expect(runUpgrader).toHaveBeenCalledTimes(1);
    expect(journalText()).toContain(stepToolName("scout"));

    // A fresh process: new Omega app, controller and journal store over the same data directory.
    vi.mocked(runScout).mockClear();
    vi.mocked(runUpgrader).mockClear();
    const second = await buildNight({ config, dataDir: dir, now, tools });
    expect(second.app).not.toBe(first.app);
    expect(second.controller).not.toBe(first.controller);
    await recoverOnStartup(second);
    const result = await second.crew.kickoff({}, { executionId: second.runId });

    expect(runScout).not.toHaveBeenCalled();
    expect(runUpgrader).toHaveBeenCalledTimes(1);
    expect(tools.outdated).toHaveBeenCalledTimes(1);
    expect(result.tasks.map((task) => task.output)).toEqual(["scouted", "upgraded", "gated", "reported"]);
    expect((await readState(dir))?.items.map((i) => [i.pkg, i.status])).toEqual([["lodash", "done"], ["chalk", "skipped"], ["zod", "skipped"]]);
  });

  it("without releasing the in-doubt step, Omega refuses to re-run upgrader", async () => {
    const tools = makeTools();
    tools.createBranch.mockImplementationOnce(() => new Promise(() => {}));
    const first = await buildNight({ config, dataDir: dir, now, tools });
    void first.crew.kickoff({}, { executionId: first.runId });
    await vi.waitFor(() => expect(tools.createBranch).toHaveBeenCalledTimes(1), { timeout: 15_000 });
    vi.mocked(runUpgrader).mockClear();

    const second = await buildNight({ config, dataDir: dir, now, tools });
    await expect(second.crew.kickoff({}, { executionId: second.runId })).rejects.toThrow();
    expect(runUpgrader).not.toHaveBeenCalled();
    expect(await releaseInDoubtSteps(dir)).toBe(1);
    expect(await releaseInDoubtSteps(dir)).toBe(0);
  });

  it("keys the journal by executionId: a different kickoff runs scout again", async () => {
    const tools = makeTools();
    const first = await buildNight({ config, dataDir: dir, now, tools });
    await first.crew.kickoff({}, { executionId: first.runId });
    expect(runScout).toHaveBeenCalledTimes(1);
    await first.crew.kickoff({}, { executionId: first.runId });
    expect(runScout).toHaveBeenCalledTimes(1);
    await first.crew.kickoff({}, { executionId: "another-night" });
    expect(runScout).toHaveBeenCalledTimes(2);
  });

  it("refuses a kickoff without an executionId, since the app has a journal", async () => {
    const night = await buildNight({ config, dataDir: dir, now, tools: makeTools() });
    await expect(night.crew.kickoff({})).rejects.toThrow(/executionId/);
    expect(runScout).not.toHaveBeenCalled();
  });
});
