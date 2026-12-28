// Research memory for the current project: AutoResearch at work (chatcn ResearchProgress), the goal
// that drives it, a chatcn line chart of best-so-far over the experiments, every archived experiment
// as a chatcn EvalResults case (keep or discard is decided by the metric), and the lessons that are
// shown to every future agent chat.
import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import { Check, ChevronRight, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import {
  api, errText, events,
  type Chat, type ChatStatus, type Experiment, type Lesson, type Project, type ResearchGoal, type ResearchOverview, type Run, type Strategy,
} from "../lib/api";
import { useApp } from "../lib/store";
import { EXPERIMENT_STATUS } from "../lib/labels";
import { lowerIsBetter } from "../lib/sweep";
import { isBusy, runLabel, useLive } from "../lib/status";
import {
  Button, Collapse, EmptyState, ErrorNote, Field, IconButton, InlineConfirm, Input, PageHeader, RelTime, SectionHeader, Segmented, Skeleton, Stat,
  Status, Textarea, Toggle, Tooltip, cn, useDisclosure, FOCUS_RING, REVEAL,
} from "../components/ui";
import { fmtMetric } from "../components/MetricChart";
import { Chart } from "@/components/ui/chatcn/chart";
import { EvalResults, type EvalCase, type EvalLabels } from "@/components/ui/chatcn/eval-results";
import {
  ResearchProgress, type ResearchCurrent, type ResearchPhase, type ResearchPlanStep,
} from "@/components/ui/chatcn/research-progress";

type Direction = ResearchGoal["direction"];
type ExpStatus = Experiment["status"];

const statusOf = (s: ExpStatus) => EXPERIMENT_STATUS[s] ?? EXPERIMENT_STATUS.discard;

const REFRESH_DEBOUNCE_MS = 1200;
const shortId = (id?: string | null) => (id ? id.slice(0, 8) : "");
const isNum = (v: number | null | undefined): v is number => typeof v === "number" && Number.isFinite(v);
const better = (a: number, b: number, dir: Direction) => (dir === "min" ? a < b : a > b);
const absTime = (ms: number) => new Date(ms).toLocaleString();

const signed = (d: number) => `${d > 0 ? "+" : d < 0 ? "−" : ""}${fmtMetric(Math.abs(d))}`;

const unset = <span className="font-normal text-fg-subtle">Not set</span>;
const dash = <span className="font-sans font-normal text-fg-subtle">–</span>;

// ---------- page ----------

export default function ResearchPage() {
  const project = useApp((s) => s.projects.find((p) => p.id === s.projectId) ?? null);
  if (!project) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <PageHeader width={1040} title="Research" />
        <div className="lf-page-scroll min-h-0 flex-1 overflow-y-auto px-8">
          <EmptyState title="No project selected">
            Research memory belongs to a project. Open or create one first.
          </EmptyState>
        </div>
      </div>
    );
  }
  return <ResearchView key={project.id} project={project} />;
}

function ResearchView({ project }: { project: Project }) {
  const [overview, setOverview] = useState<ResearchOverview | null>(null);
  // Runs give each experiment its run time; without them the column stays empty.
  const [runs, setRuns] = useState<Run[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const alive = useRef(true);

  const load = useCallback(async () => {
    setRefreshing(true);
    try {
      const [o, rs] = await Promise.all([api.researchOverview(project.id), api.listRuns(project.id).catch(() => null)]);
      if (!alive.current) return;
      setOverview(o);
      if (rs) setRuns(rs);
      setLoadError(null);
    } catch (e) {
      if (alive.current) setLoadError(errText(e));
    } finally {
      if (alive.current) setRefreshing(false);
    }
  }, [project.id]);

  // Load on mount; reload (debounced) whenever a run of this project changes, since the agent
  // archives an experiment when a run ends.
  useEffect(() => {
    alive.current = true;
    void load();
    let timer: number | undefined;
    const un = events.onRunUpdate((r) => {
      if (r.projectId !== project.id) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void load(), REFRESH_DEBOUNCE_MS);
    });
    const unMem = events.onMemory((p) => { if (p === project.id) void load(); });
    return () => {
      alive.current = false;
      window.clearTimeout(timer);
      un.then((f) => f()).catch(() => { /* already gone */ });
      unMem.then((f) => f()).catch(() => { /* already gone */ });
    };
  }, [load, project.id]);

  const goal = overview ? overview.goal ?? null : project.settings?.goal ?? null;
  const metricName = goal?.metric || "metric";
  const direction: Direction = goal?.direction ?? (lowerIsBetter(metricName) ? "min" : "max");
  const spinning = refreshing && !!overview;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader
        width={1040}
        title="Research"
        actions={
          <IconButton
            label="Refresh research memory"
            tip="Refresh"
            tipSide="bottom"
            tipAlign="end"
            aria-busy={refreshing}
            onClick={() => { if (!refreshing) void load(); }}
          >
            <RefreshCw className={cn("size-4", spinning && "animate-spin")} />
          </IconButton>
        }
      />
      <div className="lf-page-scroll min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-[1040px] animate-lf-fade space-y-8 px-8 pb-16 pt-2">
          <AutoResearchLive projectId={project.id} experiments={overview?.experiments ?? []} metricName={metricName} />
          {loadError && <ErrorNote error={`Could not load research memory: ${loadError.replace(/\.$/, "")}. Try Refresh.`} />}
          <GoalSection project={project} goal={goal} loaded={!!overview || !!loadError} onSaved={() => void load()} />
          {!overview && !loadError ? (
            <OverviewSkeleton />
          ) : overview ? (
            <>
              <ProgressSection overview={overview} goal={goal} direction={direction} />
              <NextStepSection overview={overview} />
              <ExperimentsSection overview={overview} direction={direction} metricName={metricName} runs={runs} onChanged={() => void load()} />
              <LessonsSection projectId={project.id} lessons={overview.lessons} experiments={overview.experiments} onChanged={() => void load()} />
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function StatsSkeleton({ n }: { n: number }) {
  return (
    <div className="flex gap-8">
      {Array.from({ length: n }, (_, i) => <div key={i} className="space-y-2"><Skeleton className="h-3 w-16" /><Skeleton className="h-3.5 w-20" /></div>)}
    </div>
  );
}

function OverviewSkeleton() {
  return (
    <div className="space-y-8" aria-hidden>
      <div>
        <div className="mb-1 flex h-8 items-center"><Skeleton className="h-3 w-16" /></div>
        <div className="space-y-4">
          <StatsSkeleton n={3} />
          <Skeleton className="h-[240px] rounded-lg" />
        </div>
      </div>
      <div>
        <div className="mb-1 flex h-8 items-center"><Skeleton className="h-3 w-20" /></div>
        <div className="flex h-8 items-center px-2"><Skeleton className="h-3 w-1/3" /></div>
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="flex h-9 items-center border-t border-border px-2">
            <Skeleton className={i % 2 ? "h-3 w-1/2" : "h-3 w-2/3"} />
          </div>
        ))}
      </div>
    </div>
  );
}

