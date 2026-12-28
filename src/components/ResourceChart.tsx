// What a run actually used, over time. Only the compute the run ran on is shown:
// CPU runs (local or Kaggle CPU) -> CPU % and RAM; Kaggle GPU runs -> GPU utilization, GPU memory,
// power and temperature, one line per GPU (2 x T4 gives two lines).
import { useMemo, useState, type KeyboardEvent, type MouseEvent } from "react";
import type { ResourceSample, ResourceSummary, Run } from "../lib/api";
import { isTerminalRun } from "../lib/status";
import { AXIS_TEXT, CHART_PAD, CROSSHAIR, ChartTip, GRID_LINE, LINE_W, Legend, TipRow, downsample, niceStep, seriesColor, ticks, useWidth, type Pt } from "./chart";
import { EmptyState, Stat, formatDuration, formatMb } from "./ui";

/** Height of one resource chart's plot; loading skeletons reserve the same space. */
export const RESOURCE_CHART_H = 120;
const H = RESOURCE_CHART_H;
const PAD = CHART_PAD;
const MAX_POINTS = 1500;

const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

// ---------- unit formatters (shared with GpuActivity) ----------

/** "42%". "–" when missing. */
export const formatPct = (v?: number | null) => (num(v) ? `${Math.round(v)}%` : "–");
/** "70 W". "–" when missing. */
export const formatW = (v?: number | null) => (num(v) ? `${Math.round(v)} W` : "–");
/** "4.2 Wh", "36 Wh", "1.25 kWh". "–" when missing. */
export const formatWh = (v?: number | null) =>
  !num(v) ? "–" : v >= 1000 ? `${(v / 1000).toFixed(2)} kWh` : `${v.toFixed(v < 10 ? 1 : 0)} Wh`;
const celsius = (v: number) => `${Math.round(v)} °C`;

/**
 * Time-axis label from seconds since the start: "0:00", "4:30", "1:05:00". Unlike ui's formatClock
 * it keeps the m:ss shape under a minute, so axis ticks line up as one sequence.
 */
