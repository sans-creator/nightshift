import Link from "next/link";
import type { Summary } from "../../src/agents/summary.js";
import type { Night } from "../lib/nights";
import { nightBlurb } from "../lib/nights";
import { ItemCard, PrLink } from "./ItemCard";
import { Rich } from "./Rich";
import { Timeline } from "./Timeline";
import {
  NIGHTSHIFT_REPO, baselineRatings, janitorRows, beforeAfterBars, beforeAfterHeadline, costLine, heroSentence, heroTiles, repoUrl, securityView, sections, subtitle, trainView,
  type TrainView,
} from "../lib/format";
import { cardText } from "../lib/text";


function MergeTrain({ train }: { train: TrainView }) {
  return (
    <section aria-labelledby="train">
      <h2 id="train">Merge train</h2>
      <p>{train.headline ?? train.message ?? (train.running ? "The merge train is still running." : "")}</p>
      {train.prUrl ? (
        <p><PrLink url={train.prUrl} /> combines the {train.included.length} PRs below: merging it is equivalent to merging them. Night Shift merges nothing itself.</p>
      ) : null}
      {train.included.length > 0 ? (
        <div className="scroll-x">
          <table>
            <thead><tr><th scope="col">PR</th><th scope="col">Package</th><th scope="col">Versions</th><th scope="col">Security</th></tr></thead>
            <tbody>
              {train.included.map((row) => (
                <tr key={row.number}>
                  <th scope="row"><PrLink url={row.url} /></th><td>{row.packages}</td><td>{row.versions}</td>
                  <td>{row.security}{row.byTirion ? " · combined by Tirion" : ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {train.included.filter((row) => row.note).map((row) => (
        <details key={`note-${row.number}`}><summary>Tirion&apos;s note on #{row.number}</summary><Rich text={row.note ?? ""} /></details>
      ))}
      {train.excluded.length > 0 ? (
        <>
          <h3>Left out ({train.excluded.length})</h3>
          <ul>
            {train.excluded.map((row) => <li key={row.number}><PrLink url={row.url} /> {row.packages}: {row.reason}</li>)}
          </ul>
        </>
      ) : null}
      {train.audit.length > 0 ? (
        <table>
          <thead><tr><th scope="col">Severity</th><th scope="col">Base branch</th><th scope="col">With the train</th></tr></thead>
          <tbody>{train.audit.map((row) => <tr key={row.severity}><th scope="row">{row.severity}</th><td>{row.before}</td><td>{row.after}</td></tr>)}</tbody>
        </table>
      ) : null}
    </section>
  );
}

export function NightReport({ summary, nights, home = false }: { summary: Summary; nights: readonly Night[]; home?: boolean }) {
  const { needs, opened, waiting, other } = sections(summary.items);
  const blockers = summary.blockers ?? [];
  const janitor = janitorRows(summary);
  const target = repoUrl(summary.night.targetRepo);
  const ratings = baselineRatings(summary);
  const security = securityView(summary);
  const train = trainView(summary);
  return (
    <main>
      <header className="masthead">
        <p className="wordmark">Dependency Night Shift</p>
        <p className="muted">{subtitle(summary)}</p>
        <nav aria-label="Repositories">
          <Link href="/">Latest night</Link>
          {target ? <a href={target} target="_blank" rel="noopener noreferrer">Target repo</a> : null}
          <a href={NIGHTSHIFT_REPO} target="_blank" rel="noopener noreferrer">Nightshift repo</a>
        </nav>
      </header>
      {home && nights.length > 0 ? (
        <section aria-labelledby="nights">
          <h2 id="nights">Nights</h2>
          <ul>
            {nights.map((night) => <li key={night.slug}><Link href={`/nights/${night.slug}/`}>{nightBlurb(night.summary)}</Link></li>)}
          </ul>
        </section>
      ) : null}
      <section className="hero" aria-label="Summary">
        <h1>{heroSentence(summary)}</h1>
        <ul className="tiles">
          {heroTiles(summary).map((tile) => <li key={tile.label}><strong>{tile.value}</strong><span>{tile.label}</span></li>)}
        </ul>
        <p className="muted small">{costLine(summary)}</p>
      </section>
      {train ? <MergeTrain train={train} /> : null}
      {security ? (
        <section aria-labelledby="security">
          <h2 id="security">Security</h2>
          <p>
            {security.resolved} {security.resolved === 1 ? "advisory" : "advisories"} resolved by the PRs opened tonight
            {security.mayResolve > 0 ? `, ${security.mayResolve} more may resolve` : ""}
            {security.highest ? ` (highest severity: ${security.highest})` : ""}.
          </p>
          {security.waiting.length > 0 ? (
            <ul>
              {security.waiting.map((row) => (
                <li key={row.pkg}>
                  <strong>{row.pkg}</strong> · {row.severity} · {row.count} {row.count === 1 ? "advisory" : "advisories"} ·{" "}
                  {row.state === "open-pr" ? (row.prUrl ? <PrLink url={row.prUrl} /> : "PR already open") : "needs you"}
                </li>
              ))}
            </ul>
          ) : null}
        </section>
      ) : null}
      <section aria-labelledby="needs">
        <h2 id="needs">Needs you ({needs.length + blockers.length})</h2>
        {needs.length + blockers.length === 0 ? <p>Nothing needs you this morning.</p> : null}
        {blockers.map((blocker) => (
          <article key={blocker.kind} className="card attention">
            <h3>{blocker.title}</h3>
            <p className="reason">{blocker.reason}</p>
            <p><strong>Decide:</strong> {blocker.decision}</p>
          </article>
        ))}
        {needs.map((item) => {
          const text = cardText(item);
          return (
            <article key={item.pkg} className="card attention">
              <h3>{item.pkg} <span className="muted">{item.from} → {item.to}</span></h3>
              {text.headline ? <p className="reason">{text.headline}</p> : null}
              {text.more ? <details><summary>Tirion&apos;s full explanation</summary><Rich text={text.more} /></details> : null}
              {item.firstFailure ? <p><strong>What broke:</strong> <code>{item.firstFailure}</code></p> : null}
              <p><strong>Decide:</strong> {item.decision}</p>
            </article>
          );
        })}
      </section>
      {opened.length > 0 ? (
        <section aria-labelledby="opened">
          <h2 id="opened">Opened tonight ({opened.length})</h2>
          {opened.map((item) => <ItemCard key={item.pkg} item={item} />)}
        </section>
      ) : null}
      {janitor.length > 0 ? (
        <section aria-labelledby="janitor">
          <h2 id="janitor">Sonar issues fixed tonight ({janitor.filter((row) => row.status === "fixed").length})</h2>
          {janitor.map((row) => (
            <article key={`${row.title}`} className="card">
              <h3>{row.title}</h3>
              <p className="muted small">Rule <code>{row.rule}</code> · <code>{row.file}</code></p>
              <p><span aria-hidden="true">{row.glyph}</span> {row.status === "fixed" ? "Fixed" : "Not fixed"}{row.needsHuman ? <> · <strong className="badge">needs-human</strong></> : null}{row.prUrl ? <> · <PrLink url={row.prUrl} /></> : null}</p>
              {row.needsHuman ? <p className="reason"><strong>Needs a human:</strong> {row.needsHuman}</p> : null}
              {row.note ? <details><summary>{row.status === "fixed" ? "Tirion's explanation" : "Why not"}</summary><Rich text={row.note} /></details> : null}
              {row.issues.length > 0 ? <p className="muted small">{row.issues.map((issue) => <a key={issue.key} href={issue.url} target="_blank" rel="noopener noreferrer">{issue.key} </a>)}</p> : null}
            </article>
          ))}
        </section>
      ) : null}
      {other.length > 0 ? (
        <section aria-labelledby="other">
          <h2 id="other">Skipped ({other.length})</h2>
          {other.map((item) => <ItemCard key={item.pkg} item={item} />)}
        </section>
      ) : null}
      {waiting.length > 0 ? (
        <section aria-labelledby="waiting">
          <h2 id="waiting">Already waiting for review ({waiting.length})</h2>
          <div className="scroll-x">
            <table>
              <thead><tr><th scope="col">Package</th><th scope="col">Change</th><th scope="col">Bump</th><th scope="col">PR</th></tr></thead>
              <tbody>
                {waiting.map((row) => (
                  <tr key={row.pkg}><th scope="row">{row.pkg}</th><td>{row.from} → {row.to}</td><td>{row.bump}</td><td><PrLink url={row.url} /></td></tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}
      <section aria-labelledby="timeline">
        <h2 id="timeline">Timeline</h2>
        <Timeline summary={summary} />
      </section>
      <section aria-labelledby="beforeafter">
        <h2 id="beforeafter">Before and after</h2>
        <p>{beforeAfterHeadline(summary)}</p>
        <ul className="bars">
          {beforeAfterBars(summary).map((bar) => (
            <li key={bar.label}><span>{bar.label}</span><span className="bar" style={{ width: `${bar.pct}%` }} /><strong>{bar.value}</strong></li>
          ))}
        </ul>
        {ratings.length > 0 ? <p className="muted">Sonar baseline on main: {ratings.map((r) => `${r.label} ${r.letter}`).join(" · ")}</p> : null}
      </section>
    </main>
  );
}
