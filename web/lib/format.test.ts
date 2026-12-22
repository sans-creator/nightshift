import { describe, expect, it } from "vitest";
import type { Summary } from "../../src/agents/summary.js";
import {
  securityView, LANES, beforeAfterBars, beforeAfterHeadline, baselineRatings, clock, costLine, heroTiles, nightDate, ratingLetter, repoUrl, sections, sonarGlance, subtitle, waitingRows, diffRows, formatCost, formatDuration, formatMetric, groupByLane, heroSentence,
  needsYouCount, needsYouItems, nightSentence, reviewLine, janitorRows, nightBounds, positionPct, shortPr, sonarBadge, sortItems, statusLabel, trainHeadline, trainOnly, trainView, headlineParts, type ItemView,
} from "./format.js";

const item = (over: Partial<ItemView>): ItemView => ({ pkg: "a", from: "1", to: "2", bump: "patch", status: "pr_opened", needsYou: false, rolledBack: false, ...over });

const summary = {
  night: { runId: "r", startedAt: "2026-12-18T10:00:00Z", durationMs: 33 * 60_000, status: "finished" },
  hero: { packagesChecked: 14, prsOpened: 3, fixedByTirion: 3, rolledBack: 0, skipped: 0, needsYou: 1, tirionCalls: 3, costUsd: 0.4708 },
  items: [],
  timeline: [{ ts: "2026-12-18T10:30:00Z", lane: "scout", type: "x", label: "L" }],
  markers: [],
  beforeAfter: { outdatedBefore: 14, outdatedIfMerged: 11, sonarBaseline: {} },
} as Summary;

describe("formatDuration / formatCost", () => {
  it("renders seconds, minutes and hours", () => {
    expect(formatDuration(-5)).toBe("0s");
    expect(formatDuration(45_000)).toBe("45s");
    expect(formatDuration(2_150_185)).toBe("36m");
    expect(formatDuration(3_600_000)).toBe("1h");
    expect(formatDuration(7_500_000)).toBe("2h 5m");
    expect(formatCost(0.4708)).toBe("$0.47");
  });
});

describe("heroSentence with Sonar fixes", () => {
  const fixed = (n: number) => Array.from({ length: n }, () => ({ status: "fixed" }));
  it("counts janitor fixes in headline and tile", () => {
    const janitorNight = { ...summary, hero: { ...summary.hero, packagesChecked: 39, prsOpened: 0, fixedByTirion: 0, needsYou: 4 }, night: { ...summary.night, durationMs: 22_500_000 }, janitor: [...fixed(3), { status: "failed" }] } as Summary;
    expect(heroSentence(janitorNight)).toBe("While you slept: 6h 15m, 39 packages checked, 3 Sonar issues fixed by Tirion, 4 need you");
    expect(heroTiles(janitorNight).find((t) => t.label === "Sonar issues fixed")?.value).toBe("3");
    const both = { ...summary, janitor: fixed(1) } as Summary;
    expect(heroSentence(both)).toContain("3 PRs opened, 3 fixed by Tirion, 1 Sonar issue fixed by Tirion");
  });
});

