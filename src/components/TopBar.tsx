// Top bar of the main sheet. Left: where you are, as project / page, project / chat or Runs / Run. Right:
// the page's own actions (PageHeader puts them here), the open chat's menu and the panel toggles.
import { useEffect, useState, type ReactNode } from "react";
import { FolderCog, SquareTerminal } from "lucide-react";
import { api, errText, isBuiltinAgent, type Chat, type ExternalAgentId } from "../lib/api";
import { LOCAL_AGENTS_ENABLED } from "../lib/features";
import { useApp, type View } from "../lib/store";
import { useChats } from "../lib/chats";
import { useSourcesDot } from "../lib/sourcesDot";
import { PANEL_TABS } from "./panelTabs";
import { MenuItem } from "./PermissionPicker";
import ChatMenu from "./ChatMenu";
import { Badge, IconButton, Input, PAGE_ACTIONS_ID, Tooltip, cn, FOCUS_RING } from "./ui";

// The visible name of a page. A chat has none: its title stands there.
const PAGE_NAME: Partial<Record<View, string>> = {
  dashboard: "Home", runs: "Runs", research: "Research", literature: "Literature", skills: "Skills", "project-settings": "Project settings", settings: "Settings",
};
// The project's name stands before the page only on views that belong to the open project. Literature and
// Skills do while one is open. Settings never does: a project name there would suggest it is per project.
const PROJECT_VIEWS: View[] = ["chat", "runs", "research", "literature", "skills", "project-settings"];

// ---------- chat title (inline rename) ----------

function ChatTitle({ chat, editing, setEditing }: { chat: Chat; editing: boolean; setEditing: (on: boolean) => void }) {
  const [title, setTitle] = useState(chat.title);
  useEffect(() => { setTitle(chat.title); }, [chat.id, chat.title]);

  const commit = async () => {
    const t = title.trim();
    setEditing(false);
    if (!t || t === chat.title) { setTitle(chat.title); return; }
    try {
      useChats.getState().upsert(await api.saveChat({
        id: chat.id, projectId: chat.projectId, agent: chat.agent, providerId: chat.providerId ?? null,
        model: chat.model ?? null, permissionMode: chat.permissionMode, title: t,
      }));
    } catch (e) {
      setTitle(chat.title);
      useChats.getState().setError(`Could not rename the chat: ${errText(e)}`);
    }
  };

  if (editing) {
    return (
      <Input
        size="sm"
        autoFocus
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        onFocus={(e) => e.currentTarget.select()}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") { e.preventDefault(); void commit(); }
          if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setTitle(chat.title); setEditing(false); }
        }}
        aria-label="Chat title"
        className="w-[min(360px,100%)] min-w-0 font-medium"
      />
    );
  }
  const name = chat.title?.trim() || "New chat";
  return (
    <Tooltip content="Rename" side="bottom" className="min-w-0">
      <button
        type="button"
        onClick={() => setEditing(true)}
        className={`-mx-1.5 inline-flex h-6 min-w-0 items-center rounded-md px-1.5 font-medium text-fg transition-colors duration-150 hover:bg-surface-2 ${FOCUS_RING}`}
      >
        <span className="min-w-0 truncate" title={name}>{name}</span>
      </button>
    </Tooltip>
  );
}

// ---------- chat actions ----------

function ChatActions({ chat, onRename }: { chat: Chat; onRename: () => void }) {
  const [open, setOpen] = useState(false);
  const openTerminal = async () => {
    const projectId = useApp.getState().projectId;
    if (isBuiltinAgent(chat.agent) || !projectId) return;
    try { await api.openAgentTerminal(chat.agent as ExternalAgentId, projectId); }
    catch (e) { useChats.getState().setError(`Could not open a terminal: ${errText(e)}`); }
  };

  return (
    <Tooltip content="Chat actions" side="bottom" align="end" suppress={open}>
    <ChatMenu
      chat={chat}
      open={open}
      onOpenChange={setOpen}
      onRename={onRename}
      triggerLabel="Chat actions"
      panelClass="w-60"
      extra={(close) => (
        <>
          <MenuItem
            icon={<FolderCog />}
            label="Project settings"
            hint="Default model, permissions and compute"
            onSelect={() => { close(); useApp.getState().setView("project-settings"); }}
          />
          {LOCAL_AGENTS_ENABLED && !isBuiltinAgent(chat.agent) && (
            <MenuItem icon={<SquareTerminal />} label="Open in terminal" onSelect={() => { close(); void openTerminal(); }} />
          )}
        </>
      )}
    />
    </Tooltip>
  );
}

// ---------- panel toggles ----------

/** A panel toggle: an IconButton; its name and keys are in the tip. The tip sits on a wrapper so a
 *  disabled toggle still explains itself. */
