// Home is the inbox: what needs the person, what the agent is on and what it finished, with the projects and their goals beside it.
// One line at the top gives it the next job.
import Dictation, { textareaTarget } from "../components/Dictation";
import { BookOpen, ChevronDown, ChevronRight, Database, Lightbulb, MessageCircleQuestion, Plus, Target, TriangleAlert } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { InlineSuggestion } from "@/components/ui/chatcn/inline-suggestion";
import { api, errText, events, type Provider, type Run, type RunUsage } from "../lib/api";
import { useApp } from "../lib/store";
import { useChats } from "../lib/chats";
import {
  isTerminalRun, openRunAnywhere, refreshChatDir, refreshNotices, refreshOverview, runName, useKaggleUse, useLive,
} from "../lib/status";
import {
  Button, Collapse, EmptyState, ErrorNote, IconButton, MissingProviderNotice, Notice, ProgressBar, SectionHeader, Segmented, Skeleton, Tooltip,
  cn, formatHours, formatMb, shortAgo, useDisclosure, useNow, FOCUS_RING,
} from "../components/ui";
import { MenuItem, MenuLabel, MenuSeparator, Popover } from "../components/PermissionPicker";
import ProjectCard, { shortPath, type ProjectCardData } from "../components/ProjectCard";
import Inbox, { useInbox } from "../components/Inbox";
import GpuActivity, { KaggleQuotaBar, useQuotaRefresh } from "../components/GpuActivity";
import { providerUsable } from "../components/setup/common";
import { SendButton } from "../components/chat/SendButtons";
import { useComposerBridge } from "../lib/composerBridge";
import { completePrompt, recallPrompts, rememberPrompt } from "../lib/promptHistory";
import { runTitle } from "../lib/runFacts";
import { blankAt, finishedLately, starterPrompt, weekText, yesterday, type StarterId } from "../components/home/facts";
import { useGoals, useJobs, useLastLook } from "../components/home/live";
import OnItNow from "../components/home/OnItNow";
import FinishedLately from "../components/home/FinishedLately";

const HOME_PROJECT_KEY = "lf.home.project";
/** Projects listed on home before "Show all". */
const HOME_PROJECT_LIMIT = 6;

// ---------- runs (all projects) ----------

function useAllRuns() {
  const [runs, setRuns] = useState<Run[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      const list = await api.listRuns();
      setRuns(list.slice().sort((a, b) => b.createdAt - a.createdAt));
      setError(null);
    } catch (e) {
      // Runs that never loaded stay null: nothing on the page may say that there are none.
      setError(`Could not load runs: ${errText(e)}`);
    }
  }, []);
  useEffect(() => {
    void load();
    const un = events.onRunUpdate((run) => {
      setRuns((prev) => {
        if (!prev) return prev;
        const i = prev.findIndex((x) => x.id === run.id);
        if (i < 0) return [run, ...prev];
        const next = prev.slice();
        next[i] = run;
        return next;
      });
    });
    const t = window.setInterval(() => void load(), 30_000);
    return () => { window.clearInterval(t); un.then((f) => f()).catch(() => { /* gone */ }); };
  }, [load]);
  return { runs, error, reload: load };
}

// ---------- home composer ----------

const STARTERS: { id: StarterId; label: string; icon: typeof Target }[] = [
  { id: "improve", label: "Improve a metric", icon: Target },
  { id: "paper", label: "Reproduce a paper", icon: BookOpen },
  { id: "dataset", label: "Find a dataset", icon: Database },
  { id: "explain", label: "Explain my last run", icon: MessageCircleQuestion },
];

const HOME_BOX = textareaTarget("lf-home-input");

