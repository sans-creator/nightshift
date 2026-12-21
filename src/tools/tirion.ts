import { createHash } from "node:crypto";
import { z } from "zod";
import { runCommand, type RunResult } from "./exec.js";
import { parseJsonOrUndefined, sleep as realSleep } from "./util.js";

export const MAX_SESSION_ID_LENGTH = 128;
export const MAX_PROVIDER_RETRIES = 2;
export const DEFAULT_BACKOFF_MS = 2000;
export const ALLOWED_NETWORK_HOST = "registry.npmjs.org";
/** Slack on top of Tirion's own --timeout so Tirion exits on its own first. */
const KILL_GRACE_MS = 30_000;

// ---------- session ids ----------

function slug(text: string): string {
  return text.replace(/[^A-Za-z0-9._-]+/g, "_");
}

/** Deterministic, slug-safe id: the same inputs always name the same session. */
export function sessionIdFor(runId: string, pkg: string, from: string, to: string): string {
  const id = slug(`ns-${runId}-${pkg}-${from}-${to}`);
  if (id.length <= MAX_SESSION_ID_LENGTH) {
    return id;
  }
  const hash = createHash("sha256").update(`${runId}\0${pkg}\0${from}\0${to}`).digest("hex").slice(0, 10);
  return `${id.slice(0, MAX_SESSION_ID_LENGTH - hash.length - 1)}-${hash}`;
}

// ---------- prompt ----------

export interface PromptContext {
  pkg: string;
  from: string;
  to: string;
  testOutput: string;
  changelogHint?: string;
  /** Maximum characters of test output to include. */
  maxOutputChars?: number;
}

export const DEFAULT_MAX_OUTPUT_CHARS = 20_000;

/** Keeps the END of the log (where failures are reported) and says how much was dropped. */
export function truncateLog(log: string, maxChars: number): string {
  if (log.length <= maxChars) {
    return log;
  }
  const dropped = log.length - maxChars;
  return `[... ${dropped} characters dropped from the start of the log; the end is kept ...]\n${log.slice(dropped)}`;
}

export function buildFixPrompt(context: PromptContext): string {
  const { pkg, from, to, testOutput, changelogHint } = context;
  const log = truncateLog(testOutput, context.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS);
  const lines = [
    `Upgrading the dependency ${pkg} from ${from} to ${to} broke the tests.`,
    "",
    "Failing output:",
    "```",
    log,
    "```",
    "",
  ];
  if (changelogHint) {
    lines.push(`Changelog hint: ${changelogHint}`, "");
  }
  lines.push(
    "Fix the source code, not the tests.",
    "Do not modify, delete or skip tests; if a test is genuinely obsolete, stop and explain instead of changing it.",
    "Keep the change minimal.",
    "Do not upgrade, add or remove any other dependency.",
  );
  return lines.join("\n");
}

export interface ReviewPromptContext {
  pkg: string;
  from: string;
  to: string;
}

/** Asks Tirion to review an upgrade whose checks already pass. */
export function buildReviewPrompt(context: ReviewPromptContext): string {
  const { pkg, from, to } = context;
  return [
    `Review the upgrade of ${pkg} ${from} -> ${to} in this repo.`,
    `Read the package's changelog or release notes in node_modules/${pkg} (CHANGELOG*, HISTORY*, README) and how this repo uses ${pkg}.`,
    "If the upgrade changes behaviour this code relies on and the tests do not cover it, make the minimal source change and explain it.",
    "If nothing needs to change, change nothing and say why in one paragraph.",
    "Do not modify tests.",
  ].join(" ");
}

export interface JanitorPromptContext {
  ruleKey: string;
  ruleName: string;
  description: string;
  file: string;
  issues: ReadonlyArray<{ line: number | undefined; endLine: number | undefined; message: string }>;
  snippet: string;
  /** Data-flow steps as reported by SonarQube (file, line, message, code); no fix is suggested. */
  flows?: readonly string[];
}

