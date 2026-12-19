import { ItemCard, PrLink } from "../components/ItemCard";
import { Rich } from "../components/Rich";
import { Timeline } from "../components/Timeline";
import {
  NIGHTSHIFT_REPO, baselineRatings, janitorRows, beforeAfterBars, beforeAfterHeadline, costLine, heroSentence, heroTiles, repoUrl, sections, subtitle,
} from "../lib/format";
import { loadSummary } from "../lib/load";
import { cardText } from "../lib/text";

export default function Page() {
  const summary = loadSummary();
  const { needs, opened, waiting, other } = sections(summary.items);
  const blockers = summary.blockers ?? [];
  const janitor = janitorRows(summary);
  const target = repoUrl(summary.night.targetRepo);
  const ratings = baselineRatings(summary);
  return (
    <main>
      <header className="masthead">
        <p className="wordmark">Dependency Night Shift</p>
        <p className="muted">{subtitle(summary)}</p>
        <nav aria-label="Repositories">
          {target ? <a href={target} target="_blank" rel="noopener noreferrer">Target repo</a> : null}
          <a href={NIGHTSHIFT_REPO} target="_blank" rel="noopener noreferrer">Nightshift repo</a>
        </nav>
      </header>
      <section className="hero" aria-label="Summary">
        <h1>{heroSentence(summary)}</h1>
        <ul className="tiles">
          {heroTiles(summary).map((tile) => <li key={tile.label}><strong>{tile.value}</strong><span>{tile.label}</span></li>)}
        </ul>
        <p className="muted small">{costLine(summary)}</p>
      </section>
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
              <p><span aria-hidden="true">{row.glyph}</span> {row.status === "fixed" ? "Fixed" : "Not fixed"}{row.prUrl ? <> · <PrLink url={row.prUrl} /></> : null}</p>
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
