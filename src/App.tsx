import { applyLook, asMode, asPalette } from "./lib/theme";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api } from "./lib/api";
import { useApp, type View } from "./lib/store";
import { startLiveFeeds, useLive } from "./lib/status";
import { startNotifications } from "./lib/notify";
import TitleBar from "./components/TitleBar";
import Sidebar, { SidebarSkeleton } from "./components/Sidebar";
import Onboarding from "./pages/Onboarding";
import Settings from "./pages/Settings";
import ChatPage from "./pages/Chat";
import RunsPage from "./pages/Runs";
import LiteraturePage from "./pages/Literature";
import Dashboard from "./pages/Dashboard";
import ProjectSettings from "./pages/ProjectSettings";
import ResearchPage from "./pages/Research";
import SkillsPage from "./pages/Skills";
import ProjectDialog from "./components/ProjectDialog";
import TopBar from "./components/TopBar";
import RightPanel, { PANEL_TABS } from "./components/RightPanel";
import { Button, EmptyState } from "./components/ui";

const PROJECT_VIEWS: View[] = ["chat", "runs", "research", "project-settings"];

/** The title bar stays mounted while the startup frame, the onboarding and the app trade places below it. */
export default function App() {
  return (
    <div className="flex h-full flex-col bg-chrome text-fg">
      <TitleBar />
      <div className="relative min-h-0 flex-1"><Workspace /></div>
    </div>
  );
}

function Workspace() {
  const { view, setView, projects, projectId, chatId, selectProject, refreshProjects } = useApp();
  const [ready, setReady] = useState(false);
  const [bootError, setBootError] = useState(false);
  const [newProject, setNewProject] = useState(false);
  const togglePanel = useApp((s) => s.togglePanel);

  const boot = useCallback(async () => {
    setBootError(false);
    // The backend can still be starting when the page loads (e.g. after a restart), so a
    // failed first read is retried instead of showing an empty app or the onboarding.
    const retry = async <T,>(fn: () => Promise<T>): Promise<T | null> => {
      for (let i = 0; i < 20; i++) {
        try { return await fn(); } catch { await new Promise((r) => setTimeout(r, Math.min(250 * (i + 1), 1500))); }
      }
      return null;
    };
    const [settings] = await Promise.all([
      retry(() => api.getSettings()),
      retry(() => refreshProjects()),
    ]);
    // Without settings there is no telling a first run from a returning user: keep the startup
    // frame and offer a retry, never fall through to onboarding.
    if (!settings) { setBootError(true); return; }
    applyLook(asMode(settings["ui.theme"]), asPalette(settings["ui.palette"]));
    if (!settings["onboarding.done"]) setView("onboarding");
    else setView("dashboard");
    setReady(true);
  }, [refreshProjects, setView]);

  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { void boot(); }, []);

  // Live status + desktop notifications for the whole session.
  useEffect(() => {
    const stopFeeds = startLiveFeeds();
    const stopNotify = startNotifications();
    return () => { stopFeeds(); stopNotify(); };
  }, []);

  // Opening a chat (with the window focused) clears its "unseen report" dot.
  useEffect(() => {
    const clear = () => {
      const s = useApp.getState();
      if (s.view === "chat" && s.chatId && document.hasFocus()) useLive.getState().markSeen(s.chatId);
    };
    clear();
    window.addEventListener("focus", clear);
    return () => window.removeEventListener("focus", clear);
  }, [view, chatId]);

  // Panel shortcuts come from PANEL_TABS (Ctrl+. Tasks, Ctrl+` Terminal, Ctrl+Shift+E Files).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const s = useApp.getState();
      const inProject = s.projectOpen && !!s.projectId;
      const tab = PANEL_TABS.find((t) => {
        const key = t.shortcut[t.shortcut.length - 1].toLowerCase();
        return t.shortcut.includes("Shift") === e.shiftKey && e.key.toLowerCase() === key;
      });
      if (tab && (!tab.needsProject || inProject)) { e.preventDefault(); togglePanel(tab.id); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [togglePanel]);

  // Switching chats inside the chat page keeps the page mounted (it owns the draft and the stream),
  // so the fade is replayed on the element instead of remounting it.
  const page = useRef<HTMLDivElement>(null);
  const lastChat = useRef(chatId);
  useLayoutEffect(() => {
    const prev = lastChat.current;
    lastChat.current = chatId;
    if (!prev || prev === chatId || view !== "chat" || !page.current) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    page.current.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 180, easing: "cubic-bezier(0.22, 1, 0.36, 1)" });
  }, [chatId, view]);

  // The backend may take a few seconds to answer; show the real frame instead of a blank window.
  if (!ready) {
    return (
      <div className="flex h-full bg-chrome" aria-busy={!bootError} aria-label="Starting Labmoss">
        <SidebarSkeleton />
        <div className="mb-2 mr-2 mt-px flex flex-1 flex-col justify-center rounded-xl bg-bg px-6 pb-12 shadow-sheet">
          {bootError && (
            <EmptyState title="Labmoss could not start" action={<Button onClick={() => void boot()}>Try again</Button>}>
              The background service did not respond.
            </EmptyState>
          )}
        </div>
      </div>
    );
  }

  if (view === "onboarding") {
    return (
      <Onboarding
        onDone={async () => {
          await api.setSetting("onboarding.done", true);
          await refreshProjects();
          setView("dashboard");
        }}
      />
    );
  }

  const hasProject = !!projectId && projects.some((p) => p.id === projectId);
  const inProject = PROJECT_VIEWS.includes(view);
  return (
    <div className="flex h-full bg-chrome text-fg">
      <Sidebar onNewProject={() => setNewProject(true)} />

      <div className="mb-2 mr-2 mt-px flex min-w-0 flex-1 flex-col lf-glow overflow-hidden rounded-xl bg-bg shadow-sheet">
        <TopBar />
        <main
          ref={page}
          key={`${view}:${projectId ?? ""}`}
          className="flex min-h-0 min-w-0 flex-1 animate-lf-fade flex-col"
        >
          {(view === "dashboard" || (inProject && !hasProject)) && <Dashboard onNewProject={() => setNewProject(true)} />}
          {view === "chat" && hasProject && <ChatPage key={projectId} />}
          {view === "runs" && hasProject && <RunsPage key={projectId} />}
          {view === "research" && hasProject && <ResearchPage key={projectId} />}
          {view === "project-settings" && hasProject && <ProjectSettings key={projectId} />}
          {view === "skills" && <SkillsPage />}
          {view === "literature" && <LiteraturePage />}
          {view === "settings" && <Settings />}
        </main>
      </div>

      <RightPanel />

      {newProject && (
        <ProjectDialog
          onClose={() => setNewProject(false)}
          onSaved={async (p) => {
            setNewProject(false);
            await refreshProjects();
            selectProject(p.id);
          }}
        />
      )}
    </div>
  );
}
