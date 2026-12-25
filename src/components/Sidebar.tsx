// Left sidebar. Outside a project it is the app home (Projects, Literature, Skills, Settings and
// the project list). With a project open it shows only that project: its pages and its chats.
import { partColor, projectColor, type Part } from "../lib/theme";
import { type CSSProperties, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  BookOpen, Bot, ChevronLeft, FlaskConical, FolderPlus, GraduationCap, LayoutGrid, MessagesSquare, MoreHorizontal, Plus,
  Search, Settings as SettingsIcon, SlidersHorizontal, Sparkles, SquarePen, Target, X,
} from "lucide-react";
import { api, errText, isBuiltinAgent, type Chat, type Project } from "../lib/api";
import { agentLabel } from "../lib/labels";
import { LOCAL_AGENTS_ENABLED } from "../lib/features";
import { useApp, type View } from "../lib/store";
import { useChats } from "../lib/chats";
import { COMPUTE_HINT, COMPUTE_LABEL, projectCompute, useLive } from "../lib/status";
import { Dot, ErrorNote, IconButton, Input, RelTime, SectionHeader, Skeleton, Tooltip, cn, useNow, FOCUS_RING } from "./ui";
import StatusBadge from "./StatusBadge";
import ChatMenu from "./ChatMenu";
import { AppVersion } from "./SupportDialog";

// The sidebar sits on the chrome layer: rows use the chrome-hover / chrome-selected tokens.
// Row labels share one column: a 16px icon + 12px gap and a 20px tile + 8px gap both end at 28px.
const ROW =
  `lf-row flex h-8 w-full min-w-0 items-center gap-3 rounded-lg px-2 text-left text-[13px] ${FOCUS_RING} disabled:pointer-events-none disabled:opacity-45`;
const ROW_IDLE = "text-fg-muted hover:bg-chrome-hover hover:text-fg active:bg-chrome-selected";
const ROW_ON = "bg-chrome-selected text-fg";
/** IconButton or menu trigger on the chrome: same hover tone as the rows (merged last, so no "!"). */
const CHROME_ICON = "hover:bg-chrome-hover active:bg-chrome-selected aria-expanded:bg-chrome-selected aria-[current=page]:bg-chrome-selected";

type SignalKind = "warn" | "busy" | "unseen" | null;
/** Sidebar signals of one project; the chat ids say where a click should land. */
export interface Signal { activeRuns: number; dot: SignalKind; waitingChatId: string | null; unseenChatId: string | null }
const DOT_TEXT: Record<Exclude<SignalKind, null>, string> = { warn: "A chat needs approval", busy: "The agent is working", unseen: "New report" };

/** Per-project signals: active runs, and whether a chat needs a look. */
export function useProjectSignals() {
  const runs = useLive((s) => s.runs);
  const byChat = useLive((s) => s.byChat);
  const unseen = useLive((s) => s.unseen);
  const chats = useLive((s) => s.chats);
  const out: Record<string, Signal> = {};
  const get = (pid: string) => (out[pid] ??= { activeRuns: 0, dot: null, waitingChatId: null, unseenChatId: null });
  for (const r of Object.values(runs)) get(r.projectId).activeRuns++;
  const rank = { warn: 3, busy: 2, unseen: 1 } as const;
  const bump = (pid: string, d: Exclude<SignalKind, null>) => {
    const e = get(pid);
    if (!e.dot || rank[d] > rank[e.dot]) e.dot = d;
  };
  for (const c of Object.values(chats).sort((a, b) => b.updatedAt - a.updatedAt)) {
    const st = byChat[c.id]?.state;
    const e = get(c.projectId);
    if (st === "waiting_approval") {
      bump(c.projectId, "warn");
      e.waitingChatId ??= c.id;
    } else if (st === "thinking" || st === "running_tools") bump(c.projectId, "busy");
    if (unseen[c.id]) {
      bump(c.projectId, "unseen");
      e.unseenChatId ??= c.id;
    }
  }
  return out;
}

function SignalDot({ dot }: { dot: SignalKind }) {
  if (!dot) return null;
  return (
    <span role="status" aria-label={DOT_TEXT[dot]} title={DOT_TEXT[dot]} className="inline-flex size-3 shrink-0 items-center justify-center">
      <Dot tone={dot === "warn" ? "warn" : "live"} pulse={dot === "busy"} />
    </span>
  );
}