function HomeComposer({ cards, onNewProject }: { cards: ProjectCardData[]; onNewProject: () => void }) {
  const projects = useMemo(() => cards.map((c) => c.project), [cards]);
  const [projectId, setProjectId] = useState<string | null>(() => {
    let saved: string | null = null;
    try { saved = localStorage.getItem(HOME_PROJECT_KEY); } catch { /* ignore */ }
    const fallback = useApp.getState().projectId;
    return projects.find((p) => p.id === saved)?.id ?? projects.find((p) => p.id === fallback)?.id ?? projects[0]?.id ?? null;
  });
  const [text, setText] = useState("");
  const [menu, setMenu] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A chat created for a message that then failed to send; reused on retry so no empty chats pile up.
  const pending = useRef<{ chatId: string; projectId: string } | null>(null);
  const focusBox = () => document.getElementById("lf-home-input")?.focus();
  // Ghost completion from the user's own earlier prompts on this PC (lib/promptHistory.ts).
  const [history] = useState(recallPrompts);
  const ghost = useMemo(() => completePrompt(text, history), [text, history]);

  // Keep the choice valid when projects are added or removed.
  useEffect(() => {
    if (projectId && projects.some((p) => p.id === projectId)) return;
    setProjectId(projects[0]?.id ?? null);
  }, [projects, projectId]);

  const project = projects.find((p) => p.id === projectId) ?? null;
  const canSend = !!project && !!text.trim() && !sending;

  const pick = (id: string) => {
    setProjectId(id);
    setMenu(false);
    try { localStorage.setItem(HOME_PROJECT_KEY, id); } catch { /* per-viewer convenience only */ }
    focusBox();
  };

  /** `remember` false keeps text put in from elsewhere (the bridge) out of the prompt history. */
  const submit = async (e?: FormEvent, override?: string, remember = true) => {
    e?.preventDefault();
    const msg = (override ?? text).trim();
    if (!project || !msg || sending) return;
    const pid = project.id;
    setSending(true);
    setError(null);
    try {
      let chatId = pending.current?.projectId === pid ? pending.current.chatId : null;
      if (!chatId) {
        // No provider/model/permission: the backend applies the project's defaults.
        const chat = await api.saveChat({ projectId: pid, agent: "builtin" });
        chatId = chat.id;
        pending.current = { chatId, projectId: pid };
      }
      useChats.getState().setRunning(chatId, true);
      try {
        await api.sendMessage(chatId, msg);
      } catch (err) {
        useChats.getState().setRunning(chatId, false);
        throw err;
      }
      pending.current = null;
      if (remember) rememberPrompt(msg, { chatId, projectId: pid });
      setText("");
      setSending(false);
      try { localStorage.setItem(HOME_PROJECT_KEY, pid); } catch { /* ignore */ }
      // selectProject resets the open chat, so it goes first.
      useApp.getState().selectProject(pid);
      useApp.getState().openChat(chatId);
      void refreshChatDir();
      // The first message names the chat; pick the title up shortly after.
      window.setTimeout(() => { if (useChats.getState().projectId === pid) void useChats.getState().load(pid); }, 600);
    } catch (err) {
      setError(`Could not start the chat: ${errText(err)}`);
      setSending(false);
    }
  };

  // Text sent to the home prompt from elsewhere: after what is typed, then focus; `send` sends it.
  const request = useComposerBridge((s) => s.request);
  useEffect(() => {
    if (!request || request.chatId !== null) return;
    useComposerBridge.getState().take(request.id);
    const next = text.trim() ? `${text.replace(/\s+$/, "")}\n\n${request.text}` : request.text;
    setText(next);
    requestAnimationFrame(focusBox);
    // Sent at once only into an empty box: what the user typed is never sent along unasked.
    if (request.send && !text.trim()) void submit(undefined, next, false);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request]);

  /** Puts an editable first prompt into the box, with its first blank selected. Never sends. */
  const given = useRef("");
  const start = (id: StarterId) => {
    const card = cards.find((c) => c.project.id === projectId);
    const prompt = starterPrompt(id, card?.overview?.goal, card?.latestRun ? runTitle(card.latestRun) : null);
    // A starter nobody changed gives way to the next one; the person's own words stay.
    const kept = text.trim() && text !== given.current ? `${text.trimEnd()}\n\n` : "";
    given.current = kept ? "" : prompt;
    setText(kept + prompt);
    const [from, to] = blankAt(prompt);
    requestAnimationFrame(() => {
      const box = document.getElementById("lf-home-input") as HTMLTextAreaElement | null;
      box?.focus();
      box?.setSelectionRange(kept.length + from, kept.length + to);
    });
  };

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void submit();
    }
  };

  const [ideas, setIdeas] = useState(false);
  return (
    <div>
      <form
        data-perch="box"
        onSubmit={submit}
        onMouseDown={(e) => { if (e.target === e.currentTarget) { e.preventDefault(); focusBox(); } }}
        className="relative flex items-end gap-1 rounded-xl bg-raised p-1 shadow-composer transition-shadow duration-150 focus-within:shadow-[0_0_0_1px_var(--lf-border-strong),var(--shadow-composer)]"
      >
        <Popover
          open={menu}
          onOpenChange={setMenu}
          side="bottom"
          align="start"
          disabled={sending}
          triggerLabel={project ? `Project: ${project.name}` : "Choose a project"}
          triggerTitle={project?.path}
          triggerClass="h-8 max-w-[200px] font-medium text-fg"
          panelClass="w-72"
          trigger={<><span className="truncate">{project?.name ?? "Choose a project"}</span><ChevronDown className="size-3 shrink-0 text-fg-subtle" aria-hidden /></>}
        >
          <MenuLabel>Work in</MenuLabel>
          <div className="max-h-72 overflow-y-auto">
            {projects.map((p) => (
              <MenuItem
                key={p.id}
                selected={p.id === projectId}
                onSelect={() => pick(p.id)}
                label={<span className="block truncate">{p.name}</span>}
                hint={<span className="block truncate font-mono" title={p.path}>{shortPath(p.path)}</span>}
              />
            ))}
          </div>
          <MenuSeparator />
          <MenuItem icon={<Plus />} label="Add project" onSelect={() => { setMenu(false); onNewProject(); }} />
        </Popover>
        <span aria-hidden className="mb-2 h-4 w-px shrink-0 bg-border" />
        <label htmlFor="lf-home-input" className="sr-only">Give the agent a job</label>
        {/* Tab takes the grey completion, Esc hides it. */}
        <InlineSuggestion
          id="lf-home-input"
          dense
          rows={1}
          value={text}
          onValueChange={setText}
          suggestion={ghost}
          onKeyDown={onKey}
          autoFocus
          disabled={sending}
          spellCheck
          placeholder="Give me a job: a goal, a paper to reproduce, a run to fix"
          containerClassName="max-h-[200px] flex-1 overflow-y-auto"
        />
        <div className="flex h-8 shrink-0 items-center gap-0.5">
          <Tooltip content="Ideas for a job" align="end" suppress={ideas}>
            <Popover open={ideas} onOpenChange={setIdeas} side="bottom" align="end" disabled={sending} triggerSize="icon" triggerLabel="Ideas for a job" panelClass="w-56" trigger={<Lightbulb className="size-4" aria-hidden />}>
              {STARTERS.map(({ id, label, icon: Icon }) => <MenuItem key={id} icon={<Icon />} label={label} onSelect={() => { setIdeas(false); start(id); }} />)}
            </Popover>
          </Tooltip>
          <Dictation target={HOME_BOX} projectName={project?.name} onSend={() => void submit()} disabled={sending} bar="under" />
          {/* Same control as the chat composer's send button; submit() ignores repeat presses. */}
          <Tooltip content={sending ? "Sending" : !project ? "Choose a project first" : text.trim() ? "Send" : "Type a message to send"} shortcut={canSend ? "Enter" : undefined} align="end">
            <SendButton type="submit" disabled={!canSend && !sending} busy={sending} className="ml-0.5" />
          </Tooltip>
        </div>
      </form>
      <div className="mt-2 empty:hidden"><ErrorNote error={error} /></div>
    </div>
  );
}

