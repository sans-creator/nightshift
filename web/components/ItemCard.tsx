import { reviewLine, diffRows, formatCost, formatDuration, shortPr, sonarGlance, statusLabel, type ItemView } from "../lib/format";
import { cardText } from "../lib/text";
import { Rich } from "./Rich";

export function PrLink({ url, chip = false }: { url: string; chip?: boolean }) {
  return (
    <a href={url} target="_blank" rel="noopener noreferrer" className={chip ? "chip mono" : undefined}>
      {shortPr(url)}<span className="sr"> (opens in a new tab)</span>
    </a>
  );
}

const BUMP_TONE: Record<string, string> = { patch: "", minor: "info", major: "warn" };
const STATUS_TONE: Record<ItemView["status"], string> = { pr_opened: "ok", failed: "bad", skipped: "", in_progress: "", pending: "" };

export function BumpPill({ bump }: { bump: string }) {
  return <span className={`pill ${BUMP_TONE[bump] ?? ""}`}>{bump}</span>;
}

export function SeverityPill({ severity }: { severity: string | undefined }) {
  return severity === undefined ? null : <span className={`pill sev-${severity}`}>{severity}</span>;
}

export function StatusPill({ item }: { item: ItemView }) {
  const status = statusLabel(item);
  return <span className={`pill ${STATUS_TONE[item.status]}`}><span aria-hidden="true">{status.glyph}</span> {status.text}</span>;
}

export function ItemCard({ item }: { item: ItemView }) {
  const text = cardText(item);
  const glance = sonarGlance(item);
  const review = reviewLine(item);
  return (
    <article className="card" aria-labelledby={`pkg-${item.pkg}`}>
      <div className="card-head">
        <h3 id={`pkg-${item.pkg}`} className="mono">{item.pkg}</h3>
        <span className="mono muted small">{item.from} → {item.to}</span>
        <span className="spacer" />
        <BumpPill bump={item.bump} />
        <StatusPill item={item} />
        {item.fixedByTirion ? <span className="pill accent">◆ fixed by Tirion</span> : null}
      </div>
      {item.replacedBy ? <p>{item.replacedBy.kind === "replaced" ? `Replaced by ${item.replacedBy.with ?? "a built-in"}` : "Removed: no longer used"}</p> : null}
      {text.headline ? <p className="reason">{text.headline}</p> : null}
      {review ? <p className="muted"><span aria-hidden="true">{review.glyph}</span> {review.text}</p> : null}
      {item.firstFailure ? <p><strong>What broke:</strong> <code>{item.firstFailure}</code></p> : null}
      {text.tirionSummary ? <p><strong>Tirion changed:</strong> {text.tirionSummary}</p> : null}
      <div className="chips">
        {item.prUrl ? <PrLink url={item.prUrl} chip /> : null}
        {glance ? <span className="chip"><span aria-hidden="true">{glance.glyph}</span> {glance.text}</span> : null}
        {item.tirion ? (
          <span className="chip">
            Tirion: {item.tirion.attempts} call{item.tirion.attempts === 1 ? "" : "s"} · {formatDuration(item.tirion.durationMs)} · est. {formatCost(item.tirion.costUsd)}
          </span>
        ) : null}
        {item.tirion?.sessionId ? <span className="chip mono" title="Tirion session id">{item.tirion.sessionId}</span> : null}
      </div>
      {text.more ? <details><summary>Tirion&apos;s full explanation</summary><Rich text={text.more} /></details> : null}
      {item.sonar ? (
        <details>
          <summary>Sonar metrics</summary>
          <table>
            <caption className="sr">Sonar metrics, main versus this change</caption>
            <thead><tr><th scope="col">metric</th><th scope="col" className="num">main</th><th scope="col" className="num">this PR</th></tr></thead>
            <tbody>
              {diffRows(item.sonar.diffs).map((row) => (
                <tr key={row.metric}><th scope="row">{row.metric}{row.regressed ? " (worse)" : ""}</th><td className="num">{row.before}</td><td className="num">{row.after}</td></tr>
              ))}
            </tbody>
          </table>
        </details>
      ) : null}
    </article>
  );
}
