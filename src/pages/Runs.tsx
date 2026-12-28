// Runs: a filterable list of the project's runs, and a detail pane with a status stepper,
// metrics, the resources the run actually used (CPU or GPU, never both) and a live log.
import { filesMissing, isStopping, kaggleTiming, shortDuration } from "../lib/kaggleTiming";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { openPath, openUrl } from "@tauri-apps/plugin-opener";
import {
  ArrowDown, Ban, Check, Copy, ExternalLink, FolderOpen, MessagesSquare, MoreHorizontal, Play, Plus, Search, Square, Trash2, TriangleAlert, UploadCloud, X,
  MessageCircleQuestion,
} from "lucide-react";
import {
  api, errText, events, type Chat, type MetricPoint, type ResourceSample, type ResourceSummary, type Run, type RunCheckpoint, type RunProgress, type RunStatus as RunState,
} from "../lib/api";
import { BackgroundRun, type BackgroundRunStatus } from "@/components/ui/chatcn/background-run";
import { useApp } from "../lib/store";
import { BACKEND_LABEL, backendLabel } from "../lib/labels";
import {
  RUN_STATUS_TEXT, acceleratorLabel, findChat, isTerminalRun, openChatAnywhere, openRunAnywhere, runLabel, useChatStatus, useLive,
} from "../lib/status";
import {
  Button, Dot, EmptyState, ErrorNote, IconButton, InlineConfirm, Input, Kbd, Notice, PageHeader, RelTime, SectionHeader, Segmented, Skeleton, Status, Toggle, Tooltip, cn,
  formatClock, formatDuration, formatTime, useNow, type SegmentedItem, type StatusTone, FOCUS_RING,
} from "../components/ui";
import { Modal } from "../components/dialog";
import { RunHealth } from "../components/RunHealth";
import { useRunChat } from "../lib/runChat";
import { MenuItem, MenuSeparator, Popover } from "../components/PermissionPicker";
import StatusBadge from "../components/StatusBadge";
import MetricChart, { METRIC_CHART_H, fmtMetric, metricOrder } from "../components/MetricChart";
import ResourceChart, { RESOURCE_CHART_H, isGpuSample } from "../components/ResourceChart";
import FailureDetails from "../components/FailureDetails";
import { QueueHelp, RunProgressLine, useRunProgress } from "../components/RunProgress";
import LaunchRunDialog from "../components/LaunchRunDialog";
import CompareRuns from "../components/CompareRuns";
import { QuotaMeter, useKaggleQuota } from "../components/setup/ComputeSetup";

/** A run "uses a GPU" when it asked for one on a cloud backend, or locally when this PC has one. */
function useRunGpu(r: { backend: string; gpu: boolean }): boolean {
  const localGpus = useLive((s) => s.compute?.gpus?.length ?? 0);
  return r.gpu && (r.backend !== "local" || localGpus > 0);
}

const isLive = (s: RunState) => !isTerminalRun(s);

/** Tone per run state; the words come from RUN_STATUS_TEXT so every screen says the same thing. */
const TONE: Record<RunState, StatusTone> = {
  submitting: "live", waiting_user: "warn", queued: "live", running: "live",
  succeeded: "good", diverged: "bad", failed: "bad", lost: "bad", cancelled: "neutral",
};
const statusOf = (s: RunState): { tone: StatusTone; label: string } => ({
  tone: TONE[s] ?? "neutral",
  label: RUN_STATUS_TEXT[s] ?? String(s),
});

/** A live run's state in chatcn BackgroundRun's words. Starting reads as running, with Preparing as its step. */
const CARD_STATUS: Record<RunState, BackgroundRunStatus> = {
  submitting: "running", waiting_user: "needs-input", queued: "queued", running: "running",
  succeeded: "done", diverged: "failed", failed: "failed", lost: "failed", cancelled: "cancelled",
};
const STAGE_WORD: Record<RunProgress["stage"], string> = {
  preparing: "Preparing", queued: "Waiting in the queue", running: "Running", finishing: "Finishing", done: "Done",
};

/** Fill of a stepper dot that reached a terminal state. */
const STEP_FILL: Record<StatusTone, string> = { good: "bg-good", warn: "bg-warn", bad: "bg-danger", neutral: "bg-fg-subtle", live: "bg-accent" };

/** A run's state as the shared Status (dot plus word). `detail` follows the word in subtle text. */
function RunStatus({ status, detail, title, className }: {
  status: RunState; detail?: ReactNode; title?: string; className?: string;
}) {
  const st = statusOf(status);
  return <Status tone={st.tone} detail={detail} title={title} className={className}>{st.label}</Status>;
}

/** Elapsed time: a ticking clock while live, the run's duration once it ended. */
function runElapsed(r: Run, now: number): string {
  if (isLive(r.status)) return formatClock(now - (r.startedAt ?? r.createdAt));
  return r.startedAt ? formatDuration(r.startedAt, r.endedAt ?? r.startedAt) : "";
}

function keyMetrics(m: Record<string, number> | null | undefined, n = 3) {
  const obj = m ?? {};
  const keys = Object.keys(obj).filter((k) => k !== "step" && typeof obj[k] === "number");
  keys.sort(metricOrder); // same order as the charts, so the row shows the first chart's metric
  return keys.slice(0, n).map((k) => [k, obj[k]] as const);
}

type Filter = "all" | "live" | "finished" | "failed";
const FILTER_OF = (s: RunState): Exclude<Filter, "all"> =>
  isLive(s) ? "live" : s === "failed" || s === "lost" || s === "diverged" ? "failed" : "finished";

/** Interpunct-separated meta line. */
function Meta({ items, className }: { items: ReactNode[]; className?: string }) {
  const shown = items.filter((x) => x != null && x !== false && x !== "");
  return (
    <span className={cn("flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1", className)}>
      {shown.map((it, i) => (
        <span key={i} className="inline-flex min-w-0 items-center gap-1.5">
          {i > 0 && <span aria-hidden className="text-fg-subtle/60">·</span>}
          {it}
        </span>
      ))}
    </span>
  );
}

// ---------- log viewer ----------

// What is drawn: the page lays this text out again on every new chunk, so megabytes make a busy run
// stutter. The whole log stays in the run folder.
const LOG_CAP = 512 * 1024;

function capText(s: string): [string, boolean] {
  if (s.length <= LOG_CAP) return [s, false];
  let cut = s.slice(s.length - LOG_CAP);
  const nl = cut.indexOf("\n");
  if (nl >= 0 && nl < 4096) cut = cut.slice(nl + 1);
  return [cut, true];
}

