// Kaggle GPU activity: the weekly quota bar and recent GPU runs with what they actually used
// (utilization, memory, power, energy), plus a trend line for the selected run.
import { useEffect, useId, useMemo, useState } from "react";
import { RefreshCw } from "lucide-react";
import { api, errText, type KaggleQuota, type Run, type RunResources, type RunUsage } from "../lib/api";
import {
  acceleratorLabel, collapseSamples, openRunAnywhere, runName, RUN_STATUS_TEXT, useResourcesVersion, useRunSamples,
} from "../lib/status";
import {
  Dot, EmptyState, ErrorNote, IconButton, ProgressBar, Skeleton, Sparkline, Tooltip, cn, formatClock, formatHours, formatMb, timeAgo, FOCUS_RING,
} from "./ui";
import { formatPct, formatW, formatWh } from "./ResourceChart";
import { QUOTA_SOURCE, resetText } from "../lib/kaggleQuota";

// ---------- quota ----------

/** "4.2 of 30 h" style quota line with a bar, reset time and source. */
export function KaggleQuotaBar({
  quota, fallbackUsedS, onRefresh, busy, className,
}: { quota?: KaggleQuota | null; fallbackUsedS?: number; onRefresh?: () => void; busy?: boolean; className?: string }) {
  const usedS = quota?.usedS ?? fallbackUsedS ?? null;
  const totalS = quota?.totalS ?? null;
  const pct = usedS != null && totalS ? (usedS / totalS) * 100 : null;
  const src = quota ? QUOTA_SOURCE[quota.source] ?? QUOTA_SOURCE.unavailable : null;
  const reset = resetText(quota?.refreshAt);
  const left = usedS != null && totalS ? Math.max(0, totalS - usedS) : null;
  return (
    <div className={cn("space-y-2", className)}>
      <div className="flex min-h-7 items-center gap-1.5">
        <span className="tabular text-ui font-medium text-fg">{usedS == null ? "–" : (usedS / 3600).toFixed(1)}</span>
        <span className="tabular min-w-0 truncate text-xs text-fg-muted">{totalS ? `of ${(totalS / 3600).toFixed(0)} h GPU used this week` : "h GPU used this week"}</span>
        <span className="ml-auto flex shrink-0 items-center gap-1">
          {src && (
            <Tooltip content={quota?.detail || src.hint} align="end" side="bottom">
              <span
                tabIndex={0}
                className={`inline-flex h-6 cursor-default items-center gap-1.5 rounded-md px-1 text-micro text-fg-subtle ${FOCUS_RING}`}
              >
                <Dot tone={src.tone} />
                {src.label}
              </span>
            </Tooltip>
          )}
          {onRefresh && (
            <IconButton label="Refresh Kaggle quota" tip="Refresh" tipSide="bottom" tipAlign="end" onClick={busy ? undefined : onRefresh} aria-busy={busy || undefined}>
              <RefreshCw className={cn( busy && "animate-spin")} />
            </IconButton>
          )}
        </span>
      </div>
      <ProgressBar value={usedS} max={totalS} tone={pct == null ? "neutral" : pct >= 90 ? "bad" : pct >= 75 ? "warn" : "accent"} label="Kaggle GPU hours used this week" />
      <div className="tabular flex justify-between gap-2 text-micro text-fg-subtle">
        <span>{left != null ? `${formatHours(left)} left` : quota?.source === "unavailable" ? "Quota not reported" : ""}</span>
        <span>{reset ? `Resets ${reset}` : ""}</span>
      </div>
    </div>
  );
}

