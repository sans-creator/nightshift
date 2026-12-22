import type { TrainOutcome } from "./format";

/** A list longer than this is folded. */
export const FOLD_OVER = 6;
/** How many rows a folded list still shows. */
export const FOLD_HEAD = 5;

export interface Split<T> {
  shown: T[];
  hidden: T[];
}

/** More than six rows: the first five stay, the rest go behind a "show all". */
export function splitRows<T>(rows: readonly T[]): Split<T> {
  if (rows.length <= FOLD_OVER) return { shown: [...rows], hidden: [] };
  return { shown: rows.slice(0, FOLD_HEAD), hidden: rows.slice(FOLD_HEAD) };
}

/** Width of a numbered list's number column, sized to the widest number plus its period: 9 items -> "2ch", 100 -> "4ch". */
export function numberColumnWidth(count: number): string {
  return `${String(Math.max(1, Math.trunc(count))).length + 1}ch`;
}

/** [["PR open", 2], ["already open", 3]]: each label with its count, in the order labels first appear. */
export function countLabels(labels: readonly string[]): Array<[string, number]> {
  const counts = new Map<string, number>();
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
  return [...counts];
}

/** "2 PR open, 3 already open". */
export function tally(labels: readonly string[]): string {
  return countLabels(labels).map(([label, count]) => `${count} ${label}`).join(", ");
}

/** The summary of a fold: "30 more already open · show all 35", or "26 more: 24 PR open, 2 already open · show all 31". */
export function moreSummary(total: number, hiddenLabels: readonly string[]): string {
  const counts = countLabels(hiddenLabels);
  const first = counts[0];
  if (first === undefined) return `Show all ${total}`;
  const lead = counts.length === 1 ? `${first[1]} more ${first[0]}` : `${hiddenLabels.length} more: ${tally(hiddenLabels)}`;
  return `${lead} · show all ${total}`;
}

const unique = (values: readonly string[]): string[] => [...new Set(values)];

/** "held back: Sonar (sonar: coverage 82.7 -> 81)" -> "coverage 82.7 -> 81"; undefined when Sonar was not the reason. */
export function sonarRefusal(reason: string): string | undefined {
  const match = /^held back: Sonar \((.*)\)$/s.exec(reason);
  if (match === null) return undefined;
  return String(match[1]).split("; ").map((part) => part.replace(/^sonar: /, "").trim()).filter((part) => part !== "").join("; ");
}

function heldBackSummary(reasons: readonly string[]): string {
  const sonar = reasons.map(sonarRefusal);
  if (sonar.every((detail) => detail !== undefined)) {
    const details = unique(sonar.flatMap((detail) => (detail === "" ? [] : detail.split("; "))));
    return `held back by the Sonar refusal${details.length === 0 ? "" : ` (${details.join("; ")})`}`;
  }
  return `held back (${unique(reasons.map((reason) => reason.replace(/^held back: /, ""))).join("; ")})`;
}

function supersededSummary(reasons: readonly string[]): string {
  const winners = unique(reasons.flatMap((reason) => /^superseded by (#\d+)/.exec(reason)?.[1] ?? []));
  return `superseded by a higher bump${winners.length === 0 ? "" : ` in ${winners.join(", ")}`}`;
}

const CONFLICT = /^(?:dependency conflict with|conflict with|the dependencies do not install together|its changes do not apply)/;

function leftOutSummary(reasons: readonly string[]): string {
  const conflicts = reasons.filter((reason) => CONFLICT.test(reason)).length;
  if (conflicts === reasons.length) return "left out for conflicts";
  if (conflicts === 0) return "left out (other reasons)";
  const other = reasons.length - conflicts;
  return `left out: ${conflicts} ${conflicts === 1 ? "conflict" : "conflicts"}, ${other} other ${other === 1 ? "reason" : "reasons"}`;
}

const GROUP_SUMMARY: Record<TrainOutcome, (reasons: readonly string[]) => string> = {
  heldBack: heldBackSummary,
  superseded: supersededSummary,
  leftOut: leftOutSummary,
};

/** One line for a group of PRs kept off the train: "28 held back by the Sonar refusal (coverage 82.7 -> 81)". */
export function outSummary(outcome: TrainOutcome, rows: readonly { reason: string }[]): string {
  return `${rows.length} ${GROUP_SUMMARY[outcome](rows.map((row) => row.reason))}`;
}
