// Runs: one flat list of the project's runs. A run opens as a page of its own, with a way back, that
// answers first: state, progress, time left and health, what to do next, then the charts. The command, the
// resources the run actually used (CPU or GPU, never both) and the log are below.
import { filesMissing, isStopping, kaggleTiming, shortDuration } from "../lib/kaggleTiming";
import { canGoOn, continuesFrom, fixMessage, healthWord, runNote, runTitle, showExitCode, stepRange, titleIsCommand } from "../lib/runFacts";
import { bestOther, chainOf, distinctNames, groupRuns, mainMetric, nextOf } from "../lib/runGroups";
import { useChats } from "../lib/chats";
import { useComposerBridge } from "../lib/composerBridge";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { openPath, openUrl } from "@tauri-apps/plugin-opener";
import {
  ArrowDown, Ban, Check, ChevronDown, ChevronLeft, ChevronUp, Copy, ExternalLink, FolderOpen, GitCompare, MessagesSquare, MoreHorizontal, Play, Plus, Search, Trash2, TriangleAlert, UploadCloud,
  Wrench, X, MessageCircleQuestion,
} from "lucide-react";
import {
  api, errText, events, type Chat, type ContinueInfo, type MetricPoint, type ResearchOverview, type ResourceSample, type ResourceSummary, type Run, type RunFailure, type RunProgress,
  type RunStatus as RunState,
} from "../lib/api";
import { BackgroundRun, type BackgroundRunStatus } from "@/components/ui/chatcn/background-run";
import { useApp } from "../lib/store";
import { runResult } from "../lib/jobs";
import { useResearch } from "../lib/projectState";
import { BACKEND_LABEL, backendLabel } from "../lib/labels";
import {
  RUN_STATUS_TEXT, acceleratorLabel, findChat, isTerminalRun, openChatAnywhere, openRunAnywhere, runLabel, useLive,
} from "../lib/status";
import {
  Button, EmptyState, ErrorNote, IconButton, InlineConfirm, Input, Kbd, Notice, PageHeader, RelTime, SectionHeader, Segmented, Skeleton, Status, Toggle, Tooltip, cn,
  formatClock, formatDuration, formatTime, useNow, type SegmentedItem, type StatusTone, FOCUS_RING,
} from "../components/ui";
import { Modal } from "../components/dialog";
import { RunHealth } from "../components/RunHealth";
import { useRunChat } from "../lib/runChat";
import { MenuItem, MenuSeparator, Popover } from "../components/PermissionPicker";
import { Moss } from "../components/mission/Presence";
import { runMood } from "../lib/mood";
import MetricChart, { METRIC_CHART_H, fmtMetric } from "../components/MetricChart";
import ResourceChart, { RESOURCE_CHART_H, isGpuSample } from "../components/ResourceChart";
import FailureDetails from "../components/FailureDetails";
import { QueueHelp, RunTitle, StopRun, useRunProgress } from "../components/RunProgress";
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
              <span className="pr-1 text-micro text-fg-subtle" title="Showing the end of a long log. Open the run folder for all of it.">Last {LOG_CAP / 1024} KB</span>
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
      {error && (
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <div className="min-w-0 flex-1"><ErrorNote error={error} /></div>
          <Button size="sm" onClick={() => void fetchMore()}>Try again</Button>
        </div>
      )}
      {/* An error with nothing read yet: whether there is a log is not known, so nothing is said about it. */}
      {error && !text ? null : remoteWaiting ? (
        <div className="flex h-[180px] animate-lf-fade flex-col items-center justify-center gap-3 rounded-lg bg-surface-2 px-6">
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
            className={cn("overflow-auto whitespace-pre-wrap break-all rounded-lg bg-surface-2 px-3 py-2.5 font-mono text-xs leading-[1.6] text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-ring", isLive(run.status) ? "h-[360px]" : "max-h-[420px]")}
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

/** Prepared, Queued, Running: only while the run is live. Once it ended, the header says how. */
function Timeline({ run, now, p }: { run: Run; now: number; p: RunProgress | null }) {
  const idx = run.status === "submitting" || run.status === "waiting_user" ? 0 : run.status === "queued" ? 1 : 2;
  const kt = kaggleTiming(run, now);
  const steps: { label: string; time?: number | null; skipped?: boolean; extra?: string }[] = [
    { label: run.status === "waiting_user" ? RUN_STATUS_TEXT.waiting_user : idx === 0 ? "Preparing" : "Prepared", time: run.createdAt },
    {
      label: "Queued", skipped: idx > 1 && !run.startedAt && run.backend === "local",
      extra: kt?.queueMs != null ? (kt.waiting ? `${shortDuration(kt.queueMs)} so far` : `Waited ${shortDuration(kt.queueMs)}`) : undefined,
    },
    { label: p?.stage === "finishing" ? "Finishing" : "Running", time: run.startedAt },
    { label: "Finished" },
  ];
  return (
    <div>
      <ol className="grid grid-cols-4" aria-label="Run progress">
        {steps.map((s, i) => (
          <li key={i} className="min-w-0" aria-current={i === idx ? "step" : undefined}>
            <div className="flex h-2 items-center">
              <span
                aria-hidden
                className={cn(
                  "size-2 shrink-0 rounded-full transition-colors duration-200",
                  s.skipped ? "bg-surface-3" : i < idx ? "bg-fg-muted" : i === idx ? "bg-accent" : "border border-border-strong bg-bg",
                )}
              />
              {i < steps.length - 1 && <span aria-hidden className={cn("mx-2 h-px flex-1 transition-colors duration-200", i < idx ? "bg-fg-subtle/50" : "bg-border")} />}
            </div>
            <div className="mt-2 min-w-0 pr-3">
              <div className={cn("truncate text-xs leading-5", i > idx || s.skipped ? "text-fg-subtle" : "text-fg", i === idx && "font-medium")} title={s.label}>{s.label}</div>
              <div className="tabular truncate text-micro leading-4 text-fg-subtle" title={s.time ? new Date(s.time).toLocaleString() : undefined}>
                {s.skipped ? "Skipped" : i <= idx && s.time ? formatTime(s.time) : i === idx ? "Now" : "\u00a0"}
              </div>
              {s.extra && <div className={cn("tabular truncate text-micro leading-4", i === idx ? "text-accent" : "text-fg-muted")}>{s.extra}</div>}
            </div>
          </li>
        ))}
      </ol>
      <QueueHelp run={run} className="mt-3" />
      {kt && kt.checkedAt != null && (
        <p className="mt-3 flex items-center gap-2 text-xs text-fg-subtle">
          <span className="tabular">Kaggle was asked {shortDuration(Math.max(0, now - kt.checkedAt))} ago.</span>
          <CheckNow runId={run.id} checkedAt={kt.checkedAt} />
        </p>
      )}
      {kt && kt.failures > 0 && (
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
        className={`group relative inline-flex min-w-0 items-center gap-1.5 rounded-md text-xs text-fg-muted after:absolute after:-inset-1 transition-colors duration-150 hover:text-fg ${FOCUS_RING}`}
        title={`Open “${chatTitle}”`}
      >
        <MessagesSquare className="size-3.5 shrink-0" />
        <span className="truncate">
          Launched from <span className="text-accent underline-offset-2 group-hover:underline">{chatTitle}</span>
        </span>
      </button>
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
      className={`group relative inline-flex min-w-0 items-center gap-1 rounded-md font-mono after:absolute after:-inset-1 text-micro text-fg-subtle transition-colors duration-150 hover:text-fg ${FOCUS_RING}`}
    >
      <span className="truncate">{id}</span>
      {copied ? <Check className="size-3 shrink-0 text-good" /> : <Copy className="size-3 shrink-0 opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-visible:opacity-100" />}
    </button>
    </Tooltip>
  );
}

function CopyText({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try { await navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 1400); } catch { /* clipboard unavailable */ }
  };
  return <IconButton label={copied ? "Copied" : label} onClick={() => void copy()}>{copied ? <Check className="size-4 text-good" /> : <Copy className="size-4" />}</IconButton>;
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

/** "step 450 of 1,000 · 45% · about 2m 39s left". */
function progressText(p: RunProgress | null, run: Run): string | null {
  if (p?.step == null) return stepRange(run);
  const pct = p.total ? Math.max(0, Math.min(100, Math.floor((p.step / p.total) * 100))) : null;
  return [
    `${p.unit} ${p.step.toLocaleString()}${p.total ? ` of ${p.total.toLocaleString()}` : ""}`, pct != null ? `${pct}%` : null,
    p.from ? `resumed at ${p.from.toLocaleString()}` : null, p.leftMs != null ? `about ${shortDuration(p.leftMs)} left` : null,
  ].filter(Boolean).join(" · ");
}

/** The points of the other runs of one continued training; null until they are read. */
function useChainPoints(ids: string[], stamp: string, on: boolean): Record<string, MetricPoint[]> | null {
  const [points, setPoints] = useState<Record<string, MetricPoint[]> | null>(null);
  useEffect(() => {
    if (!on || !ids.length) return;
    let alive = true;
    Promise.all(ids.map((id) => api.getRunMetrics(id).then((p) => [id, p] as const)))
      .then((all) => { if (alive) setPoints(Object.fromEntries(all)); }, () => { /* this run's own charts stay */ });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stamp, on]);
  return points;
}

/** A link to another run of the same training. */
function RunLink({ id, runs, children }: { id: string; runs: Run[]; children: ReactNode }) {
  const r = runs.find((x) => x.id === id);
  const range = r && stepRange(r);
  return (
    <span className="min-w-0">
      {children}{" "}
      <button type="button" onClick={() => useApp.getState().openRun(id)} className={`rounded text-accent underline-offset-2 hover:underline ${FOCUS_RING}`} title={r?.command}>
        {r ? runTitle(r) : id}
      </button>
      {range && <span className="tabular text-fg-subtle"> ({range})</span>}
    </span>
  );
}

function RunDetail({ run, runs, onDeleted, onChanged, onAgain, onCompare }: {
  run: Run; /** Every run of the project, for what this one continues and how it compares. */ runs: Run[];
  onDeleted: (id: string) => void; onChanged: (r: Run) => void; onAgain: (r: Run) => void; onCompare: (ids: string[]) => void;
}) {
  const usesGpu = useRunGpu(run);
  const railOpen = useApp((s) => s.panel === "tasks");
  const [points, setPoints] = useState<MetricPoint[]>([]);
  const [metricsLoaded, setMetricsLoaded] = useState(false);
  const [metricsError, setMetricsError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<"delete" | "abandon" | null>(null);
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

  // How an ended run can go on, as Labmoss worked it out: from a checkpoint, or with its own command again.
  const [goOn, setGoOn] = useState<ContinueInfo | null>(null);
  const [askContinue, setAskContinue] = useState(false);
  useEffect(() => {
    let alive = true;
    setGoOn(null);
    if (!live) api.continueInfo(run.id).then((c) => { if (alive) setGoOn(c); }).catch(() => { /* no button */ });
    return () => { alive = false; };
  }, [run.id, run.status, live]);
  const next = useMemo(() => nextOf(run.id, runs), [run.id, runs]);
  const from = continuesFrom(run);
  const foreign = goOn?.checkpoint && !goOn.checkpoint.own ? goOn.checkpoint.path : null;
  // Colab runs in the browser: Labmoss can only stop following it. Everywhere else it ends the run.
  const ends = run.backend !== "colab";
  const goOnNow = () => act("continue", async () => {
    const started = await api.launchRun({ projectId: run.projectId, continueFrom: run.id, chatId: run.chatId ?? undefined, resumeOk: foreign ?? undefined });
    onChanged(started);
    if (onScreen(run.id)) useApp.getState().openRun(started.id);
  });

  // The project's goal: the target line, and which run is the best so far.
  const [research, setResearch] = useState<ResearchOverview | null>(null);
  useEffect(() => {
    let alive = true;
    api.researchOverview(run.projectId).then((o) => { if (alive) setResearch(o); }, () => { /* no target line */ });
    return () => { alive = false; };
  }, [run.projectId, run.status]);
  const goal = research?.goal;
  const target = useMemo(() => (goal?.metric ? { metric: goal.metric, value: research?.target ?? goal.target ?? null, direction: goal.direction } : null), [goal, research]);
  const bestId = research?.experiments.find((e) => e.id === research.bestId)?.runId;
  const best = useMemo(() => {
    if (live || !mainMetric(run.metrics, goal?.metric)) return null;
    const kept = runs.find((r) => r.id === bestId);
    return kept && !chainOf(run, runs).includes(kept) ? kept : bestOther(run, runs, goal);
  }, [live, run, runs, goal, bestId]);

  // One chart over every run of a continued training.
  const chain = useMemo(() => chainOf(run, runs), [run, runs]);
  const [whole, setWhole] = useState(!!from);
  const others = chain.filter((r) => r.id !== run.id);
  const chainPoints = useChainPoints(others.map((r) => r.id), others.map((r) => `${r.id}:${r.status}`).join(), whole);
  const parts = useMemo(
    () => (whole && chainPoints && chain.length > 1 ? chain.map((r) => ({ points: r.id === run.id ? points : chainPoints[r.id] ?? [], resets: r.facts?.resets })) : undefined),
    [whole, chainPoints, chain, points, run.id],
  );

  // A failed run is handed to the agent as a message the user reads first and sends.
  const broken = run.status === "failed" || run.status === "diverged";
  const [why, setWhy] = useState<RunFailure | null>(null);
  const fix = () => act("fix", async () => {
    const known = run.chatId ? await findChat(run.chatId).catch(() => null) : null;
    const chat = known ?? await api.saveChat({ projectId: run.projectId, agent: "builtin" });
    if (!known) useChats.getState().upsert(chat);
    useApp.getState().openChat(chat.id);
    useComposerBridge.getState().insert(chat.id, fixMessage(run, why));
  });

  const openFolder = () => act("folder", async () => {
    const p = await api.runDirPath(run.id);
    await openPath(p);
  });
  const openExternal = () => {
    const url = run.externalUrl;
    if (url && /^https?:\/\//i.test(url)) void act("ext", () => openUrl(url));
  };

  const title = runTitle(run);
  const note = runNote(run);
  const range = stepRange(run);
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
        {live && <StopRun run={run} now={now} onChanged={onChanged} onError={setError} />}
        {filesMissing(run) && (
          <Tooltip content="Its files are still on Kaggle. Download them again." side="bottom" align="end">
            <Button size="sm" loading={busy === "fetch"} disabled={!!busy} onClick={() => act("fetch", async () => { await api.checkRun(run.id); })}>Get results</Button>
          </Tooltip>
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
                hint={ends ? "Ends it at once, without saving first" : "Labmoss stops following it. Colab goes on"}
                disabled={!!busy}
                onSelect={menu(() => setConfirming("abandon"))}
              />
            )}
            <MenuSeparator />
            <MenuItem
              icon={<Trash2 />}
              tone="danger"
              label="Delete run…"
              hint={live ? (ends ? "Ends it and removes its files" : "Stops following it and removes its files") : undefined}
              disabled={!!busy}
              onSelect={menu(() => setConfirming("delete"))}
            />
          </Popover>
        </Tooltip>
    </>
  );
  // The backend's own status line, then where it is. Not the log tail: the log is right below.
  // While it saves to stop, the End now button says so, and the time left means nothing.
  const step = isStopping(run) ? range : [p?.reason || (p ? STAGE_WORD[p.stage] : run.status === "submitting" ? "Preparing" : null), progressText(p, run)].filter(Boolean).join(" · ");
  const context = [
    backendLabel(run.backend),
    usesGpu ? runAccelerator(run) ?? "GPU" : run.backend === "colab" ? null : "CPU only",
  ].filter(Boolean).join(" · ");

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto max-w-[1040px] space-y-8 px-6 pb-10 pt-1">
        <header className="space-y-4">
          {live ? (
            <BackgroundRun
              title={<RunTitle text={title} />}
              context={context}
              status={CARD_STATUS[run.status] ?? "running"}
              // A node, not a string: the line crossfades when a string changes, and this one ticks.
              step={step ? <span className="tabular">{step}</span> : undefined}
              request={run.status === "waiting_user" ? (run.backend === "colab" ? "Colab is waiting for you to start the notebook" : "Waiting for an action on the backend") : undefined}
              progress={p?.step != null && p.total ? p.step / p.total : undefined}
              startedAt={run.startedAt ?? run.createdAt}
              actions={
                <div className="flex w-full min-w-0 flex-wrap items-center justify-end gap-2">
                  <span className="mr-auto min-w-0"><CopyId id={run.id} /></span>
                  {actions}
                </div>
              }
            />
          ) : (
          <div className="flex flex-wrap items-start gap-x-4 gap-y-3">
            <Moss mood={runMood(run)} className="size-11" />
            <div className="min-w-72 flex-1">
              <h2 className={cn("font-semibold leading-7 text-fg", titleIsCommand(run) ? "font-mono text-ui" : "text-title")}>
                <RunTitle text={title} />
              </h2>
              <Meta
                className="mt-0.5 text-xs text-fg-muted"
                items={[
                  <RunStatus key="s" status={run.status} />,
                  range && <span key="r" className="tabular">{range}</span>,
                  run.startedAt && <span key="t" className="tabular" title={`Started ${new Date(run.startedAt).toLocaleString()}`}>ran {runElapsed(run, now)}</span>,
                  backendLabel(run.backend),
                  usesGpu ? runAccelerator(run) ?? "GPU" : run.backend === "colab" ? null : "CPU only",
                  // Only worth stating when it adds something: non-zero, or at odds with the status.
                  showExitCode(run) && (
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

          {(note || from || next.length > 0) && (
            <div className="space-y-0.5 text-xs leading-relaxed text-fg-muted">
              {note && <p>{note}</p>}
              {from && <p><RunLink id={from} runs={runs}>Continues</RunLink></p>}
              {next[0] && <p><RunLink id={next[0].id} runs={runs}>Continued by</RunLink></p>}
            </div>
          )}

          <RunHealth run={run} />

          {(broken || run.status === "lost") && (
            <section aria-label="Why it failed" data-perch="run" className="max-w-[80ch] empty:hidden">
              <FailureDetails runId={run.id} onRead={setWhy} />
            </section>
          )}

          {/* What to do next, where the result is read. */}
          {!live && (
            <div className="flex flex-wrap items-center gap-2 empty:hidden" role="group" aria-label="Next steps">
              {goOn && canGoOn(run, next) && (
                <Tooltip content={goOn.note ?? "Runs the same command again to go on from where this run stopped."} side="bottom" align="start">
                  <Button size="sm" variant="primary" loading={busy === "continue"} disabled={!!busy} onClick={() => (foreign ? setAskContinue(true) : void goOnNow())}>
                    {busy !== "continue" && <Play />} Continue this run
                  </Button>
                </Tooltip>
              )}
              {broken && (
                <Tooltip content="Opens a chat with a message about this failure. You read it and send it." side="bottom" align="start">
                  <Button size="sm" variant={goOn ? "secondary" : "primary"} loading={busy === "fix"} disabled={!!busy} onClick={() => void fix()}>
                    {busy !== "fix" && <Wrench />} Fix with agent
                  </Button>
                </Tooltip>
              )}
              {best && (
                <Tooltip content={`Puts this run next to ${runTitle(best)}`} side="bottom" align="start">
                  <Button size="sm" onClick={() => onCompare([run.id, best.id])}><GitCompare /> {bestId === run.id ? "Compare with next best" : "Compare with best"}</Button>
                </Tooltip>
              )}
            </div>
          )}
          {askContinue && foreign && (
            <Modal
              title="Load this checkpoint?"
              onClose={() => setAskContinue(false)}
              footer={<>
                <Button variant="ghost" onClick={() => setAskContinue(false)}>Cancel</Button>
                <Button variant="primary" onClick={() => { setAskContinue(false); void goOnNow(); }}>Load and continue</Button>
              </>}
            >
              <p className="text-ui text-fg-muted">This file is not in the run's own output folder. Loading a checkpoint can run code, so continue only if you know it.</p>
              <p className="mt-2 break-all rounded-lg bg-chrome px-3 py-2 font-mono text-xs text-fg">{foreign}</p>
            </Modal>
          )}

          {confirming === "abandon" && live && (
            <InlineConfirm
              question="Abandon this run?"
              consequence={ends
                ? "It is ended at once, without time to save a checkpoint. Its log and metrics stay here. To let it save first, use Stop."
                : "Labmoss stops following it. The notebook in Colab goes on until you stop it there."}
              verb="Abandon run"
              busy={busy === "abandon"}
              onConfirm={() => act("abandon", async () => { onChanged(await api.abandonRun(run.id)); setConfirming(null); })}
              onCancel={() => setConfirming(null)}
              returnFocus={() => moreRef.current}
            />
          )}
          {confirming === "delete" && (
            <InlineConfirm
              question="Delete this run?"
              consequence={live
                ? `${ends ? "The run is ended without saving first" : "Labmoss stops following it"}, and its folder, log and metrics are removed. This cannot be undone.`
                : "Its folder, log and metrics are removed. This cannot be undone."}
              verb="Delete run"
              busy={deleting}
              onConfirm={() => act("delete", async () => { await api.deleteRun(run.id); onDeleted(run.id); })}
              onCancel={() => setConfirming(null)}
              returnFocus={() => moreRef.current}
            />
          )}

          {live && (
            <div className="pt-2">
              <Timeline run={run} now={now} p={p} />
            </div>
          )}

          {(error || (run.status === "waiting_user" && run.backend === "colab")) && (
            <div className="space-y-2">
              <ErrorNote error={error} />
              {run.status === "waiting_user" && run.backend === "colab" && (
                <Notice tone="warn" icon={<TriangleAlert />} role="status">
                  <p className="text-fg-muted">
                    Open the notebook{run.externalUrl ? " with Open in Colab" : ""}, pick a GPU runtime (Runtime → Change runtime type), then choose{" "}
                    <span className="font-medium text-fg">Runtime → Run all</span>. Labmoss picks up logs and metrics from Drive about every 15 seconds.
                  </p>
                </Notice>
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
            <MetricChart
              points={points} resets={run.facts?.resets} parts={parts} title="Metrics" titleId={`met-${run.id}`} error={metricsError} projectId={run.projectId} target={target}
              actions={chain.length > 1 && (
                <label className="flex cursor-pointer select-none items-center gap-2 text-xs text-fg-muted" title={`One chart over the ${chain.length} runs of this training`}>
                  Whole training <Toggle checked={whole} onChange={setWhole} label={`Show the whole training: ${chain.length} runs in one chart`} />
                </label>
              )}
            />
          )}
        </section>
        <section aria-labelledby={`cmd-${run.id}`}>
          <SectionHeader id={`cmd-${run.id}`} title="Command" actions={<CopyText text={run.command} label="Copy command" />} />
          <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded-lg bg-surface-2 px-3 py-2 font-mono text-xs leading-5 text-fg-muted [overflow-wrap:anywhere]">{run.command}</pre>
          {(run.chatId || (run.backend === "kaggle" && run.gpu && !railOpen)) && (
            <div className={cn("mt-3 flex flex-wrap items-center gap-x-6 gap-y-2", run.chatId ? "justify-between" : "justify-end")}>
              {run.chatId && <ChatLink chatId={run.chatId} />}
              {run.backend === "kaggle" && run.gpu && !railOpen && <KaggleQuotaHint />}
            </div>
          )}
        </section>
        {run.backend !== "colab" && !railOpen && <ResourcesPanel run={run} now={now} />}
        <LogViewer run={run} onOpenExternal={openExternal} />
      </div>
    </div>
  );
}

/** Ending or starting a run can take minutes: only move on from a run that is still being looked at. */
const onScreen = (id: string) => { const s = useApp.getState(); return s.view === "runs" && s.runId === id; };

// ---------- list ----------

/** The row's status word, coloured the way Status colours it (header, rail). */
const ROW_WORD: Record<StatusTone, string> = { live: "text-accent", good: "text-fg-muted", bad: "text-danger", warn: "text-warn", neutral: "text-fg-muted" };

/** The columns of the list. Where and how long go first when the page is narrow. */
const COLS = "grid grid-cols-[minmax(0,1fr)_5.5rem_2.5rem] @2xl:grid-cols-[minmax(0,1fr)_11rem_8.5rem_4rem] @4xl:grid-cols-[minmax(0,1fr)_15rem_9rem_8rem_5rem_4rem] items-center gap-x-3 px-3 @2xl:gap-x-4";
const WIDE = "hidden @4xl:block";
const MID = "hidden @2xl:block";

/** One run on one line: a real button, named by its title, state, health and steps. */
function RunRow({ r, name, part, goal, tabStop, now, onOpen, picked }: {
  r: Run; name: string; /** Its place in a continued training or a sweep. */ part?: string;
  /** The metric the project is judged by, so the column says the same number as home. */ goal?: string;
  tabStop: boolean; now: number; onOpen: (e: { ctrlKey: boolean; metaKey: boolean }) => void;
  /** While runs are picked for a comparison: whether this is one of them. */
  picked?: boolean;
}) {
  const usesGpu = useRunGpu(r);
  const km = runResult(r.metrics, goal);
  const live = isLive(r.status);
  const st = statusOf(r.status);
  const kt = r.status === "queued" ? kaggleTiming(r, now) : null;
  const word = isStopping(r) ? "Saving before stopping" : kt?.waiting && kt.queueMs != null ? `${st.label} ${shortDuration(kt.queueMs)}` : st.label;
  const health = healthWord(r.facts);
  const range = stepRange(r);
  const took = r.startedAt ? (live ? runElapsed(r, now) : formatDuration(r.startedAt, r.endedAt ?? r.startedAt)) : "";
  const place = usesGpu ? runAccelerator(r) ?? `${backendLabel(r.backend)} GPU` : `${backendLabel(r.backend)}${r.backend === "kaggle" ? " CPU" : ""}`;
  return (
    <button
      type="button"
      data-nav
      data-run={r.id}
      aria-pressed={picked}
      aria-label={[name, part, word, health, range, place, km && `${km[0]} ${fmtMetric(km[1])}`, took && (live ? `running for ${took}` : `took ${took}`)].filter(Boolean).join(", ")}
      tabIndex={tabStop ? 0 : -1}
      onClick={onOpen}
      className={cn(`lf-row ${COLS} h-8 w-full rounded-md text-left text-ui transition-colors duration-150 ${FOCUS_RING}`, picked ? "bg-surface-2" : "hover:bg-surface-2")}
    >
      <span className="flex min-w-0 items-center gap-2.5">
        {picked == null ? <Moss mood={runMood(r)} className="size-4 shrink-0" /> : (
          <span aria-hidden className={cn("mx-[3px] flex size-3.5 shrink-0 items-center justify-center rounded border", picked ? "border-accent bg-accent text-white" : "border-border-strong")}>
            {picked && <Check className="size-3" strokeWidth={3} />}
          </span>
        )}
        <RunTitle text={name} className={cn("min-w-0 text-fg", titleIsCommand(r) && "font-mono text-xs")} />
        {part && <span className="shrink-0 text-xs text-fg-subtle">{part}</span>}
      </span>
      <span className="flex min-w-0 gap-1.5 text-xs">
        <span className={cn("min-w-0 truncate @2xl:shrink-0", ROW_WORD[st.tone])}>{word}</span>
        {(health || range) && <span className={cn(MID, "tabular min-w-0 truncate", health ? "text-warn" : "text-fg-subtle")} title={health ? r.facts?.health.text : range ?? undefined}>{health ?? range}</span>}
      </span>
      <span className={cn(MID, "tabular min-w-0 truncate text-xs text-fg-subtle")} title={km ? `${km[0]} ${km[1]}` : undefined}>
        {km && <><span className="text-fg">{fmtMetric(km[1])}</span> {km[0]}</>}
      </span>
      <span className={cn(WIDE, "min-w-0 truncate text-xs text-fg-subtle")}>{place}</span>
      <span className={cn(WIDE, "tabular truncate text-xs", live ? "text-accent" : "text-fg-subtle")}>{took}</span>
      <span className="text-right text-fg-subtle"><RelTime ms={r.endedAt ?? r.createdAt} now={now} /></span>
    </button>
  );
}

function ListSkeleton() {
  return (
    <div aria-hidden className="space-y-px">
      {[0, 1, 2, 3, 4, 5].map((i) => (
        <div key={i} className={cn(COLS, "h-8")}>
          <Skeleton className={cn("h-3", i % 2 ? "w-2/5" : "w-3/5")} />
          <Skeleton className="h-3 w-16" />
          <Skeleton className="h-3 w-8" />
        </div>
      ))}
    </div>
  );
}

function DetailSkeleton() {
  return (
    <div className="mx-auto w-full max-w-[1040px] space-y-8 px-6 pt-1" aria-hidden>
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
  const goalMetric = useResearch(projectId ?? "").value?.goal?.metric;
  const [error, setError] = useState<string | null>(null);
  const [launching, setLaunching] = useState(false);
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  // The runs picked for a comparison (null: not picking), and whether it is on screen.
  const [compare, setCompare] = useState<string[] | null>(null);
  const [comparing, setComparing] = useState(false);
  const [again, setAgain] = useState<Run | null>(null);
  useEffect(() => { setCompare(null); }, [projectId]);
  // A link to a run shows that run.
  const runNav = useApp((s) => s.runNav);
  useEffect(() => { setComparing(false); setCompare(null); }, [runId, runNav]);
  const showCompare = (ids: string[]) => { setCompare(ids); setComparing(true); };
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
        (healthWord(r.facts) ?? "").toLowerCase().includes(q) ||
        r.backend.includes(q) ||
        Object.keys(r.metrics ?? {}).some((k) => k.toLowerCase().includes(q))
      );
    });
  }, [runs, filter, query]);

  // What belongs together says so on its own line: "2 of 3" of a continued training, or the setting a sweep changed.
  const parts = useMemo(() => {
    const m = new Map<string, { name: string; part: string }>();
    for (const item of groupRuns(runs ?? [])) {
      if (!("group" in item)) continue;
      const g = item.group, names = distinctNames(g.runs);
      g.runs.forEach((r, i) => m.set(r.id, { name: names[i], part: g.kind === "chain" ? `part ${g.runs.length - i} of ${g.runs.length}` : `sweep of ${g.runs.length}` }));
    }
    return m;
  }, [runs]);
  // Running first, then by day.
  const sections = useMemo(() => {
    const day = new Date(); day.setHours(0, 0, 0, 0);
    const out: { title: string; runs: Run[] }[] = ["Running", "Today", "Yesterday", "Earlier"].map((title) => ({ title, runs: [] }));
    for (const r of visible) {
      const at = r.endedAt ?? r.createdAt;
      out[isLive(r.status) ? 0 : at >= day.getTime() ? 1 : at >= day.getTime() - 86_400_000 ? 2 : 3].runs.push(r);
    }
    return out.filter((x) => x.runs.length > 0);
  }, [visible]);
  // One row takes the Tab key: the run looked at last, or the first row.
  const last = useRef<string | null>(null);
  if (runId) last.current = runId;
  const listed = sections.flatMap((x) => x.runs);
  const tabStop = listed.some((r) => r.id === last.current) ? last.current : listed[0]?.id;

  const selected = useMemo(() => runs?.find((r) => r.id === runId) ?? null, [runs, runId]);
  const compared = useMemo(() => (compare ?? []).map((id) => runs?.find((r) => r.id === id)).filter((r): r is Run => !!r), [compare, runs]);
  // The activity rail shows the open run's CPU / GPU resources.
  useEffect(() => { useApp.setState({ railRun: selected }); }, [selected]);
  // The Ask panel, also when it is opened from the toolbar, is about the run on screen.
  const shownId = selected?.id;
  useEffect(() => {
    if (!shownId) return;
    useRunChat.getState().follow(shownId);
  }, [shownId]);
  useEffect(() => () => useApp.setState({ railRun: null }), []);

  // Back in the list: where one left it.
  const inList = !runId && !comparing;
  useEffect(() => {
    if (!inList || !last.current) return;
    const el = listRef.current?.querySelector<HTMLElement>(`[data-run="${CSS.escape(last.current)}"]`);
    el?.scrollIntoView({ block: "nearest" });
    el?.focus({ preventScroll: true });
  }, [inList]);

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

  /** Arrow keys walk the rows; Enter opens one. */
  const move = (to: number | "first" | "last") => {
    const all = [...(listRef.current?.querySelectorAll<HTMLElement>("[data-nav]") ?? [])];
    if (!all.length) return;
    const at = all.indexOf(document.activeElement as HTMLElement);
    all[to === "first" ? 0 : to === "last" ? all.length - 1 : Math.min(all.length - 1, Math.max(0, at + to))].focus();
  };
  const onListKey = (e: ReactKeyboardEvent<HTMLElement>) => {
    const to = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : e.key === "Home" ? "first" as const : e.key === "End" ? "last" as const : null;
    if (to != null) { e.preventDefault(); move(to); }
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

  const at = runs?.findIndex((r) => r.id === runId) ?? -1;
  const back = (label: string, onClick: () => void) => (
    <Button variant="ghost" size="sm" className="-ml-2" onClick={onClick}><ChevronLeft className="size-4" /> {label}</Button>
  );
  const toList = () => openRun(null);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {comparing && compared.length > 1 ? (
        <>
          <PageHeader title="Compare runs" />
          <div className="mx-auto w-full max-w-[1120px] shrink-0 px-6 pb-2 pt-1">{back(selected ? "Run" : "Runs", () => { setComparing(false); setCompare(null); })}</div>
          <CompareRuns runs={compared} />
        </>
      ) : runId ? (
        <>
          {/* The way back is "Runs" in the title bar. */}
          <PageHeader
            title={selected ? runTitle(selected) : "Run"}
            actions={selected && runs && runs.length > 1 ? (
              <>
                <IconButton size="sm" label="Newer run" tipSide="bottom" tipAlign="end" disabled={at <= 0} onClick={() => openRun(runs[at - 1].id)}><ChevronUp /></IconButton>
                <IconButton size="sm" label="Older run" tipSide="bottom" tipAlign="end" disabled={at >= runs.length - 1} onClick={() => openRun(runs[at + 1].id)}><ChevronDown /></IconButton>
              </>
            ) : undefined}
          />
          {selected ? (
            <RunDetail
              key={selected.id}
              run={selected}
              runs={runs ?? []}
              onChanged={upsert}
              onCompare={showCompare}
              onAgain={(r) => { setAgain(r); setLaunching(true); }}
              onDeleted={(id) => { setRuns((prev) => (prev ?? []).filter((r) => r.id !== id)); if (onScreen(id)) toList(); }}
            />
          ) : !runs ? <DetailSkeleton /> : error ? (
            <div className="mx-auto w-full max-w-md space-y-3 pt-16"><ErrorNote error={error} /><Button onClick={() => void load()}>Try again</Button></div>
          ) : (
            <EmptyState title="This run no longer exists" className="pt-24" action={<Button onClick={toList}>Show all runs</Button>}>It was deleted, or it belongs to another project.</EmptyState>
          )}
        </>
      ) : (
        <>
          <PageHeader title="Runs" actions={<Button size="sm" variant="primary" onClick={() => setLaunching(true)} disabled={!project}><Plus /> New run</Button>} />
          {noRuns ? (
            <div className="flex min-h-0 flex-1 justify-center px-6 pt-16">
              <EmptyState title="No runs yet">Start one with New run, or ask the agent in a chat.</EmptyState>
            </div>
          ) : loadFailed ? (
            <div className="flex min-h-0 flex-1 justify-center px-6 pt-16">
              <div className="flex w-full max-w-md animate-lf-rise flex-col items-center gap-3">
                <div className="w-full"><ErrorNote error={error} /></div>
                <Button onClick={() => void load()}>Try again</Button>
              </div>
            </div>
          ) : (
            <>
              <div className="mx-auto flex w-full max-w-[1120px] shrink-0 flex-wrap items-center gap-x-3 gap-y-2 px-6 pb-3 pt-1">
                {compare ? (
                  <>
                    <p className="flex h-7 flex-1 items-center text-ui text-fg-muted" role="status">
                      {compared.length < 2 ? "Pick two or more runs to compare." : `${compared.length} runs picked`}
                    </p>
                    <Button variant="ghost" onClick={() => setCompare(null)}>Cancel</Button>
                    <Button variant="primary" disabled={compared.length < 2} onClick={() => setComparing(true)}>Compare</Button>
                  </>
                ) : (
                  <>
                    <div className="w-64">
                      <Input
                        ref={searchRef}
                        value={query}
                        onChange={(e) => setQuery(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Escape" && query) { e.preventDefault(); setQuery(""); }
                          else if (e.key === "ArrowDown") { e.preventDefault(); move("first"); }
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
                    </div>
                    <Segmented<Filter> size="sm" label="Filter runs" value={filter} onChange={setFilter} items={filterItems} />
                    <span className="flex-1" />
                    {(runs?.length ?? 0) > 1 && <Button variant="ghost" title="Put runs side by side (or Ctrl+click a run)" onClick={() => setCompare([])}><GitCompare /> Compare</Button>}
                  </>
                )}
              </div>
              {error && <div className="mx-auto w-full max-w-[1120px] px-6 pb-3"><ErrorNote error={error} /></div>}
              <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto" role="region" aria-label="List of runs" onKeyDown={onListKey}>
                <div className="@container mx-auto w-full max-w-[1120px] px-3 pb-10">
                  {!runs && <ListSkeleton />}
                  {runs && visible.length === 0 && (
                    <EmptyState
                      compact
                      title={query ? `No runs match “${query.trim()}”` : `No ${filter} runs`}
                      action={<Button onClick={() => { setQuery(""); setFilter("all"); }}>Show all runs</Button>}
                    />
                  )}
                  {sections.map((x, i) => (
                    <section key={x.title} aria-label={x.title} className={i ? "mt-5" : undefined}>
                      <div className={cn(COLS, "h-7 border-b border-border text-xs text-fg-subtle")}>
                        <h2 className="font-medium text-fg-muted">{x.title}</h2>
                        {i === 0 && <>
                          <span>State</span><span className={MID}>Result</span><span className={WIDE}>Where</span><span className={WIDE}>Time</span><span className="text-right">When</span>
                        </>}
                      </div>
                      <ul className="space-y-px pt-1">
                        {x.runs.map((r) => {
                          const g = parts.get(r.id);
                          return (
                            <li key={r.id}>
                              <RunRow
                                r={r} name={g?.name ?? runTitle(r)} part={g?.part} goal={goalMetric} now={now} tabStop={tabStop === r.id}
                                picked={compare ? compare.includes(r.id) : undefined}
                                onOpen={(e) => (compare || e.ctrlKey || e.metaKey ? toggleCompare(r.id) : openRun(r.id))}
                              />
                            </li>
                          );
                        })}
                      </ul>
                    </section>
                  ))}
                </div>
              </div>
            </>
          )}
        </>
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
            if (all && all.length > 1) showCompare(all.slice(0, 8).map((x) => x.id));
            else openRun(r.id);
          }}
        />
      )}
    </div>
  );
}
