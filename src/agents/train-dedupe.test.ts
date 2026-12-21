import { describe, expect, it } from "vitest";
import type { DependencyChange } from "../tools/manifest.js";
import { dedupeCandidates } from "./train-dedupe.js";

const change = (pkg: string, to?: string, from = "1.0.0"): DependencyChange => ({ section: "dependencies", pkg, from, ...(to === undefined ? {} : { to }) });
const pr = (number: number, ...changes: DependencyChange[]) => ({ number, changes });

describe("superseded PRs", () => {
  it("keeps the higher target version and supersedes the other, whatever the order", () => {
    const low = pr(30, change("jest", "29.7.0"));
    const high = pr(21, change("jest", "30.0.0"));
    const other = pr(40, change("cors", "2.8.6"));
    for (const list of [[low, high, other], [high, other, low]]) {
      const { kept, superseded } = dedupeCandidates(list);
      expect(kept.map((entry) => entry.number).sort((a, b) => a - b)).toEqual([21, 40]);
      expect(superseded).toEqual([{ candidate: low, by: high, pkg: "jest", reason: "superseded by #21: it moves jest to 30.0.0 (this PR: 29.7.0)" }]);
    }
  });

  it("on equal targets keeps the PR that changes more packages, then the newer PR", () => {
    const single = pr(48, change("nodemailer", "7.0.0"));
    const group = pr(35, change("nodemailer", "7.0.0"), change("dotenv", "16.0.0"));
    expect(dedupeCandidates([single, group]).superseded.map((entry) => [entry.candidate.number, entry.by.number])).toEqual([[48, 35]]);
    const older = pr(26, change("lint-staged", "15.0.0"));
    const newer = pr(49, change("lint-staged", "^15.0.0"));
    expect(dedupeCandidates([older, newer]).superseded.map((entry) => [entry.candidate.number, entry.by.number])).toEqual([[26, 49]]);
  });

  it("chains through three PRs and leaves removals and non-versions to the clash check", () => {
    const list = [pr(1, change("a", "1.1.0")), pr(2, change("a", "1.2.0")), pr(3, change("a", "2.0.0"))];
    const { kept, superseded } = dedupeCandidates(list);
    expect(kept.map((entry) => entry.number)).toEqual([3]);
    expect(superseded.map((entry) => entry.candidate.number)).toEqual([1, 2]);
    const removal = [pr(4, change("b")), pr(5, change("b", "2.0.0")), pr(6, change("c", "github:o/c")), pr(7, change("c", "1.0.0"))];
    expect(dedupeCandidates(removal).superseded).toEqual([]);
    expect(dedupeCandidates(kept).superseded).toEqual([]);
  });
});
