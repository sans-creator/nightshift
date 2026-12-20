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

/**
 * Shorter values are not treated as secrets: masking a 3-letter string would mangle ordinary words,
 * and real tokens and keys are far longer (a Sonar token is 40+ characters).
 */
export const MIN_SECRET_LENGTH = 8;

/** scrubSecret for each of several secrets; values shorter than MIN_SECRET_LENGTH are skipped. */
export function scrubSecrets(text: string, secrets: readonly string[]): string {
  return secrets.filter((secret) => secret.length >= MIN_SECRET_LENGTH).reduce((scrubbed, secret) => scrubSecret(scrubbed, secret), text);
}

/** Scrubs every string in a JSON-like value (strings, arrays, plain objects); other values stay as they are. */
export function scrubDeep<T>(value: T, secrets: readonly string[]): T {
  if (typeof value === "string") {
    return scrubSecrets(value, secrets) as T;
  }
  if (Array.isArray(value)) {
    return value.map((entry: unknown) => scrubDeep(entry, secrets)) as T;
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, scrubDeep(entry, secrets)])) as T;
  }
  return value;
}

/** A real timer as a promise; injectable `sleep` options default to it. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
