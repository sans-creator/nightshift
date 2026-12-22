"use client";

import { useState, type KeyboardEvent } from "react";
import type { TimelineChart } from "../lib/charts";
import { KINDS } from "../lib/timeline";
import { NumberedList } from "./NumberedList";
import { LegendShape, Shape } from "./Shape";

const WIDTH = 1000;
const X0 = 104;
const X1 = 984;
const TOP = 14;
const LANE_H = 34;
const AXIS_H = 30;

const xOf = (pct: number): number => X0 + (pct / 100) * (X1 - X0);
const yOf = (lane: number): number => TOP + lane * LANE_H + LANE_H / 2;

function edgeClass(pct: number): string {
  if (pct < 12) return " edge-left";
  return pct > 88 ? " edge-right" : "";
}

/** The night on one axis: a lane per agent, a shape per event, heartbeats as faint ticks. Arrow keys step through events. */
export function NightTimeline({ chart }: { chart: TimelineChart }) {
  const [active, setActive] = useState<number | undefined>(undefined);
  const height = TOP + chart.lanes.length * LANE_H + AXIS_H;
  const systemLane = chart.lanes.indexOf("system");
  const current = active === undefined ? undefined : chart.dots[active];
  const last = chart.dots.length - 1;

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const moves: Record<string, number | undefined> = {
      ArrowRight: Math.min(last, (active ?? -1) + 1),
      ArrowLeft: Math.max(0, (active ?? 1) - 1),
      Home: 0,
      End: last,
      Escape: undefined,
    };
    if (!(event.key in moves) || last < 0) return;
    event.preventDefault();
    setActive(moves[event.key]);
  };

  return (
    <div>
      <ul className="chart-legend" aria-label="Legend">
        {KINDS.map((entry) => <li key={entry.kind}><LegendShape kind={entry.kind} /> {entry.label}</li>)}
        <li><svg width="12" height="12" aria-hidden="true" focusable="false"><line className="hb" x1="6" x2="6" y1="1" y2="11" /></svg> Heartbeat</li>
        {chart.markers.length > 0 ? <li><svg width="12" height="12" aria-hidden="true" focusable="false"><line className="marker-line" x1="6" x2="6" y1="0" y2="12" /></svg> Crash / resume</li> : null}
      </ul>
      <div className="timeline-scroll">
        <div
          className="timeline-plot"
          role="group"
          tabIndex={0}
          aria-roledescription="timeline"
          aria-label={`Night timeline, ${chart.dots.length} events in ${chart.lanes.length} lanes. Use the left and right arrow keys to step through the events.`}
          onKeyDown={onKeyDown}
          onBlur={() => setActive(undefined)}
          onPointerLeave={() => setActive(undefined)}
        >
          <svg viewBox={`0 0 ${WIDTH} ${height}`} aria-hidden="true" focusable="false">
            <defs>
              <pattern id="hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
                <rect width="6" height="6" fill="rgba(251,191,36,0.05)" />
                <line x1="0" y1="0" x2="0" y2="6" stroke="rgba(251,191,36,0.22)" strokeWidth="2" />
              </pattern>
            </defs>
            {chart.ticks.map((tick) => (
              <g key={tick.label}>
                <line className="grid-line" x1={xOf(tick.x)} x2={xOf(tick.x)} y1={TOP} y2={height - AXIS_H} />
                <text className="axis-label" x={xOf(tick.x)} y={height - 10} textAnchor="middle">{tick.label}</text>
              </g>
            ))}
            {chart.lanes.map((lane, index) => (
              <g key={lane}>
                <line className="lane-line" x1={X0} x2={X1} y1={yOf(index)} y2={yOf(index)} />
                <text className="lane-label" x={8} y={yOf(index) + 4}>{lane}</text>
              </g>
            ))}
            {chart.bands.map((band) => (
              <g key={band.left}>
                <rect className="gap-band" x={xOf(band.left)} y={TOP} width={(band.width / 100) * (X1 - X0)} height={chart.lanes.length * LANE_H} />
                <text className="gap-label" x={xOf(band.left) + 4} y={TOP + 12}>{band.label}</text>
              </g>
            ))}
            {chart.heartbeats.map((x, index) => (
              <line key={`hb-${index}`} className="hb" x1={xOf(x)} x2={xOf(x)} y1={yOf(systemLane) - 7} y2={yOf(systemLane) + 7} />
            ))}
            {chart.markers.map((marker) => (
              <g key={`${marker.kind}-${marker.x}`}>
                <line className="marker-line" x1={xOf(marker.x)} x2={xOf(marker.x)} y1={TOP - 6} y2={height - AXIS_H} />
                <text className="marker-label" x={xOf(marker.x) + 4} y={TOP + 2}>{marker.label}</text>
              </g>
            ))}
            {chart.dots.map((dot) => (
              <g key={dot.id} onPointerEnter={() => setActive(dot.id)}>
                <Shape kind={dot.kind} cx={xOf(dot.x)} cy={yOf(dot.lane)} active={dot.id === active} />
                <circle className="hit" cx={xOf(dot.x)} cy={yOf(dot.lane)} r={9} />
              </g>
            ))}
          </svg>
          {current ? (
            <div className={`tooltip${edgeClass(current.x)}`} style={{ left: `${(xOf(current.x) / WIDTH) * 100}%`, top: `${(yOf(current.lane) / height) * 100}%` }}>
              <span className="t">{current.time}</span>
              <span className="muted">{current.laneName} · </span>
              {current.label}
            </div>
          ) : null}
        </div>
      </div>
      <p className="sr" aria-live="polite">{current ? `${current.time} UTC, ${current.laneName}: ${current.label}` : ""}</p>
      <p className="hint">Times in UTC. Hover a shape, or focus the chart and use ← → to step through events.</p>
      <details>
        <summary>All {chart.dots.length} events as a list</summary>
        <NumberedList
          className="event-list"
          items={chart.dots.map((dot) => ({ key: dot.id, node: <><span className="mono">{dot.time}</span> · {dot.laneName} · {dot.label}</> }))}
        />
      </details>
    </div>
  );
}