function PanelButton({
  label, tip, shortcut, active, disabled, onClick, children, dot,
}: {
  label: string;
  tip: ReactNode; shortcut?: string[]; active: boolean; disabled?: boolean;
  onClick: () => void; children: ReactNode;
  /** A static mark for news in a tab that is not shown (new searches on Sources). */
  dot?: boolean;
}) {
  return (
    <Tooltip content={tip} shortcut={shortcut} side="bottom" align="end">
      <IconButton
        label={label}
        tip={false}
        active={active}
        aria-pressed={active}
        disabled={disabled}
        onClick={onClick}
        className={dot ? "relative" : undefined}
      >
        {children}
        {dot && <span aria-hidden className="absolute right-1 top-1 size-1.5 rounded-full bg-accent ring-2 ring-chrome" />}
      </IconButton>
    </Tooltip>
  );
}

// ---------- bar ----------

export default function TopBar() {
  const view = useApp((s) => s.view);
  const panel = useApp((s) => s.panel);
  const togglePanel = useApp((s) => s.togglePanel);
  const chatId = useApp((s) => s.chatId);
  const projectId = useApp((s) => s.projectId);
  const project = useApp((s) => (s.projectOpen ? s.projects.find((p) => p.id === s.projectId) ?? null : null));
  const chat = useChats((s) => (s.projectId === projectId && chatId ? s.chats?.find((c) => c.id === chatId) ?? null : null));
  const sourcesUnseen = useSourcesDot((s) => s.unseen);
  const [editing, setEditing] = useState(false);
  useEffect(() => { setEditing(false); }, [chatId, view]);

  const inProject = !!project && PROJECT_VIEWS.includes(view);
  const page = PAGE_NAME[view];
  const runId = useApp((s) => (s.view === "runs" ? s.runId : null));
  const onChat = inProject && view === "chat" && !!chat;

  return (
    <div className="flex h-10 shrink-0 items-center gap-3 pl-4 pr-2">
      <nav aria-label="Breadcrumb" className="flex min-w-0 flex-1 items-center gap-1.5 text-ui">
        {inProject && (
          <span className={cn("min-w-0 truncate", page || onChat ? "max-w-[40%] text-fg-muted" : "font-medium text-fg")} title={project!.name}>{project!.name}</span>
        )}
        {page && inProject && <span className="shrink-0 text-fg-subtle" aria-hidden>/</span>}
        {/* The page's own heading is for screen readers; this is its visible name. */}
        {page && !runId && <span className="min-w-0 truncate font-medium text-fg" aria-hidden>{page}</span>}
        {runId && (
          <>
            <Tooltip content="All runs" side="bottom">
              <button type="button" onClick={() => useApp.getState().openRun(null)} className={`-mx-1.5 inline-flex h-6 items-center rounded-md px-1.5 text-fg-muted transition-colors duration-150 hover:bg-surface-2 hover:text-fg ${FOCUS_RING}`}>Runs</button>
            </Tooltip>
            <span className="shrink-0 text-fg-subtle" aria-hidden>/</span>
            <span className="min-w-0 truncate font-medium text-fg" aria-hidden>Run</span>
          </>
        )}
        {onChat && (
          <>
            <span className="shrink-0 text-fg-subtle" aria-hidden>/</span>
            <ChatTitle chat={chat!} editing={editing} setEditing={setEditing} />
            {chat!.agent === "mlintern" && <Badge className="shrink-0">ML Intern</Badge>}
          </>
        )}
      </nav>

      <div className="flex shrink-0 items-center gap-2">
        <div id={PAGE_ACTIONS_ID} className="flex items-center gap-1.5 empty:hidden" />
        {onChat && <ChatActions chat={chat!} onRename={() => setEditing(true)} />}
        <div className="flex items-center gap-0.5" role="toolbar" aria-label="Panels">
          {/* Sources are the open chat's searches: nothing to show anywhere else. */}
          {PANEL_TABS.filter((t) => t.id !== "sources" || onChat || panel === "sources").map((t) => {
            const disabled = t.needsProject && !project;
            const on = panel === t.id;
            const dot = t.id === "sources" && sourcesUnseen && !on;
            return (
              <PanelButton
                key={t.id}
                label={dot ? `${t.label}, new searches` : t.label}
                active={on}
                disabled={disabled}
                dot={dot}
                onClick={() => togglePanel(t.id)}
                tip={disabled ? `Open a project to use ${t.label}` : on ? `Hide ${t.label}` : t.label}
                shortcut={disabled ? undefined : t.shortcut}
              >
                <t.icon />
              </PanelButton>
            );
          })}
        </div>
      </div>
    </div>
  );
}
