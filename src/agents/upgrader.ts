import { failItem, recordTirionSession, skipItem, startItem, type Item } from "../state/state.js";
import type { ManagedResult } from "../tools/npm.js";
import {
  buildFixPrompt,
  isTerminalForRun,
  sessionIdFor,
  type FixOptions,
  type TirionResult,
} from "../tools/tirion.js";
import {
  BASE_BRANCH,
  GIT_LIMITS,
  INSTALL_LIMITS,
  SCRIPT_LIMITS,
  activeItem,
  branchFor,
  findItem,
  itemFields,
  transition,
  type RunContext,
} from "./context.js";
import { report } from "./reporter.js";
import { rollback } from "./rollback.js";

interface Check {
  ok: boolean;
  output: string;
  durationMs: number;
}

function outputOf(result: ManagedResult): string {
  if ("stdout" in result) {
    return `${result.stdout}\n${result.stderr}`.trim();
  }
  return result.message;
}

function durationOf(result: ManagedResult): number {
  return "durationMs" in result ? result.durationMs : 0;
}

/** Runs the target's build and then its tests; the first failure's output is returned. */
async function runChecks(ctx: RunContext): Promise<Check> {
  const repo = ctx.config.TARGET_REPO_PATH;
  let durationMs = 0;
  for (const script of ["build", "test"]) {
    const result = await ctx.tools.runScript(repo, script, SCRIPT_LIMITS);
    durationMs += durationOf(result);
    if (!result.ok) {
      return { ok: false, output: `$ ${script}\n${outputOf(result)}`, durationMs };
    }
  }
  return { ok: true, output: "", durationMs };
}

function remainingCalls(ctx: RunContext): number {
  const used = ctx.holder.state.items.reduce((sum, item) => sum + item.tirionCallsUsed, 0);
  return ctx.config.MAX_TIRION_CALLS_PER_RUN - used;
}

function tirionBlocked(ctx: RunContext): string | undefined {
  if (ctx.flags.tirionDisabled) {
    return "Tirion is unavailable for the rest of the night (rate limit or spent budget).";
  }
  return remainingCalls(ctx) <= 0 ? "The night's Tirion call budget is spent." : undefined;
}

function fixOptions(ctx: RunContext, item: Item, output: string): FixOptions {
  return {
    ...itemFields(item),
    runId: ctx.runId,
    repoPath: ctx.config.TARGET_REPO_PATH,
    prompt: buildFixPrompt({ ...itemFields(item), testOutput: output }),
    timeoutSec: ctx.config.TIRION_TIMEOUT_SEC,
    callsRemaining: remainingCalls(ctx),
  };
}

async function reportTirion(
  ctx: RunContext,
  item: Item,
  result: TirionResult,
  attempt: number,
): Promise<void> {
  if (result.ok) {
    await report(ctx, "upgrader", "tirion_fix_done", {
      ...itemFields(item),
      attempt,
      sessionId: result.sessionId,
      costUsd: result.estimatedUsd,
      durationMs: result.durationMs,
      message: result.finalText.slice(0, 1000),
    });
    return;
  }
  const reason = `${result.reason}: ${result.message}\n${result.rawText}`.trim();
  await report(ctx, "upgrader", "tirion_unavailable", { reason, pkg: item.pkg });
}

/** Persists the session id BEFORE calling Tirion, then starts or resumes that session. */
async function callTirion(
  ctx: RunContext,
  item: Item,
  output: string,
  attempt: number,
): Promise<TirionResult> {
  const resume = item.tirionSessionId !== undefined;
  const sessionId = sessionIdFor(ctx.runId, item.pkg, item.from, item.to);
  await transition(ctx, (state) => recordTirionSession(state, item.pkg, sessionId));
  const type = resume && attempt === 1 ? "tirion_session_resumed" : "tirion_fix_started";
  await report(ctx, "upgrader", type, { ...itemFields(item), attempt, sessionId });
  const options = fixOptions(ctx, item, output);
  const result = await (resume ? ctx.tools.resumeFix(options) : ctx.tools.startFix(options));
  await reportTirion(ctx, item, result, attempt);
  if (isTerminalForRun(result.reason)) {
    ctx.flags.tirionDisabled = true;
  }
  return result;
}

async function reportTests(ctx: RunContext, item: Item, check: Check, attempt: number): Promise<void> {
  const type = check.ok ? "tests_passed" : "tests_failed";
  const message = check.ok ? undefined : check.output.slice(-1000);
  await report(ctx, "upgrader", type, {
    ...itemFields(item),
    attempt,
    durationMs: check.durationMs,
    ...(message === undefined ? {} : { message }),
  });
}

