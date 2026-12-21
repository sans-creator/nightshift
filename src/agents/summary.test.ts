import { mkdtempSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { NightEvent } from "../state/events.js";
import type { RunState } from "../state/state.js";
import { run as runCli, parseArgs } from "../report-cli.js";
import { securityOf, buildSummary, decisionFor, firstFailureLine, latestInstance, needsYou, summarySchema } from "./summary.js";
import { generateSummary, writeSummary } from "./summary-file.js";

const fixture = (name: string): string => readFileSync(join(import.meta.dirname, "__fixtures__", name), "utf8");
const realEvents = fixture("run4.events.jsonl").trim().split("\n").map((line) => JSON.parse(line) as NightEvent);
const realState = JSON.parse(fixture("run4.state.json")) as RunState;

let dir = "";
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
});

describe("buildSummary on a real run 4 excerpt", () => {
  const summary = buildSummary(realEvents, realState);
  const item = (pkg: string) => summary.items.find((entry) => entry.pkg === pkg);

  it("is valid against the schema and counts the hero numbers", () => {
    expect(summarySchema.safeParse(summary).success).toBe(true);
    expect(summary.night).toMatchObject({ runId: "night-2026-12-18", instanceId: "fixture1", status: "finished" });
    expect(summary.hero).toMatchObject({ packagesChecked: 13, prsOpened: 3, fixedByTirion: 2, rolledBack: 1, skipped: 0, needsYou: 1, tirionCalls: 3 });
    expect(summary.hero.costUsd).toBeGreaterThan(0);
  });

  it("keeps Tirion's story per item, capped at 300 chars", () => {
    expect(item("dayjs")?.tirion).toBeUndefined();
    const axios = item("axios");
    expect(axios).toMatchObject({ status: "pr_opened", needsYou: false });
    expect(axios?.tirion).toMatchObject({ attempts: 1, testsTouched: [] });
    expect(axios?.tirion?.sessionId).toContain("axios");
    expect(axios?.tirion?.summary.length).toBeLessThanOrEqual(300);
    expect(axios?.tirion?.summary).toContain("paymentClient");
    expect(axios?.sonar?.verdict).toBe("accepted");
  });

  it("reports the Sonar-rejected glob as rolled back and needing a human", () => {
    expect(item("glob")).toMatchObject({
      status: "skipped",
      rolledBack: true,
      needsYou: true,
      reason: "sonar: bugs 0 -> 1; sonar: reliability_rating 1 -> 4",
      sonar: { verdict: "rejected" },
    });
  });

  it("has a timeline lane and label for every event and computes before/after", () => {
    expect(summary.timeline).toHaveLength(realEvents.length);
    expect(summary.timeline.every((entry) => entry.label.length > 0)).toBe(true);
    expect(summary.beforeAfter).toMatchObject({ outdatedBefore: 13, outdatedIfMerged: 10 });
  });
});

const base = { runId: "r1", agent: "system" } as const;
const at = (ts: string, rest: Record<string, unknown>): NightEvent => ({ ...base, ts, ...rest }) as NightEvent;
const pkg = { pkg: "a", from: "1.0.0", to: "1.0.1", bump: "patch" } as const;
const state = (over: Partial<RunState["items"][number]>[], extra: Partial<RunState> = {}): RunState => ({
  runId: "r1",
  startedAt: "2026-12-18T22:00:00Z",
  status: "finished",
  items: over.map((o) => ({ ...pkg, status: "pending", attempts: 1, restartAttempts: 0, tirionCallsUsed: 0, ...o })),
  ...extra,
});

