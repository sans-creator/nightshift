import { LANES, clock, groupByLane, nightBounds, type Summary } from "../lib/format";
import { KINDS, laneDots, layoutTimeline, markerLabel, tipSide } from "../lib/timeline";

export function Timeline({ summary }: { summary: Summary }) {
  const { start, end } = nightBounds(summary);
  const layout = layoutTimeline(start, end, summary.markers);
  const lanes = groupByLane(summary.timeline);
  const resumes = summary.markers.filter((marker) => marker.kind !== "gap");
  return (
    <div>
      <ul className="legend" aria-label="Legend">
        {KINDS.map((entry) => <li key={entry.kind}><span className={`dot-shape k-${entry.kind}`} aria-hidden="true">{entry.shape}</span> {entry.label}</li>)}
      </ul>
      <div className="timeline" role="group" aria-label="Timeline of the night">
        <div className="plot">
          {layout.bands.map((band) => (
            <div key={band.left} className="band" style={{ left: `${band.left}%`, width: `${band.width}%` }}><span>⌇ {band.label}</span></div>
          ))}
          {resumes.map((marker) => (
            <div key={`${marker.kind}-${marker.ts}`} className="marker" style={{ left: `${layout.position(marker.ts)}%` }}><span>{markerLabel(marker)}</span></div>
          ))}
          {LANES.map((lane) => (
            <div className="lane" key={lane}>
              <h3>{lane}</h3>
              {laneDots(lanes[lane], layout).map(({ event, pct, kind }, index) => (
                <button key={`${event.ts}-${index}`} type="button" className={`dot k-${kind}`} style={{ left: `${pct}%` }} aria-label={`${clock(event.ts)} ${event.label}`}>
                  <span aria-hidden="true">{KINDS.find((entry) => entry.kind === kind)?.shape}</span>
                  <span className={`tip ${tipSide(pct)}`} role="tooltip">{clock(event.ts)} {event.label}</span>
                </button>
              ))}
            </div>
          ))}
          <div className="axis" aria-hidden="true">
            {layout.ticks.map((tick) => <span key={tick.label} style={{ left: `${tick.pct}%` }}>{tick.label}</span>)}
          </div>
        </div>
      </div>
    </div>
  );
}