describe("merge train", () => {
  const counts = (total: number, critical: number) => ({ critical, high: total - critical, moderate: 0, low: 0, total });
  const row = (number: number) => ({ number, title: `t${number}`, url: `https://x/pull/${number}`, packages: [{ pkg: `p${number}`, from: "1.0.0", to: "2.0.0" }] });
  const train: NonNullable<Summary["train"]> = {
    status: "done",
    prUrl: "https://x/pull/9",
    message: "opened",
    included: Array.from({ length: 31 }, (_, i) => ({ ...row(i + 10), byTirion: i === 0, ...(i === 0 ? { note: "Rounded." } : {}), ...(i === 1 ? { severity: "critical" as const } : {}) })),
    excluded: [
      { ...row(4), packages: [], reason: "tests fail: a › b" },
      { ...row(5), reason: "superseded by #6: it moves p5 to 2.1.0 (this PR: 2.0.0)" },
      { ...row(7), reason: "held back: Sonar (sonar: coverage 82.7 -> 81)" },
    ],
    auditBefore: counts(107, 10),
    auditAfter: counts(23, 0),
    diffs: [{ metric: "bugs", baseline: 0, candidate: 0, regressed: false }],
  };
  const withTrain = { ...summary, train } as Summary;

  it("leads the headline with the train", () => {
    expect(trainHeadline(withTrain)).toBe("Merge 1 PR to land 31 upgrades: vulnerabilities 107 -> 23, critical 10 -> 0");
    expect(heroSentence(withTrain)).toBe("Merge 1 PR to land 31 upgrades: vulnerabilities 107 -> 23, critical 10 -> 0. While you slept: 33m, 14 packages checked, 3 PRs opened, 3 fixed by Tirion, 1 needs you");
    const noAudit = { ...summary, train: { ...train, auditBefore: undefined, auditAfter: undefined } } as Summary;
    expect(trainHeadline(noAudit)).toBe("Merge 1 PR to land 31 upgrades");
    expect(trainHeadline({ ...summary, train: { ...train, prUrl: undefined } } as Summary)).toBeUndefined();
  });

  it("gives the section its tables, and nothing for nights without a train", () => {
    const view = trainView(withTrain);
    expect(view?.included[0]).toEqual({ number: 10, url: "https://x/pull/10", packages: "p10", versions: "1.0.0 → 2.0.0", security: "-", byTirion: true, note: "Rounded." });
    expect(view?.included[1]?.security).toBe("critical");
    expect(view?.leftOut).toEqual([{ number: 4, url: "https://x/pull/4", packages: "(no dependency change)", reason: "tests fail: a › b" }]);
    expect(view?.superseded.map((out) => out.number)).toEqual([5]);
    expect(view?.heldBack).toEqual([{ number: 7, url: "https://x/pull/7", packages: "p7", reason: "held back: Sonar (sonar: coverage 82.7 -> 81)" }]);
    expect(view?.audit[0]).toEqual({ severity: "critical", before: "10", after: "0" });
    expect(view?.diffs[0]).toMatchObject({ metric: "bugs", before: "0", after: "0" });
    const running = trainView({ ...summary, train: { status: "running", included: [], excluded: [], auditBefore: counts(1, 0), diffs: [] } } as Summary);
    expect(running).toMatchObject({ running: true, audit: expect.arrayContaining([{ severity: "total", before: "1", after: "n/a" }]) });
    expect(trainView({ ...summary, train: { ...train, auditBefore: undefined, auditAfter: undefined } } as Summary)?.audit).toEqual([]);
    expect(trainView(summary)).toBeUndefined();
    expect(heroSentence(summary)).toBe("While you slept: 33m, 14 packages checked, 3 PRs opened, 3 fixed by Tirion, 1 needs you");
  });

  it("tells a train-only night by what the train did", () => {
    const only = { ...withTrain, hero: { ...summary.hero, packagesChecked: 0 } } as Summary;
    expect(trainOnly(only)).toBe(true);
    expect(trainOnly(withTrain)).toBe(false);
    expect(trainOnly({ ...only, janitor: [{ rule: "r", file: "f", status: "fixed", issues: [] }] } as Summary)).toBe(false);
    expect(headlineParts(only)).toEqual(["31 PRs combined", "1 left out", "1 superseded", "1 held back"]);
    expect(headlineParts({ ...only, train: { ...train, included: [], excluded: [] } } as Summary)).toEqual(["0 PRs combined", "0 left out"]);
  });
});

describe("heroSentence", () => {
  it("matches the spec sentence, pluralising", () => {
    expect(heroSentence(summary)).toBe("While you slept: 33m, 14 packages checked, 3 PRs opened, 3 fixed by Tirion, 1 needs you");
    const one = { ...summary, hero: { ...summary.hero, packagesChecked: 1, prsOpened: 1, needsYou: 2 } } as Summary;
    expect(heroSentence(one)).toContain("1 package checked, 1 PR opened");
    expect(heroSentence(one)).toContain("2 need you");
  });

  it("has a night-only sentence without the train lead", () => {
    expect(nightSentence(summary)).toBe(heroSentence(summary));
    expect(nightSentence({ ...summary, train: { status: "done", prUrl: "https://x/pull/1", included: [{ number: 1 }], excluded: [], diffs: [] } } as unknown as Summary)).toBe(heroSentence(summary));
  });
});

describe("needsYouCount", () => {
  it("counts needs-you items and blockers, like the section heading", () => {
    expect(needsYouCount(summary)).toBe(0);
    const blocker = { kind: "k", title: "t", reason: "r", decision: "d" };
    expect(needsYouCount({ ...summary, items: [item({ needsYou: true }), item({ pkg: "b" })], blockers: [blocker] } as Summary)).toBe(2);
  });
});

