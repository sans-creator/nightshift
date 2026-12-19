import { z } from "zod";

export const SONAR_HOST = "https://sonarcloud.io";
export const SONAR_ORG = "sans-creator";
export const MAX_RETRIES = 3;
export const MAX_WAIT_BACKOFF_MS = 60_000;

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

export type FailureReason = "timeout" | "task-failed" | "http" | "auth";
export interface SonarFailure {
  ok: false;
  reason: FailureReason;
  message: string;
}

// ---------- HTTP layer ----------

type HttpResult =
  | { ok: true; data: unknown }
  | (SonarFailure & { retryable: boolean });

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function authHeader(token: string): string {
  return `Basic ${Buffer.from(`${token}:`).toString("base64")}`;
}

function scrub(text: string, token: string): string {
  return token === "" ? text : text.split(token).join("***");
}

function httpFailure(message: string, retryable: boolean): HttpResult {
  return { ok: false, reason: "http", message, retryable };
}

async function toResult(response: Response): Promise<HttpResult> {
  const { status } = response;
  if (status === 401 || status === 403) {
    return { ok: false, reason: "auth", message: `SonarQube rejected the token (HTTP ${status})`, retryable: false };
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
  const query = new URLSearchParams(params);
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

// ---------- compute-engine task ----------

export interface TaskWait {
  timeoutMs: number;
  pollMs: number;
}

export type TaskResult = { ok: true } | SonarFailure;

const taskSchema = z.object({ task: z.looseObject({ status: z.string() }) });
const TERMINAL_FAILURES: ReadonlySet<string> = new Set(["FAILED", "CANCELED"]);

type TaskProbe =
  | { kind: "done" }
  | { kind: "pending" }
  | { kind: "transient"; message: string }
  | { kind: "final"; failure: SonarFailure };

async function probeTask(taskId: string, config: SonarConfig): Promise<TaskProbe> {
  const result = await getJson(config, "/api/ce/task", { id: taskId });
  if (!result.ok) {
    return result.retryable ? { kind: "transient", message: result.message } : { kind: "final", failure: fail(result) };
  }
  const parsed = taskSchema.safeParse(result.data);
  if (!parsed.success) {
    return { kind: "final", failure: parseFailure("compute engine task") };
  }
  const { status } = parsed.data.task;
  if (status === "SUCCESS") {
    return { kind: "done" };
  }
  if (TERMINAL_FAILURES.has(status)) {
    return { kind: "final", failure: { ok: false, reason: "task-failed", message: `scan failed (CE task ${status})` } };
  }
  return { kind: "pending" };
}

function timeoutFailure(wait: TaskWait, lastError: string | undefined): SonarFailure {
  const minutes = Math.round(wait.timeoutMs / 60_000);
  const detail = lastError === undefined ? "" : ` (last error: ${lastError})`;
  return { ok: false, reason: "timeout", message: `no result after ${minutes}m${detail}` };
}

/**
 * Polls the CE task until SUCCESS, FAILED or CANCELED. Network errors and 5xx answers are
 * retried with backoff until the deadline; on their own they are never a verdict.
 */
export async function waitForCeTask(taskId: string, wait: TaskWait, config: SonarConfig): Promise<TaskResult> {
  const now = config.now ?? Date.now;
  const sleep = config.sleep ?? defaultSleep;
  const deadline = now() + wait.timeoutMs;
  let lastError: string | undefined;
  let transient = 0;
  for (;;) {
    const probe = await probeTask(taskId, config);
    if (probe.kind === "done") {
      return { ok: true };
    }
    if (probe.kind === "final") {
      return probe.failure;
    }
    transient = probe.kind === "transient" ? transient + 1 : 0;
    lastError = probe.kind === "transient" ? probe.message : lastError;
    const delay = transient === 0 ? wait.pollMs : Math.min((config.backoffMs ?? 500) * 2 ** transient, MAX_WAIT_BACKOFF_MS);
    if (now() + delay >= deadline) {
      return timeoutFailure(wait, lastError);
    }
    await sleep(delay);
  }
}

// ---------- measures ----------

export const COUNT_METRICS = ["bugs", "vulnerabilities", "security_hotspots", "code_smells"] as const;
export const RATING_METRICS = ["reliability_rating", "security_rating", "sqale_rating"] as const;
export const COVERAGE_METRIC = "coverage";
const ALL_METRICS = [...COUNT_METRICS, ...RATING_METRICS, COVERAGE_METRIC];

export type Measures = Partial<Record<string, number>>;
export type MeasuresResult = { ok: true; measures: Measures } | SonarFailure;

const measuresSchema = z.object({
  component: z.object({
    measures: z.array(z.looseObject({ metric: z.string(), value: z.string().optional() })),
  }),
});

/** Reads the headline metrics of a project's main branch. A metric Sonar did not report is absent. */
export async function getMeasures(projectKey: string, config: SonarConfig): Promise<MeasuresResult> {
  const result = await getJson(config, "/api/measures/component", {
    component: projectKey,
    metricKeys: ALL_METRICS.join(","),
  });
  if (!result.ok) {
    return fail(result);
  }
  const parsed = measuresSchema.safeParse(result.data);
  if (!parsed.success) {
    return parseFailure("measures");
  }
  const measures: Measures = {};
  for (const { metric, value } of parsed.data.component.measures) {
    const number = value === undefined ? Number.NaN : Number(value);
    if (Number.isFinite(number)) {
      measures[metric] = number;
    }
  }
  return { ok: true, measures };
}

// ---------- verdict ----------

export const DEFAULT_COVERAGE_TOLERANCE_PCT = 1.0;

export interface MetricDiff {
  metric: string;
  baseline: number | undefined;
  candidate: number | undefined;
  regressed: boolean;
}

export interface Verdict {
  pass: boolean;
  diffs: MetricDiff[];
  /** One specific, human-readable line per regression, e.g. "sonar: vulnerabilities 0 -> 2". */
  reasons: string[];
}

/** Rounds away floating point noise so a drop of exactly the tolerance is not "past" it. */
function roundPct(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function isWorse(metric: string, baseline: number, candidate: number, tolerance: number): boolean {
  if (metric === COVERAGE_METRIC) {
    return roundPct(baseline - candidate) > tolerance;
  }
  return candidate > baseline;
}

function diffOf(metric: string, baseline: Measures, candidate: Measures, tolerance: number): MetricDiff {
  const before = baseline[metric];
  const after = candidate[metric];
  if (before === undefined) {
    return { metric, baseline: before, candidate: after, regressed: false };
  }
  const regressed = after === undefined || isWorse(metric, before, after, tolerance);
  return { metric, baseline: before, candidate: after, regressed };
}

function describe(diff: MetricDiff): string {
  return `sonar: ${diff.metric} ${diff.baseline ?? "n/a"} -> ${diff.candidate ?? "n/a"}`;
}

/** Rejects when a count rises, a rating worsens (higher is worse) or coverage drops past the tolerance. */
export function judge(baseline: Measures, candidate: Measures, tolerancePct: number): Verdict {
  const metrics = [...COUNT_METRICS, ...RATING_METRICS, COVERAGE_METRIC];
  const diffs = metrics.map((metric) => diffOf(metric, baseline, candidate, tolerancePct));
  const regressions = diffs.filter((diff) => diff.regressed);
  return { pass: regressions.length === 0, diffs, reasons: regressions.map(describe) };
}

// ---------- findings (issues and hotspots) ----------

export interface Finding {
  key: string;
  rule: string;
  /** Path relative to the project root. */
  file: string;
  line: number | undefined;
  message: string;
}

export type FindingsResult = { ok: true; findings: Finding[] } | SonarFailure;

const issuesSchema = z.object({
  issues: z.array(z.looseObject({ key: z.string(), rule: z.string(), component: z.string(), line: z.number().optional(), message: z.string() })),
});
const hotspotsSchema = z.object({
  hotspots: z.array(z.looseObject({ key: z.string(), ruleKey: z.string(), component: z.string(), line: z.number().optional(), message: z.string() })),
});

function fileOf(component: string, projectKey: string): string {
  const prefix = `${projectKey}:`;
  return component.startsWith(prefix) ? component.slice(prefix.length) : component;
}

/** Open issues of a project's main branch (the Free plan allows main only). */
export async function getIssues(projectKey: string, config: SonarConfig): Promise<FindingsResult> {
  const result = await getJson(config, "/api/issues/search", { componentKeys: projectKey, resolved: "false", ps: "100" });
  if (!result.ok) {
    return fail(result);
  }
  const parsed = issuesSchema.safeParse(result.data);
  if (!parsed.success) {
    return parseFailure("issues");
  }
  const findings = parsed.data.issues.map((issue) => ({
    key: issue.key,
    rule: issue.rule,
    file: fileOf(issue.component, projectKey),
    line: issue.line,
    message: issue.message,
  }));
  return { ok: true, findings };
}

/** Security hotspots still to review on a project's main branch. */
export async function getHotspots(projectKey: string, config: SonarConfig): Promise<FindingsResult> {
  const result = await getJson(config, "/api/hotspots/search", { projectKey, status: "TO_REVIEW", ps: "100" });
  if (!result.ok) {
    return fail(result);
  }
  const parsed = hotspotsSchema.safeParse(result.data);
  if (!parsed.success) {
    return parseFailure("hotspots");
  }
  const findings = parsed.data.hotspots.map((hotspot) => ({
    key: hotspot.key,
    rule: hotspot.ruleKey,
    file: fileOf(hotspot.component, projectKey),
    line: hotspot.line,
    message: hotspot.message,
  }));
  return { ok: true, findings };
}

const identity = (finding: Finding): string => `${finding.rule}\u0000${finding.file}\u0000${finding.message}`;

/** Candidate findings the baseline lacks. Matches on rule + file + message, never on line numbers. */
export function newFindings(candidate: readonly Finding[], baseline: readonly Finding[]): Finding[] {
  const known = new Map<string, number>();
  for (const finding of baseline) {
    known.set(identity(finding), (known.get(identity(finding)) ?? 0) + 1);
  }
  return candidate.filter((finding) => {
    const left = known.get(identity(finding)) ?? 0;
    known.set(identity(finding), left - 1);
    return left <= 0;
  });
}

/** `<rule> <file>:<line> <message>` */
export function describeFinding(finding: Finding): string {
  const where = finding.line === undefined ? finding.file : `${finding.file}:${finding.line}`;
  return `${finding.rule} ${where} ${finding.message}`;
}

// ---------- open issues and rules (the janitor) ----------

export interface FlowStep {
  component: string;
  file: string;
  line: number | undefined;
  endLine: number | undefined;
  message: string;
}

export interface OpenIssue extends Finding {
  type: string;
  severity: string;
  endLine: number | undefined;
  /** Data flows (taint: source to sink), when the rule has them. */
  flows?: FlowStep[][];
}

export type OpenIssuesResult = { ok: true; issues: OpenIssue[] } | SonarFailure;

const flowSchema = z.looseObject({
  locations: z
    .array(
      z.looseObject({
        component: z.string(),
        textRange: z.looseObject({ startLine: z.number().optional(), endLine: z.number().optional() }).optional(),
        msg: z.string().optional(),
      }),
    )
    .optional(),
});

const openIssuesSchema = z.object({
  issues: z.array(
    z.looseObject({
      key: z.string(),
      rule: z.string(),
      type: z.string().optional(),
      severity: z.string().optional(),
      component: z.string(),
      line: z.number().optional(),
      textRange: z.looseObject({ startLine: z.number().optional(), endLine: z.number().optional() }).optional(),
      flows: z.array(flowSchema).optional(),
      message: z.string(),
    }),
  ),
});

/** OPEN and CONFIRMED vulnerabilities, bugs and code smells of a project's main branch. */
export async function getOpenIssues(projectKey: string, config: SonarConfig): Promise<OpenIssuesResult> {
  const result = await getJson(config, "/api/issues/search", {
    componentKeys: projectKey,
    issueStatuses: "OPEN,CONFIRMED",
    types: "VULNERABILITY,BUG,CODE_SMELL",
    additionalFields: "_all",
    ps: "500",
  });
  if (!result.ok) {
    return fail(result);
  }
  const parsed = openIssuesSchema.safeParse(result.data);
  if (!parsed.success) {
    return parseFailure("open issues");
  }
  const issues = parsed.data.issues.map((issue): OpenIssue => ({
    key: issue.key,
    rule: issue.rule,
    type: issue.type ?? "CODE_SMELL",
    severity: issue.severity ?? "INFO",
    file: fileOf(issue.component, projectKey),
    line: issue.line ?? issue.textRange?.startLine,
    endLine: issue.textRange?.endLine ?? issue.line,
    message: issue.message,
    ...flowsOf(issue.flows, projectKey),
  }));
  return { ok: true, issues };
}

function flowsOf(flows: z.infer<typeof flowSchema>[] | undefined, projectKey: string): { flows?: FlowStep[][] } {
  const steps = (flows ?? [])
    .map((flow) =>
      (flow.locations ?? []).map((location): FlowStep => ({
        component: location.component,
        file: fileOf(location.component, projectKey),
        line: location.textRange?.startLine,
        endLine: location.textRange?.endLine,
        message: location.msg ?? "",
      })),
    )
    .filter((flow) => flow.length > 0);
  return steps.length === 0 ? {} : { flows: steps };
}

export interface RuleInfo {
  name: string;
  description: string;
}

export type RuleResult = { ok: true; rule: RuleInfo } | SonarFailure;

const ruleSchema = z.object({
  rule: z.looseObject({
    name: z.string(),
    mdDesc: z.string().optional(),
    htmlDesc: z.string().optional(),
    descriptionSections: z.array(z.looseObject({ content: z.string().optional() })).optional(),
  }),
});

const DESCRIPTION_MAX = 3000;

/** Plain text of rule HTML: tags dropped character by character (no backtracking), whitespace collapsed. */
export function stripTags(html: string): string {
  let out = "";
  let inTag = false;
  for (const char of html) {
    if (char === "<") inTag = true;
    else if (char === ">") inTag = false;
    else if (!inTag) out += char;
  }
  const plain = out.split(/\s+/).filter((word) => word !== "").join(" ");
  return plain.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&amp;", "&");
}

/** The rule's name and description (api/rules/show). */
export async function getRule(ruleKey: string, config: SonarConfig): Promise<RuleResult> {
  const result = await getJson(config, "/api/rules/show", { key: ruleKey });
  if (!result.ok) {
    return fail(result);
  }
  const parsed = ruleSchema.safeParse(result.data);
  if (!parsed.success) {
    return parseFailure("rule");
  }
  const { name, mdDesc, htmlDesc, descriptionSections } = parsed.data.rule;
  const html = htmlDesc ?? descriptionSections?.map((section) => section.content ?? "").join(" ") ?? "";
  const description = (mdDesc ?? stripTags(html)).slice(0, DESCRIPTION_MAX);
  return { ok: true, rule: { name, description } };
}

/** A link to one issue on sonarcloud.io. */
export function issueUrl(projectKey: string, key: string): string {
  const id = encodeURIComponent(projectKey);
  const issue = encodeURIComponent(key);
  return `${SONAR_HOST}/project/issues?id=${id}&issues=${issue}&open=${issue}`;
}

export type SourceLinesResult = { ok: true; text: string } | SonarFailure;

const sourceLinesSchema = z.object({ sources: z.array(z.looseObject({ line: z.number(), code: z.string().optional() })) });

/** Numbered source lines of one file (api/sources/lines); `component` is the full component key. */
export async function getSourceLines(component: string, from: number, to: number, config: SonarConfig): Promise<SourceLinesResult> {
  const result = await getJson(config, "/api/sources/lines", { key: component, from: String(from), to: String(Math.max(from, to)) });
  if (!result.ok) {
    return fail(result);
  }
  const parsed = sourceLinesSchema.safeParse(result.data);
  if (!parsed.success) {
    return parseFailure("source lines");
  }
  return { ok: true, text: parsed.data.sources.map((source) => `${source.line}: ${stripTags(source.code ?? "")}`).join("\n") };
}