// ---------- goal ----------

interface GoalForm {
  objective: string; metric: string; direction: Direction;
  baseline: string; target: string; maxRuns: string; allowGpu: boolean;
}

const numText = (v?: number | null) => (isNum(v) ? String(v) : "");

function toGoalForm(g: ResearchGoal | null): GoalForm {
  return {
    objective: g?.objective ?? "",
    metric: g?.metric ?? "",
    direction: g?.direction ?? "max",
    baseline: numText(g?.baseline),
    target: numText(g?.target),
    maxRuns: numText(g?.maxRuns),
    allowGpu: g?.allowGpu ?? false,
  };
}

function parseOptional(s: string): number | null | "invalid" {
  const t = s.trim();
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : "invalid";
}

function GoalSection({
  project, goal, loaded, onSaved,
}: { project: Project; goal: ResearchGoal | null; loaded: boolean; onSaved: () => void }) {
  const [form, setForm] = useState<GoalForm>(() => toGoalForm(goal));
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [justSaved, setJustSaved] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ids = useId();
  const clearRef = useRef<HTMLButtonElement>(null);

  // Follow the stored goal (the agent can change it with set_research_goal) unless the user is mid-edit.
  const savedKey = JSON.stringify(toGoalForm(goal));
  const dirty = JSON.stringify(form) !== savedKey;
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  useEffect(() => {
    if (!dirtyRef.current) setForm(JSON.parse(savedKey) as GoalForm);
  }, [savedKey]);

  // The saved confirmation is transient.
  useEffect(() => {
    if (!justSaved) return;
    const t = window.setTimeout(() => setJustSaved(false), 4000);
    return () => window.clearTimeout(t);
  }, [justSaved]);

  const set = (patch: Partial<GoalForm>) => { setForm((f) => ({ ...f, ...patch })); setJustSaved(false); };

  const baseline = parseOptional(form.baseline);
  const target = parseOptional(form.target);
  const maxRuns = parseOptional(form.maxRuns);
  const problems: string[] = [];
  if (!form.objective.trim()) problems.push("Describe the objective.");
  if (!form.metric.trim()) problems.push("Name the metric key the runs report.");
  else if (/\s/.test(form.metric.trim())) problems.push("The metric key cannot contain spaces.");
  if (baseline === "invalid") problems.push("Baseline must be a number.");
  if (target === "invalid") problems.push("Target must be a number.");
  if (maxRuns === "invalid" || (typeof maxRuns === "number" && (!Number.isInteger(maxRuns) || maxRuns < 1))) problems.push("The experiment budget must be a whole number of at least 1.");
  const valid = problems.length === 0;

  const persist = async (next: ResearchGoal | null) => {
    setSaving(true);
    setError(null);
    try {
      // Read the project fresh so no other setting is overwritten with a stale copy.
      const fresh = (await api.listProjects()).find((p) => p.id === project.id) ?? project;
      const p = await api.saveProject({
        id: fresh.id,
        name: fresh.name,
        path: fresh.path,
        runCommand: fresh.runCommand,
        defaultBackend: fresh.defaultBackend,
        settings: { ...(fresh.settings ?? { kaggleGpu: false, instructions: "" }), goal: next },
      });
      useApp.setState((s) => ({ projects: s.projects.map((x) => (x.id === p.id ? p : x)) }));
      setForm(toGoalForm(next));
      setEditing(false);
      setConfirmClear(false);
      setJustSaved(next != null);
      onSaved();
    } catch (e) {
      setError(errText(e));
    } finally {
      setSaving(false);
    }
  };

  const save = (e?: FormEvent) => {
    e?.preventDefault();
    if (!valid || saving) return;
    void persist({
      objective: form.objective.trim(),
      metric: form.metric.trim(),
      direction: form.direction,
      baseline: typeof baseline === "number" ? baseline : null,
      target: typeof target === "number" ? target : null,
      maxRuns: typeof maxRuns === "number" ? maxRuns : null,
      allowGpu: form.allowGpu,
    });
  };

  const cancel = () => { setForm(toGoalForm(goal)); setEditing(false); setError(null); setConfirmClear(false); };
  const showForm = editing;

  return (
    <section aria-labelledby={`${ids}-h`}>
      <SectionHeader
        id={`${ids}-h`}
        title="Goal"
        actions={loaded && goal && !showForm ? (
          <Button variant="ghost" size="sm" onClick={() => setEditing(true)}><Pencil className="size-3.5" /> Edit</Button>
        ) : undefined}
      />
      {!loaded ? (
        <div className="space-y-4" aria-hidden>
          <Skeleton className="h-3.5 w-2/3" />
          <StatsSkeleton n={4} />
        </div>
      ) : showForm ? (
        <form
          onSubmit={save}
          className="max-w-[680px] animate-lf-fade space-y-4"
          onKeyDown={(e) => { if (e.key === "Escape" && !saving && !dirty) { e.preventDefault(); cancel(); } }}
        >
          <Field label="Objective">
            <Textarea
              rows={3}
              value={form.objective}
              onChange={(e) => set({ objective: e.target.value })}
              placeholder="e.g. Improve CIFAR-10 validation accuracy of the ResNet-18 baseline without increasing training time."
              autoFocus
            />
          </Field>
          <div className="grid gap-4 sm:grid-cols-[1fr_auto]">
            <Field label="Metric key" hint={<>The key your script prints, e.g. <code className="font-mono">{'::lf:: {"val_acc": 0.91}'}</code></>}>
              <Input value={form.metric} onChange={(e) => set({ metric: e.target.value })} placeholder="val_acc" className="font-mono" spellCheck={false} />
            </Field>
            <div className="space-y-1.5">
              <span className="block text-xs font-medium text-fg-muted" id={`${ids}-dir`}>Direction</span>
              <Segmented
                labelledBy={`${ids}-dir`}
                value={form.direction}
                onChange={(direction) => set({ direction })}
                items={[{ id: "max", label: "Maximize" }, { id: "min", label: "Minimize" }]}
              />
            </div>
          </div>
          <div className="grid gap-4 sm:grid-cols-3">
            <Field label="Baseline" hint="Optional. The value to beat.">
              <Input inputMode="decimal" value={form.baseline} onChange={(e) => set({ baseline: e.target.value })} placeholder="0.82" className="tabular" aria-invalid={baseline === "invalid"} />
            </Field>
            <Field label="Target" hint="Optional. AutoResearch stops here.">
              <Input inputMode="decimal" value={form.target} onChange={(e) => set({ target: e.target.value })} placeholder="0.90" className="tabular" aria-invalid={target === "invalid"} />
            </Field>
            <Field label="Budget per chat" hint="Most runs one AutoResearch chat may launch.">
              <Input inputMode="numeric" value={form.maxRuns} onChange={(e) => set({ maxRuns: e.target.value })} placeholder="20" className="tabular" aria-invalid={maxRuns === "invalid"} />
            </Field>
          </div>
          <label className="flex cursor-pointer items-start justify-between gap-6 py-1">
            <span className="min-w-0">
              <span className="block text-[13px] leading-5 text-fg">AutoResearch may use Kaggle GPUs</span>
              <span className="mt-0.5 block text-xs text-fg-muted">Off: runs stay on This PC or Kaggle CPU. On: it may spend your weekly Kaggle GPU time.</span>
            </span>
            <span className="flex h-5 items-center"><Toggle checked={form.allowGpu} onChange={(allowGpu) => set({ allowGpu })} label="AutoResearch may use Kaggle GPUs" /></span>
          </label>

          <ErrorNote error={error} />
          <div className="flex min-h-8 flex-wrap items-center gap-2 pt-2">
            {goal && confirmClear ? (
              // The confirm replaces the whole footer, so only one Cancel is ever on screen.
              <InlineConfirm
                size="md"
                question="Clear the goal?"
                verb="Clear goal"
                busy={saving}
                onConfirm={() => void persist(null)}
                onCancel={() => setConfirmClear(false)}
                returnFocus={() => clearRef.current}
                className="flex-1"
              />
            ) : (
              <>
                {goal && (
                  <Button ref={clearRef} type="button" variant="ghost" tone="danger" onClick={() => setConfirmClear(true)} disabled={saving}>Clear goal…</Button>
                )}
                <div className="min-w-0 flex-1 text-xs" aria-live="polite">
                  {dirty && !valid ? (
                    <span className="text-danger">{problems[0]}</span>
                  ) : dirty ? (
                    <span className="text-fg-subtle">Unsaved changes</span>
                  ) : null}
                </div>
                <Button type="button" variant="ghost" disabled={saving} onClick={cancel}>Cancel</Button>
                <Button type="submit" variant="primary" loading={saving} disabled={!dirty || !valid}>Save goal</Button>
              </>
            )}
          </div>
        </form>
      ) : goal ? (
        <div className="animate-lf-fade space-y-4">
          <p className="max-w-[760px] whitespace-pre-wrap text-[14px] leading-relaxed text-fg">{goal.objective}</p>
          <dl className="flex flex-wrap gap-x-8 gap-y-4">
            <Stat
              dl
              label="Metric"
              value={<>
                <span className="font-mono">{goal.metric}</span>
                <span className="ml-1.5 font-normal text-fg-subtle">{goal.direction === "min" ? "lower is better" : "higher is better"}</span>
              </>}
            />
            <Stat dl label="Baseline" value={isNum(goal.baseline) ? fmtMetric(goal.baseline) : unset} />
            <Stat dl label="Target" value={isNum(goal.target) ? fmtMetric(goal.target) : unset} />
            <Stat dl label="Budget per chat" value={isNum(goal.maxRuns) ? `${goal.maxRuns} run${goal.maxRuns === 1 ? "" : "s"}` : unset} />
            <Stat dl label="Kaggle GPU" value={goal.allowGpu ? "Allowed" : <span className="font-normal text-fg-muted">Not allowed</span>} />
          </dl>
          {justSaved && (
            <p aria-hidden className="flex animate-lf-fade items-center gap-1.5 text-xs text-fg-muted">
              <Check className="size-3.5 text-good" /> Saved. New AutoResearch chats use this goal.
            </p>
          )}
          <ErrorNote error={error} />
        </div>
      ) : (
        <EmptyState
          align="start"
          title="No goal yet"
          action={<Button variant="primary" onClick={() => setEditing(true)}><Plus className="size-3.5" /> Set goal</Button>}
        >
          AutoResearch uses the goal to decide what to keep and when to stop. The agent can also set it with
          {" "}<code className="rounded-md bg-surface-2 px-1 font-mono text-fg">set_research_goal</code>.
        </EmptyState>
      )}
      {/* Always mounted so screen readers announce the change; the visible line is in the read view. */}
      <p className="sr-only" role="status">{justSaved ? "Goal saved. New AutoResearch chats use this goal." : ""}</p>
    </section>
  );
}

