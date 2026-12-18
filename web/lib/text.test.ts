import { describe, expect, it } from "vitest";
import type { ItemView } from "./format.js";
import { cardText, parseInline, parseMarkdown, splitFirstSentence } from "./text.js";

const item = (over: Partial<ItemView>): ItemView => ({ pkg: "a", from: "1", to: "2", bump: "patch", status: "skipped", needsYou: false, rolledBack: false, ...over });

describe("parseMarkdown", () => {
  it("handles bold, inline code and lists", () => {
    expect(parseInline("a **b** `c` d")).toEqual([
      { kind: "text", text: "a " }, { kind: "bold", text: "b" }, { kind: "text", text: " " }, { kind: "code", text: "c" }, { kind: "text", text: " d" },
    ]);
    expect(parseInline("**x")).toEqual([{ kind: "text", text: "**x" }]);
    const blocks = parseMarkdown("Intro line\ncontinues\n\n- one\n* **two**\n\nafter");
    expect(blocks).toEqual([
      { kind: "p", inline: [{ kind: "text", text: "Intro line continues" }] },
      { kind: "ul", items: [[{ kind: "text", text: "one" }], [{ kind: "bold", text: "two" }]] },
      { kind: "p", inline: [{ kind: "text", text: "after" }] },
    ]);
  });

  it("never produces HTML: markup stays literal text", () => {
    const [block] = parseMarkdown("<script>alert(1)</script> <b>x</b>");
    expect(block).toEqual({ kind: "p", inline: [{ kind: "text", text: "<script>alert(1)</script> <b>x</b>" }] });
    expect(parseMarkdown("")).toEqual([]);
  });
});

describe("splitFirstSentence", () => {
  it("splits at the first sentence end or line", () => {
    expect(splitFirstSentence("One. Two. Three.")).toEqual({ first: "One.", rest: "Two. Three." });
    expect(splitFirstSentence("No end here")).toEqual({ first: "No end here", rest: "" });
    expect(splitFirstSentence("Line one\n- item")).toEqual({ first: "Line one", rest: "- item" });
  });
});

describe("cardText", () => {
  it("shows Tirion's explanation once, rest behind details", () => {
    const text = cardText(item({ reason: "Tirion examined the failure and made no changes: I changed nothing. Because x.\n\n- a", tirion: { attempts: 1, durationMs: 1, costUsd: 0, summary: "I changed nothing. Because x.", testsTouched: [] } }));
    expect(text.headline).toBe("Tirion examined the failure and made no changes: I changed nothing.");
    expect(text.more).toBe("Because x.\n\n- a");
    expect(text.tirionSummary).toBeUndefined();
  });

  it("shows other reasons whole and keeps Tirion's separate summary", () => {
    const text = cardText(item({ reason: "sonar: bugs 0 -> 1", tirion: { attempts: 1, durationMs: 1, costUsd: 0, summary: "Fixed it.", testsTouched: [] } }));
    expect(text).toEqual({ headline: "sonar: bugs 0 -> 1", more: undefined, tirionSummary: "Fixed it." });
  });

  it("uses Tirion's summary as the text of a PR without a reason, once", () => {
    const text = cardText(item({ status: "pr_opened", tirion: { attempts: 1, durationMs: 1, costUsd: 0, summary: "Rewrote logger. Used util.", testsTouched: [] } }));
    expect(text).toEqual({ headline: "Rewrote logger.", more: "Used util.", tirionSummary: undefined });
    expect(cardText(item({ status: "pr_opened" }))).toEqual({ headline: undefined, more: undefined, tirionSummary: undefined });
  });
});