describe("instances", () => {
  const events = [
    at("2026-12-18T21:00:00Z", { type: "job_started" }),
    at("2026-12-18T21:01:00Z", { type: "queue_built", count: 1, message: "9 outdated, 0 unclassified, 1 queued" }),
    at("2026-12-18T21:02:00Z", { type: "item_started", ...pkg, agent: "upgrader" }),
    at("2026-12-18T22:00:00Z", { type: "job_started" }),
    at("2026-12-18T22:01:00Z", { type: "queue_built", count: 1, message: "5 outdated, 0 unclassified, 1 queued" }),
    at("2026-12-18T22:02:00Z", { type: "item_started", ...pkg, agent: "upgrader" }),
    at("2026-12-18T22:03:00Z", { type: "resumed", message: "Resuming from item 1/1" }),
    at("2026-12-18T22:04:00Z", { type: "item_started", ...pkg, agent: "upgrader" }),
    at("2026-12-18T22:05:00Z", { type: "pr_opened", ...pkg, agent: "gatekeeper", prUrl: "https://x/pull/1", title: "chore(deps): replace a with node:crypto", costUsd: 0.5 }),
  ];

  it("summarises only the latest instance and keeps its resume markers, without double-counting", () => {
    expect(latestInstance(events)).toHaveLength(6);
    const summary = buildSummary(events, state([{ status: "done", prUrl: "https://x/pull/1", branch: "b" }]));
    expect(summary.beforeAfter.outdatedBefore).toBe(5);
    expect(summary.items).toHaveLength(1);
    expect(summary.hero).toMatchObject({ prsOpened: 1, costUsd: 0.5 });
    expect(summary.markers).toMatchObject([{ kind: "resumed", label: "Resuming from item 1/1" }]);
    expect(summary.items[0]?.replacedBy).toEqual({ kind: "replaced", with: "node:crypto" });
    expect(summary.night.durationMs).toBe(5 * 60_000);
  });

  it("ignores events of other runs", () => {
    const other = [at("2026-12-17T01:00:00Z", { type: "job_started", runId: "old" }), ...events];
    expect(buildSummary(other, state([{ status: "done" }])).night.runId).toBe("r1");
  });

  it("marks removed-unused packages", () => {
    const e = [at("2026-12-18T22:00:00Z", { type: "pr_opened", ...pkg, agent: "gatekeeper", prUrl: "u", title: "chore(deps): remove unused a" })];
    expect(buildSummary(e, state([{ status: "done" }])).items[0]?.replacedBy).toEqual({ kind: "removed" });
  });
});

describe("markers", () => {
  it("flags heartbeat gaps over twice the interval and orphan kills", () => {
    const events = [
      at("2026-12-18T22:00:00Z", { type: "heartbeat" }),
      at("2026-12-18T22:05:00Z", { type: "heartbeat" }),
      at("2026-12-18T22:30:00Z", { type: "heartbeat" }),
      at("2026-12-18T22:31:00Z", { type: "orphan_killed", pid: 7 }),
    ];
    const summary = buildSummary(events, state([]), { heartbeatIntervalSec: 300 });
    expect(summary.markers).toMatchObject([
      { kind: "gap", label: "machine asleep or paused for 25m", durationMs: 25 * 60_000 },
      { kind: "orphan_killed", label: "Killed orphaned process 7" },
    ]);
    expect(buildSummary(events, state([])).markers.filter((m) => m.kind === "gap")).toHaveLength(1);
  });
});

describe("real run 5 sleep gap", () => {
  it("marks the 25-minute silence even though no heartbeat preceded it", () => {
    const stamps = ["10:36:19.545", "10:36:22.495", "10:36:27.453", "10:37:17.545", "10:37:22.437", "10:37:28.017", "10:37:36.425", "10:37:36.465", "11:03:10.726", "11:03:14.380", "11:03:36.266"];
    const events = stamps.map((time) => at(`2026-12-18T${time}Z`, { type: "tests_passed", ...pkg, agent: "upgrader", durationMs: 1 }));
    const gaps = buildSummary(events, state([]), { heartbeatIntervalSec: 300 }).markers;
    expect(gaps).toEqual([{ ts: "2026-12-18T11:03:10.726Z", kind: "gap", label: "machine asleep or paused for 26m", durationMs: 1_534_261 }]);
  });
});

