import { resolvesCriticalOrHigh, type Security } from "../state/security.js";
import type { Item } from "../state/state.js";
import type { MetricDiff } from "../tools/sonar.js";

export const SUMMARY_MAX_CHARS = 300;

const cell = (value: number | undefined): string => (value === undefined ? "n/a" : String(value));

/** metric | main | this PR, one row per metric. */
export function diffTable(diffs: readonly MetricDiff[]): string {
  const rows = diffs.map((diff) => `| ${diff.metric} | ${cell(diff.baseline)} | ${cell(diff.candidate)} |`);
  return ["| metric | main | this PR |", "| --- | --- | --- |", ...rows].join("\n");
}

/** "security: " when the upgrade definitely resolves a critical or high advisory, else nothing. */
export function securityTitlePrefix(item: Pick<Item, "security">): string {
  return resolvesCriticalOrHigh(item.security) ? "security: " : "";
}

const tableCell = (value: string): string => value.replaceAll("|", "\\|").replaceAll("\n", " ");

/** id | severity | title | link, one row per advisory; "may resolve" is marked where the range was unclear. */
export function advisoryTable(security: Security): string {
  const rows = security.advisories.map((a) => {
    const link = a.url === "" ? "" : `[advisory](${a.url})`;
    const severity = a.certainty === "may" ? `${a.severity} (may resolve)` : a.severity;
    return `| ${tableCell(a.id)} | ${severity} | ${tableCell(a.title)} | ${link} |`;
  });
  return ["| id | severity | title | link |", "| --- | --- | --- | --- |", ...rows].join("\n");
}

/** One line of Tirion's final answer, cut to about SUMMARY_MAX_CHARS. */
export function oneLineSummary(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > SUMMARY_MAX_CHARS ? `${line.slice(0, SUMMARY_MAX_CHARS - 1)}…` : line;
}

const REPLACEMENT = /\bwith\s+(?:the\s+|a\s+|an\s+)?(?:node(?:\.js)?(?:'s)?\s+)?(?:built-?in\s+|native\s+)?[`'"]?((?:node:)?[A-Za-z@][\w@/.:-]*\w)/i;

/** What Tirion says it used instead of the package, if its summary names one. */
export function replacementFrom(summary: string | undefined): string | undefined {
  return summary === undefined ? undefined : REPLACEMENT.exec(summary)?.[1];
}

/** Title and plain-language note for a PR whose package the code no longer imports. */
export function unusedDependency(pkg: string, summary: string | undefined): { title: string; note: string } {
  const replacement = replacementFrom(summary);
  if (replacement === undefined) {
    return {
      title: `chore(deps): remove unused ${pkg}`,
      note: `After Tirion's repair nothing in the sources imports \`${pkg}\` any more, so this PR removes it instead of bumping it.`,
    };
  }
  return {
    title: `chore(deps): replace ${pkg} with ${replacement}`,
    note: `Tirion replaced \`${pkg}\` with \`${replacement}\`; nothing imports \`${pkg}\` any more, so this PR removes it instead of bumping it.`,
  };
}

export interface ReviewInfo {
  outcome: "changed" | "no-change" | "skipped";
  note: string;
}

export function reviewText(review: ReviewInfo): string {
  const note = oneLineSummary(review.note);
  if (review.outcome === "skipped") return review.note;
  const lead = review.outcome === "changed" ? "Tirion reviewed this upgrade and made a source change." : "Tirion reviewed this upgrade and changed nothing.";
  return `${lead} ${note}`.trim();
}

export function pullRequestBody(item: Item, diffs: readonly MetricDiff[], tirionSummary?: string, note?: string, fixedFindings: readonly string[] = [], review?: ReviewInfo, repairedFlag?: boolean): string {
  const lines = [
    `Automated upgrade of \`${item.pkg}\` from ${item.from} to ${item.to} (${item.bump}).`,
    "",
    "Tests pass and a SonarQube scan of this change shows no regression against main:",
    "",
    diffTable(diffs),
  ];
  if (note !== undefined) {
    lines.push("", note);
  }
  if (item.security !== undefined) {
    lines.push("", "### Security advisories", "", `Resolved by ${item.to} according to the package manager's audit:`, "", advisoryTable(item.security));
  }
  if (fixedFindings.length > 0) {
    lines.push("", "### Sonar findings fixed by Tirion", "", ...[...new Set(fixedFindings)].map((finding) => `- \`${finding}\``));
  }
  const repaired = repairedFlag ?? item.tirionSessionId !== undefined;
  if (repaired && item.tirionSessionId) {
    lines.push("", `Tirion repaired breakage (session \`${item.tirionSessionId}\`).`);
    const summary = tirionSummary === undefined ? "" : oneLineSummary(tirionSummary);
    if (summary !== "") {
      lines.push(`What it changed: ${summary}`);
    }
  }
  if (review !== undefined) {
    lines.push("", "### Tirion review", "", reviewText(review));
  }
  return lines.join("\n");
}

export interface JanitorBodyInput {
  ruleKey: string;
  ruleName: string;
  file: string;
  diffs: readonly MetricDiff[];
  resolved: ReadonlyArray<{ key: string; line: number | undefined; message: string; url: string }>;
  explanation: string;
  /** What the fix changes at runtime or in config defaults; present means a person must review it. */
  behaviourChange?: string | undefined;
}

/** The behaviour change Tirion declared on a `BEHAVIOUR CHANGE:` line; undefined for none or no line. */
export function behaviourChange(note: string): string | undefined {
  for (const raw of note.split("\n")) {
    const line = raw.trim().replaceAll("*", "").replaceAll("`", "").toLowerCase();
    if (line.startsWith("behaviour change:") || line.startsWith("behavior change:")) {
      const value = raw.slice(raw.indexOf(":") + 1).replaceAll("*", "").replaceAll("`", "").trim();
      return value === "" || value.toLowerCase().startsWith("none") ? undefined : value;
    }
  }
  return undefined;
}

/** Evidence for a Sonar-issue fix: before/after metrics, the resolved issues with links, Tirion's explanation. */
export function janitorBody(input: JanitorBodyInput): string {
  const issues = input.resolved.map((issue) => `- [${issue.key}](${issue.url})${issue.line === undefined ? "" : ` (line ${issue.line})`}: ${issue.message}`);
  const label =
    input.behaviourChange === undefined
      ? []
      : [`**needs-human:** this fix changes runtime behaviour or configuration defaults. ${input.behaviourChange}`, ""];
  return [
    ...label,
    `Fixes ${input.resolved.length} SonarQube issue(s) of rule \`${input.ruleKey}\` (${input.ruleName}) in \`${input.file}\`.`,
    "",
    "A staging scan of this change shows the issues gone and no other metric worse:",
    "",
    diffTable(input.diffs),
    "",
    "### Resolved issues",
    "",
    ...issues,
    "",
    "### Tirion's explanation",
    "",
    input.explanation === "" ? "(no explanation)" : input.explanation,
  ].join("\n");
}
