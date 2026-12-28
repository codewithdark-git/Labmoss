// Home: a greeting and a composer that starts a chat in any project, then the projects, the compute
// actually in use (Kaggle GPU quota and runs, this PC only when it runs things) and recent activity.
import type { CSSProperties } from "react";
import { Activity, CircleCheck, CircleX, Zap } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { InlineSuggestion } from "@/components/ui/chatcn/inline-suggestion";
import {
  TriangleAlert, Bell, CheckCircle2, ChevronDown, Folder, Play, Plus, RotateCcw, SquareTerminal, XCircle,
} from "lucide-react";
import { api, errText, events, type Notice as AppNotice, type Provider, type Run, type RunUsage } from "../lib/api";
import { useApp } from "../lib/store";
import { useChats } from "../lib/chats";
import {
  isTerminalRun, noticeSummary, openChatAnywhere, openRunAnywhere, refreshChatDir, refreshNotices, refreshOverview, runCompute, runName, useKaggleUse,
  useLive,
} from "../lib/status";
import {
  Button, EmptyState, ErrorNote, MissingProviderNotice, Notice, ProgressBar, RelTime, SectionHeader, Skeleton, Tooltip,
  cn, formatHours, formatMb, shortAgo, useNow, FOCUS_RING,
} from "../components/ui";
import { MenuItem, MenuLabel, MenuSeparator, Popover } from "../components/PermissionPicker";
import ProjectCard, { shortPath, type ProjectCardData } from "../components/ProjectCard";
import GpuActivity, { KaggleQuotaBar, LiveGpuRuns, useQuotaRefresh } from "../components/GpuActivity";
import { providerUsable } from "../components/setup/common";
import { SendButton } from "../components/chat/SendButtons";
import { useComposerBridge } from "../lib/composerBridge";
import { completePrompt, recallPrompts, rememberPrompt } from "../lib/promptHistory";

const HOME_PROJECT_KEY = "lf.home.project";
/** Projects listed on home before "Show all". */
const HOME_PROJECT_LIMIT = 6;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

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
      setError(`Could not load runs: ${errText(e)}`);
      setRuns((r) => r ?? []);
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
  return { runs, error };
}

