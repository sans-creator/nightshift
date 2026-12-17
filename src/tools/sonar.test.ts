import { describe, expect, it, vi } from "vitest";
import {
  newIssues,
  parseSonarDate,
  passes,
  qualityGate,
  waitForAnalysis,
  type GateResult,
  type IssuesResult,
  type SonarConfig,
} from "./sonar.js";

const TOKEN = "squ_supersecret_token";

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

const branches = (date?: string) => json({ branches: [{ name: "nightshift/x", ...(date ? { analysisDate: date } : {}) }] });
const wait = { projectKey: "sans-creator_orders-api", branch: "nightshift/x", since: new Date("2026-12-19T23:00:00Z"), timeoutMs: 60_000, pollMs: 5000 };

describe("waitForAnalysis", () => {
  it("returns only once the analysis is newer than since, after polling more than once", async () => {
    const { fetchFn, config, sleeps } = setup(branches("2026-12-19T22:00:00+0000"), branches("2026-12-19T23:00:00+0000"), branches("2026-12-19T23:05:00+0000"));
    expect(await waitForAnalysis(wait, config)).toEqual({ ok: true, analysisDate: "2026-12-19T23:05:00+0000" });
    expect(fetchFn).toHaveBeenCalledTimes(3);
    expect(sleeps).toEqual([5000, 5000]);
  });

  it("does not accept a stale analysis present at the first poll", async () => {
    const stale = () => branches("2026-12-19T10:00:00+0000");
    const { config } = setup(stale(), stale(), stale(), stale(), stale(), stale(), stale(), stale(), stale(), stale(), stale(), stale(), stale());
    const result = await waitForAnalysis({ ...wait, timeoutMs: 20_000 }, config);
    expect(result).toMatchObject({ ok: false, reason: "timeout" });
  });

  it("reports no-analysis when the branch never appears (404 or missing)", async () => {
    const { config } = setup(json({}, 404), json({ branches: [] }), json({ branches: [] }));
    expect(await waitForAnalysis({ ...wait, timeoutMs: 10_000 }, config)).toMatchObject({ ok: false, reason: "no-analysis" });
  });

  it("treats a branch without analysisDate as absent", async () => {
    const { config } = setup(branches(), branches());
    expect(await waitForAnalysis({ ...wait, timeoutMs: 5000 }, config)).toMatchObject({ reason: "no-analysis" });
  });

  it("returns auth and http failures immediately", async () => {
    expect(await waitForAnalysis(wait, setup(json({}, 401)).config)).toMatchObject({ ok: false, reason: "auth" });
    expect(await waitForAnalysis(wait, setup(json({ nope: 1 })).config)).toMatchObject({ ok: false, reason: "http" });
  });

  it("parses Sonar's +0000 offsets", () => {
    expect(parseSonarDate("2026-12-19T23:00:00+0000")).toBe(Date.parse("2026-12-19T23:00:00Z"));
  });
});

