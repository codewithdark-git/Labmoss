// Ctrl+K: go anywhere and do the common things without the mouse. A plain filtered list on the app's own
// dialog; the words typed may be in any order ("runs cifar" finds "CIFAR · Runs").
import { useEffect, useMemo, useRef, useState } from "react";
import {
  BookOpen, FlaskConical, FolderOpen, FolderPlus, House, MessageCircleQuestion, MessageSquare, Moon, Search, Settings, SlidersHorizontal, Sparkles, CircleStop, SquarePen, Sun, Target, Check, X,
  type LucideIcon,
} from "lucide-react";
import { api, errText, events, type Run } from "../lib/api";
import { waitsForAnswer } from "../lib/chatFacts";
import { useChats } from "../lib/chats";
import { matchCommands } from "../lib/commandMatch";
import { isStopping, shortDuration } from "../lib/kaggleTiming";
import { askBeforeStop, runTitle, stepRange } from "../lib/runFacts";
import { isTerminalRun, runName, RUN_STATUS_TEXT, useLive } from "../lib/status";
import { useApp, type View } from "../lib/store";
import { applyLook, asPalette } from "../lib/theme";
import { describeTool, type ToolPart } from "./ApprovalBar";
import { Modal } from "./dialog";
import LaunchRunDialog from "./LaunchRunDialog";
import { PANEL_TABS } from "./panelTabs";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog";
import { Button, ErrorNote, Kbd, cn } from "./ui";

interface Command {
  id: string;
  group: string;
  label: string;
  hint?: string;
  icon: LucideIcon;
  run: () => void | Promise<unknown>;
  /** `wait`: closes only when it worked, so a refusal is seen here. `next`: another dialog takes this one's place. */
  stay?: "wait" | "next";
  /** Allows or ends something: never selected by itself, so an Enter meant for another entry cannot start it. */
  careful?: true;
}

/** How long a question that just appeared under the pointer or the Enter key takes no answer. */
const SETTLE_MS = 700;

const PAGES: { view: View; label: string; icon: LucideIcon }[] = [
  { view: "runs", label: "Runs", icon: FlaskConical },
  { view: "research", label: "Research", icon: Target },
  { view: "project-settings", label: "Project settings", icon: SlidersHorizontal },
];

