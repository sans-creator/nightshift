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