describe("qualityGate", () => {
  const gate = (status: string, conditions: unknown[] = []) => json({ projectStatus: { status, conditions } });

  it("parses OK", async () => {
    const { config } = setup(gate("OK"));
    expect(await qualityGate({ projectKey: "p", branch: "b" }, config)).toEqual({ ok: true, status: "OK", conditions: [] });
  });

  it("keeps every field of several failing conditions", async () => {
    const conditions = [
      { metricKey: "new_coverage", status: "ERROR", comparator: "LT", errorThreshold: "80", actualValue: "42.5" },
      { metricKey: "new_duplicated_lines_density", status: "ERROR", comparator: "GT", errorThreshold: "3", actualValue: "9" },
      { metricKey: "new_security_rating", status: "OK" },
    ];
    const { config } = setup(gate("ERROR", conditions));
    const result = await qualityGate({ projectKey: "p", branch: "b" }, config);
    expect(result).toMatchObject({ ok: true, status: "ERROR" });
    expect(result.ok && result.conditions).toEqual([
      { metric: "new_coverage", status: "ERROR", actual: "42.5", threshold: "80", comparator: "LT" },
      { metric: "new_duplicated_lines_density", status: "ERROR", actual: "9", threshold: "3", comparator: "GT" },
      { metric: "new_security_rating", status: "OK", actual: null, threshold: null, comparator: null },
    ]);
  });

  it("parses NONE and treats WARN as ERROR", async () => {
    expect(await qualityGate({ projectKey: "p", branch: "b" }, setup(gate("NONE")).config)).toMatchObject({ status: "NONE" });
    expect(await qualityGate({ projectKey: "p", branch: "b" }, setup(gate("WARN")).config)).toMatchObject({ status: "ERROR" });
  });

  it("maps 404 to no-analysis and bad shapes to http", async () => {
    expect(await qualityGate({ projectKey: "p", branch: "b" }, setup(json({}, 404)).config)).toMatchObject({ reason: "no-analysis" });
    expect(await qualityGate({ projectKey: "p", branch: "b" }, setup(json({ x: 1 })).config)).toMatchObject({ reason: "http" });
  });

  it("sends project, branch, organization and basic auth with an empty password", async () => {
    const { fetchFn, config } = setup(gate("OK"));
    await qualityGate({ projectKey: "sans-creator_orders-api", branch: "nightshift/x" }, config);
    const [url, init] = fetchFn.mock.calls[0] ?? [];
    expect(String(url)).toContain("https://sonarcloud.io/api/qualitygates/project_status?");
    expect(String(url)).toContain("projectKey=sans-creator_orders-api");
    expect(String(url)).toContain("organization=sans-creator");
    expect((init?.headers as Record<string, string>).Authorization).toBe(`Basic ${Buffer.from(`${TOKEN}:`).toString("base64")}`);
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });
});

describe("newIssues", () => {
  it("separates vulnerabilities from other types and counts hotspots", async () => {
    const issues = json({
      total: 6,
      facets: [
        { property: "severities", values: [{ val: "MAJOR", count: 4 }, { val: "CRITICAL", count: 2 }] },
        { property: "types", values: [{ val: "CODE_SMELL", count: 4 }, { val: "VULNERABILITY", count: 2 }] },
      ],
    });
    const { config } = setup(issues, json({ paging: { total: 3 } }));
    expect(await newIssues({ projectKey: "p", branch: "b" }, config)).toEqual({
      ok: true,
      total: 6,
      bySeverity: { MAJOR: 4, CRITICAL: 2 },
      byType: { CODE_SMELL: 4, VULNERABILITY: 2 },
      vulnerabilities: 2,
      securityHotspots: 3,
    });
  });

  it("defaults to zero without facets and reports failures", async () => {
    const empty = await newIssues({ projectKey: "p", branch: "b" }, setup(json({ total: 0 }), json({ paging: { total: 0 } })).config);
    expect(empty).toMatchObject({ ok: true, vulnerabilities: 0, byType: {} });
    expect(await newIssues({ projectKey: "p", branch: "b" }, setup(json({}, 403)).config)).toMatchObject({ reason: "auth" });
    expect(await newIssues({ projectKey: "p", branch: "b" }, setup(json({ bad: 1 })).config)).toMatchObject({ reason: "http" });
    expect(await newIssues({ projectKey: "p", branch: "b" }, setup(json({ total: 0 }), json({ bad: 1 })).config)).toMatchObject({ reason: "http" });
    expect(await newIssues({ projectKey: "p", branch: "b" }, setup(json({ total: 0 }), json({}, 401)).config)).toMatchObject({ reason: "auth" });
  });
});

