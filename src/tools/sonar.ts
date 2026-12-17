import { z } from "zod";

export const SONAR_HOST = "https://sonarcloud.io";
export const SONAR_ORG = "sans-creator";
export const MAX_RETRIES = 3;

export interface SonarConfig {
  /** Never logged, returned or embedded in messages. */
  token: string;
  host?: string;
  organization?: string;
  requestTimeoutMs?: number;
  backoffMs?: number;
  fetchFn?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export type FailureReason = "timeout" | "no-analysis" | "http" | "auth";
export interface SonarFailure {
  ok: false;
  reason: FailureReason;
  message: string;
}

// ---------- HTTP layer ----------

type HttpResult =
  | { ok: true; data: unknown }
  | (SonarFailure & { retryable: boolean; notFound: boolean });

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function authHeader(token: string): string {
  return `Basic ${Buffer.from(`${token}:`).toString("base64")}`;
}

function scrub(text: string, token: string): string {
  return token === "" ? text : text.split(token).join("***");
}

function httpFailure(message: string, retryable: boolean, notFound = false): HttpResult {
  return { ok: false, reason: "http", message, retryable, notFound };
}

async function toResult(response: Response): Promise<HttpResult> {
  const { status } = response;
  if (status === 401 || status === 403) {
    return { ok: false, reason: "auth", message: `SonarQube rejected the token (HTTP ${status})`, retryable: false, notFound: false };
  }
  if (status === 404) {
    return httpFailure("SonarQube answered HTTP 404", false, true);
  }
  if (!response.ok) {
    return httpFailure(`SonarQube answered HTTP ${status}`, status >= 500);
  }
  try {
    return { ok: true, data: await response.json() };
  } catch {
    return httpFailure("SonarQube returned a body that is not JSON", false);
  }
}

async function attempt(url: string, config: SonarConfig): Promise<HttpResult> {
  try {
    const response = await (config.fetchFn ?? fetch)(url, {
      headers: { Authorization: authHeader(config.token), Accept: "application/json" },
      signal: AbortSignal.timeout(config.requestTimeoutMs ?? 15_000),
    });
    return await toResult(response);
  } catch (error) {
    const name = error instanceof Error ? error.name : "Error";
    return httpFailure(`network error talking to SonarQube (${name})`, true);
  }
}

function buildUrl(config: SonarConfig, path: string, params: Record<string, string>): string {
  const query = new URLSearchParams({ organization: config.organization ?? SONAR_ORG, ...params });
  return `${config.host ?? SONAR_HOST}${path}?${query.toString()}`;
}

/** GET with retry on 5xx/network errors only; 401/403 and other 4xx return at once. */
async function getJson(config: SonarConfig, path: string, params: Record<string, string>): Promise<HttpResult> {
  const url = buildUrl(config, path, params);
  const sleep = config.sleep ?? defaultSleep;
  let result = await attempt(url, config);
  for (let retry = 0; retry < MAX_RETRIES && !result.ok && result.retryable; retry++) {
    await sleep((config.backoffMs ?? 500) * 2 ** retry);
    result = await attempt(url, config);
  }
  return result.ok ? result : { ...result, message: scrub(result.message, config.token) };
}

function fail(result: HttpResult & { ok: false }): SonarFailure {
  return { ok: false, reason: result.reason, message: result.message };
}

function parseFailure(what: string): SonarFailure {
  return { ok: false, reason: "http", message: `unexpected ${what} response shape from SonarQube` };
}

// ---------- analysis freshness ----------

export interface WaitParams {
  projectKey: string;
  branch: string;
  /** Only an analysis strictly newer than this counts. */
  since: Date;
  timeoutMs: number;
  pollMs: number;
}

export type WaitResult = { ok: true; analysisDate: string } | SonarFailure;

const branchesSchema = z.object({
  branches: z.array(z.looseObject({ name: z.string(), analysisDate: z.string().optional() })),
});

/** Sonar prints `+0000`; normalise to `+00:00` so Date.parse is unambiguous. */
export function parseSonarDate(text: string): number {
  return Date.parse(text.replace(/([+-]\d\d)(\d\d)$/, "$1:$2"));
}

type Probe = { kind: "fresh"; analysisDate: string } | { kind: "stale" | "absent" } | { kind: "failed"; failure: SonarFailure };

async function probeAnalysis(config: SonarConfig, params: WaitParams): Promise<Probe> {
  const result = await getJson(config, "/api/project_branches/list", { project: params.projectKey });
  if (!result.ok) {
    return result.notFound ? { kind: "absent" } : { kind: "failed", failure: fail(result) };
  }
  const parsed = branchesSchema.safeParse(result.data);
  if (!parsed.success) {
    return { kind: "failed", failure: parseFailure("project_branches") };
  }
  const date = parsed.data.branches.find((branch) => branch.name === params.branch)?.analysisDate;
  if (date === undefined) {
    return { kind: "absent" };
  }
  return parseSonarDate(date) > params.since.getTime() ? { kind: "fresh", analysisDate: date } : { kind: "stale" };
}

function timedOut(sawAnalysis: boolean, params: WaitParams): SonarFailure {
  return sawAnalysis
    ? { ok: false, reason: "timeout", message: `no analysis of ${params.projectKey}/${params.branch} newer than ${params.since.toISOString()} appeared within ${params.timeoutMs} ms` }
    : { ok: false, reason: "no-analysis", message: `${params.projectKey} has no analysis for branch ${params.branch}` };
}

/** Polls until the branch's analysis date is newer than `since`; never accepts an older one. */
export async function waitForAnalysis(params: WaitParams, config: SonarConfig): Promise<WaitResult> {
  const now = config.now ?? Date.now;
  const sleep = config.sleep ?? defaultSleep;
  const deadline = now() + params.timeoutMs;
  let sawAnalysis = false;
  for (;;) {
    const probe = await probeAnalysis(config, params);
    if (probe.kind === "failed") {
      return probe.failure;
    }
    if (probe.kind === "fresh") {
      return { ok: true, analysisDate: probe.analysisDate };
    }
    sawAnalysis ||= probe.kind === "stale";
    if (now() + params.pollMs >= deadline) {
      return timedOut(sawAnalysis, params);
    }
    await sleep(params.pollMs);
  }
}

// ---------- quality gate ----------

export type GateStatus = "OK" | "ERROR" | "NONE";

export interface GateCondition {
  metric: string;
  status: string;
  actual: string | null;
  threshold: string | null;
  comparator: string | null;
}

export type GateResult = { ok: true; status: GateStatus; conditions: GateCondition[] } | SonarFailure;

const gateSchema = z.object({
  projectStatus: z.object({
    status: z.string(),
    conditions: z
      .array(
        z.looseObject({
          metricKey: z.string(),
          status: z.string(),
          actualValue: z.string().optional(),
          errorThreshold: z.string().optional(),
          comparator: z.string().optional(),
        }),
      )
      .default([]),
  }),
});

/** Anything that is not clearly OK or NONE (including legacy WARN) is treated as ERROR. */
function toGateStatus(status: string): GateStatus {
  if (status === "OK" || status === "NONE") {
    return status;
  }
  return "ERROR";
}

export async function qualityGate(
  params: { projectKey: string; branch: string },
  config: SonarConfig,
): Promise<GateResult> {
  const result = await getJson(config, "/api/qualitygates/project_status", {
    projectKey: params.projectKey,
    branch: params.branch,
  });
  if (!result.ok) {
    return result.notFound ? { ok: false, reason: "no-analysis", message: `${params.projectKey} has no analysis for branch ${params.branch}` } : fail(result);
  }
  const parsed = gateSchema.safeParse(result.data);
  if (!parsed.success) {
    return parseFailure("quality gate");
  }
  const { status, conditions } = parsed.data.projectStatus;
  return {
    ok: true,
    status: toGateStatus(status),
    conditions: conditions.map((c) => ({
      metric: c.metricKey,
      status: c.status,
      actual: c.actualValue ?? null,
      threshold: c.errorThreshold ?? null,
      comparator: c.comparator ?? null,
    })),
  };
}

// ---------- new issues ----------

export interface NewIssues {
  total: number;
  bySeverity: Record<string, number>;
  byType: Record<string, number>;
  vulnerabilities: number;
  securityHotspots: number;
}

export type IssuesResult = ({ ok: true } & NewIssues) | SonarFailure;

const facetSchema = z.object({ property: z.string(), values: z.array(z.object({ val: z.string(), count: z.number() })) });
const issuesSchema = z.looseObject({ total: z.number(), facets: z.array(facetSchema).default([]) });
const hotspotsSchema = z.looseObject({ paging: z.object({ total: z.number() }) });

function facetCounts(facets: z.infer<typeof facetSchema>[], property: string): Record<string, number> {
  const found = facets.find((facet) => facet.property === property);
  return Object.fromEntries((found?.values ?? []).map((value) => [value.val, value.count]));
}

async function fetchHotspots(params: { projectKey: string; branch: string }, config: SonarConfig): Promise<number | SonarFailure> {
  const result = await getJson(config, "/api/hotspots/search", {
    projectKey: params.projectKey,
    branch: params.branch,
    inNewCodePeriod: "true",
    ps: "1",
  });
  if (!result.ok) {
    return fail(result);
  }
  const parsed = hotspotsSchema.safeParse(result.data);
  return parsed.success ? parsed.data.paging.total : parseFailure("hotspots");
}

/** New issues on new code, with vulnerabilities and hotspots reported separately. */
export async function newIssues(params: { projectKey: string; branch: string }, config: SonarConfig): Promise<IssuesResult> {
  const result = await getJson(config, "/api/issues/search", {
    componentKeys: params.projectKey,
    branch: params.branch,
    inNewCodePeriod: "true",
    resolved: "false",
    facets: "severities,types",
    ps: "1",
  });
  if (!result.ok) {
    return fail(result);
  }
  const parsed = issuesSchema.safeParse(result.data);
  if (!parsed.success) {
    return parseFailure("issues");
  }
  const hotspots = await fetchHotspots(params, config);
  if (typeof hotspots !== "number") {
    return hotspots;
  }
  const byType = facetCounts(parsed.data.facets, "types");
  return {
    ok: true,
    total: parsed.data.total,
    bySeverity: facetCounts(parsed.data.facets, "severities"),
    byType,
    vulnerabilities: byType["VULNERABILITY"] ?? 0,
    securityHotspots: hotspots,
  };
}

// ---------- verdict ----------

export interface Verdict {
  pass: boolean;
  reasons: string[];
}

function describeCondition(condition: GateCondition): string {
  const detail =
    condition.actual === null || condition.threshold === null
      ? ""
      : `: it is ${condition.actual} but the limit is ${condition.comparator ?? "-"} ${condition.threshold}`;
  return `Quality gate condition "${condition.metric}" failed${detail}.`;
}

function gateReasons(gate: Extract<GateResult, { ok: true }>): string[] {
  if (gate.status === "NONE") {
    return ["SonarQube has no quality gate result for this branch, so it cannot be verified."];
  }
  if (gate.status === "OK") {
    return [];
  }
  const failing = gate.conditions.filter((condition) => condition.status === "ERROR");
  return failing.length > 0 ? failing.map(describeCondition) : ["The quality gate failed (SonarQube gave no condition detail)."];
}

function issueReasons(issues: NewIssues): string[] {
  if (issues.vulnerabilities === 0) {
    return [];
  }
  const noun = issues.vulnerabilities === 1 ? "vulnerability" : "vulnerabilities";
  return [`The upgrade introduced ${issues.vulnerabilities} new security ${noun} in the code it changed.`];
}

/** Gatekeeper rule: the quality gate is OK AND there are no new vulnerabilities. */
export function passes(input: { gate: GateResult; issues: IssuesResult }): Verdict {
  const { gate, issues } = input;
  const reasons: string[] = [];
  reasons.push(...(gate.ok ? gateReasons(gate) : [`Could not read the quality gate: ${gate.message}`]));
  reasons.push(...(issues.ok ? issueReasons(issues) : [`Could not read new issues: ${issues.message}`]));
  return { pass: reasons.length === 0, reasons };
}
