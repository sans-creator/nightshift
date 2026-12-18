import { afterEach, describe, expect, it } from "vitest";
import { buildQueue, runScout } from "./scout.js";
import { makeHarness, type Harness } from "./test-support.js";

let h: Harness;
afterEach(() => h?.cleanup());

describe("buildQueue", () => {
  const pkgs = [
    { name: "b", current: "1.0.0", wanted: "1.0.0", latest: "2.0.0", bump: "major" as const },
    { name: "z", current: "1.0.0", wanted: "1.0.1", latest: "1.0.1", bump: "patch" as const },
    { name: "a", current: "1.0.0", wanted: "1.1.0", latest: "1.1.0", bump: "minor" as const },
    { name: "c", current: "1.0.0", wanted: "1.0.1", latest: "1.0.1", bump: "patch" as const },
  ];

  it("orders patch, minor, major, ties by name, and caps the size", () => {
    expect(buildQueue(pkgs, 10).map((item) => item.pkg)).toEqual(["c", "z", "a", "b"]);
    expect(buildQueue(pkgs, 1)).toEqual([{ pkg: "c", from: "1.0.0", to: "1.0.1", bump: "patch" }]);
  });
});

describe("runScout excludes", () => {
  it("adds the local excludes first, even on a resumed run, and fails loudly if it cannot", async () => {
    h = await makeHarness();
    await runScout(h.ctx);
    expect(h.tools.ensureLocalExcludes).toHaveBeenCalledWith("/target");
    h.tools.ensureLocalExcludes.mockResolvedValue({ ok: false, message: "nope" });
    await expect(runScout(h.ctx)).rejects.toThrow(/exclude: nope/);
  });
});

describe("runScout", () => {
  it("queues every outdated package, patch first, and records queue_built", async () => {
    h = await makeHarness([]);
    await runScout(h.ctx);
    expect(h.ctx.holder.state.items.map((item) => item.pkg)).toEqual(["lodash", "chalk", "zod"]);
    expect(h.events()).toMatchObject([{ type: "queue_built", count: 3, agent: "scout" }]);
    expect(h.tools.outdated).toHaveBeenCalledWith("/target", expect.objectContaining({ timeoutMs: expect.any(Number) }));
  });

  it("caps the queue at MAX_ITEMS_PER_RUN from the config", async () => {
    h = await makeHarness([]);
    h.ctx.config = { ...h.ctx.config, MAX_ITEMS_PER_RUN: 2 };
    await runScout(h.ctx);
    expect(h.ctx.holder.state.items.map((item) => item.pkg)).toEqual(["lodash", "chalk"]);
  });

  it("keeps an existing queue and does not rescan (idempotent on resume)", async () => {
    h = await makeHarness();
    await runScout(h.ctx);
    expect(h.tools.outdated).not.toHaveBeenCalled();
    expect(h.events()).toEqual([]);
  });

  it("throws when outdated fails so the durable run retries", async () => {
    h = await makeHarness([]);
    h.tools.outdated.mockResolvedValue({ ok: false, reason: "timeout", exitCode: null, stdout: "", stderr: "", durationMs: 1, truncated: false });
    await expect(runScout(h.ctx)).rejects.toThrow(/timeout/);
  });
});
