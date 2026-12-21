import { describe, expect, it } from "vitest";
import type { Item } from "../state/state.js";
import { judge } from "../tools/sonar.js";
import { advisoryTable, securityTitlePrefix, diffTable, oneLineSummary, pullRequestBody, SUMMARY_MAX_CHARS } from "./pr-body.js";
import { BASE_MEASURES } from "./test-support.js";

const item: Item = {
  pkg: "cors",
  from: "2.8.5",
  to: "2.8.6",
  bump: "patch",
  status: "in_progress",
  attempts: 1,
  restartAttempts: 0,
  tirionCallsUsed: 0,
};

const diffs = judge(BASE_MEASURES, { ...BASE_MEASURES, coverage: 88 }, 1).diffs;

describe("diffTable", () => {
  it("renders one row per metric: metric | main | this PR", () => {
    const lines = diffTable(diffs).split("\n");
    expect(lines.slice(0, 2)).toEqual(["| metric | main | this PR |", "| --- | --- | --- |"]);
    expect(lines).toHaveLength(2 + 8);
    expect(lines).toContain("| code_smells | 3 | 3 |");
    expect(lines).toContain("| coverage | 88.4 | 88 |");
  });

  it("shows n/a for a metric Sonar did not report", () => {
    const table = diffTable([{ metric: "coverage", baseline: undefined, candidate: undefined, regressed: false }]);
    expect(table).toContain("| coverage | n/a | n/a |");
  });
});

describe("oneLineSummary", () => {
  it("collapses whitespace and cuts to about 300 characters", () => {
    expect(oneLineSummary("a\n  b\n")).toBe("a b");
    const cut = oneLineSummary("x".repeat(500));
    expect(cut).toHaveLength(SUMMARY_MAX_CHARS);
    expect(cut.endsWith("…")).toBe(true);
  });
});

describe("pullRequestBody", () => {
  it("has the table and no Tirion section for a clean bump", () => {
    const body = pullRequestBody(item, diffs);
    expect(body).toContain("Automated upgrade of `cors` from 2.8.5 to 2.8.6 (patch).");
    expect(body).toContain(diffTable(diffs));
    expect(body).not.toContain("Tirion");
  });

  it("adds Tirion's session and summary when it repaired the code", () => {
    const repaired = { ...item, tirionSessionId: "ns-1" };
    const body = pullRequestBody(repaired, diffs, "Updated the import.");
    expect(body).toContain("Tirion repaired breakage (session `ns-1`).");
    expect(body).toContain("What it changed: Updated the import.");
    expect(pullRequestBody(repaired, diffs)).not.toContain("What it changed");
  });
});

describe("unusedDependency", () => {
  it("names the replacement from Tirion's summary", async () => {
    const { unusedDependency, replacementFrom } = await import("./pr-body.js");
    expect(unusedDependency("uuid", "Replaced uuid with crypto.randomUUID").title).toBe("chore(deps): replace uuid with crypto.randomUUID");
    expect(unusedDependency("chalk", "Replaced chalk with Node's built-in util.styleText.").title).toBe("chore(deps): replace chalk with util.styleText");
    expect(replacementFrom(undefined)).toBeUndefined();
    const none = unusedDependency("x", "nothing useful");
    expect(none.title).toBe("chore(deps): remove unused x");
    expect(none.note).toContain("nothing in the sources imports `x`");
    expect(pullRequestBody(item, diffs, undefined, none.note)).toContain(none.note);
  });
});

describe("Tirion review section", () => {
  it("is written for every outcome, and a review is not called a repair", () => {
    const reviewed = { ...item, tirionSessionId: "ns-1" };
    const none = pullRequestBody(reviewed, diffs, undefined, undefined, [], { outcome: "no-change", note: "Nothing relied on changed." }, false);
    expect(none).toContain("### Tirion review");
    expect(none).toContain("Tirion reviewed this upgrade and changed nothing. Nothing relied on changed.");
    expect(none).not.toContain("repaired breakage");
    const changed = pullRequestBody(reviewed, diffs, "x", undefined, [], { outcome: "changed", note: "Adjusted a call." }, false);
    expect(changed).toContain("made a source change. Adjusted a call.");
    const skipped = pullRequestBody(item, diffs, undefined, undefined, [], { outcome: "skipped", note: "not reviewed by Tirion: budget" });
    expect(skipped).toContain("not reviewed by Tirion: budget");
    expect(pullRequestBody(item, diffs)).not.toContain("Tirion review");
  });
});

describe("behaviourChange", () => {
  it("reads the declared change, in either spelling, and ignores none or a missing line", async () => {
    const { behaviourChange } = await import("./pr-body.js");
    expect(behaviourChange("BEHAVIOUR CHANGE: origins are restricted")).toBe("origins are restricted");
    expect(behaviourChange("intro\n**Behavior change:** `x` now throws")).toBe("x now throws");
    expect(behaviourChange("BEHAVIOUR CHANGE: None")).toBeUndefined();
    expect(behaviourChange("BEHAVIOUR CHANGE:")).toBeUndefined();
    expect(behaviourChange("just text")).toBeUndefined();
  });
});

describe("security in the PR", () => {
  const security = {
    severity: "critical" as const,
    advisories: [
      { id: "GHSA-1", severity: "critical" as const, title: "a | b", url: "https://x/1", certainty: "resolved" as const },
      { id: "GHSA-2", severity: "moderate" as const, title: "c", url: "", certainty: "may" as const },
    ],
  };

  it("prefixes security: only for a definite critical/high resolution", () => {
    expect(securityTitlePrefix({ security })).toBe("security: ");
    expect(securityTitlePrefix({})).toBe("");
    expect(securityTitlePrefix({ security: { severity: "high", advisories: [{ ...security.advisories[0]!, certainty: "may" }] } })).toBe("");
    expect(securityTitlePrefix({ security: { severity: "low", advisories: [{ ...security.advisories[0]!, severity: "low" }] } })).toBe("");
  });

  it("renders an advisories table and adds it to the body only when there are advisories", () => {
    expect(advisoryTable(security).split("\n")).toEqual([
      "| id | severity | title | link |",
      "| --- | --- | --- | --- |",
      "| GHSA-1 | critical | a \\| b | [advisory](https://x/1) |",
      "| GHSA-2 | moderate (may resolve) | c |  |",
    ]);
    expect(pullRequestBody({ ...item, security }, diffs)).toContain("### Security advisories");
    expect(pullRequestBody(item, diffs)).not.toContain("Security advisories");
  });
});