/** The Sonar issue Tirion should fix. It carries rule text and code only, never a token or any config. */
export function buildJanitorPrompt(context: JanitorPromptContext): string {
  const where = (issue: JanitorPromptContext["issues"][number]): string => {
    if (issue.line === undefined) return context.file;
    return issue.endLine === undefined || issue.endLine === issue.line ? `${context.file}:${issue.line}` : `${context.file}:${issue.line}-${issue.endLine}`;
  };
  return [
    `SonarQube reports ${context.issues.length} open issue(s) of rule ${context.ruleKey} (${context.ruleName}) in this repository.`,
    "",
    "Rule description:",
    context.description || "(not available)",
    "",
    "Issues:",
    ...context.issues.map((issue) => `- ${where(issue)} ${issue.message}`),
    "",
    `Code around them (${context.file}):`,
    "```",
    context.snippet,
    "```",
    "",
    ...(context.flows !== undefined && context.flows.length > 0
      ? ["Data flow reported by SonarQube, step by step:", ...context.flows, ""]
      : []),
    "Make the smallest change that removes the root cause of each issue.",
    "Do not suppress anything: no NOSONAR, no eslint-disable, no ignore comments.",
    "Do not delete the flagged code path or the file to make the issue disappear.",
    "Do not modify, delete or skip existing tests; you may add tests.",
    "Do not upgrade, add or remove any dependency. All scripts (lint, tests) must still pass.",
    "Begin your final answer with one line: `BEHAVIOUR CHANGE: <what changes at runtime or in configuration defaults>`, or `BEHAVIOUR CHANGE: none`. Then explain the fix.",
  ].join("\n");
}

/** What was wrong with the first attempt: failed checks, a regression, or issues still reported. */
export function buildJanitorFeedbackPrompt(lines: readonly string[]): string {
  return [
    "Your change was verified and is not accepted yet:",
    "",
    ...lines.slice(0, MAX_PROMPT_FINDINGS),
    "",
    "Fix this in the same smallest-change spirit. No suppressions, do not delete the flagged code, do not modify or delete tests, and all scripts must pass.",
    "Begin your final answer with `BEHAVIOUR CHANGE: <what changes at runtime or in configuration defaults>` or `BEHAVIOUR CHANGE: none`.",
  ].join("\n");
}

export interface TrainPromptContext {
  /** `#12 chore(deps): bump x` of the PR being added. */
  pr: string;
  /** The PRs already on the train, the same way. */
  onTrain: readonly string[];
  /** Files left with conflict markers; empty when the change applied. */
  conflicts: readonly string[];
  /** The failing check output; empty for a conflict. */
  output: string;
}

/** Asks Tirion to make one more PR work on top of the merge train's PRs. */
export function buildTrainPrompt(context: TrainPromptContext): string {
  const problem =
    context.conflicts.length > 0
      ? [`Applying its changes left merge conflict markers in: ${context.conflicts.join(", ")}.`, "Resolve them so both sides' intent is kept."]
      : ["With it added, the checks fail:", "```", truncateLog(context.output, DEFAULT_MAX_OUTPUT_CHARS), "```"];
  return [
    `This branch combines several dependency PRs (a merge train). It already holds: ${context.onTrain.join("; ") || "(none)"}.`,
    `Adding ${context.pr} on top of them fails.`,
    "",
    ...problem,
    "",
    "Make the smallest source change that makes the combination work.",
    "Do not modify, delete or skip tests; if a test is genuinely obsolete, stop and explain instead of changing it.",
    "Do not suppress anything: no NOSONAR, no eslint-disable, no ignore comments.",
    "Do not edit package.json or any lockfile, and do not upgrade, add or remove any dependency.",
    "End with one paragraph saying what you changed and why.",
  ].join("\n");
}

export interface CoveragePromptContext {
  /** The PRs on the train as `#12 chore(deps): bump x`. */
  onTrain: readonly string[];
  /** Coverage in percent on the base branch and with the train. */
  baseline: number | undefined;
  candidate: number | undefined;
  tolerancePct: number;
}

const percent = (value: number | undefined): string => (value === undefined ? "n/a" : `${value}%`);

/** Asks Tirion to add real tests on the train branch when lost coverage is SonarQube's only objection. */
export function buildCoveragePrompt(context: CoveragePromptContext): string {
  return [
    `This branch combines several dependency PRs (a merge train): ${context.onTrain.join("; ") || "(none)"}.`,
    `SonarQube refused it only because test coverage fell from ${percent(context.baseline)} to ${percent(context.candidate)}; at most ${context.tolerancePct} percentage point(s) may be lost.`,
    "",
    "Add real tests, in new test files, for the code paths that are not covered, so coverage comes back within that tolerance.",
    "Every test must assert real behaviour: no empty tests, no tests that only import a file.",
    "Do not change source code or existing tests, do not edit package.json or any lockfile, and do not add, upgrade or remove dependencies.",
    "Do not suppress anything: no NOSONAR, no eslint-disable, no istanbul/c8 ignore comments, no coverage exclusions.",
    "All scripts (lint, tests) must still pass.",
    "End with one paragraph saying which behaviour the new tests cover.",
  ].join("\n");
}