export default function CommandPalette({ onClose, onNewProject }: { onClose: () => void; onNewProject: () => void }) {
  const { projects, projectId, projectOpen, setView, selectProject, openRun, openChat } = useApp();
  const chats = useChats((s) => (s.projectId === projectId ? s.chats : null));
  const [runs, setRuns] = useState<Run[]>([]);
  const [query, setQuery] = useState("");
  const [pick, setPick] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const project = projectOpen ? projects.find((p) => p.id === projectId) : undefined;
  const panel = useApp((s) => s.panel);
  // The chat on screen: its question can be read behind this list, so it can be answered from here.
  const onScreen = useApp((s) => (s.view === "chat" && s.projectOpen ? s.chatId : null));
  const live = useLive((s) => s.byChat);
  const allChats = useLive((s) => s.chats);
  const status = onScreen ? live[onScreen] : undefined;
  const [question, setQuestion] = useState<{ chatId: string; part: ToolPart; since: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [stopping, setStopping] = useState<Run | null>(null);

  useEffect(() => {
    let gone = false;
    setQuestion(null);
    if (!onScreen || !(status?.state === "waiting_approval" || waitsForAnswer(status))) return;
    api.getMessages(onScreen).then((all) => {
      const last = all[all.length - 1];
      const part = last?.role === "assistant" ? last.parts.find((p): p is ToolPart => p.type === "tool" && p.status === "pending_approval") : undefined;
      if (!gone && part) setQuestion({ chatId: onScreen, part, since: Date.now() });
    }, () => {});
    return () => { gone = true; };
  }, [onScreen, status]);

  useEffect(() => {
    let gone = false;
    api.listRuns(project?.id).then((r) => { if (!gone) setRuns(r); }, () => {});
    // Stop must not be offered for a run that ended, and a second Stop ends a run without saving.
    const off = events.onRunUpdate((r) => setRuns((all) => all.map((x) => (x.id === r.id ? r : x))));
    return () => { gone = true; void off.then((f) => f()); };
  }, [project?.id]);

  // Ctrl+K would close the form or the question that took this list's place, with what was typed in it.
  const replaced = launching || !!stopping;
  useEffect(() => {
    if (!replaced) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "k") { e.preventDefault(); e.stopImmediatePropagation(); }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [replaced]);

  const commands = useMemo<Command[]>(() => {
    const out: Command[] = [];
    if (project) {
      out.push({ id: "chat", group: "Do", label: "New chat", icon: SquarePen, run: () => useChats.getState().create("builtin") });
      out.push({ id: "run", group: "Do", label: "New run", icon: FlaskConical, stay: "next", run: () => setLaunching(true) });
    }
    out.push({ id: "project", group: "Do", label: "Add project", icon: FolderPlus, run: onNewProject });
    const dark = document.documentElement.classList.contains("dark");
    out.push({
      id: "theme", group: "Do", label: dark ? "Use the light theme" : "Use the dark theme", icon: dark ? Sun : Moon,
      run: async () => {
        const mode = dark ? "light" : "dark";
        applyLook(mode, asPalette(document.documentElement.dataset.palette));
        await api.setSetting("ui.theme", mode);
      },
    });
    // After "Do", so Enter in a freshly opened list never allows or stops anything.
    if (question) {
      const asks = describeTool(question.part, project ?? null).plain;
      const answer = (yes: boolean) => async () => {
        if (Date.now() - question.since < SETTLE_MS) throw new Error("This question has just appeared. Read it, then answer.");
        if (!await api.approveTool(question.chatId, question.part.id, yes)) throw new Error("This request is no longer active (the turn may have ended or been stopped).");
      };
      out.push({ id: `allow:${question.part.id}`, group: "Needs you", label: "Allow once", hint: asks, icon: Check, stay: "wait", careful: true, run: answer(true) });
      out.push({ id: `deny:${question.part.id}`, group: "Needs you", label: "Deny", hint: asks, icon: X, stay: "wait", careful: true, run: answer(false) });
    }
    // A question that cannot be read from here is answered in its chat.
    for (const c of Object.values(allChats)) {
      const s = live[c.id];
      const p = projects.find((x) => x.id === c.projectId);
      if (!p || c.id === onScreen || !(s?.state === "waiting_approval" || waitsForAnswer(s))) continue;
      out.push({
        id: `answer:${c.id}`, group: "Needs you", label: `Answer ${c.title || "New chat"}`, hint: p.id === project?.id ? undefined : p.name, icon: MessageCircleQuestion,
        run: () => { if (useApp.getState().projectId !== p.id) selectProject(p.id); openChat(c.id); },
      });
    }
    for (const r of runs) {
      if (isTerminalRun(r.status)) continue;
      const ending = isStopping(r);
      out.push({
        id: `${ending ? "end" : "stop"}:${r.id}`, careful: true, group: "Running", label: ending ? `End ${runTitle(r)} now` : `Stop ${runTitle(r)}`, icon: CircleStop,
        hint: ending ? "What it has not saved is lost" : [project ? null : projects.find((p) => p.id === r.projectId)?.name, RUN_STATUS_TEXT[r.status]].filter(Boolean).join(" · "),
        ...(!ending && askBeforeStop(r, Date.now()) ? { stay: "next" as const, run: () => setStopping(r) } : { stay: "wait" as const, run: () => api.cancelRun(r.id) }),
      });
    }
    if (project) for (const p of PAGES) out.push({ id: `page:${p.view}`, group: "Go to", label: p.label, hint: project.name, icon: p.icon, run: () => setView(p.view) });
    out.push({ id: "home", group: "Go to", label: "Home", icon: House, run: () => useApp.getState().closeProject() });
    out.push({ id: "papers", group: "Go to", label: "Literature", icon: BookOpen, run: () => setView("literature") });
    out.push({ id: "skills", group: "Go to", label: "Skills", icon: Sparkles, run: () => setView("skills") });
    out.push({ id: "settings", group: "Go to", label: "Settings", icon: Settings, run: () => setView("settings") });
    for (const t of PANEL_TABS) {
      if ((t.needsProject && !project) || (t.id === "sources" && !onScreen && panel !== "sources")) continue;
      out.push({
        id: `panel:${t.id}`, group: "Side panel", icon: t.icon, hint: t.shortcut.join("+"),
        label: panel === t.id ? `Hide ${t.label}` : t.id === "ask" ? t.label : `Open ${t.label}`,
        run: () => useApp.getState().togglePanel(t.id),
      });
    }
    for (const c of project ? chats ?? [] : []) out.push({ id: `chat:${c.id}`, group: "Chats", label: c.title || "New chat", icon: MessageSquare, run: () => openChat(c.id) });
    for (const r of [...runs].sort((a, b) => Number(isTerminalRun(a.status)) - Number(isTerminalRun(b.status)) || b.createdAt - a.createdAt).slice(0, 200)) {
      const p = projects.find((x) => x.id === r.projectId);
      if (!p) continue;
      out.push({
        id: `run:${r.id}`, group: "Runs", label: runName(r), hint: [project ? null : p.name, RUN_STATUS_TEXT[r.status]].filter(Boolean).join(" · "), icon: FlaskConical,
        run: () => { if (useApp.getState().projectId !== p.id) selectProject(p.id); openRun(r.id); },
      });
    }
    for (const p of projects) if (p.id !== project?.id) out.push({ id: `open:${p.id}`, group: "Projects", label: p.name, hint: p.path, icon: FolderOpen, run: () => selectProject(p.id) });
    return out;
  }, [allChats, chats, live, onNewProject, onScreen, openChat, openRun, panel, project, projects, question, runs, selectProject, setView]);

  const shown = useMemo(() => matchCommands(commands, query), [commands, query]);
  // By id: entries that come and go never put another one under the selection. -1: nothing is selected.
  const picked = pick === null ? -1 : shown.findIndex((c) => c.id === pick);
  const active = picked >= 0 ? picked : shown.findIndex((c) => !c.careful);
  useEffect(() => { list.current?.querySelector(`[data-at="${active}"]`)?.scrollIntoView({ block: "nearest" }); }, [active, shown]);

  const choose = async (c: Command | undefined) => {
    if (!c || busy) return;
    setError(null);
    try {
      const work = c.run();
      if (c.stay === "next") return;
      if (c.stay === "wait") { setBusy(true); await work; }
      onClose();
      await work;
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  if (launching && project) {
    return (
      <LaunchRunDialog
        project={project}
        onClose={onClose}
        onLaunched={(r, all) => { onClose(); if (all && all.length > 1) setView("runs"); else openRun(r.id); }}
      />
    );
  }

  // The same question as every other Stop button (StopRun in RunProgress.tsx).
  if (stopping) {
    const now = Date.now();
    const stop = async () => {
      setBusy(true);
      setError(null);
      try { await api.cancelRun(stopping.id); onClose(); } catch (e) { setError(`Could not stop the run: ${errText(e)}`); } finally { setBusy(false); }
    };
    return (
      <Modal
        title="Stop this run?"
        onClose={onClose}
        footer={<>
          <Button variant="ghost" data-autofocus onClick={onClose}>Keep running</Button>
          <Button variant="danger" loading={busy} onClick={() => void stop()}>Stop run</Button>
        </>}
      >
        <p className="text-ui font-medium text-fg [overflow-wrap:anywhere]">{runTitle(stopping)}</p>
        <p className="mt-1 text-ui leading-relaxed text-fg-muted">
          {stopping.startedAt
            ? <>It has run for {shortDuration(now - stopping.startedAt)}{stepRange(stopping) ? <>, {stepRange(stopping)}</> : null}. It is asked to save first, then it ends.</>
            : <>It has waited for {shortDuration(now - stopping.createdAt)} and has not started yet. It loses its place in the queue.</>}
        </p>
        <ErrorNote error={error} />
      </Modal>
    );
  }

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent
        showCloseButton={false}
        aria-describedby={undefined}
        className="top-[14vh] flex max-h-[min(460px,72vh)] translate-y-0 flex-col gap-0 overflow-hidden rounded-xl border-0 bg-raised p-0 shadow-pop sm:max-w-[600px]"
      >
        <DialogTitle className="sr-only">Commands</DialogTitle>
        <div className="flex h-12 shrink-0 items-center gap-3 border-b border-border px-4">
          <Search aria-hidden className="size-4 shrink-0 text-fg-subtle" />
          <input
            autoFocus
            value={query}
            onChange={(e) => { setQuery(e.target.value); setPick(null); }}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                if (shown.length) setPick(shown[e.key === "ArrowDown" ? (active + 1) % shown.length : (Math.max(active, 0) - 1 + shown.length) % shown.length].id);
              } else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                if (!e.repeat) void choose(shown[active]);
              }
            }}
            role="combobox"
            aria-expanded
            aria-controls="lf-commands"
            aria-activedescendant={active >= 0 ? `lf-command-${active}` : undefined}
            aria-label="Search commands, chats, runs and projects"
            placeholder="Go to a chat, run or project, or do something"
            className="h-full min-w-0 flex-1 bg-transparent text-read text-fg outline-none placeholder:text-fg-subtle"
          />
          <Kbd>Esc</Kbd>
        </div>
        {error && <div className="px-4 pt-2"><ErrorNote error={error} /></div>}
        <div ref={list} id="lf-commands" role="listbox" aria-label="Commands" className="min-h-0 flex-1 overflow-y-auto p-2">
          {!shown.length && <p className="px-2 py-6 text-center text-ui text-fg-muted">Nothing matches "{query.trim()}".</p>}
          {shown.map((c, i) => (
            <div key={c.id} role="presentation">
              {c.group !== shown[i - 1]?.group && <div role="presentation" className="px-2 pb-1 pt-2 text-micro font-medium text-fg-subtle">{c.group}</div>}
              <div
                id={`lf-command-${i}`}
                data-at={i}
                role="option"
                aria-selected={i === active}
                onMouseMove={() => { if (i !== active) setPick(c.id); }}
                onClick={() => void choose(c)}
                className={cn("flex h-9 cursor-default items-center gap-3 rounded-lg px-2 text-ui text-fg", i === active && "bg-surface-2")}
              >
                <c.icon aria-hidden className="size-4 shrink-0 text-fg-subtle" />
                <span className="min-w-0 flex-1 truncate">{c.label}</span>
                {c.hint && <span className="max-w-[45%] shrink-0 truncate text-xs text-fg-subtle">{c.hint}</span>}
              </div>
            </div>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  );
}