// ---------- AutoResearch, live ----------

// What an AutoResearch turn is doing, in ResearchProgress' four phases: choose, work on the code, wait
// for the run, record the result. The chat status is the only source, so nothing here is guessed.
const AR_PHASE_LABELS: Record<ResearchPhase, string> = { planning: "Plan", searching: "Work", reading: "Run", writing: "Record" };
const AR_VERBS: Record<ResearchPhase, string> = {
  planning: "Choosing the next step", searching: "Working", reading: "Waiting for the run", writing: "Recording the result",
};
const AR_KIND: Record<ResearchPhase, ResearchCurrent["kind"]> = { planning: "plan", searching: "search", reading: "plan", writing: "write" };

function arPhase(s: ChatStatus): ResearchPhase {
  if (s.state === "waiting_run" || /launch_run|run_status/.test(s.message)) return "reading";
  if (/record_experiment/.test(s.message)) return "writing";
  if (s.state === "thinking") return "planning";
  return "searching";
}

const arLive = (s?: ChatStatus) => !!s && (isBusy(s.state) || s.state === "waiting_run");

/** Every AutoResearch chat of the project that is working right now, as chatcn ResearchProgress. */
function AutoResearchLive({ projectId, experiments, metricName }: { projectId: string; experiments: Experiment[]; metricName: string }) {
  const chats = useLive((s) => s.chats);
  const byChat = useLive((s) => s.byChat);
  const live = useMemo(
    () => Object.values(chats).filter((c) => c.projectId === projectId && c.autoresearch && arLive(byChat[c.id])),
    [chats, byChat, projectId],
  );
  const index = useMemo(() => {
    const chron = [...experiments].sort((a, b) => a.createdAt - b.createdAt);
    return new Map(chron.map((e, i) => [e.id, i + 1]));
  }, [experiments]);
  if (!live.length) return null;
  return (
    <section aria-label="AutoResearch at work" className="space-y-3">
      {live.map((c) => (
        <AutoResearchCard key={c.id} chat={c} status={byChat[c.id] as ChatStatus} experiments={experiments} index={index} metricName={metricName} />
      ))}
    </section>
  );
}

