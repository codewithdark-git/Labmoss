// Several runs next to each other: what each one changed, its results with the best marked, and every
// metric as one chart with a line per run.
import { useEffect, useMemo, useState, type MouseEvent } from "react";
import { api, errText, type MetricPoint, type Run } from "../lib/api";
import { commandDiffs, lowerIsBetter } from "../lib/sweep";
import { isTerminalRun, runLabel, RUN_STATUS_TEXT } from "../lib/status";
import { useApp } from "../lib/store";
import { AXIS_TEXT, CHART_PAD as PAD, ChartTip, TipRow, downsample, fmtTick, niceStep, ticks, useWidth, type Pt } from "./chart";
import { fmtMetric, metricOrder } from "./MetricChart";
import { Dot, ErrorNote, SectionHeader, Skeleton, cn, formatDuration, type StatusTone, FOCUS_RING } from "./ui";

const toneOf = (r: Run): StatusTone => (!isTerminalRun(r.status) ? "live" : r.status === "succeeded" ? "good" : r.status === "failed" || r.status === "lost" || r.status === "diverged" ? "bad" : "neutral");

/** One clearly different hue per run, readable on the light and the dark theme. */
const RUN_COLORS = ["#7f86f5", "#e08a3c", "#2fa58a", "#d4579a", "#3f9ade", "#b0962a", "#a05fd6", "#d85f4c"];
const seriesColor = (i: number) => RUN_COLORS[i % RUN_COLORS.length];

const H = 180;
const MAX_POINTS = 400;

interface Line { run: number; pts: Pt[] }

function Overlay({ metric, lines, names }: { metric: string; lines: Line[]; names: string[] }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const W = Math.max(200, width);
  const g = useMemo(() => {
    const all = lines.flatMap((l) => l.pts);
    if (!all.length) return null;
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const p of all) { x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x); y0 = Math.min(y0, p.y); y1 = Math.max(y1, p.y); }
    if (x0 === x1) { x0 -= 1; x1 += 1; }
    if (y0 === y1) { const d = Math.abs(y0) * 0.1 || 1; y0 -= d; y1 += d; }
    const ystep = niceStep(y0, y1, 4);
    if (ystep > 0) { y0 = Math.floor(y0 / ystep) * ystep; y1 = Math.ceil(y1 / ystep) * ystep; }
    const iw = W - PAD.l - PAD.r, ih = H - PAD.t - PAD.b;
    const sx = (x: number) => PAD.l + ((x - x0) / (x1 - x0)) * iw;
    const sy = (y: number) => PAD.t + (1 - (y - y0) / (y1 - y0)) * ih;
    return {
      sx, sy, x0, x1, iw, ystep,
      paths: lines.map((l) => l.pts.map((p, i) => `${i ? "L" : "M"}${sx(p.x).toFixed(1)},${sy(p.y).toFixed(1)}`).join("")),
      xt: ticks(x0, x1, niceStep(x0, x1, Math.max(2, Math.floor(iw / 90)))), yt: ticks(y0, y1, ystep),
    };
  }, [lines, W]);
  // The point of each run nearest to the pointer's x.
  const at = useMemo(() => {
    if (hover == null || !g) return null;
    const x = g.x0 + ((hover - PAD.l) / g.iw) * (g.x1 - g.x0);
    return lines.map((l) => l.pts.reduce<Pt | null>((b, p) => (b == null || Math.abs(p.x - x) < Math.abs(b.x - x) ? p : b), null));
  }, [hover, g, lines]);
  const onMove = (e: MouseEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    if (r.width) setHover(Math.min(W - PAD.r, Math.max(PAD.l, ((e.clientX - r.left) / r.width) * W)));
  };
  return (
    <figure className="m-0 min-w-0">
      <figcaption className="mb-2 truncate font-mono text-xs text-fg-muted" title={metric}>{metric}</figcaption>
      <div ref={ref} className="relative">
        {!g ? <div className="flex items-center text-xs text-fg-subtle" style={{ height: H }}>No values</div> : (
          <svg
            width="100%" height={H} viewBox={`0 0 ${W} ${H}`} role="img" className="block"
            aria-label={`${metric} of ${lines.length} runs`} onMouseMove={onMove} onMouseLeave={() => setHover(null)}
          >
            {g.yt.map((t) => (
              <g key={t}>
                <line x1={PAD.l} x2={W - PAD.r} y1={g.sy(t)} y2={g.sy(t)} stroke="var(--lf-border)" strokeWidth={1} />
                <text x={PAD.l - 6} y={g.sy(t) + 3.5} textAnchor="end" {...AXIS_TEXT}>{fmtTick(t, g.ystep)}</text>
              </g>
            ))}
            {g.xt.map((t) => <text key={t} x={g.sx(t)} y={H - 6} textAnchor={g.sx(t) > W - PAD.r - 16 ? "end" : "middle"} {...AXIS_TEXT}>{t.toLocaleString()}</text>)}
            {g.paths.map((d, i) => <path key={lines[i].run} d={d} fill="none" stroke={seriesColor(lines[i].run)} strokeWidth={1.5} strokeLinejoin="round" />)}
            {lines.map((l, i) => l.pts.length === 1 && <circle key={l.run} cx={g.sx(l.pts[0].x)} cy={g.sy(l.pts[0].y)} r={3} fill={seriesColor(lines[i].run)} />)}
            {hover != null && <line x1={hover} x2={hover} y1={PAD.t} y2={H - PAD.b} stroke="var(--lf-fg-subtle)" strokeWidth={1} strokeDasharray="2 3" />}
            {at?.map((p, i) => p && <circle key={lines[i].run} cx={g.sx(p.x)} cy={g.sy(p.y)} r={3} fill={seriesColor(lines[i].run)} />)}
          </svg>
        )}
        {hover != null && at && (
          <ChartTip x={hover} width={W}>
            {at.map((p, i) => p && <TipRow key={lines[i].run} color={seriesColor(lines[i].run)} label={names[lines[i].run]} value={`${fmtMetric(p.y)} at ${p.x.toLocaleString()}`} />)}
          </ChartTip>
        )}
      </div>
    </figure>
  );
}

