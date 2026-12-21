import type { Kind } from "../lib/timeline";

/** One shape per kind, so the timeline never relies on colour alone. */
export function Shape({ kind, cx, cy, r = 5, active = false }: { kind: Kind; cx: number; cy: number; r?: number; active?: boolean }) {
  const className = `shape k-${kind}${active ? " active" : ""}`;
  switch (kind) {
    case "pr":
      return <polygon className={className} points={`${cx},${cy - r} ${cx + r},${cy + r * 0.8} ${cx - r},${cy + r * 0.8}`} />;
    case "tirion":
      return <polygon className={className} points={`${cx},${cy - r} ${cx + r},${cy} ${cx},${cy + r} ${cx - r},${cy}`} />;
    case "sonar":
      return <rect className={className} x={cx - r * 0.8} y={cy - r * 0.8} width={r * 1.6} height={r * 1.6} rx={1} />;
    case "failure":
      return <path className={className} strokeWidth={active ? 3 : 2.2} strokeLinecap="round" d={`M${cx - r * 0.8} ${cy - r * 0.8}L${cx + r * 0.8} ${cy + r * 0.8}M${cx + r * 0.8} ${cy - r * 0.8}L${cx - r * 0.8} ${cy + r * 0.8}`} />;
    case "skip":
      return <rect className={className} x={cx - r} y={cy - 1.2} width={r * 2} height={2.4} rx={1} />;
    default:
      return <circle className={className} cx={cx} cy={cy} r={r * 0.75} />;
  }
}

export function LegendShape({ kind }: { kind: Kind }) {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true" focusable="false">
      <Shape kind={kind} cx={6} cy={6} r={4.5} />
    </svg>
  );
}
