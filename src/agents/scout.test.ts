import { afterEach, describe, expect, it } from "vitest";
import type { AuditResult } from "../tools/audit.js";
import { buildQueue, runScout } from "./scout.js";
import { failed, makeHarness, ok, type Harness } from "./test-support.js";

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

describe("buildQueue with advisories", () => {
  const sec = (severity: "critical" | "high" | "low") => ({ severity, advisories: [{ id: "G", severity, title: "t", url: "u", certainty: "resolved" as const }] });
  it("orders critical, high, moderate, low, then the existing order", () => {
    const pkgs = [
      { name: "a", current: "1.0.0", wanted: "1.0.1", latest: "1.0.1", bump: "patch" as const },
      { name: "b", current: "1.0.0", wanted: "2.0.0", latest: "2.0.0", bump: "major" as const },
      { name: "c", current: "1.0.0", wanted: "1.1.0", latest: "1.1.0", bump: "minor" as const },
      { name: "d", current: "1.0.0", wanted: "2.0.0", latest: "2.0.0", bump: "major" as const },
    ];
    const queue = buildQueue(pkgs, 10, new Map([["b", sec("critical")], ["c", sec("low")], ["d", sec("high")]]));
    expect(queue.map((item) => item.pkg)).toEqual(["b", "d", "c", "a"]);
    expect(queue[0]?.security?.severity).toBe("critical");
    expect(queue[3]).not.toHaveProperty("security");
  });
});