describe("failure line and decision", () => {
  it("takes the first real failure line and states what a human should decide", () => {
    const events = [
      at("2026-12-18T22:00:00Z", { type: "tests_failed", ...pkg, agent: "upgrader", message: "[tests-failed] $ test\n\n  TypeError: actual is not a function\nmore" }),
    ];
    const summary = buildSummary(events, state([{ status: "skipped", reason: "sonar: bugs 0 -> 1" }]));
    expect(summary.items[0]).toMatchObject({ firstFailure: "TypeError: actual is not a function", needsYou: true });
    expect(summary.items[0]?.decision).toContain("SonarQube");
    expect(buildSummary([], state([{ status: "done" }])).items[0]).not.toHaveProperty("firstFailure");
    expect(decisionFor("failed", "x")).toContain("could not finish");
  });
});

describe("needsYou", () => {
  it.each([
    ["Tirion examined the failure and made no changes: fine", true],
    ["Tirion modified tests: test/a.js", true],
    ["sonar: vulnerabilities 0 -> 2", true],
    ["The night's Tirion call budget is spent.", true],
    ["axios 1 -> 2 breaks the tests. The tests still failed", true],
    ["PR already open: https://x/pull/3", false],
    ["Not queued tonight: over MAX_ITEMS_PER_RUN (2).", false],
    [undefined, false],
    ["Deprecated release: faker@6.6.6 is deprecated: x", true],
    ["Group upgrade with eslint did not go through: Peer dependency conflict: a", true],
    ["Needs you since 2026-12-18: Tirion examined the failure and made no changes: x", true],
  ])("skipped %s -> %s", (reason, expected) => {
    expect(needsYou("skipped", reason)).toBe(expected);
  });

  it("is true for failed and false for opened PRs", () => {
    expect(needsYou("failed", "x")).toBe(true);
    expect(needsYou("pr_opened", undefined)).toBe(false);
  });

  it("counts rolled-back and plain skips separately and extracts touched tests", () => {
    const events = [
      at("2026-12-18T22:00:00Z", { type: "installed", ...pkg, agent: "upgrader", durationMs: 1 }),
    ];
    const items = [
      { pkg: "a", status: "skipped" as const, reason: "Tirion modified tests: test/x.js, test/y.js", tirionSessionId: "s", tirionCallsUsed: 1 },
      { pkg: "b", status: "skipped" as const, reason: "PR already open: u" },
    ];
    const summary = buildSummary(events, state(items));
    expect(summary.hero).toMatchObject({ rolledBack: 1, skipped: 1, needsYou: 1 });
    expect(summary.items[0]?.tirion).toMatchObject({ testsTouched: ["test/x.js", "test/y.js"], summary: "" });
  });
});

describe("writing", () => {
  it("writes atomically, leaving no temp file, and the CLI rebuilds it from a data dir", async () => {
    dir = mkdtempSync(join(tmpdir(), "ns-sum-"));
    writeFileSync(join(dir, "state.json"), JSON.stringify(realState));
    writeFileSync(join(dir, "events.jsonl"), fixture("run4.events.jsonl"));
    const logs: string[] = [];
    expect(await runCli(["--", "--data", dir, "--heartbeat", "300"], (m) => logs.push(m))).toBe(0);
    expect(readdirSync(dir).sort()).toEqual(["events.jsonl", "state.json", "summary.json"]);
    expect(summarySchema.parse(JSON.parse(readFileSync(join(dir, "summary.json"), "utf8"))).hero.prsOpened).toBe(3);
    expect(logs[0]).toContain("summary.json");
    await writeSummary(buildSummary(realEvents, realState), dir);
    expect(existsSync(join(dir, "summary.json"))).toBe(true);
  });

  it("fails clearly without a state file, and parses arguments", async () => {
    dir = mkdtempSync(join(tmpdir(), "ns-sum-"));
    await expect(generateSummary(dir)).rejects.toThrow(/state.json/);
    const logs: string[] = [];
    expect(await runCli(["--data", dir], (m) => logs.push(m))).toBe(1);
    expect(parseArgs([])).toEqual({ data: "data" });
    expect(parseArgs(["--repo", "o/r"])).toEqual({ data: "data", repo: "o/r" });
    expect(parseArgs(["--", "--data", "x", "--heartbeat", "9"])).toEqual({ data: "x", heartbeat: 9 });
  });
});

