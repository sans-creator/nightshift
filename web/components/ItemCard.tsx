import { diffRows, formatCost, formatDuration, shortPr, sonarBadge, statusLabel, type ItemView } from "../lib/format";

export function ItemCard({ item }: { item: ItemView }) {
  const status = statusLabel(item);
  return (
    <article className="card" aria-labelledby={`pkg-${item.pkg}`}>
      <header>
        <h3 id={`pkg-${item.pkg}`}>
          {item.pkg} <span className="muted">{item.from} → {item.to}</span>
        </h3>
        <span className="badge">{item.bump}</span>
        <span className="badge status"><span aria-hidden="true">{status.glyph}</span> {status.text}</span>
        {item.prUrl ? <a href={item.prUrl}>{shortPr(item.prUrl)}</a> : null}
      </header>
      {item.replacedBy ? (
        <p>{item.replacedBy.kind === "replaced" ? `Replaced by ${item.replacedBy.with ?? "a built-in"}` : "Removed: no longer used"}</p>
      ) : null}
      {item.reason ? <p className="reason">{item.reason}</p> : null}
      {item.firstFailure ? <p><strong>What broke:</strong> <code>{item.firstFailure}</code></p> : null}
      {item.tirion ? (
        <p>
          <strong>Tirion:</strong> {item.tirion.summary || "no summary"}{" "}
          <span className="muted">
            ({item.tirion.attempts} call{item.tirion.attempts === 1 ? "" : "s"}, {formatDuration(item.tirion.durationMs)}, {formatCost(item.tirion.costUsd)}
            {item.tirion.sessionId ? `, session ${item.tirion.sessionId}` : ""})
          </span>
        </p>
      ) : null}
      {item.sonar ? (
        <details>
          <summary>{sonarBadge(item.sonar)}</summary>
          <table>
            <caption className="sr">Sonar metrics, main versus this change</caption>
            <thead><tr><th scope="col">Metric</th><th scope="col">main</th><th scope="col">this PR</th></tr></thead>
            <tbody>
              {diffRows(item.sonar.diffs).map((row) => (
                <tr key={row.metric}>
                  <th scope="row">{row.metric}{row.regressed ? " (worse)" : ""}</th>
                  <td>{row.before}</td>
                  <td>{row.after}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      ) : null}
    </article>
  );
}