function AutoResearchCard({
  chat, status, experiments, index, metricName,
}: { chat: Chat; status: ChatStatus; experiments: Experiment[]; index: Map<string, number>; metricName: string }) {
  const openChat = useApp((s) => s.openChat);
  const runs = useLive((s) => s.runs);
  const [startedAt, setStartedAt] = useState<number | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  // The run this chat is waiting for, if any: the newest live run it launched.
  const run = useMemo(
    () => Object.values(runs).filter((r) => r.chatId === chat.id).sort((a, b) => b.createdAt - a.createdAt)[0] ?? null,
    [runs, chat.id],
  );
  // Started when the user last asked: the AutoResearch loop runs from that message on.
  useEffect(() => {
    let alive = true;
    api.getMessages(chat.id)
      .then((ms) => {
        const asked = [...ms].reverse().find((m) => m.role === "user" && !m.hidden);
        if (alive && asked) setStartedAt(asked.createdAt);
      })
      .catch(() => { /* no start time: the elapsed counter is left out */ });
    return () => { alive = false; };
  }, [chat.id]);

  const phase = arPhase(status);
  const runText = run ? runLabel(run) || run.command : null;
  const current: ResearchCurrent | undefined = phase === "reading" && runText
    ? { kind: AR_KIND.reading, text: runText }
    // "Thinking" only repeats the phase, so the line keeps just the verb then.
    : status.message && !/^thinking$/i.test(status.message.trim()) ? { kind: AR_KIND[phase], text: status.message } : undefined;
  // The last experiments this chat archived, then the one in progress.
  const plan: ResearchPlanStep[] = [
    ...experiments
      .filter((e) => e.chatId === chat.id)
      .sort((a, b) => a.createdAt - b.createdAt)
      .slice(-4)
      .map((e) => ({
        id: e.id,
        status: "done" as const,
        title: (
          <>
            <span className="tabular text-fg-subtle">#{index.get(e.id)}</span> {e.hypothesis || "No hypothesis recorded"}
            <span className="text-fg-subtle"> · {e.doubt ? "Unverified" : statusOf(e.status).label}{isNum(e.metric) ? `, ${metricName} ${fmtMetric(e.metric)}` : ""}</span>
          </>
        ),
      })),
    { id: "now", status: "active", title: runText ? <>Running <span className="font-mono text-[12px]">{runText}</span></> : "Next experiment" },
  ];
  const stop = isBusy(status.state)
    ? () => { setError(null); api.stopTurn(chat.id).catch((e) => setError(`Could not stop AutoResearch: ${errText(e)}`)); }
    : undefined;

  return (
    <div className="space-y-2">
      <ResearchProgress
        status="running"
        phase={phase}
        phaseLabels={AR_PHASE_LABELS}
        liveLabels={AR_VERBS}
        current={current}
        plan={plan}
        startedAt={startedAt}
        onCancel={stop}
        title={
          <button
            type="button"
            onClick={() => openChat(chat.id)}
            title="Open the chat"
            className={`rounded-md text-left underline-offset-2 hover:underline ${FOCUS_RING}`}
          >
            AutoResearch in “{chat.title || "Untitled chat"}”
          </button>
        }
      />
      <ErrorNote error={error} />
    </div>
  );
}

