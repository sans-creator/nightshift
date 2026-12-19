import { describe, expect, it, vi } from "vitest";
import { describeFinding, getHotspots, getIssues, getMeasures, judge, newFindings, waitForCeTask, type Measures, type SonarConfig } from "./sonar.js";

const TOKEN = "squ_supersecret_token";
const wait = { timeoutMs: 60_000, pollMs: 5000 };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function setup(...responses: Array<Response | Error>) {
  const fetchFn = vi.fn<typeof fetch>();
  for (const response of responses) {
    if (response instanceof Error) {
      fetchFn.mockRejectedValueOnce(response);
    } else {
      fetchFn.mockResolvedValueOnce(response);
    }
  }
  const sleeps: number[] = [];
  let clock = 0;
  const config: SonarConfig = {
    token: TOKEN,
    fetchFn,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    now: () => clock,
    backoffMs: 10,
  };
  return { fetchFn, sleeps, config };
}

const task = (status: string) => json({ task: { status } });

describe("waitForCeTask", () => {
  it("polls through PENDING and IN_PROGRESS until SUCCESS", async () => {
    const { fetchFn, config, sleeps } = setup(task("PENDING"), task("IN_PROGRESS"), task("SUCCESS"));
    expect(await waitForCeTask("abc", wait, config)).toEqual({ ok: true });
    expect(fetchFn).toHaveBeenCalledTimes(3);
    expect(sleeps).toEqual([5000, 5000]);
    expect(String(fetchFn.mock.calls[0]?.[0])).toBe("https://sonarcloud.io/api/ce/task?id=abc");
  });

  it.each(["FAILED", "CANCELED"])("reports %s as a failed scan", async (status) => {
    const { config } = setup(task(status));
    expect(await waitForCeTask("abc", wait, config)).toEqual({
      ok: false,
      reason: "task-failed",
      message: `scan failed (CE task ${status})`,
    });
  });

  it("survives a network error and 5xx mid-wait, then succeeds", async () => {
    const down = Array.from({ length: 4 }, () => new TypeError("fetch failed"));
    const { config } = setup(task("IN_PROGRESS"), ...down, json({}, 503), json({}, 503), json({}, 503), json({}, 503), task("SUCCESS"));
    expect(await waitForCeTask("abc", wait, config)).toEqual({ ok: true });
  });

  it("times out with 'no result after Nm' and never turns network errors into a verdict", async () => {
    const errors = Array.from({ length: 400 }, () => new TypeError("fetch failed"));
    const { config } = setup(...errors);
    const result = await waitForCeTask("abc", { timeoutMs: 30 * 60_000, pollMs: 5000 }, config);
    expect(result).toMatchObject({ ok: false, reason: "timeout" });
    expect(result.ok ? "" : result.message).toMatch(/^no result after 30m \(last error: network error/);
  });

  it("times out on a task that never finishes", async () => {
    const { config } = setup(...Array.from({ length: 20 }, () => task("IN_PROGRESS")));
    const result = await waitForCeTask("abc", { timeoutMs: 20_000, pollMs: 5000 }, config);
    expect(result).toEqual({ ok: false, reason: "timeout", message: "no result after 0m" });
  });

  it("returns auth and malformed answers at once", async () => {
    const auth = setup(json({}, 401));
    expect(await waitForCeTask("abc", wait, auth.config)).toMatchObject({ ok: false, reason: "auth" });
    expect(auth.fetchFn).toHaveBeenCalledTimes(1);
    expect(await waitForCeTask("abc", wait, setup(json({ nope: 1 })).config)).toMatchObject({ reason: "http" });
    expect(await waitForCeTask("abc", wait, setup(json({}, 404)).config)).toMatchObject({ reason: "http" });
    expect(await waitForCeTask("abc", wait, setup(new Response("<html>", { status: 200 })).config)).toMatchObject({ reason: "http" });
  });

  it("never puts the token in a returned message", async () => {
    const { config } = setup(...Array.from({ length: 50 }, () => new TypeError(`boom ${TOKEN}`)));
    const result = await waitForCeTask("abc", { timeoutMs: 1000, pollMs: 100 }, config);
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    const empty = setup(json({}, 401));
    empty.config.token = "";
    expect(await waitForCeTask("abc", wait, empty.config)).toMatchObject({ reason: "auth" });
  });

  it("sends basic auth with an empty password", async () => {
    const { fetchFn, config } = setup(task("SUCCESS"));
    await waitForCeTask("abc", wait, config);
    const init = fetchFn.mock.calls[0]?.[1];
    expect((init?.headers as Record<string, string>).Authorization).toBe(`Basic ${Buffer.from(`${TOKEN}:`).toString("base64")}`);
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });
});

describe("getMeasures", () => {
  it("parses the metrics as numbers and skips ones Sonar did not report", async () => {
    const body = {
      component: {
        measures: [
          { metric: "bugs", value: "0" },
          { metric: "sqale_rating", value: "1.0" },
          { metric: "coverage", value: "88.4" },
          { metric: "code_smells" },
        ],
      },
    };
    const { fetchFn, config } = setup(json(body));
    expect(await getMeasures("proj", config)).toEqual({ ok: true, measures: { bugs: 0, sqale_rating: 1, coverage: 88.4 } });
    const url = String(fetchFn.mock.calls[0]?.[0]);
    expect(url).toContain("/api/measures/component?component=proj");
    expect(url).toContain("metricKeys=bugs%2Cvulnerabilities%2Csecurity_hotspots%2Ccode_smells%2Creliability_rating%2Csecurity_rating%2Csqale_rating%2Ccoverage");
  });

  it("reports http, auth and shape failures", async () => {
    expect(await getMeasures("p", setup(json({}, 403)).config)).toMatchObject({ reason: "auth" });
    expect(await getMeasures("p", setup(json({ x: 1 })).config)).toMatchObject({ reason: "http" });
    const flaky = setup(json({}, 500), json({}, 500), json({}, 500), json({}, 500));
    expect(await getMeasures("p", flaky.config)).toMatchObject({ reason: "http" });
    expect(flaky.sleeps).toEqual([10, 20, 40]);
  });
});

describe("judge", () => {
  const base: Measures = {
    bugs: 0,
    vulnerabilities: 0,
    security_hotspots: 0,
    code_smells: 5,
    reliability_rating: 1,
    security_rating: 1,
    sqale_rating: 1,
    coverage: 88.4,
  };

  it("accepts identical measures and carries every diff", () => {
    const verdict = judge(base, { ...base }, 1);
    expect(verdict.pass).toBe(true);
    expect(verdict.reasons).toEqual([]);
    expect(verdict.diffs).toHaveLength(8);
    expect(verdict.diffs.find((diff) => diff.metric === "coverage")).toEqual({
      metric: "coverage",
      baseline: 88.4,
      candidate: 88.4,
      regressed: false,
    });
  });

  it.each([
    ["bugs", { bugs: 1 }, "sonar: bugs 0 -> 1"],
    ["vulnerabilities", { vulnerabilities: 2 }, "sonar: vulnerabilities 0 -> 2"],
    ["hotspots", { security_hotspots: 3 }, "sonar: security_hotspots 0 -> 3"],
    ["smells", { code_smells: 6 }, "sonar: code_smells 5 -> 6"],
    ["reliability", { reliability_rating: 2 }, "sonar: reliability_rating 1 -> 2"],
    ["security", { security_rating: 3 }, "sonar: security_rating 1 -> 3"],
    ["maintainability", { sqale_rating: 2 }, "sonar: sqale_rating 1 -> 2"],
  ])("rejects a regression in %s", (_name, over, reason) => {
    const verdict = judge(base, { ...base, ...over }, 1);
    expect(verdict.pass).toBe(false);
    expect(verdict.reasons).toEqual([reason]);
  });

  it("accepts improvements", () => {
    expect(judge(base, { ...base, code_smells: 1, coverage: 95 }, 1).pass).toBe(true);
    expect(judge({ ...base, sqale_rating: 2 }, base, 1).pass).toBe(true);
  });

  it("allows a coverage drop up to the tolerance and rejects just past it", () => {
    expect(judge(base, { ...base, coverage: 87.4 }, 1).pass).toBe(true);
    const past = judge(base, { ...base, coverage: 87.39 }, 1);
    expect(past.pass).toBe(false);
    expect(past.reasons).toEqual(["sonar: coverage 88.4 -> 87.39"]);
    expect(judge(base, { ...base, coverage: 87.0 }, 2).pass).toBe(true);
  });

  it("rejects a metric the candidate lacks, and ignores one the baseline lacks", () => {
    const noCoverage: Measures = { ...base, coverage: undefined };
    expect(judge(base, noCoverage, 1).reasons).toEqual(["sonar: coverage 88.4 -> n/a"]);
    expect(judge(noCoverage, base, 1).pass).toBe(true);
  });
});

describe("findings", () => {
  const f = (over: Partial<Parameters<typeof describeFinding>[0]> = {}) => ({
    key: "k",
    rule: "js:S1",
    file: "src/a.js",
    line: 3 as number | undefined,
    message: "m",
    ...over,
  });

  it("reads open issues, stripping the project prefix, and asks for 100 unresolved", async () => {
    const body = { issues: [{ key: "K", rule: "js:S1", component: "proj:src/a.js", line: 3, message: "m" }, { key: "L", rule: "js:S2", component: "other", message: "n" }] };
    const { fetchFn, config } = setup(json(body));
    expect(await getIssues("proj", config)).toEqual({
      ok: true,
      findings: [f({ key: "K" }), f({ key: "L", rule: "js:S2", file: "other", line: undefined, message: "n" })],
    });
    const url = String(fetchFn.mock.calls[0]?.[0]);
    expect(url).toContain("/api/issues/search?componentKeys=proj&resolved=false&ps=100");
  });

  it("reads hotspots to review", async () => {
    const { fetchFn, config } = setup(json({ hotspots: [{ key: "H", ruleKey: "js:S5", component: "proj:x.js", line: 1, message: "r" }] }));
    expect(await getHotspots("proj", config)).toEqual({ ok: true, findings: [f({ key: "H", rule: "js:S5", file: "x.js", line: 1, message: "r" })] });
    expect(String(fetchFn.mock.calls[0]?.[0])).toContain("/api/hotspots/search?projectKey=proj&status=TO_REVIEW&ps=100");
  });

  it("reports failures and bad shapes", async () => {
    expect(await getIssues("p", setup(json({}, 403)).config)).toMatchObject({ reason: "auth" });
    expect(await getIssues("p", setup(json({ x: 1 })).config)).toMatchObject({ reason: "http" });
    expect(await getHotspots("p", setup(json({}, 404)).config)).toMatchObject({ reason: "http" });
    expect(await getHotspots("p", setup(json({ x: 1 })).config)).toMatchObject({ reason: "http" });
  });

  it("diffs on rule + file + message, ignoring line shifts, and counts duplicates", () => {
    const base = [f({ line: 1 }), f({ line: 2 })];
    expect(newFindings([f({ line: 50 }), f({ line: 60 })], base)).toEqual([]);
    expect(newFindings([f({ line: 5 }), f({ line: 6 }), f({ line: 7, key: "third" })], base).map((x) => x.key)).toEqual(["third"]);
    expect(newFindings([f({ message: "other" }), f({ file: "b.js" }), f({ rule: "js:S9" })], base)).toHaveLength(3);
  });

  it("describes a finding as `<rule> <file>:<line> <message>`", () => {
    expect(describeFinding(f())).toBe("js:S1 src/a.js:3 m");
    expect(describeFinding(f({ line: undefined }))).toBe("js:S1 src/a.js m");
  });
});

describe("open issues and rules", () => {
  it("reads OPEN and CONFIRMED issues with type, severity and range", async () => {
    const body = { issues: [{ key: "K", rule: "r:1", type: "BUG", severity: "MAJOR", component: "p:src/a.js", textRange: { startLine: 3, endLine: 5 }, message: "m" }, { key: "L", rule: "r:2", component: "p:b.js", line: 7, message: "n" }] };
    const { fetchFn, config } = setup(json(body));
    const { getOpenIssues } = await import("./sonar.js");
    expect(await getOpenIssues("p", config)).toEqual({ ok: true, issues: [
      { key: "K", rule: "r:1", type: "BUG", severity: "MAJOR", file: "src/a.js", line: 3, endLine: 5, message: "m" },
      { key: "L", rule: "r:2", type: "CODE_SMELL", severity: "INFO", file: "b.js", line: 7, endLine: 7, message: "n" },
    ] });
    expect(String(fetchFn.mock.calls[0]?.[0])).toContain("issueStatuses=OPEN%2CCONFIRMED");
    expect(await getOpenIssues("p", setup(json({}, 403)).config)).toMatchObject({ reason: "auth" });
    expect(await getOpenIssues("p", setup(json({ x: 1 })).config)).toMatchObject({ reason: "http" });
  });

  it("reads a rule's name and plain description, and builds issue links", async () => {
    const { getRule, stripTags, issueUrl } = await import("./sonar.js");
    expect(await getRule("r:1", setup(json({ rule: { name: "N", htmlDesc: "<p>Do &lt;not&gt;  <b>x</b></p>" } })).config)).toEqual({ ok: true, rule: { name: "N", description: "Do <not> x" } });
    expect(await getRule("r:1", setup(json({ rule: { name: "N", mdDesc: "md" } })).config)).toMatchObject({ rule: { description: "md" } });
    expect(await getRule("r:1", setup(json({ rule: { name: "N", descriptionSections: [{ content: "<i>a</i>" }, {}] } })).config)).toMatchObject({ rule: { description: "a" } });
    expect(await getRule("r:1", setup(json({ rule: { name: "N" } })).config)).toMatchObject({ rule: { description: "" } });
    expect(await getRule("r:1", setup(json({}, 403)).config)).toMatchObject({ reason: "auth" });
    expect(await getRule("r:1", setup(json({ x: 1 })).config)).toMatchObject({ reason: "http" });
    const started = performance.now();
    stripTags("<".repeat(50_000));
    expect(performance.now() - started).toBeLessThan(50);
    expect(issueUrl("a b", "K")).toBe("https://sonarcloud.io/project/issues?id=a%20b&issues=K&open=K");
  });
});

describe("taint flows and source lines", () => {
  it("reads flow steps with additionalFields=_all, and numbered source lines", async () => {
    const { getOpenIssues, getSourceLines } = await import("./sonar.js");
    const body = { issues: [{ key: "K", rule: "jssecurity:S5147", component: "p:a.js", line: 3, message: "m", flows: [
      { locations: [{ component: "p:a.js", textRange: { startLine: 1, endLine: 2 }, msg: "src" }, { component: "p:b.js", textRange: { startLine: 7, endLine: 7 } }] },
      { locations: [] },
    ] }] };
    const { fetchFn, config } = setup(json(body));
    const result = await getOpenIssues("p", config);
    expect(result.ok && result.issues[0]?.flows).toEqual([[
      { component: "p:a.js", file: "a.js", line: 1, endLine: 2, message: "src" },
      { component: "p:b.js", file: "b.js", line: 7, endLine: 7, message: "" },
    ]]);
    expect(String(fetchFn.mock.calls[0]?.[0])).toContain("additionalFields=_all");
    const lines = setup(json({ sources: [{ line: 5, code: "<span>foo()</span>" }, { line: 6 }] }));
    expect(await getSourceLines("p:a.js", 5, 6, lines.config)).toEqual({ ok: true, text: "5: foo()\n6: " });
    expect(String(lines.fetchFn.mock.calls[0]?.[0])).toContain("/api/sources/lines?key=p%3Aa.js&from=5&to=6");
    expect(await getSourceLines("p:a.js", 1, 1, setup(json({}, 403)).config)).toMatchObject({ reason: "auth" });
    expect(await getSourceLines("p:a.js", 1, 1, setup(json({ x: 1 })).config)).toMatchObject({ reason: "http" });
  });
});