function LogViewer({ run, onOpenExternal }: { run: Run; onOpenExternal: () => void }) {
  const [text, setText] = useState("");
  const [truncated, setTruncated] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [follow, setFollow] = useState(true);
  const offset = useRef(0);
  const inflight = useRef(false);
  const again = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const box = useRef<HTMLPreElement>(null);
  const alive = useRef(true);

  const fetchMore = useCallback(async () => {
    if (inflight.current) { again.current = true; return; }
    inflight.current = true;
    try {
      do {
        again.current = false;
        let first = offset.current === 0;
        let dropPartial = false;
        let acc = "";
        for (let i = 0; i < 64; i++) {
          const chunk = await api.getRunLog(run.id, offset.current);
          if (!alive.current) return;
          if (first && chunk.size > LOG_CAP && offset.current === 0) {
            // Skip straight to the tail of very large logs.
            offset.current = chunk.size - LOG_CAP;
            setTruncated(true);
            first = false;
            dropPartial = true;
            continue;
          }
          first = false;
          let piece = chunk.text;
          if (dropPartial) {
            // We started mid-file: drop the partial first line.
            const nl = piece.indexOf("\n");
            piece = nl >= 0 ? piece.slice(nl + 1) : "";
            dropPartial = nl < 0;
          }
          acc += piece;
          const advanced = chunk.offset > offset.current;
          offset.current = chunk.offset;
          if (!advanced || chunk.offset >= chunk.size) break;
        }
        if (acc) {
          setText((prev) => {
            const [t, cut] = capText(prev + acc);
            if (cut) setTruncated(true);
            return t;
          });
        }
        setError(null);
      } while (again.current && alive.current);
    } catch (e) {
      if (alive.current) setError(`Could not read the log: ${errText(e)}`);
    } finally {
      inflight.current = false;
      if (alive.current) setLoaded(true);
    }
  }, [run.id]);

  useEffect(() => {
    alive.current = true;
    fetchMore();
    const un = events.onRunLog(({ runId, replaced }) => {
      if (runId !== run.id) return;
      // The full log took the place of the live one: read it from the start.
      if (replaced) { offset.current = 0; setText(""); setTruncated(false); }
      if (timer.current) return;
      timer.current = setTimeout(() => { timer.current = null; fetchMore(); }, 250);
    });
    return () => {
      alive.current = false;
      if (timer.current) clearTimeout(timer.current);
      un.then((f) => f()).catch(() => { /* already gone */ });
    };
  }, [run.id, fetchMore]);

  // Final flush when the run changes status (e.g. remote logs arriving at the end).
  useEffect(() => { fetchMore(); }, [run.status, fetchMore]);

  useLayoutEffect(() => {
    if (follow && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [text, follow]);

  const onScroll = () => {
    const el = box.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    if (!atBottom && follow) setFollow(false);
    else if (atBottom && !follow) setFollow(true);
  };

  const [copied, setCopied] = useState(false);
  const copyLog = async () => {
    try { await navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 1400); } catch { /* clipboard unavailable */ }
  };

  const remoteWaiting = !text && loaded && isLive(run.status) && run.backend === "kaggle";

  return (
    <section aria-labelledby={`log-${run.id}`}>
      <SectionHeader
        id={`log-${run.id}`}
        title="Log"
        actions={
          <>
            {truncated && (
              <span className="pr-1 text-[11px] text-fg-subtle" title="Showing the end of a long log. Open the run folder for all of it.">Last {LOG_CAP / 1024} KB</span>
            )}
            <IconButton label={copied ? "Copied" : "Copy log"} onClick={() => void copyLog()} disabled={!text}>
              {copied ? <Check className="size-4 text-good" /> : <Copy className="size-4" />}
            </IconButton>
            <label className="flex cursor-pointer select-none items-center gap-2 pl-2 text-xs text-fg-muted">
              Follow <Toggle checked={follow} onChange={setFollow} label="Follow log" />
            </label>
          </>
        }
      />
      {error && <div className="mb-3"><ErrorNote error={error} /></div>}
      {remoteWaiting ? (
        <div className="flex h-[420px] animate-lf-fade flex-col items-center justify-center gap-3 rounded-xl bg-surface-2 px-6">
          <div className="space-y-1">
            <p className="text-center text-xs text-fg-muted">The log appears once the notebook starts on Kaggle.</p>
            <p className="text-center text-xs text-fg-subtle">
              If Kaggle doesn't stream it, the log arrives when the run finishes. You can leave this page.
            </p>
          </div>
          {run.externalUrl && (
            <Button onClick={onOpenExternal}><ExternalLink className="size-3.5" /> Open in Kaggle</Button>
          )}
        </div>
      ) : (
        <div className="relative">
          <pre
            ref={box}
            onScroll={onScroll}
            tabIndex={0}
            aria-label="Run log"
            className="h-[420px] overflow-auto whitespace-pre-wrap break-all rounded-xl bg-surface-2 px-4 py-3 font-mono text-xs leading-[1.6] text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
          >
            {text || (
              <span className="text-fg-subtle">
                {!loaded ? "Loading log…" : isLive(run.status) ? "Waiting for output…" : "This run produced no log output."}
              </span>
            )}
          </pre>
          {!follow && text && (
            <button
              type="button"
              onClick={() => setFollow(true)}
              className={`absolute bottom-3 right-4 inline-flex h-7 origin-bottom-right animate-lf-pop items-center gap-1.5 rounded-lg bg-raised px-2.5 text-xs font-medium text-fg shadow-pop transition-[background-color,transform] duration-150 hover:bg-surface-2 active:scale-[0.98] ${FOCUS_RING}`}
            >
              <ArrowDown className="size-3.5" /> Jump to latest
            </button>
          )}
        </div>
      )}
    </section>
  );
}

// ---------- status stepper ----------

type StepState = "done" | "current" | "pending" | "skipped";

function Timeline({ run, now, p }: { run: Run; now: number; p: RunProgress | null }) {
  const idx = run.status === "submitting" || run.status === "waiting_user" ? 0 : run.status === "queued" ? 1 : run.status === "running" ? 2 : 3;
  const terminal = idx === 3;
  const st = statusOf(run.status);
  const kt = kaggleTiming(run, now);
  const finishing = p?.stage === "finishing";
  const steps: { label: string; time?: number | null; state: StepState; tone?: StatusTone; extra?: string }[] = [
    { label: run.status === "waiting_user" ? RUN_STATUS_TEXT.waiting_user : idx === 0 ? "Preparing" : "Prepared", time: run.createdAt, state: idx === 0 ? "current" : "done" },
    {
      label: "Queued", state: idx === 1 ? "current" : idx > 1 ? (run.startedAt || run.backend !== "local" ? "done" : "skipped") : "pending",
      extra: kt?.queueMs != null ? (kt.waiting ? `${shortDuration(kt.queueMs)} so far` : `Waited ${shortDuration(kt.queueMs)}`) : undefined,
    },
    {
      label: finishing ? "Finishing" : "Running", time: run.startedAt,
      state: idx === 2 ? "current" : terminal ? (run.startedAt ? "done" : "skipped") : "pending",
      extra: idx === 2 && run.startedAt ? formatClock(now - run.startedAt) : terminal && run.startedAt && run.endedAt ? formatDuration(run.startedAt, run.endedAt) : undefined,
    },
    { label: terminal ? st.label : "Finished", time: run.endedAt, state: terminal ? "done" : "pending", tone: terminal ? st.tone : undefined },
  ];
  return (
    <div>
      <ol className="grid grid-cols-4" aria-label="Run progress">
        {steps.map((s, i) => {
          const next = steps[i + 1];
          const reached = next && (next.state === "done" || next.state === "current");
          return (
            <li key={i} className="min-w-0" aria-current={s.state === "current" ? "step" : undefined}>
              <div className="flex h-2 items-center">
                <span
                  aria-hidden
                  className={cn(
                    "size-2 shrink-0 rounded-full transition-colors duration-200",
                    s.state === "done" && (s.tone ? STEP_FILL[s.tone] : "bg-fg-muted"),
                    s.state === "current" && "bg-accent",
                    s.state === "pending" && "border border-border-strong bg-bg",
                    s.state === "skipped" && "bg-surface-3",
                  )}
                />
                {next && <span aria-hidden className={cn("mx-2 h-px flex-1 transition-colors duration-200", reached ? "bg-fg-subtle/50" : "bg-border")} />}
              </div>
              <div className="mt-2 min-w-0 pr-3">
                <div
                  className={cn(
                    "truncate text-xs leading-5",
                    s.state === "pending" || s.state === "skipped" ? "text-fg-subtle" : "text-fg",
                    s.state === "current" && "font-medium",
                    s.state === "done" && s.tone === "bad" && "text-danger",
                    s.state === "done" && s.tone === "warn" && "text-warn",
                  )}
                  title={s.label}
                >
                  {s.label}
                </div>
                <div className="tabular truncate text-[11px] leading-4 text-fg-subtle" title={s.time ? new Date(s.time).toLocaleString() : undefined}>
                  {s.state === "skipped" ? "Skipped" : s.time ? formatTime(s.time) : s.state === "current" ? "Now" : "\u00a0"}
                </div>
                {s.extra && <div className={cn("tabular truncate text-[11px] leading-4", s.state === "current" ? "text-accent" : "text-fg-muted")}>{s.extra}</div>}
              </div>
            </li>
          );
        })}
      </ol>
      {/* While live, the reason and the progress bar are on the run card above. */}
      <QueueHelp run={run} className="mt-3" />
      <RunProgressLine p={p} bar={terminal} className="mt-3 max-w-md" />
      {kt && !terminal && kt.checkedAt != null && (
        <p className="mt-3 flex items-center gap-2 text-xs text-fg-subtle">
          <span className="tabular">Kaggle was asked {shortDuration(Math.max(0, now - kt.checkedAt))} ago.</span>
          <CheckNow runId={run.id} checkedAt={kt.checkedAt} />
        </p>
      )}
      {kt && !terminal && kt.failures > 0 && (
        <p className="mt-4 text-xs leading-relaxed text-fg-subtle" title={kt.lastError ?? undefined}>
          {kt.failures} of {kt.checks} status checks failed{kt.lastError ? ` (last: ${kt.lastError.slice(0, 120)})` : ""}. Labmoss keeps retrying with backoff.
        </p>
      )}
    </div>
  );
}

/** Ask Kaggle now instead of at the next check. Busy until an answer came in. */
function CheckNow({ runId, checkedAt }: { runId: string; checkedAt: number }) {
  const [asked, setAsked] = useState<number | null>(null);
  const busy = asked === checkedAt;
  useEffect(() => {
    if (!busy) return;
    const t = window.setTimeout(() => setAsked(null), 30_000);
    return () => window.clearTimeout(t);
  }, [busy]);
  const ask = () => {
    setAsked(checkedAt);
    api.checkRun(runId).then((ok) => { if (!ok) setAsked(null); }).catch(() => setAsked(null));
  };
  return <Button size="sm" variant="ghost" loading={busy} onClick={ask}>Check now</Button>;
}

// ---------- detail ----------

function ChatLink({ chatId }: { chatId: string }) {
  const [chat, setChat] = useState<Chat | null | undefined>(undefined);
  const status = useChatStatus(chatId);
  useEffect(() => {
    let alive = true;
    findChat(chatId).then((c) => { if (alive) setChat(c); }).catch(() => { if (alive) setChat(null); });
    return () => { alive = false; };
  }, [chatId]);
  const open = () => { openChatAnywhere(chatId).catch(() => useApp.getState().openChat(chatId)); };
  if (chat === null) {
    return <span className="inline-flex items-center gap-1.5 text-xs text-fg-subtle"><MessagesSquare className="size-3.5 shrink-0" /> Launched from a chat that no longer exists</span>;
  }
  const chatTitle = chat ? chat.title || "Untitled chat" : "a chat";
  return (
    <span className="inline-flex min-w-0 items-center gap-3">
      <button
        type="button"
        onClick={open}
        className={`group inline-flex min-w-0 items-center gap-1.5 rounded-md text-xs text-fg-muted transition-colors duration-150 hover:text-fg ${FOCUS_RING}`}
        title={`Open “${chatTitle}”`}
      >
        <MessagesSquare className="size-3.5 shrink-0" />
        <span className="truncate">
          Launched from <span className="text-accent underline-offset-2 group-hover:underline">{chatTitle}</span>
        </span>
      </button>
      <StatusBadge status={status} showMessage />
    </span>
  );
}

function CopyId({ id }: { id: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Tooltip content={copied ? "Copied" : "Copy run id"} side="bottom" className="min-w-0">
    <button
      type="button"
      onClick={async () => {
        try { await navigator.clipboard.writeText(id); setCopied(true); setTimeout(() => setCopied(false), 1400); } catch { /* clipboard unavailable */ }
      }}
      aria-label={`Copy run id ${id}`}
      className={`group inline-flex min-w-0 items-center gap-1 rounded-md font-mono text-[11px] text-fg-subtle transition-colors duration-150 hover:text-fg ${FOCUS_RING}`}
    >
      <span className="truncate">{id}</span>
      {copied ? <Check className="size-3 shrink-0 text-good" /> : <Copy className="size-3 shrink-0 opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-visible:opacity-100" />}
    </button>
    </Tooltip>
  );
}

function KaggleQuotaHint() {
  const { quota, loading } = useKaggleQuota(true);
  if (loading && !quota) return <Skeleton className="h-4 w-64" />;
  if (!quota) return null;
  return <QuotaMeter quota={quota} compact />;
}

/** Kaggle accelerator recorded for the run (handle.accelerator), as a plain label. */
function runAccelerator(run: Run): string | null {
  if (run.backend !== "kaggle" || !run.gpu) return null;
  const a = run.handle?.["accelerator"];
  return acceleratorLabel(typeof a === "string" && a ? a : null);
}

const sampleKey = (s: ResourceSample) => `${s.t}:${s.gpuIndex ?? "-"}:${s.source}`;

/** CPU/RAM for CPU runs, GPU activity for Kaggle GPU runs; live via "run://resources". */
export function ResourcesPanel({ run, now, bare }: { run: Run; now: number; bare?: boolean }) {
  const [samples, setSamples] = useState<ResourceSample[]>([]);
  const [summary, setSummary] = useState<ResourceSummary | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);
  const refetch = useRef<ReturnType<typeof setTimeout> | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await api.getRunResources(run.id);
      if (!alive.current) return;
      setSamples(r.samples ?? []);
      setSummary(r.summary ?? null);
      setError(null);
    } catch (e) {
      if (alive.current) setError(`Could not read the resource record: ${errText(e)}`);
    } finally {
      if (alive.current) setLoaded(true);
    }
  }, [run.id]);

  useEffect(() => {
    alive.current = true;
    void load();
    const un = events.onRunResources(({ runId, samples: fresh }) => {
      if (runId !== run.id) return;
      // Empty samples = the backend replaced the record ("reload this run").
      if (!fresh?.length) { void load(); return; }
      // Kaggle's live log replays from the start on reconnect: dedupe by time + GPU.
      setSamples((prev) => {
        const seen = new Set(prev.map(sampleKey));
        const add = fresh.filter((s) => !seen.has(sampleKey(s)));
        return add.length ? [...prev, ...add].sort((a, b) => a.t - b.t) : prev;
      });
      // The summary (averages, energy) is computed by the backend: refresh it at most every 10 s.
      if (!refetch.current) refetch.current = setTimeout(() => { refetch.current = null; void load(); }, 10_000);
    });
    return () => {
      alive.current = false;
      if (refetch.current) clearTimeout(refetch.current);
      refetch.current = null;
      un.then((f) => f()).catch(() => { /* already gone */ });
    };
  }, [run.id, load]);

  // The full record (Kaggle downloads it at the end) lands when the run finishes.
  useEffect(() => { if (!isLive(run.status)) void load(); }, [run.status, load]);

  const askedGpu = run.backend === "kaggle" && run.gpu;
  // Label what the run actually used once samples exist; before that, what it asked for.
  const hasGpuSamples = samples.some(isGpuSample);
  const noGpuAssigned = askedGpu && !hasGpuSamples && (samples.length > 0 || summary?.kind === "cpu");
  const gpu = askedGpu && !noGpuAssigned;
  const body = (
    <>
      {!loaded ? (
        // Shaped like ResourceChart: a row of stats, then the chart grid at the real chart height.
        <div className="space-y-6" aria-hidden>
          <div className="grid gap-x-6 gap-y-4" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(150px, 1fr))" }}>
            {[0, 1, 2].map((i) => (
              <div key={i}>
                <div className="flex h-4 items-center"><Skeleton className="h-2.5 w-16" /></div>
                <div className="mt-1 flex h-5 items-center"><Skeleton className="h-3 w-20" /></div>
              </div>
            ))}
          </div>
          <div className="grid gap-x-8 gap-y-6" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(240px, 1fr))" }}>
            {[0, 1].map((i) => (
              <div key={i}>
                <div className="mb-2 flex h-5 items-center"><Skeleton className="h-3 w-24" /></div>
                <div style={{ height: RESOURCE_CHART_H }}><Skeleton className="size-full rounded-lg" /></div>
              </div>
            ))}
          </div>
        </div>
      ) : error && !samples.length ? (
        <ErrorNote error={error} />
      ) : (
        <>
          {/* A failed refresh over samples already shown: keep the chart, flag the error. */}
          {error && <div className="mb-3"><ErrorNote error={error} /></div>}
          <ResourceChart run={run} samples={samples} summary={summary} accelerator={runAccelerator(run)} now={now} />
        </>
      )}
    </>
  );
  if (bare) return <div className="space-y-3">{body}</div>;
  const where = gpu
    ? runAccelerator(run) ?? "Kaggle GPU"
    : noGpuAssigned
      ? "Kaggle CPU, no GPU was assigned"
      : run.backend === "kaggle" ? "Kaggle CPU" : BACKEND_LABEL.local;
  return (
    <section aria-labelledby={`res-${run.id}`}>
      <SectionHeader id={`res-${run.id}`} title={<>Resources<span className="font-normal" title={where}>· {where}</span></>} />
      {body}
    </section>
  );
}

