import { readFileSync } from "node:fs";
import type { NightEvent } from "../state/events.js";
import { statePath, type RunState } from "../state/state.js";
import type { Printer } from "./printer.js";

const MESSAGE_MAX = 110;

function short(text: string): string {
  const line = text.split("\n")[0] ?? "";
  return line.length > MESSAGE_MAX ? `${line.slice(0, MESSAGE_MAX - 3)}...` : line;
}

/** The Tirion session recorded on the nth (1-based) item of the saved state, if any. */
export function sessionAt(dataDir: string, index: number): string | undefined {
  try {
    const state = JSON.parse(readFileSync(statePath(dataDir), "utf8")) as Partial<RunState>;
    return state.items?.[index - 1]?.tirionSessionId;
  } catch {
    return undefined;
  }
}

/** The banner for the `resumed` event that the real recovery (recoverOnStartup) wrote. */
export function resumedLine(event: Extract<NightEvent, { type: "resumed" }>, dataDir: string): string {
  if (event.index === undefined || event.total === undefined) {
    return `RESUMED run ${event.runId}: ${event.message}`;
  }
  const where = `RESUMED run ${event.runId} from item ${event.index}/${event.total}`;
  const session = sessionAt(dataDir, event.index);
  return session === undefined ? `${where} (no Tirion session to continue)` : `${where}, continuing Tirion session ${session}`;
}

/** One line for each event a viewer cares about; the rest are printed by the fake tools or left out. */
export function showEvent(printer: Printer, dataDir: string, event: NightEvent): void {
  switch (event.type) {
    case "job_started":
      return printer.say("night", `started run ${event.runId} (offline: every tool is faked)`);
    case "queue_built":
      return printer.say("scout", `queued ${event.count} packages, patch first`);
    case "item_started":
      return printer.say("upgrade", `[${event.index ?? "?"}/${event.total ?? "?"}] ${event.pkg} ${event.from} -> ${event.to} (${event.bump})`);
    case "sonar_passed":
      return printer.say("sonar", "gate passed -> PR");
    case "sonar_failed":
      return printer.say("sonar", `gate failed: ${short(event.message)}`);
    case "pr_opened":
      return printer.say("pr", `${event.pkg} ${event.to} -> ${event.prUrl}`);
    case "item_skipped":
      return printer.say("needs-you", `${event.pkg} ${event.from} -> ${event.to}: ${short(event.message)}`);
    case "item_failed":
      return printer.say("failed", `${event.pkg} ${event.from} -> ${event.to}: ${short(event.message)}`);
    case "resumed":
      printer.banner(resumedLine(event, dataDir));
      return printer.say("night", event.message);
    case "job_finished":
      return printer.say("night", `finished: ${event.message ?? "done"}`);
    default:
      return undefined;
  }
}
