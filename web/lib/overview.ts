import type { Night } from "./nights";
import type { Tile } from "./charts";
import { hasSecurity, hasSonar, hasTrain } from "./charts";
import { formatDuration, needsYouCount, nightDate, shortPr, sonarFixed, type Summary } from "./format";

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

const refOf = (night: Night): NightRef => ({ slug: night.slug, date: nightDate(night.summary.night.startedAt) });

const newestWith = (nights: readonly Night[], section: DataSection, current: string): Night | undefined =>
  nights.find((entry) => entry.slug !== current && HAS[section](entry.summary));

/** The newest other night that has data for the section, for an empty state to link to. */
export function nightWith(nights: readonly Night[], section: DataSection, current: string): NightRef | undefined {
  const night = newestWith(nights, section, current);
  return night === undefined ? undefined : refOf(night);
}

export interface Source {
  /** The summary the section renders. */
  summary: Summary;
  /** The night it was borrowed from; undefined when it is the home night's own data (or nobody has any). */
  from: NightRef | undefined;
}

/** Home page: a section the home night lacks is shown from the newest night that has it; the home night otherwise (its own data, or its empty state). */
export function sectionSource(nights: readonly Night[], section: DataSection, home: Night): Source {
  const night = HAS[section](home.summary) ? undefined : newestWith(nights, section, home.slug);
  return night === undefined ? { summary: home.summary, from: undefined } : { summary: night.summary, from: refOf(night) };
}

export interface MorningAction {
  /** "1 merge-train PR ready to review: 10 upgrades, npm audit 174 → 122, critical 9 → 6 · 4 need you". */
  headline: string;
  prUrl: string;
  /** "PR #50". */
  prLabel: string;
  /** The home night's needs-you count. */
  needs: number;
  /** The night the train ran, when it is not the home night. */
  from: NightRef | undefined;
}

const needsPhrase = (needs: number): string => (needs === 0 ? "nothing needs you" : `${needs} ${needs === 1 ? "needs" : "need"} you`);

/** What to do this morning: review the newest merge-train PR, then the home night's needs-you; undefined when no night opened a train PR. */
export function morningAction(nights: readonly Night[], home: Night): MorningAction | undefined {
  const { summary, from } = sectionSource(nights, "train", home);
  const train = summary.train;
  if (train?.prUrl === undefined || train.included.length === 0) return undefined;
  const { auditBefore: before, auditAfter: after } = train;
  const audit = before === undefined || after === undefined ? "" : `, npm audit ${before.total} → ${after.total}, critical ${before.critical} → ${after.critical}`;
  const needs = needsYouCount(home.summary);
  const lead = `1 merge-train PR ready to review: ${plural(train.included.length, "upgrade")}${audit}`;
  return { headline: `${lead} · ${needsPhrase(needs)}`, prUrl: train.prUrl, prLabel: shortPr(train.prUrl), needs, from };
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