function RunDetail({ run, onDeleted, onChanged, onAgain }: {
  run: Run; onDeleted: (id: string) => void; onChanged: (r: Run) => void; onAgain: (r: Run) => void;
}) {
  const usesGpu = useRunGpu(run);
  const railOpen = useApp((s) => s.panel === "tasks");
  const [points, setPoints] = useState<MetricPoint[]>([]);
  const [metricsLoaded, setMetricsLoaded] = useState(false);
  const [metricsError, setMetricsError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmDel, setConfirmDel] = useState(false);
  const moreRef = useRef<HTMLButtonElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const live = isLive(run.status);
  const now = useNow(live);
  const p = useRunProgress(run);

  const metricsTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pointsRef = useRef(0);
  const loadMetrics = useCallback((more = false) => {
    const from = more ? pointsRef.current : 0;
    api.getRunMetrics(run.id, from)
      .then((p) => {
        setMetricsError(null);
        if (from && pointsRef.current !== from) return; // another load was quicker
        pointsRef.current = from + p.length;
        if (!from) setPoints(p);
        else if (p.length) setPoints((old) => [...old, ...p]);
      })
      .catch((e) => setMetricsError(`Could not read the metrics: ${errText(e)}`))
      .finally(() => setMetricsLoaded(true));
  }, [run.id]);

  // New points arrive through the throttled run-log reload below, not on every run update.
  useEffect(() => { loadMetrics(); }, [loadMetrics, run.status]);
  useEffect(() => {
    const un = events.onRunLog(({ runId }) => {
      if (runId !== run.id || metricsTimer.current) return;
      // Reading every point again costs more the longer the run is: long runs are read less often.
      const wait = Math.min(15_000, 1500 + pointsRef.current / 4);
      metricsTimer.current = setTimeout(() => { metricsTimer.current = null; loadMetrics(true); }, wait);
    });
    return () => {
      if (metricsTimer.current) clearTimeout(metricsTimer.current);
      metricsTimer.current = null;
      un.then((f) => f()).catch(() => { /* already gone */ });
    };
  }, [run.id, loadMetrics]);

  const act = async (name: string, fn: () => Promise<void>) => {
    setBusy(name);
    setError(null);
    try { await fn(); } catch (e) { setError(errText(e)); } finally { setBusy(null); }
  };

  // A stopped run that saved a checkpoint can go on from its step.
  const [checkpoint, setCheckpoint] = useState<RunCheckpoint | null>(null);
  const [askResume, setAskResume] = useState(false);
  const canResume = !live && run.backend !== "colab" && run.status !== "succeeded";
  useEffect(() => {
    let alive = true;
    setCheckpoint(null);
    if (canResume) api.runCheckpoint(run.id).then((c) => { if (alive) setCheckpoint(c); }).catch(() => { /* no button */ });
    return () => { alive = false; };
  }, [run.id, canResume]);
  const resume = () => act("resume", async () => {
    const next = await api.launchRun({
      projectId: run.projectId, backend: run.backend, command: run.command, gpu: run.gpu, accelerator: typeof run.handle?.accelerator === "string" ? run.handle.accelerator : undefined,
      chatId: run.chatId ?? undefined, note: title || undefined, resumeFrom: run.id,
      resumeOk: checkpoint && !checkpoint.own ? checkpoint.path : undefined,
    });
    onChanged(next);
    useApp.getState().openRun(next.id);
  });

  const openFolder = () => act("folder", async () => {
    const p = await api.runDirPath(run.id);
    await openPath(p);
  });
  const openExternal = () => {
    const url = run.externalUrl;
    if (url && /^https?:\/\//i.test(url)) void act("ext", () => openUrl(url));
  };

  const title = runLabel(run);
  const hubRaw = (run.handle as { hf?: { url?: unknown; repo?: unknown } }).hf;
  const hub = hubRaw && typeof hubRaw.url === "string" && /^https:\/\/huggingface\.co\//.test(hubRaw.url)
    ? { url: hubRaw.url, repo: String(hubRaw.repo ?? "") }
    : null;
  const where = run.backend === "kaggle" ? "Kaggle" : run.backend === "colab" ? "Colab" : "browser";
  const menu = (fn: () => void) => () => { setMenuOpen(false); fn(); };

  const deleting = busy === "delete";

  // The run's actions: on the live run card, or next to the title once it ended.
  const actions = (
    <>
        <Tooltip content="Ask questions about this run, or have it analyzed. Nothing is started or changed." side="bottom" align="end">
          <Button size="sm" onClick={() => { useRunChat.getState().setRun(run.id); useApp.getState().openPanel("ask"); }}>
            <MessageCircleQuestion className="size-3.5" /> Ask
          </Button>
        </Tooltip>
        {live && (
          <Button size="sm" variant="danger" loading={busy === "cancel"} disabled={!!busy} onClick={() => act("cancel", async () => onChanged(await api.cancelRun(run.id)))}>
            {busy !== "cancel" && <Square className="size-3.5 fill-current" />} {isStopping(run) ? "End now, without its files" : "Stop run"}
          </Button>
        )}
        {filesMissing(run) && (
          <Tooltip content="Its files are still on Kaggle. Download them again." side="bottom" align="end">
            <Button size="sm" loading={busy === "fetch"} disabled={!!busy} onClick={() => act("fetch", async () => { await api.checkRun(run.id); })}>Get results</Button>
          </Tooltip>
        )}
        {checkpoint?.step != null && (
          <Tooltip content={`Trains only the steps that are left. Checkpoint: ${checkpoint.path}`} side="bottom" align="end">
            <Button size="sm" loading={busy === "resume"} disabled={!!busy} onClick={() => (checkpoint.own ? void resume() : setAskResume(true))}>
              {busy !== "resume" && <Play className="size-3.5" />} Resume from step {checkpoint.step.toLocaleString()}
            </Button>
          </Tooltip>
        )}
        {askResume && checkpoint && (
          <Modal
            title="Load this checkpoint?"
            onClose={() => setAskResume(false)}
            footer={<>
              <Button variant="ghost" onClick={() => setAskResume(false)}>Cancel</Button>
              <Button variant="primary" onClick={() => { setAskResume(false); void resume(); }}>Load and resume</Button>
            </>}
          >
            <p className="text-[13px] text-fg-muted">This file is not in the run's own output folder. Loading a checkpoint can run code, so continue only if you know it.</p>
            <p className="mt-2 break-all rounded-lg bg-chrome px-3 py-2 font-mono text-xs text-fg">{checkpoint.path}</p>
          </Modal>
        )}
        {run.externalUrl && (
          <Button size="sm" onClick={openExternal}>
            <ExternalLink className="size-3.5" /> Open in {where}
          </Button>
        )}
        {hub ? (
          <Tooltip content={hub.repo ? `Pushed to ${hub.repo}` : "Pushed to the Hugging Face Hub"} side="bottom" align="end">
            <Button size="sm" onClick={() => void act("hub", () => openUrl(hub.url))}>
              <ExternalLink className="size-3.5" /> View on the Hub
            </Button>
          </Tooltip>
        ) : !live && (
          <Tooltip content="Upload the run card, metrics, log and outputs (models, checkpoints) to the project's Hugging Face repo" side="bottom" align="end">
            <Button
              size="sm"
              loading={busy === "push"}
              disabled={!!busy}
              onClick={() => act("push", async () => { await api.hfPushRun(run.id); onChanged(await api.getRun(run.id)); })}
            >
              {busy !== "push" && <UploadCloud className="size-3.5" />} Push to Hub
            </Button>
          </Tooltip>
        )}
        <Tooltip content="More actions" align="end" suppress={menuOpen} className="min-w-0">
          <Popover
            open={menuOpen}
            onOpenChange={setMenuOpen}
            trigger={<MoreHorizontal className="size-4" />}
            triggerLabel="More actions"
            triggerSize="icon"
            triggerRef={moreRef}
            side="bottom"
            align="end"
            panelClass="w-64"
          >
            <MenuItem icon={<Play />} label="Run again with changes" hint="Opens New run with this command, to edit or to sweep" onSelect={menu(() => onAgain(run))} />
            <MenuItem icon={<FolderOpen />} label="Open run folder" disabled={!!busy} onSelect={menu(() => void openFolder())} />
            {live && (
              <MenuItem
                icon={<Ban />}
                label="Abandon"
                hint="Stop tracking this run without contacting the backend"
                disabled={!!busy}
                onSelect={menu(() => void act("abandon", async () => onChanged(await api.abandonRun(run.id))))}
              />
            )}
            <MenuSeparator />
            <MenuItem
              icon={<Trash2 />}
              tone="danger"
              label="Delete run…"
              hint={live ? "Stops tracking it and removes its files" : undefined}
              disabled={!!busy}
              onSelect={menu(() => setConfirmDel(true))}
            />
          </Popover>
        </Tooltip>
    </>
  );
  // The backend's own status line. Not the log tail: it changes every few seconds and the card's step
  // line crossfades on each change; the log is right below.
  const step = p?.reason || (p ? STAGE_WORD[p.stage] : run.status === "submitting" ? "Preparing" : undefined);
  const context = [
    backendLabel(run.backend),
    usesGpu ? runAccelerator(run) ?? "GPU" : run.backend === "colab" ? null : "CPU only",
  ].filter(Boolean).join(" · ");


  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto max-w-[1040px] space-y-8 px-8 pb-16 pt-1">
        <header className="space-y-4">
          {live ? (
            <BackgroundRun
              title={<span title={title || run.command}>{title || run.command}</span>}
              context={context}
              status={CARD_STATUS[run.status] ?? "running"}
              step={step}
              request={run.status === "waiting_user" ? (run.backend === "colab" ? "Colab is waiting for you to start the notebook" : "Waiting for an action on the backend") : undefined}
              steps={p?.step != null && p.total ? { done: p.step, total: p.total } : undefined}
              startedAt={run.startedAt ?? run.createdAt}
              actions={
                <div className="flex w-full min-w-0 flex-wrap items-center justify-end gap-2">
                  <span className="mr-auto min-w-0"><CopyId id={run.id} /></span>
                  {actions}
                </div>
              }
            />
          ) : (
          <div className="flex items-start gap-4">
            <div className="min-w-0 flex-1">
              <h2
                className={cn("truncate font-semibold leading-7 text-fg", title ? "text-[15px]" : "font-mono text-[13px]")}
                title={title || run.command}
              >
                {title || run.command}
              </h2>
              <Meta
                className="mt-0.5 text-xs text-fg-muted"
                items={[
                  <RunStatus key="s" status={run.status} />,
                  backendLabel(run.backend),
                  usesGpu ? runAccelerator(run) ?? "GPU" : run.backend === "colab" ? null : "CPU only",
                  // Only worth stating when it adds something: non-zero, or at odds with the status.
                  run.exitCode != null && (run.exitCode !== 0 || run.status === "failed" || run.status === "lost") && (
                    <span key="e" className={cn("tabular", run.exitCode === 0 ? "text-fg-muted" : "text-danger")}>Exit code {run.exitCode}</span>
                  ),
                  <CopyId key="id" id={run.id} />,
                ]}
              />
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {actions}
            </div>
          </div>
          )}

          {(run.status === "failed" || run.status === "lost" || run.status === "diverged") && (
            <section aria-label="Why it failed" className="rounded-lg bg-surface px-4 py-3 shadow-sheet empty:hidden">
              <FailureDetails runId={run.id} />
            </section>
          )}

          <RunHealth runId={run.id} status={run.status} />

          {confirmDel && (
            <InlineConfirm
              question="Delete this run?"
              consequence={live
                ? "Labmoss stops tracking it and removes its folder, log and metrics. This cannot be undone."
                : "Its folder, log and metrics are removed. This cannot be undone."}
              verb="Delete run"
              busy={deleting}
              onConfirm={() => act("delete", async () => { await api.deleteRun(run.id); onDeleted(run.id); })}
              onCancel={() => setConfirmDel(false)}
              returnFocus={() => moreRef.current}
            />
          )}

          {title && (
            <code className="block truncate rounded-lg bg-surface-2 px-3 py-2 font-mono text-xs leading-5 text-fg-muted" title={run.command}>
              {run.command}
            </code>
          )}

          <div className="pt-2">
            <Timeline run={run} now={now} p={p} />
          </div>

          {(run.chatId || (run.backend === "kaggle" && run.gpu && !railOpen)) && (
            <div className={cn("flex flex-wrap items-center gap-x-6 gap-y-2", run.chatId ? "justify-between" : "justify-end")}>
              {run.chatId && <ChatLink chatId={run.chatId} />}
              {run.backend === "kaggle" && run.gpu && !railOpen && <KaggleQuotaHint />}
            </div>
          )}

          {(error || run.status === "waiting_user") && (
            <div className="space-y-2">
              <ErrorNote error={error} />
              {run.status === "waiting_user" && run.backend === "colab" && (
                <Notice tone="warn" icon={<TriangleAlert />} role="status">
                  <div className="text-[13px] font-medium leading-5 text-fg">Colab is waiting for you</div>
                  <p className="text-fg-muted">
                    Open the notebook{run.externalUrl ? " with Open in Colab" : ""}, pick a GPU runtime (Runtime → Change runtime type), then choose{" "}
                    <span className="font-medium text-fg">Runtime → Run all</span>. Labmoss picks up logs and metrics from Drive about every 15 seconds.
                  </p>
                </Notice>
              )}
              {run.status === "waiting_user" && run.backend !== "colab" && (
                <Notice tone="warn" icon={<TriangleAlert />} role="status">This run is waiting for an action on the backend.</Notice>
              )}
            </div>
          )}
        </header>

        <section aria-labelledby={`met-${run.id}`}>
          {!metricsLoaded ? (
            <>
              <SectionHeader id={`met-${run.id}`} title="Metrics" />
              <div className="grid gap-x-8 gap-y-6" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(260px, 1fr))" }} aria-hidden>
                {[0, 1].map((i) => (
                  <div key={i} className="space-y-2">
                    <div className="flex justify-between"><Skeleton className="h-3 w-20" /><Skeleton className="h-3 w-12" /></div>
                    <div style={{ height: METRIC_CHART_H }}><Skeleton className="size-full rounded-lg" /></div>
                  </div>
                ))}
              </div>
            </>
          ) : (
            <MetricChart points={points} title="Metrics" titleId={`met-${run.id}`} error={metricsError} />
          )}
        </section>
        {run.backend !== "colab" && !railOpen && <ResourcesPanel run={run} now={now} />}
        <LogViewer run={run} onOpenExternal={openExternal} />
      </div>
    </div>
  );
}

