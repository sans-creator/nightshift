import Link from "next/link";
import type { Summary } from "../../src/agents/summary.js";
import type { Night } from "../lib/nights";
import {
  activityBuckets, bentoTiles, donutSegments, featureKeys, foldTiles, isQuiet, navSections, nightCard, outcomeCounts, pullsUrl, runsUrl, timelineChart, type Tile,
} from "../lib/charts";
import { factRows, MERGE_RULE, nightPills, runLead, type NightPill } from "../lib/hero";
import { elsewhere, morningAction, overviewTiles, sectionSource, type MorningAction, type Source } from "../lib/overview";
import { baselineRatings, beforeAfterBars, beforeAfterHeadline, heroSentence, subtitle, trainView } from "../lib/format";
import { Heatmap, OutcomeDonut } from "./Charts";
import { Footer, NightCards, TopNav } from "./Frame";
import { NightTimeline } from "./NightTimeline";
import { Label, MergeTrain, NeedsYou, PullRequests, Security, SonarFixes } from "./Sections";

/** The hero's buttons: the train PR and needs-you when there is a morning action, else the PR list; raw logs always. */
function Ctas({ summary, slug, action }: { summary: Summary; slug: string; action: MorningAction | undefined }) {
  const pulls = pullsUrl(summary);
  const external = <><span aria-hidden="true">↗</span><span className="sr"> (opens in a new tab)</span></>;
  return (
    <div className="ctas">
      {action ? (
        <>
          <a className="cta primary" href={action.prUrl} target="_blank" rel="noopener noreferrer">Review {action.prLabel} {external}</a>
          {action.needs > 0 ? <a className="cta" href="#needs">Needs you · <span className="num">{action.needs}</span></a> : null}
        </>
      ) : null}
      {!action && pulls ? <a className="cta primary" href={pulls} target="_blank" rel="noopener noreferrer">View PRs on GitHub {external}</a> : null}
      <a className="cta" href={runsUrl(slug)} target="_blank" rel="noopener noreferrer">Raw logs <span className="mono">(runs/)</span> {external}</a>
    </div>
  );
}

