import Link from "next/link";
import type { Summary } from "../../src/agents/summary.js";
import { janitorRows, needsYouCount, securityView, sections, type JanitorRow, type TrainOutcome, type TrainOutRow, type TrainView } from "../lib/format";
import { pullsCount, severityBars } from "../lib/charts";
import { outSummary, tally } from "../lib/lists";
import type { NightRef } from "../lib/overview";
import { PR_STATE, prRows, type PrRow, type PrState } from "../lib/pulls";
import { cardText } from "../lib/text";
import { SeverityBars } from "./Charts";
import { FoldList, FoldStack, FoldTable, type FoldRow } from "./Fold";
import { BumpPill, ItemCard, PrLink, SeverityPill, StatusPill } from "./ItemCard";
import { Rich } from "./Rich";

/** A muted placeholder for a section this night has no data for, linking to the night that does. */
export function EmptySection({ id, title, none, elsewhere }: { id: string; title: string; none: string; elsewhere: NightRef | undefined }) {
  return (
    <section id={id} className="section" aria-labelledby={`${id}-label`}>
      <Label id={id}>{title}</Label>
      <p className="card empty">
        {none}
        {elsewhere ? <> See <Link href={`/nights/${elsewhere.slug}/#${id}`}>{elsewhere.date}</Link>.</> : <> No archived night has one yet; see <Link href="/nights/">all nights</Link>.</>}
      </p>
    </section>
  );
}

/** The small label on a home-page section borrowed from another night, linking to that night's own section. */
function FromNight({ id, from }: { id: string; from: NightRef | undefined }) {
  if (from === undefined) return null;
  return <p className="lede">from the night of <Link href={`/nights/${from.slug}/#${id}`}>{from.date}</Link></p>;
}

export function Label({ id, children, count }: { id: string; children: string; count?: number | string }) {
  return (
    <h2 className="label" id={`${id}-label`}>
      {children}
      {count === undefined ? null : <span className="count num">{count}</span>}
    </h2>
  );
}

