import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Tools } from "../agents/context.js";
import type { NightEvent } from "../state/events.js";
import type { FixOptions } from "../tools/tirion.js";
import { createFakeTools, prUrlFor, type Stage } from "./fake-tools.js";
import { resumedLine, sessionAt, showEvent } from "./lines.js";
import { createPrinter, wantsColor, type Speaker } from "./printer.js";
import { createEventTail } from "./tail.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nightshift-demo-parts-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function recorder(): { lines: string[]; stage: Stage } {
  const lines: string[] = [];
  const printer = { say: (speaker: Speaker, text: string) => lines.push(`${speaker}: ${text}`), banner: (text: string) => lines.push(`BANNER ${text}`) };
  return { lines, stage: { printer, step: async () => undefined } };
}

const fix = (pkg: string, from: string, to: string): FixOptions => ({ runId: "demo-1", pkg, from, to, repoPath: "/t", prompt: "p", timeoutSec: 1, callsRemaining: 5 });

describe("printer", () => {
  it("pads the speaker and paints only when asked", () => {
    const out: string[] = [];
    createPrinter((text) => out.push(text), false).say("sonar", "gate passed -> PR");
    createPrinter((text) => out.push(text), true).say("pr", "x");
    expect(out[0]).toBe("sonar     gate passed -> PR\n");
    expect(out[1]).toContain("\u001b[");
  });

  it("frames a banner so it stands out", () => {
    const out: string[] = [];
    createPrinter((text) => out.push(text), false).banner("RESUMED");
    expect(out.join("")).toBe("\n===========\n  RESUMED  \n===========\n\n");
  });

  it("colors a terminal unless NO_COLOR is set", () => {
    expect(wantsColor({}, true)).toBe(true);
    expect(wantsColor({ NO_COLOR: "1" }, true)).toBe(false);
    expect(wantsColor({}, false)).toBe(false);
  });
});

describe("fake tools", () => {
  it("every tool answers like the real one without touching anything", async () => {
    const tools = createFakeTools(recorder().stage);
    const callable = tools as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    for (const name of Object.keys(tools) as Array<keyof Tools>) {
      const result = await callable[name]?.("/t", { url: "u", branch: "b" }, {});
      expect(result, name).toBeDefined();
    }
  });

  it("turns axios red until Tirion repairs it, and leaves express unfixed", async () => {
    const { lines, stage } = recorder();
    const tools = createFakeTools(stage);
    const limits = { timeoutMs: 1 };
    expect((await tools.runScript("/t", "test", limits)).ok).toBe(true);
    await tools.addExact("/t", "axios", "1.7.9", limits);
    await tools.install("/t", limits);
    expect((await tools.runScript("/t", "build", limits)).ok).toBe(true);
    expect((await tools.runScript("/t", "test", limits)).ok).toBe(false);
    const before = await tools.treeSnapshot("/t", limits);
    expect((await tools.startFix(fix("axios", "0.21.4", "1.7.9"))).finalText).toContain("1.7.9 API");
    expect(await tools.treeSnapshot("/t", limits)).not.toEqual(before);
    expect((await tools.runScript("/t", "test", limits)).ok).toBe(true);
    await tools.addExact("/t", "express", "5.1.0", limits);
    await tools.resumeFix(fix("express", "4.21.2", "5.1.0"));
    expect((await tools.runScript("/t", "test", limits)).ok).toBe(false);
    expect(lines).toContain("upgrade: axios 0.21.4 -> 1.7.9  tests red");
    expect(lines.some((line) => line.startsWith("tirion: repairing axios (session ns-demo-1-axios-"))).toBe(true);
    expect(lines.some((line) => line.startsWith("tirion: continuing express"))).toBe(true);
  });

  it("reviews a green upgrade and returns to main on checkout", async () => {
    const { lines, stage } = recorder();
    const tools = createFakeTools(stage);
    await tools.addExact("/t", "lodash", "4.17.21", { timeoutMs: 1 });
    await tools.startFix(fix("lodash", "4.17.20", "4.17.21"));
    await tools.checkout("/t", "main", { timeoutMs: 1 });
    await tools.install("/t", { timeoutMs: 1 });
    await tools.scanCandidate({ repoPath: "/t", organization: "o", projectKey: "k", token: "t", coverageLimits: { timeoutMs: 1 }, scanLimits: { timeoutMs: 1 }, manager: "npm" });
    expect(lines.filter((line) => line.includes("installed"))).toEqual([]);
    expect(lines.at(-2)).toContain("reviewing lodash");
    expect(lines.at(-1)).toBe("sonar: scanning the candidate into the staging project");
  });

  it("numbers each PR by the package's place in the scenario", () => {
    expect(prUrlFor("nightshift/axios-1.7.9")).toBe("https://example.invalid/demo/orders-api/pull/103");
    expect(prUrlFor("other")).toMatch(/\/pull\/101$/);
  });
});

