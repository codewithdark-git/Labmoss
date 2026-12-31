// Dependency-free SVG metric charts: one per metric, with training and validation of the same metric together.
// The points come in the order they were logged; runFacts.ts splits them where training began again, so a
// restart is never sorted into one line. Hover or arrow keys read exact values; long series are downsampled
// (min/max per bucket) so extremes survive. Smoothing is chosen per chart, and settings are never smoothed.
// The scale helpers and chart chrome live in chart.tsx (shared with ResourceChart and Research).
import { useMemo, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { Pin, PinOff, Spline } from "lucide-react";
import type { MetricPoint, StepReset } from "../lib/api";
import {
  buildSeries, currentSegments, fmtStep, invalidText, panels, resetText, sameMetric, segmentMarks, stageMarks, togglePin,
  type Panel, type Part, type Point, type Series,
} from "../lib/runFacts";
import { isSetting, lowerIsBetter } from "../lib/sweep";
import { EmptyState, ErrorNote, IconButton, SectionHeader, cn } from "./ui";
import { AXIS_TEXT, CHART_PAD, CROSSHAIR, ChartTip, GRID_LINE, LINE_W, TipRow, downsample, fmtTick, niceStep, seriesColor, ticks, useWidth } from "./chart";

// The chart kit moved to chart.tsx; re-exported for old imports.
export { AXIS_TEXT, ChartTip, Legend, SERIES_COLORS, TipRow, downsample, niceStep, seriesColor, ticks, useWidth, type Pt } from "./chart";

/** Height of one metric chart's plot; loading skeletons reserve the same space. */
export const METRIC_CHART_H = 148;
const PINNED_H = 220;
const PAD = CHART_PAD;
const MAX_POINTS = 2000;
const SMOOTH_WEIGHT = 0.6;
/** The old switch for every chart at once; still the answer for charts without a choice of their own. */
const SMOOTH_ALL = "lf.metrics.smooth";
const SMOOTH_KEY = "lf.metrics.smooth.each";
const pinKey = (projectId: string) => `lf.metrics.pins.${projectId}`;

function stored<T>(key: string, fallback: T, ok: (v: unknown) => boolean): T {
  try { const v: unknown = JSON.parse(localStorage.getItem(key) ?? "null"); return ok(v) ? v as T : fallback; } catch { return fallback; }
}
const store = (key: string, v: unknown) => { try { localStorage.setItem(key, JSON.stringify(v)); } catch { /* per-viewer convenience only */ } };

export function fmtMetric(v: number): string {
  if (!Number.isFinite(v)) return String(v);
  const a = Math.abs(v);
  if (a === 0) return "0";
  if (a >= 1e6 || a < 1e-3) return v.toExponential(2);
  if (a >= 1000) return v.toLocaleString(undefined, { maximumFractionDigits: 0 });
  if (a >= 100) return v.toFixed(1);
  if (a >= 1) return v.toFixed(3).replace(/\.?0+$/, "");
  return v.toPrecision(3);
}

/** Stable, readable metric order: loss-like keys first, then the other results, then settings such as lr. */
export function metricOrder(a: string, b: string): number {
  const rank = (k: string) => (isSetting(k) ? 2 : /loss/i.test(k) ? 0 : 1);
  return rank(a) - rank(b) || a.localeCompare(b);
}

/** Debiased exponential moving average (the TensorBoard smoothing). */
function ema(ys: number[], w: number): number[] {
  const out: number[] = [];
  let acc = 0, n = 0;
  for (const y of ys) {
    acc = acc * w + (1 - w) * y;
    n++;
    out.push(acc / (1 - Math.pow(w, n)));
  }
  return out;
}

export interface MetricTarget { metric: string; value: number | null; direction?: "max" | "min" }
interface Mark { x: number; text: string }

/** What is drawn of one attempt: its points thinned out piece by piece, so the gaps stay. */
interface Drawn { points: Point[]; /** Indices in `points` where a new piece starts. */ starts: Set<number>; smooth: number[]; current: boolean; attempt: number }

function drawn(s: Series, cap: number): Drawn[] {
  const now = currentSegments(s.segments);
  const pieces = s.segments.reduce((n, g) => n + g.pieces.length, 0);
  const each = Math.max(24, Math.floor(cap / Math.max(1, pieces)));
  return s.segments.map((g, i) => {
    const points: Point[] = [], starts = new Set<number>();
    for (const p of g.pieces) { starts.add(points.length); points.push(...downsample(p, each)); }
    return { points, starts, smooth: ema(points.map((p) => p.y), SMOOTH_WEIGHT), current: now[i], attempt: i + 1 };
  });
}

/** Index of the point nearest to `x`; the points are in x order. */
function nearest(points: Point[], x: number): number {
  let lo = 0, hi = points.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (points[mid].x < x) lo = mid; else hi = mid;
  }
  return Math.abs(points[lo].x - x) <= Math.abs(points[hi].x - x) ? lo : hi;
}

