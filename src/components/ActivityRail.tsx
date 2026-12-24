// Tasks tab of the right panel. Shows the open chat's plan and sub-agents, then only the compute
// in use: active runs with live clocks and a tiny meter each, this PC's meters only while a local
// run is active, the Kaggle GPU quota only when a Kaggle GPU is actually used, and recent notices.
// The dashboard already shows the quota and notices, so they are left out there.
import { kaggleTiming, shortDuration } from "../lib/kaggleTiming";
import { useId, useMemo, type ReactNode } from "react";
import { FlaskConical, GraduationCap } from "lucide-react";
import StatusBadge from "./StatusBadge";
import { RunProgressLine, useRunProgress } from "./RunProgress";
import { isBuiltinAgent, type GpuSample, type Run, type RunStatus } from "../lib/api";
import {
  acceleratorLabel, collapseSamples, noticeSummary, openChatAnywhere, openRunAnywhere, refreshOverview, runCompute, runName,
  RUN_STATUS_TEXT, useKaggleUse, useLive, useRunSamples,
} from "../lib/status";
import { useApp } from "../lib/store";
import { useChats } from "../lib/chats";
import { KaggleQuotaBar, useQuotaRefresh } from "./GpuActivity";
import { ResourcesPanel } from "../pages/Runs";
import { BACKEND_LABEL } from "../lib/labels";
import { Dot, ErrorNote, Meter, RelTime, SectionHeader, Skeleton, Sparkline, formatClock, formatMb, useNow, cn, type StatusTone, FOCUS_RING } from "./ui";
import PlanChecklist from "./PlanChecklist";
import ContextPanel from "./ContextPanel";
import { TransferRow, useTransfers } from "./Transfers";
import { formatPct } from "./ResourceChart";

/** A group in the Tasks panel: the shared section label (with an optional count), then rows. */
function Section({ title, count, actions, children }: { title: string; count?: number; actions?: ReactNode; children: ReactNode }) {
  const id = useId();
  return (
    <section className="px-2 pt-4 first:pt-0" aria-labelledby={id}>
      <SectionHeader
        id={id}
        title={<>{title}{!!count && <span className="tabular font-normal"><span className="sr-only">, </span>{count}</span>}</>}
        actions={actions}
        className="mb-0 min-h-7 px-2"
      />
      {children}
    </section>
  );
}

/** Lead dot of a two-line row, centred on the first (20px) line; 12px wide like StatusBadge's icon. */
function LeadDot({ tone, pulse }: { tone: StatusTone; pulse?: boolean }) {
  return <span className="flex h-5 w-3 shrink-0 items-center justify-center"><Dot tone={tone} pulse={pulse} /></span>;
}

const RUN_TONE: Record<RunStatus, StatusTone> = {
  submitting: "neutral", queued: "neutral", running: "live", waiting_user: "warn",
  succeeded: "good", failed: "bad", cancelled: "neutral", lost: "bad",
};

const ROW = `lf-row flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-surface-2 ${FOCUS_RING}`;
/** First line of a row: 13px title, meta on the right. */
const LINE = "flex h-5 items-center gap-2";

// ---------- active runs ----------

/** One line of live numbers for a run, using only the compute it runs on. */
function LiveMeter({ run }: { run: Run }) {
  const samples = useRunSamples(run.id);
  const points = useMemo(() => collapseSamples(samples), [samples]);
  const last = points[points.length - 1];
  const kind = runCompute(run);
  const series = points.map((p) => (kind === "kaggle-gpu" ? p.gpuUtil ?? null : p.cpuPct ?? null));
  if (!last) {
    return run.status === "running" ? <div className="text-[11px] text-fg-subtle">Waiting for the first usage sample</div> : null;
  }
  const text = kind === "kaggle-gpu"
    ? [`GPU ${formatPct(last.gpuUtil)}`, last.powerW != null ? `${Math.round(last.powerW)} W` : null, last.gpuMemMb != null ? formatMb(last.gpuMemMb) : null]
    : [`CPU ${formatPct(last.cpuPct)}`, last.ramMb != null ? `RAM ${formatMb(last.ramMb)}` : null];
  return (
    <div className="flex items-center gap-2 pt-0.5">
      <span className="tabular shrink-0 text-[11px] text-fg-muted">{text.filter(Boolean).join(" · ")}</span>
      {series.length > 1 && <Sparkline values={series} height={12} className="min-w-0 flex-1 text-accent" label="Recent usage" />}
    </div>
  );
}

