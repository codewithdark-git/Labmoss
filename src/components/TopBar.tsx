// Top bar of the main sheet: a breadcrumb on the left (project, or project / chat), the open chat's
// actions menu and the Files / Terminal / Overview panel toggles on the right.
import { useEffect, useState, type ReactNode } from "react";
import { FolderCog, SquareTerminal } from "lucide-react";
import { api, errText, isBuiltinAgent, type Chat, type ExternalAgentId } from "../lib/api";
import { LOCAL_AGENTS_ENABLED } from "../lib/features";
import { useApp, type View } from "../lib/store";
import { useChats } from "../lib/chats";
import { useLive } from "../lib/status";
import { useSourcesDot } from "../lib/sourcesDot";
import { PANEL_TABS } from "./RightPanel";
import { MenuItem } from "./PermissionPicker";
import ChatMenu from "./ChatMenu";
import { Badge, IconButton, Input, Tooltip, cn, FOCUS_RING } from "./ui";

// The project crumb shows only on views that belong to the open project. Literature and Skills are
// per project while one is open (global on the home screen, where no project is open and nothing
// shows). Settings and Home show nothing: a project name there would suggest they are per project.
const PROJECT_VIEWS: View[] = ["chat", "runs", "research", "literature", "skills", "project-settings"];

const SHORTCUT: Record<string, string[]> = {
  files: ["Ctrl", "Shift", "E"],
  terminal: ["Ctrl", "`"],
  tasks: ["Ctrl", "."],
  sources: ["Ctrl", "Shift", "S"],
};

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
        className={`-mx-1.5 inline-flex h-7 min-w-0 items-center rounded-lg px-1.5 font-medium text-fg transition-colors duration-150 hover:bg-surface-2 ${FOCUS_RING}`}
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

/** A panel toggle: an IconButton (plus the live run count on Tasks). The tip sits on a wrapper so a
 *  disabled toggle still explains itself. */
function PanelButton({
  label, tip, shortcut, active, disabled, onClick, children, count, dot,
}: {
  label: string; tip: ReactNode; shortcut?: string[]; active: boolean; disabled?: boolean;
  onClick: () => void; children: ReactNode; count?: number;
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
        className={cn(count ? "h-7 w-auto min-w-7 gap-1 px-1.5" : undefined, dot && "relative")}
      >
        {children}
        {dot && <span aria-hidden className="absolute right-1 top-1 size-1.5 rounded-full bg-accent ring-2 ring-chrome" />}
        {!!count && <span className="tabular text-[11px] font-medium leading-none text-accent">{count}</span>}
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
  const activeRuns = useLive((s) => Object.keys(s.runs).length);
  const sourcesUnseen = useSourcesDot((s) => s.unseen);
  const [editing, setEditing] = useState(false);
  useEffect(() => { setEditing(false); }, [chatId, view]);

  const inProject = !!project && PROJECT_VIEWS.includes(view);
  const onChat = inProject && view === "chat" && !!chat;

  return (
    <div className="flex h-11 shrink-0 items-center gap-3 pl-5 pr-2.5">
      <nav aria-label="Breadcrumb" className="flex min-w-0 flex-1 items-center gap-1.5 text-[13px]">
        {inProject && (
          <span className={cn("min-w-0 truncate", onChat ? "max-w-[40%] text-fg-muted" : "font-medium text-fg")} title={project!.name}>{project!.name}</span>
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
        {onChat && <ChatActions chat={chat!} onRename={() => setEditing(true)} />}
        <div className="flex items-center gap-0.5" role="toolbar" aria-label="Panels">
          {PANEL_TABS.map((t) => {
            const disabled = t.needsProject && !project;
            const on = panel === t.id;
            const runs = t.id === "tasks" ? activeRuns : 0;
            const dot = t.id === "sources" && sourcesUnseen && !on;
            return (
              <PanelButton
                key={t.id}
                label={runs ? `${t.label}, ${runs} active run${runs === 1 ? "" : "s"}` : dot ? `${t.label}, new searches` : t.label}
                active={on}
                disabled={disabled}
                count={runs}
                dot={dot}
                onClick={() => togglePanel(t.id)}
                tip={disabled ? `Open a project to use ${t.label}` : on ? `Hide ${t.label}` : t.label}
                shortcut={disabled ? undefined : SHORTCUT[t.id]}
              >
                <t.icon className="size-4" />
              </PanelButton>
            );
          })}
        </div>
      </div>
    </div>
  );
}