// ---------- progress ----------

function ProgressSection({ overview, goal, direction }: { overview: ResearchOverview; goal: ResearchGoal | null; direction: Direction }) {
  const exps = overview.experiments;
  const counts = useMemo(() => {
    const c: Record<ExpStatus, number> = { keep: 0, discard: 0, crash: 0, baseline: 0 };
    for (const e of exps) c[e.status] = (c[e.status] ?? 0) + 1;
    return c;
  }, [exps]);

  const best = useMemo(() => {
    const byId = exps.find((e) => e.id === overview.bestId);
    if (byId && isNum(byId.metric)) return byId.metric;
    let b: number | null = null;
    for (const e of exps) {
      if ((e.status === "keep" || e.status === "baseline") && !e.doubt && isNum(e.metric) && (b == null || better(e.metric, b, direction))) b = e.metric;
    }
    return b;
  }, [exps, overview.bestId, direction]);

  const baseline = isNum(goal?.baseline) ? goal.baseline : exps.find((e) => e.status === "baseline" && !e.doubt && isNum(e.metric))?.metric ?? null;
  // In the unit the runs report: 90.5 in the goal is 0.905 when they print fractions.
  const target = isNum(overview.target) ? overview.target : isNum(goal?.target) ? goal.target : null;
  const delta = best != null && baseline != null ? best - baseline : null;
  const improved = delta != null && delta !== 0 && better(best as number, baseline as number, direction);
  const metricName = goal?.metric || "metric";
  const breakdown = ([[counts.keep, "kept"], [counts.discard, "discarded"], [counts.crash, "crashed"], [counts.baseline, "baseline"]] as const)
    .filter(([c]) => c > 0)
    .map(([c, w]) => `${c} ${w}`)
    .join(" · ");

  return (
    <section>
      <SectionHeader
        title="Progress"
        actions={overview.targetReached ? <Status tone="good">Target reached</Status> : undefined}
      />
      {exps.length === 0 ? (
        <EmptyState align="start" title="No experiments yet">
          The agent archives each experiment here when a run ends. Turn on AutoResearch in the chat composer to start a loop.
        </EmptyState>
      ) : (
        <div className="space-y-4">
          <dl className="flex flex-wrap gap-x-8 gap-y-4">
            {/* The best value itself is the chart's headline. */}
            <Stat
              dl
              label={<>Best versus baseline</>}
              hint={baseline != null ? `Baseline ${fmtMetric(baseline)}` : "No baseline yet"}
              value={delta == null ? dash
                : delta === 0 ? <span className="font-normal text-fg-muted">No change</span>
                  : <span className={improved ? "text-good" : "text-danger"}>{signed(delta)}</span>}
            />
            {target != null && <Stat dl label="Target" value={fmtMetric(target)} />}
            <Stat
              dl
              label="Experiments"
              hint={breakdown || undefined}
              value={<>{exps.length}{breakdown && <span className="ml-2 text-xs font-normal text-fg-subtle">{breakdown}</span>}</>}
            />
          </dl>
          <ProgressChart experiments={exps} direction={direction} target={target} metricName={metricName} />
        </div>
      )}
    </section>
  );
}

