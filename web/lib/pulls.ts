import { waitingRows, type ItemView } from "./format";

/** needs-you: a PR that waits on a decision; opened: a new PR tonight; waiting: a PR that was already open. */
export type PrState = "needs-you" | "opened" | "waiting";

export interface PrRow {
  pkg: string;
  from: string;
  to: string;
  bump: string;
  severity: string | undefined;
  state: PrState;
  url: string | undefined;
  byTirion: boolean;
}

/** The status pill: text and a glyph, so the state never relies on colour alone. */
export const PR_STATE: Record<PrState, { label: string; glyph: string; tone: string }> = {
  "needs-you": { label: "needs you", glyph: "!", tone: "warn" },
  opened: { label: "PR open", glyph: "✓", tone: "ok" },
  waiting: { label: "already open", glyph: "○", tone: "info" },
};

const STATE_ORDER: Record<PrState, number> = { "needs-you": 0, opened: 1, waiting: 2 };

/** Same split as sections(): an already-open PR wins over a new one, and a needs-you item only counts with a PR. */
function stateOf(item: ItemView, url: string | undefined, waiting: boolean): PrState | undefined {
  if (item.needsYou) return url === undefined ? undefined : "needs-you";
  if (waiting) return "waiting";
  return item.status === "pr_opened" ? "opened" : undefined;
}

/** Actionable first (needs you, then new PRs), then the ones already open; ties by package name. */
export function sortPrRows(rows: readonly PrRow[]): PrRow[] {
  return [...rows].sort((a, b) => STATE_ORDER[a.state] - STATE_ORDER[b.state] || a.pkg.localeCompare(b.pkg));
}

/** Every pull request of the night, one row each, actionable ones first. */
export function prRows(items: readonly ItemView[]): PrRow[] {
  const waiting = new Map(waitingRows(items).map((row) => [row.pkg, row.url]));
  const rows = items.flatMap((item): PrRow[] => {
    const url = item.prUrl ?? waiting.get(item.pkg);
    const state = stateOf(item, url, waiting.has(item.pkg));
    if (state === undefined) return [];
    return [{ pkg: item.pkg, from: item.from, to: item.to, bump: item.bump, severity: item.security?.severity, state, url, byTirion: item.fixedByTirion === true }];
  });
  return sortPrRows(rows);
}