function RunRow({ run, now }: { run: Run; now: number }) {
  const started = run.startedAt ?? run.createdAt;
  const kind = runCompute(run);
  const where = kind === "kaggle-gpu" ? acceleratorLabel(typeof run.handle?.accelerator === "string" ? run.handle.accelerator : null) : kind === "kaggle-cpu" ? "Kaggle CPU" : BACKEND_LABEL.local;
  const status = RUN_STATUS_TEXT[run.status] ?? run.status;
  const kt = kaggleTiming(run, now);
  const queued = kt?.waiting && kt.queueMs != null ? ` ${shortDuration(kt.queueMs)}` : "";
  const progress = useRunProgress(run);
  const flaky = kt && kt.failures > 0 ? ` · ${kt.failures} failed check${kt.failures === 1 ? "" : "s"}` : "";
  return (
    <li>
      <button type="button" onClick={() => openRunAnywhere(run)} className={ROW} title={`${status}: ${run.command}`}>
        <LeadDot tone={RUN_TONE[run.status] ?? "neutral"} pulse={run.status === "running"} />
        <span className="min-w-0 flex-1">
          <span className={LINE}>
            <span className="min-w-0 flex-1 truncate text-[13px] text-fg">{runName(run)}</span>
            <span className="tabular shrink-0 text-[11px] text-fg-subtle" title="Elapsed"><span className="sr-only">Elapsed </span>{formatClock(now - started)}</span>
          </span>
          <span className={cn("block truncate text-xs", run.status === "waiting_user" ? "text-warn" : "text-fg-subtle")}>{status}{queued} · {where}{flaky}</span>
          {progress?.reason && <span className="block truncate text-[11px] text-fg-subtle" title={progress.reason}>{progress.reason}</span>}
          <RunProgressLine p={progress} className="pt-1" />
          {run.status === "running" && <LiveMeter run={run} />}
        </span>
      </button>
    </li>
  );
}

// ---------- this PC (only while a local run is active) ----------

function GpuBlock({ gpu, history }: { gpu: GpuSample; history: (number | null)[] }) {
  const memPct = gpu.memUsedMb != null && gpu.memTotalMb ? (gpu.memUsedMb / gpu.memTotalMb) * 100 : null;
  return (
    <div className="space-y-2 pt-1">
      <div className="truncate text-xs font-medium text-fg-muted" title={gpu.name}>{gpu.name || "GPU"}</div>
      <Meter label="GPU" value={formatPct(gpu.utilPct)} pct={gpu.utilPct ?? null} history={history} />
      <Meter label="GPU memory" value={gpu.memUsedMb == null ? "–" : `${formatMb(gpu.memUsedMb)} / ${formatMb(gpu.memTotalMb)}`} pct={memPct} />
      {(gpu.powerW != null || gpu.tempC != null) && (
        <div className="tabular flex justify-between text-[11px] text-fg-subtle">
          <span>{gpu.powerW != null ? `${Math.round(gpu.powerW)} W${gpu.powerLimitW ? ` of ${Math.round(gpu.powerLimitW)}` : ""}` : ""}</span>
          <span>{gpu.tempC != null ? `${Math.round(gpu.tempC)} °C` : ""}</span>
        </div>
      )}
    </div>
  );
}

function ThisPcSection({ useGpu }: { useGpu: boolean }) {
  const compute = useLive((s) => s.compute);
  const error = useLive((s) => s.computeError);
  const history = useLive((s) => s.history);
  const cpuHist = useMemo(() => history.map((h) => h.cpu), [history]);
  const ramHist = useMemo(() => history.map((h) => h.ram), [history]);
  const ramPct = compute && compute.ramTotalMb > 0 ? (compute.ramUsedMb / compute.ramTotalMb) * 100 : null;
  return (
    <Section title="This PC">
      {!compute ? (
        <div className="px-2">{error ? <ErrorNote error={error} /> : <div className="space-y-2 py-1"><Skeleton className="h-3 w-2/3" /><Skeleton className="h-1.5" /></div>}</div>
      ) : (
        <div className="space-y-3 px-2 pt-1">
          <Meter label="CPU" value={formatPct(compute.cpuPct)} pct={compute.cpuPct} history={cpuHist} />
          <Meter
            label="Memory"
            value={ramPct == null ? "–" : `${ramPct.toFixed(0)}%`}
            detail={compute.ramTotalMb > 0 ? `${formatMb(compute.ramUsedMb)} of ${formatMb(compute.ramTotalMb)}` : undefined}
            pct={ramPct}
            history={ramHist}
            sparkClass="text-fg-subtle"
          />
          {useGpu && compute.gpus.map((g, i) => <GpuBlock key={`${g.name}-${i}`} gpu={g} history={history.map((h) => h.gpus[i] ?? null)} />)}
        </div>
      )}
    </Section>
  );
}

