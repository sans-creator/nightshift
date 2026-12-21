import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Summary } from "../../src/agents/summary.js";
import { formatDuration, headlineParts, nightDate, trainOnly } from "./format";

export interface Night {
  /** Folder name under evidence/, used as the page path (/nights/<slug>/). */
  slug: string;
  summary: Summary;
}

/** NIGHTS_DIR (default ../evidence): one folder per night, each holding a summary.json. */
export function nightsDir(env: NodeJS.ProcessEnv, cwd: string): string {
  return resolve(cwd, env["NIGHTS_DIR"] ?? "../evidence");
}

/** Newest first by start time; ties keep a stable order by slug. */
export function sortNights(nights: readonly Night[]): Night[] {
  return [...nights].sort(
    (a, b) => b.summary.night.startedAt.localeCompare(a.summary.night.startedAt) || b.slug.localeCompare(a.slug),
  );
}

export function loadNights(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): Night[] {
  const dir = nightsDir(env, cwd);
  if (!existsSync(dir)) throw new Error(`No nights directory at ${dir}`);
  const nights = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(resolve(dir, entry.name, "summary.json")))
    .map((entry): Night => ({
      slug: entry.name,
      // summary.json is validated against summarySchema when it is written, so the UI only renders it.
      summary: JSON.parse(readFileSync(resolve(dir, entry.name, "summary.json"), "utf8")) as Summary,
    }));
  if (nights.length === 0) throw new Error(`No summary.json found under ${dir}`);
  return sortNights(nights);
}

/** The night the home page shows: the newest full night; a train-only night is reached from its sections' links. */
export function homeNight(nights: readonly Night[]): Night | undefined {
  return nights.find((night) => !trainOnly(night.summary)) ?? nights[0];
}

export function findNight(nights: readonly Night[], slug: string): Night | undefined {
  return nights.find((night) => night.slug === slug);
}

/** One line for the night list: date, duration, and that night's own headline. */
export function nightBlurb(summary: Summary): string {
  return `${nightDate(summary.night.startedAt)} · ${formatDuration(summary.night.durationMs)}: ${headlineParts(summary).join(", ")}`;
}