type Repair = { fixed: true } | { fixed: false; reason: string };

async function oneRepair(ctx: RunContext, item: Item, output: string, attempt: number): Promise<Check | string> {
  const fresh = findItem(ctx, item.pkg) ?? item;
  const result = await callTirion(ctx, fresh, output, attempt);
  if (!result.ok) {
    return `Tirion could not fix it (${result.reason}): ${result.message}`;
  }
  const check = await runChecks(ctx);
  await reportTests(ctx, item, check, attempt);
  return check;
}

/** Up to MAX_TIRION_ATTEMPTS_PER_PKG attempts, each continuing the same Tirion session. */
async function repairWithTirion(ctx: RunContext, item: Item, firstOutput: string): Promise<Repair> {
  let output = firstOutput;
  let reason = "Tirion was not called.";
  for (let attempt = 1; attempt <= ctx.config.MAX_TIRION_ATTEMPTS_PER_PKG; attempt++) {
    const blocked = tirionBlocked(ctx);
    if (blocked) {
      return { fixed: false, reason: blocked };
    }
    const outcome = await oneRepair(ctx, item, output, attempt);
    if (typeof outcome === "string") {
      reason = outcome;
      continue;
    }
    if (outcome.ok) {
      return { fixed: true };
    }
    output = outcome.output;
    reason = `Tests still failed after ${attempt} Tirion attempt(s).`;
  }
  return { fixed: false, reason };
}

async function giveUp(ctx: RunContext, item: Item, kind: "skip" | "fail", reason: string): Promise<void> {
  await rollback(ctx, branchFor(item));
  const change = kind === "skip" ? skipItem : failItem;
  await transition(ctx, (state) => change(state, item.pkg, reason, ctx.now()));
}

async function prepareBranch(ctx: RunContext, item: Item): Promise<string | undefined> {
  const repo = ctx.config.TARGET_REPO_PATH;
  const { tools } = ctx;
  const branch = await tools.createBranch(repo, branchFor(item), BASE_BRANCH, GIT_LIMITS);
  if (!branch.ok) {
    return `Could not create the upgrade branch ${branchFor(item)}.`;
  }
  const added = await tools.addExact(repo, item.pkg, item.to, INSTALL_LIMITS);
  const installed = added.ok ? await tools.install(repo, INSTALL_LIMITS, { frozen: false }) : added;
  if (!installed.ok) {
    return `Installing ${item.pkg}@${item.to} failed: ${outputOf(installed).slice(-500)}`;
  }
  await report(ctx, "upgrader", "installed", { ...itemFields(item), durationMs: durationOf(installed) });
  return undefined;
}

async function begin(ctx: RunContext, item: Item): Promise<Item> {
  if (item.status === "pending") {
    await transition(ctx, (state) => startItem(state, item.pkg, ctx.now()));
    const index = ctx.holder.state.items.findIndex((candidate) => candidate.pkg === item.pkg) + 1;
    await report(ctx, "upgrader", "item_started", {
      ...itemFields(item),
      index,
      total: ctx.holder.state.items.length,
    });
  }
  return findItem(ctx, item.pkg) ?? item;
}

/** Bumps one package on its own branch, gets the tests green (with Tirion if needed), commits. */
export async function runUpgrader(ctx: RunContext): Promise<void> {
  ctx.flags.ready = false;
  const queued = activeItem(ctx);
  if (!queued) {
    return;
  }
  const item = await begin(ctx, queued);
  const problem = await prepareBranch(ctx, item);
  if (problem) {
    return giveUp(ctx, item, "fail", problem);
  }
  const check = await runChecks(ctx);
  await reportTests(ctx, item, check, 1);
  const repair: Repair = check.ok ? { fixed: true } : await repairWithTirion(ctx, item, check.output);
  if (!repair.fixed) {
    return giveUp(ctx, item, "skip", `${item.pkg} ${item.from} -> ${item.to} breaks the tests. ${repair.reason}`);
  }
  const committed = await ctx.tools.commitAll(
    ctx.config.TARGET_REPO_PATH,
    `chore(deps): bump ${item.pkg} from ${item.from} to ${item.to}`,
    GIT_LIMITS,
  );
  if (!committed.ok) {
    return giveUp(ctx, item, "fail", `Could not commit the upgrade of ${item.pkg}.`);
  }
  ctx.flags.ready = true;
}