const at = { ts: "2026-12-22T00:00:00.000Z", runId: "demo-1" };
const item = { ...at, pkg: "axios", from: "0.21.4", to: "1.7.9", bump: "major" as const };

describe("event lines", () => {
  it("prints one line per event a viewer follows, and nothing for the rest", () => {
    const { lines, stage } = recorder();
    const events: NightEvent[] = [
      { ...at, agent: "system", type: "job_started" },
      { ...at, agent: "scout", type: "queue_built", count: 5 },
      { ...item, agent: "upgrader", type: "item_started", index: 3, total: 5 },
      { ...item, agent: "upgrader", type: "item_started" },
      { ...item, agent: "gatekeeper", type: "sonar_passed" },
      { ...item, agent: "gatekeeper", type: "sonar_failed", message: `coverage dropped\n${"x".repeat(200)}` },
      { ...item, agent: "gatekeeper", type: "pr_opened", prUrl: "https://example.invalid/pull/1" },
      { ...item, agent: "reporter", type: "item_skipped", message: "needs a decision" },
      { ...item, agent: "reporter", type: "item_failed", message: "x".repeat(200) },
      { ...at, agent: "system", type: "job_finished", message: "5 package(s) processed" },
      { ...at, agent: "system", type: "job_finished" },
      { ...at, agent: "system", type: "heartbeat" },
    ];
    for (const event of events) {
      showEvent(stage.printer, dir, event);
    }
    expect(lines).toEqual([
      "night: started run demo-1 (offline: every tool is faked)",
      "scout: queued 5 packages, patch first",
      "upgrade: [3/5] axios 0.21.4 -> 1.7.9 (major)",
      "upgrade: [?/?] axios 0.21.4 -> 1.7.9 (major)",
      "sonar: gate passed -> PR",
      "sonar: gate failed: coverage dropped",
      "pr: axios 1.7.9 -> https://example.invalid/pull/1",
      "needs-you: axios 0.21.4 -> 1.7.9: needs a decision",
      `failed: axios 0.21.4 -> 1.7.9: ${"x".repeat(107)}...`,
      "night: finished: 5 package(s) processed",
      "night: finished: done",
    ]);
  });

  it("names the resumed item and the Tirion session saved on it", () => {
    writeFileSync(join(dir, "state.json"), JSON.stringify({ items: [{}, {}, { tirionSessionId: "ns-demo-axios" }] }));
    const resumed = { ...at, agent: "system" as const, type: "resumed" as const, message: "Resuming from item 3/5" };
    const { lines, stage } = recorder();
    showEvent(stage.printer, dir, { ...resumed, index: 3, total: 5 });
    expect(lines).toEqual(["BANNER RESUMED run demo-1 from item 3/5, continuing Tirion session ns-demo-axios", "night: Resuming from item 3/5"]);
    expect(resumedLine({ ...resumed, index: 2, total: 5 }, dir)).toBe("RESUMED run demo-1 from item 2/5 (no Tirion session to continue)");
    expect(resumedLine(resumed, dir)).toBe("RESUMED run demo-1: Resuming from item 3/5");
    expect(sessionAt(join(dir, "missing"), 1)).toBeUndefined();
  });
});

describe("event tail", () => {
  it("hands over only complete lines appended since the last call, skipping junk", () => {
    const path = join(dir, "events.jsonl");
    const seen: string[] = [];
    const tail = createEventTail(path, (event) => seen.push(event.type));
    tail();
    writeFileSync(path, `${JSON.stringify({ ...at, agent: "system", type: "job_started" })}\nnot json\n{"type":"nope"}\n{"ts":`);
    tail();
    tail();
    appendFileSync(path, `"${at.ts}","runId":"demo-1","agent":"system","type":"job_finished"}\n`);
    tail();
    expect(seen).toEqual(["job_started", "job_finished"]);
  });

  it("starts at the current end of an existing log", () => {
    const path = join(dir, "events.jsonl");
    writeFileSync(path, `${JSON.stringify({ ...at, agent: "system", type: "job_started" })}\n`);
    const seen: string[] = [];
    createEventTail(path, (event) => seen.push(event.type))();
    expect(seen).toEqual([]);
  });
});
