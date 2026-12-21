import semver from "semver";
import type { DependencyChange } from "../tools/manifest.js";
import { pinnedVersion } from "../tools/npm.js";

type Dedupable = { number: number; changes: readonly DependencyChange[] };

/** A PR left out because another open PR moves one of its packages at least as high. */
export interface Supersession<T> {
  candidate: T;
  by: T;
  pkg: string;
  reason: string;
}

const targetOf = (candidate: Dedupable, pkg: string): string | undefined =>
  pinnedVersion(candidate.changes.find((change) => change.pkg === pkg)?.to);

/** Positive when `a` should win over `b` for `pkg`: the higher target, then the wider PR, then the newer PR. */
function compareFor(pkg: string, a: Dedupable, b: Dedupable): number {
  const versions = semver.compare(targetOf(a, pkg) ?? "0.0.0", targetOf(b, pkg) ?? "0.0.0");
  return versions || a.changes.length - b.changes.length || a.number - b.number;
}

/** The first pair of PRs that bump one package (both to a plain version), loser first. */
function firstOverlap<T extends Dedupable>(list: readonly T[]): Supersession<T> | undefined {
  for (const [index, a] of list.entries()) {
    for (const b of list.slice(index + 1)) {
      const pkg = a.changes.find((change) => targetOf(a, change.pkg) !== undefined && targetOf(b, change.pkg) !== undefined)?.pkg;
      if (pkg !== undefined) {
        const [loser, winner] = compareFor(pkg, a, b) > 0 ? [b, a] : [a, b];
        const reason = `superseded by #${winner.number}: it moves ${pkg} to ${targetOf(winner, pkg) ?? "?"} (this PR: ${targetOf(loser, pkg) ?? "?"})`;
        return { candidate: loser, by: winner, pkg, reason };
      }
    }
  }
  return undefined;
}

/**
 * Pure: when two PRs bump the same package, the one with the higher target version stays and the other
 * is superseded (equal targets: the PR changing more packages, then the newer PR, stays). Repeats until
 * no two remaining PRs share a package, so a subset of the result never supersedes again (resume-safe).
 */
export function dedupeCandidates<T extends Dedupable>(list: readonly T[]): { kept: T[]; superseded: Array<Supersession<T>> } {
  let kept = [...list];
  const superseded: Array<Supersession<T>> = [];
  for (let found = firstOverlap(kept); found !== undefined; found = firstOverlap(kept)) {
    superseded.push(found);
    const loser = found.candidate;
    kept = kept.filter((candidate) => candidate !== loser);
  }
  return { kept, superseded };
}