describe("items", () => {
  it("labels status with a glyph and text", () => {
    expect(statusLabel(item({}))).toEqual({ glyph: "✓", text: "PR opened" });
    expect(statusLabel(item({ status: "skipped", rolledBack: true }))).toEqual({ glyph: "↩", text: "Rolled back" });
    expect(statusLabel(item({ status: "skipped" })).text).toBe("Skipped");
    expect(statusLabel(item({ status: "failed" })).glyph).toBe("✕");
  });

  it("sorts PRs first, then trouble, ties by name, and filters needsYou", () => {
    const list = [item({ pkg: "z", status: "skipped" }), item({ pkg: "b" }), item({ pkg: "a" }), item({ pkg: "f", status: "failed", needsYou: true })];
    expect(sortItems(list).map((entry) => entry.pkg)).toEqual(["a", "b", "f", "z"]);
    expect(needsYouItems(list).map((entry) => entry.pkg)).toEqual(["f"]);
  });

  it("shortens PR urls", () => {
    expect(shortPr("https://github.com/o/r/pull/12")).toBe("PR #12");
    expect(shortPr("https://x")).toBe("https://x");
  });
});

describe("sonar", () => {
  it("formats metrics and diff rows", () => {
    expect(formatMetric("coverage", 88.4)).toBe("88.4%");
    expect(formatMetric("bugs", 0)).toBe("0");
    expect(formatMetric("bugs", undefined)).toBe("n/a");
    expect(diffRows([{ metric: "code_smells", baseline: 1, candidate: 2, regressed: true }])).toEqual([{ metric: "code smells", before: "1", after: "2", regressed: true }]);
    expect(sonarBadge({ verdict: "accepted", diffs: [], feedbackIssues: [] })).toBe("✓ Sonar accepted");
    expect(sonarBadge({ verdict: "rejected", diffs: [], feedbackIssues: [] })).toBe("✕ Sonar rejected");
  });
});

describe("timeline helpers", () => {
  it("groups by lane, always listing every lane", () => {
    const lanes = groupByLane(summary.timeline);
    expect(Object.keys(lanes)).toEqual([...LANES]);
    expect(lanes.scout).toHaveLength(1);
    expect(lanes.system).toEqual([]);
  });

  it("positions timestamps within the night, clamped", () => {
    const start = "2026-12-18T10:00:00Z";
    const end = "2026-12-18T12:00:00Z";
    expect(positionPct("2026-12-18T11:00:00Z", start, end)).toBe(50);
    expect(positionPct("2026-12-18T09:00:00Z", start, end)).toBe(0);
    expect(positionPct("2026-12-18T13:00:00Z", start, end)).toBe(100);
    expect(positionPct("2026-12-18T11:00:00Z", start, start)).toBe(0);
    expect(clock("2026-12-18T10:37:22.437Z")).toBe("10:37");
  });

  it("finds the night's bounds and the before/after lines", () => {
    expect(nightBounds(summary)).toEqual({ start: "2026-12-18T10:00:00Z", end: "2026-12-18T10:30:00Z" });
    expect(nightBounds({ ...summary, night: { ...summary.night, finishedAt: "2026-12-18T10:40:00Z" } } as Summary).end).toBe("2026-12-18T10:40:00Z");
    expect(nightBounds({ ...summary, timeline: [] } as Summary).end).toBe("2026-12-18T10:00:00Z");
    expect(beforeAfterHeadline(summary)).toBe("14 outdated → 11 if you merge");
  });
});

describe("reviewLine", () => {
  it("describes each review outcome, and nothing without one", () => {
    expect(reviewLine(item({}))).toBeUndefined();
    expect(reviewLine(item({ review: { outcome: "no-change", note: "Fine." } }))).toEqual({ glyph: "✓", text: "Tirion review: nothing to change. Fine." });
    expect(reviewLine(item({ review: { outcome: "changed", note: "Edited." } }))?.glyph).toBe("◆");
    expect(reviewLine(item({ review: { outcome: "skipped", note: "not reviewed by Tirion: budget" } }))).toEqual({ glyph: "–", text: "not reviewed by Tirion: budget" });
  });
});