// ---------- home composer ----------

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
  const noProjects = projects.length === 0;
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

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void submit();
    }
  };

  return (
    <div className="space-y-3">
      <form
        onSubmit={submit}
        onMouseDown={(e) => { if (e.target === e.currentTarget) { e.preventDefault(); focusBox(); } }}
        className="rounded-[20px] bg-raised px-0.5 pb-3 pt-0.5 shadow-composer transition-shadow duration-150 focus-within:shadow-[0_0_0_1px_var(--lf-border-strong),var(--shadow-composer)]"
      >
        <label htmlFor="lf-home-input" className="sr-only">Message</label>
        {/* Tab takes the grey completion, Esc hides it. The field's padding is the mirror's, so the ghost lines up. */}
        <InlineSuggestion
          id="lf-home-input"
          rows={2}
          value={text}
          onValueChange={setText}
          suggestion={ghost}
          onKeyDown={onKey}
          autoFocus={!noProjects}
          disabled={sending || noProjects}
          spellCheck
          placeholder={
            noProjects ? "Add a project to start a chat"
              : project ? `Ask about ${project.name}, or describe an experiment` : "Ask a question or describe an experiment"
          }
          containerClassName="max-h-[240px] overflow-y-auto"
        />
        <div className="flex items-center gap-2 px-3.5">
          {/* With no projects the single "Add project" lives in the Projects section below. */}
          {noProjects ? null : (
            <Popover
              open={menu}
              onOpenChange={setMenu}
              side="bottom"
              align="start"
              disabled={sending}
              triggerLabel={project ? `Project: ${project.name}` : "Choose a project"}
              triggerTitle={project?.path}
              triggerClass="-ml-1.5 max-w-[280px] text-[13px]"
              panelClass="w-80"
              trigger={
                <>
                  <Folder className="size-3.5 shrink-0" aria-hidden />
                  <span className="truncate">{project?.name ?? "Choose a project"}</span>
                  <ChevronDown className="size-3 shrink-0 opacity-70" aria-hidden />
                </>
              }
            >
              <MenuLabel>Start the chat in</MenuLabel>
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
          )}
          <div className="flex-1" />
          {/* Same control as the chat composer's send button; submit() ignores repeat presses. */}
          <Tooltip
            content={sending ? "Sending" : !project ? (noProjects ? "Add a project first" : "Choose a project first") : text.trim() ? "Send" : "Type a message to send"}
            shortcut={canSend ? "Enter" : undefined}
            align="end"
          >
            <SendButton type="submit" disabled={!canSend && !sending} busy={sending} />
          </Tooltip>
        </div>
      </form>
      <ErrorNote error={error} />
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

// ---------- activity ----------

function NoticeIcon({ n }: { n: AppNotice }) {
  const tone = noticeSummary(n).tone;
  if (n.kind === "attention") return <TriangleAlert className="size-3.5 text-warn" />;
  if (n.kind === "recovered") return <RotateCcw className="size-3.5 text-good" />;
  if (n.kind === "started") return <Play className="size-3.5 text-good" />;
  if (n.kind === "shell_done") return <SquareTerminal className="size-3.5 text-fg-subtle" />;
  if (n.kind === "terminal") return tone === "bad" ? <XCircle className="size-3.5 text-danger" /> : <CheckCircle2 className={cn("size-3.5", tone === "good" ? "text-good" : "text-fg-subtle")} />;
  return <Bell className="size-3.5 text-fg-subtle" />;
}

function ActivityFeed({ projectName }: { projectName: (chatId: string) => string | null }) {
  const notices = useLive((s) => s.notices);
  const error = useLive((s) => s.noticesError);
  const chats = useLive((s) => s.chats);
  const now = useNow(true, 60_000);
  const items = (notices ?? []).slice(0, 8);
  return (
    <section aria-labelledby="lf-home-activity">
      <SectionHeader id="lf-home-activity" title="Recent activity" />
      <ErrorNote error={error} />
      {!notices && !error && (
        <div className="space-y-3 py-2">
          <Skeleton className="h-3.5 w-2/3" /><Skeleton className="h-3.5 w-1/2" /><Skeleton className="h-3.5 w-3/5" />
        </div>
      )}
      {notices && items.length === 0 && (
        <EmptyState align="start" title="No activity yet">
          Run results are reported to the chat that started them, and listed here.
        </EmptyState>
      )}
      {items.length > 0 && (
        <ul className="-mx-3">
          {items.map((n) => {
            const v = noticeSummary(n);
            const where = [projectName(n.chatId), chats[n.chatId]?.title?.trim()].filter(Boolean).join(" · ");
            const sub = [v.detail, where].filter(Boolean).join(" — ");
            return (
              <li key={n.id}>
                <button
                  type="button"
                  onClick={() => void openChatAnywhere(n.chatId)}
                  className="lf-row flex min-h-11 w-full items-center gap-3 rounded-lg px-3 py-1.5 text-left hover:bg-surface-2 focus:outline-none focus-visible:bg-surface-2 focus-visible:ring-2 focus-visible:ring-accent/45"
                >
                  <span className="flex size-4 shrink-0 items-center justify-center"><NoticeIcon n={n} /></span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13px] leading-5 text-fg" title={v.title}>{v.title}</span>
                    {sub && <span className="block truncate text-xs leading-4 text-fg-subtle" title={sub}>{sub}</span>}
                  </span>
                  <RelTime ms={n.createdAt} now={now} className="w-10" />
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

// ---------- this week ----------

/** The week at a glance: what runs, what ended well, what did not, and the GPU time it took. */
function WeekStrip({ runs, active, now, gpuSeconds }: { runs: Run[] | null; active: number; now: number; gpuSeconds: number }) {
  const since = now - 7 * 86_400_000;
  const week = (runs ?? []).filter((r) => (r.endedAt ?? 0) >= since);
  const n = (...s: string[]) => week.filter((r) => s.includes(r.status)).length;
  const items = [
    { label: "Running now", value: String(active), color: "var(--lf-accent)", icon: Activity },
    { label: "Finished this week", value: String(n("succeeded")), color: "var(--lf-good)", icon: CircleCheck },
    { label: "Failed this week", value: String(n("failed", "lost", "diverged")), color: "var(--lf-danger)", icon: CircleX },
    { label: "Kaggle GPU this week", value: formatHours(gpuSeconds), color: "var(--lf-accent-2)", icon: Zap },
  ];
  return (
    <dl className="mt-10 grid grid-cols-2 gap-3 md:grid-cols-4">
      {items.map(({ label, value, color, icon: Icon }) => (
        <div key={label} className="flex items-center gap-3 rounded-xl bg-surface px-3 py-3 shadow-[0_0_0_1px_var(--lf-border)]">
          <span className="lf-tile flex size-9 shrink-0 items-center justify-center rounded-lg" style={{ "--tile": color } as CSSProperties}><Icon className="size-4" aria-hidden /></span>
          <div className="flex min-w-0 flex-col-reverse">
            <dt className="truncate text-[11px] leading-4 text-fg-muted" title={label}>{label}</dt>
            <dd className="tabular font-display text-[18px] font-semibold leading-6 text-fg">{runs ? value : "–"}</dd>
          </div>
        </div>
      ))}
    </dl>
  );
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
  names, projectNames, liveGpu, now,
}: { names: Record<string, string>; projectNames: Record<string, string>; liveGpu: Run[]; now: number }) {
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
  const hasLocal = !!l && (l.recent.length > 0 || l.activeRuns > 0);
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
              {liveGpu.length > 0 && (
                <div>
                  <SectionHeader as="h3" title="Running now" />
                  <LiveGpuRuns runs={liveGpu} now={now} />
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
  const summary = l.activeRuns
    ? `${plural(l.activeRuns, "run")} running here now`
    : l.secondsWeek > 0 ? `${formatHours(l.secondsWeek)} of runs this week` : null;
  if (!recent.length && !l.activeRuns) return null;
  return (
    <section aria-labelledby="lf-home-local">
      <SectionHeader
        id="lf-home-local"
        title="This PC"
        actions={summary ? <span className="tabular text-xs text-fg-subtle">{summary}</span> : undefined}
      />
      {recent.length === 0 ? (
        <p className="text-xs text-fg-muted">The first local run is still going. Its CPU and memory use show up here when it ends.</p>
      ) : (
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
                          <span className="block truncate text-[13px] leading-5" title={name}>{name}</span>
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
      )}
    </section>
  );
}

// ---------- page ----------

export default function Dashboard({ onNewProject }: { onNewProject: () => void }) {
  const projects = useApp((s) => s.projects);
  const selectProject = useApp((s) => s.selectProject);
  const openChat = useApp((s) => s.openChat);
  const live = useLive((s) => s.runs);
  const byChat = useLive((s) => s.byChat);
  const unseen = useLive((s) => s.unseen);
  const chats = useLive((s) => s.chats);
  const overview = useLive((s) => s.overview);
  const { runs, error: runsError } = useAllRuns();

  useEffect(() => {
    void refreshOverview();
    void refreshNotices();
    void refreshChatDir();
  }, []);

  const activeRuns = useMemo(() => Object.values(live).sort((a, b) => b.createdAt - a.createdAt), [live]);
  // Ticks every second for elapsed clocks while something runs, otherwise once a minute for "5m ago" times.
  const now = useNow(true, activeRuns.length > 0 ? 1000 : 60_000);
  const liveGpu = useMemo(() => activeRuns.filter((r) => runCompute(r) === "kaggle-gpu"), [activeRuns]);
  const openCard = useCallback((d: ProjectCardData) => {
    selectProject(d.project.id);
    if (d.attentionChatId) openChat(d.attentionChatId);
  }, [selectProject, openChat]);

  const cards: ProjectCardData[] = useMemo(() => projects.map((project) => {
    const pChats = Object.values(chats).filter((c) => c.projectId === project.id).sort((a, b) => b.updatedAt - a.updatedAt);
    const waiting = pChats.find((c) => byChat[c.id]?.state === "waiting_approval");
    const pRuns = (runs ?? []).filter((r) => r.projectId === project.id);
    const latestRun = pRuns.find((r) => isTerminalRun(r.status));
    const lastActivity = Math.max(
      0,
      ...pChats.map((c) => c.updatedAt),
      ...pRuns.slice(0, 1).map((r) => r.endedAt ?? r.startedAt ?? r.createdAt),
    ) || null;
    return {
      project,
      usage: overview?.byProject.find((u) => u.projectId === project.id),
      activeRuns: activeRuns.filter((r) => r.projectId === project.id),
      latestRun,
      lastActivity,
      needsApproval: pChats.filter((c) => byChat[c.id]?.state === "waiting_approval").length,
      unseen: pChats.filter((c) => unseen[c.id]).length,
      attentionChatId: waiting?.id ?? pChats.find((c) => unseen[c.id])?.id ?? null,
    };
  }).sort((a, b) => (b.needsApproval - a.needsApproval) || (b.activeRuns.length - a.activeRuns.length) || ((b.lastActivity ?? 0) - (a.lastActivity ?? 0))),
  [projects, chats, runs, overview, activeRuns, byChat, unseen]);

  const names = useMemo(() => Object.fromEntries((runs ?? []).map((r) => [r.id, runName(r)])), [runs]);
  const projectNames = useMemo(() => Object.fromEntries(projects.map((p) => [p.id, p.name])), [projects]);
  const projectOfChat = useCallback((chatId: string) => {
    const pid = chats[chatId]?.projectId;
    return pid ? projectNames[pid] ?? null : null;
  }, [chats, projectNames]);

  const [showAll, setShowAll] = useState(false);
  const shown = showAll ? cards : cards.slice(0, HOME_PROJECT_LIMIT);
  const hasProjects = projects.length > 0;

  return (
    <div className="lf-page-scroll flex-1 overflow-y-auto">
      <div className="mx-auto max-w-[820px] px-8 pb-20 pt-[9vh]">
        <div className="animate-lf-rise">
          <h1 className="mb-6 text-center font-display text-[32px] font-semibold tracking-tight leading-tight text-fg">What should we work on?</h1>
          <HomeComposer cards={cards} onNewProject={onNewProject} />
          <ProviderNote />
        </div>

        {hasProjects && <WeekStrip runs={runs} active={activeRuns.length} now={now} gpuSeconds={overview?.kaggle?.gpuSecondsWeek ?? 0} />}

        <div className="mt-10 space-y-10">
          <section aria-labelledby="lf-home-projects">
            <SectionHeader
              id="lf-home-projects"
              title="Projects"
              actions={hasProjects ? <Button size="sm" variant="ghost" onClick={onNewProject}><Plus className="size-3.5" aria-hidden /> Add project</Button> : undefined}
            />
            {hasProjects ? (
              <div className="-mx-3">
                {shown.map((d) => <ProjectCard key={d.project.id} d={d} now={now} onOpen={() => openCard(d)} loading={runs === null} />)}
                {cards.length > HOME_PROJECT_LIMIT && (
                  <button
                    type="button"
                    onClick={() => setShowAll((v) => !v)}
                    aria-expanded={showAll}
                    className="lf-row flex h-9 w-full items-center rounded-lg px-3 text-left text-xs text-fg-muted hover:bg-surface-2 hover:text-fg focus:outline-none focus-visible:bg-surface-2 focus-visible:text-fg focus-visible:ring-2 focus-visible:ring-accent/45"
                  >
                    {showAll ? "Show fewer" : `Show all ${cards.length}`}
                  </button>
                )}
              </div>
            ) : (
              <EmptyState
                align="start"
                title="No projects yet"
                action={<Button variant="primary" onClick={onNewProject}><Plus className="size-3.5" aria-hidden /> Add project</Button>}
              >
                A project is a folder with your code. The agent and runs on this PC work in it; Kaggle runs get a copy.
              </EmptyState>
            )}
            {runsError && <div className="mt-2"><ErrorNote error={runsError} /></div>}
          </section>

          {hasProjects && <ComputeSection names={names} projectNames={projectNames} liveGpu={liveGpu} now={now} />}

          {hasProjects && <ActivityFeed projectName={projectOfChat} />}
        </div>
      </div>
    </div>
  );
}
