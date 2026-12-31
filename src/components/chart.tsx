// Chart kit shared by every SVG chart (metrics, resources, research): scale helpers, the hover
// read-out, the legend, axis text props and the series colours. Dependency-free. Its look follows
// chatcn's Chart (components/ui/chatcn/chart.tsx) so the hand-drawn charts and the chatcn ones read
// as one system: chatcn's series palette, 1.75 px lines, quiet dashed gridlines, 11 px subtle axis
// figures and the same floating tooltip card.
import { useEffect, useRef, useState, type ReactNode } from "react";

export interface Pt { x: number; y: number }

/** "Nice" tick step (1, 2, 5 × 10^n) for about `count` intervals over [lo, hi]. */
export function niceStep(lo: number, hi: number, count: number) {
  const raw = (hi - lo) / Math.max(1, count);
  if (!(raw > 0) || !Number.isFinite(raw)) return 0;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const norm = raw / mag;
  return (norm > 5 ? 10 : norm > 2 ? 5 : norm > 1 ? 2 : 1) * mag;
}

export function ticks(lo: number, hi: number, step: number): number[] {
  if (!(step > 0)) return [lo];
  const out: number[] = [];
  for (let v = Math.ceil(lo / step - 1e-9) * step; v <= hi + step * 1e-9; v += step) {
    out.push(Math.abs(v) < step * 1e-9 ? 0 : Number(v.toPrecision(12)));
    if (out.length > 12) break;
  }
  return out;
}

/** Plot padding shared by the metric and research charts so their gridlines line up. */
export const CHART_PAD = { l: 48, r: 4, t: 10, b: 22 } as const;

/** Axis tick label: one decimal count per axis, taken from the tick step (0.95 not 0.950 next to 1). */
export function fmtTick(v: number, step: number): string {
  if (!Number.isFinite(v)) return String(v);
  const a = Math.abs(v);
  if (a !== 0 && (a >= 1e6 || a < 1e-4)) return v.toExponential(1);
  const dec = step > 0 ? Math.min(6, Math.max(0, -Math.floor(Math.log10(step) + 1e-9))) : 2;
  return a >= 1000 && dec === 0 ? v.toLocaleString(undefined, { maximumFractionDigits: 0 }) : v.toFixed(dec);
}

/** Keep the first/last point and the min and max of each bucket, in x order. */
export function downsample<T extends Pt>(pts: T[], max: number): T[] {
  if (pts.length <= max) return pts;
  const buckets = Math.max(1, Math.floor((max - 2) / 2));
  const size = (pts.length - 2) / buckets;
  const out: T[] = [pts[0]];
  for (let b = 0; b < buckets; b++) {
    const start = 1 + Math.floor(b * size);
    const end = Math.min(pts.length - 1, 1 + Math.floor((b + 1) * size));
    if (end <= start) continue;
    let lo = start, hi = start;
    for (let i = start; i < end; i++) {
      if (pts[i].y < pts[lo].y) lo = i;
      if (pts[i].y > pts[hi].y) hi = i;
    }
    if (lo === hi) out.push(pts[lo]);
    else if (lo < hi) out.push(pts[lo], pts[hi]);
    else out.push(pts[hi], pts[lo]);
  }
  out.push(pts[pts.length - 1]);
  return out;
}

export function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [w, setW] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver((e) => setW(Math.floor(e[0].contentRect.width)));
    ro.observe(el);
    setW(Math.floor(el.getBoundingClientRect().width));
    return () => ro.disconnect();
  }, []);
  return [ref, w] as const;
}

// ---------- chart chrome ----------

/** Series colours: chatcn's chart palette, picked to stay apart for the common colour blindness types. */
export const SERIES_COLORS = [
  "var(--chatcn-chart-1)", "var(--chatcn-chart-2)", "var(--chatcn-chart-3)",
  "var(--chatcn-chart-4)", "var(--chatcn-chart-5)", "var(--chatcn-chart-6)",
] as const;
export const seriesColor = (i: number) => SERIES_COLORS[i % SERIES_COLORS.length];

/** Axis label props: 11px, subtle, tabular figures. */
export const AXIS_TEXT = { fontSize: 11, fill: "var(--chatcn-fg-subtle)", style: { fontVariantNumeric: "tabular-nums" } } as const;

/** Data line weight, as in chatcn's Chart. */
export const LINE_W = 1.75;

/** Gridline props: a quiet dashed hairline, as in chatcn's Chart. */
export const GRID_LINE = { stroke: "var(--chatcn-border)", strokeWidth: 1, strokeDasharray: "2 4", shapeRendering: "crispEdges" } as const;

/** Crosshair props for the hovered x. */
export const CROSSHAIR = { stroke: "var(--chatcn-border-strong)", strokeWidth: 1, shapeRendering: "crispEdges" } as const;

/** Small legend: a dot and a label per series. */
export function Legend({ items }: { items: { label: string; color: string }[] }) {
  return (
    <span className="flex shrink-0 items-center gap-3 text-micro text-fg-subtle" aria-hidden>
      {items.map((it) => (
        <span key={it.label} className="inline-flex items-center gap-1.5">
          <span className="size-1.5 rounded-full" style={{ background: it.color }} />
          {it.label}
        </span>
      ))}
    </span>
  );
}

/** Hover read-out next to the crosshair: flips to the left of it past the middle of the chart. */
export function ChartTip({ x, width, children }: { x: number; width: number; children: ReactNode }) {
  return (
    <div
      role="status"
      className="tabular pointer-events-none absolute top-0 z-10 flex min-w-32 flex-col gap-1 rounded-chatcn-md bg-chatcn-card px-2.5 py-2 text-xs leading-4 text-chatcn-fg shadow-chatcn-md motion-safe:animate-[chatcn-tooltip-in_125ms_var(--chatcn-ease-out)] dark:shadow-chatcn-border"
      style={x > width / 2 ? { right: width - x + 10 } : { left: x + 10 }}
    >
      {children}
    </div>
  );
}

/** One row of a ChartTip: optional series dot, label, value right-aligned. */
export function TipRow({ color, label, value }: { color?: string; label?: ReactNode; value: ReactNode }) {
  return (
    <div className="flex items-center gap-1.5">
      {color && <span aria-hidden className="h-0.5 w-2.5 shrink-0 rounded-full" style={{ background: color }} />}
      {label != null && <span className="text-chatcn-fg-muted">{label}</span>}
      <span className="ml-auto whitespace-nowrap pl-3 font-medium text-chatcn-fg">{value}</span>
    </div>
  );
}