export interface SonarPromptContext {
  pkg: string;
  from: string;
  to: string;
  /** One `<rule> <file>:<line> <message>` per new issue. */
  findings: readonly string[];
}

export const MAX_PROMPT_FINDINGS = 50;

/** Asks Tirion to fix the issues SonarQube found in its own repair. */
export function buildSonarPrompt(context: SonarPromptContext): string {
  const shown = context.findings.slice(0, MAX_PROMPT_FINDINGS);
  const more = context.findings.length - shown.length;
  return [
    `Upgrading ${context.pkg} from ${context.from} to ${context.to} passes the scripts, but SonarQube found these new issues that main does not have:`,
    "",
    ...shown,
    ...(more > 0 ? [`... and ${more} more`] : []),
    "",
    "Fix these without changing behaviour or tests; all scripts must still pass.",
    "Do not modify, delete or skip tests.",
    "Do not upgrade, add or remove any other dependency.",
  ].join("\n");
}

// ---------- argv ----------

export interface FixOptions {
  runId: string;
  pkg: string;
  from: string;
  to: string;
  /** Target repository checkout; passed as --cd. */
  repoPath: string;
  prompt: string;
  /** Tirion's own wall-clock bound, in seconds. */
  timeoutSec: number;
  /** Remaining Tirion calls for the run. At zero nothing is spawned. */
  callsRemaining: number;
  executable?: string;
  backoffMs?: number;
  sleep?: (ms: number) => Promise<void>;
  maxBytes?: number;
  /** Called with the child pid after each spawn. */
  onSpawn?: (pid: number) => void;
}

export function buildArgv(options: FixOptions, sessionId: string, resume: boolean): string[] {
  return [
    "--cd",
    options.repoPath,
    "--format",
    "result-json",
    "--timeout",
    String(options.timeoutSec),
    "--prompt-permission-mode",
    "allow-and-record",
    `--allow-network=${ALLOWED_NETWORK_HOST}`,
    "--session-id",
    sessionId,
    ...(resume ? ["--resume-existing"] : []),
    "--prompt",
    options.prompt,
  ];
}

// ---------- parsing ----------

const resultSchema = z.looseObject({
  outcome: z.looseObject({ status: z.string().optional() }).optional(),
  exit_code: z.number().optional(),
  exit_classification: z.string().optional(),
  final_text: z.string().optional(),
  session_id: z.string().optional(),
  tools: z.looseObject({ calls: z.union([z.number(), z.array(z.unknown())]).optional() }).optional(),
  usage: z
    .looseObject({
      session: z
        .looseObject({
          estimated_usd_micros: z.number().optional(),
          subscription_covered_usd_micros: z.number().optional(),
        })
        .optional(),
    })
    .optional(),
});

type ResultJson = z.infer<typeof resultSchema>;

