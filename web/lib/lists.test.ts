import { describe, expect, it } from "vitest";
import { countLabels, FOLD_HEAD, FOLD_OVER, moreSummary, numberColumnWidth, outSummary, sonarRefusal, splitRows, tally } from "./lists.js";

const range = (n: number): number[] => Array.from({ length: n }, (_, i) => i + 1);
const rows = (...reasons: string[]) => reasons.map((reason) => ({ reason }));

describe("splitRows", () => {
  it("keeps up to six rows whole", () => {
    expect(splitRows([])).toEqual({ shown: [], hidden: [] });
    expect(splitRows(range(FOLD_OVER))).toEqual({ shown: range(6), hidden: [] });
  });

  it("shows the first five of seven or more and hides the rest", () => {
    expect(splitRows(range(7))).toEqual({ shown: range(FOLD_HEAD), hidden: [6, 7] });
    const split = splitRows(range(35));
    expect(split.shown).toHaveLength(5);
    expect(split.hidden).toHaveLength(30);
    expect(split.hidden[0]).toBe(6);
  });

  it("does not change the input", () => {
    const input = range(8);
    splitRows(input).shown.push(99);
    expect(input).toEqual(range(8));
  });
});

describe("numberColumnWidth", () => {
  it("fits the widest number and its period", () => {
    expect(numberColumnWidth(1)).toBe("2ch");
    expect(numberColumnWidth(9)).toBe("2ch");
    expect(numberColumnWidth(10)).toBe("3ch");
    expect(numberColumnWidth(99)).toBe("3ch");
    expect(numberColumnWidth(100)).toBe("4ch");
    expect(numberColumnWidth(999)).toBe("4ch");
    expect(numberColumnWidth(1000)).toBe("5ch");
  });

  it("still leaves room for one digit when empty or fractional", () => {
    expect(numberColumnWidth(0)).toBe("2ch");
    expect(numberColumnWidth(-3)).toBe("2ch");
    expect(numberColumnWidth(99.9)).toBe("3ch");
  });
});

describe("countLabels / tally / moreSummary", () => {
  it("counts labels in the order they first appear", () => {
    expect(countLabels(["b", "a", "b"])).toEqual([["b", 2], ["a", 1]]);
    expect(tally(["PR open", "already open", "PR open"])).toBe("2 PR open, 1 already open");
    expect(tally([])).toBe("");
  });

  it("names what is hidden, one kind or several", () => {
    expect(moreSummary(35, Array.from({ length: 30 }, () => "already open"))).toBe("30 more already open · show all 35");
    expect(moreSummary(8, ["PR open", "already open", "already open"])).toBe("3 more: 1 PR open, 2 already open · show all 8");
    expect(moreSummary(5, [])).toBe("Show all 5");
  });
});

describe("sonarRefusal", () => {
  it("reads the Sonar detail of a held-back reason", () => {
    expect(sonarRefusal("held back: Sonar (sonar: coverage 82.7 -> 81)")).toBe("coverage 82.7 -> 81");
    expect(sonarRefusal("held back: Sonar (sonar: bugs 0 -> 1; sonar: coverage 88 -> 80)")).toBe("bugs 0 -> 1; coverage 88 -> 80");
    expect(sonarRefusal("held back: Sonar ()")).toBe("");
    expect(sonarRefusal("conflict with #3 in a.js")).toBeUndefined();
  });
});

describe("outSummary", () => {
  it("held back: the Sonar refusal from the data, each detail once", () => {
    const held = Array.from({ length: 28 }, () => "held back: Sonar (sonar: coverage 82.7 -> 81)");
    expect(outSummary("heldBack", rows(...held))).toBe("28 held back by the Sonar refusal (coverage 82.7 -> 81)");
    expect(outSummary("heldBack", rows("held back: Sonar (sonar: bugs 0 -> 1)", "held back: Sonar (sonar: coverage 88 -> 80; sonar: bugs 0 -> 1)"))).toBe(
      "2 held back by the Sonar refusal (bugs 0 -> 1; coverage 88 -> 80)",
    );
    expect(outSummary("heldBack", rows("held back: Sonar ()"))).toBe("1 held back by the Sonar refusal");
    expect(outSummary("heldBack", rows("held back: Sonar (x)", "held back: budget", "held back: budget"))).toBe("3 held back (Sonar (x); budget)");
  });

  it("superseded: the PRs that win", () => {
    expect(outSummary("superseded", rows("superseded by #49: it moves a to 2 (this PR: 1)", "superseded by #48: it moves b to 3 (this PR: 2)"))).toBe(
      "2 superseded by a higher bump in #49, #48",
    );
    expect(outSummary("superseded", rows("superseded by #49: x", "superseded by #49: y"))).toBe("2 superseded by a higher bump in #49");
    expect(outSummary("superseded", rows("something else"))).toBe("1 superseded by a higher bump");
  });

  it("left out: conflicts, other reasons, or both", () => {
    const conflicts = rows("conflict with #48, #18 in jest.config.js (Tirion not asked)", "dependency conflict with #3: peer", "the dependencies do not install together", "its changes do not apply: x");
    expect(outSummary("leftOut", conflicts)).toBe("4 left out for conflicts");
    expect(outSummary("leftOut", rows("could not fetch b (git: no)"))).toBe("1 left out (other reasons)");
    expect(outSummary("leftOut", rows("conflict with main in a.js", "could not fetch b"))).toBe("2 left out: 1 conflict, 1 other reason");
    expect(outSummary("leftOut", rows("conflict with main in a.js", "conflict with #2 in b.js", "x", "y"))).toBe("4 left out: 2 conflicts, 2 other reasons");
  });
});
