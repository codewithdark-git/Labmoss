// How far the goal is, and how the results got there.
import { fmtMetric } from "../../lib/status";
import type { GoalProgress, ResultPoint } from "../../lib/jobs";
import { cn } from "../ui";

export function GoalBar({ p, metric, compact, className }: { p: GoalProgress; metric: string; /** One small line, for a list. */ compact?: boolean; className?: string }) {
  const pct = p.part == null ? 0 : Math.round(p.part * 100);
  return (
    <div className={cn("min-w-0", className)}>
      <div className="tabular flex items-baseline gap-1.5 text-xs">
        <span className={cn("text-fg", compact ? "font-medium" : "text-title font-semibold")}>{p.best != null ? fmtMetric(p.best) : "–"}</span>
        <span className="min-w-0 truncate text-fg-subtle">{metric}</span>
        <span className="flex-1" />
        {p.target != null && <span className={cn("shrink-0", p.reached ? "text-good" : "text-fg-muted")}>{p.reached ? "Goal reached" : `Goal ${fmtMetric(p.target)}`}</span>}
      </div>
      {p.target != null && (
        <div role="progressbar" aria-label={`${metric}: way to the goal`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={p.part == null ? undefined : pct} className="mt-1.5 h-1 overflow-hidden rounded-full bg-surface-3">
          <div className={cn("h-full origin-left rounded-full transition-transform duration-500 ease-out", p.reached ? "bg-good" : "bg-accent")} style={{ transform: `scaleX(${p.part ?? 0})` }} />
        </div>
      )}
    </div>
  );
}

const W = 320, H = 92, PAD = 8;
/** Each experiment as a dot, the best so far as a line, the goal as a dashed line. */
export function ResultsChart({ points, target, metric, onOpen }: { points: ResultPoint[]; target?: number | null; metric: string; onOpen?: (id: string) => void }) {
  const values = points.flatMap((p) => (p.value != null && (p.kept || points.length < 3) ? [p.value] : [])).concat(target != null ? [target] : []);
  if (points.filter((p) => p.value != null).length < 1 || !values.length) return null;
  const lo = Math.min(...values), hi = Math.max(...values), span = hi - lo || Math.abs(hi) || 1;
  const x = (i: number) => (points.length === 1 ? W / 2 : PAD + (i / (points.length - 1)) * (W - 2 * PAD));
  const y = (v: number) => Math.min(H - 3, Math.max(3, H - PAD - ((v - lo) / span) * (H - 2 * PAD)));
  const line = points.map((p, i) => (p.best == null ? null : { x: x(i), y: y(p.best) })).filter((p) => p !== null);
  const path = line.map((p, i) => (i ? `H${p.x.toFixed(1)}V${p.y.toFixed(1)}` : `M${p.x.toFixed(1)} ${p.y.toFixed(1)}`)).join("");
  const last = points[points.length - 1]?.best;
  return (
    <svg data-perch="chart" viewBox={`0 0 ${W} ${H}`} className="block w-full" role="img" aria-label={`${points.length} experiments. Best ${metric} ${last != null ? fmtMetric(last) : "not measured"}${target != null ? `, goal ${fmtMetric(target)}` : ""}.`}>
      {target != null && <path d={`M0 ${y(target)}H${W}`} className="stroke-fg-subtle" strokeDasharray="3 4" strokeWidth="1" />}
      <path d={path} fill="none" className="stroke-accent" strokeWidth="2" strokeLinejoin="round" />
      {points.map((p, i) => (
        <g key={p.id} onClick={onOpen ? () => onOpen(p.id) : undefined} className={onOpen && "cursor-pointer"}>
          <title>{`${p.name}: ${p.value != null ? fmtMetric(p.value) : "no result"}`}</title>
          <circle cx={x(i)} cy={p.value != null ? y(p.value) : H - PAD} r="9" fill="transparent" />
          {p.value == null
            ? <path d={`M${x(i) - 3} ${H - PAD - 3}l6 6m0 -6l-6 6`} className="stroke-danger" strokeWidth="1.6" strokeLinecap="round" />
            : <circle cx={x(i)} cy={y(p.value)} r="3.5" className={p.kept ? "fill-accent" : "fill-bg stroke-fg-subtle"} strokeWidth="1.5" />}
        </g>
      ))}
    </svg>
  );
}
