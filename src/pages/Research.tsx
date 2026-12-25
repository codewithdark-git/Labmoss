// Research memory for the current project: the goal that drives AutoResearch, every archived
// experiment with its metric (keep or discard is decided by the metric), a progress plot of
// best-so-far over time, and the lessons that are shown to every future agent chat.
import { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type MouseEvent } from "react";
import { Check, ChevronRight, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import {
  api, errText, events,
  type Experiment, type Lesson, type Project, type ResearchGoal, type ResearchOverview, type Strategy,
} from "../lib/api";
import { useApp } from "../lib/store";
import { EXPERIMENT_STATUS } from "../lib/labels";
import {
  Button, Collapse, EmptyState, ErrorNote, Field, IconButton, InlineConfirm, Input, PageHeader, RelTime, SectionHeader, Segmented, Skeleton, Stat,
  Status, Textarea, Toggle, Tooltip, cn, useDisclosure, FOCUS_RING, REVEAL,
} from "../components/ui";
import { AXIS_TEXT, CHART_PAD, ChartTip, Legend, SERIES_COLORS, TipRow, fmtTick, niceStep, ticks, useWidth } from "../components/chart";
import { fmtMetric } from "../components/MetricChart";

type Direction = ResearchGoal["direction"];
type ExpStatus = Experiment["status"];

const statusOf = (s: ExpStatus) => EXPERIMENT_STATUS[s] ?? EXPERIMENT_STATUS.discard;

const REFRESH_DEBOUNCE_MS = 1200;
const shortId = (id?: string | null) => (id ? id.slice(0, 8) : "");
const isNum = (v: number | null | undefined): v is number => typeof v === "number" && Number.isFinite(v);
const better = (a: number, b: number, dir: Direction) => (dir === "min" ? a < b : a > b);
const absTime = (ms: number) => new Date(ms).toLocaleString();

const signed = (d: number) => `${d > 0 ? "+" : d < 0 ? "−" : ""}${fmtMetric(Math.abs(d))}`;

function ExperimentStatus({ status, className }: { status: ExpStatus; className?: string }) {
  const st = statusOf(status);
  return <Status tone={st.tone} className={className}>{st.label}</Status>;
}

/** Secondary row action: hidden until the row is hovered or holds focus, then fades in. */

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
  const [loadError, setLoadError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const alive = useRef(true);

  const load = useCallback(async () => {
    setRefreshing(true);
    try {
      const o = await api.researchOverview(project.id);
      if (!alive.current) return;
      setOverview(o);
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
  const direction: Direction = goal?.direction ?? "max";
  const metricName = goal?.metric || "metric";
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
          {loadError && <ErrorNote error={`Could not load research memory: ${loadError.replace(/\.$/, "")}. Try Refresh.`} />}
          <GoalSection project={project} goal={goal} loaded={!!overview || !!loadError} onSaved={() => void load()} />
          {!overview && !loadError ? (
            <OverviewSkeleton />
          ) : overview ? (
            <>
              <ProgressSection overview={overview} goal={goal} direction={direction} />
              <NextStepSection overview={overview} />
              <ExperimentsSection overview={overview} direction={direction} metricName={metricName} onChanged={() => void load()} />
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
            <Stat dl label={<>Best <span className="font-mono">{metricName}</span></>} value={best != null ? fmtMetric(best) : dash} />
            <Stat
              dl
              label="Versus baseline"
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

interface ChartPt { idx: number; exp: Experiment; y: number | null; bestSoFar: number | null }

const CH = 240;
// Same padding as MetricChart so gridlines line up across the two charts.
const CPAD = CHART_PAD;
const KEPT_COLOR = SERIES_COLORS[0];
const OTHER_COLOR = "var(--lf-fg-subtle)";

function ProgressChart({
  experiments, direction, target, metricName,
}: { experiments: Experiment[]; direction: Direction; target: number | null; metricName: string }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const W = Math.max(260, width);

  const pts = useMemo<ChartPt[]>(() => {
    const chron = [...experiments].sort((a, b) => a.createdAt - b.createdAt);
    let best: number | null = null;
    return chron.map((exp, i) => {
      const y = isNum(exp.metric) ? exp.metric : null;
      if (y != null && !exp.doubt && (exp.status === "keep" || exp.status === "baseline") && (best == null || better(y, best, direction))) best = y;
      return { idx: i + 1, exp, y, bestSoFar: best };
    });
  }, [experiments, direction]);

  const geom = useMemo(() => {
    const ys = pts.map((p) => p.y).filter(isNum);
    if (target != null) ys.push(target);
    if (!ys.length) return null;
    const n = pts.length;
    let x0 = 1, x1 = Math.max(1, n);
    if (x0 === x1) { x0 = 0; x1 = 2; }
    let y0 = Math.min(...ys), y1 = Math.max(...ys);
    if (y0 === y1) { const d = Math.abs(y0) * 0.1 || 1; y0 -= d; y1 += d; }
    const ystep = niceStep(y0, y1, 4);
    if (ystep > 0) { y0 = Math.floor(y0 / ystep) * ystep; y1 = Math.ceil(y1 / ystep) * ystep; }
    const iw = W - CPAD.l - CPAD.r, ih = CH - CPAD.t - CPAD.b;
    // 8px inset left and right so the first and last dots are not clipped.
    const sx = (x: number) => CPAD.l + 8 + ((x - x0) / (x1 - x0)) * (iw - 16);
    const sy = (y: number) => CPAD.t + (1 - (y - y0) / (y1 - y0)) * ih;

    // Running best as a step line: flat until the next improvement, then a vertical jump.
    let d = "";
    let last: number | null = null;
    for (const p of pts) {
      if (p.bestSoFar == null) continue;
      if (last == null) d = `M${sx(p.idx).toFixed(1)},${sy(p.bestSoFar).toFixed(1)}`;
      else if (p.bestSoFar !== last) d += `H${sx(p.idx).toFixed(1)}V${sy(p.bestSoFar).toFixed(1)}`;
      last = p.bestSoFar;
    }
    if (d) d += `H${sx(pts[pts.length - 1].idx).toFixed(1)}`;

    const xt = ticks(x0, x1, Math.max(1, niceStep(x0, x1, Math.max(2, Math.floor(iw / 70))))).filter((t) => Number.isInteger(t) && t >= 1 && t <= n);
    return { sx, sy, bestPath: d, yt: ticks(y0, y1, ystep), ystep, xt };
  }, [pts, target, W]);

  const nearest = (px: number) => {
    if (!geom || !pts.length) return null;
    let bi = 0, bd = Infinity;
    pts.forEach((p, i) => {
      const dd = Math.abs(geom.sx(p.idx) - px);
      if (dd < bd) { bd = dd; bi = i; }
    });
    return bi;
  };
  const onMove = (e: MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width) setHover(nearest(((e.clientX - rect.left) / rect.width) * W));
  };
  const onKey = (e: KeyboardEvent<SVGSVGElement>) => {
    if (!pts.length) return;
    let next: number | null = null;
    if (e.key === "ArrowRight") next = Math.min(pts.length - 1, (hover ?? -1) + 1);
    else if (e.key === "ArrowLeft") next = Math.max(0, (hover ?? pts.length) - 1);
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = pts.length - 1;
    else if (e.key === "Escape") { setHover(null); return; }
    if (next != null) { e.preventDefault(); setHover(next); }
  };

  const hp = hover != null ? pts[hover] : null;
  const hx = hp && geom ? geom.sx(hp.idx) : 0;
  const withMetric = pts.filter((p) => p.y != null).length;

  if (!geom) {
    return (
      <p className="text-xs text-fg-muted">
        No experiment has reported <span className="font-mono text-fg">{metricName}</span> yet, so there is nothing to plot.
      </p>
    );
  }

  return (
    <figure className="m-0 space-y-2">
      <div ref={ref} className="relative">
        {width === 0 ? <div style={{ height: CH }} /> : (
          <svg
            width={W} height={CH} viewBox={`0 0 ${W} ${CH}`}
            onMouseMove={onMove} onMouseLeave={() => setHover(null)}
            onKeyDown={onKey} onBlur={() => setHover(null)}
            tabIndex={0}
            role="img"
            aria-label={`${metricName} across ${pts.length} experiments, ${withMetric} with a value. Use the arrow keys to read each experiment.`}
            className={`block select-none rounded-lg ${FOCUS_RING}`}
          >
            {geom.yt.map((t) => (
              <g key={`y${t}`}>
                <line x1={CPAD.l} x2={W - CPAD.r} y1={geom.sy(t)} y2={geom.sy(t)} stroke="var(--lf-border)" strokeWidth={1} shapeRendering="crispEdges" />
                <text x={CPAD.l - 8} y={geom.sy(t) + 3.5} textAnchor="end" {...AXIS_TEXT}>{fmtTick(t, geom.ystep)}</text>
              </g>
            ))}
            {geom.xt.map((t) => (
              <text key={`x${t}`} x={geom.sx(t)} y={CH - 4} textAnchor="middle" {...AXIS_TEXT}>{t}</text>
            ))}

            {target != null && (
              <g>
                <line x1={CPAD.l} x2={W - CPAD.r} y1={geom.sy(target)} y2={geom.sy(target)} stroke="var(--lf-fg-subtle)" strokeWidth={1} strokeDasharray="4 4" shapeRendering="crispEdges" />
                <text x={CPAD.l + 4} y={geom.sy(target) < CPAD.t + 14 ? geom.sy(target) + 14 : geom.sy(target) - 6} textAnchor="start" {...AXIS_TEXT} fill="var(--lf-fg-muted)">Target {fmtMetric(target)}</text>
              </g>
            )}

            {geom.bestPath && (
              <path d={geom.bestPath} fill="none" stroke={KEPT_COLOR} strokeWidth={1.5} strokeLinejoin="round" />
            )}

            {hp && (
              <line x1={hx} x2={hx} y1={CPAD.t} y2={CH - CPAD.b} stroke="var(--lf-border-strong)" strokeWidth={1} pointerEvents="none" shapeRendering="crispEdges" />
            )}

            {pts.map((p, i) => {
              const cx = geom.sx(p.idx);
              const active = hover === i;
              if (p.y == null) {
                // No metric (usually a crash): a small cross on the floor of the plot.
                const cy = CH - CPAD.b - 4;
                return (
                  <g key={p.exp.id} stroke={p.exp.status === "crash" ? "var(--lf-danger)" : OTHER_COLOR} strokeOpacity={active ? 1 : 0.6} strokeWidth={1.25} strokeLinecap="round">
                    <line x1={cx - 2.5} x2={cx + 2.5} y1={cy - 2.5} y2={cy + 2.5} />
                    <line x1={cx - 2.5} x2={cx + 2.5} y1={cy + 2.5} y2={cy - 2.5} />
                  </g>
                );
              }
              const cy = geom.sy(p.y);
              const kept = !p.exp.doubt && (p.exp.status === "keep" || p.exp.status === "baseline");
              return kept ? (
                <circle key={p.exp.id} cx={cx} cy={cy} r={active ? 4.5 : 3.5} fill={KEPT_COLOR} stroke="var(--lf-bg)" strokeWidth={1.5} />
              ) : (
                <circle
                  key={p.exp.id} cx={cx} cy={cy} r={active ? 4 : 3}
                  fill={OTHER_COLOR} fillOpacity={active ? 0.9 : 0.45}
                  stroke={p.exp.status === "crash" ? "var(--lf-danger)" : "none"} strokeWidth={1}
                />
              );
            })}
          </svg>
        )}
        {hp && width > 0 && (
          <ChartTip x={hx} width={W}>
            <div className="w-60">
              <div className="flex items-center gap-2">
                <span className="text-fg-subtle">#{hp.idx}</span>
                {hp.exp.doubt ? <Status tone="warn" className="text-[11px]">Unverified</Status> : <ExperimentStatus status={hp.exp.status} className="text-[11px]" />}
                <span className="ml-auto font-mono font-medium">{hp.y != null ? fmtMetric(hp.y) : <span className="font-sans font-normal text-fg-subtle">No value</span>}</span>
              </div>
              <div className="mt-0.5 line-clamp-3 text-fg-muted">{hp.exp.hypothesis || "No hypothesis recorded."}</div>
              {hp.bestSoFar != null && <div className="mt-1"><TipRow color={KEPT_COLOR} label="Best so far" value={fmtMetric(hp.bestSoFar)} /></div>}
            </div>
          </ChartTip>
        )}
      </div>
      <figcaption aria-hidden className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-fg-subtle">
        <Legend items={[
          { label: "Kept or baseline", color: KEPT_COLOR },
          { label: "Discarded", color: "color-mix(in oklab, var(--lf-fg-subtle) 60%, transparent)" },
        ]} />
        <span className="inline-flex items-center gap-1.5"><span className="text-[11px] leading-none text-danger">×</span>Crashed, no value</span>
        <span className="inline-flex items-center gap-1.5"><span className="h-[1.5px] w-3 rounded-full bg-accent" />Best so far</span>
        {target != null && <span className="inline-flex items-center gap-1.5"><span className="w-3 border-t border-dashed border-fg-subtle" />Target</span>}
        <span className="ml-auto">Experiment number</span>
      </figcaption>
    </figure>
  );
}

// ---------- experiments ----------

function ExperimentsSection({
  overview, direction, metricName, onChanged,
}: { overview: ResearchOverview; direction: Direction; metricName: string; onChanged: () => void }) {
  const list = useMemo(() => [...overview.experiments].sort((a, b) => b.createdAt - a.createdAt), [overview.experiments]);
  const index = useMemo(() => {
    const chron = [...overview.experiments].sort((a, b) => a.createdAt - b.createdAt);
    return new Map(chron.map((e, i) => [e.id, i + 1]));
  }, [overview.experiments]);
  const metricById = useMemo(() => new Map(overview.experiments.map((e) => [e.id, e.metric ?? null])), [overview.experiments]);
  if (!list.length) return null;
  return (
    <section>
      <SectionHeader
        title="Experiments"
        description="Discarded and crashed experiments stay here so the agent does not repeat them."
      />
      <table className="lf-table table-fixed" aria-label="Experiments, newest first">
        <colgroup>
          <col className="w-8" />
          <col className="w-12" />
          <col />
          <col className="w-28" />
          <col className="w-24" />
          <col className="w-24" />
          <col className="w-14" />
        </colgroup>
        <thead>
          <tr>
            <th className="pr-0"><span className="sr-only">Details</span></th>
            <th className="text-right">#</th>
            <th>Hypothesis</th>
            <th>Status</th>
            <th className="truncate text-right font-mono" title={metricName}>{metricName}</th>
            <th className="text-right" title="Change versus the parent experiment">Change</th>
            <th className="text-right"><span className="sr-only">Archived</span></th>
          </tr>
        </thead>
        <tbody>
          {list.map((e) => (
            <ExperimentRow
              key={e.id}
              e={e}
              n={index.get(e.id) ?? 0}
              parentN={e.parentId ? index.get(e.parentId) ?? null : null}
              parentMetric={e.parentId ? metricById.get(e.parentId) ?? null : null}
              direction={direction}
              metricName={metricName}
              isBest={e.id === overview.bestId}
              isNext={e.id === overview.suggestedParentId}
              onChanged={onChanged}
            />
          ))}
        </tbody>
      </table>
    </section>
  );
}

function ExperimentRow({
  e, n, parentN, parentMetric, direction, metricName, isBest, isNext, onChanged,
}: {
  e: Experiment; n: number; parentN: number | null; parentMetric: number | null; direction: Direction; metricName: string;
  isBest: boolean; isNext: boolean; onChanged: () => void;
}) {
  const openRun = useApp((s) => s.openRun);
  const row = useDisclosure();
  const change = useDisclosure();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const detailId = useId();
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

  const delta = isNum(e.metric) && isNum(parentMetric) && e.status !== "crash" ? e.metric - parentMetric : null;
  const deltaTone = delta == null || Math.abs(delta) < 1e-12 ? "text-fg-subtle" : better(e.metric as number, parentMetric as number, direction) ? "text-good" : "text-danger";

  const rowLabel = [
    `Experiment ${n}: ${e.hypothesis || "no hypothesis recorded"}`,
    e.doubt ? "unverified" : statusOf(e.status).label,
    `${metricName} ${isNum(e.metric) ? fmtMetric(e.metric) : "no value"}`,
    delta != null ? `${signed(delta)} versus parent` : null,
    isBest ? "best" : null,
    isNext ? "next parent" : null,
  ].filter(Boolean).join(", ");

  return (
    <Fragment>
      <tr onClick={row.toggle} aria-selected={row.open} className="cursor-pointer">
        <td className="pr-0">
          <IconButton
            size="sm"
            label={rowLabel}
            tip={false}
            aria-expanded={row.open}
            aria-controls={detailId}
            onClick={(ev) => { ev.stopPropagation(); row.toggle(); }}
            className="-ml-1 hover:bg-surface-3"
          >
            <ChevronRight aria-hidden className={cn("transition-transform duration-200 ease-[var(--ease-out)]", row.open && "rotate-90")} />
          </IconButton>
        </td>
        <td className="num meta">{n}</td>
        <td>
          <div className="flex min-w-0 items-center gap-2">
            <span className={cn("truncate", e.hypothesis ? "text-fg" : "text-fg-subtle")} title={e.hypothesis || undefined}>
              {e.hypothesis || "No hypothesis recorded"}
            </span>
            {isBest && <span className="shrink-0 text-[11px] font-medium text-good">Best</span>}
            {isNext && <span className="shrink-0 text-[11px] text-fg-subtle" title="Suggested parent for the next experiment">Next parent</span>}
          </div>
        </td>
        <td title={e.doubt || undefined}>
          {e.doubt ? <Status tone="warn" className="max-w-full">Unverified</Status> : <ExperimentStatus status={e.status} className="max-w-full" />}
        </td>
        <td className={cn("num truncate font-mono text-xs", isBest ? "font-semibold" : undefined)}>
          {isNum(e.metric) ? fmtMetric(e.metric) : dash}
        </td>
        <td className={cn("num font-mono text-xs", deltaTone)} title={isNum(parentMetric) ? `Parent ${fmtMetric(parentMetric)}` : undefined}>
          {delta == null ? dash : signed(delta)}
        </td>
        <td className="num"><RelTime ms={e.createdAt} /></td>
      </tr>
      <tr className={cn("hover:bg-transparent", row.open && "bg-surface-2 hover:bg-surface-2")}>
        <td colSpan={2} className="h-auto border-t-0 p-0" />
        <td colSpan={5} className="h-auto border-t-0 py-0">
          <Collapse open={row.open} mounted={row.mounted} id={detailId} className="space-y-2 pb-4 pt-1">
            {e.hypothesis && <p className="whitespace-pre-wrap text-[13px] leading-5 text-fg">{e.hypothesis}</p>}
            {(e.area || isNum(e.expected)) && (
              <p className="text-xs text-fg-muted">
                {[e.area ? `Changed: ${e.area}` : null, isNum(e.expected) ? `expected ${fmtMetric(e.expected)}${isNum(e.metric) ? `, got ${fmtMetric(e.metric)}` : ""}` : null].filter(Boolean).join(" · ")}
              </p>
            )}
            {e.doubt && <p className="text-xs leading-relaxed text-warn">Not counted as a result: {e.doubt}</p>}
            {isNum(e.best) && isNum(e.last) && Math.abs(e.best - e.last) > 1e-9 && (
              <p className="text-xs text-fg-muted">Ended at {fmtMetric(e.last)}, which counts. Its best on the way was {fmtMetric(e.best)}.</p>
            )}
            {e.lesson && (
              <p className="text-xs leading-relaxed text-fg-muted">
                <span className="mr-1.5 font-medium text-fg-subtle">Lesson</span>{e.lesson}
              </p>
            )}
            <div className="flex min-h-7 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-fg-subtle">
              {e.change && (
                <button
                  type="button"
                  onClick={change.toggle}
                  aria-expanded={change.open}
                  aria-controls={changeId}
                  className={`-ml-1 inline-flex h-6 items-center gap-1 rounded-md px-1 text-fg-muted transition-colors duration-150 hover:bg-surface-3 hover:text-fg ${FOCUS_RING}`}
                >
                  <ChevronRight aria-hidden className={cn("size-3.5 transition-transform duration-200 ease-[var(--ease-out)]", change.open && "rotate-90")} /> Change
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
          </Collapse>
        </td>
      </tr>
    </Fragment>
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