/** Live run count next to a row: a small pulsing dot and the number. */
function RunCount({ n }: { n: number }) {
  const text = `${n} active run${n === 1 ? "" : "s"}`;
  return (
    <span className="tabular inline-flex shrink-0 items-center gap-1 text-[11px] text-fg-muted" title={text}>
      <Dot tone="live" pulse />
      <span className="sr-only">{text}</span>
      <span aria-hidden>{n}</span>
    </span>
  );
}

function NavItem({
  icon: Icon, label, active, onClick, children, title, part,
}: {
  icon: typeof MessagesSquare; label: string; active: boolean; onClick: () => void; children?: ReactNode; title?: string; part?: Part;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      aria-current={active ? "page" : undefined}
      className={cn(ROW, active ? ROW_ON : ROW_IDLE)}
    >
      <Icon className="size-4 shrink-0" style={part ? { color: partColor(part) } : undefined} />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {children}
    </button>
  );
}

function ProjectInitial({ p }: { p: Project }) {
  return (
    <span
      aria-hidden
      className="lf-tile flex size-5 shrink-0 items-center justify-center rounded-md text-[11px] font-semibold leading-none"
      style={{ "--tile": projectColor(p.id) } as CSSProperties}
    >
      {(p.name.trim().charAt(0) || "P").toUpperCase()}
    </span>
  );
}

/** The shared section label, fitted to the sidebar: 28px tall, label on the row-icon column, action on the row-action column. */
function SectionLabel({ children, actions }: { children: ReactNode; actions?: ReactNode }) {
  return <SectionHeader title={children} actions={actions} className="mb-0 min-h-7 shrink-0 pl-4 pr-3" />;
}

// ---------- home ----------

function HomeNav({ onNewProject }: { onNewProject: () => void }) {
  const { view, setView, projects, selectProject, openChat } = useApp();
  const signals = useProjectSignals();
  return (
    <nav className="flex min-h-0 flex-1 animate-lf-fade flex-col" aria-label="Sections">
      <div className="space-y-px px-2">
        <NavItem icon={LayoutGrid} label="Projects" part="home" active={view === "dashboard"} onClick={() => setView("dashboard")} />
        <NavItem icon={BookOpen} label="Literature" part="papers" active={view === "literature"} onClick={() => setView("literature")} />
        <NavItem icon={Sparkles} label="Skills" part="skills" active={view === "skills"} onClick={() => setView("skills")} />
        <NavItem icon={SettingsIcon} label="Settings" part="settings" active={view === "settings"} onClick={() => setView("settings")} />
      </div>

      <div className="mt-4">
        <SectionLabel
          actions={
            <IconButton size="sm" label="Add project" tipSide="bottom" className={CHROME_ICON} onClick={onNewProject}>
              <Plus />
            </IconButton>
          }
        >
          Recent
        </SectionLabel>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {projects.length > 0 ? (
          <ul className="space-y-px">
            {projects.map((p) => {
              const sig = signals[p.id];
              const kind = projectCompute(p);
              return (
                <li key={p.id}>
                  <button
                    type="button"
                    onClick={() => {
                      selectProject(p.id);
                      // Land on the chat that waits for approval or has a new report.
                      const target = sig?.waitingChatId ?? sig?.unseenChatId;
                      if (target) openChat(target);
                    }}
                    title={sig?.waitingChatId ? "Open the chat that needs approval" : `${p.name} · ${COMPUTE_LABEL[kind]}: ${COMPUTE_HINT[kind]}`}
                    className={cn(ROW, ROW_IDLE, "gap-2")}
                  >
                    <ProjectInitial p={p} />
                    <span className="min-w-0 flex-1 truncate">{p.name}</span>
                    {!!sig?.activeRuns && <RunCount n={sig.activeRuns} />}
                    <SignalDot dot={sig?.dot ?? null} />
                  </button>
                </li>
              );
            })}
          </ul>
        ) : (
          <button type="button" onClick={onNewProject} className={cn(ROW, ROW_IDLE)}>
            <FolderPlus className="size-4 shrink-0" />
            <span className="truncate">Add project</span>
          </button>
        )}
      </div>
    </nav>
  );
}

