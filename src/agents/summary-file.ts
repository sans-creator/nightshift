import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readEvents } from "../state/events.js";
import { readState } from "../state/state.js";
import { buildSummary, summarySchema, type Summary } from "./summary.js";

export const SUMMARY_FILE_NAME = "summary.json";

/** Validates, writes a temp file next to the target, then renames it into place. */
export async function writeSummary(summary: Summary, dataDir: string): Promise<string> {
  const valid = summarySchema.parse(summary);
  await mkdir(dataDir, { recursive: true });
  const path = join(dataDir, SUMMARY_FILE_NAME);
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify(valid, null, 2)}\n`);
  await rename(temp, path);
  return path;
}

/** Rebuilds data/summary.json from the events and state in `dataDir`. */
export async function generateSummary(dataDir: string, heartbeatIntervalSec?: number, targetRepo?: string): Promise<string> {
  const state = await readState(dataDir);
  if (state === undefined) {
    throw new Error(`no ${join(dataDir, "state.json")} to summarise`);
  }
  const { events } = await readEvents(join(dataDir, "events.jsonl"));
  const options = {
    ...(heartbeatIntervalSec === undefined ? {} : { heartbeatIntervalSec }),
    ...(targetRepo === undefined ? {} : { targetRepo }),
  };
  return writeSummary(buildSummary(events, state, options), dataDir);
}
