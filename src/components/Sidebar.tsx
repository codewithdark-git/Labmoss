// Left sidebar. Outside a project it is the app home (Projects, Literature, Skills, Settings and
// the project list). With a project open it shows only that project: its pages and its chats.
import { projectColor } from "../lib/theme";
import { type CSSProperties, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import {
  BookOpen, Bot, ChevronLeft, FlaskConical, FolderPlus, GraduationCap, House, MoreHorizontal,
  Search, Settings as SettingsIcon, SlidersHorizontal, Sparkles, SquarePen, Target, X, type LucideIcon,
} from "lucide-react";
import { api, errText, isBuiltinAgent, type Chat, type Project } from "../lib/api";
import { agentLabel } from "../lib/labels";
import { LOCAL_AGENTS_ENABLED } from "../lib/features";
import { useApp, type View } from "../lib/store";
import { useChats } from "../lib/chats";
import { COMPUTE_HINT, COMPUTE_LABEL, projectCompute, useLive } from "../lib/status";
import { JOB_WORD, jobState, type JobState } from "../lib/jobs";
import { runTitle } from "../lib/runFacts";
import { openChatAnywhere, openRunAnywhere } from "../lib/status";
import { ShimmerText } from "@/components/ui/chatcn/shimmer-text";
import { AgentMark, Moss } from "./mission/Presence";
import { chatGroups, footLine, hiddenWork, stepText } from "../lib/oneplace";
import { sortJobs } from "./home/facts";
import { useJobs } from "./home/live";
import { Dot, ErrorNote, IconButton, Input, RelTime, SectionHeader, Skeleton, Tooltip, cn, useNow, FOCUS_RING } from "./ui";
import ChatMenu from "./ChatMenu";
import { AppVersion } from "./SupportDialog";

// The sidebar sits on the chrome layer: rows use the chrome-hover / chrome-selected tokens.
// Icons have one quiet colour; the accent is for the page that is open.
const ROW =
  `lf-row flex h-7 w-full min-w-0 items-center gap-2.5 rounded-md px-2 text-left text-ui ${FOCUS_RING} disabled:pointer-events-none disabled:opacity-45`;
const ROW_IDLE = "text-fg-muted hover:bg-chrome-hover hover:text-fg active:bg-chrome-selected";
const ROW_ON = "bg-chrome-selected text-fg";
/** IconButton or menu trigger on the chrome: same hover tone as the rows (merged last, so no "!"). */
const CHROME_ICON = "hover:bg-chrome-hover active:bg-chrome-selected aria-expanded:bg-chrome-selected aria-[current=page]:bg-chrome-selected";

/** Sidebar signals of one project; the chat ids say where a click should land. */
interface Signal { activeRuns: number; state: "needs" | "working" | "waiting" | "done" | null; waitingChatId: string | null; unseenChatId: string | null }

/** Per project: its live runs, and the most urgent state of its jobs. */
function useProjectSignals() {
  const runs = useLive((s) => s.runs);
  const { jobs } = useJobs();
  const out: Record<string, Signal> = {};
  const get = (pid: string) => (out[pid] ??= { activeRuns: 0, state: null, waitingChatId: null, unseenChatId: null });
  for (const r of Object.values(runs)) get(r.projectId).activeRuns++;
  // The jobs come in order of urgency.
  for (const { chat, state } of jobs) {
    if (state !== "needs" && state !== "working" && state !== "waiting" && state !== "done") continue;
    const e = get(chat.projectId);
    e.state ??= state;
    if (state === "needs") e.waitingChatId ??= chat.id;
    if (state === "done") e.unseenChatId ??= chat.id;
  }
  return out;
}

/** The rows of the sidebar's list that are in view; null while the list loads. */
type InView = ReadonlySet<string> | null;
/** Watches the rows marked data-row inside `list`. `ids`: which rows there are; null while they load. */
function useRowsInView(list: RefObject<HTMLElement | null>, ids: string[] | null, report: (rows: InView) => void) {
  const stamp = ids?.join() ?? null;
  useEffect(() => {
    if (!list.current || !stamp) { report(stamp == null ? null : new Set()); return; }
    const seen = new Set<string>();
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) {
        const id = (e.target as HTMLElement).dataset.row!;
        if (e.isIntersecting) seen.add(id); else seen.delete(id);
      }
      report(new Set(seen));
    }, { root: list.current, threshold: 0.6 });
    for (const el of list.current.querySelectorAll("[data-row]")) io.observe(el);
    return () => io.disconnect();
  }, [list, stamp, report]);
  useEffect(() => () => report(null), [report]);
}