/** One pill tab per archived night, newest first; the night on screen is aria-current. */
function NightSwitcher({ pills }: { pills: readonly NightPill[] }) {
  return (
    <nav className="night-switcher" aria-label="Nights">
      <ul>
        {pills.map((pill) => (
          <li key={pill.slug}>
            <Link href={`/nights/${pill.slug}/`} className="night-tab num" aria-current={pill.current ? "page" : undefined}>{pill.label}</Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}

/** The run's facts in one card; rows without data in summary.json are left out by factRows. */
function Facts({ summary }: { summary: Summary }) {
  return (
    <aside className="card facts" aria-labelledby="facts-title">
      <p id="facts-title" className="card-title">this run</p>
      <p className="merge-badge">{MERGE_RULE}</p>
      <dl>
        {factRows(summary).map((row) => (
          <div key={row.key}>
            <dt>{row.label}</dt>
            <dd className="num">{row.href ? <a href={row.href} target="_blank" rel="noopener noreferrer">{row.value}<span className="sr"> (opens in a new tab)</span></a> : row.value}</dd>
          </div>
        ))}
      </dl>
    </aside>
  );
}

function Hero({ summary, slug, action, nights }: { summary: Summary; slug: string; action: MorningAction | undefined; nights: readonly Night[] }) {
  return (
    <section className="hero" aria-labelledby="hero-title">
      <NightSwitcher pills={nightPills(nights, slug)} />
      <div className="hero-main">
        <span className="status-pill num">
          <span className={`pulse${summary.night.status === "running" ? " running" : ""}`} aria-hidden="true" />
          {runLead(summary)}
        </span>
        <p className="eyebrow">{subtitle(summary)}</p>
        <h1 id="hero-title">Dependency Night Shift</h1>
        <p className="headline">{action ? action.headline : heroSentence(summary)}</p>
        <p className="pitch">
          An overnight agent crew that upgrades outdated dependencies, repairs the breaking ones with Tirion, checks every change with SonarQube Cloud, and leaves this report instead of a wall of red PRs.
        </p>
        <Ctas summary={summary} slug={slug} action={action} />
      </div>
      <Facts summary={summary} />
    </section>
  );
}

function tileClass(tile: Tile, featured: ReadonlySet<string>): string {
  if (isQuiet(tile)) return "card tile quiet";
  return featured.has(tile.key) ? "card tile feature" : "card tile";
}

function Tiles({ tiles, featured = new Set() }: { tiles: readonly Tile[]; featured?: ReadonlySet<string> }) {
  return (
    <ul className="bento">
      {tiles.map((tile) => (
        <li key={tile.key} className={tileClass(tile, featured)}>
          <span className="value">{tile.value}</span>
          <span className="tlabel">{tile.label}</span>
          <p className="context">{tile.context}</p>
        </li>
      ))}
    </ul>
  );
}

function AllNights({ nights }: { nights: readonly Night[] }) {
  return (
    <section id="all" className="section overview" aria-labelledby="all-label">
      <Label id="all">all nights.</Label>
      <Tiles tiles={overviewTiles(nights)} />
    </section>
  );
}

function Tonight({ summary }: { summary: Summary }) {
  const ratings = baselineRatings(summary);
  const { tiles, quiet } = foldTiles(bentoTiles(summary));
  return (
    <section id="tonight" className="section" aria-labelledby="tonight-label">
      <Label id="tonight">tonight.</Label>
      <Tiles tiles={tiles} featured={featureKeys(tiles)} />
      {quiet === "" ? null : <p className="hint">{quiet}</p>}
      <div className="dash">
        <article className="card">
          <p className="card-title">activity · events per 10 minutes</p>
          <Heatmap buckets={activityBuckets(summary)} id="heatmap" />
        </article>
        <article className="card">
          <p className="card-title">outcomes</p>
          <OutcomeDonut segments={donutSegments(outcomeCounts(summary.items))} />
          <p className="card-title" style={{ marginTop: "1.25rem" }}>if you merge · {beforeAfterHeadline(summary)}</p>
          <ul className="outdated-bars">
            {beforeAfterBars(summary).map((bar) => (
              <li key={bar.label}><span className="muted">{bar.label}</span><span className="bar" style={{ width: `${bar.pct}%` }} /><strong className="num">{bar.value}</strong></li>
            ))}
          </ul>
          {ratings.length > 0 ? <p className="hint">Sonar baseline on main: {ratings.map((rating) => `${rating.label} ${rating.letter}`).join(" · ")}</p> : null}
        </article>
      </div>
    </section>
  );
}

export function NightReport({ summary, nights, slug, overview = false }: { summary: Summary; nights: readonly Night[]; slug: string; overview?: boolean }) {
  const other = elsewhere(nights, slug);
  const home: Night = { slug, summary };
  const own: Source = { summary, from: undefined };
  const trainSource = overview ? sectionSource(nights, "train", home) : own;
  const securitySource = overview ? sectionSource(nights, "security", home) : own;
  const action = overview ? morningAction(nights, home) : undefined;
  return (
    <div className="page">
      <TopNav links={navSections(summary, { overview, sonarElsewhere: other.sonar !== undefined })} />
      <main id="main" className="wrap">
        <Hero summary={summary} slug={slug} action={action} nights={nights} />
        {overview ? <AllNights nights={nights} /> : null}
        <Tonight summary={summary} />
        <MergeTrain train={trainView(trainSource.summary)} elsewhere={other.train} from={trainSource.from} />
        <Security summary={securitySource.summary} elsewhere={other.security} from={securitySource.from} />
        <NeedsYou summary={summary} />
        <SonarFixes summary={summary} elsewhere={other.sonar} />
        <PullRequests summary={summary} />
        <section id="timeline" className="section" aria-labelledby="timeline-label">
          <Label id="timeline">timeline.</Label>
          <div className="card">
            <NightTimeline chart={timelineChart(summary)} />
          </div>
        </section>
        <section id="nights" className="section" aria-labelledby="nights-label">
          <Label id="nights" count={nights.length}>nights.</Label>
          <NightCards cards={nights.map((night) => nightCard(night.slug, night.summary))} current={slug} />
        </section>
      </main>
      <Footer />
    </div>
  );
}
