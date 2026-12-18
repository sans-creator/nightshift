import { ItemCard } from "../components/ItemCard";
import { Timeline } from "../components/Timeline";
import { beforeAfterLines, formatCost, heroSentence, needsYouItems, sortItems } from "../lib/format";
import { loadSummary } from "../lib/load";

export default function Page() {
  const summary = loadSummary();
  const needs = needsYouItems(summary.items);
  const baseline = Object.entries(summary.beforeAfter.sonarBaseline);
  return (
    <main>
      <header className="hero">
        <h1>{heroSentence(summary)}</h1>
        <p className="muted">Cost of the night: {formatCost(summary.hero.costUsd)} · {summary.hero.tirionCalls} Tirion calls</p>
      </header>
      <section aria-labelledby="needs">
        <h2 id="needs">Needs you ({needs.length})</h2>
        {needs.length === 0 ? <p>Nothing needs you this morning.</p> : null}
        <ul className="plain">
          {needs.map((item) => (
            <li key={item.pkg} className="card attention">
              <h3>{item.pkg} <span className="muted">{item.from} → {item.to}</span></h3>
              <p className="reason">{item.reason}</p>
              <p><strong>Decide:</strong> {item.decision}</p>
            </li>
          ))}
        </ul>
      </section>
      <section aria-labelledby="packages">
        <h2 id="packages">Packages</h2>
        {sortItems(summary.items).map((item) => <ItemCard key={item.pkg} item={item} />)}
      </section>
      <section aria-labelledby="timeline">
        <h2 id="timeline">Timeline</h2>
        <Timeline summary={summary} />
      </section>
      <section aria-labelledby="beforeafter">
        <h2 id="beforeafter">Before and after</h2>
        <ul>{beforeAfterLines(summary).map((line) => <li key={line}>{line}</li>)}</ul>
        {baseline.length > 0 ? (
          <p className="muted">Sonar baseline on main: {baseline.map(([metric, value]) => `${metric.replaceAll("_", " ")} ${value}`).join(", ")}</p>
        ) : null}
      </section>
    </main>
  );
}