describe("firstFailureLine on real run 5 messages", () => {
  const fail = (message: string): NightEvent[] => [at("2026-12-18T22:00:00Z", { type: "tests_failed", ...pkg, agent: "upgrader", message })];
  it("prefers the Error line, never a cut word", () => {
    expect(firstFailureLine(fail("[tests-failed] nsformation\n\n    Details:\n\n    SyntaxError: Cannot use import statement outside a module\n\n      1 | x"))).toBe("SyntaxError: Cannot use import statement outside a module");
    expect(firstFailureLine(fail("[tests-failed] ions, see:\n    https://jestjs.io\n\n    SyntaxError: Unexpected token 'export'\n"))).toBe("SyntaxError: Unexpected token 'export'");
    expect(firstFailureLine(fail("[tests-failed] at glob (src/fixtures.js:11:5)\n\n  ● uses glob callback API\n\n    TypeError: actual is not a function\n"))).toBe("TypeError: actual is not a function");
  });
  it("falls back to jest title, FAIL, ESLint Oops, then the first whole line", () => {
    expect(firstFailureLine(fail("[tests-failed] ars\n  ● uses glob callback API\n"))).toBe("● uses glob callback API");
    expect(firstFailureLine(fail("[tests-failed] x\nFAIL test/a.test.js\n"))).toBe("FAIL test/a.test.js");
    expect(firstFailureLine(fail("[lint-failed] $ lint\n> orders-api@1.0.0 lint\n\nOops! Something went wrong! :(\n\nESLint: 10"))).toBe("Oops! Something went wrong! :(");
    expect(firstFailureLine(fail("[build-failed] tail of word\nBuild exploded here\n"))).toBe("Build exploded here");
    expect(firstFailureLine(fail("[build-failed] lowercase only\n"))).toBeUndefined();
    expect(firstFailureLine([])).toBeUndefined();
  });
});

describe("target repo", () => {
  it("is carried into night when given", () => {
    expect(buildSummary([], state([]), { targetRepo: "o/r" }).night.targetRepo).toBe("o/r");
  });
});

describe("Tirion review and patrol in the summary", () => {
  const reviewed = [
    at("2026-12-18T22:00:00Z", { type: "tirion_review_done", ...pkg, agent: "upgrader", outcome: "no-change", note: "Nothing relied on changed.\nFine.", durationMs: 5, costUsd: 0.1 }),
    at("2026-12-18T22:01:00Z", { type: "patrol_cycle_started", cycle: 1 }),
    at("2026-12-18T22:02:00Z", { type: "patrol_cycle_done", cycle: 1, queued: 0, message: "newer-versions: no newer versions" }),
  ];

  it("shows a review line per item without counting a no-change review as a fix", () => {
    const summary = buildSummary(reviewed, state([{ status: "done", tirionSessionId: "s", tirionCallsUsed: 1 }]));
    expect(summary.items[0]).toMatchObject({ fixedByTirion: false, review: { outcome: "no-change", note: "Nothing relied on changed. Fine." } });
    expect(summary.items[0]?.tirion).toMatchObject({ attempts: 1, costUsd: 0.1, summary: "Nothing relied on changed. Fine." });
    expect(summary.hero.fixedByTirion).toBe(0);
  });

  it("puts patrol cycles on the system lane of the timeline, and counts a changing review as a fix", () => {
    const changed = [at("2026-12-18T22:00:00Z", { ...reviewed[0], outcome: "changed" }), ...reviewed.slice(1)];
    const summary = buildSummary(changed, state([{ status: "done" }]));
    expect(summary.hero.fixedByTirion).toBe(1);
    expect(summary.timeline.filter((e) => e.type.startsWith("patrol_")).map((e) => [e.lane, e.label])).toEqual([
      ["system", "Patrol cycle 1 started"],
      ["system", "Patrol cycle 1 done: newer-versions: no newer versions"],
    ]);
  });

  it("keeps two queue items of one package apart", () => {
    const events = [
      at("2026-12-18T22:00:00Z", { type: "sonar_passed", ...pkg, agent: "gatekeeper", diffs: [] }),
      at("2026-12-18T23:00:00Z", { type: "sonar_failed", ...pkg, to: "1.0.2", agent: "gatekeeper", message: "x", diffs: [] }),
    ];
    const summary = buildSummary(events, state([{ status: "done" }, { status: "skipped", to: "1.0.2", reason: "sonar: bugs 0 -> 1" }]));
    expect(summary.items.map((i) => i.sonar?.verdict)).toEqual(["accepted", "rejected"]);
  });
});