/** Best so far after each experiment, and each experiment's own value, as a chatcn line chart. */
function ProgressChart({
  experiments, direction, target, metricName,
}: { experiments: Experiment[]; direction: Direction; target: number | null; metricName: string }) {
  const rows = useMemo(() => {
    const chron = [...experiments].sort((a, b) => a.createdAt - b.createdAt);
    let best: number | null = null;
    return chron.map((exp, i) => {
      const y = isNum(exp.metric) ? exp.metric : null;
      if (y != null && !exp.doubt && (exp.status === "keep" || exp.status === "baseline") && (best == null || better(y, best, direction))) best = y;
      return { label: `#${i + 1}`, best, result: y };
    });
  }, [experiments, direction]);

  const firstAt = rows.findIndex((r) => r.best != null);
  if (!rows.some((r) => r.result != null)) {
    return (
      <p className="text-xs text-fg-muted">
        No experiment has reported <span className="font-mono text-fg">{metricName}</span> yet, so there is nothing to plot.
      </p>
    );
  }
  const first = firstAt >= 0 ? (rows[firstAt].best as number) : null;
  const last = rows[rows.length - 1].best;
  const headline = last != null && first != null ? {
    value: last,
    // Relative change of the best against the first kept result.
    delta: firstAt < rows.length - 1 && first !== 0 ? (last - first) / Math.abs(first) : undefined,
    label: firstAt < rows.length - 1 ? `best so far, from ${fmtMetric(first)} at ${rows[firstAt].label}` : "best so far",
    goodDirection: direction === "min" ? "down" as const : "up" as const,
  } : undefined;

  return (
    <Chart
      type="line"
      curve="linear"
      variant="plain"
      data={rows}
      xKey="label"
      series={[{ key: "best", label: "Best so far" }, { key: "result", label: `Each ${metricName}` }]}
      format={fmtMetric}
      headline={headline}
      height={220}
      footer={[
        target != null ? `Target ${fmtMetric(target)}.` : null,
        "Only kept and baseline experiments move the best line; crashed ones leave a gap.",
      ].filter(Boolean).join(" ")}
      summary={`${metricName} over ${rows.length} experiment${rows.length === 1 ? "" : "s"}${last != null ? `, best so far ${fmtMetric(last)}` : ""}${target != null ? `, target ${fmtMetric(target)}` : ""}.`}
    />
  );
}

// ---------- experiments ----------

const EXP_LABELS: EvalLabels = {
  case: "Experiment", input: "Idea", expected: "Predicted", noExpected: "No prediction recorded.", output: "Result", score: "Score",
  latency: "Run time", result: "Outcome", reasoning: "Agent's note", passed: "Kept", failed: "Not kept", error: "Crashed",
  passRate: "Kept", avgScore: "Average score", durationMs: "Run time",
};

