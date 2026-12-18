import type { ItemView } from "./format.js";

export type Inline = { kind: "text" | "bold" | "code"; text: string };
export type Block = { kind: "p"; inline: Inline[] } | { kind: "ul"; items: Inline[][] };

const INLINE = /(\*\*[^*]+\*\*|`[^`]+`)/;

/** Bold and inline code only; everything else stays literal text (React escapes it). */
export function parseInline(text: string): Inline[] {
  return text
    .split(INLINE)
    .filter((part) => part !== "")
    .map((part): Inline => {
      if (part.startsWith("**") && part.endsWith("**") && part.length > 4) return { kind: "bold", text: part.slice(2, -2) };
      if (part.startsWith("`") && part.endsWith("`") && part.length > 2) return { kind: "code", text: part.slice(1, -1) };
      return { kind: "text", text: part };
    });
}

/** A safe markdown subset: paragraphs, "- " / "* " lists, bold, inline code. No HTML is ever produced. */
export function parseMarkdown(source: string): Block[] {
  const blocks: Block[] = [];
  let paragraph: string[] = [];
  const flush = (): void => {
    if (paragraph.length > 0) blocks.push({ kind: "p", inline: parseInline(paragraph.join(" ")) });
    paragraph = [];
  };
  for (const raw of source.split("\n")) {
    const line = raw.trim();
    const bullet = /^[-*] (.+)$/.exec(line)?.[1];
    if (bullet !== undefined) {
      flush();
      const last = blocks.at(-1);
      if (last?.kind === "ul") last.items.push(parseInline(bullet));
      else blocks.push({ kind: "ul", items: [parseInline(bullet)] });
    } else if (line === "") {
      flush();
      if (blocks.at(-1)?.kind === "ul") blocks.push({ kind: "p", inline: [] });
    } else {
      paragraph.push(line);
    }
  }
  flush();
  return blocks.filter((block) => block.kind !== "p" || block.inline.length > 0);
}

/** The first sentence (or line) and everything after it. */
export function splitFirstSentence(text: string): { first: string; rest: string } {
  const trimmed = text.trim();
  const match = /^(.*?[.!?])(?:\s+|$)|^([^\n]*)(?:\n|$)/s.exec(trimmed);
  const first = (match?.[1] ?? match?.[2] ?? trimmed).trim();
  return { first, rest: trimmed.slice(first.length).trim() };
}

const EXPLAINED = "Tirion examined the failure and made no changes: ";

export interface CardText {
  headline: string | undefined;
  /** Shown behind "Tirion's full explanation"; undefined when there is nothing more. */
  more: string | undefined;
  /** Tirion's own summary line, hidden when the reason already is Tirion's explanation. */
  tirionSummary: string | undefined;
}

/** Each piece of text appears once: the reason (or Tirion's summary), first sentence up front. */
export function cardText(item: ItemView): CardText {
  const explained = item.reason?.startsWith(EXPLAINED) === true;
  const source = explained ? (item.reason as string).slice(EXPLAINED.length) : (item.reason ?? item.tirion?.summary);
  const summaryIsHeadline = !explained && item.reason === undefined;
  if (source === undefined || source === "") {
    return { headline: undefined, more: undefined, tirionSummary: undefined };
  }
  const { first, rest } = splitFirstSentence(source);
  return {
    headline: explained ? `${EXPLAINED.trim()} ${first}` : first,
    more: rest === "" ? undefined : rest,
    tirionSummary: summaryIsHeadline || explained ? undefined : item.tirion?.summary,
  };
}
