import { reviewLine, diffRows, formatCost, formatDuration, shortPr, sonarGlance, statusLabel, type ItemView } from "../lib/format";
import { cardText } from "../lib/text";
import { Rich } from "./Rich";

export function PrLink({ url }: { url: string }) {
  return <a href={url} target="_blank" rel="noopener noreferrer">{shortPr(url)}<span className="sr"> (opens in a new tab)</span></a>;
}

export function ItemCard({ item }: { item: ItemView }) {
  const status = statusLabel(item);
  const text = cardText(item);
  const glance = sonarGlance(item);
  const review = reviewLine(item);
  return (
    <article className="card" aria-labelledby={`pkg-${item.pkg}`}>
      <header>
        <h3 id={`pkg-${item.pkg}`}>{item.pkg} <span className="muted">{item.from} → {item.to}</span></h3>
        <span className="badge">{item.bump}</span>
        <span className="badge"><span aria-hidden="true">{status.glyph}</span> {status.text}</span>
        {glance ? <span className="badge"><span aria-hidden="true">{glance.glyph}</span> {glance.text}</span> : null}
        {item.prUrl ? <PrLink url={item.prUrl} /> : null}
      </header>
      {item.replacedBy ? <p>{item.replacedBy.kind === "replaced" ? `Replaced by ${item.replacedBy.with ?? "a built-in"}` : "Removed: no longer used"}</p> : null}
      {text.headline ? <p className="reason">{text.headline}</p> : null}
      {review ? <p><span aria-hidden="true">{review.glyph}</span> {review.text}</p> : null}
      {item.firstFailure ? <p><strong>What broke:</strong> <code>{item.firstFailure}</code></p> : null}
      {text.tirionSummary ? <p><strong>Tirion changed:</strong> {text.tirionSummary}</p> : null}
      {item.tirion ? (
        <p className="muted">
          Tirion: {item.tirion.attempts} call{item.tirion.attempts === 1 ? "" : "s"}, {formatDuration(item.tirion.durationMs)}, est. {formatCost(item.tirion.costUsd)}
          {item.tirion.sessionId ? <>, session <code>{item.tirion.sessionId}</code></> : null}
        </p>
      ) : null}
      {text.more ? <details><summary>Tirion&apos;s full explanation</summary><Rich text={text.more} /></details> : null}
      {item.sonar ? (
        <details>
          <summary>Sonar metrics</summary>
          <table>
            <caption className="sr">Sonar metrics, main versus this change</caption>
            <thead><tr><th scope="col">Metric</th><th scope="col">main</th><th scope="col">this PR</th></tr></thead>
            <tbody>
              {diffRows(item.sonar.diffs).map((row) => (
                <tr key={row.metric}><th scope="row">{row.metric}{row.regressed ? " (worse)" : ""}</th><td>{row.before}</td><td>{row.after}</td></tr>
              ))}
            </tbody>
          </table>
        </details>
      ) : null}
    </article>
  );
}