// ---------- project ----------

const PAGE_PART: Partial<Record<View, Part>> = { runs: "runs", research: "research", literature: "papers", skills: "skills", "project-settings": "settings" };
const PROJECT_PAGES: { view: View; label: string; icon: typeof MessagesSquare }[] = [
  { view: "runs", label: "Runs", icon: FlaskConical },
  { view: "research", label: "Research", icon: Target },
  { view: "literature", label: "Literature", icon: BookOpen },
  { view: "skills", label: "Skills", icon: Sparkles },
  { view: "project-settings", label: "Settings", icon: SlidersHorizontal },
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
      // Same 32px as the row, so renaming never shifts the list.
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
        className="h-8 px-2"
      />
    );
  }
  const status = st && st.state !== "idle" ? st : running ? "thinking" as const : null;
  const label = c.title || "New chat";
  return (
    <div ref={row} className="group relative">
      <button
        type="button"
        onClick={() => useApp.getState().openChat(c.id)}
        onDoubleClick={() => setMode("rename")}
        aria-current={active || undefined}
        title={label}
        className={cn(ROW, "gap-2", active ? ROW_ON : ROW_IDLE)}
      >
        <span className={cn("min-w-0 flex-1 truncate", isNew && "font-medium text-fg")}>{label}</span>
        {/* State stays visible on hover; only the kind glyph and time fade, in step with the "…". */}
        {status ? (
          <StatusBadge status={status} variant="icon" />
        ) : isNew ? <SignalDot dot="unseen" /> : null}
        <span
          className={cn(
            "flex shrink-0 items-center gap-2 transition-opacity duration-150 group-hover:opacity-0 group-has-[:focus-visible]:opacity-0",
            menu && "opacity-0",
          )}
        >
          <ChatKind c={c} />
          <RelTime ms={c.updatedAt} now={now} />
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

function ChatList() {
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

  useEffect(() => { if (projectId) void useChats.getState().load(projectId); }, [projectId]);
  useEffect(() => { if (searching) searchRef.current?.focus(); }, [searching]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? (chats ?? []).filter((c) => (c.title || "New chat").toLowerCase().includes(q)) : chats;
  }, [chats, query]);

  const closeSearch = (refocus = false) => {
    setSearching(false);
    setQuery("");
    // Esc unmounts the focused input; hand focus back to the toggle so the user keeps their place.
    if (refocus) requestAnimationFrame(() => toggleRef.current?.focus());
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <SectionLabel
        actions={
          <IconButton
            ref={toggleRef}
            size="sm"
            label={searching ? "Close search" : "Search chats"}
            shortcut={searching ? "Esc" : undefined}
            tipSide="bottom"
            className={cn(CHROME_ICON, searching && "bg-chrome-selected")}
            active={searching}
            onClick={() => (searching ? closeSearch() : setSearching(true))}
          >
            {searching ? <X /> : <Search />}
          </IconButton>
        }
      >
        Chats
      </SectionLabel>
      {searching && (
        <div className="mx-2 mb-1 shrink-0 animate-lf-fade">
          <Input
            ref={searchRef}
            size="sm"
            leading={<Search />}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); closeSearch(true); } }}
            placeholder="Search chats"
            aria-label="Search chats"
          />
        </div>
      )}
      {error && <div className="px-4 pb-1 text-[11px] leading-snug text-danger">{error}</div>}
      <nav className="min-h-0 flex-1 space-y-px overflow-y-auto px-2 pb-3" aria-label="Chats">
        {!shown && (
          <div aria-hidden>
            {["w-3/4", "w-1/2", "w-2/3"].map((w) => (
              <div key={w} className="flex h-8 items-center gap-2 px-2">
                <Skeleton className={cn("h-2.5 rounded-full", w)} />
                <Skeleton className="ml-auto h-2.5 w-5 rounded-full" />
              </div>
            ))}
          </div>
        )}
        {shown?.length === 0 && (
          <p className="flex h-8 items-center px-2 text-xs text-fg-subtle">{query.trim() ? "No chats match." : "No chats yet."}</p>
        )}
        {shown?.map((c) => <ChatRow key={c.id} c={c} active={view === "chat" && c.id === chatId} now={now} />)}
      </nav>
    </div>
  );
}