/** Points of one metric of one run, by step when it has steps. */
function line(points: MetricPoint[], key: string): Pt[] {
  const own = points.filter((p) => p.key === key && Number.isFinite(p.value));
  const stepped = own.every((p) => Number.isFinite(p.step)) && new Set(own.map((p) => p.step)).size > 1;
  const pts = own.map((p, i) => ({ x: stepped ? p.step : i, y: p.value }));
  if (stepped) pts.sort((a, b) => a.x - b.x);
  return downsample(pts, MAX_POINTS);
}

export default function CompareRuns({ runs }: { runs: Run[] }) {
  const [points, setPoints] = useState<Record<string, MetricPoint[]>>({});
  const [error, setError] = useState<string | null>(null);
  // Read again when a run reports new numbers (its metrics object changes), not on every clock tick.
  const stamp = runs.map((r) => `${r.id}:${r.status}:${Object.keys(r.metrics ?? {}).length}:${r.metrics?.step ?? ""}`).join("|");
  useEffect(() => {
    let alive = true;
    Promise.all(runs.map((r) => api.getRunMetrics(r.id).then((p) => [r.id, p] as const)))
      .then((all) => { if (alive) { setPoints(Object.fromEntries(all)); setError(null); } }, (e) => { if (alive) setError(errText(e)); });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stamp]);

  const diffs = useMemo(() => commandDiffs(runs.map((r) => r.command)), [runs]);
  const names = runs.map((r, i) => runLabel(r) || diffs[i] || r.command);
  const loaded = runs.every((r) => points[r.id]);
  const metrics = useMemo(() => {
    const keys = new Set<string>();
    for (const r of runs) {
      for (const k of Object.keys(r.metrics ?? {})) if (k !== "step") keys.add(k);
      for (const p of points[r.id] ?? []) if (p.key !== "step") keys.add(p.key);
    }
    return [...keys].sort(metricOrder);
  }, [runs, points]);
  /** Last and best value of a metric in a run. */
  const cell = (r: Run, k: string) => {
    const v = (points[r.id] ?? []).filter((p) => p.key === k && Number.isFinite(p.value)).map((p) => p.value);
    const last = v.length ? v[v.length - 1] : typeof r.metrics?.[k] === "number" && Number.isFinite(r.metrics[k]) ? r.metrics[k] : null;
    const best = v.length ? (lowerIsBetter(k) ? Math.min(...v) : Math.max(...v)) : last;
    return { last, best };
  };
  const table = metrics.map((k) => {
    const cells = runs.map((r) => cell(r, k));
    const bests = cells.map((c) => c.best).filter((b): b is number => b != null);
    // A tie of every run has no winner.
    const top = new Set(bests).size > 1 ? (lowerIsBetter(k) ? Math.min(...bests) : Math.max(...bests)) : null;
    return { k, cells, top };
  });
  const shown = table.slice(0, 8);

  return (
    <div className="lf-page-scroll min-h-0 flex-1 animate-lf-fade space-y-8 overflow-y-auto px-6 pb-16 pt-1">
      <section>
        <SectionHeader title={`${runs.length} runs compared`} />
        <ErrorNote error={error} />
        <div className="overflow-x-auto">
          <table className="w-full min-w-max border-separate border-spacing-0 text-[13px]">
            <thead>
              <tr className="text-left text-xs text-fg-subtle">
                <th className="h-8 pr-4 font-medium">Run</th>
                <th className="h-8 pr-4 font-medium">What differs</th>
                <th className="h-8 pr-4 font-medium">Took</th>
                {shown.map((m) => (
                  <th key={m.k} className="h-8 pl-4 text-right font-mono font-normal" title={`${m.k}: last value, with the ${lowerIsBetter(m.k) ? "lowest" : "highest"} below when it differs`}>{m.k}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {runs.map((r, i) => {
                return (
                  <tr key={r.id} className="align-top">
                    <td className="max-w-64 border-t border-border py-2 pr-4">
                      <button
                        type="button" title={`Open ${r.command}`} onClick={() => useApp.getState().openRun(r.id)}
                        className={cn("flex max-w-full items-center gap-2 rounded text-left text-fg hover:underline", FOCUS_RING)}
                      >
                        <span aria-hidden className="size-2 shrink-0 rounded-full" style={{ background: seriesColor(i) }} />
                        <span className="truncate">{runLabel(r) || r.id}</span>
                      </button>
                      <span className="flex items-center gap-1.5 pl-4 text-xs text-fg-subtle"><Dot tone={toneOf(r)} pulse={r.status === "running"} />{RUN_STATUS_TEXT[r.status] ?? r.status}</span>
                    </td>
                    <td className="max-w-72 border-t border-border py-2 pr-4 font-mono text-xs text-fg-muted [overflow-wrap:anywhere]">{diffs[i] || <span className="font-sans text-fg-subtle">Same command</span>}</td>
                    <td className="tabular whitespace-nowrap border-t border-border py-2 pr-4 text-xs text-fg-muted">{r.startedAt ? formatDuration(r.startedAt, r.endedAt ?? undefined) : "–"}</td>
                    {shown.map((m) => {
                      const c = m.cells[i];
                      const wins = m.top != null && c.best === m.top;
                      return (
                        <td key={m.k} className="tabular border-t border-border py-2 pl-4 text-right">
                          {!loaded && c.last == null ? <Skeleton className="ml-auto h-3 w-10" /> : c.last == null ? <span className="text-fg-subtle">–</span> : (
                            <>
                              <span className={wins ? "font-semibold text-good" : "text-fg"} title={wins ? "Best of these runs" : undefined}>{fmtMetric(c.last)}</span>
                              {c.best != null && c.best !== c.last && <span className="block text-[11px] text-fg-subtle">{lowerIsBetter(m.k) ? "min" : "max"} {fmtMetric(c.best)}</span>}
                            </>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {table.length > shown.length && <p className="pt-2 text-xs text-fg-subtle">{table.length - shown.length} more metrics are in the charts below.</p>}
        {loaded && !metrics.length && <p className="pt-3 text-xs text-fg-subtle">None of these runs reported metrics.</p>}
      </section>
      {metrics.length > 0 && (
        <section>
          <SectionHeader title="Curves" />
          <div className="grid gap-x-8 gap-y-6" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(min(320px, 100%), 1fr))" }}>
            {metrics.map((k) => {
              const lines = runs.map((r, i) => ({ run: i, pts: line(points[r.id] ?? [], k) })).filter((l) => l.pts.length);
              return lines.length ? <Overlay key={k} metric={k} lines={lines} names={names} /> : null;
            })}
          </div>
        </section>
      )}
    </div>
  );
}