// ---------- list ----------

/** The row's status word, coloured the way Status colours it (header, rail). */
const ROW_WORD: Record<StatusTone, string> = { live: "text-accent", good: "text-fg-muted", bad: "text-danger", warn: "text-warn", neutral: "text-fg-muted" };

function RunRow({ r, selected, now, onOpen, picked }: {
  r: Run; selected: boolean; now: number; onOpen: (e: { ctrlKey: boolean; metaKey: boolean }) => void;
  /** Compare mode: whether this run is one of those compared. Undefined outside compare mode. */
  picked?: boolean;
}) {
  const usesGpu = useRunGpu(r);
  const km = keyMetrics(r.metrics, 1);
  const note = runLabel(r);
  const live = isLive(r.status);
  const st = statusOf(r.status);
  const kt = r.status === "queued" ? kaggleTiming(r, now) : null;
  const word = kt?.waiting && kt.queueMs != null ? `${st.label} ${shortDuration(kt.queueMs)}` : st.label;
  const took = !live && r.startedAt ? formatDuration(r.startedAt, r.endedAt ?? r.startedAt) : "";
  const when = r.endedAt ?? r.createdAt;
  return (
    <button
      type="button"
      role="option"
      aria-selected={selected}
      data-run={r.id}
      tabIndex={selected ? 0 : -1}
      onClick={onOpen}
      className={cn(
        `lf-row block w-full rounded-lg px-3 py-1 text-left transition-colors duration-150 ${FOCUS_RING}`,
        selected ? "bg-surface-2" : "hover:bg-surface-2",
      )}
    >
      <div className="flex items-center gap-2 leading-5">
        {picked == null ? <Dot tone={st.tone} pulse={live} /> : (
          <span aria-hidden className={cn("flex size-3.5 shrink-0 items-center justify-center rounded border", picked ? "border-accent bg-accent text-white" : "border-border-strong")}>
            {picked && <Check className="size-3" strokeWidth={3} />}
          </span>
        )}
        <span className={cn("min-w-0 flex-1 truncate text-fg", note ? "text-[13px]" : "font-mono text-xs")} title={note || r.command}>
          {note || r.command}
        </span>
        {live ? (
          <span className="tabular min-w-7 shrink-0 text-right text-[11px] text-accent" title={`Elapsed · started ${new Date(r.startedAt ?? r.createdAt).toLocaleString()}`}>
            {runElapsed(r, now)}
          </span>
        ) : (
          <RelTime ms={when} now={now} />
        )}
      </div>
      <div className="flex min-w-0 items-center gap-1.5 pl-3.5 text-xs leading-4 text-fg-subtle">
        <span className={cn("shrink-0", ROW_WORD[st.tone])} title={took ? `Took ${took}` : undefined}>{word}</span>
        <span aria-hidden className="text-fg-subtle/60">·</span>
        <span className="shrink-0">{backendLabel(r.backend)}</span>
        {usesGpu && (
          <>
            <span aria-hidden className="text-fg-subtle/60">·</span>
            <span className="shrink-0">{runAccelerator(r) ?? "GPU"}</span>
          </>
        )}
        {km.length > 0 && (
          <>
            <span aria-hidden className="text-fg-subtle/60">·</span>
            <span className="tabular min-w-0 truncate" title={`${km[0][0]} ${km[0][1]}`}>
              {km[0][0]} <span className="text-fg-muted">{fmtMetric(km[0][1])}</span>
            </span>
          </>
        )}
        {r.chatId && <MessagesSquare className="ml-auto size-3 shrink-0" aria-label="Launched from a chat" />}
      </div>
    </button>
  );
}

