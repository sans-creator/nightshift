import { readEvents, type NightEvent } from "../state/events.js";
import { withEntry, type EntryStatus, type TrainEntry } from "../state/train.js";
import type { RunContext } from "./context.js";
import { report } from "./reporter.js";
import { persist, type TrainRun } from "./train-run.js";

function itemFields(entry: TrainEntry): Record<string, unknown> {
  return {
    prNumber: entry.number,
    prTitle: entry.title,
    prUrl: entry.url,
    packages: entry.packages,
    ...(entry.severity === undefined ? {} : { severity: entry.severity }),
    ...(entry.bump === undefined ? {} : { bump: entry.bump }),
    ...(entry.costUsd === undefined ? {} : { costUsd: entry.costUsd }),
  };
}

/** One train decision as its event: added, or left out (plain, superseded or held back by Sonar). */
export async function reportEntry(ctx: RunContext, entry: TrainEntry): Promise<void> {
  if (entry.status === "added") {
    await report(ctx, "system", "train_item_added", { ...itemFields(entry), byTirion: entry.byTirion, ...(entry.note === undefined ? {} : { note: entry.note }) });
    return;
  }
  const outcome = entry.status === "excluded" ? {} : { outcome: entry.status };
  await report(ctx, "system", "train_item_excluded", { ...itemFields(entry), message: entry.reason ?? "no reason recorded", ...outcome });
}

/** The status an event reported for its PR. */
function reportedStatus(event: NightEvent): EntryStatus | undefined {
  if (event.type === "train_item_added") {
    return "added";
  }
  return event.type === "train_item_excluded" ? (event.outcome ?? "excluded") : undefined;
}

/** Saved first, then reported: a crash in between is repaired by reportMissing on resume. */
export async function record(ctx: RunContext, run: TrainRun, entry: TrainEntry, head?: string): Promise<void> {
  await persist(ctx, run, withEntry(run.train, entry, head));
  await reportEntry(ctx, entry);
}

/** Entries saved before a crash whose event (or latest change, such as a hold-back) never reached the log. */
export async function reportMissing(ctx: RunContext, run: TrainRun): Promise<void> {
  const { events } = await readEvents(ctx.eventsPath);
  const ours = events.filter((event) => event.runId === ctx.runId);
  const start = ours.map((event) => event.type).lastIndexOf("train_started");
  const seen = new Map<number, EntryStatus>();
  for (const event of ours.slice(Math.max(start, 0))) {
    const status = reportedStatus(event);
    if (status !== undefined && "prNumber" in event) {
      seen.set(event.prNumber, status);
    }
  }
  for (const entry of run.train.entries.filter((candidate) => seen.get(candidate.number) !== candidate.status)) {
    await reportEntry(ctx, entry);
  }
}