/** The CLI prints human lines first: try each line that starts an object. */
export function extractJson(stdout: string): unknown {
  const end = stdout.lastIndexOf("}") + 1;
  const starts = [...stdout.matchAll(/^\{/gm)].map((match) => match.index);
  for (const start of starts) {
    const parsed = parseJsonOrUndefined(stdout.slice(start, end));
    if (parsed !== undefined) {
      return parsed;
    }
  }
  return undefined;
}

export function extractPermissionLines(...outputs: string[]): string[] {
  return outputs
    .flatMap((output) => output.split("\n"))
    .map((line) => line.trim())
    .filter((line) => line.startsWith("permission:"));
}

function toolCallCount(calls: number | unknown[] | undefined): number {
  return Array.isArray(calls) ? calls.length : (calls ?? 0);
}

const microsToUsd = (micros: number | undefined): number => (micros ?? 0) / 1_000_000;

// ---------- classification ----------

export type FailureReason =
  | "rate-limited"
  | "provider-stream"
  | "timeout"
  | "budget-exhausted"
  | "nonzero-exit"
  | "session-collision"
  | "incomplete"
  | "parse-failed"
  | "unknown";

/**
 * Primary classification: Tirion's enumerated `exit_classification` values (present in the
 * binary): success, failed, timeout, interrupted, canceled, denied, refused, budget.
 * `success` is handled separately (it is not a failure).
 */
export const EXIT_CLASSIFICATION_REASONS: Readonly<Record<string, FailureReason>> = {
  failed: "nonzero-exit",
  failure: "nonzero-exit",
  incomplete: "incomplete",
  timeout: "timeout",
  interrupted: "nonzero-exit",
  canceled: "nonzero-exit",
  denied: "nonzero-exit",
  refused: "nonzero-exit",
  budget: "budget-exhausted",
};

/**
 * Secondary heuristic: free-text patterns, tried in order against the lowercased
 * exit_classification + final_text + stderr when the enumerated value is not decisive.
 *
 * EMPIRICALLY UNVERIFIED: no real rate limit or stream drop has been observed yet. Correct
 * these patterns here, in one place, the first time a real failure is seen.
 */
export const TIRION_FAILURE_PATTERNS: ReadonlyArray<{ reason: FailureReason; pattern: RegExp }> = [
  { reason: "session-collision", pattern: /already names session/ },
  { reason: "rate-limited", pattern: /rate.?limit|usage.?limit|quota|too many requests|\b429\b/ },
  { reason: "provider-stream", pattern: /stream|reconnect|connection (lost|reset|closed)|unreachable/ },
];

/** Rate limit and spent budget mean every remaining package would fail the same way. */
export function isTerminalForRun(reason: FailureReason | "ok"): boolean {
  return reason === "rate-limited" || reason === "budget-exhausted";
}

function failureText(run: RunResult, data: ResultJson | undefined): string {
  return [data?.exit_classification, data?.final_text, run.stderr].join(" ").toLowerCase();
}

function isSuccessClassification(value: string | null): boolean {
  return value === null || value === "success";
}

function matchPatterns(text: string): FailureReason | undefined {
  return TIRION_FAILURE_PATTERNS.find((entry) => entry.pattern.test(text))?.reason;
}

function ownProcessFailure(run: RunResult): FailureReason | undefined {
  if (run.ok) {
    return undefined;
  }
  if (run.reason === "timeout") {
    return "timeout";
  }
  return run.reason === "spawn-failed" ? "nonzero-exit" : undefined;
}

function classifyFailure(run: RunResult, data: ResultJson | undefined): FailureReason {
  const own = ownProcessFailure(run);
  if (own) {
    return own;
  }
  const enumerated = EXIT_CLASSIFICATION_REASONS[data?.exit_classification ?? ""];
  if (enumerated && enumerated !== "nonzero-exit") {
    return enumerated;
  }
  return matchPatterns(failureText(run, data)) ?? enumerated ?? "unknown";
}

// ---------- results ----------

export interface TirionDetails {
  sessionId: string;
  finalText: string;
  exitCode: number | null;
  exitClassification: string | null;
  toolCalls: number;
  estimatedUsd: number;
  subscriptionCoveredUsd: number;
  permissionLines: string[];
  durationMs: number;
  /** Parsed result JSON as printed by Tirion (undefined if none could be parsed). */
  raw: unknown;
  /** Number of Tirion processes spawned; the caller subtracts this from its allowance. */
  callsUsed: number;
  message: string;
  /** Capped raw stdout/stderr tail for the event log; empty on success. */
  rawText: string;
}

export const MAX_RAW_TEXT_CHARS = 8000;

function rawTextOf(run: RunResult): string {
  const text = run.stderr === "" ? run.stdout : `${run.stdout}\n--- stderr ---\n${run.stderr}`;
  return text.length > MAX_RAW_TEXT_CHARS ? text.slice(-MAX_RAW_TEXT_CHARS) : text;
}

export type TirionResult =
  | ({ ok: true; reason: "ok" } & TirionDetails)
  | ({ ok: false; reason: FailureReason } & TirionDetails);

function details(run: RunResult, sessionId: string, data: ResultJson | undefined, raw: unknown): TirionDetails {
  const usage = data?.usage?.session;
  return {
    sessionId: data?.session_id ?? sessionId,
    finalText: data?.final_text ?? "",
    exitCode: data?.exit_code ?? (run.ok ? 0 : run.exitCode),
    exitClassification: data?.exit_classification ?? null,
    toolCalls: toolCallCount(data?.tools?.calls),
    estimatedUsd: microsToUsd(usage?.estimated_usd_micros),
    subscriptionCoveredUsd: microsToUsd(usage?.subscription_covered_usd_micros),
    permissionLines: extractPermissionLines(run.stdout, run.stderr),
    durationMs: run.durationMs,
    raw,
    callsUsed: 1,
    message: run.ok ? "" : run.stderr.trim().slice(-500),
    rawText: rawTextOf(run),
  };
}

/** Turns one finished Tirion process into a typed result. Never throws. */
export function toResult(run: RunResult, sessionId: string): TirionResult {
  const raw = extractJson(run.stdout);
  const parsed = resultSchema.safeParse(raw);
  const data = parsed.success ? parsed.data : undefined;
  const base = details(run, sessionId, data, raw);
  if (run.ok && !data) {
    return { ok: false, reason: "parse-failed", ...base, message: "no result JSON object in Tirion output" };
  }
  if (run.ok && base.exitCode === 0 && isSuccessClassification(base.exitClassification)) {
    return { ok: true, reason: "ok", ...base, rawText: "" };
  }
  const reason = classifyFailure(run, data);
  const message = reason === "unknown" ? `unrecognised Tirion failure (exit_classification=${base.exitClassification ?? "none"}, exit_code=${base.exitCode ?? "none"})` : base.message;
  return { ok: false, reason, ...base, message };
}

export function budgetExhausted(sessionId: string): TirionResult {
  return {
    ok: false,
    reason: "budget-exhausted",
    sessionId,
    finalText: "",
    exitCode: null,
    exitClassification: null,
    toolCalls: 0,
    estimatedUsd: 0,
    subscriptionCoveredUsd: 0,
    permissionLines: [],
    durationMs: 0,
    raw: undefined,
    callsUsed: 0,
    message: "the run's Tirion call budget is spent; nothing was started",
    rawText: "",
  };
}

// ---------- execution ----------

function spawnOnce(options: FixOptions, sessionId: string, resume: boolean): Promise<RunResult> {
  return runCommand(options.executable ?? "tirion", buildArgv(options, sessionId, resume), {
    cwd: options.repoPath,
    timeoutMs: options.timeoutSec * 1000 + KILL_GRACE_MS,
    ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
    ...(options.onSpawn === undefined ? {} : { onSpawn: options.onSpawn }),
  });
}

/** Retries of a dropped stream are part of one call: they never spend an attempt or budget. */
function nextRetry(result: TirionResult, streamRetries: number, incompleteRetries: number): "stream" | "incomplete" | undefined {
  if (result.reason === "provider-stream" && streamRetries < MAX_PROVIDER_RETRIES) {
    return "stream";
  }
  // An incomplete answer gets exactly one resume of the same session.
  return result.reason === "incomplete" && incompleteRetries < 1 ? "incomplete" : undefined;
}

/** Retries only dropped provider streams, always resuming the same session. */
async function execute(options: FixOptions, resumeFirst: boolean): Promise<TirionResult> {
  const sessionId = sessionIdFor(options.runId, options.pkg, options.from, options.to);
  if (options.callsRemaining <= 0) {
    return budgetExhausted(sessionId);
  }
  const sleep = options.sleep ?? realSleep;
  const started = Date.now();
  let cost = { usd: 0, covered: 0 };
  let used = 0;
  let streamRetries = 0;
  let incompleteRetries = 0;
  for (let spawns = 0; ; spawns++) {
    const run = await spawnOnce(options, sessionId, resumeFirst || spawns > 0);
    used += 1;
    const result = toResult(run, sessionId);
    cost = { usd: cost.usd + result.estimatedUsd, covered: cost.covered + result.subscriptionCoveredUsd };
    const again = nextRetry(result, streamRetries, incompleteRetries);
    if (again === undefined) {
      return {
        ...result,
        estimatedUsd: cost.usd,
        subscriptionCoveredUsd: cost.covered,
        callsUsed: used,
        durationMs: Date.now() - started,
      };
    }
    if (again === "stream") streamRetries += 1;
    else incompleteRetries += 1;
    await sleep((options.backoffMs ?? DEFAULT_BACKOFF_MS) * 2 ** spawns);
  }
}

/** First attempt for a package. The caller persists the session id before calling. */
export function startFix(options: FixOptions): Promise<TirionResult> {
  return execute(options, false);
}

/** Continues the session named by the same inputs after a crash. */
export function resumeFix(options: FixOptions): Promise<TirionResult> {
  return execute(options, true);
}
