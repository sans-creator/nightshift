import { activitySummary, heatmapColumns, sparklinePoints, type Bucket, type Segment, type SeverityBar } from "../lib/charts";

const CELL = 22;
const GAP = 4;
const LEFT = 30;
const HEAD = 18;
const ROWS = 6;

/** Events per 10-minute window, one column per hour, contributions-graph style. */
export function Heatmap({ buckets, id }: { buckets: readonly Bucket[]; id: string }) {
  const columns = heatmapColumns(buckets);
  const width = LEFT + columns.length * (CELL + GAP);
  const height = HEAD + ROWS * (CELL + GAP);
  const summary = activitySummary(buckets);
  return (
    <div className="heatmap">
      <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-labelledby={`${id}-desc`}>
        {columns.map((column) => (
          <text key={column.col} className="axis-label" x={LEFT + column.col * (CELL + GAP) + CELL / 2} y={11} textAnchor="middle">{column.label}</text>
        ))}
        {[0, 2, 4].map((row) => (
          <text key={row} className="axis-label" x={0} y={HEAD + row * (CELL + GAP) + CELL / 2 + 4}>:{row}0</text>
        ))}
        {buckets.map((bucket) => (
          <rect key={bucket.start} className={`cell lv${bucket.level}`} x={LEFT + bucket.col * (CELL + GAP)} y={HEAD + bucket.row * (CELL + GAP)} width={CELL} height={CELL} rx={5}>
            <title>{`${bucket.label} UTC · ${bucket.count} ${bucket.count === 1 ? "event" : "events"}`}</title>
          </rect>
        ))}
      </svg>
      <div className="scale" aria-hidden="true">
        Less {[0, 1, 2, 3, 4].map((level) => <i key={level} className={`lv${level}`} />)} More
      </div>
      <p id={`${id}-desc`} className="hint">{summary} Heartbeats are not counted.</p>
    </div>
  );
}

const R = 15.9155; // circumference 100, so dash lengths are percentages

/** Outcome of every package checked, as a donut with a legend that doubles as its text alternative. */
export function OutcomeDonut({ segments }: { segments: readonly Segment[] }) {
  const total = segments.reduce((sum, segment) => sum + segment.count, 0);
  return (
    <div className="donut-wrap">
      <svg className="donut" viewBox="0 0 42 42" aria-hidden="true" focusable="false">
        <circle className="track" cx="21" cy="21" r={R} fill="none" strokeWidth="5" />
        {segments.map((segment) => (
          <circle
            key={segment.key}
            className={`o-${segment.key}`}
            cx="21"
            cy="21"
            r={R}
            fill="none"
            stroke="var(--c)"
            strokeWidth="5"
            strokeDasharray={`${segment.pct} ${100 - segment.pct}`}
            strokeDashoffset={25 - segment.offset}
          />
        ))}
        <text className="donut-total" x="21" y="22" textAnchor="middle">{total}</text>
        <text className="donut-caption" x="21" y="27" textAnchor="middle">packages</text>
      </svg>
      <ul className="key" aria-label={`Outcomes of ${total} packages`}>
        {segments.map((segment) => (
          <li key={segment.key} className={`o-${segment.key}`}>
            <span className="swatch" aria-hidden="true" /> {segment.label}
            <span className="n">{segment.count} <span className="muted small">({Math.round(segment.pct)}%)</span></span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Vulnerabilities per severity on the base branch and with the merge train. */
export function SeverityBars({ bars }: { bars: readonly SeverityBar[] }) {
  return (
    <ul className="sev-bars">
      {bars.map((bar) => (
        <li key={bar.severity}>
          <span className={`sev-${bar.severity}`}>{bar.severity}</span>
          <div className="sev-track">
            <div className="sev-row"><span className="bar before" style={{ width: `${bar.beforePct}%` }} /> <span>{bar.before} before</span></div>
            <div className="sev-row"><span className="bar after" style={{ width: `${bar.afterPct}%` }} /> <span>{bar.after} after</span></div>
          </div>
        </li>
      ))}
    </ul>
  );
}

const SPARK_W = 120;
const SPARK_H = 28;

export function Sparkline({ values, label }: { values: readonly number[]; label: string }) {
  const points = sparklinePoints(values, SPARK_W, SPARK_H);
  if (points === "") return null;
  return (
    <svg className="spark" viewBox={`0 0 ${SPARK_W} ${SPARK_H}`} preserveAspectRatio="none" role="img" aria-label={label}>
      <polygon points={`0,${SPARK_H} ${points} ${SPARK_W},${SPARK_H}`} />
      <polyline points={points} />
    </svg>
  );
}
