import type { Summary } from "../../src/agents/summary.js";
import type { Night } from "../lib/nights";
import {
  activityBuckets, bentoTiles, donutSegments, evidenceUrl, featureKeys, navSections, nightCard, outcomeCounts, pullsUrl, statusPill, timelineChart,
} from "../lib/charts";
import { baselineRatings, beforeAfterBars, beforeAfterHeadline, heroSentence, subtitle, trainView } from "../lib/format";
import { Heatmap, OutcomeDonut } from "./Charts";
import { Footer, NightCards, TopNav } from "./Frame";
import { NightTimeline } from "./NightTimeline";
import { Label, MergeTrain, NeedsYou, PullRequests, Security, SonarFixes } from "./Sections";

function Hero({ summary, slug }: { summary: Summary; slug: string }) {
  const pulls = pullsUrl(summary);
  return (
    <section className="hero" aria-labelledby="hero-title">
      <span className="status-pill num">
        <span className={`pulse${summary.night.status === "running" ? " running" : ""}`} aria-hidden="true" />
        {statusPill(summary)}
      </span>
      <p className="eyebrow">{subtitle(summary)}</p>
      <h1 id="hero-title">Dependency Night Shift</h1>
      <p className="pitch">
        An overnight agent crew that upgrades outdated dependencies, repairs the breaking ones with Tirion, checks every change with SonarQube Cloud, and leaves this report instead of a wall of red PRs.
      </p>
      <p className="headline">{heroSentence(summary)}</p>
      <div className="ctas">
        {pulls ? <a className="cta primary" href={pulls} target="_blank" rel="noopener noreferrer">View PRs on GitHub <span aria-hidden="true">↗</span><span className="sr"> (opens in a new tab)</span></a> : null}
        <a className="cta" href={evidenceUrl(slug)} target="_blank" rel="noopener noreferrer">Raw logs <span className="mono">(evidence/)</span> <span aria-hidden="true">↗</span><span className="sr"> (opens in a new tab)</span></a>
      </div>
    </section>
  );
}

function Tonight({ summary }: { summary: Summary }) {
  const ratings = baselineRatings(summary);
  const tiles = bentoTiles(summary);
  const featured = featureKeys(tiles);
  return (
    <section id="tonight" className="section" aria-labelledby="tonight-label">
      <Label id="tonight">tonight.</Label>
      <ul className="bento">
        {tiles.map((tile) => (
          <li key={tile.key} className={`card tile${featured.has(tile.key) ? " feature" : ""}`}>
            <span className="value">{tile.value}</span>
            <span className="tlabel">{tile.label}</span>
            <p className="context">{tile.context}</p>
          </li>
        ))}
      </ul>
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

export function NightReport({ summary, nights, slug }: { summary: Summary; nights: readonly Night[]; slug: string }) {
  const train = trainView(summary);
  return (
    <div className="page">
      <TopNav links={navSections(summary)} />
      <main id="main" className="wrap">
        <Hero summary={summary} slug={slug} />
        <Tonight summary={summary} />
        {train ? <MergeTrain train={train} /> : null}
        <Security summary={summary} />
        <NeedsYou summary={summary} />
        <SonarFixes summary={summary} />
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
