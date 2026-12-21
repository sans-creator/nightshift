import type { Night } from "./nights";
import type { Tile } from "./charts";
import { hasSecurity, hasSonar, hasTrain } from "./charts";
import { formatDuration, nightDate, sonarFixed } from "./format";

export interface Totals {
  prsOpened: number;
  sonarFixed: number;
  tirionFixes: number;
  durationMs: number;
  nights: number;
}

/** Sums over every night in the data, so the home page does not lean on one quiet night. */
export function allNightsTotals(nights: readonly Night[]): Totals {
  return nights.reduce<Totals>(
    (sum, { summary }) => ({
      prsOpened: sum.prsOpened + summary.hero.prsOpened,
      sonarFixed: sum.sonarFixed + sonarFixed(summary),
      tirionFixes: sum.tirionFixes + summary.hero.fixedByTirion,
      durationMs: sum.durationMs + summary.night.durationMs,
      nights: sum.nights + 1,
    }),
    { prsOpened: 0, sonarFixed: 0, tirionFixes: 0, durationMs: 0, nights: 0 },
  );
}

const plural = (count: number, one: string): string => `${count} ${count === 1 ? one : `${one}s`}`;

/** The all-nights band: one tile per total. */
export function overviewTiles(nights: readonly Night[]): Tile[] {
  const totals = allNightsTotals(nights);
  const across = `across ${plural(totals.nights, "night")}`;
  return [
    { key: "prs", label: "PRs opened", value: String(totals.prsOpened), context: across },
    { key: "sonar", label: "Sonar issues fixed by Tirion", value: String(totals.sonarFixed), context: "proved gone by a staging scan" },
    { key: "tirion", label: "Tirion fixes of broken upgrades", value: String(totals.tirionFixes), context: "tests red, then green" },
    { key: "hours", label: "unattended", value: formatDuration(totals.durationMs), context: across },
    { key: "nights", label: "nights run", value: String(totals.nights), context: "each with its own evidence" },
  ];
}

export type DataSection = "train" | "security" | "sonar";

const HAS: Record<DataSection, (summary: Night["summary"]) => boolean> = { train: hasTrain, security: hasSecurity, sonar: hasSonar };

export interface NightRef {
  slug: string;
  date: string;
}

/** The newest other night that has data for the section, for an empty state to link to. */
export function nightWith(nights: readonly Night[], section: DataSection, current: string): NightRef | undefined {
  const night = nights.find((entry) => entry.slug !== current && HAS[section](entry.summary));
  return night === undefined ? undefined : { slug: night.slug, date: nightDate(night.summary.night.startedAt) };
}

export type Elsewhere = Partial<Record<DataSection, NightRef>>;

/** For each data section, where to find it on another night. */
export function elsewhere(nights: readonly Night[], current: string): Elsewhere {
  const result: Elsewhere = {};
  for (const section of Object.keys(HAS) as DataSection[]) {
    const ref = nightWith(nights, section, current);
    if (ref !== undefined) result[section] = ref;
  }
  return result;
}