export function MergeTrain({ train, elsewhere, from }: { train: TrainView | undefined; elsewhere?: NightRef | undefined; from?: NightRef | undefined }) {
  if (train === undefined) return <EmptySection id="train" title="merge train." none="No merge train ran this night." elsewhere={elsewhere} />;
  return (
    <section id="train" className="section" aria-labelledby="train-label">
      <Label id="train">merge train.</Label>
      <FromNight id="train" from={from} />
      <div className="stack">
        <article className="card">
          <p className="reason">{train.headline ?? train.message ?? (train.running ? "The merge train is still running." : "")}</p>
          {train.prUrl ? (
            <p className="muted">Merging <PrLink url={train.prUrl} /> is equivalent to merging the {train.included.length} PRs below. Night Shift merges nothing itself.</p>
          ) : null}
          {train.audit.length > 0 ? (
            <div className="scroll-x">
              <table>
                <caption>Vulnerabilities, base branch → with the train</caption>
                <thead><tr><th scope="col">severity</th><th scope="col" className="num">base branch</th><th scope="col" className="num">with the train</th></tr></thead>
                <tbody>{train.audit.map((row) => <tr key={row.severity}><th scope="row" className={`sev-${row.severity}`}>{row.severity}</th><td className="num">{row.before}</td><td className="num">{row.after}</td></tr>)}</tbody>
              </table>
            </div>
          ) : null}
        </article>
        {train.included.length > 0 ? (
          <div className="card table-card scroll-x">
            <table>
              <caption>Included ({train.included.length})</caption>
              <thead><tr><th scope="col">PR</th><th scope="col">package</th><th scope="col">versions</th><th scope="col">security</th></tr></thead>
              <tbody>
                {train.included.map((row) => (
                  <tr key={row.number}>
                    <th scope="row"><PrLink url={row.url} chip /></th>
                    <td className="mono">{row.packages}</td>
                    <td className="mono muted">{row.versions}</td>
                    <td><SeverityPill severity={row.security === "-" ? undefined : row.security} />{row.byTirion ? <span className="pill accent">◆ combined by Tirion</span> : null}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
        <TrainNotes rows={train.included} />
        <OutGroup outcome="leftOut" rows={train.leftOut} />
        <OutGroup outcome="superseded" rows={train.superseded} />
        <OutGroup outcome="heldBack" rows={train.heldBack} />
      </div>
    </section>
  );
}

/** Tirion's notes on the PRs it combined, all behind one collapsed disclosure. */
function TrainNotes({ rows }: { rows: TrainView["included"] }) {
  const notes = rows.filter((row) => row.note);
  if (notes.length === 0) return null;
  return (
    <details className="disclosure">
      <summary>Tirion&apos;s notes ({notes.length})</summary>
      <div className="stack">
        {notes.map((row) => (
          <article key={row.number} className="card">
            <p className="card-title">note on <PrLink url={row.url} /></p>
            <Rich text={row.note ?? ""} />
          </article>
        ))}
      </div>
    </details>
  );
}

const OUT_CAPTION: Record<TrainOutcome, string> = { leftOut: "Left out", superseded: "Superseded", heldBack: "Held back by the Sonar bisection" };

/** One group of PRs kept off the train, collapsed behind its count and reason. */
function OutGroup({ outcome, rows }: { outcome: TrainOutcome; rows: readonly TrainOutRow[] }) {
  if (rows.length === 0) return null;
  return (
    <details className="disclosure">
      <summary>{outSummary(outcome, rows)} · show all</summary>
      <OutTable caption={OUT_CAPTION[outcome]} rows={rows} />
    </details>
  );
}

/** PRs the train did not include, with the train's reason for each. */
function OutTable({ caption, rows }: { caption: string; rows: readonly TrainOutRow[] }) {
  return (
    <div className="card table-card scroll-x">
      <table>
        <caption>{caption} ({rows.length})</caption>
        <thead><tr><th scope="col">PR</th><th scope="col">package</th><th scope="col">reason</th></tr></thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.number}><th scope="row"><PrLink url={row.url} chip /></th><td className="mono">{row.packages}</td><td className="muted">{row.reason}</td></tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function Security({ summary, elsewhere, from }: { summary: Summary; elsewhere?: NightRef | undefined; from?: NightRef | undefined }) {
  const security = securityView(summary);
  const bars = severityBars(summary);
  if (security === undefined && bars.length === 0) return <EmptySection id="security" title="security." none="No security advisories were tracked this night." elsewhere={elsewhere} />;
  return (
    <section id="security" className="section" aria-labelledby="security-label">
      <Label id="security">security.</Label>
      <FromNight id="security" from={from} />
      <div className="dash">
        {security ? (
          <article className="card">
            <p className="card-title">advisories</p>
            <p className="reason">
              <strong className="num">{security.resolved}</strong> {security.resolved === 1 ? "advisory" : "advisories"} resolved by the PRs opened tonight
              {security.mayResolve > 0 ? `, ${security.mayResolve} more may resolve` : ""}
              {security.highest ? <> (highest severity: <span className={`sev-${security.highest}`}>{security.highest}</span>)</> : null}.
            </p>
            {security.waiting.length > 0 ? (
              <FoldList
                className="key"
                rows={security.waiting.map((row) => ({
                  key: row.pkg,
                  label: row.state === "open-pr" ? "PR already open" : "needs you",
                  node: (
                    <li>
                      <span className="mono">{row.pkg}</span> <SeverityPill severity={row.severity} />
                      <span className="n small">
                        {row.count} {row.count === 1 ? "advisory" : "advisories"} · {row.state === "open-pr" ? (row.prUrl ? <PrLink url={row.prUrl} /> : "PR already open") : "needs you"}
                      </span>
                    </li>
                  ),
                }))}
              />
            ) : null}
          </article>
        ) : null}
        {bars.length > 0 ? (
          <article className="card">
            <p className="card-title">vulnerabilities before → after the merge train</p>
            <SeverityBars bars={bars} />
          </article>
        ) : null}
      </div>
    </section>
  );
}

function NeedCard({ item }: { item: Summary["items"][number] }) {
  const text = cardText(item);
  return (
    <article className="card attention">
      <div className="card-head">
        <h3 className="mono">{item.pkg}</h3>
        <span className="mono muted small">{item.from} → {item.to}</span>
      </div>
      {text.headline ? <p className="reason">{text.headline}</p> : null}
      {item.firstFailure ? <p><strong>What broke:</strong> <code>{item.firstFailure}</code></p> : null}
      <p className="decide"><strong>Decide:</strong> {item.decision}</p>
      <div className="chips">
        <BumpPill bump={item.bump} />
        <StatusPill item={item} />
        <SeverityPill severity={item.security?.severity} />
        {item.fixedByTirion ? <span className="pill accent">◆ Tirion tried</span> : null}
        {item.prUrl ? <PrLink url={item.prUrl} chip /> : null}
      </div>
      {text.more ? <details><summary>Tirion&apos;s full explanation</summary><Rich text={text.more} /></details> : null}
    </article>
  );
}

export function NeedsYou({ summary }: { summary: Summary }) {
  const { needs } = sections(summary.items);
  const blockers = summary.blockers ?? [];
  const count = needsYouCount(summary);
  const rows: FoldRow[] = [
    ...blockers.map((blocker) => ({
      key: `blocker-${blocker.kind}`,
      label: "to decide",
      node: (
        <article className="card failed">
          <h3>{blocker.title}</h3>
          <p className="reason">{blocker.reason}</p>
          <p className="decide"><strong>Decide:</strong> {blocker.decision}</p>
        </article>
      ),
    })),
    ...needs.map((item) => ({ key: item.pkg, label: "to decide", node: <NeedCard item={item} /> })),
  ];
  return (
    <section id="needs" className="section" aria-labelledby="needs-label">
      <Label id="needs" count={count}>needs you.</Label>
      {count === 0 ? <p className="card muted">Nothing needs you this morning.</p> : null}
      <div className="stack">
        <FoldStack rows={rows} />
      </div>
    </section>
  );
}

export function SonarFixes({ summary, elsewhere }: { summary: Summary; elsewhere?: NightRef | undefined }) {
  const rows = janitorRows(summary);
  if (rows.length === 0) return elsewhere ? <EmptySection id="sonar" title="sonar fixes." none="The janitor did not run this night." elsewhere={elsewhere} /> : null;
  return (
    <section id="sonar" className="section" aria-labelledby="sonar-label">
      <Label id="sonar" count={rows.filter((row) => row.status === "fixed").length}>sonar fixes.</Label>
      <p className="lede">Real SonarQube Cloud issues on the base branch, handed to Tirion during patrol. A fix only becomes a PR once a staging Sonar scan proves the issue gone.</p>
      <div className="stack">
        <FoldStack rows={rows.map((row) => ({ key: row.title, label: row.status === "fixed" ? "fixed" : "not fixed", node: <JanitorCard row={row} /> }))} />
      </div>
    </section>
  );
}

function JanitorCard({ row }: { row: JanitorRow }) {
  return (
    <article className={`card${row.status === "fixed" ? "" : " failed"}`}>
      <div className="card-head">
        <span className="pill mono accent">{row.rule}</span>
        <h3 className="mono">{row.file}</h3>
        <span className="spacer" />
        <span className={`pill ${row.status === "fixed" ? "ok" : "bad"}`}><span aria-hidden="true">{row.glyph}</span> {row.status === "fixed" ? "fixed" : "not fixed"}</span>
        {row.needsHuman ? <span className="pill warn">needs-human</span> : null}
      </div>
      {row.needsHuman ? <p className="decide"><strong>Needs a human:</strong> {row.needsHuman}</p> : null}
      <div className="chips">
        {row.prUrl ? <PrLink url={row.prUrl} chip /> : null}
        {row.issues.map((issue) => (
          <a key={issue.key} className="chip mono" href={issue.url} target="_blank" rel="noopener noreferrer">{issue.key}<span className="sr"> (Sonar issue, opens in a new tab)</span></a>
        ))}
      </div>
      {row.note ? <details><summary>{row.status === "fixed" ? "Tirion's explanation" : "Why not"}</summary><Rich text={row.note} /></details> : null}
    </article>
  );
}

/** The status of a PR in words and a glyph: "needs you", "PR open" or "already open". */
function PrStatePill({ state }: { state: PrState }) {
  const pill = PR_STATE[state];
  return <span className={`pill ${pill.tone}`}><span aria-hidden="true">{pill.glyph}</span> {pill.label}</span>;
}

const PR_HEAD = <tr><th scope="col">package</th><th scope="col">change</th><th scope="col">bump</th><th scope="col">security</th><th scope="col">status</th><th scope="col">PR</th></tr>;

function PrTableRow({ row }: { row: PrRow }) {
  return (
    <tr>
      <th scope="row" className="mono">{row.pkg}</th>
      <td className="mono muted">{row.from} → {row.to}</td>
      <td><BumpPill bump={row.bump} /></td>
      <td>{row.severity ? <SeverityPill severity={row.severity} /> : <span className="muted">–</span>}</td>
      <td><PrStatePill state={row.state} />{row.byTirion ? <> <span className="pill accent">◆ fixed by Tirion</span></> : null}</td>
      <td>{row.url ? <PrLink url={row.url} chip /> : null}</td>
    </tr>
  );
}

export function PullRequests({ summary }: { summary: Summary }) {
  const { opened, other } = sections(summary.items);
  const rows = prRows(summary.items);
  if (rows.length + other.length === 0) return null;
  const labels = rows.map((row) => PR_STATE[row.state].label);
  return (
    <section id="prs" className="section" aria-labelledby="prs-label">
      <Label id="prs" count={pullsCount(summary)}>pull requests.</Label>
      {rows.length > 0 ? (
        <FoldTable
          caption={`Pull requests: ${tally(labels)}`}
          head={PR_HEAD}
          rows={rows.map((row) => ({ key: row.pkg, label: PR_STATE[row.state].label, node: <PrTableRow row={row} /> }))}
        />
      ) : null}
      {opened.length > 0 ? (
        <details className="disclosure">
          <summary>Tirion and Sonar notes for each PR ({opened.length})</summary>
          <div className="stack">{opened.map((item) => <ItemCard key={item.pkg} item={item} />)}</div>
        </details>
      ) : null}
      {other.length > 0 ? (
        <details className="disclosure">
          <summary>Skipped ({other.length})</summary>
          <div className="stack">{other.map((item) => <ItemCard key={item.pkg} item={item} />)}</div>
        </details>
      ) : null}
    </section>
  );
}