function ProviderNote() {
  const openSettings = useApp((s) => s.openSettings);
  const [providers, setProviders] = useState<Provider[] | null>(null);
  useEffect(() => { api.listProviders().then(setProviders).catch(() => setProviders(null)); }, []);
  if (!providers || providers.some(providerUsable)) return null;
  return <MissingProviderNotice className="mt-3" onAdd={() => openSettings("providers")} />;
}

// ---------- compute ----------

function BarList({ rows }: { rows: { id: string; label: string; s: number }[] }) {
  const max = Math.max(1, ...rows.map((r) => r.s));
  return (
    <ul className="space-y-2">
      {rows.map((r) => (
        <li key={r.id} className="grid grid-cols-[minmax(0,10rem)_1fr_4rem] items-center gap-3 text-xs">
          <span className="truncate text-fg-muted" title={r.label}>{r.label}</span>
          <ProgressBar value={r.s} max={max} tone="neutral" label={`${r.label} GPU time`} className="h-1" />
          <span className="tabular text-right text-fg">{formatHours(r.s)}</span>
        </li>
      ))}
    </ul>
  );
}

/** Kaggle (when a project uses it) and This PC (when it has run something), as sibling sections. */
function ComputeSection({
  names, projectNames,
}: { names: Record<string, string>; projectNames: Record<string, string> }) {
  const overview = useLive((s) => s.overview);
  const overviewError = useLive((s) => s.overviewError);
  const openSettings = useApp((s) => s.openSettings);
  const q = useQuotaRefresh(refreshOverview);
  const use = useKaggleUse();
  const k = overview?.kaggle;
  const l = overview?.local;
  const showKaggle = !!k && use.used;
  const gpuRows = (overview?.byProject ?? []).filter((p) => p.kaggleGpuSecondsWeek > 0)
    .sort((a, b) => b.kaggleGpuSecondsWeek - a.kaggleGpuSecondsWeek)
    .map((p) => ({ id: p.projectId, label: p.name, s: p.kaggleGpuSecondsWeek }));

  // Base the title on what will actually render: with only local runs, "This PC" carries its own.
  const hasLocal = !!l && l.recent.length > 0;
  const showTitle = showKaggle || !overview || !hasLocal;

  return (
    <>
      {showTitle && (
        <section aria-labelledby="lf-home-compute">
          <SectionHeader id="lf-home-compute" title={showKaggle ? (use.gpu ? "Kaggle GPU" : "Kaggle") : "Compute"} />

          {overviewError && !overview && <ErrorNote error={overviewError} />}
          {!overview && !overviewError && (
            <div className="space-y-2.5 py-1">
              <Skeleton className="h-3.5 w-56" /><Skeleton className="h-1 w-full" /><Skeleton className="h-3 w-1/3" />
            </div>
          )}
          {overview && !showKaggle && !hasLocal && (
            <EmptyState align="start" title="No compute used yet">
              Runs show up here with their time on this PC or their GPU hours on Kaggle.
            </EmptyState>
          )}

          {showKaggle && k && (
            <div className="space-y-6">
              {!k.configured && (
                <Notice
                  tone="warn"
                  icon={<TriangleAlert />}
                  action={<Button size="sm" onClick={() => openSettings("compute")}>Connect Kaggle</Button>}
                >
                  <span className="font-medium">Kaggle is not connected.</span>{" "}
                  <span className="text-fg-muted">New Kaggle runs cannot start; past usage is still shown.</span>
                </Notice>
              )}
              {use.gpu && (
                <div>
                  {/* The same quota bar as the Tasks rail: source, refresh and reset in one place. */}
                  <KaggleQuotaBar
                    quota={k.quota}
                    fallbackUsedS={k.gpuSecondsWeek}
                    onRefresh={k.configured ? () => void q.refresh() : undefined}
                    busy={q.busy}
                  />
                  <div className="mt-2"><ErrorNote error={q.error} /></div>
                </div>
              )}
              {(k.cpuSecondsWeek > 0 || !use.gpu) && (
                <div className="flex items-center justify-between gap-3 text-xs">
                  <Tooltip content={use.gpu ? "CPU-only Kaggle sessions do not count against the GPU quota." : "Sessions without a GPU. They do not use the weekly GPU quota."} align="start">
                    <span
                      tabIndex={0}
                      className={`-ml-1 inline-flex h-6 cursor-default items-center rounded-md px-1 text-fg-muted ${FOCUS_RING}`}
                    >
                      Kaggle CPU this week
                    </span>
                  </Tooltip>
                  <span className="tabular text-fg">{formatHours(k.cpuSecondsWeek)}</span>
                </div>
              )}
              {use.gpu && gpuRows.length > 0 && (
                <div>
                  <SectionHeader as="h3" title="By project" />
                  <BarList rows={gpuRows} />
                </div>
              )}
              {use.gpu && (
                <div>
                  <SectionHeader as="h3" title="Recent GPU runs" />
                  <GpuActivity runs={k.recent} names={names} projects={projectNames} />
                </div>
              )}
            </div>
          )}
        </section>
      )}
      {hasLocal && <LocalSummary names={names} projectNames={projectNames} />}
    </>
  );
}