/** Wraps quota refresh so callers only pass a callback for "done". */
export function useQuotaRefresh(after: () => void | Promise<void>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const refresh = async () => {
    setBusy(true);
    try {
      await api.refreshKaggleQuota();
      setError(null);
      await after();
    } catch (e) {
      setError(`Could not refresh the Kaggle quota: ${errText(e)}`);
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, refresh };
}

// ---------- live GPU runs ----------

const num = (v?: number | null): v is number => v != null && Number.isFinite(v);

function LiveGpuRow({ run, now }: { run: Run; now: number }) {
  const samples = useRunSamples(run.id);
  const points = useMemo(() => collapseSamples(samples), [samples]);
  const last = points[points.length - 1];
  const util = points.map((p) => p.gpuUtil ?? null);
  const accel = acceleratorLabel(typeof run.handle?.accelerator === "string" ? run.handle.accelerator : null);
  const started = run.startedAt ?? run.createdAt;
  const memPct = last && num(last.gpuMemMb) && num(last.gpuMemTotalMb) && last.gpuMemTotalMb > 0 ? (last.gpuMemMb / last.gpuMemTotalMb) * 100 : null;
  return (
    <li>
      <Tooltip content="Open this run" className="flex w-full">
      <button
        type="button"
        onClick={() => openRunAnywhere(run)}
        className={`lf-row w-full rounded-lg px-2 py-2 text-left transition-colors duration-150 hover:bg-surface-2 ${FOCUS_RING}`}
      >
        <div className="flex items-center gap-2 leading-5">
          <Dot tone="live" pulse />
          <span className="min-w-0 flex-1 truncate text-ui text-fg" title={runName(run)}>{runName(run)}</span>
          <span className="shrink-0 text-micro text-fg-subtle">{accel}</span>
          <span className="tabular min-w-7 shrink-0 text-right text-micro text-accent" title={run.status === "running" ? "Elapsed" : undefined}>
            {run.status === "running" ? <><span className="sr-only">Elapsed </span>{formatClock(now - started)}</> : RUN_STATUS_TEXT[run.status]}
          </span>
        </div>
        {!last ? (
          <p className="mt-1 pl-3.5 text-xs leading-relaxed text-fg-subtle">
            {run.status === "running" ? "Waiting for the first GPU reading. Kaggle reports one about every 15 seconds." : "GPU readings start once the run is running."}
          </p>
        ) : (
          <div className="mt-1 grid grid-cols-[auto_1fr] items-center gap-x-4 gap-y-1 pl-3.5">
            <div className="tabular flex flex-wrap gap-x-3 text-micro text-fg-muted">
              <span>GPU <span className="font-medium text-fg">{num(last.gpuUtil) ? `${Math.round(last.gpuUtil)}%` : "–"}</span></span>
              {num(last.powerW) && <span><span className="font-medium text-fg">{Math.round(last.powerW)}</span> W</span>}
              {num(last.gpuMemMb) && (
                <span>
                  <span className="font-medium text-fg">{formatMb(last.gpuMemMb)}</span>
                  {num(last.gpuMemTotalMb) ? ` of ${formatMb(last.gpuMemTotalMb)}` : ""}{memPct != null ? ` (${Math.round(memPct)}%)` : ""}
                </span>
              )}
              {last.gpus > 1 && <span className="text-fg-subtle">avg of {last.gpus} GPUs</span>}
            </div>
            {util.length > 1 ? <Sparkline values={util} height={16} className="min-w-0 text-accent" label="GPU utilization, recent minutes" /> : <span />}
          </div>
        )}
      </button>
      </Tooltip>
    </li>
  );
}

/** Kaggle GPU runs in progress, with their latest utilization, power and memory. */
export function LiveGpuRuns({ runs, now }: { runs: Run[]; now: number }) {
  if (!runs.length) return null;
  return <ul className="-mx-2 space-y-0.5">{runs.map((r) => <LiveGpuRow key={r.id} run={r} now={now} />)}</ul>;
}

// ---------- recent GPU runs ----------

function Trend({ runId }: { runId: string }) {
  const [data, setData] = useState<RunResources | null>(null);
  const [error, setError] = useState<string | null>(null);
  const version = useResourcesVersion(runId);
  useEffect(() => {
    let alive = true;
    setData(null);
    setError(null);
    api.getRunResources(runId)
      .then((d) => { if (alive) setData(d); })
      .catch((e) => { if (alive) setError(`Could not load this run's samples: ${errText(e)}`); });
    return () => { alive = false; };
  }, [runId, version]);
  const points = useMemo(() => collapseSamples(data?.samples ?? []), [data]);
  if (error) return <ErrorNote error={error} />;
  if (!data) {
    // Shaped like the loaded trend (label + 36px sparkline per column, then the samples line).
    return (
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2" aria-hidden>
        {[0, 1].map((i) => (
          <div key={i}>
            <div className="mb-2 flex h-4 items-center"><Skeleton className="h-2.5 w-24" /></div>
            <Skeleton className="h-9 w-full" />
          </div>
        ))}
        <div className="flex h-4 items-center sm:col-span-2"><Skeleton className="h-2.5 w-32" /></div>
      </div>
    );
  }
  if (points.length < 2) {
    return <EmptyState align="start" title="No GPU samples recorded" />;
  }
  const util = points.map((p) => p.gpuUtil ?? null);
  const power = points.map((p) => p.powerW ?? null);
  const maxPower = Math.max(1, ...power.filter((v): v is number => v != null));
  const mins = Math.max(1, Math.round((points[points.length - 1].t - points[0].t) / 60000));
  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
      <div>
        <div className="mb-2 flex justify-between text-micro text-fg-subtle"><span className="text-fg-muted">GPU utilization</span><span className="tabular">0 to 100%</span></div>
        <Sparkline values={util} height={36} className="text-accent" label={`GPU utilization over ${mins} min`} />
      </div>
      {power.some((v) => v != null) && (
        <div>
          <div className="mb-2 flex justify-between text-micro text-fg-subtle"><span className="text-fg-muted">Power</span><span className="tabular">Peak {Math.round(maxPower)} W</span></div>
          <Sparkline values={power} max={maxPower} height={36} className="text-fg-muted" label={`GPU power over ${mins} min`} />
        </div>
      )}
      <div className="tabular text-micro text-fg-subtle sm:col-span-2">{points.length} samples over {mins} min</div>
    </div>
  );
}

