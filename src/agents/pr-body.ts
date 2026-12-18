import type { Item } from "../state/state.js";
import type { MetricDiff } from "../tools/sonar.js";

export const SUMMARY_MAX_CHARS = 300;

const cell = (value: number | undefined): string => (value === undefined ? "n/a" : String(value));

/** metric | main | this PR, one row per metric. */
export function diffTable(diffs: readonly MetricDiff[]): string {
  const rows = diffs.map((diff) => `| ${diff.metric} | ${cell(diff.baseline)} | ${cell(diff.candidate)} |`);
  return ["| metric | main | this PR |", "| --- | --- | --- |", ...rows].join("\n");
}

/** One line of Tirion's final answer, cut to about SUMMARY_MAX_CHARS. */
export function oneLineSummary(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > SUMMARY_MAX_CHARS ? `${line.slice(0, SUMMARY_MAX_CHARS - 1)}…` : line;
}

export function pullRequestBody(item: Item, diffs: readonly MetricDiff[], tirionSummary?: string): string {
  const lines = [
    `Automated upgrade of \`${item.pkg}\` from ${item.from} to ${item.to} (${item.bump}).`,
    "",
    "Tests pass and a SonarQube scan of this change shows no regression against main:",
    "",
    diffTable(diffs),
  ];
  if (item.tirionSessionId) {
    lines.push("", `Tirion repaired breakage (session \`${item.tirionSessionId}\`).`);
    const summary = tirionSummary === undefined ? "" : oneLineSummary(tirionSummary);
    if (summary !== "") {
      lines.push(`What it changed: ${summary}`);
    }
  }
  return lines.join("\n");
}