function ProjectNav({ project }: { project: Project }) {
  const { view, setView, closeProject } = useApp();
  const signal = useProjectSignals()[project.id];
  // Which agent it talks to is chosen in the new chat itself.
  const creating = useChats((s) => s.creating);
  return (
    <nav className="flex min-h-0 flex-1 animate-lf-fade flex-col" aria-label={`Project ${project.name}`}>
      <div className="space-y-px px-2">
        <Tooltip
          side="bottom"
          align="start"
          className="flex w-full min-w-0"
          content={<><span className="block break-all font-mono">{project.path}</span><span className="block text-fg-muted">Back to all projects</span></>}
        >
          <button
            type="button"
            onClick={closeProject}
            aria-label={`${project.name}. Back to all projects`}
            className={cn(ROW, ROW_IDLE, "group text-fg hover:text-fg")}
          >
            <ChevronLeft className="size-4 shrink-0 text-fg-subtle transition-[color,transform] duration-150 group-hover:-translate-x-0.5 group-hover:text-fg-muted" />
            <span className="min-w-0 flex-1 truncate font-semibold">{project.name}</span>
          </button>
        </Tooltip>

        <div className="pt-1">
          <button type="button" disabled={creating} onClick={() => void useChats.getState().create("builtin")} className={cn(ROW, ROW_IDLE, "text-fg")}>
            <SquarePen className="size-4 shrink-0" />
            <span className="min-w-0 flex-1 truncate text-left">New chat</span>
          </button>
        </div>

        {PROJECT_PAGES.map((pg) => (
          <NavItem key={pg.view} part={PAGE_PART[pg.view]} icon={pg.icon} label={pg.label} active={view === pg.view} onClick={() => setView(pg.view)}>
            {pg.view === "runs" && !!signal?.activeRuns && <RunCount n={signal.activeRuns} />}
          </NavItem>
        ))}
      </div>
      <div className="mt-4 flex min-h-0 flex-1 flex-col">
        <ChatList />
      </div>
    </nav>
  );
}

// ---------- sidebar ----------

/** The sidebar's frame while the app starts: rows shaped like the nav. */
export function SidebarSkeleton() {
  return (
    <aside className="flex w-60 shrink-0 flex-col bg-chrome pt-1.5" aria-hidden>
      <div className="px-2">
        {["w-20", "w-24", "w-16", "w-20"].map((w, i) => (
          <div key={i} className="flex h-8 items-center gap-3 px-2">
            <Skeleton className="size-4 rounded-md" />
            <Skeleton className={cn("h-2.5 rounded-full", w)} />
          </div>
        ))}
      </div>
      <div className="mt-4 px-2">
        <div className="flex h-7 items-center px-2"><Skeleton className="h-2 w-14 rounded-full" /></div>
        {["w-28", "w-32", "w-24"].map((w, i) => (
          <div key={i} className="flex h-8 items-center gap-2 px-2">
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

export default function Sidebar({ onNewProject }: { onNewProject: () => void }) {
  const projectOpen = useApp((s) => s.projectOpen);
  const project = useApp((s) => s.projects.find((p) => p.id === s.projectId) ?? null);
  const view = useApp((s) => s.view);
  const inProject = projectOpen && !!project;
  return (
    <aside className="flex w-60 shrink-0 flex-col bg-chrome pt-1.5" aria-label="Main">
      {inProject ? <ProjectNav key={project.id} project={project} /> : <HomeNav onNewProject={onNewProject} />}
      <div className="shrink-0 p-2">
        <div className="flex h-8 items-center gap-1">
          <div className="flex min-w-0 flex-1"><AppVersion /></div>
          {inProject && (
            <IconButton
              size="sm"
              label="Settings"
              active={view === "settings"}
              aria-current={view === "settings" ? "page" : undefined}
              className={CHROME_ICON}
              onClick={() => useApp.getState().setView("settings")}
            >
              <SettingsIcon />
            </IconButton>
          )}
        </div>
      </div>
    </aside>
  );
}
