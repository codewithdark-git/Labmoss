import { create } from "zustand";
import { api, type Project, type Run } from "./api";

/** "dashboard" is the app home. "chat" | "runs" | "research" | "project-settings" are inside the open project;
 * "literature" and "skills" are global on the home screen and per-project while a project is open. */
export type View = "onboarding" | "dashboard" | "chat" | "runs" | "research" | "project-settings" | "literature" | "skills" | "settings";
export type PanelTab = "files" | "terminal" | "tasks" | "ask" | "sources";
export type SettingsTab = "general" | "google" | "compute" | "providers" | "agents" | "huggingface";

/** A page opened from the Overview panel; null is the overview itself. */
export type PanelPage =
  | { kind: "instructions" } | { kind: "memory" } | { kind: "context" } | { kind: "finished" }
  | { kind: "diff"; path: string } | { kind: "agent"; id: string };

export interface FileSpot { from?: number; to?: number; page?: number }

interface AppStore {
  view: View;
  settingsTab: SettingsTab;
  projects: Project[];
  projectId: string | null;
  /** The sidebar shows only this project (true) or the app home (false). */
  projectOpen: boolean;
  chatId: string | null;
  runId: string | null;
  /** The run open on the Runs page; its resources are shown in the Overview panel. */
  railRun: Run | null;
  /** Right panel: which tab is open (null = closed), its width, and the file open in Files. */
  panel: PanelTab | null;
  panelWidth: number;
  /** The sidebar can be put away to give the page all the room (Ctrl+B). */
  sidebar: boolean;
  /** The page has one at all: not while the app starts or is set up. */
  hasSidebar: boolean;
  toggleSidebar: () => void;
  filePath: string | null;
  page: PanelPage | null;
  /** Open a page of the Overview panel, or go back to it with null. */
  openPage: (page: PanelPage | null) => void;
  togglePanel: (tab: PanelTab) => void;
  openPanel: (tab: PanelTab) => void;
  setPanelWidth: (w: number) => void;
  /** Open a project file in the right panel's viewer. */
  openFile: (path: string | null, at?: FileSpot | null) => void;
  /** Where in `filePath` to look: the lines or the PDF page the agent read. */
  fileSpot: FileSpot | null;
  setView: (v: View) => void;
  openSettings: (tab?: SettingsTab) => void;
  selectProject: (id: string | null) => void;
  /** Back to the app home ("← All projects"). */
  closeProject: () => void;
  openChat: (chatId: string) => void;
  openRun: (runId: string | null) => void;
  /** Goes up each time Runs or a run is asked for, also when it is the one on screen. */
  runNav: number;
  refreshProjects: () => Promise<Project[]>;
  /** Text to put in a project's composer the next time its chat opens (Literature "Ask the agent"). */
  pendingDraft: { projectId: string; text: string } | null;
  setPendingDraft: (d: { projectId: string; text: string } | null) => void;
}

export const useApp = create<AppStore>((set, get) => ({
  view: "dashboard",
  settingsTab: "general",
  projects: [],
  projectId: null,
  projectOpen: false,
  chatId: null,
  runId: null,
  runNav: 0,
  railRun: null,
  panel: (() => { try { const v = localStorage.getItem("lf.panel"); return v === "files" || v === "terminal" || v === "tasks" || v === "ask" || v === "sources" ? v : null; } catch { return null; } })(),
  sidebar: (() => { try { return localStorage.getItem("lf.sidebar") !== "off"; } catch { return true; } })(),
  hasSidebar: false,
  toggleSidebar: () => set((s) => {
    try { localStorage.setItem("lf.sidebar", s.sidebar ? "off" : "on"); } catch { /* ignore */ }
    return { sidebar: !s.sidebar };
  }),
  panelWidth: (() => { try { return Math.min(900, Math.max(280, Number(localStorage.getItem("lf.panel.width")) || 380)); } catch { return 380; } })(),
  filePath: null, fileSpot: null,
  pendingDraft: null,
  page: null,
  openPage: (page) => { get().openPanel("tasks"); set({ page }); },
  setPendingDraft: (pendingDraft) => set({ pendingDraft }),
  togglePanel: (tab) => {
    const panel = get().panel === tab ? null : tab;
    try { localStorage.setItem("lf.panel", panel ?? ""); } catch { /* per-viewer convenience only */ }
    set({ panel });
  },
  openPanel: (tab) => { if (get().panel !== tab) get().togglePanel(tab); },
  setPanelWidth: (w) => {
    const panelWidth = Math.round(Math.min(900, Math.max(280, w)));
    try { localStorage.setItem("lf.panel.width", String(panelWidth)); } catch { /* ignore */ }
    set({ panelWidth });
  },
  openFile: (filePath, at) => {
    try { localStorage.setItem("lf.panel", "files"); } catch { /* ignore */ }
    set({ filePath, fileSpot: at ?? null, panel: "files" });
  },
  // Runs opens on its list; a run is a page of its own (openRun).
  setView: (view) => set((s) => (view === "runs" ? { view, runId: null, runNav: s.runNav + 1 } : { view })),
  openSettings: (tab) => set({ view: "settings", settingsTab: tab ?? get().settingsTab }),
  selectProject: (id) => {
    set({ projectId: id, projectOpen: !!id, chatId: null, runId: null, filePath: null, page: null, view: id ? "chat" : "dashboard" });
    try { if (id) localStorage.setItem("lf.project", id); } catch { /* ignore */ }
  },
  closeProject: () => set({ projectOpen: false, page: null, view: "dashboard" }),
  // A sub-agent belongs to the chat it was opened from.
  openChat: (chatId) => set((s) => ({ chatId, view: "chat", projectOpen: true, page: s.page?.kind === "agent" && s.chatId !== chatId ? null : s.page })),
  openRun: (runId) => set((s) => ({ runId, view: "runs", projectOpen: true, runNav: s.runNav + 1 })),
  refreshProjects: async () => {
    const projects = await api.listProjects();
    let { projectId } = get();
    if (!projectId || !projects.some((p) => p.id === projectId)) {
      let saved: string | null = null;
      try { saved = localStorage.getItem("lf.project"); } catch { /* ignore */ }
      projectId = projects.find((p) => p.id === saved)?.id ?? projects[0]?.id ?? null;
    }
    set({ projects, projectId });
    return projects;
  },
}));

export const currentProject = () => {
  const { projects, projectId } = useApp.getState();
  return projects.find((p) => p.id === projectId) ?? null;
};