/** The state as the agent's mark, with its word for screen readers and as a tip. At rest it is only faint. */
function StateMark({ state }: { state: JobState }) {
  if (state === "idle") return <Moss mood="rest" still className="opacity-45 transition-opacity duration-150 group-hover:opacity-80" />;
  return <span title={JOB_WORD[state]} className="inline-flex shrink-0"><AgentMark state={state} /><span className="sr-only">{JOB_WORD[state]}. </span></span>;
}

/** Live run count next to a row: a small pulsing dot and the number. */
function RunCount({ n }: { n: number }) {
  const text = `${n} active run${n === 1 ? "" : "s"}`;
  return (
    <span className="tabular inline-flex shrink-0 items-center gap-1 text-micro text-fg-muted" title={text}>
      <Dot tone="live" pulse />
      <span className="sr-only">{text}</span>
      <span aria-hidden>{n}</span>
    </span>
  );
}

function NavItem({
  icon: Icon, label, active, onClick, children,
}: {
  icon: LucideIcon; label: string; active: boolean; onClick: () => void; children?: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={active ? "page" : undefined}
      className={cn(ROW, active ? ROW_ON : ROW_IDLE)}
    >
      <Icon className={cn("size-4 shrink-0", active ? "text-accent" : "text-fg-subtle")} />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {children}
    </button>
  );
}

function ProjectInitial({ p }: { p: Project }) {
  return (
    <span
      aria-hidden
      className="lf-tile flex size-5 shrink-0 items-center justify-center rounded-md text-micro font-semibold leading-none"
      style={{ "--tile": projectColor(p.id) } as CSSProperties}
    >
      {(p.name.trim().charAt(0) || "P").toUpperCase()}
    </span>
  );
}

/** A small label over a group of rows, on the column of their text. */
function GroupLabel({ children }: { children: ReactNode }) {
  return <SectionHeader title={children} className="mb-0 min-h-6 shrink-0 px-2 pt-2.5 first:pt-0" />;
}

/** The one button of the sidebar: it starts something new. */
function NewButton({ icon: Icon, label, onClick, disabled }: { icon: LucideIcon; label: string; onClick: () => void; disabled?: boolean }) {
  return (
    <button type="button" disabled={disabled} onClick={onClick} className={cn(ROW, "h-7 flex-1 bg-surface font-medium text-fg shadow-[0_0_0_1px_var(--lf-border)] hover:bg-surface-2")}>
      <Icon className="size-4 shrink-0 text-fg-muted" />
      <span className="min-w-0 flex-1 truncate">{label}</span>
    </button>
  );
}

// ---------- home ----------

