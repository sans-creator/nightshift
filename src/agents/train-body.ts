import type { AuditCounts, TrainEntry, TrainPackage } from "../state/train.js";
import type { MetricDiff } from "../tools/sonar.js";
import { oneLineSummary } from "./pr-body.js";

const SEVERITIES = ["critical", "high", "moderate", "low"] as const;

const cell = (value: string): string => value.replaceAll("|", "\\|").replaceAll("\n", " ");

/** A count from the audit, or "n/a" when the audit could not run. */
export function auditValue(counts: AuditCounts | undefined, key: keyof AuditCounts): string {
  return counts === undefined ? "n/a" : String(counts[key]);
}

export function trainTitle(included: number, before: AuditCounts | undefined, after: AuditCounts | undefined): string {
  const total = `${auditValue(before, "total")} -> ${auditValue(after, "total")}`;
  const critical = `${auditValue(before, "critical")} -> ${auditValue(after, "critical")}`;
  return `merge train: ${included} PRs, vulnerabilities ${total} (critical ${critical})`;
}

export function packageNames(packages: readonly TrainPackage[]): string {
  return packages.map((entry) => entry.pkg).join(", ") || "(no dependency change)";
}

export function versionText(packages: readonly TrainPackage[]): string {
  return packages.map((entry) => `${entry.from ?? "(new)"} → ${entry.to ?? "(removed)"}`).join(", ") || "-";
}

export interface TrainBodyInput {
  base: string;
  included: readonly TrainEntry[];
  excluded: readonly TrainEntry[];
  before: AuditCounts | undefined;
  after: AuditCounts | undefined;
  diffs: readonly MetricDiff[];
}

function includedTable(included: readonly TrainEntry[]): string[] {
  const rows = included.map((entry) => `| [#${entry.number}](${entry.url}) | ${cell(packageNames(entry.packages))} | ${cell(versionText(entry.packages))} | ${entry.severity ?? "-"} |`);
  return ["| PR | Package | Versions | Security |", "| --- | --- | --- | --- |", ...rows];
}

function excludedTable(excluded: readonly TrainEntry[]): string[] {
  if (excluded.length === 0) {
    return ["None: every eligible PR is on the train."];
  }
  const rows = excluded.map((entry) => `| [#${entry.number}](${entry.url}) | ${cell(packageNames(entry.packages))} | ${cell(entry.reason ?? "")} |`);
  return ["| PR | Package | Why it was left out |", "| --- | --- | --- |", ...rows];
}

function auditTable(before: AuditCounts | undefined, after: AuditCounts | undefined): string[] {
  if (before === undefined && after === undefined) {
    return ["The audit could not run, so the vulnerability counts are unknown."];
  }
  const rows = [...SEVERITIES, "total" as const].map((key) => `| ${key} | ${auditValue(before, key)} | ${auditValue(after, key)} |`);
  return ["| Severity | Base branch | With the train |", "| --- | --- | --- |", ...rows];
}

const metricValue = (value: number | undefined): string => (value === undefined ? "n/a" : String(value));

function sonarTable(diffs: readonly MetricDiff[]): string[] {
  if (diffs.length === 0) {
    return ["No measures to compare."];
  }
  const rows = diffs.map((diff) => `| ${diff.metric} | ${metricValue(diff.baseline)} | ${metricValue(diff.candidate)} | ${diff.regressed ? "worse" : "ok"} |`);
  return ["| Metric | Base branch | With the train | |", "| --- | --- | --- | --- |", ...rows];
}

function tirionNotes(included: readonly TrainEntry[]): string[] {
  const notes = included.filter((entry) => entry.byTirion);
  if (notes.length === 0) {
    return ["Every PR combined cleanly; Tirion changed nothing."];
  }
  return notes.map((entry) => `- #${entry.number}: ${oneLineSummary(entry.note ?? "") || "(no explanation)"}`);
}

/** The train PR's body: what is in it, what is not and why, the audit and Sonar comparison, Tirion's notes. */
export function trainBody(input: TrainBodyInput): string {
  const n = input.included.length;
  return [
    `This branch combines ${n} open Night Shift PRs on top of \`${input.base}\`. Each was added only when lint and tests passed with everything before it.`,
    "",
    `### Included PRs (${n})`,
    ...includedTable(input.included),
    "",
    `Merging this PR is equivalent to merging the ${n} PRs above; Night Shift merges nothing itself.`,
    "",
    `### Left out (${input.excluded.length})`,
    ...excludedTable(input.excluded),
    "",
    "### Audit before and after",
    ...auditTable(input.before, input.after),
    "",
    "### SonarQube (staging scan of the train vs the base branch)",
    ...sonarTable(input.diffs),
    "",
    "### Tirion's notes on combination fixes",
    ...tirionNotes(input.included),
  ].join("\n");
}
