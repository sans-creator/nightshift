/** True when npm reports a peer/dependency resolution conflict. */
export function isPeerConflict(output: string): boolean {
  return output.includes("ERESOLVE") || output.includes("Could not resolve dependency");
}

function nameOf(token: string): string | undefined {
  const at = token.indexOf("@", 1);
  return at > 0 ? token.slice(0, at) : undefined;
}

/**
 * The packages the root project declares that npm names in a conflict: "dev x@"^1" from the root
 * project" lines, and "While resolving: y@2".
 */
export function conflictingPackages(output: string): string[] {
  const found = new Set<string>();
  for (const line of output.split("\n")) {
    const rooted = line.indexOf(" from the root project");
    if (rooted >= 0) {
      const name = nameOf(line.slice(0, rooted).trim().split(" ").at(-1) ?? "");
      if (name !== undefined) found.add(name);
    }
    const marker = "While resolving:";
    const at = line.indexOf(marker);
    if (at >= 0) {
      const name = nameOf(line.slice(at + marker.length).trim().split(" ")[0] ?? "");
      if (name !== undefined) found.add(name);
    }
  }
  return [...found];
}

/** The lines that explain the conflict, for a reason a person can act on. */
export function conflictExcerpt(output: string, max = 600): string {
  const lines = output.split("\n").map((line) => line.replace(/^npm (error|ERR!) ?/, "").trim()).filter((line) => line !== "");
  const wanted = lines.filter((line) => /^(Found|Could not resolve|While resolving|Conflicting peer|peer |dev )/.test(line));
  return (wanted.length > 0 ? wanted : lines).join("; ").slice(0, max);
}

const KNOWN_LINE = ["npm", "Found", "Could not", "While resolving", "Conflicting", "peer ", "dev ", "Fix "];

/** The last `max` characters of a log, starting at a line boundary: never mid-word. */
export function tailAtLine(text: string, max: number): string {
  if (text.length <= max) return text.trim();
  const cut = text.slice(-max);
  const newline = cut.indexOf("\n");
  return (newline < 0 ? cut : cut.slice(newline + 1)).trim();
}

/** What to show of a failed install: npm's conflict lines for ERESOLVE, else a line-aligned tail. */
export function installDetail(output: string, max = 500): string {
  return isPeerConflict(output) ? conflictExcerpt(output, max) : tailAtLine(output, max);
}

/** Repairs a stored reason whose install detail was cut mid-word: drops a leading fragment line. */
export function tidyInstallReason(reason: string): string {
  const marker = " failed: ";
  const at = reason.indexOf(marker);
  if (!reason.startsWith("Installing ") || at < 0) return reason;
  const detail = reason.slice(at + marker.length);
  const lines = detail.split("\n");
  const first = (lines[0] ?? "").trimStart();
  const whole = KNOWN_LINE.some((prefix) => first.startsWith(prefix));
  const rest = whole || lines.length === 1 ? lines : lines.slice(1);
  const body = rest.map((line) => line.replace(/^npm (error|ERR!) ?/, "").trim()).filter((line) => line !== "").join("; ");
  return `${reason.slice(0, at + marker.length)}${body}`;
}