// ---------- kaggle quota (only when a Kaggle GPU is actually used) ----------

function QuotaSection() {
  const k = useLive((s) => s.overview?.kaggle);
  const q = useQuotaRefresh(refreshOverview);
  const use = useKaggleUse();
  if (!k || !use.gpu) return null;
  return (
    <Section title="Kaggle GPU quota">
      <div className="space-y-2 px-2 pt-1">
        <KaggleQuotaBar quota={k.quota} fallbackUsedS={k.gpuSecondsWeek} onRefresh={k.configured ? () => void q.refresh() : undefined} busy={q.busy} />
        <ErrorNote error={q.error} />
      </div>
    </Section>
  );
}

// ---------- notices ----------

function NoticesSection() {
  const items = useLive((s) => s.notices);
  const error = useLive((s) => s.noticesError);
  const now = useNow(true, 60_000);
  // One line per run: its newest notice.
  const seen = new Set<string>();
  const list = (items ?? []).filter((n) => !n.runId || (!seen.has(n.runId) && !!seen.add(n.runId))).slice(0, 12);
  return (
    <Section title="Recent notices">
      {error && <div className="px-2"><ErrorNote error={error} /></div>}
      {!items && !error && <div className="space-y-2 px-2 py-1"><Skeleton className="h-3" /><Skeleton className="h-3 w-3/4" /></div>}
      {items?.length === 0 && <p className="px-2 py-1 text-xs text-fg-subtle">No notices yet. Finished runs show up here.</p>}
      {list.length > 0 && (
        <ul className="space-y-px">
          {list.map((n) => {
            const v = noticeSummary(n);
            return (
              <li key={n.id}>
                <button
                  type="button"
                  onClick={() => void openChatAnywhere(n.chatId)}
                  className={ROW}
                  title={[v.title, v.detail].filter(Boolean).join(" · ")}
                >
                  <LeadDot tone={v.tone} />
                  <span className="min-w-0 flex-1">
                    <span className={LINE}>
                      <span className="min-w-0 flex-1 truncate text-[13px] text-fg">{v.title}</span>
                      <RelTime ms={n.createdAt} now={now} />
                    </span>
                    {v.detail && <span className="block truncate text-xs text-fg-subtle">{v.detail}</span>}
                    {!n.deliveredTurnId && <span className="block text-xs text-fg-muted">Not reported to the chat yet</span>}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </Section>
  );
}

/** On the Runs page: the open run's CPU / GPU record, with room for the charts. */
function RunResourcesSection({ run, now }: { run: Run; now: number }) {
  const gpu = run.backend === "kaggle" && run.gpu;
  return (
    <Section title={gpu ? "This run · GPU" : run.backend === "kaggle" ? "This run · Kaggle CPU" : `This run · ${BACKEND_LABEL.local}`}>
      <div className="px-2">
        <p className="mb-2 truncate text-[13px] text-fg" title={runName(run)}>{runName(run)}</p>
        <ResourcesPanel run={run} now={now} bare />
      </div>
    </Section>
  );
}


// ---------- agents at work ----------

/** Chats whose agent is busy, waiting for approval or parked on a run, across all projects; the
 *  ones cut off by closing the app come after them, since nothing happens there until you write. */
function AgentsSection() {
  const byChat = useLive((s) => s.byChat);
  const chats = useLive((s) => s.chats);
  const projects = useApp((s) => s.projects);
  // The chat on screen shows its own state.
  const open = useApp((s) => (s.view === "chat" ? s.chatId : null));
  const items = useMemo(
    () => Object.values(byChat)
      .filter((st) => st.state !== "idle" && st.state !== "error" && chats[st.chatId] && st.chatId !== open)
      .sort((a, b) => (a.state === "waiting_approval" ? -1 : b.state === "waiting_approval" ? 1 : b.updatedAt - a.updatedAt)),
    [byChat, chats, open],
  );
  const paused = items.filter((st) => st.state === "paused");
  const working = items.filter((st) => st.state !== "paused");
  const list = (title: string, shown: typeof items) => !!shown.length && (
    <Section title={title} count={shown.length}>
      <ul className="space-y-px">
        {shown.map((st) => {
          const c = chats[st.chatId];
          const project = projects.find((p) => p.id === c.projectId);
          const auto = !!c.autoresearch || c.permissionMode === "autoresearch";
          const meta = [project?.name, auto ? "AutoResearch" : c.agent === "mlintern" ? "ML Intern" : null, st.message].filter(Boolean).join(" · ");
          return (
            <li key={st.chatId}>
              <button type="button" onClick={() => openChatAnywhere(c.id)} className={ROW} title={`${c.title || "New chat"}${meta ? ` · ${meta}` : ""}`}>
                <span className="flex h-5 shrink-0 items-center"><StatusBadge status={st} variant="icon" /></span>
                <span className="min-w-0 flex-1">
                  <span className={cn(LINE, "gap-1.5")}>
                    <span className="min-w-0 flex-1 truncate text-[13px] text-fg">{c.title || "New chat"}</span>
                    {auto ? <FlaskConical aria-hidden className="size-3.5 shrink-0 text-accent" /> : c.agent === "mlintern" ? <GraduationCap aria-hidden className="size-3.5 shrink-0 text-fg-subtle" /> : null}
                  </span>
                  {meta && <span className="block truncate text-xs text-fg-subtle">{meta}</span>}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </Section>
  );
  return <>{list("Other agents at work", working)}{list("Paused chats", paused)}</>;
}

/** The agent's plan and sub-agents in the open chat. */
function OpenChatSection() {
  const work = useChats((s) => s.work);
  const view = useApp((s) => s.view);
  if (!work || view !== "chat" || (!work.plan.length && !work.subAgents.length)) return null;
  return (
    <Section title="This chat">
      <div className="space-y-2">
        {work.plan.length > 0 && <PlanChecklist items={work.plan} container="bare" className="px-2" />}
        {work.subAgents.length > 0 && (
          <ul className="space-y-px">
            {work.subAgents.map((a) => (
              <li key={a.id} className="flex items-start gap-2 rounded-lg px-2 py-1.5">
                <LeadDot tone={a.running ? "live" : "neutral"} pulse={a.running} />
                <span className="min-w-0 flex-1">
                  <span className={LINE}>
                    <span className="min-w-0 flex-1 truncate text-[13px] text-fg">{a.agent.charAt(0).toUpperCase() + a.agent.slice(1)}</span>
                    <span className="shrink-0 text-xs text-fg-subtle">{a.running ? "Working" : "Done"}</span>
                  </span>
                  <span className="line-clamp-2 block text-xs text-fg-muted">{a.task}</span>
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Section>
  );
}

/** Downloads and uploads under way, whatever started them. */
function TransfersSection() {
  const items = useTransfers();
  if (!items.length) return null;
  return (
    <Section title="Downloads and uploads" count={items.filter((t) => t.state === "active").length}>
      <div className="space-y-3 px-2 pt-1">{items.map((t) => <TransferRow key={t.id} t={t} />)}</div>
    </Section>
  );
}

/** The open chat's context window, for the built-in agent (other agents manage their own). */
function ContextSection() {
  const chatId = useApp((s) => (s.view === "chat" ? s.chatId : null));
  const chat = useLive((s) => (chatId ? s.chats[chatId] : undefined));
  if (!chat || !isBuiltinAgent(chat.agent)) return null;
  return <Section title="Context"><ContextPanel key={chat.id} chatId={chat.id} projectId={chat.projectId} /></Section>;
}

/** Tasks tab of the right panel: the open chat's plan, runs, agents, this PC, quota and notices. */
export function TasksBody() {
  const runsMap = useLive((s) => s.runs);
  const runs = useMemo(() => Object.values(runsMap).sort((a, b) => b.createdAt - a.createdAt), [runsMap]);
  const now = useNow(runs.length > 0);
  const localRuns = runs.filter((r) => r.backend === "local");
  const onDashboard = useApp((s) => s.view === "dashboard");
  const railRun = useApp((s) => (s.view === "runs" ? s.railRun : null));
  // The open run has its own section above: do not list it twice.
  const others = railRun ? runs.filter((r) => r.id !== railRun.id) : runs;
  return (
    <div className="min-h-0 flex-1 animate-lf-fade overflow-y-auto overflow-x-hidden pb-6">
      <OpenChatSection />
      <TransfersSection />
      <ContextSection />
      {railRun && railRun.backend !== "colab" && <RunResourcesSection run={railRun} now={now} />}
      {(others.length > 0 || !railRun) && (
        <Section title={railRun ? "Other active runs" : "Active runs"} count={others.length}>
          {others.length === 0 ? (
            <p className="px-2 py-1 text-xs text-fg-subtle">No active runs.</p>
          ) : (
            <ul className="space-y-px">{others.map((r) => <RunRow key={r.id} run={r} now={now} />)}</ul>
          )}
        </Section>
      )}
      <AgentsSection />
      {localRuns.length > 0 && <ThisPcSection useGpu={localRuns.some((r) => r.gpu)} />}
      {!onDashboard && <QuotaSection />}
      {!onDashboard && <NoticesSection />}
    </div>
  );
}