function ExperimentsSection({
  overview, direction, metricName, runs, onChanged,
}: { overview: ResearchOverview; direction: Direction; metricName: string; runs: Run[]; onChanged: () => void }) {
  const chron = useMemo(() => [...overview.experiments].sort((a, b) => a.createdAt - b.createdAt), [overview.experiments]);
  const index = useMemo(() => new Map(chron.map((e, i) => [e.id, i + 1])), [chron]);
  const byId = useMemo(() => new Map(chron.map((e) => [e.id, e])), [chron]);
  const runsById = useMemo(() => new Map(runs.map((r) => [r.id, r])), [runs]);

  const { cases, baseline, durationMs } = useMemo(() => {
    // Score: where the value sits between the worst (0) and the best (1) of these experiments. The
    // range comes from the results that count, as "best" does: an unverified outlier does not set
    // either end (it is clamped to it instead). With fewer than two of those, every value counts.
    const reported = chron.filter((e) => e.status !== "crash" && isNum(e.metric));
    const counted = reported.filter((e) => !e.doubt).map((e) => e.metric as number);
    const values = counted.length >= 2 ? counted : reported.map((e) => e.metric as number);
    const lo = values.length ? Math.min(...values) : 0, hi = values.length ? Math.max(...values) : 0;
    const score = (m: number) => {
      if (!(hi > lo)) return 1;
      const t = direction === "min" ? (hi - m) / (hi - lo) : (m - lo) / (hi - lo);
      return Number.isFinite(t) ? Math.min(1, Math.max(0, t)) : 1;
    };
    const took = (e: Experiment) => {
      const r = e.runId ? runsById.get(e.runId) : undefined;
      return r?.startedAt && r.endedAt && r.endedAt >= r.startedAt ? r.endedAt - r.startedAt : undefined;
    };
    const cases: EvalCase[] = chron.map((e) => {
      const parent = e.parentId ? byId.get(e.parentId) : undefined;
      const d = isNum(e.metric) && parent && isNum(parent.metric) && e.status !== "crash" ? e.metric - parent.metric : null;
      const crashed = e.status === "crash";
      const note = [
        e.area ? `Changed: ${e.area}.` : null,
        e.doubt ? `Not counted as a result: ${e.doubt}` : null,
        isNum(e.best) && isNum(e.last) && Math.abs(e.best - e.last) > 1e-9 ? `Ended at ${fmtMetric(e.last)}, which counts. Its best on the way was ${fmtMetric(e.best)}.` : null,
        e.lesson ? `Lesson: ${e.lesson}` : null,
        e.id === overview.bestId ? "This is the best experiment." : null,
        e.id === overview.suggestedParentId ? "Suggested parent for the next experiment." : null,
      ].filter(Boolean).join(" ");
      return {
        id: e.id,
        input: e.hypothesis || "No hypothesis recorded",
        expected: isNum(e.expected) ? fmtMetric(e.expected) : undefined,
        output: crashed ? undefined : isNum(e.metric)
          ? `${fmtMetric(e.metric)}${e.doubt ? " · unverified" : e.status === "baseline" ? " · baseline" : ""}${d != null && parent ? ` (${signed(d)} vs #${index.get(parent.id)})` : ""}`
          : "No value",
        score: crashed || !isNum(e.metric) ? undefined : score(e.metric),
        status: crashed ? "error" : !e.doubt && (e.status === "keep" || e.status === "baseline") ? "passed" : "failed",
        errorText: crashed ? (isNum(e.metric) ? `Crashed after reporting ${fmtMetric(e.metric)}.` : "The run crashed before it reported a value.") : undefined,
        latencyMs: took(e),
        grader: `${metricName}, ${direction === "min" ? "lower" : "higher"} is better`,
        reasoning: note || undefined,
      };
    });
    const base = chron.find((e) => e.status === "baseline" && !e.doubt && isNum(e.metric));
    const known = cases.map((c) => c.latencyMs).filter((v): v is number => v != null);
    return {
      cases,
      baseline: base && values.length > 1 ? { label: `baseline #${index.get(base.id)}, ${metricName} ${fmtMetric(base.metric as number)}`, avgScore: score(base.metric as number) } : undefined,
      durationMs: known.length ? known.reduce((a, b) => a + b, 0) : undefined,
    };
  }, [chron, byId, index, runsById, direction, metricName, overview.bestId, overview.suggestedParentId]);

  if (!cases.length) return null;
  return (
    <section>
      <SectionHeader
        title="Experiments"
        description="Discarded and crashed experiments stay here so the agent does not repeat them. Score places each result between the worst (0) and the best (1) one."
      />
      <EvalResults
        title="Results"
        meta={`${metricName}, ${direction === "min" ? "lower" : "higher"} is better`}
        cases={cases}
        baseline={baseline}
        metrics={{ durationMs }}
        summaryMetrics={["passRate", "avgScore", "durationMs"]}
        labels={EXP_LABELS}
        defaultSort={{ key: "index", direction: "desc" }}
        maxHeight={640}
        renderDetails={(c) => {
          const e = byId.get(c.id);
          if (!e) return null;
          return (
            <ExperimentActions
              key={e.id}
              e={e}
              n={index.get(e.id) ?? 0}
              parentN={e.parentId ? index.get(e.parentId) ?? null : null}
              onChanged={onChanged}
            />
          );
        }}
      />
    </section>
  );
}

/** What an open experiment offers beyond its figures: the code change, its parent and run, and Delete. */
function ExperimentActions({ e, n, parentN, onChanged }: { e: Experiment; n: number; parentN: number | null; onChanged: () => void }) {
  const openRun = useApp((s) => s.openRun);
  const change = useDisclosure();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const changeId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);

  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.deleteExperiment(e.id);
      onChanged();
    } catch (err) {
      setError(errText(err));
      setBusy(false);
    }
  };

  return (
    <div className="space-y-2 pb-4 pe-4 ps-9">
      <div className="flex min-h-7 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-fg-subtle">
        {e.change && (
          <button
            type="button"
            onClick={change.toggle}
            aria-expanded={change.open}
            aria-controls={changeId}
            className={`-ml-1 inline-flex h-6 items-center gap-1 rounded-md px-1 text-fg-muted transition-colors duration-150 hover:bg-surface-3 hover:text-fg ${FOCUS_RING}`}
          >
            <ChevronRight aria-hidden className={cn("size-3.5 transition-transform duration-200 ease-[var(--ease-out)] motion-reduce:transition-none", change.open && "rotate-90")} /> Code change
          </button>
        )}
        {e.parentId && (
          <span title={`Parent experiment ${e.parentId}`}>
            Parent {parentN ? <span className="tabular">#{parentN}</span> : <span className="font-mono">{shortId(e.parentId)}</span>}
          </span>
        )}
        {e.runId && (
          <Tooltip content="Open this run">
            <button
              type="button"
              onClick={() => openRun(e.runId ?? null)}
              className={`rounded-md text-accent underline-offset-2 hover:underline ${FOCUS_RING}`}
            >
              Run <span className="font-mono">{shortId(e.runId)}</span>
            </button>
          </Tooltip>
        )}
        <span className="tabular">{absTime(e.createdAt)}</span>
        <span className="flex-1" />
        {confirm ? (
          <InlineConfirm
            layout="row"
            question="Delete this experiment?"
            verb="Delete experiment"
            busy={busy}
            onConfirm={() => void remove()}
            onCancel={() => setConfirm(false)}
            returnFocus={() => triggerRef.current}
          />
        ) : (
          <IconButton ref={triggerRef} label={`Delete experiment #${n}`} tip="Delete experiment…" tone="danger" onClick={() => setConfirm(true)}>
            <Trash2 className="size-4" />
          </IconButton>
        )}
      </div>
      {e.change && (
        <Collapse open={change.open} mounted={change.mounted} id={changeId}>
          <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-surface-2 px-3 py-2.5 font-mono text-xs leading-relaxed text-fg">{e.change}</pre>
        </Collapse>
      )}
      <ErrorNote error={error} />
    </div>
  );
}

// ---------- next step ----------

