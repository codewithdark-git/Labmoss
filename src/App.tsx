import { applyLook, asMode, asPalette } from "./lib/theme";
import { Companion } from "./components/mission/Companion";
import { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api } from "./lib/api";
import { useApp, type View } from "./lib/store";
import { startLiveFeeds, useLive } from "./lib/status";
import { startNotifications } from "./lib/notify";
import TitleBar from "./components/TitleBar";
import Sidebar, { SidebarSkeleton } from "./components/Sidebar";
import Dashboard from "./pages/Dashboard";
import ProjectDialog from "./components/ProjectDialog";
import TopBar from "./components/TopBar";
import { PANEL_TABS, useDrawer } from "./components/panelTabs";
import { Button, EmptyState, cn } from "./components/ui";
import { lastPlace, keepPlace } from "./lib/lastPlace";
import { DRAWER_QUERY } from "./lib/oneplace";

// The first screen brings only its own code. The rest is fetched as soon as that screen stands, so that opening a
// page never waits for it: chats need the text and code renderer, the side panel the terminal.
const later = {
  chat: () => import("./pages/Chat"),
  panel: () => import("./components/RightPanel"),
  palette: () => import("./components/CommandPalette"),
  runs: () => import("./pages/Runs"),
  research: () => import("./pages/Research"),
  settings: () => import("./pages/Settings"),
  project: () => import("./pages/ProjectSettings"),
  skills: () => import("./pages/Skills"),
  literature: () => import("./pages/Literature"),
};
const ChatPage = lazy(later.chat), RightPanel = lazy(later.panel), CommandPalette = lazy(later.palette);
const RunsPage = lazy(later.runs), ResearchPage = lazy(later.research), Settings = lazy(later.settings);
const ProjectSettings = lazy(later.project), SkillsPage = lazy(later.skills), LiteraturePage = lazy(later.literature);
const Onboarding = lazy(() => import("./pages/Onboarding"));
async function fetchLater() {
  for (const get of Object.values(later)) await get().catch(() => { /* asked again when it is opened */ });
}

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
  const [palette, setPalette] = useState(false);
  const togglePanel = useApp((s) => s.togglePanel);
  const drawer = useDrawer();

  useEffect(() => {
    if (!ready) return;
    const t = window.setTimeout(() => void fetchLater(), 400);
    return () => window.clearTimeout(t);
  }, [ready]);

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
    else {
      const place = lastPlace(useApp.getState().projects.map((p) => p.id));
      if (place) useApp.setState(place);
      else setView("dashboard");
    }
    setReady(true);
  }, [refreshProjects, setView]);

  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { void boot(); }, []);

  // The next start opens where this one was left.
  useEffect(() => (ready ? useApp.subscribe(keepPlace) : undefined), [ready]);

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
      if (e.key.toLowerCase() === "k" && !e.shiftKey && s.view !== "onboarding") { e.preventDefault(); setPalette((o) => !o); return; }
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

  // A small window has no room for the side panel next to a run or a chat: it steps aside, and comes back
  // with the room. Opening it by hand still works.
  useEffect(() => {
    const small = window.matchMedia(DRAWER_QUERY);
    let away: ReturnType<typeof useApp.getState>["panel"] = null;
    const fit = () => {
      const { panel } = useApp.getState();
      if (small.matches && panel) { away = panel; useApp.setState({ panel: null }); }
      else if (!small.matches && away) { if (!panel) useApp.setState({ panel: away }); away = null; }
    };
    fit();
    small.addEventListener("change", fit);
    return () => small.removeEventListener("change", fit);
  }, []);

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
      <Suspense><Onboarding
        onDone={async () => {
          await api.setSetting("onboarding.done", true);
          await refreshProjects();
          setView("dashboard");
        }}
      /></Suspense>
    );
  }

  const hasProject = !!projectId && projects.some((p) => p.id === projectId);
  const inProject = PROJECT_VIEWS.includes(view);
  return (
    <div className="relative flex h-full bg-chrome text-fg">
      <Sidebar onNewProject={() => setNewProject(true)} />

      <div data-perch="panel" className={cn("mb-2 mr-2 mt-px flex min-w-0 flex-1 flex-col overflow-hidden rounded-xl bg-bg shadow-sheet", drawer && "relative")}>
        <TopBar />
        <main
          ref={page}
          key={`${view}:${projectId ?? ""}`}
          // Under the drawer nothing can be clicked or reached with Tab; the title bar stays in use.
          inert={drawer}
          className="flex min-h-0 min-w-0 flex-1 animate-lf-fade flex-col"
        >
          <Suspense>
          {(view === "dashboard" || (inProject && !hasProject)) && <Dashboard onNewProject={() => setNewProject(true)} />}
          {view === "chat" && hasProject && <ChatPage key={projectId} />}
          {view === "runs" && hasProject && <RunsPage key={projectId} />}
          {view === "research" && hasProject && <ResearchPage key={projectId} />}
          {view === "project-settings" && hasProject && <ProjectSettings key={projectId} />}
          {view === "skills" && <SkillsPage />}
          {view === "literature" && <LiteraturePage />}
          {view === "settings" && <Settings />}
          </Suspense>
        </main>
        {drawer && <div aria-hidden className="absolute inset-x-0 bottom-0 top-10 z-20 animate-lf-fade bg-black/20" onClick={() => { const { panel } = useApp.getState(); if (panel) togglePanel(panel); }} />}
      </div>

      <Suspense><RightPanel /></Suspense>
      <Companion />

      {palette && <Suspense><CommandPalette onClose={() => setPalette(false)} onNewProject={() => setNewProject(true)} /></Suspense>}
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
