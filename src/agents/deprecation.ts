import type { Item } from "../state/state.js";
import { INSTALL_LIMITS, type RunContext } from "./context.js";

/** Packages known to be replaced by another name: the old name's new versions are not real upgrades. */
export const KNOWN_REPLACEMENTS: Readonly<Record<string, string>> = {
  faker: "@faker-js/faker",
  "node-uuid": "uuid",
  "babel-eslint": "@babel/eslint-parser",
  tslint: "eslint with typescript-eslint",
};

const HINTS = ["please use ", "use ", "replaced by ", "moved to "];

/** The replacement a deprecation message names ("Please use @faker-js/faker"), if any. */
export function suggestionFrom(message: string): string | undefined {
  const flat = message.replaceAll("\n", " ");
  const lower = flat.toLowerCase();
  for (const hint of HINTS) {
    const at = lower.indexOf(hint);
    if (at >= 0) {
      const word = flat.slice(at + hint.length).trim().split(" ")[0] ?? "";
      let end = word.length;
      while (end > 0 && ".,;:)".includes(word.charAt(end - 1))) end -= 1;
      if (end > 0) return word.slice(0, end);
    }
  }
  return undefined;
}

/**
 * Before installing: a deprecated target version, or a package known to be replaced, is a
 * needs-you item and is never attempted. A failed metadata lookup does not block the upgrade.
 */
export async function deprecationProblem(ctx: RunContext, item: Item): Promise<string | undefined> {
  const meta = await ctx.tools.viewDeprecation(ctx.config.TARGET_REPO_PATH, item.pkg, item.to, INSTALL_LIMITS);
  const message = meta.ok ? meta.deprecated : undefined;
  const replacement = (message === undefined ? undefined : suggestionFrom(message)) ?? KNOWN_REPLACEMENTS[item.pkg];
  const advice = replacement === undefined ? "" : ` Suggested replacement: ${replacement}.`;
  if (message !== undefined) {
    return `Deprecated release: ${item.pkg}@${item.to} is deprecated: ${message.trim().slice(0, 300)}.${advice}`.replace("..", ".");
  }
  const replaced = KNOWN_REPLACEMENTS[item.pkg];
  return replaced === undefined
    ? undefined
    : `Deprecated release: ${item.pkg} has been replaced by ${replaced}, so ${item.pkg}@${item.to} is not a real upgrade. Nothing was attempted.`;
}