// ---------- one chart ----------

function MetricPanel({ panel, height: H, smooth, onSmooth, pinned, onPin, stages, target }: {
  panel: Panel; height: number; smooth: boolean; onSmooth?: () => void; pinned: boolean; onPin?: () => void; stages: Mark[]; target: MetricTarget | null;
}) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const W = Math.max(160, width);
  const many = panel.series.length > 1;
  const setting = isSetting(panel.id);
  const goal = target?.value != null ? target.value : null;

  const lines = useMemo(() => panel.series.map((s) => ({ s, segments: drawn(s, MAX_POINTS / panel.series.length) })), [panel]);
  const marks = useMemo(() => segmentMarks(panel.series[0].segments), [panel]);
  const geom = useMemo(() => {
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const { segments } of lines) for (const g of segments) for (const p of g.points) {
      if (p.x < x0) x0 = p.x;
      if (p.x > x1) x1 = p.x;
      if (p.y < y0) y0 = p.y;
      if (p.y > y1) y1 = p.y;
    }
    if (x0 === Infinity) return null;
    if (goal != null) { y0 = Math.min(y0, goal); y1 = Math.max(y1, goal); }
    const only = x0 === x1 ? x0 : null;
    if (x0 === x1) { x0 -= 1; x1 += 1; }
    if (y0 === y1) { const d = Math.abs(y0) * 0.1 || 1; y0 -= d; y1 += d; }
    const ystep = niceStep(y0, y1, 4);
    // Snap the y domain out to tick boundaries so gridlines frame the data.
    if (ystep > 0) { y0 = Math.floor(y0 / ystep) * ystep; y1 = Math.ceil(y1 / ystep) * ystep; }
    const iw = W - PAD.l - PAD.r, ih = H - PAD.t - PAD.b;
    const sx = (x: number) => PAD.l + ((x - x0) / (x1 - x0)) * iw;
    const sy = (y: number) => PAD.t + (1 - (y - y0) / (y1 - y0)) * ih;
    const path = (g: Drawn, ys?: number[]) => g.points.map((p, i) => {
      const at = `${sx(p.x).toFixed(1)},${sy(ys ? ys[i] : p.y).toFixed(1)}`;
      // A value alone between two gaps is a dot (round line caps), not nothing.
      return g.starts.has(i) ? `M${at}h0` : `L${at}`;
    }).join("");
    return {
      x0, x1, iw, sx, sy, ystep,
      paths: lines.map(({ segments }) => segments.map((g) => ({ raw: path(g), smooth: path(g, g.smooth) }))),
      // One point: label just that x, not the padded domain around it.
      xt: only != null ? [only] : ticks(x0, x1, niceStep(x0, x1, Math.max(3, Math.floor(iw / 90)))).filter((t) => panel.series[0].usesStep || Number.isInteger(t)),
      yt: ticks(y0, y1, ystep),
    };
  }, [lines, goal, W, H, panel]);

  // Every x that has a value, for the arrow keys.
  const xs = useMemo(() => [...new Set(lines.flatMap((l) => l.segments.flatMap((g) => g.points.map((p) => p.x))))].sort((a, b) => a - b), [lines]);

  /** The points at the hovered x: of each metric the result's attempt first, then what earlier attempts had there. */
  const at = useMemo(() => {
    if (hover == null) return [];
    return lines.flatMap(({ s, segments }, i) => {
      if (!segments.length) return [];
      const near = segments.map((g) => { const k = nearest(g.points, hover); return { g, i, key: s.key, p: g.points[k], smooth: g.smooth[k] }; });
      const inside = near.filter(({ g }) => hover >= g.points[0].x && hover <= g.points[g.points.length - 1].x).reverse();
      const best = near.reduce((a, b) => (Math.abs(b.p.x - hover) <= Math.abs(a.p.x - hover) ? b : a));
      return (inside.length ? inside : [best]).slice(0, 3);
    });
  }, [hover, lines]);

  const onMove = (e: MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (!rect.width || !geom) return;
    const px = ((e.clientX - rect.left) / rect.width) * W;
    setHover(Math.min(geom.x1, Math.max(geom.x0, geom.x0 + ((px - PAD.l) / geom.iw) * (geom.x1 - geom.x0))));
  };
  const onKey = (e: KeyboardEvent<SVGSVGElement>) => {
    if (!xs.length) return;
    if (e.key === "Escape") { setHover(null); return; }
    const step = e.shiftKey ? Math.max(1, Math.round(xs.length / 20)) : 1;
    const i = hover == null ? null : xs.reduce((a, x, k) => (Math.abs(x - hover) < Math.abs(xs[a] - hover) ? k : a), 0);
    const next = e.key === "ArrowRight" ? (i == null ? 0 : i + step) : e.key === "ArrowLeft" ? (i == null ? xs.length - 1 : i - step)
      : e.key === "Home" ? 0 : e.key === "End" ? xs.length - 1 : null;
    if (next == null) return;
    e.preventDefault();
    setHover(xs[Math.min(xs.length - 1, Math.max(0, next))]);
  };

  const first = panel.series[0];
  const low = target?.direction ? target.direction === "min" : lowerIsBetter(first.key);
  const best = low ? first.min : first.max;
  const canSmooth = !setting && !!onSmooth && lines.some((l) => l.segments.some((g) => g.points.length > 2));
  const showSmooth = smooth && canSmooth;
  const hx = at.length && geom ? geom.sx(at[0].p.x) : 0;
  const invalid = panel.series.flatMap((s) => s.invalid);
  const names = panel.series.map((s) => s.key).join(" and ");
  const restarts = marks.filter((m) => m.kind === "restart");
  const shownStages = geom && !panel.series.some((s) => /(stage|phase)$/i.test(s.key)) ? stages.filter((m) => m.x > geom.x0 && m.x < geom.x1) : [];
  const halo = { paintOrder: "stroke", stroke: "var(--lf-bg)", strokeWidth: 3, strokeLinejoin: "round" } as const;

  return (
    <figure className="group m-0 min-w-0">
      <figcaption className="mb-2 flex min-h-6 items-center gap-2">
        <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-3">
          {panel.series.map((s, i) => (
            <span key={s.key} className="inline-flex min-w-0 items-baseline gap-1.5">
              {many && <span aria-hidden className="h-0.5 w-2.5 shrink-0 self-center rounded-full" style={{ background: seriesColor(i) }} />}
              <span className="min-w-0 truncate font-mono text-xs text-fg-muted" title={s.key}>{s.key}</span>
              <span className="tabular shrink-0 text-ui font-medium text-fg" title="Last value logged">{s.last != null ? fmtMetric(s.last) : "–"}</span>
            </span>
          ))}
        </span>
        {!many && !setting && best != null && best !== first.last && (
          <span className="tabular shrink-0 text-micro text-fg-subtle" title={low ? "Lowest value" : "Highest value"}>{low ? "min" : "max"} {fmtMetric(best)}</span>
        )}
        <span className="flex shrink-0 items-center">
          {canSmooth && (
            <IconButton size="sm" label={smooth ? `Smoothed. Show ${names} as logged` : `Smooth ${names}`} aria-pressed={smooth} active={smooth} onClick={onSmooth}><Spline /></IconButton>
          )}
          {onPin && (
            <IconButton size="sm" label={pinned ? `Unpin ${names}` : `Pin ${names}: show it large in every run of this project`} aria-pressed={pinned} active={pinned} tipAlign="end" onClick={onPin}>
              {pinned ? <PinOff /> : <Pin />}
            </IconButton>
          )}
        </span>
      </figcaption>
      <div ref={ref} data-perch="chart" className="relative">
        {!geom ? (
          <div className="flex items-center text-xs text-fg-subtle" style={{ height: H }}>
            {first.total ? "Every value is NaN or infinite" : "No data yet"}
          </div>
        ) : width === 0 ? (
          <div style={{ height: H }} />
        ) : (
          <svg
            width={W} height={H} viewBox={`0 0 ${W} ${H}`}
            onMouseMove={onMove} onMouseLeave={() => setHover(null)}
            onKeyDown={onKey} onBlur={() => setHover(null)}
            tabIndex={0}
            className="block cursor-crosshair select-none overflow-visible rounded-md focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--lf-ring)]"
            role="img"
            aria-label={[
              ...panel.series.map((s) => `${s.key}: ${s.total} point${s.total === 1 ? "" : "s"}, last ${s.last != null ? fmtMetric(s.last) : "none"}.`),
              ...restarts.map((m) => `${resetText(m)}.`), ...invalid.map((v) => `${invalidText(v)}.`),
              goal != null ? `Target ${fmtMetric(goal)}.` : "", "Use the arrow keys to read values.",
            ].filter(Boolean).join(" ")}
          >
            {geom.yt.map((t) => (
              <g key={`y${t}`}>
                <line x1={PAD.l} x2={W - PAD.r} y1={geom.sy(t)} y2={geom.sy(t)} {...GRID_LINE} />
                <text x={PAD.l - 8} y={geom.sy(t) + 3.5} textAnchor="end" {...AXIS_TEXT}>{fmtTick(t, geom.ystep)}</text>
              </g>
            ))}
            {geom.xt.map((t) => (
              <text key={`x${t}`} x={geom.sx(t)} y={H - 4} textAnchor={geom.sx(t) > W - PAD.r - 16 ? "end" : "middle"} {...AXIS_TEXT}>{fmtStep(t)}</text>
            ))}
            {shownStages.map((m) => (
              <line key={`s${m.x}`} x1={geom.sx(m.x)} x2={geom.sx(m.x)} y1={PAD.t} y2={H - PAD.b} {...CROSSHAIR}><title>{m.text}</title></line>
            ))}
            {goal != null && (
              <line x1={PAD.l} x2={W - PAD.r} y1={geom.sy(goal)} y2={geom.sy(goal)} stroke="var(--lf-good)" strokeWidth={1.25} strokeDasharray="5 4" />
            )}
            {/* Earlier attempts first and paler, so the line that leads to the result is on top. */}
            {lines.map(({ s, segments }, i) => segments.map((g, k) => (
              <g key={`${s.key}${k}`} fill="none" stroke={seriesColor(i)} strokeWidth={LINE_W} strokeLinejoin="round" strokeLinecap="round" opacity={g.current ? 1 : 0.5}>
                <path d={geom.paths[i][k].raw} strokeOpacity={showSmooth ? 0.25 : 1} className="transition-[stroke-opacity] duration-200 ease-out motion-reduce:transition-none" />
                {showSmooth && <path d={geom.paths[i][k].smooth} />}
                {g.points.length === 1 && <circle cx={geom.sx(g.points[0].x)} cy={geom.sy(g.points[0].y)} r={3} fill={seriesColor(i)} stroke="none" />}
              </g>
            )))}
            {/* Words over the lines, with a halo of the page colour so they stay readable. */}
            {shownStages.length <= 6 && shownStages.map((m) => (
              <text key={`t${m.x}`} x={geom.sx(m.x) + 4} y={H - PAD.b - 5} {...AXIS_TEXT} {...halo}>{m.text}</text>
            ))}
            {goal != null && (
              <text x={W - PAD.r - 2} y={geom.sy(goal) + (geom.sy(goal) < PAD.t + 14 ? 13 : -5)} textAnchor="end" {...AXIS_TEXT} fill="var(--lf-good)" {...halo}>Target {fmtMetric(goal)}</text>
            )}
            {marks.map((m, i) => {
              const x = geom.sx(m.x), right = x > W * 0.45;
              const last = m === (restarts[restarts.length - 1] ?? marks[marks.length - 1]);
              const text = m.kind === "restart" ? `Restarted at step ${fmtStep(m.to)} (was at ${fmtStep(m.from)})` : m.kind === "unclear" ? `Steps start again at ${fmtStep(m.to)} (were at ${fmtStep(m.from)})` : `Continued at step ${fmtStep(m.to)}`;
              const tone = m.kind === "restart" ? "var(--lf-warn)" : "var(--chatcn-border-strong)";
              return (
                <g key={`m${i}`}>
                  <line x1={x} x2={x} y1={PAD.t} y2={H - PAD.b} stroke={tone} strokeWidth={1} strokeDasharray="3 3"><title>{text}</title></line>
                  {/* Only the latest restart is spelled out (the line under the chart counts the others), and a join only where there is room. */}
                  {last && !setting && (m.kind === "restart" || H > METRIC_CHART_H) && <text x={right ? x - 5 : x + 5} y={PAD.t + 9} textAnchor={right ? "end" : "start"} {...AXIS_TEXT} fill={m.kind === "restart" ? "var(--lf-warn)" : AXIS_TEXT.fill} {...halo}>{text}</text>}
                </g>
              );
            })}
            {at.length > 0 && (
              <g pointerEvents="none">
                <line x1={hx} x2={hx} y1={PAD.t} y2={H - PAD.b} {...CROSSHAIR} />
                {at.map((a, i) => <circle key={i} cx={geom.sx(a.p.x)} cy={geom.sy(showSmooth ? a.smooth : a.p.y)} r={3.5} fill={seriesColor(a.i)} opacity={a.g.current ? 1 : 0.5} stroke="var(--chatcn-card)" strokeWidth={2} />)}
              </g>
            )}
          </svg>
        )}
        {at.length > 0 && geom && width > 0 && (
          <ChartTip x={hx} width={W}>
            <div className="text-chatcn-fg-subtle">{first.usesStep ? "Step" : "Point"} {fmtStep(at[0].p.step)}</div>
            {at.map((a, i) => (
              <TipRow
                key={i} color={seriesColor(a.i)}
                label={[many ? a.key : null, a.g.current ? null : `attempt ${a.g.attempt}`, showSmooth ? "smoothed" : null].filter(Boolean).join(", ") || undefined}
                value={showSmooth ? `${fmtMetric(a.smooth)} (${fmtMetric(a.p.y)})` : fmtMetric(a.p.y)}
              />
            ))}
          </ChartTip>
        )}
      </div>
      {(invalid.length > 0 || restarts.length > 1 || first.phases > 0) && (
        <div className="tabular mt-2 space-y-0.5 text-micro leading-4 text-fg-subtle">
          {restarts.length > 1 && <p className="text-warn">Restarted {restarts.length} times. Paler lines are earlier attempts.</p>}
          {invalid.slice(0, 2).map((v, i) => <p key={i} className="text-warn">{many ? `${v.key}: ${invalidText(v)}` : invalidText(v)}</p>)}
          {invalid.length > 2 && <p className="text-warn">{invalid.length - 2} more stretches of invalid values</p>}
          {first.phases > 0 && <p>The script counts steps from the start in each of {first.phases + 1} parts; the line goes on across them.</p>}
        </div>
      )}
    </figure>
  );
}

