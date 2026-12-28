// How a run is going, shown the same way for Kaggle and this PC: in chat (RunCard), in the Tasks
// panel and on the run page (RunProgressLine). The numbers come from the backend (progress.rs),
// which also gives them to the agent.
import { useEffect, useState } from "react";
import { Square } from "lucide-react";
import { KAGGLE_ACCELERATORS, api, errText, events, type Run, type RunProgress } from "../lib/api";
import { backendLabel } from "../lib/labels";
import { RUN_STATUS_TEXT, acceleratorLabel, isTerminalRun, runLabel } from "../lib/status";
import { useApp } from "../lib/store";
import { Button, Dot, ErrorNote, Skeleton, cn, formatClock, useNow, type StatusTone } from "./ui";
import { fmtMetric, metricOrder } from "./MetricChart";
import { isStopping, shortDuration } from "../lib/kaggleTiming";
import { TransferRow, useTransfers } from "./Transfers";
import { useRunChat } from "../lib/runChat";

const STAGE: Record<RunProgress["stage"], string> = {
  preparing: "Preparing", queued: "Queued", running: "Running", finishing: "Finishing", done: "Done",
};

/** The run's progress, refreshed every few seconds while it is live. */
export function useRunProgress(run: Run | null | undefined): RunProgress | null {
  const [p, setP] = useState<RunProgress | null>(null);
  const id = run?.id;
  const status = run?.status;
  const live = !!status && !isTerminalRun(status);
  useEffect(() => {
    if (!id) return;
    let alive = true;
    const load = () => api.runProgress(id).then((v) => { if (alive) setP(v); }, () => { /* the next tick tries again */ });
    void load();
    // Nobody reads the bar of a hidden window.
    const t = live ? window.setInterval(() => { if (!document.hidden) void load(); }, 3000) : 0;
    return () => { alive = false; window.clearInterval(t); };
  }, [id, status, live]);
  return p;
}

/**
 * "step 450 of 1,000 · about 2m 39s left" over a thin bar. Nothing when the run reports no steps.
 * `bar={false}` keeps only the words, for a place that already draws the progress (the run page's card).
 */
export function RunProgressLine({ p, className, bar = true }: { p: RunProgress | null; className?: string; bar?: boolean }) {
  if (!p || p.step == null || p.stage === "done") return null;
  const share = (n: number) => (p.total ? Math.max(0, Math.min(100, (n / p.total) * 100)) : 0);
  const pct = p.total ? share(p.step) : null;
  // A resumed run: the steps of the stopped run are drawn paler.
  const before = p.from ? Math.min(share(p.from), pct ?? 0) : 0;
  return (
    <div className={cn("space-y-1", className)}>
      {bar && pct != null && (
        <div className="flex h-1.5 overflow-hidden rounded-full bg-surface-3" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)} aria-label="Run progress">
          {before > 0 && <div className="h-full bg-accent/40" style={{ width: `${before}%` }} />}
          <div className="h-full bg-accent transition-[width] duration-500 ease-linear" style={{ width: `${pct - before}%` }} />
        </div>
      )}
      <div className="tabular flex justify-between gap-3 text-[11px] leading-4 text-fg-subtle">
        <span>{p.unit} {p.step.toLocaleString()}{p.total ? ` of ${p.total.toLocaleString()}` : ""}{pct != null ? ` · ${Math.floor(pct)}%` : ""}{p.from ? ` · resumed at ${p.from.toLocaleString()}` : ""}</span>
        {p.leftMs != null && <span>about {shortDuration(p.leftMs)} left</span>}
      </div>
    </div>
  );
}

/** Ways out for a run that has been in Kaggle's queue for a long time. Nothing otherwise. */
export function QueueHelp({ run, className }: { run: Run; className?: string }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (run.backend !== "kaggle" || run.status !== "queued" || !run.handle?.longQueue) return null;
  const move = async (to: string | null, where?: "local") => {
    setBusy(where ?? to ?? "cpu");
    setError(null);
    try { useApp.getState().openRun((await api.moveRun(run.id, where ? null : to, where)).id); } catch (e) { setError(`Could not move the run: ${errText(e)}`); } finally { setBusy(null); }
  };
  // Never an L4 as the way out: Kaggle gives it only for some competitions, so that run may never start.
  const others = run.gpu ? KAGGLE_ACCELERATORS.filter((a) => !a.limited && a.id !== run.handle?.accelerator) : [];
  return (
    <div className={className}>
      <div className="flex flex-wrap items-center gap-1.5 text-xs text-fg-subtle">
        <span>Stop it and run on</span>
        {others.map((a) => <Button key={a.id} size="sm" variant="secondary" disabled={!!busy} loading={busy === a.id} onClick={() => void move(a.id)}>{acceleratorLabel(a.id)}</Button>)}
        {run.gpu && <Button size="sm" variant="secondary" disabled={!!busy} loading={busy === "cpu"} onClick={() => void move(null)}>Kaggle CPU</Button>}
        <Button
          size="sm" variant="secondary" disabled={!!busy} loading={busy === "local"} onClick={() => void move(null, "local")}
          title="Runs the project folder's code as it is now, with this PC's GPU if it has one"
        >This PC</Button>
        <span>or keep waiting.</span>
      </div>
      <ErrorNote error={error} />
    </div>
  );
}

