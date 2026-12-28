// Dependency-free SVG metric charts: one small multiple per metric key.
// The scale helpers and chart chrome live in chart.tsx (shared with ResourceChart and Research).
// Hover or arrow keys read exact step/value; long series are downsampled (min/max per bucket)
// so extremes survive; an optional EMA smoothing line sits over the faint raw line.
import { lowerIsBetter } from "../lib/sweep";
import { useMemo, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import type { MetricPoint } from "../lib/api";
import { EmptyState, ErrorNote, SectionHeader, Toggle } from "./ui";
import { AXIS_TEXT, CHART_PAD, CROSSHAIR, ChartTip, GRID_LINE, LINE_W, SERIES_COLORS, TipRow, downsample, fmtTick, niceStep, ticks, useWidth, type Pt } from "./chart";

// The chart kit moved to chart.tsx; re-exported for old imports.
export { AXIS_TEXT, ChartTip, Legend, SERIES_COLORS, TipRow, downsample, niceStep, seriesColor, ticks, useWidth, type Pt } from "./chart";

interface Series {
  key: string;
  /** Finite points, sorted by x, downsampled to at most MAX_POINTS. */
  points: Pt[];
  total: number;
  nonFinite: number;
  last: number | null;
  min: number | null;
  max: number | null;
  usesStep: boolean;
}

/** Height of one metric chart's plot; loading skeletons reserve the same space. */
export const METRIC_CHART_H = 148;
const H = METRIC_CHART_H;
const PAD = CHART_PAD;
const MAX_POINTS = 2000;
const SMOOTH_WEIGHT = 0.6;
const SMOOTH_KEY = "lf.metrics.smooth";
/** chatcn's first series colour, so these charts match the chatcn ones elsewhere. */
const LINE = SERIES_COLORS[0];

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

/** Stable, readable metric order: loss-like keys first, then alphabetical. */
export function metricOrder(a: string, b: string): number {
  return (/loss/i.test(a) ? 0 : 1) - (/loss/i.test(b) ? 0 : 1) || a.localeCompare(b);
}

/** Debiased exponential moving average (the TensorBoard smoothing). */
function ema(pts: Pt[], w: number): number[] {
  const out: number[] = [];
  let acc = 0, n = 0;
  for (const p of pts) {
    acc = acc * w + (1 - w) * p.y;
    n++;
    out.push(acc / (1 - Math.pow(w, n)));
  }
  return out;
}

function buildSeries(points: MetricPoint[]): Series[] {
  const by = new Map<string, MetricPoint[]>();
  for (const p of points) {
    if (!p || typeof p.key !== "string" || p.key === "step") continue;
    const arr = by.get(p.key);
    if (arr) arr.push(p); else by.set(p.key, [p]);
  }
  const out: Series[] = [];
  for (const [key, arr] of by) {
    // Use step as x when it is meaningful (finite and not all identical); otherwise the index.
    const usesStep = arr.every((p) => Number.isFinite(p.step)) && new Set(arr.map((p) => p.step)).size > 1;
    const all: Pt[] = arr.map((p, i) => ({ x: usesStep ? p.step : i, y: typeof p.value === "number" ? p.value : NaN }));
    if (usesStep) all.sort((a, b) => a.x - b.x);
    const finite = all.filter((p) => Number.isFinite(p.y));
    let min: number | null = null, max: number | null = null;
    for (const p of finite) {
      if (min == null || p.y < min) min = p.y;
      if (max == null || p.y > max) max = p.y;
    }
    out.push({
      key, total: all.length, nonFinite: all.length - finite.length,
      points: downsample(finite, MAX_POINTS),
      last: finite.length ? finite[finite.length - 1].y : null,
      min, max, usesStep,
    });
  }
  return out.sort((a, b) => metricOrder(a.key, b.key));
}

// ---------- one small multiple ----------

function SmallChart({ s, smooth }: { s: Series; smooth: boolean }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const W = Math.max(160, width);
  const pts = s.points;
  const lossLike = lowerIsBetter(s.key);

  const geom = useMemo(() => {
    if (!pts.length) return null;
    let x0 = pts[0].x, x1 = pts[pts.length - 1].x, y0 = s.min ?? 0, y1 = s.max ?? 0;
    if (x0 === x1) { x0 -= 1; x1 += 1; }
    if (y0 === y1) { const d = Math.abs(y0) * 0.1 || 1; y0 -= d; y1 += d; }
    const ystep = niceStep(y0, y1, 4);
    // Snap the y domain out to tick boundaries so gridlines frame the data.
    if (ystep > 0) { y0 = Math.floor(y0 / ystep) * ystep; y1 = Math.ceil(y1 / ystep) * ystep; }
    const iw = W - PAD.l - PAD.r, ih = H - PAD.t - PAD.b;
    const sx = (x: number) => PAD.l + ((x - x0) / (x1 - x0)) * iw;
    const sy = (y: number) => PAD.t + (1 - (y - y0) / (y1 - y0)) * ih;
    const path = (ys: number[]) => ys.map((y, i) => `${i ? "L" : "M"}${sx(pts[i].x).toFixed(1)},${sy(y).toFixed(1)}`).join("");
    const smoothed = pts.length > 2 ? ema(pts, SMOOTH_WEIGHT) : null;
    return {
      sx, sy,
      raw: path(pts.map((p) => p.y)),
      smoothed, smoothPath: smoothed ? path(smoothed) : "",
      // One point: label just that x, not the padded -1..1 domain around it.
      xt: pts.length === 1 ? [pts[0].x] : ticks(x0, x1, niceStep(x0, x1, Math.max(2, Math.floor(iw / 90)))).filter((t) => (s.usesStep ? true : Number.isInteger(t))),
      yt: ticks(y0, y1, ystep), ystep,
    };
  }, [pts, s.min, s.max, s.usesStep, W]);

  const nearest = (px: number) => {
    if (!geom) return null;
    // Points are sorted by x: binary search on screen x.
    let lo = 0, hi = pts.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (geom.sx(pts[mid].x) < px) lo = mid; else hi = mid;
    }
    return Math.abs(geom.sx(pts[lo].x) - px) <= Math.abs(geom.sx(pts[hi].x) - px) ? lo : hi;
  };

  const onMove = (e: MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (!rect.width) return;
    setHover(nearest(((e.clientX - rect.left) / rect.width) * W));
  };

  const onKey = (e: KeyboardEvent<SVGSVGElement>) => {
    if (!pts.length) return;
    const step = e.shiftKey ? Math.max(1, Math.round(pts.length / 20)) : 1;
    let next: number | null = null;
    if (e.key === "ArrowRight") next = Math.min(pts.length - 1, (hover ?? -1) + step);
    else if (e.key === "ArrowLeft") next = Math.max(0, (hover ?? pts.length) - step);
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = pts.length - 1;
    else if (e.key === "Escape") { setHover(null); return; }
    if (next != null) { e.preventDefault(); setHover(next); }
  };

  // A live series can shrink under a still pointer; drop a stale index.
  const hi = hover != null && hover >= 0 && hover < pts.length ? hover : null;
  const hp = hi != null ? pts[hi] : null;
  const hs = hi != null && smooth && geom?.smoothed ? geom.smoothed[hi] : null;
  const best = lossLike ? s.min : s.max;
  const hx = hp && geom ? geom.sx(hp.x) : 0;
  const showSmooth = smooth && !!geom?.smoothed;

  return (
    <figure className="m-0 min-w-0">
      <figcaption className="mb-2 flex items-baseline gap-2">
        <span className="min-w-0 flex-1 truncate font-mono text-xs text-fg-muted" title={s.key}>{s.key}</span>
        {best != null && s.points.length > 1 && (
          <span className="tabular shrink-0 text-[11px] text-fg-subtle" title={lossLike ? "Lowest value" : "Highest value"}>
            {lossLike ? "min" : "max"} {fmtMetric(best)}
          </span>
        )}
        <span className="tabular shrink-0 text-[13px] font-medium text-fg" title="Latest value">
          {s.last != null ? fmtMetric(s.last) : "–"}
        </span>
      </figcaption>
      <div ref={ref} className="relative">
        {!geom ? (
          <div className="flex items-center text-xs text-fg-subtle" style={{ height: H }}>
            {s.total ? "Every value is NaN or infinite" : "No data yet"}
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
            aria-label={`${s.key}: ${s.total} point${s.total === 1 ? "" : "s"}, latest ${s.last != null ? fmtMetric(s.last) : "none"}. Use the arrow keys to read values.`}
          >
            {geom.yt.map((t) => (
              <g key={`y${t}`}>
                <line x1={PAD.l} x2={W - PAD.r} y1={geom.sy(t)} y2={geom.sy(t)} {...GRID_LINE} />
                <text x={PAD.l - 8} y={geom.sy(t) + 3.5} textAnchor="end" {...AXIS_TEXT}>{fmtTick(t, geom.ystep)}</text>
              </g>
            ))}
            {geom.xt.map((t) => (
              <text key={`x${t}`} x={geom.sx(t)} y={H - 4} textAnchor={geom.sx(t) > W - PAD.r - 16 ? "end" : "middle"} {...AXIS_TEXT}>{fmtMetric(t)}</text>
            ))}
            <path
              d={geom.raw} fill="none" stroke={LINE}
              strokeOpacity={showSmooth ? 0.25 : 1}
              strokeWidth={LINE_W} strokeLinejoin="round" strokeLinecap="round"
              className="transition-[stroke-opacity] duration-200 ease-out motion-reduce:transition-none"
            />
            {showSmooth && (
              <path d={geom.smoothPath} fill="none" stroke={LINE} strokeWidth={LINE_W} strokeLinejoin="round" strokeLinecap="round" />
            )}
            {pts.length === 1 && <circle cx={geom.sx(pts[0].x)} cy={geom.sy(pts[0].y)} r={3} fill={LINE} />}
            {hp && (
              <g pointerEvents="none">
                <line x1={hx} x2={hx} y1={PAD.t} y2={H - PAD.b} {...CROSSHAIR} />
                <circle cx={hx} cy={geom.sy(hs ?? hp.y)} r={3.5} fill={LINE} stroke="var(--chatcn-card)" strokeWidth={2} />
              </g>
            )}
          </svg>
        )}
        {hp && geom && width > 0 && (
          <ChartTip x={hx} width={W}>
            <div className="text-chatcn-fg-subtle">{s.usesStep ? "Step" : "Point"} {fmtMetric(hp.x)}</div>
            {hs != null ? (
              <>
                <TipRow color={LINE} label="Smoothed" value={fmtMetric(hs)} />
                <TipRow color="transparent" label="Raw" value={fmtMetric(hp.y)} />
              </>
            ) : (
              <TipRow color={LINE} value={fmtMetric(hp.y)} />
            )}
          </ChartTip>
        )}
      </div>
      {(s.nonFinite > 0 || s.total > s.points.length + s.nonFinite) && (
        <div className="tabular mt-2 flex flex-wrap gap-x-3 text-[11px] leading-4 text-fg-subtle">
          {s.nonFinite > 0 && <span className="text-warn">{s.nonFinite} NaN or infinite value{s.nonFinite > 1 ? "s" : ""} skipped</span>}
          {s.total > s.points.length + s.nonFinite && <span>{s.points.length.toLocaleString()} of {(s.total - s.nonFinite).toLocaleString()} points drawn</span>}
        </div>
      )}
    </figure>
  );
}

