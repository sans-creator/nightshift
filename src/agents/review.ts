import type { Item } from "../state/state.js";
import { buildReviewPrompt } from "../tools/tirion.js";
import { findItem, itemFields, type RunContext } from "./context.js";
import { describeFailure } from "./failure-class.js";
import { report } from "./reporter.js";
import { callTirion, changedNow, pruneUnused, reportTests, snapshot, tirionBlocked, touchedTests } from "./upgrader.js";
import { runChecks } from "./verify.js";

const NOTE_MAX = 600;

interface Cost {
  sessionId?: string;
  costUsd?: number;
  durationMs?: number;
}

async function finish(ctx: RunContext, item: Item, outcome: "changed" | "no-change" | "skipped", note: string, cost: Cost): Promise<void> {
  ctx.flags.review = { outcome, note };
  await report(ctx, "upgrader", "tirion_review_done", { ...itemFields(item), outcome, note, ...cost });
}

/** Changes the review made must pass everything a repair must pass. */
async function verifyChange(ctx: RunContext, item: Item, scripts: readonly string[], filesBefore: string[]): Promise<string | undefined> {
  const tampered = await touchedTests(ctx, filesBefore);
  if (tampered !== undefined) {
    return tampered;
  }
  const check = await runChecks(ctx, scripts);
  await reportTests(ctx, item, check, 1);
  if (!check.ok) {
    return describeFailure(check.failure, item, `After Tirion's review change. ${check.output.slice(-300)}`);
  }
  return pruneUnused(ctx, item, scripts);
}

/**
 * Hands an upgrade whose checks already pass to Tirion for review. Never blocks a passing upgrade
 * (budget, unavailability and failed calls are recorded as "skipped"); returns a reason only when
 * a change Tirion made breaks the checks or the rules.
 */
export async function reviewUpgrade(ctx: RunContext, item: Item, scripts: readonly string[]): Promise<string | undefined> {
  if (tirionBlocked(ctx) !== undefined) {
    const why = ctx.flags.tirionDisabled ? "unavailable" : "budget";
    await finish(ctx, item, "skipped", `not reviewed by Tirion: ${why}`, {});
    return undefined;
  }
  const filesBefore = await changedNow(ctx);
  const before = await snapshot(ctx);
  const result = await callTirion(ctx, findItem(ctx, item.pkg) ?? item, "", 1, buildReviewPrompt(itemFields(item)), true);
  if (!result.ok) {
    await finish(ctx, item, "skipped", `not reviewed by Tirion: ${result.reason}`, {});
    return undefined;
  }
  const note = result.finalText.trim().slice(0, NOTE_MAX) || "(no explanation given)";
  const cost: Cost = { sessionId: result.sessionId, costUsd: result.estimatedUsd, durationMs: result.durationMs };
  const after = await snapshot(ctx);
  if (before !== undefined && before === after) {
    await finish(ctx, item, "no-change", note, cost);
    return undefined;
  }
  ctx.flags.tirionSummary = result.finalText;
  await finish(ctx, item, "changed", note, cost);
  return verifyChange(ctx, item, scripts, filesBefore);
}
