import type { TrainEntry } from "../state/train.js";
import { conflictingPackages, installDetail } from "../tools/peer.js";
import { failureLineOf } from "./summary.js";
import type { FailedCheck } from "./verify.js";

const POSITION = /^\d+:\d+$/;

/** ESLint's stylish line `  3:7  error  message  rule`, columns separated by two or more spaces. */
function eslintError(line: string): string | undefined {
  const columns = line.trim().split(/ {2,}/);
  const [position = "", level, ...rest] = columns;
  if (!POSITION.test(position) || level !== "error" || rest.length < 2) {
    return undefined;
  }
  return `rule ${rest.at(-1) ?? ""} (${position} ${rest.slice(0, -1).join(" ")})`;
}

/** The first ESLint rule that failed, as `rule <id> (<line:col> <message>)`. */
export function lintRule(output: string): string | undefined {
  for (const line of output.split("\n")) {
    const found = eslintError(line);
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
}

const TEST_MARKERS = ["● ", "✕ ", "× "] as const;

/** The first failing test's name (jest's `●` or `✕` line), else the most telling line of the log. */
export function failingTest(output: string): string | undefined {
  for (const marker of TEST_MARKERS) {
    const line = output.split("\n").map((entry) => entry.trim()).find((entry) => entry.startsWith(marker) && entry.length > marker.length);
    if (line !== undefined) {
      return line.slice(marker.length).trim().slice(0, 200);
    }
  }
  return failureLineOf(output);
}

/** The exact reason a combination fails its checks: the lint rule, the failing test, or the build line. */
export function checkReason(check: Pick<FailedCheck, "failure" | "output">): string {
  const line = failureLineOf(check.output) ?? check.failure;
  switch (check.failure) {
    case "lint-failed":
      return `lint fails: ${lintRule(check.output) ?? line}`;
    case "tests-failed":
      return `tests fail: ${failingTest(check.output) ?? line}`;
    case "build-failed":
      return `build fails: ${line}`;
    default:
      return `${check.failure}: ${line}`;
  }
}

const added = (entries: readonly TrainEntry[]): TrainEntry[] => entries.filter((entry) => entry.status === "added");

const numbers = (entries: readonly TrainEntry[]): string => entries.map((entry) => `#${entry.number}`).join(", ");

/** "conflict with #3, #5 in a.js": the PRs on the train that change the conflicting files. */
export function conflictReason(entries: readonly TrainEntry[], files: readonly string[], base: string): string {
  const others = added(entries).filter((entry) => entry.files.some((file) => files.includes(file)));
  return `conflict with ${others.length === 0 ? base : numbers(others)} in ${files.join(", ")}`;
}

/** A dependency another PR on the train already moved to a different version. */
export function versionClash(entries: readonly TrainEntry[], changes: ReadonlyArray<{ pkg: string; to?: string }>): string | undefined {
  for (const change of changes) {
    for (const entry of added(entries)) {
      const other = entry.packages.find((pkg) => pkg.pkg === change.pkg);
      if (other !== undefined && other.to !== change.to) {
        return `conflict with #${entry.number}: both change ${change.pkg} (${other.to ?? "removed"} vs ${change.to ?? "removed"})`;
      }
    }
  }
  return undefined;
}

/** An install that fails: a peer-dependency conflict names the PRs on the train it is with. */
export function installReason(entries: readonly TrainEntry[], output: string): string {
  const names = conflictingPackages(output);
  const others = added(entries).filter((entry) => entry.packages.some((pkg) => names.includes(pkg.pkg)));
  const lead = others.length === 0 ? "the dependencies do not install together" : `dependency conflict with ${numbers(others)}`;
  return `${lead}: ${installDetail(output, 300)}`;
}