describe("regex-free failure picking stays fast and exact", () => {
  const fail = (message: string): NightEvent[] => [at("2026-12-18T22:00:00Z", { type: "tests_failed", ...pkg, agent: "upgrader", message })];
  it("handles adversarial input quickly", () => {
    for (const bad of ["Error".repeat(10_000), " ".repeat(50_000), "FAIL ".repeat(10_000), "1".repeat(50_000) + " outdat"]) {
      const started = performance.now();
      firstFailureLine(fail(`[tests-failed] ${bad}`));
      buildSummary([at("2026-12-18T22:00:00Z", { type: "queue_built", count: 1, message: bad })], state([]));
      expect(performance.now() - started).toBeLessThan(50);
    }
  });
  it("reads the outdated count", () => {
    const q = (message: string) => buildSummary([at("2026-12-18T22:00:00Z", { type: "queue_built", count: 1, message })], state([{ status: "done" }])).beforeAfter.outdatedBefore;
    expect(q("14 outdated, 0 unclassified")).toBe(14);
    expect(q("x outdated then 7 outdated")).toBe(7);
    expect(q("none outdated")).toBe(1);
  });
});

describe("baseline blocker", () => {
  it("is the first Needs-you item and counts in the hero", () => {
    const s = { ...state([]), baselineFailed: { branch: "master", reason: "master is red before any upgrade: x", at: "2026-12-18T22:00:00Z" } };
    const summary = buildSummary([at("2026-12-18T22:00:00Z", { type: "baseline_failed", branch: "master", message: "master is red before any upgrade: x" })], s);
    expect(summary.blockers).toMatchObject([{ kind: "baseline_failed", title: "master is red before any upgrade", reason: "master is red before any upgrade: x" }]);
    expect(summary.hero.needsYou).toBe(1);
    expect(summary.timeline[0]?.label).toBe("Baseline check failed: master is red before any upgrade: x");
    expect(buildSummary([], state([])).blockers).toBeUndefined();
  });
});

describe("janitor in the summary", () => {
  const base = { agent: "system", rule: "jssecurity:S5147", file: "src/a.js", issueKeys: ["K1"], ruleName: "NoSQL injection", projectKey: "p" };
  it("keeps the latest outcome per rule and file, with links, and counts janitor Tirion calls", () => {
    const events = [
      at("2026-12-18T22:00:00Z", { ...base, type: "janitor_issue_started" }),
      at("2026-12-18T22:01:00Z", { ...base, type: "janitor_issue_failed", message: "no" }),
      at("2026-12-18T22:02:00Z", { ...base, type: "janitor_issue_fixed", prUrl: "https://x/pull/1", message: "done" }),
      at("2026-12-18T22:03:00Z", { ...base, file: "b.js", projectKey: undefined, type: "janitor_issue_failed", message: "why" }),
    ];
    const summary = buildSummary(events, { ...state([]), janitor: { calls: 2, issues: 2 } });
    expect(summary.janitor).toMatchObject([
      { status: "fixed", prUrl: "https://x/pull/1", explanation: "done", issues: [{ key: "K1", url: "https://sonarcloud.io/project/issues?id=p&issues=K1&open=K1" }] },
      { status: "failed", reason: "why", issues: [{ key: "K1", url: "" }] },
    ]);
    expect(summary.hero.tirionCalls).toBe(2);
    expect(summary.timeline.map((e) => e.label)).toContain("Janitor fixed jssecurity:S5147 in src/a.js: https://x/pull/1");
    expect(summary.timeline.map((e) => e.label)).toContain("Janitor started on jssecurity:S5147 in src/a.js");
    expect(buildSummary([], state([])).janitor).toBeUndefined();
  });
});

