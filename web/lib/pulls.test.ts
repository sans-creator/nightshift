import { describe, expect, it } from "vitest";
import type { ItemView } from "./format.js";
import { PR_STATE, prRows, sortPrRows, type PrRow } from "./pulls.js";

const item = (over: Partial<ItemView>): ItemView => ({ pkg: "a", from: "1", to: "2", bump: "patch", status: "pr_opened", needsYou: false, rolledBack: false, ...over });
const url = (n: number): string => `https://github.com/o/r/pull/${n}`;

describe("prRows", () => {
  it("gives each PR one row with its state, needs you first, then new, then already open", () => {
    const items = [
      item({ pkg: "zod", status: "skipped", reason: `PR already open: ${url(7)}` }),
      item({ pkg: "react", prUrl: url(2), security: { severity: "high" } as ItemView["security"], fixedByTirion: true }),
      item({ pkg: "jest", status: "failed", needsYou: true, prUrl: url(3) }),
      item({ pkg: "axios", prUrl: url(4) }),
    ];
    expect(prRows(items).map((row) => [row.pkg, row.state, row.url])).toEqual([
      ["jest", "needs-you", url(3)],
      ["axios", "opened", url(4)],
      ["react", "opened", url(2)],
      ["zod", "waiting", url(7)],
    ]);
    const react = prRows(items).find((row) => row.pkg === "react");
    expect(react).toMatchObject({ from: "1", to: "2", bump: "patch", severity: "high", byTirion: true });
    expect(prRows(items).find((row) => row.pkg === "axios")).toMatchObject({ severity: undefined, byTirion: false });
  });

  it("leaves out items without a PR and lets an already-open PR win over a new one", () => {
    const items = [
      item({ pkg: "a", status: "skipped" }),
      item({ pkg: "b", status: "failed", needsYou: true }),
      item({ pkg: "c", status: "pr_opened", reason: `PR already open: ${url(9)} ` }),
      item({ pkg: "d", needsYou: true, status: "skipped", reason: `PR already open: ${url(5)}` }),
    ];
    expect(prRows(items).map((row) => [row.pkg, row.state, row.url])).toEqual([
      ["d", "needs-you", url(5)],
      ["c", "waiting", url(9)],
    ]);
    expect(prRows([])).toEqual([]);
  });
});

describe("sortPrRows / PR_STATE", () => {
  it("sorts by state, then by name, without changing the input", () => {
    const row = (pkg: string, state: PrRow["state"]): PrRow => ({ pkg, from: "1", to: "2", bump: "patch", severity: undefined, state, url: undefined, byTirion: false });
    const input = [row("b", "waiting"), row("a", "waiting"), row("c", "opened"), row("d", "needs-you")];
    expect(sortPrRows(input).map((r) => r.pkg)).toEqual(["d", "c", "a", "b"]);
    expect(input.map((r) => r.pkg)).toEqual(["b", "a", "c", "d"]);
  });

  it("labels every state with text and a glyph", () => {
    expect(Object.values(PR_STATE).map((state) => state.label)).toEqual(["needs you", "PR open", "already open"]);
    for (const state of Object.values(PR_STATE)) expect(state.glyph).not.toBe("");
  });
});