const PHASE: Record<Strategy["phase"], string> = {
  baseline: "Measure first", fix: "Get back to working code", exploit: "Keep going", widen: "Try another part", jump: "Change direction", done: "Goal reached",
};

/** What the results so far say about the next experiment. The agent gets the same advice. */
function NextStepSection({ overview }: { overview: ResearchOverview }) {
  const s = overview.strategy;
  if (!s || !overview.experiments.length) return null;
  return (
    <section>
      <SectionHeader title="Next step" />
      <div className="grid gap-x-10 gap-y-5 md:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <div>
          <p className="text-[15px] font-medium text-fg">{PHASE[s.phase]}</p>
          <p className="pt-1 text-[13px] leading-relaxed text-fg-muted">{s.advice}</p>
          <p className="pt-2 text-xs text-fg-subtle">
            {[
              s.sinceBest ? `${s.sinceBest} experiment${s.sinceBest === 1 ? "" : "s"} since the best one` : "The last experiment is the best one",
              s.predicted ? `${s.predicted - s.hopeful} of ${s.predicted} predictions were met or beaten` : null,
            ].filter(Boolean).join(" · ")}
          </p>
        </div>
        {s.areas.length > 0 && (
          <div>
            <p className="pb-1 text-xs font-medium text-fg-subtle">What paid off, by kind of change</p>
            <ul className="space-y-1.5">
              {s.areas.map((a) => (
                <li key={a.area} className="flex items-center gap-3 text-xs text-fg-muted">
                  <span className="w-24 shrink-0 truncate">{a.area}</span>
                  <span aria-hidden className="h-1.5 flex-1 overflow-hidden rounded-full bg-surface-3"><span className="block h-full rounded-full bg-good" style={{ width: `${(a.kept / a.tried) * 100}%` }} /></span>
                  <span className="tabular w-16 shrink-0 text-right text-fg-subtle">{a.kept} of {a.tried}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </section>
  );
}

// ---------- lessons ----------

function LessonsSection({
  projectId, lessons, experiments, onChanged,
}: { projectId: string; lessons: Lesson[]; experiments: Experiment[]; onChanged: () => void }) {
  const [text, setText] = useState("");
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ids = useId();
  const index = useMemo(() => {
    const chron = [...experiments].sort((a, b) => a.createdAt - b.createdAt);
    return new Map(chron.map((e, i) => [e.id, i + 1]));
  }, [experiments]);
  const sorted = useMemo(() => [...lessons].sort((a, b) => b.createdAt - a.createdAt), [lessons]);

  const add = async (e?: FormEvent) => {
    e?.preventDefault();
    const t = text.trim();
    if (!t || adding) return;
    setAdding(true);
    setError(null);
    try {
      await api.saveLesson(projectId, t);
      setText("");
      onChanged();
    } catch (err) {
      setError(errText(err));
    } finally {
      setAdding(false);
    }
  };

  return (
    <section>
      <SectionHeader title="Lessons" description="Every future agent chat in this project sees these." />
      {sorted.length === 0 ? (
        <EmptyState align="start" title="No lessons yet" className="mb-4">
          The agent distills them from experiments, and you can add your own.
        </EmptyState>
      ) : (
        <ul className="-mx-2 mb-4">
          {sorted.map((l) => <LessonRow key={l.id} l={l} n={l.experimentId ? index.get(l.experimentId) ?? null : null} onChanged={onChanged} />)}
        </ul>
      )}
      <form onSubmit={add} className="max-w-[680px] space-y-2">
        <label htmlFor={`${ids}-new`} className="sr-only">Add a lesson</label>
        <div className="flex gap-2">
          <Input
            id={`${ids}-new`}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="Add a lesson, e.g. label smoothing above 0.1 hurts val_acc here"
          />
          <Button type="submit" loading={adding} disabled={!text.trim()}>{!adding && <Plus className="size-3.5" />} Add</Button>
        </div>
        <ErrorNote error={error} />
      </form>
    </section>
  );
}

function LessonRow({ l, n, onChanged }: { l: Lesson; n: number | null; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.deleteLesson(l.id);
      onChanged();
    } catch (e) {
      setError(errText(e));
      setBusy(false);
    }
  };
  return (
    <li className={cn("group lf-row rounded-lg px-2 py-2 hover:bg-surface-2", confirm && "bg-surface-2")}>
      <div className="flex items-start gap-3">
        <p className="min-w-0 flex-1 text-[13px] leading-5 text-fg">{l.text}</p>
        <span className="flex h-5 shrink-0 items-center gap-1.5 text-[11px] text-fg-subtle">
          {n != null && <span className="tabular" title={`From experiment #${n}`}>#{n}</span>}
          <RelTime ms={l.createdAt} />
        </span>
        {confirm ? (
          <InlineConfirm
            layout="row"
            question="Delete this lesson?"
            verb="Delete lesson"
            busy={busy}
            onConfirm={() => void remove()}
            onCancel={() => setConfirm(false)}
            returnFocus={() => triggerRef.current}
            className="-my-1"
          />
        ) : (
          <IconButton ref={triggerRef} label="Delete lesson" tip="Delete lesson…" tone="danger" onClick={() => setConfirm(true)} className={cn("-my-1", REVEAL)}>
            <Trash2 className="size-4" />
          </IconButton>
        )}
      </div>
      {error && <div className="mt-2"><ErrorNote error={error} /></div>}
    </li>
  );
}