function HomeNav({ onNewProject, onRows }: { onNewProject: () => void; onRows: (rows: InView) => void }) {
  const { view, setView, projects, selectProject, openChat } = useApp();
  const signals = useProjectSignals();
  const list = useRef<HTMLDivElement>(null);
  useRowsInView(list, projects.map((p) => p.id), onRows);
  return (
    <nav className="flex min-h-0 flex-1 animate-lf-fade flex-col" aria-label="Sections">
      <div className="flex shrink-0 px-2 pb-2"><NewButton icon={FolderPlus} label="New project" onClick={onNewProject} /></div>
      <div className="space-y-px px-2">
        <NavItem icon={House} label="Home" active={view === "dashboard"} onClick={() => setView("dashboard")} />
        <NavItem icon={BookOpen} label="Literature" active={view === "literature"} onClick={() => setView("literature")} />
        <NavItem icon={Sparkles} label="Skills" active={view === "skills"} onClick={() => setView("skills")} />
      </div>
      <div ref={list} className="mt-3 min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {projects.length > 0 && <GroupLabel>Recent</GroupLabel>}
        {projects.length > 0 && (
          <ul className="space-y-px">
            {projects.map((p) => {
              const sig = signals[p.id];
              const kind = projectCompute(p);
              return (
                <li key={p.id} data-row={p.id}>
                  <button
                    type="button"
                    onClick={() => {
                      selectProject(p.id);
                      // Land on the chat that needs an answer or has a new result.
                      const target = sig?.waitingChatId ?? sig?.unseenChatId;
                      if (target) openChat(target);
                    }}
                    title={sig?.waitingChatId ? "Open the chat that needs you" : `${p.name} · ${COMPUTE_LABEL[kind]}: ${COMPUTE_HINT[kind]}`}
                    className={cn(ROW, ROW_IDLE)}
                  >
                    <ProjectInitial p={p} />
                    <span className="min-w-0 flex-1 truncate">{p.name}</span>
                    {/* One sign: the most urgent job, else the runs that go on by themselves. */}
                    {sig?.state ? <StateMark state={sig.state} /> : !!sig?.activeRuns && <RunCount n={sig.activeRuns} />}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </nav>
  );
}

// ---------- project ----------

const PROJECT_PAGES: { view: View; label: string; icon: LucideIcon }[] = [
  { view: "runs", label: "Runs", icon: FlaskConical },
  { view: "research", label: "Research", icon: Target },
  { view: "literature", label: "Literature", icon: BookOpen },
  { view: "skills", label: "Skills", icon: Sparkles },
];

/** Small glyph after a chat title for chats that are not the plain Agent. */
function ChatKind({ c }: { c: Chat }) {
  const auto = !!c.autoresearch || c.permissionMode === "autoresearch";
  const other = c.agent === "mlintern" || (LOCAL_AGENTS_ENABLED && !isBuiltinAgent(c.agent));
  if (!auto && !other) return null;
  const label = [other ? agentLabel(c.agent) : null, auto ? "AutoResearch" : null].filter(Boolean).join(" · ");
  const Icon = auto ? FlaskConical : c.agent === "mlintern" ? GraduationCap : Bot;
  return (
    <span role="img" aria-label={label} title={label} className={cn("inline-flex shrink-0", auto ? "text-accent" : "text-fg-subtle")}>
      <Icon className="size-3.5" />
    </span>
  );
}

function ChatRow({ c, active, now }: { c: Chat; active: boolean; now: number }) {
  const st = useLive((s) => s.byChat[c.id]);
  const isNew = useLive((s) => !!s.unseen[c.id]) && !active;
  const running = useChats((s) => s.running.has(c.id));
  const [mode, setMode] = useState<"view" | "rename">("view");
  const [title, setTitle] = useState(c.title);
  const [error, setError] = useState<string | null>(null);
  const [menu, setMenu] = useState(false);
  const [menuSide, setMenuSide] = useState<"top" | "bottom">("bottom");
  const row = useRef<HTMLDivElement>(null);
  useEffect(() => { setTitle(c.title); }, [c.title]);

  const rename = async () => {
    setError(null);
    const t = title.trim();
    setMode("view");
    if (!t || t === c.title) { setTitle(c.title); return; }
    try {
      useChats.getState().upsert(await api.saveChat({
        id: c.id, projectId: c.projectId, agent: c.agent, providerId: c.providerId ?? null,
        model: c.model ?? null, permissionMode: c.permissionMode, title: t,
      }));
    } catch (e) {
      setError(`Could not rename: ${errText(e)}`);
    }
  };
  // Open the menu upward when the row sits in the lower part of the scrolling list, so it is not clipped.
  const toggleMenu = (o: boolean) => {
    if (o && row.current) {
      const list = row.current.closest("nav");
      const r = row.current.getBoundingClientRect();
      const box = list?.getBoundingClientRect();
      setMenuSide(box && r.bottom + 80 > box.bottom ? "top" : "bottom");
      setError(null);
    }
    setMenu(o);
  };

  if (mode === "rename") {
    return (
      // Same 28px as the row, so renaming never shifts the list.
      <Input
        autoFocus
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        onBlur={rename}
        onFocus={(e) => e.currentTarget.select()}
        onKeyDown={(e) => {
          if (e.key === "Enter") { e.preventDefault(); void rename(); }
          if (e.key === "Escape") { e.preventDefault(); setTitle(c.title); setMode("view"); }
        }}
        aria-label="Chat title"
        className="pl-[34px] pr-2"
      />
    );
  }
  const state = jobState(st, running, isNew);
  const busy = state === "working" || state === "waiting";
  // The second line: the step it is on, or the one word that says why it stands still. The open chat has its header.
  const line = active ? null : busy ? stepText(st, state, (id) => { const r = useLive.getState().runs[id]; return r ? runTitle(r) : null; })
    : state === "needs" || state === "paused" || state === "failed" ? JOB_WORD[state] : null;
  const label = c.title || "New chat";
  return (
    <div ref={row} data-perch="row" className="group relative">
      <button
        type="button"
        onClick={() => useApp.getState().openChat(c.id)}
        onDoubleClick={() => setMode("rename")}
        aria-current={active || undefined}
        title={label}
        className={cn(ROW, line && "h-10", active ? ROW_ON : ROW_IDLE)}
      >
        {/* On the column of the page icons above, so that all names begin on one line. */}
        <StateMark state={state} />
        <span className="min-w-0 flex-1">
          <span className={cn("block truncate leading-4", (isNew || line || active) && "font-medium text-fg")}>{label}</span>
          {line && (
            <span className={cn("block truncate text-micro leading-4", state === "needs" ? "text-warn" : state === "failed" ? "text-danger" : "text-fg-subtle")} title={st?.message || line}>
              {state === "working" ? <ShimmerText className="font-normal">{line}</ShimmerText> : line}
            </span>
          )}
        </span>
        <span
          className={cn(
            "flex shrink-0 items-center gap-2 transition-opacity duration-150 group-hover:opacity-0 group-has-[:focus-visible]:opacity-0",
            menu && "opacity-0",
          )}
        >
          <ChatKind c={c} />
          {!busy && state !== "needs" && <RelTime ms={c.updatedAt} now={now} />}
        </span>
      </button>
      <div
        className={cn(
          "absolute inset-y-0 right-1 flex items-center opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-has-[:focus-visible]:opacity-100",
          menu && "opacity-100",
        )}
      >
        <Tooltip content="Chat actions" side="bottom" align="end" suppress={menu} className="flex">
          <ChatMenu
            chat={c}
            open={menu}
            onOpenChange={toggleMenu}
            side={menuSide}
            align="end"
            triggerLabel={`Actions for ${label}`}
            trigger={<MoreHorizontal className="size-3.5" />}
            triggerClass={cn("size-6 rounded-md", CHROME_ICON)}
            onRename={() => { setError(null); setMode("rename"); }}
            onError={setError}
          />
        </Tooltip>
      </div>
      {error && <div className="px-2 pb-1 pt-0.5"><ErrorNote error={error} /></div>}
    </div>
  );
}

/** New chat with the search beside it, and the project's chats in groups. `children`: the pages between them. */
function ChatList({ onRows, children }: { onRows: (rows: InView) => void; children: ReactNode }) {
  // Which agent it talks to is chosen in the new chat itself.
  const creating = useChats((s) => s.creating);
  const projectId = useApp((s) => s.projectId);
  const chatId = useApp((s) => s.chatId);
  const view = useApp((s) => s.view);
  const chats = useChats((s) => (s.projectId === projectId ? s.chats : null));
  const error = useChats((s) => s.error);
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const now = useNow(true, 60_000);
  const byChat = useLive((s) => s.byChat);
  const unseen = useLive((s) => s.unseen);
  const running = useChats((s) => s.running);

  useEffect(() => { if (projectId) void useChats.getState().load(projectId); }, [projectId]);
  useEffect(() => { if (searching) searchRef.current?.focus(); }, [searching]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    const found = q ? (chats ?? []).filter((c) => (c.title || "New chat").toLowerCase().includes(q)) : chats;
    return found && chatGroups(sortJobs(found, { byChat, unseen, running }), now);
  }, [chats, query, byChat, unseen, running, now]);

  const list = useRef<HTMLElement>(null);
  useRowsInView(list, shown?.flatMap((g) => g.jobs.map((j) => j.chat.id)) ?? null, onRows);

  const closeSearch = (refocus = false) => {
    setSearching(false);
    setQuery("");
    // Esc unmounts the focused input; hand focus back to the toggle so the user keeps their place.
    if (refocus) requestAnimationFrame(() => toggleRef.current?.focus());
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 px-2 pb-2 pt-1">
        <NewButton icon={SquarePen} label="New chat" disabled={creating} onClick={() => void useChats.getState().create("builtin")} />
      </div>
      <div className="shrink-0 space-y-px px-2">{children}</div>
      {/* The same 28px with and without the search, so the list never moves. */}
      {!searching ? (
        <div className="mt-3 flex h-7 shrink-0 items-center px-2">
          <h2 className="min-w-0 flex-1 px-2 text-xs font-medium text-fg-muted">Chats</h2>
          <IconButton ref={toggleRef} size="sm" label="Search chats" tipSide="bottom" tipAlign="end" className={cn("mr-1 shrink-0", CHROME_ICON)} onClick={() => setSearching(true)}>
            <Search />
          </IconButton>
        </div>
      ) : (
        <div className="mx-2 mt-3 flex h-7 shrink-0 animate-lf-fade items-center">
          <Input
            ref={searchRef}
            size="sm"
            className="w-full"
            leading={<Search />}
            trailing={<IconButton size="sm" label="Close search" shortcut="Esc" tipSide="bottom" tipAlign="end" onClick={() => closeSearch(true)}><X /></IconButton>}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); closeSearch(true); } }}
            placeholder="Search chats"
            aria-label="Search chats"
          />
        </div>
      )}
      {error && <div className="px-4 pb-1 text-micro leading-snug text-danger">{error}</div>}
      <nav ref={list} className="min-h-0 flex-1 space-y-px overflow-y-auto px-2 pb-3 pt-0.5" aria-label="Chats">
        {!shown && (
          <div aria-hidden>
            {["w-3/4", "w-1/2", "w-2/3"].map((w) => (
              <div key={w} className="flex h-7 items-center gap-2 px-2">
                <Skeleton className="size-4 rounded-md" />
                <Skeleton className={cn("h-2.5 rounded-full", w)} />
              </div>
            ))}
          </div>
        )}
        {shown?.length === 0 && (
          <p className="flex h-7 items-center px-2 text-xs text-fg-subtle">{query.trim() ? "No chats match." : "No chats yet."}</p>
        )}
        {/* One flat list, so a row that changes its group stays the same row. What needs the person or is being worked
            on comes first and says so in its own second line; only the quiet chats are told apart by day. */}
        {shown?.flatMap((g, i) => [
          (i > 0 || g.label === "Earlier") && (g.label === "Today" || g.label === "Earlier") && <GroupLabel key={g.label}>{g.label}</GroupLabel>,
          ...g.jobs.map(({ chat: c }) => <div key={c.id} data-row={c.id}><ChatRow c={c} active={view === "chat" && c.id === chatId} now={now} /></div>),
        ])}
      </nav>
    </div>
  );
}

function ProjectNav({ project, onRows }: { project: Project; onRows: (rows: InView) => void }) {
  const { view, setView, closeProject } = useApp();
  const signal = useProjectSignals()[project.id];
  return (
    <nav className="flex min-h-0 flex-1 animate-lf-fade flex-col" aria-label={`Project ${project.name}`}>
      <div className="flex shrink-0 items-center gap-1 px-2">
        <Tooltip
          side="bottom"
          align="start"
          className="flex min-w-0 flex-1"
          content={<><span className="block break-all font-mono">{project.path}</span><span className="block text-fg-muted">Back to all projects</span></>}
        >
          <button
            type="button"
            onClick={closeProject}
            aria-label={`${project.name}. Back to all projects`}
            className={cn(ROW, ROW_IDLE, "group gap-2 pl-1 text-fg hover:text-fg")}
          >
            <ChevronLeft className="size-4 shrink-0 text-fg-subtle transition-[color,transform] duration-150 group-hover:-translate-x-0.5 group-hover:text-fg-muted" />
            <ProjectInitial p={project} />
            <span className="min-w-0 flex-1 truncate font-semibold">{project.name}</span>
          </button>
        </Tooltip>

        <IconButton label="Project settings" tipSide="bottom" tipAlign="end" active={view === "project-settings"} aria-current={view === "project-settings" ? "page" : undefined} className={cn("shrink-0", CHROME_ICON)} onClick={() => setView("project-settings")}>
          <SlidersHorizontal />
        </IconButton>
      </div>
      <ChatList onRows={onRows}>
        {PROJECT_PAGES.map((pg) => (
          <NavItem key={pg.view} icon={pg.icon} label={pg.label} active={view === pg.view} onClick={() => setView(pg.view)}>
            {pg.view === "runs" && view !== "runs" && !!signal?.activeRuns && <RunCount n={signal.activeRuns} />}
          </NavItem>
        ))}
      </ChatList>
    </nav>
  );
}

// ---------- sidebar ----------

/** The sidebar's frame while the app starts: rows shaped like the nav. */
export function SidebarSkeleton() {
  return (
    <aside className="flex w-56 shrink-0 flex-col bg-chrome pt-1.5" aria-hidden>
      <div className="px-2">
        {["w-20", "w-24", "w-16", "w-20"].map((w, i) => (
          <div key={i} className="flex h-7 items-center gap-2.5 px-2">
            <Skeleton className="size-4 rounded-md" />
            <Skeleton className={cn("h-2.5 rounded-full", w)} />
          </div>
        ))}
      </div>
      <div className="mt-4 px-2">
        <div className="flex h-7 items-center px-2"><Skeleton className="h-2 w-14 rounded-full" /></div>
        {["w-28", "w-32", "w-24"].map((w, i) => (
          <div key={i} className="flex h-7 items-center gap-2 px-2">
            <Skeleton className="size-5 rounded-md" />
            <Skeleton className={cn("h-2.5 rounded-full", w)} />
          </div>
        ))}
      </div>
      <div className="mt-auto flex h-12 shrink-0 items-center px-4">
        <Skeleton className="h-2 w-24 rounded-full" />
      </div>
    </aside>
  );
}

/** Work that neither the page nor a row in view shows, for example in another project. Most of the time: nothing. */
function ElsewhereLine({ projectId, rows }: { projectId: string | null; rows: InView }) {
  const { jobs, lone } = useJobs();
  const view = useApp((s) => s.view);
  const chatId = useApp((s) => (s.view === "chat" ? s.chatId : null));
  const projects = useApp((s) => s.projects);
  const hidden = hiddenWork(jobs, lone, { view, projectId, chatId, rows });
  const p = footLine(hidden, (id) => projects.find((x) => x.id === id)?.name);
  if (!p) return null;
  const open = () => {
    if (p.chatId) void openChatAnywhere(p.chatId);
    else if (hidden.lone[0]) void openRunAnywhere(hidden.lone[0]);
  };
  return (
    <button type="button" onClick={open} title={p.text} className={cn(ROW, ROW_IDLE, "mb-1 animate-lf-fade", p.detail && "h-10")}>
      <AgentMark state={p.state} />
      <span className="min-w-0 flex-1" role="status">
        <span className={cn("block truncate text-xs font-medium leading-4", p.state === "needs" ? "text-warn" : "text-fg")}>{p.text}</span>
        {p.detail && <span className="block truncate text-micro leading-4 text-fg-subtle">{p.detail}</span>}
      </span>
    </button>
  );
}

export default function Sidebar({ onNewProject }: { onNewProject: () => void }) {
  const projectOpen = useApp((s) => s.projectOpen);
  const project = useApp((s) => s.projects.find((p) => p.id === s.projectId) ?? null);
  const view = useApp((s) => s.view);
  const inProject = projectOpen && !!project;
  const [rows, setRows] = useState<InView>(null);
  const open = useApp((s) => s.sidebar);
  useEffect(() => { useApp.setState({ hasSidebar: true }); return () => useApp.setState({ hasSidebar: false }); }, []);
  // Put away: only the page's margin is left.
  if (!open) return <div className="w-2 shrink-0" />;
  return (
    <aside className="flex w-56 shrink-0 flex-col bg-chrome pt-1.5" aria-label="Main">
      {inProject ? <ProjectNav key={project.id} project={project} onRows={setRows} /> : <HomeNav onNewProject={onNewProject} onRows={setRows} />}
      <div className="shrink-0 p-2">
        <ElsewhereLine projectId={inProject ? project.id : null} rows={rows} />
        <div className="flex h-7 items-center gap-1">
          <NavItem icon={SettingsIcon} label="Settings" active={view === "settings"} onClick={() => useApp.getState().setView("settings")} />
          <div className="flex shrink-0"><AppVersion /></div>
        </div>
      </div>
    </aside>
  );
}