describe("runScout audit", () => {
  const report: AuditResult = { ok: true, durationMs: 1, advisories: [{ id: "GHSA-1", pkg: "zod", severity: "critical", title: "Bad", url: "https://x/1", range: "<4.0.0" }] };

  it("runs the audit once, queues the vulnerable package first and keeps the advisories", async () => {
    h = await makeHarness([]);
    h.tools.audit.mockResolvedValue(report);
    await runScout(h.ctx);
    expect(h.tools.audit).toHaveBeenCalledTimes(1);
    expect(h.ctx.holder.state.items.map((item) => item.pkg)).toEqual(["zod", "lodash", "chalk"]);
    expect(h.ctx.holder.state.items[0]?.security).toMatchObject({ severity: "critical", advisories: [{ id: "GHSA-1", certainty: "resolved" }] });
  });

  it("logs a warning and keeps the old order when the audit fails", async () => {
    h = await makeHarness([]);
    h.tools.audit.mockResolvedValue({ ok: false, reason: "timeout", message: "offline" });
    await runScout(h.ctx);
    expect(h.ctx.holder.state.items.map((item) => item.pkg)).toEqual(["lodash", "chalk", "zod"]);
    expect(h.events().filter((event) => event.type === "warning")).toMatchObject([{ message: expect.stringContaining("security audit unavailable (timeout)") }]);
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
    expect(h.ctx.holder.state.items.map((item) => [item.pkg, item.status])).toEqual([
      ["lodash", "pending"],
      ["chalk", "pending"],
      ["zod", "skipped"],
    ]);
    expect(h.ctx.holder.state.items[2]?.reason).toBe("Not queued tonight: over MAX_ITEMS_PER_RUN (2).");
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

describe("no silent drops", () => {
  it("outdated = queued + skipped over the cap + unclassified, each one recorded", async () => {
    h = await makeHarness([]);
    h.ctx.config = { ...h.ctx.config, MAX_ITEMS_PER_RUN: 2 };
    h.tools.outdated.mockResolvedValue({
      ok: true,
      durationMs: 1,
      packages: [
        { name: "a", current: "1.0.0", wanted: "1.0.1", latest: "1.0.1", bump: "patch" },
        { name: "b", current: "1.0.0", wanted: "1.0.2", latest: "1.0.2", bump: "patch" },
        { name: "c", current: "1.0.0", wanted: "1.1.0", latest: "1.1.0", bump: "minor" },
      ],
      unclassified: [{ name: "weird", current: "x", latest: "2", reason: "invalid-semver" }],
    });
    await runScout(h.ctx);
    const items = h.ctx.holder.state.items;
    const events = h.events();
    const unclassified = events.filter((e) => e.type === "package_unclassified");
    expect(items).toHaveLength(3);
    expect(items.filter((i) => i.status === "pending")).toHaveLength(2);
    expect(items.filter((i) => i.status === "skipped")).toHaveLength(1);
    expect(unclassified).toMatchObject([{ pkg: "weird", message: "invalid-semver (current x, latest 2)" }]);
    expect(items.length + unclassified.length).toBe(3 + 1);
  });
});

describe("pinned versions", () => {
  it("uses the lockfile-resolved version as from, with a warning when node_modules differs", async () => {
    h = await makeHarness([]);
    h.tools.readLocked.mockResolvedValue({ ok: true, versions: { lodash: "4.17.19", chalk: "5.0.0", zod: "3.0.0" } });
    await runScout(h.ctx);
    const lodash = h.ctx.holder.state.items.find((i) => i.pkg === "lodash");
    expect(lodash).toMatchObject({ from: "4.17.19", to: "4.17.21", bump: "patch" });
    const warnings = h.events().filter((e) => e.type === "warning");
    expect(warnings).toMatchObject([{ pkg: "lodash", message: "node_modules has 4.17.20 but the lockfile resolves 4.17.19; using 4.17.19" }]);
  });

  it("records a package whose locked version is not older than latest instead of queueing it", async () => {
    h = await makeHarness([]);
    h.tools.readLocked.mockResolvedValue({ ok: true, versions: { lodash: "4.17.21" } });
    await runScout(h.ctx);
    expect(h.ctx.holder.state.items.map((i) => i.pkg)).not.toContain("lodash");
    expect(h.events().filter((e) => e.type === "package_unclassified")).toMatchObject([
      { pkg: "lodash", message: "not-newer (locked 4.17.21, latest 4.17.21)" },
    ]);
  });

  it("falls back to the installed versions when the lockfile cannot be read", async () => {
    h = await makeHarness([]);
    h.tools.readLocked.mockResolvedValue({ ok: false, message: "x" });
    await runScout(h.ctx);
    expect(h.ctx.holder.state.items).toHaveLength(3);
  });
});

describe("baseline preflight", () => {
  it("runs build, lint and test on the base branch before any package, and proceeds when green", async () => {
    h = await makeHarness([]);
    h.ctx.baseBranch = "master";
    await runScout(h.ctx);
    expect(h.tools.checkout).toHaveBeenCalledWith("/target", "master", expect.anything());
    expect(h.tools.runScript.mock.calls.map((call) => call[1])).toEqual(["build", "lint", "test"]);
    expect(h.tools.outdated).toHaveBeenCalled();
    expect(h.ctx.holder.state.baselineFailed).toBeUndefined();
  });

  it("ends the night with baseline_failed and an honest reason when the base is red", async () => {
    h = await makeHarness([]);
    h.ctx.baseBranch = "master";
    h.tools.runScript.mockImplementation(async (_r, script) =>
      script === "test" ? { ...failed, stdout: "MongooseError: connect ECONNREFUSED 127.0.0.1:27017" } : ok,
    );
    await runScout(h.ctx);
    expect(h.tools.outdated).not.toHaveBeenCalled();
    expect(h.ctx.holder.state.items).toEqual([]);
    const reason = "master is red before any upgrade: MongooseError: connect ECONNREFUSED 127.0.0.1:27017";
    expect(h.events()).toMatchObject([{ type: "baseline_failed", branch: "master", message: reason }]);
    expect(h.ctx.holder.state.baselineFailed).toMatchObject({ branch: "master", reason });
    await runScout(h.ctx); // a replay does not repeat the event
    expect(h.events()).toHaveLength(1);
  });

  it("reports a failed install or an unreadable package.json as red, and throws if checkout fails", async () => {
    h = await makeHarness([]);
    h.tools.install.mockResolvedValue({ ...failed, stdout: "", stderr: "npm ERR! network" });
    await runScout(h.ctx);
    expect(h.ctx.holder.state.baselineFailed?.reason).toContain("main is red before any upgrade: install failed (install-failed): npm ERR! network");
    h.cleanup();
    h = await makeHarness([]);
    h.tools.install.mockResolvedValue({ ...failed, stdout: "", stderr: "" });
    await runScout(h.ctx);
    expect(h.ctx.holder.state.baselineFailed?.reason).toContain("(no output)");
    h.cleanup();
    h = await makeHarness([]);
    h.tools.readScripts.mockResolvedValue({ ok: false, reason: "manifest-unreadable", message: "ENOENT" });
    await runScout(h.ctx);
    expect(h.ctx.holder.state.baselineFailed?.reason).toContain("could not read package.json: ENOENT");
    h.cleanup();
    h = await makeHarness([]);
    h.tools.checkout.mockResolvedValue(failed);
    await expect(runScout(h.ctx)).rejects.toThrow(/could not check out main/);
  });
});