function axisClock(s: number) {
  const t = Math.max(0, Math.round(s));
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), r = t % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}` : `${m}:${String(r).padStart(2, "0")}`;
}

/** Tick step in seconds that reads well on a time axis. */
function timeStep(span: number, count: number) {
  const raw = span / Math.max(1, count);
  const steps = [5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600];
  return steps.find((s) => s >= raw) ?? Math.ceil(raw / 3600) * 3600;
}

interface Line { label: string; pts: Pt[] }
interface ChartSpec {
  id: string;
  title: string;
  /** Scope of the reading, shown on hover over the title. */
  hint?: string;
  /** Formats a value with its unit. */
  fmt: (v: number) => string;
  /** Fixed y range (e.g. 0..100 for percentages); otherwise fitted to the data from 0. */
  yMax?: number;
  lines: Line[];
}

function MiniChart({ spec, t0 }: { spec: ChartSpec; t0: number }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const W = Math.max(180, width);
  const lines = useMemo(() => spec.lines.filter((l) => l.pts.length), [spec.lines]);
  // Hover snaps to the time points of the first line.
  const base = lines[0]?.pts ?? [];

  const geom = useMemo(() => {
    if (!lines.length) return null;
    let x0 = Infinity, x1 = -Infinity, y1 = 0;
    for (const l of lines) for (const p of l.pts) {
      if (p.x < x0) x0 = p.x;
      if (p.x > x1) x1 = p.x;
      if (p.y > y1) y1 = p.y;
    }
    if (x0 === x1) { x0 -= 5; x1 += 5; }
    let top = spec.yMax ?? (y1 > 0 ? y1 * 1.1 : 1);
    const ystep = niceStep(0, top, 3);
    if (!spec.yMax && ystep > 0) top = Math.ceil(top / ystep) * ystep;
    const iw = W - PAD.l - PAD.r, ih = H - PAD.t - PAD.b;
    const sx = (x: number) => PAD.l + ((x - x0) / (x1 - x0)) * iw;
    const sy = (y: number) => PAD.t + (1 - Math.min(top, Math.max(0, y)) / top) * ih;
    const paths = lines.map((l) => l.pts.map((p, i) => `${i ? "L" : "M"}${sx(p.x).toFixed(1)},${sy(p.y).toFixed(1)}`).join(""));
    const xs = timeStep(x1 - x0, Math.max(2, Math.floor(iw / 80)));
    const xt: number[] = [];
    for (let v = Math.ceil((x0 - t0) / xs) * xs + t0; v <= x1 && xt.length < 12; v += xs) xt.push(v);
    return { sx, sy, paths, xt, yt: ticks(0, top, ystep) };
  }, [lines, spec.yMax, W, t0]);

  const nearest = (px: number) => {
    if (!geom || !base.length) return null;
    let lo = 0, hi = base.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (geom.sx(base[mid].x) < px) lo = mid; else hi = mid;
    }
    return Math.abs(geom.sx(base[lo].x) - px) <= Math.abs(geom.sx(base[hi].x) - px) ? lo : hi;
  };
  const onMove = (e: MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width) setHover(nearest(((e.clientX - rect.left) / rect.width) * W));
  };
  const onKey = (e: KeyboardEvent<SVGSVGElement>) => {
    if (!base.length) return;
    let next: number | null = null;
    if (e.key === "ArrowRight") next = Math.min(base.length - 1, (hover ?? -1) + 1);
    else if (e.key === "ArrowLeft") next = Math.max(0, (hover ?? base.length) - 1);
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = base.length - 1;
    else if (e.key === "Escape") { setHover(null); return; }
    if (next != null) { e.preventDefault(); setHover(next); }
  };

  // Live samples can shrink the downsampled line under a still pointer; drop a stale index.
  const h = hover != null && hover >= 0 && hover < base.length ? hover : null;
  const hx = h != null && geom ? geom.sx(base[h].x) : 0;
  const hoverVals = h != null
    ? lines.map((l, i) => {
      const tx = base[h].x;
      // Closest point of this line to the hovered time.
      let best: Pt | null = null;
      for (const p of l.pts) if (!best || Math.abs(p.x - tx) < Math.abs(best.x - tx)) best = p;
      return { label: l.label, v: best?.y ?? null, color: seriesColor(i) };
    })
    : [];
  const latest = lines.map((l) => l.pts[l.pts.length - 1]?.y).filter(num);
  const multi = lines.length > 1;

  return (
    <figure className="m-0 min-w-0">
      <figcaption className="mb-2 flex items-baseline gap-2">
        <span className="min-w-0 flex-1 truncate text-xs text-fg-muted" title={spec.hint ?? spec.title}>{spec.title}</span>
        {multi && <Legend items={lines.map((l, i) => ({ label: l.label, color: seriesColor(i) }))} />}
        {!multi && latest.length > 0 && (
          <span className="tabular shrink-0 text-[13px] font-medium text-fg" title="Latest value">{spec.fmt(latest[0])}</span>
        )}
      </figcaption>
      <div ref={ref} className="relative">
        {/* Charts are filtered to ones with points, so a missing geometry only means "not measured yet". */}
        {!geom || width === 0 ? (
          <div style={{ height: H }} />
        ) : (
          <svg
            width={W} height={H} viewBox={`0 0 ${W} ${H}`}
            onMouseMove={onMove} onMouseLeave={() => setHover(null)} onKeyDown={onKey} onBlur={() => setHover(null)}
            tabIndex={0}
            role="img"
            aria-label={`${spec.title}. Use the arrow keys to read values.`}
            className="block cursor-crosshair select-none overflow-visible rounded-md focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
          >
            {geom.yt.map((t) => (
              <g key={`y${t}`}>
                <line x1={PAD.l} x2={W - PAD.r} y1={geom.sy(t)} y2={geom.sy(t)} {...GRID_LINE} />
                <text x={PAD.l - 8} y={geom.sy(t) + 3.5} textAnchor="end" {...AXIS_TEXT}>{spec.fmt(t)}</text>
              </g>
            ))}
            {geom.xt.map((t) => (
              <text key={`x${t}`} x={geom.sx(t)} y={H - 4} textAnchor="middle" {...AXIS_TEXT}>{axisClock(t - t0)}</text>
            ))}
            {/* Draw later series first so the accent line stays on top. */}
            {geom.paths.map((d, i) => ({ d, i })).reverse().map(({ d, i }) => (
              <path key={i} d={d} fill="none" stroke={seriesColor(i)} strokeWidth={LINE_W} strokeLinejoin="round" strokeLinecap="round" />
            ))}
            {lines.length === 1 && base.length === 1 && <circle cx={geom.sx(base[0].x)} cy={geom.sy(base[0].y)} r={3} fill={seriesColor(0)} />}
            {h != null && (
              <g pointerEvents="none">
                <line x1={hx} x2={hx} y1={PAD.t} y2={H - PAD.b} {...CROSSHAIR} />
                {hoverVals.map((v) => v.v != null && (
                  <circle key={v.label} cx={hx} cy={geom.sy(v.v)} r={3.5} fill={v.color} stroke="var(--chatcn-card)" strokeWidth={2} />
                ))}
              </g>
            )}
          </svg>
        )}
        {h != null && geom && width > 0 && (
          <ChartTip x={hx} width={W}>
            <div className="text-fg-subtle">At {axisClock(base[h].x - t0)}</div>
            {hoverVals.map((v) => (
              <TipRow key={v.label} color={v.color} label={multi ? v.label : undefined} value={v.v != null ? spec.fmt(v.v) : "–"} />
            ))}
          </ChartTip>
        )}
      </div>
    </figure>
  );
}

// ---------- building the charts from samples ----------

function series(samples: ResourceSample[], pick: (s: ResourceSample) => number | null | undefined): Pt[] {
  const pts: Pt[] = [];
  for (const s of samples) {
    const v = pick(s);
    if (num(v) && num(s.t)) pts.push({ x: s.t / 1000, y: v });
  }
  pts.sort((a, b) => a.x - b.x);
  return downsample(pts, MAX_POINTS);
}

export function isGpuSample(s: ResourceSample) {
  return s.gpuIndex != null || num(s.gpuUtil) || num(s.gpuMemMb);
}

function gpuCharts(samples: ResourceSample[]): ChartSpec[] {
  const gpu = samples.filter(isGpuSample);
  const idx = [...new Set(gpu.map((s) => s.gpuIndex ?? 0))].sort((a, b) => a - b);
  const per = (pick: (s: ResourceSample) => number | null | undefined): Line[] =>
    idx.map((i) => ({ label: `GPU ${i}`, pts: series(gpu.filter((s) => (s.gpuIndex ?? 0) === i), pick) }));
  const memTotal = Math.max(0, ...gpu.map((s) => s.gpuMemTotalMb).filter(num));
  const charts: ChartSpec[] = [
    { id: "util", title: "GPU utilization", fmt: formatPct, yMax: 100, lines: per((s) => s.gpuUtil) },
    { id: "mem", title: memTotal ? `GPU memory (of ${formatMb(memTotal)} each)` : "GPU memory", fmt: formatMb, yMax: memTotal || undefined, lines: per((s) => s.gpuMemMb) },
    { id: "power", title: "Power draw", fmt: formatW, lines: per((s) => s.powerW) },
    { id: "temp", title: "Temperature", fmt: celsius, lines: per((s) => s.tempC) },
  ];
  // Drop charts the GPU never reported (nvidia-smi prints [N/A] for some fields).
  return charts.filter((c) => c.lines.some((l) => l.pts.length));
}

// Local runs sample only the run's own process tree; the Kaggle runner reads the whole VM.
function cpuCharts(samples: ResourceSample[], kaggle: boolean): ChartSpec[] {
  const cpu = samples.filter((s) => num(s.cpuPct) || num(s.ramMb));
  const charts: ChartSpec[] = [
    { id: "cpu", title: "CPU", hint: kaggle ? "Whole Kaggle machine" : "This run's processes, as a share of this PC", fmt: formatPct, yMax: 100, lines: [{ label: "CPU", pts: series(cpu, (s) => s.cpuPct) }] },
    { id: "ram", title: "Memory", hint: kaggle ? "Whole Kaggle machine" : "This run's processes", fmt: formatMb, lines: [{ label: "RAM", pts: series(cpu, (s) => s.ramMb) }] },
  ];
  return charts.filter((c) => c.lines.some((l) => l.pts.length));
}

// ---------- summary ----------

/**
 * Resource panel body for one run. `samples` and `summary` come from api.getRunResources plus live
 * "run://resources" events. `accelerator` is a human label (e.g. "2 × T4") for Kaggle GPU runs.
 */
export default function ResourceChart({
  run, samples, summary, accelerator, now,
}: { run: Run; samples: ResourceSample[]; summary: ResourceSummary | null; accelerator?: string | null; now?: number }) {
  const hasGpu = useMemo(() => samples.some(isGpuSample), [samples]);
  const kaggle = run.backend === "kaggle";
  const gpuRun = kaggle && run.gpu;
  // Show what the samples say the run used; fall back to what it asked for.
  const showGpu = hasGpu || (samples.length === 0 && gpuRun);
  const charts = useMemo(() => (hasGpu ? gpuCharts(samples) : cpuCharts(samples, kaggle)), [samples, hasGpu, kaggle]);
  const t0 = useMemo(() => {
    const ts = samples.map((s) => s.t).filter(num);
    const first = ts.length ? Math.min(...ts) : Date.now();
    return (run.startedAt && run.startedAt <= first ? run.startedAt : first) / 1000;
  }, [samples, run.startedAt]);
  const live = !isTerminalRun(run.status);
  const endedAt = run.endedAt ?? (live ? now ?? Date.now() : run.startedAt);

  const chips: { label: string; value: string; hint?: string }[] = [];
  // Local runs: the status stepper already shows the run time. Kaggle time counts against the quota, so it stays.
  if (kaggle && run.startedAt && endedAt && endedAt > run.startedAt) {
    chips.push({
      label: "Time on Kaggle",
      value: formatDuration(run.startedAt, endedAt),
      hint: "From when the notebook started on Kaggle to when it stopped (not including upload and queueing).",
    });
  }
  const s = summary;
  if (showGpu) {
    const name = s?.gpuName ?? samples.find((x) => x.gpuName)?.gpuName ?? null;
    const count = s?.gpuCount || new Set(samples.filter(isGpuSample).map((x) => x.gpuIndex ?? 0)).size;
    if (name) chips.push({ label: "GPU", value: count > 1 ? `${count} × ${name}` : name });
    else if (accelerator) chips.push({ label: "GPU", value: accelerator });
    if (num(s?.avgGpuUtil)) chips.push({ label: "Avg utilization", value: formatPct(s!.avgGpuUtil!), hint: num(s?.peakGpuUtil) ? `Peak ${formatPct(s!.peakGpuUtil!)}` : undefined });
    if (num(s?.peakGpuMemMb)) chips.push({ label: "Peak GPU memory", value: num(s?.gpuMemTotalMb) ? `${formatMb(s!.peakGpuMemMb!)} of ${formatMb(s!.gpuMemTotalMb!)}` : formatMb(s!.peakGpuMemMb!) });
    if (num(s?.avgPowerW)) chips.push({ label: "Avg power", value: formatW(s!.avgPowerW!), hint: num(s?.peakPowerW) ? `Peak ${formatW(s!.peakPowerW!)}` : undefined });
    if (num(s?.energyWh)) chips.push({ label: "Energy", value: formatWh(s!.energyWh), hint: "Power integrated over the run, all GPUs together." });
    if (num(s?.peakTempC)) chips.push({ label: "Peak temperature", value: celsius(s!.peakTempC!) });
  } else {
    if (num(s?.avgCpuPct)) chips.push({ label: "Avg CPU", value: formatPct(s!.avgCpuPct!), hint: kaggle ? "Share of the whole Kaggle machine" : "This run's processes, as a share of all cores on this PC" });
    if (num(s?.peakCpuPct)) chips.push({ label: "Peak CPU", value: formatPct(s!.peakCpuPct!) });
    if (num(s?.peakRamMb)) chips.push({ label: "Peak memory", value: formatMb(s!.peakRamMb!) });
  }

  const what = showGpu ? "GPU activity" : "CPU and memory";
  const empty = live
    ? {
      title: "Waiting for the first sample",
      body: kaggle
        ? `Kaggle sends ${what} about every 15 seconds while the run is live, and the full record when it finishes.`
        : "The run's processes are sampled every few seconds.",
    }
    : {
      title: "Nothing recorded",
      body: !run.startedAt
        ? "The run never started, so nothing was sampled."
        : kaggle
          ? "Kaggle sent no samples for this run."
          : run.endedAt && run.endedAt - run.startedAt < 5000
            ? "The run ended before the first CPU and memory sample, taken every 2 seconds."
            : "No CPU or memory samples were saved for this run.",
    };

  return (
    <div className="space-y-6">
      {chips.length > 0 && (
        <dl className="m-0 grid gap-x-6 gap-y-4" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(150px, 1fr))" }}>
          {chips.map((c) => <Stat key={c.label} dl label={c.label} value={c.value} hint={c.hint} />)}
        </dl>
      )}
      {charts.length > 0 ? (
        <div className="grid gap-x-8 gap-y-6" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(240px, 1fr))" }}>
          {charts.map((c) => <MiniChart key={c.id} spec={c} t0={t0} />)}
        </div>
      ) : (
        <EmptyState align="start" title={empty.title}>{empty.body}</EmptyState>
      )}
    </div>
  );
}
