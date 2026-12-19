/** Small helpers shared by the tools and agents. */

/** The message of a caught value, whatever was thrown. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** JSON.parse that answers undefined instead of throwing on text that is not JSON. */
export function parseJsonOrUndefined(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Replaces every occurrence of `secret` with `***`, so output can be logged or returned. */
export function scrubSecret(text: string, secret: string): string {
  return secret === "" ? text : text.split(secret).join("***");
}

/** A real timer as a promise; injectable `sleep` options default to it. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