function ListSkeleton() {
  return (
    <div aria-hidden className="space-y-px">
      {[0, 1, 2, 3, 4, 5].map((i) => (
        <div key={i} className="px-3 py-1">
          <div className="flex h-5 items-center gap-2">
            <Skeleton className="size-1.5 rounded-full" />
            <Skeleton className={cn("h-3", i % 2 ? "w-3/5" : "w-4/5")} />
            <span className="flex-1" />
            <Skeleton className="h-2.5 w-6" />
          </div>
          <div className="flex h-4 items-center pl-3.5">
            <Skeleton className="h-2.5 w-2/5" />
          </div>
        </div>
      ))}
    </div>
  );
}

function DetailSkeleton() {
  return (
    <div className="mx-auto w-full max-w-[1040px] space-y-8 px-8 pt-1" aria-hidden>
      <div className="space-y-2 pt-1">
        <Skeleton className="h-5 w-2/5" />
        <Skeleton className="h-3 w-1/3" />
      </div>
      <div className="grid grid-cols-4">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="space-y-2 pr-3">
            <Skeleton className="size-2 rounded-full" />
            <Skeleton className="h-3 w-16" />
          </div>
        ))}
      </div>
      <div className="space-y-3">
        <Skeleton className="h-3.5 w-20" />
        <Skeleton className="h-[148px] w-full rounded-lg" />
      </div>
    </div>
  );
}