/** Recent Kaggle GPU runs, newest first. `names` maps run id to a readable name; `projects` maps project id to name. */
export default function GpuActivity({
  runs, names, projects, limit = 6,
}: { runs: RunUsage[]; names: Record<string, string>; projects: Record<string, string>; limit?: number }) {
  const list = useMemo(() => runs.filter((r) => r.backend === "kaggle" && r.gpu).slice(0, limit), [runs, limit]);
  const [selected, setSelected] = useState<string | null>(null);
  const current = list.find((r) => r.runId === selected) ?? list[0] ?? null;
  const trendId = useId();

  if (!list.length) {
    return <EmptyState align="start" title="No Kaggle GPU runs yet">Their utilization, memory and power show up here.</EmptyState>;
  }
  return (
    <div className="space-y-6">
      <div className="overflow-x-auto">
        <table className="lf-table whitespace-nowrap">
          <thead>
            <tr>
              <th>Run</th>
              <th>GPU</th>
              <th className="num">Time</th>
              <th className="num" title="Average utilization across GPUs">Avg utilization</th>
              <th className="num">Peak memory</th>
              <th className="num">Avg power</th>
              <th className="num">Energy</th>
            </tr>
          </thead>
          <tbody>
            {list.map((r) => {
              const s = r.summary;
              const active = current?.runId === r.runId;
              const mem = s.peakGpuMemMb != null ? `${formatMb(s.peakGpuMemMb)}${s.gpuMemTotalMb ? ` / ${formatMb(s.gpuMemTotalMb)}` : ""}` : "–";
              // A sentence, not a bare "5m", so it never reads as a duration next to the Time column.
              const when = r.endedAt ? `Ended ${timeAgo(r.endedAt)}` : RUN_STATUS_TEXT[r.status] ?? r.status;
              return (
                // Selection is carried by the button's aria-pressed; the row only shows it (two-line rows run ~44px).
                <tr key={r.runId} onClick={() => setSelected(r.runId)} className={cn("cursor-pointer", active && "bg-surface-2")}>
                  <td className="w-full max-w-0 py-1">
                    <Tooltip content="Show this run's GPU trend below" align="start" className="flex w-full min-w-0">
                    <button
                      type="button"
                      onClick={(e) => { e.stopPropagation(); setSelected(r.runId); }}
                      aria-pressed={active}
                      aria-controls={trendId}
                      className={`block w-full min-w-0 rounded-md text-left ${FOCUS_RING}`}
                    >
                      {names[r.runId]
                        ? <span className="block truncate leading-5 text-fg" title={names[r.runId]}>{names[r.runId]}</span>
                        : <span className="block truncate font-mono text-xs leading-5 text-fg" title={r.runId}>{r.runId.slice(0, 8)}</span>}
                      <span className="block truncate text-micro leading-4 text-fg-subtle" title={r.endedAt ? `Ended ${new Date(r.endedAt).toLocaleString()}` : undefined}>
                        {projects[r.projectId] ? `${projects[r.projectId]} · ` : ""}{when}
                      </span>
                    </button>
                    </Tooltip>
                  </td>
                  <td className="text-fg-muted">{acceleratorLabel(r.accelerator)}</td>
                  <td className="num text-fg-muted">{r.durationS != null ? formatHours(r.durationS) : "–"}</td>
                  <td className="num">{formatPct(s.avgGpuUtil)}</td>
                  <td className="num text-fg-muted">{mem}</td>
                  <td className="num text-fg-muted">{formatW(s.avgPowerW)}</td>
                  <td className="num text-fg-muted">{formatWh(s.energyWh)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {current && (
        <div id={trendId} className="animate-lf-fade" key={current.runId} role="region" aria-live="polite" aria-label={`GPU trend of ${names[current.runId] ?? "the selected run"}`}>
          <div className="mb-3 flex items-baseline gap-2">
            <span className={cn("min-w-0 truncate text-ui font-medium text-fg", !names[current.runId] && "font-mono")} title={names[current.runId] ?? current.runId}>{names[current.runId] ?? current.runId.slice(0, 8)}</span>
            {current.summary.gpuName && <span className="truncate text-micro text-fg-subtle">{current.summary.gpuCount > 1 ? `${current.summary.gpuCount} × ` : ""}{current.summary.gpuName}</span>}
            <button type="button" onClick={() => openRunAnywhere({ id: current.runId, projectId: current.projectId })} className={`ml-auto shrink-0 rounded-md text-xs text-accent underline-offset-2 hover:underline ${FOCUS_RING}`}>
              Open run
            </button>
          </div>
          <Trend runId={current.runId} />
        </div>
      )}
    </div>
  );
}