const NO_STAGES: Mark[] = [];
const isStrings = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === "string");

/**
 * The metric charts of a run. With `title`, they get their own section header (`actions` go in it). `resets` are
 * the ones Labmoss found (run.facts), which tell a restart from a new epoch. `parts` draws several runs that each
 * go on from the one before. `projectId` lets charts be pinned; `target` draws the project's goal. `error` (a
 * failed read) replaces the empty state, or sits above charts that are already drawn.
 */
export default function MetricChart({
  points, resets, parts, title, titleId, error, projectId, target, actions,
}: {
  points: MetricPoint[]; resets?: StepReset[]; parts?: Part[]; title?: ReactNode; titleId?: string; error?: string | null;
  projectId?: string; target?: MetricTarget | null; actions?: ReactNode;
}) {
  const series = useMemo(
    () => buildSeries(parts ?? [{ points: points ?? [], resets }]).sort((a, b) => metricOrder(a.key, b.key)),
    [points, resets, parts],
  );
  const all = useMemo(() => panels(series, isSetting), [series]);
  const stages = useMemo(() => { const m = stageMarks(series); return m.length > 24 ? NO_STAGES : m; }, [series]);
  const [smooth, setSmooth] = useState(() => stored<Record<string, boolean>>(SMOOTH_KEY, {}, (v) => !!v && typeof v === "object" && !Array.isArray(v)));
  const [smoothAll] = useState(() => stored<unknown>(SMOOTH_ALL, 0, () => true) === 1);
  const [pins, setPins] = useState(() => (projectId ? stored<string[]>(pinKey(projectId), [], isStrings) : []));

  const isPinned = (p: Panel) => p.series.some((s) => pins.includes(s.key));
  const pinned = all.filter(isPinned);
  const rest = all.filter((p) => !isPinned(p));
  const chart = (p: Panel, big: boolean) => {
    const on = smooth[p.id] ?? smoothAll;
    return (
      <MetricPanel
        key={p.id} panel={p} height={big ? PINNED_H : METRIC_CHART_H} stages={stages} pinned={big}
        smooth={on} onSmooth={() => { const next = { ...smooth, [p.id]: !on }; setSmooth(next); store(SMOOTH_KEY, next); }}
        onPin={projectId ? () => { const next = togglePin(pins, p.series.map((s) => s.key)); setPins(next); store(pinKey(projectId), next); } : undefined}
        target={target && p.series.some((s) => sameMetric(s.key, target.metric)) ? target : null}
      />
    );
  };

  return (
    <div>
      {title != null ? <SectionHeader id={titleId} title={title} actions={actions} /> : actions && <div className="mb-2 flex min-h-8 items-center justify-end">{actions}</div>}
      {error && series.length > 0 && <div className="mb-3"><ErrorNote error={error} /></div>}
      {error && !series.length ? (
        <ErrorNote error={error} />
      ) : !series.length ? (
        <EmptyState align="start" title="No metrics yet">
          Print lines like{" "}
          <code className="rounded-md bg-surface-2 px-1.5 py-0.5 font-mono text-micro text-fg">{'::lf:: {"step": 10, "loss": 1.23}'}</code>{" "}
          from your script to chart them here.
        </EmptyState>
      ) : (
        <>
          {pinned.length > 0 && (
            <div className={cn("grid gap-x-8 gap-y-6", rest.length > 0 && "mb-8")} style={{ gridTemplateColumns: "repeat(auto-fit, minmax(min(400px, 100%), 1fr))" }}>
              {pinned.map((p) => chart(p, true))}
            </div>
          )}
          <div className="grid gap-x-8 gap-y-6" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(min(260px, 100%), 1fr))" }}>
            {rest.map((p) => chart(p, false))}
          </div>
        </>
      )}
    </div>
  );
}
