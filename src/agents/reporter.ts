import { appendEvent, type NightEvent } from "../state/events.js";
import { findItem, type RunContext } from "./context.js";

export type AgentName = "scout" | "upgrader" | "gatekeeper" | "reporter" | "system";

/** Appends one event to the log. An invalid event is a bug, so it throws. */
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
    ...fields,
  } as NightEvent;
  const result = await appendEvent(event, ctx.eventsPath);
  if (!result.ok) {
    throw new Error(`refused invalid ${type} event: ${result.error}`);
  }
}

/** Writes the terminal event for the package: pr_opened is written by the Gatekeeper. */
export async function runReporter(ctx: RunContext, pkg: string | undefined): Promise<void> {
  const item = pkg === undefined ? undefined : findItem(ctx, pkg);
  if (!item || (item.status !== "skipped" && item.status !== "failed")) {
    return;
  }
  const type = item.status === "skipped" ? "item_skipped" : "item_failed";
  await report(ctx, "reporter", type, {
    pkg: item.pkg,
    from: item.from,
    to: item.to,
    bump: item.bump,
    message: item.reason ?? "no reason recorded",
  });
}