function LocalSummary({ names, projectNames }: { names: Record<string, string>; projectNames: Record<string, string> }) {
  const l = useLive((s) => s.overview?.local);
  if (!l) return null;
  const recent: RunUsage[] = l.recent.slice(0, 5);
  const summary = l.secondsWeek > 0 ? `${formatHours(l.secondsWeek)} of runs this week` : null;
  if (!recent.length) return null;
  return (
    <section aria-labelledby="lf-home-local">
      <SectionHeader
        id="lf-home-local"
        title="This PC"
        actions={summary ? <span className="tabular text-xs text-fg-subtle">{summary}</span> : undefined}
      />
      <div className="-mx-2 overflow-x-auto">
        <table className="lf-table whitespace-nowrap">
          <thead>
            <tr>
              <th>Run</th>
              <th className="num">Time</th>
              <th className="num">Avg CPU</th>
              <th className="num">Peak memory</th>
            </tr>
          </thead>
          <tbody>
            {recent.map((r) => {
              const name = names[r.runId] ?? "Run";
              const where = [projectNames[r.projectId] ?? "Project", r.endedAt ? shortAgo(r.endedAt) : null].filter(Boolean).join(" · ");
              const open = () => openRunAnywhere({ id: r.runId, projectId: r.projectId });
              return (
                // The whole row opens the run on click; the button in the name cell is the keyboard and
                // screen-reader target, so the row is announced as a link-like control, not a plain row.
                <tr key={r.runId} onClick={open} className="cursor-pointer has-[:focus-visible]:bg-surface-2">
                  <td className="w-full max-w-0 py-1.5">
                    <Tooltip content="Open this run" align="start" className="flex w-full min-w-0">
                      <button
                        type="button"
                        onClick={(e) => { e.stopPropagation(); open(); }}
                        className={`block w-full min-w-0 rounded-md text-left ${FOCUS_RING}`}
                      >
                        <span className="block truncate text-ui leading-5" title={name}>{name}</span>
                        <span
                          className="meta block truncate leading-4"
                          title={r.endedAt ? `Ended ${new Date(r.endedAt).toLocaleString()}` : undefined}
                        >
                          {where}
                        </span>
                      </button>
                    </Tooltip>
                  </td>
                  <td className="num text-fg-muted">{r.durationS != null ? formatHours(r.durationS) : "–"}</td>
                  <td className="num">{r.summary.avgCpuPct != null ? `${Math.round(r.summary.avgCpuPct)}%` : "–"}</td>
                  <td className="num text-fg-muted">{formatMb(r.summary.peakRamMb)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/** What the week took, as one line; the details open below it. What runs now is under "On it now". */
function Compute({ runs, now, ...details }: { runs: Run[]; now: number; names: Record<string, string>; projectNames: Record<string, string> }) {
  const overview = useLive((s) => s.overview);
  const failed = useLive((s) => s.overviewError) != null && !overview;
  const use = useKaggleUse();
  const d = useDisclosure();
  const k = overview?.kaggle, l = overview?.local;
  const used = k?.quota?.usedS ?? k?.gpuSecondsWeek ?? 0, total = k?.quota?.totalS;
  const parts = [
    use.gpu ? `Kaggle GPU ${(used / 3600).toFixed(1)}${total ? ` of ${(total / 3600).toFixed(0)}` : ""} h` : null,
    l?.secondsWeek ? `This PC ${formatHours(l.secondsWeek)}` : null,
    weekText(runs, now),
  ].filter(Boolean);
  const unconnected = use.used && !!k && !k.configured;
  return (
    <section aria-label="Compute" className="mt-8 border-t border-border pt-2">
      <button type="button" onClick={d.toggle} aria-expanded={d.open} aria-controls="lf-home-compute-more" className={cn("lf-row flex h-8 w-full items-center gap-2.5 rounded-md px-2 text-left text-xs hover:bg-surface-2", FOCUS_RING)}>
        <ChevronRight aria-hidden className={cn("size-3.5 shrink-0 text-fg-subtle transition-transform duration-150", d.open && "rotate-90")} />
        <span className="font-medium text-fg-muted">Compute</span>
        {use.gpu && total ? <ProgressBar value={used} max={total} tone={used / total >= 0.9 ? "bad" : used / total >= 0.75 ? "warn" : "neutral"} label="Kaggle GPU hours used this week" className="h-1 w-20 shrink-0" /> : null}
        <span className={cn("tabular min-w-0 flex-1 truncate", failed ? "text-danger" : "text-fg-subtle")}>
          {overview ? parts.join(" · ") || "Nothing used yet" : failed ? "Could not read compute usage" : <><Skeleton className="h-2.5 w-40" /><span className="sr-only">Loading</span></>}
        </span>
        {unconnected && <span className="flex shrink-0 items-center gap-1.5 text-warn"><TriangleAlert className="size-3.5" aria-hidden /> Kaggle is not connected</span>}
      </button>
      <Collapse open={d.open} mounted={d.mounted} id="lf-home-compute-more" className="max-w-[760px] space-y-6 px-2 pt-3"><ComputeSection {...details} /></Collapse>
    </section>
  );
}

// ---------- page ----------

type Filter = "all" | "needs" | "errors";

export default function Dashboard({ onNewProject }: { onNewProject: () => void }) {
  const projects = useApp((s) => s.projects);
  const selectProject = useApp((s) => s.selectProject);
  const openChat = useApp((s) => s.openChat);
  const live = useLive((s) => s.runs);
  const byChat = useLive((s) => s.byChat);
  const overview = useLive((s) => s.overview);
  const notices = useLive((s) => s.notices);
  const { runs, error: runsError, reload: reloadRuns } = useAllRuns();
  const { jobs, lone, now: agent } = useJobs();
  const goals = useGoals(projects);
  const since = useLastLook();

  useEffect(() => {
    void refreshOverview();
    void refreshNotices();
    void refreshChatDir();
  }, []);

  const activeRuns = useMemo(() => Object.values(live).sort((a, b) => b.createdAt - a.createdAt), [live]);
  // Ticks every second for elapsed clocks while something goes on, otherwise once a minute for "5m ago" times.
  const now = useNow(true, activeRuns.length > 0 || agent.state === "working" || agent.detail ? 1000 : 60_000);
  const openCard = useCallback((d: ProjectCardData) => {
    selectProject(d.project.id);
    if (d.attentionChatId) openChat(d.attentionChatId);
  }, [selectProject, openChat]);

  const cards: ProjectCardData[] = useMemo(() => projects.map((project) => {
    const mine = jobs.filter((j) => j.chat.projectId === project.id);
    const pRuns = (runs ?? []).filter((r) => r.projectId === project.id);
    const lastActivity = Math.max(0, ...mine.map((j) => j.chat.updatedAt), ...pRuns.slice(0, 1).map((r) => r.endedAt ?? r.startedAt ?? r.createdAt)) || null;
    // What needs the person first, then what is worked on, then the newest.
    const rank = mine.some((j) => j.state === "needs") ? 0 : mine.some((j) => j.state === "working" || j.state === "waiting") || activeRuns.some((r) => r.projectId === project.id) ? 1 : 2;
    const card: ProjectCardData = {
      project,
      usage: overview?.byProject.find((u) => u.projectId === project.id),
      overview: goals[project.id],
      latestRun: pRuns.find((r) => isTerminalRun(r.status)),
      lastActivity,
      attentionChatId: (mine.find((j) => j.state === "needs") ?? mine.find((j) => j.state === "done"))?.chat.id ?? null,
    };
    return { card, rank };
  }).sort((a, b) => a.rank - b.rank || (b.card.lastActivity ?? 0) - (a.card.lastActivity ?? 0)).map((x) => x.card),
  [projects, jobs, runs, overview, activeRuns, goals]);

  const names = useMemo(() => Object.fromEntries((runs ?? []).map((r) => [r.id, runName(r)])), [runs]);
  const projectNames = useMemo(() => Object.fromEntries(projects.map((p) => [p.id, p.name])), [projects]);
  const inbox = useInbox(runs, now);
  const day = yesterday(now);
  const finished = useMemo(() => finishedLately({
    jobs, byChat, runs: runs ?? [], live, notices: notices ?? [], since: day, goals, nameOf: runTitle,
    skip: new Set(inbox.items.flatMap((i) => (i.runId ? [i.runId] : []))),
  }), [jobs, byChat, runs, live, notices, day, goals, inbox.items]);

  const [showAll, setShowAll] = useState(false);
  const shown = showAll ? cards : cards.slice(0, HOME_PROJECT_LIMIT);
  const [filter, setFilter] = useState<Filter>("all");
  const trouble = useMemo(() => ({ inbox: inbox.items.filter((i) => i.kind !== "approval"), done: finished.filter((i) => i.tone === "bad") }), [inbox.items, finished]);
  const errors = trouble.inbox.length + trouble.done.length;
  const busy = lone.length > 0 || jobs.some((j) => j.state === "working" || j.state === "waiting");
  const nothing = filter === "all" ? !inbox.items.length && !finished.length && !busy : filter === "needs" ? !inbox.items.length : !errors;

  if (!projects.length) {
    return (
      <div className="flex flex-1 items-center justify-center p-6">
        <h1 className="sr-only">Home</h1>
        <EmptyState title="Add your first project" action={<Button size="lg" variant="primary" onClick={onNewProject}><Plus aria-hidden /> Add project</Button>}>
          A project is a folder with your code. The agent and runs on this PC work in it; Kaggle runs get a copy.
        </EmptyState>
      </div>
    );
  }

  return (
    <div className="lf-page-scroll flex-1 overflow-y-auto">
      <h1 className="sr-only">Home</h1>
      <div className="@container/home mx-auto max-w-[1120px] px-6 pb-12 pt-3">
        <HomeComposer cards={cards} onNewProject={onNewProject} />
        <ProviderNote />

        <div className="mt-6 grid gap-x-10 gap-y-8 @4xl/home:grid-cols-[minmax(0,1fr)_280px]">
          <div className="min-w-0">
            <div className="mb-3 flex h-7 items-center px-2">
              <Segmented<Filter>
                size="sm" label="Show" value={filter} onChange={setFilter} className="-ml-2"
                items={[
                  { id: "all", label: "All" },
                  { id: "needs", label: <>Needs you{inbox.items.length > 0 && <span className="tabular text-warn">{inbox.items.length}</span>}</> },
                  { id: "errors", label: <>Errors{errors > 0 && <span className="tabular text-danger">{errors}</span>}</> },
                ]}
              />
            </div>
            <div className="space-y-5">
              <Inbox items={filter === "errors" ? trouble.inbox : inbox.items} putAway={inbox.putAway} now={now} projectNames={projectNames} />
              {filter === "all" && <OnItNow jobs={jobs} lone={lone} now={now} projectNames={projectNames} />}
              {filter !== "needs" && <FinishedLately items={filter === "errors" ? trouble.done : finished} since={since} now={now} projectNames={projectNames} />}
              {nothing && runs !== null && (
                <EmptyState title={filter === "all" ? "Nothing going on" : filter === "needs" ? "Nothing needs you" : "No errors"}>
                  {filter === "all" ? "Give the agent a job above. Its questions and results show up here." : filter === "needs" ? "Questions from the agent and runs in trouble show up here." : "Failed runs and stopped jobs since yesterday show up here."}
                </EmptyState>
              )}
              {runsError && (
                <div className="flex flex-wrap items-center gap-2">
                  <div className="min-w-0 flex-1"><ErrorNote error={runsError} /></div>
                  <Button size="sm" onClick={() => void reloadRuns()}>Try again</Button>
                </div>
              )}
            </div>
          </div>
          <section aria-labelledby="lf-home-projects" className="min-w-0">
            <SectionHeader id="lf-home-projects" title="Projects" className="mb-2 pl-2" actions={<IconButton size="sm" label="Add project" tipAlign="end" onClick={onNewProject}><Plus /></IconButton>} />
            {shown.map((d) => <ProjectCard key={d.project.id} d={d} now={now} onOpen={() => openCard(d)} loading={runs === null} />)}
            {cards.length > HOME_PROJECT_LIMIT && (
              <Button size="sm" variant="ghost" className="ml-6 mt-1" aria-expanded={showAll} onClick={() => setShowAll((v) => !v)}>{showAll ? "Show fewer" : `Show all ${cards.length}`}</Button>
            )}
          </section>
        </div>

        <Compute runs={runs ?? []} names={names} projectNames={projectNames} now={now} />
      </div>
    </div>
  );
}
