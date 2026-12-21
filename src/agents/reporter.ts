import { appendEvent, readEvents, type NightEvent } from "../state/events.js";
import { scrubDeep } from "../tools/util.js";
import { findItem, secretsOf, securityFields, type RunContext } from "./context.js";

export type AgentName = "scout" | "upgrader" | "gatekeeper" | "reporter" | "system";

/**
 * Appends one event to the log; every string in `fields` (test output, Tirion's raw output and
 * notes, reasons) has the configured secrets masked first. An invalid event is a bug, so it throws.
 */
export async function report(
  ctx: RunContext,
  agent: AgentName,
  type: NightEvent["type"],
  fields: Record<string, unknown> = {},
): Promise<void> {
  const event = {
    ts: ctx.now().toISOString(),
    runId: ctx.runId,
    agent,
    type,
    ...scrubDeep(fields, secretsOf(ctx)),
  } as NightEvent;
  const result = await appendEvent(event, ctx.eventsPath);
  if (!result.ok) {
    throw new Error(`refused invalid ${type} event: ${result.error}`);
  }
}

const TERMINAL_TYPES: ReadonlySet<NightEvent["type"]> = new Set(["pr_opened", "item_skipped", "item_failed"]);

/** True when this run's log already holds a terminal event for the package. */
export async function hasTerminalEvent(ctx: RunContext, pkg: string, to?: string): Promise<boolean> {
  const { events } = await readEvents(ctx.eventsPath);
  return events.some(
    (event) =>
      event.runId === ctx.runId && TERMINAL_TYPES.has(event.type) && "pkg" in event && event.pkg === pkg && (to === undefined || !("to" in event) || event.to === to),
  );
}

/**
 * Writes the terminal event for the package: pr_opened is written by the Gatekeeper. Idempotent:
 * a re-run after a crash finds the event already written and appends nothing.
 */
export async function runReporter(ctx: RunContext, pkg: string | undefined, to?: string): Promise<void> {
  const item = pkg === undefined ? undefined : findItem(ctx, pkg, to);
  if (!item || (item.status !== "skipped" && item.status !== "failed")) {
    return;
  }
  if (await hasTerminalEvent(ctx, item.pkg, item.to)) {
    return;
  }
  const type = item.status === "skipped" ? "item_skipped" : "item_failed";
  await report(ctx, "reporter", type, {
    pkg: item.pkg,
    from: item.from,
    to: item.to,
    bump: item.bump,
    ...(type === "item_skipped" ? securityFields(item) : {}),
    message: item.reason ?? "no reason recorded",
  });
}