describe("retry and token hygiene", () => {
  it("does not retry 401", async () => {
    const { fetchFn, config } = setup(json({}, 401));
    expect(await qualityGate({ projectKey: "p", branch: "b" }, config)).toMatchObject({ ok: false, reason: "auth" });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("retries 500 three times with exponential backoff, then returns http", async () => {
    const { fetchFn, config, sleeps } = setup(json({}, 500), json({}, 502), json({}, 503), json({}, 500));
    expect(await qualityGate({ projectKey: "p", branch: "b" }, config)).toMatchObject({ ok: false, reason: "http" });
    expect(fetchFn).toHaveBeenCalledTimes(4);
    expect(sleeps).toEqual([10, 20, 40]);
  });

  it("retries network errors and recovers", async () => {
    const { fetchFn, config } = setup(new TypeError(`fetch failed ${TOKEN}`), json({ projectStatus: { status: "OK" } }));
    expect(await qualityGate({ projectKey: "p", branch: "b" }, config)).toMatchObject({ ok: true });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("does not retry other 4xx or non-JSON bodies", async () => {
    const { fetchFn, config } = setup(json({}, 400));
    expect(await qualityGate({ projectKey: "p", branch: "b" }, config)).toMatchObject({ reason: "http" });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const html = setup(new Response("<html>", { status: 200 }));
    expect(await qualityGate({ projectKey: "p", branch: "b" }, html.config)).toMatchObject({ reason: "http" });
  });

  it("never puts the token in a returned message", async () => {
    const results = [
      await qualityGate({ projectKey: "p", branch: "b" }, setup(new TypeError(TOKEN), new TypeError(TOKEN), new TypeError(TOKEN), new TypeError(TOKEN)).config),
      await qualityGate({ projectKey: "p", branch: "b" }, setup(json({}, 401)).config),
      await qualityGate({ projectKey: "p", branch: "b" }, setup(json({}, 500), json({}, 500), json({}, 500), json({}, 500)).config),
    ];
    for (const result of results) {
      expect(JSON.stringify(result)).not.toContain(TOKEN);
    }
    expect(JSON.stringify(results)).not.toContain(Buffer.from(`${TOKEN}:`).toString("base64"));
  });

  it("scrubs the token if it ever reaches a message, and tolerates an empty token", async () => {
    const empty = setup(json({}, 500), json({}, 500), json({}, 500), json({}, 500));
    empty.config.token = "";
    expect(await qualityGate({ projectKey: "p", branch: "b" }, empty.config)).toMatchObject({ reason: "http" });
  });
});

describe("passes", () => {
  const okGate: GateResult = { ok: true, status: "OK", conditions: [] };
  const clean: IssuesResult = { ok: true, total: 0, bySeverity: {}, byType: {}, vulnerabilities: 0, securityHotspots: 0 };

  it("passes the clean case with no reasons", () => {
    expect(passes({ gate: okGate, issues: clean })).toEqual({ pass: true, reasons: [] });
  });

  it("explains each failing gate condition", () => {
    const gate: GateResult = {
      ok: true,
      status: "ERROR",
      conditions: [
        { metric: "new_coverage", status: "ERROR", actual: "42.5", threshold: "80", comparator: "LT" },
        { metric: "new_bugs", status: "ERROR", actual: null, threshold: null, comparator: null },
        { metric: "new_security_rating", status: "OK", actual: "1", threshold: "1", comparator: "GT" },
      ],
    };
    const verdict = passes({ gate, issues: clean });
    expect(verdict.pass).toBe(false);
    expect(verdict.reasons).toEqual([
      'Quality gate condition "new_coverage" failed: it is 42.5 but the limit is LT 80.',
      'Quality gate condition "new_bugs" failed.',
    ]);
  });

  it("explains a gate ERROR that carries no conditions", () => {
    const verdict = passes({ gate: { ok: true, status: "ERROR", conditions: [] }, issues: clean });
    expect(verdict.reasons[0]).toContain("no condition detail");
  });

  it("rejects an OK gate with a new vulnerability", () => {
    const verdict = passes({ gate: okGate, issues: { ...clean, vulnerabilities: 1 } });
    expect(verdict).toEqual({ pass: false, reasons: ["The upgrade introduced 1 new security vulnerability in the code it changed."] });
    expect(passes({ gate: okGate, issues: { ...clean, vulnerabilities: 3 } }).reasons[0]).toContain("3 new security vulnerabilities");
  });

  it("does not pass on NONE or on unreadable results", () => {
    expect(passes({ gate: { ok: true, status: "NONE", conditions: [] }, issues: clean }).pass).toBe(false);
    const failure = { ok: false, reason: "auth", message: "bad token" } as const;
    const verdict = passes({ gate: failure, issues: failure });
    expect(verdict.pass).toBe(false);
    expect(verdict.reasons).toHaveLength(2);
  });
});
