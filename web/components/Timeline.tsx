import { LANES, clock, groupByLane, nightBounds, positionPct } from "../lib/format";
import type { Summary } from "../../src/agents/summary";

export function Timeline({ summary }: { summary: Summary }) {
  const { start, end } = nightBounds(summary);
  const lanes = groupByLane(summary.timeline);
  return (
    <div className="timeline" role="group" aria-label="Timeline of the night">
      {summary.markers.map((marker) => (
        <div
          key={`${marker.kind}-${marker.ts}`}
          className={`marker ${marker.kind}`}
          style={{ left: `${positionPct(marker.ts, start, end)}%` }}
          title={marker.label}
        >
          <span>{marker.label}</span>
        </div>
      ))}
      {LANES.map((lane) => (
        <div className="lane" key={lane}>
          <h3>{lane}</h3>
          <ul>
            {lanes[lane].map((event, index) => (
              <li key={`${event.ts}-${index}`} style={{ left: `${positionPct(event.ts, start, end)}%` }}>
                <button type="button" className="dot" aria-label={`${clock(event.ts)} ${event.label}`}>
                  <span className="tip" role="tooltip">{clock(event.ts)} {event.label}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}