describe("report header, tiles and sections", () => {
  const withRepo = { ...summary, night: { ...summary.night, targetRepo: "o/orders" } } as Summary;
  it("builds the subtitle, links, tiles and cost line", () => {
    expect(subtitle(withRepo)).toBe("Morning report · o/orders · night of 18 Dec 2026");
    expect(subtitle(summary)).toBe("Morning report · night of 18 Dec 2026");
    expect(repoUrl("o/r")).toBe("https://github.com/o/r");
    expect(repoUrl(undefined)).toBeUndefined();
    expect(nightDate("2026-01-05T00:00:00Z")).toBe("5 Jan 2026");
    expect(nightDate("2026-13-05")).toBe("5 ? 2026");
    expect(heroTiles(summary).map((t) => t.value)).toEqual(["14", "3", "3", "0", "1", "33m"]);
    expect(costLine(summary)).toBe("est. model cost $0.47 · 3 Tirion calls");
    expect(costLine({ ...summary, hero: { ...summary.hero, tirionCalls: 1 } } as Summary)).toContain("1 Tirion call");
  });

  it("puts each item in exactly one section", () => {
    const list = [
      item({ pkg: "n", status: "skipped", needsYou: true, reason: "sonar: bugs 0 -> 1" }),
      item({ pkg: "o" }),
      item({ pkg: "w", status: "skipped", reason: "PR already open: https://github.com/o/r/pull/3" }),
      item({ pkg: "s", status: "skipped", reason: "Not queued tonight" }),
    ];
    const result = sections(list);
    expect(result.needs.map((i) => i.pkg)).toEqual(["n"]);
    expect(result.opened.map((i) => i.pkg)).toEqual(["o"]);
    expect(result.waiting).toEqual([{ pkg: "w", from: "1", to: "2", bump: "patch", url: "https://github.com/o/r/pull/3" }]);
    expect(result.other.map((i) => i.pkg)).toEqual(["s"]);
    expect(waitingRows(list)).toHaveLength(1);
  });

  it("gives a Sonar glance", () => {
    expect(sonarGlance(item({}))).toBeUndefined();
    const sonar = (verdict: "accepted" | "rejected", diffs: ItemView["sonar"] extends infer S ? NonNullable<S>["diffs"] : never) => item({ sonar: { verdict, diffs, feedbackIssues: [] } });
    expect(sonarGlance(sonar("accepted", []))).toEqual({ glyph: "✓", text: "Sonar: no regression" });
    expect(sonarGlance(sonar("rejected", []))?.text).toBe("Sonar: rejected");
    expect(sonarGlance(sonar("rejected", [{ metric: "bugs", baseline: 0, candidate: 1, regressed: true }]))?.text).toBe("Sonar: bugs 0 -> 1");
  });

  it("draws before/after bars and baseline ratings only when present", () => {
    expect(beforeAfterBars(summary)).toEqual([
      { label: "outdated now", value: 14, pct: 100 },
      { label: "if you merge", value: 11, pct: (11 / 14) * 100 },
    ]);
    expect(beforeAfterBars({ ...summary, beforeAfter: { outdatedBefore: 0, outdatedIfMerged: 0, sonarBaseline: {} } } as Summary)[0]?.pct).toBe(0);
    expect(baselineRatings(summary)).toEqual([]);
    const rated = { ...summary, beforeAfter: { ...summary.beforeAfter, sonarBaseline: { sqale_rating: 1, security_rating: 2 } } } as Summary;
    expect(baselineRatings(rated)).toEqual([{ label: "security", letter: "B" }, { label: "maintainability", letter: "A" }]);
    expect(ratingLetter(9)).toBe("9");
  });
});

describe("janitorRows", () => {
  it("lists fixed before failed and drops links without a project", () => {
    const s = { ...summary, janitor: [
      { rule: "r", file: "a.js", status: "failed", issues: [{ key: "K", url: "" }], reason: "no" },
      { rule: "r2", ruleName: "Name", file: "b.js", status: "fixed", issues: [{ key: "K2", url: "https://s/K2" }], prUrl: "https://x/pull/1", explanation: "ok" },
    ] } as Summary;
    expect(janitorRows(s).map((r) => [r.title, r.status, r.glyph, r.note, r.issues.length])).toEqual([["Name in b.js", "fixed", "✓", "ok", 1], ["r in a.js", "failed", "✕", "no", 0]]);
    expect(janitorRows(summary)).toEqual([]);
  });

  it("flags a fix that declares a behaviour change as needs-human", () => {
    const s = { ...summary, janitor: [
      { rule: "a", file: "a.js", status: "fixed", issues: [], explanation: "BEHAVIOUR CHANGE: exits with code 2\n\nbody" },
      { rule: "b", file: "b.js", status: "fixed", issues: [], explanation: "BEHAVIOUR CHANGE: none\n\nbody" },
      { rule: "c", file: "c.js", status: "failed", issues: [], reason: "BEHAVIOUR CHANGE: x" },
    ] } as Summary;
    expect(janitorRows(s).map((r) => r.needsHuman)).toEqual(["exits with code 2", undefined, undefined]);
  });
});

describe("securityView", () => {
  it("is absent for old summaries and adds a Security tile otherwise", () => {
    expect(securityView(summary)).toBeUndefined();
    expect(heroTiles(summary).some((t) => t.label === "Security")).toBe(false);
    const withSecurity = { ...summary, security: { resolved: 3, mayResolve: 1, highest: "critical", waiting: [] } } as Summary;
    expect(securityView(withSecurity)).toEqual({ resolved: 3, mayResolve: 1, highest: "critical", waiting: [] });
    expect(heroTiles(withSecurity).find((t) => t.label === "Security")?.value).toBe("4");
  });
});