// ---------- page ----------

export default function Runs() {
  const projectId = useApp((s) => s.projectId);
  const runId = useApp((s) => s.runId);
  const openRun = useApp((s) => s.openRun);
  const project = useApp((s) => s.projects.find((p) => p.id === s.projectId) ?? null);
  const [runs, setRuns] = useState<Run[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [launching, setLaunching] = useState(false);
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  // Compare mode: the runs put next to each other; null when it is off.
  const [compare, setCompare] = useState<string[] | null>(null);
  const [again, setAgain] = useState<Run | null>(null);
  useEffect(() => { setCompare(null); }, [projectId]);
  const toggleCompare = (id: string) => setCompare((c) => { const list = c ?? []; return list.includes(id) ? list.filter((x) => x !== id) : [...list, id].slice(-8); });
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const upsert = useCallback((r: Run) => {
    setRuns((prev) => {
      const list = prev ?? [];
      const i = list.findIndex((x) => x.id === r.id);
      if (i < 0) return [r, ...list].sort((a, b) => b.createdAt - a.createdAt);
      const next = list.slice();
      next[i] = r;
      return next;
    });
  }, []);

  const load = useCallback(async () => {
    if (!projectId) return;
    try {
      const list = await api.listRuns(projectId);
      setRuns(list.sort((a, b) => b.createdAt - a.createdAt));
      setError(null);
    } catch (e) {
      setError(`Could not load runs: ${errText(e)}`);
      setRuns((r) => r ?? []);
    }
  }, [projectId]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    const un = events.onRunUpdate((r) => { if (r.projectId === projectId) upsert(r); });
    return () => { un.then((f) => f()).catch(() => { /* already gone */ }); };
  }, [projectId, upsert]);

  // Default selection: the newest run.
  useEffect(() => {
    if (!runs) return;
    // Only when nothing was asked for: a link to a run that was deleted must not show another run in its place.
    if (!runId && runs.length) useApp.setState({ runId: runs[0].id });
  }, [runs, runId]);

  // A link to a run that is not in this list: it belongs to another project, or it is older than the list goes.
  useEffect(() => {
    if (!runs || !runId || runs.some((r) => r.id === runId)) return;
    let alive = true;
    api.getRun(runId).then((r) => {
      if (!alive) return;
      if (r.projectId === projectId) upsert(r);
      else void openRunAnywhere(r);
    }).catch(() => { /* deleted: the page says so */ });
    return () => { alive = false; };
  }, [runs, runId, projectId, upsert]);

  const anyLive = !!runs?.some((r) => isLive(r.status));
  // Live clocks tick every second; relative times only need a slow refresh.
  const now = useNow(true, anyLive ? 1000 : 30_000);

  const counts = useMemo(() => {
    const c = { all: 0, live: 0, finished: 0, failed: 0 };
    for (const r of runs ?? []) { c.all++; c[FILTER_OF(r.status)]++; }
    return c;
  }, [runs]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (runs ?? []).filter((r) => {
      if (filter !== "all" && FILTER_OF(r.status) !== filter) return false;
      if (!q) return true;
      return (
        r.id.toLowerCase().includes(q) ||
        (runLabel(r) ?? "").toLowerCase().includes(q) ||
        r.command.toLowerCase().includes(q) ||
        statusOf(r.status).label.toLowerCase().includes(q) ||
        r.backend.includes(q) ||
        Object.keys(r.metrics ?? {}).some((k) => k.toLowerCase().includes(q))
      );
    });
  }, [runs, filter, query]);

  const selected = useMemo(() => runs?.find((r) => r.id === runId) ?? null, [runs, runId]);
  const compared = useMemo(() => (compare ?? []).map((id) => runs?.find((r) => r.id === id)).filter((r): r is Run => !!r), [compare, runs]);
  // The activity rail shows the open run's CPU / GPU resources.
  useEffect(() => { useApp.setState({ railRun: selected }); }, [selected]);
  useEffect(() => () => useApp.setState({ railRun: null }), []);

  // "/" focuses the search box (when not typing elsewhere).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
      if (document.querySelector('[role="dialog"]')) return;
      e.preventDefault();
      searchRef.current?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const move = (delta: number | "first" | "last") => {
    if (!visible.length) return;
    const i = visible.findIndex((r) => r.id === runId);
    const next = delta === "first" ? 0 : delta === "last" ? visible.length - 1 : Math.min(visible.length - 1, Math.max(0, (i < 0 ? -1 : i) + delta));
    const id = visible[next].id;
    openRun(id);
    requestAnimationFrame(() => listRef.current?.querySelector<HTMLElement>(`[data-run="${CSS.escape(id)}"]`)?.focus());
  };

  const onListKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowDown") { e.preventDefault(); move(1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); move(-1); }
    else if (e.key === "Home") { e.preventDefault(); move("first"); }
    else if (e.key === "End") { e.preventDefault(); move("last"); }
  };

  const tab = (label: string, n: number) => (
    <>
      {label}
      {n > 0 && <span className="tabular -ml-0.5 font-normal text-fg-subtle">{n}</span>}
    </>
  );
  const filterItems: SegmentedItem<Filter>[] = [
    { id: "all", label: tab("All", counts.all) },
    { id: "live", label: tab("Live", counts.live) },
    { id: "finished", label: tab("Finished", counts.finished) },
    { id: "failed", label: tab("Failed", counts.failed) },
  ];

  const noRuns = !!runs && runs.length === 0 && !error;
  const loadFailed = !!error && !!runs && runs.length === 0;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader
        title="Runs"
        actions={<Button variant="primary" onClick={() => setLaunching(true)} disabled={!project}><Plus className="size-3.5" /> New run</Button>}
      />
      {noRuns ? (
        <div className="flex min-h-0 flex-1 justify-center px-8 pt-16">
          <EmptyState title="No runs yet">Start one with New run, or ask the agent in a chat.</EmptyState>
        </div>
      ) : loadFailed ? (
        <div className="flex min-h-0 flex-1 justify-center px-8 pt-16">
          <div className="flex w-full max-w-md animate-lf-rise flex-col items-center gap-3">
            <div className="w-full"><ErrorNote error={error} /></div>
            <Button onClick={() => void load()}>Try again</Button>
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1">
          <div className="flex w-[336px] shrink-0 flex-col border-r border-border">
            <div className="space-y-2 pb-3 pl-5 pr-3">
              <Input
                ref={searchRef}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape" && query) { e.preventDefault(); setQuery(""); }
                  else if (e.key === "ArrowDown") { e.preventDefault(); move(visible.some((r) => r.id === runId) ? 0 : "first"); }
                }}
                placeholder="Search runs"
                aria-label="Search runs by note, command, id or metric"
                leading={<Search />}
                trailing={query ? (
                  <IconButton size="sm" label="Clear search" tipSide="bottom" onClick={() => { setQuery(""); searchRef.current?.focus(); }}>
                    <X />
                  </IconButton>
                ) : (
                  <Kbd className="pointer-events-none mr-1">/</Kbd>
                )}
              />
              <div className="flex items-center gap-2">
                <Segmented<Filter> size="sm" label="Filter runs" value={filter} onChange={setFilter} items={filterItems} className="min-w-0 flex-1" />
                {(runs?.length ?? 0) > 1 && (
                  <Button
                    size="sm" variant={compare ? "secondary" : "ghost"} aria-pressed={!!compare}
                    title={compare ? "Back to one run" : "Put runs next to each other (or Ctrl+click a run)"}
                    onClick={() => setCompare((c) => (c ? null : runId ? [runId] : []))}
                  >
                    {compare ? "Done" : "Compare"}
                  </Button>
                )}
              </div>
            </div>
            {error && <div className="pb-3 pl-5 pr-3"><ErrorNote error={error} /></div>}
            <div ref={listRef} className="min-h-0 flex-1 space-y-px overflow-y-auto pb-8 pl-5 pr-3" role="listbox" aria-label="Runs" onKeyDown={onListKey}>
              {!runs && <ListSkeleton />}
              {runs && runs.length > 0 && visible.length === 0 && (
                <EmptyState
                  compact
                  title={query ? `No runs match “${query.trim()}”` : `No ${filter} runs`}
                  action={<Button onClick={() => { setQuery(""); setFilter("all"); }}>Show all runs</Button>}
                />
              )}
              {visible.map((r) => (
                <RunRow
                  key={r.id} r={r} now={now}
                  selected={compare ? compare.includes(r.id) : r.id === runId}
                  picked={compare ? compare.includes(r.id) : undefined}
                  onOpen={(e) => {
                    if (compare) toggleCompare(r.id);
                    else if ((e.ctrlKey || e.metaKey) && runId && runId !== r.id) setCompare([runId, r.id]);
                    else openRun(r.id);
                  }}
                />
              ))}
            </div>
          </div>
          <div className="flex min-w-0 flex-1 flex-col">
            {compare ? (
              compared.length > 1
                ? <CompareRuns runs={compared} />
                : <EmptyState title="Pick the runs to compare" className="pt-24">Click two or more runs on the left. Their results and curves show here side by side.</EmptyState>
            ) : selected ? (
              <RunDetail
                key={selected.id}
                run={selected}
                onChanged={upsert}
                onAgain={(r) => { setAgain(r); setLaunching(true); }}
                onDeleted={(id) => {
                  // Land on the deleted row's neighbour (below, else above), not the top of the list.
                  const i = visible.findIndex((r) => r.id === id);
                  const next = i >= 0 ? visible[i + 1] ?? visible[i - 1] : undefined;
                  setRuns((prev) => (prev ?? []).filter((r) => r.id !== id));
                  if (next) {
                    openRun(next.id);
                    requestAnimationFrame(() => listRef.current?.querySelector<HTMLElement>(`[data-run="${CSS.escape(next.id)}"]`)?.focus());
                  } else {
                    useApp.setState({ runId: null });
                  }
                }}
              />
            ) : !runs ? (
              <DetailSkeleton />
            ) : runs.length > 0 ? (
              runId
                ? <EmptyState title="This run no longer exists" className="pt-24" action={<Button onClick={() => openRun(runs[0].id)}>Show the newest run</Button>}>It was deleted, or it belongs to another project.</EmptyState>
                : <EmptyState title="No run selected" className="pt-24">Pick a run on the left, or use the arrow keys.</EmptyState>
            ) : null}
          </div>
        </div>
      )}

      {launching && project && (
        <LaunchRunDialog
          project={project}
          initial={again ?? undefined}
          onClose={() => { setLaunching(false); setAgain(null); }}
          onLaunched={(r, all) => {
            setLaunching(false);
            setAgain(null);
            (all ?? [r]).forEach(upsert);
            setFilter("all");
            // A sweep opens as a comparison: that is what it was started for.
            if (all && all.length > 1) setCompare(all.slice(0, 8).map((x) => x.id));
            else { setCompare(null); openRun(r.id); }
          }}
        />
      )}
    </div>
  );
}