describe("specific decisions and tidy install reasons", () => {
  const old = 'Installing eslint-plugin-jest@29.18.2 failed: rror   dev eslint-plugin-jest@"29.18.2" from the root project\nnpm error   peer eslint@"^8" from x\nnpm error   dev eslint-config-airbnb-base@"^14.0.0" from the root project';
  it("keeps the conflict lines and never starts mid-word", () => {
    const s = buildSummary([], state([{ pkg: "eslint-plugin-jest", status: "failed", reason: old }]));
    expect(s.items[0]?.reason).toBe('Installing eslint-plugin-jest@29.18.2 failed: peer eslint@"^8" from x; dev eslint-config-airbnb-base@"^14.0.0" from the root project');
    expect(s.items[0]?.decision).toBe("Upgrade together with eslint-config-airbnb-base or drop it.");
  });
  it("names the replacement and Tirion's explanation", () => {
    expect(decisionFor("skipped", "Deprecated release: faker@6.6.6 is deprecated: x. Suggested replacement: @faker-js/faker.", "faker")).toBe("Switch to @faker-js/faker.");
    expect(decisionFor("skipped", "Deprecated release: faker has been replaced by @faker-js/faker, so x", "faker")).toBe("Switch to @faker-js/faker.");
    expect(decisionFor("skipped", "Deprecated release: x is deprecated: gone.", "x")).toContain("deprecated");
    expect(decisionFor("skipped", "Tirion examined the failure and made no changes: n", "x")).toBe("Read Tirion's explanation and decide whether to upgrade by hand or skip this version.");
    expect(decisionFor("skipped", "Peer dependency conflict: a cannot. Found: eslint@8", "a")).toContain("peer dependencies");
    expect(decisionFor("failed", "Installing a@1 failed: boom", "a")).toContain("could not finish");
  });
});

describe("security in the summary", () => {
  const adv = (id: string, severity: "critical" | "low", certainty: "resolved" | "may" = "resolved") => ({ id, severity, title: "t", url: "u", certainty });
  const base = { from: "1", to: "2", bump: "patch" as const, needsYou: false, fixedByTirion: false, rolledBack: false };

  it("leaves old runs without a security block", () => {
    expect(summarySchema.safeParse(buildSummary(realEvents, realState)).success).toBe(true);
    expect(buildSummary(realEvents, realState).security).toBeUndefined();
    expect(securityOf([{ ...base, pkg: "a", status: "pr_opened" }])).toBeUndefined();
  });

  it("counts advisories of opened PRs and lists waiting packages by severity", () => {
    const result = securityOf([
      { ...base, pkg: "a", status: "pr_opened", security: { severity: "critical", advisories: [adv("1", "critical"), adv("2", "low", "may")] } },
      { ...base, pkg: "b", status: "skipped", reason: "PR already open: https://x/pull/3", security: { severity: "low", advisories: [adv("3", "low")] } },
      { ...base, pkg: "c", status: "skipped", needsYou: true, reason: "r", security: { severity: "critical", advisories: [adv("4", "critical")] } },
      { ...base, pkg: "d", status: "skipped", reason: "Not queued", security: { severity: "low", advisories: [adv("5", "low")] } },
    ]);
    expect(result).toEqual({
      resolved: 1,
      mayResolve: 1,
      highest: "critical",
      waiting: [
        { pkg: "c", severity: "critical", count: 1, state: "needs-you" },
        { pkg: "b", severity: "low", count: 1, state: "open-pr", prUrl: "https://x/pull/3" },
      ],
    });
  });
});