const TONE: Partial<Record<Run["status"], StatusTone>> = { succeeded: "good", diverged: "bad", failed: "bad", lost: "bad", cancelled: "neutral", waiting_user: "warn" };

/** A launched run in the chat: live until it ends, then its result in one line. */
export function RunCard({ runId }: { runId: string }) {
  const [run, setRun] = useState<Run | null>(null);
  const [gone, setGone] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    api.getRun(runId).then((r) => { if (alive) setRun(r); }, () => { if (alive) setGone(true); });
    const un = events.onRunUpdate((r) => { if (alive && r.id === runId) setRun(r); });
    return () => { alive = false; un.then((f) => f()).catch(() => { /* already gone */ }); };
  }, [runId]);
  const p = useRunProgress(run);
  const transfers = useTransfers(runId);
  const live = !!run && !isTerminalRun(run.status);
  const [why, setWhy] = useState<string | null>(null);
  const failed = run?.status === "failed";
  useEffect(() => {
    if (!failed) return;
    let alive = true;
    api.runFailure(runId).then((f) => { if (alive) setWhy(f?.title ?? null); }, () => { /* the status alone still says it failed */ });
    return () => { alive = false; };
  }, [failed, runId]);
  const now = useNow(live);

  if (gone) return <p className="text-xs text-fg-subtle">Run <span className="font-mono">{runId}</span> was deleted.</p>;
  if (!run) return <div className="rounded-lg bg-surface px-4 py-3 shadow-sheet" aria-hidden><Skeleton className="h-3 w-48" /><Skeleton className="mt-2 h-2.5 w-32" /></div>;

  const accel = typeof run.handle?.accelerator === "string" ? acceleratorLabel(run.handle.accelerator) : null;
  const metrics = Object.entries(run.metrics ?? {}).filter(([k, v]) => k !== "step" && typeof v === "number").sort(([a], [b]) => metricOrder(a, b)).slice(0, 3);
  const took = run.startedAt ? (run.endedAt ?? now) - run.startedAt : live ? now - run.createdAt : null;
  const word = live ? (p ? STAGE[p.stage] : RUN_STATUS_TEXT[run.status]) : RUN_STATUS_TEXT[run.status];
  const stop = async () => {
    setBusy(true);
    setError(null);
    try { setRun(await api.cancelRun(run.id)); } catch (e) { setError(`Could not stop the run: ${errText(e)}`); } finally { setBusy(false); }
  };

  return (
    <section aria-label={`Run ${runLabel(run) || run.command}`} className="rounded-lg bg-surface px-4 py-3 shadow-sheet">
      <div className="flex min-w-0 items-center gap-2.5">
        <Dot tone={live ? (TONE[run.status] ?? "live") : TONE[run.status] ?? "neutral"} />
        <span className={cn("min-w-0 flex-1 truncate text-fg", runLabel(run) ? "text-[13px]" : "font-mono text-xs")} title={run.command}>{runLabel(run) || run.command}</span>
        {live && <Button size="sm" variant="ghost" loading={busy} onClick={() => void stop()}>{!busy && <Square className="size-3 fill-current" />} {isStopping(run) ? "End now" : "Stop"}</Button>}
        <Button size="sm" variant="ghost" onClick={() => { useRunChat.getState().setRun(run.id); useApp.getState().openPanel("ask"); }}>Ask</Button>
        <Button size="sm" variant="ghost" onClick={() => useApp.getState().openRun(run.id)}>Open run</Button>
      </div>
      <div className="tabular pl-4 text-xs text-fg-subtle">
        {[word, backendLabel(run.backend), run.gpu && run.backend === "kaggle" ? accel ?? "GPU" : null, took != null && took >= 1000 ? formatClock(took) : null].filter(Boolean).join(" · ")}
        {metrics.map(([k, v]) => <span key={k}> · {k} <span className="text-fg-muted">{fmtMetric(v)}</span></span>)}
      </div>
      {failed && why && <p className="mt-1 pl-4 text-xs text-fg-muted">{why}.</p>}
      {live && p?.reason && <p className="mt-1 pl-4 text-xs text-fg-muted">{p.reason}</p>}
      <QueueHelp run={run} className="mt-2 pl-4" />
      {live && <RunProgressLine p={p} className="mt-2 pl-4" />}
      {transfers.map((t) => <TransferRow key={t.id} t={t} className="mt-2 pl-4" />)}
      {live && !!p?.tail.length && (
        <div className="mt-2 pl-4 font-mono text-xs leading-5 text-fg-subtle" aria-label="Latest output">
          {p.tail.slice(-3).map((l, i) => <div key={i} className="truncate" title={l}>{l}</div>)}
        </div>
      )}
      <ErrorNote error={error} />
    </section>
  );
}
