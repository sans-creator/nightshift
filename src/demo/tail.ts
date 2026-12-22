import { readFileSync, statSync } from "node:fs";
import { eventSchema, type NightEvent } from "../state/events.js";

function sizeOf(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

function parse(line: string): NightEvent | undefined {
  try {
    const parsed = eventSchema.safeParse(JSON.parse(line));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Follows the night's events.jsonl from its current end: each call hands the complete lines
 * appended since the last call to `onEvent`. Synchronous, so a caller can flush it before it
 * prints and the lines stay in order.
 */
export function createEventTail(path: string, onEvent: (event: NightEvent) => void): () => void {
  let offset = sizeOf(path);
  return () => {
    let data: Buffer;
    try {
      data = readFileSync(path);
    } catch {
      return;
    }
    const end = data.lastIndexOf(0x0a);
    if (end < offset) {
      return;
    }
    const lines = data.subarray(offset, end).toString("utf8").split("\n");
    offset = end + 1;
    for (const line of lines) {
      const event = parse(line);
      if (event !== undefined) {
        onEvent(event);
      }
    }
  };
}