function readSmooth() {
  try { return localStorage.getItem(SMOOTH_KEY) === "1"; } catch { return false; }
}

/**
 * Metric small multiples. With `title`, it renders its own section header and puts the
 * smoothing switch in it; without, the switch sits right-aligned above the charts. `titleId` goes on
 * the heading (for aria-labelledby). `error` (a failed read) replaces the empty state, or sits above
 * charts that are already drawn.
 */
export default function MetricChart({
  points, title, titleId, error,
}: { points: MetricPoint[]; title?: ReactNode; titleId?: string; error?: string | null }) {
  const series = useMemo(() => buildSeries(points ?? []), [points]);
  const [smooth, setSmooth] = useState(readSmooth);
  const changeSmooth = (v: boolean) => {
    setSmooth(v);
    try { localStorage.setItem(SMOOTH_KEY, v ? "1" : "0"); } catch { /* per-viewer convenience only */ }
  };
  const canSmooth = series.some((s) => s.points.length > 2);
  const toggle = canSmooth ? (
    <label className="flex cursor-pointer select-none items-center gap-2 text-xs text-fg-muted">
      Smoothing <Toggle checked={smooth} onChange={changeSmooth} label="Smooth metric lines" />
    </label>
  ) : null;

  return (
    <div>
      {title != null ? (
        <SectionHeader id={titleId} title={title} actions={toggle} />
      ) : toggle && <div className="mb-2 flex min-h-8 items-center justify-end">{toggle}</div>}
      {error && series.length > 0 && <div className="mb-3"><ErrorNote error={error} /></div>}
      {error && !series.length ? (
        <ErrorNote error={error} />
      ) : !series.length ? (
        <EmptyState align="start" title="No metrics yet">
          Print lines like{" "}
          <code className="rounded-md bg-surface-2 px-1.5 py-0.5 font-mono text-[11px] text-fg">{'::lf:: {"step": 10, "loss": 1.23}'}</code>{" "}
          from your script to chart them here.
        </EmptyState>
      ) : (
        <div className="grid gap-x-8 gap-y-6" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(260px, 1fr))" }}>
          {series.map((s) => <SmallChart key={s.key} s={s} smooth={smooth && canSmooth} />)}
        </div>
      )}
    </div>
  );
}
