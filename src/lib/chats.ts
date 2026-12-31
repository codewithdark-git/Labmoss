// The open project's chats, shared by the sidebar (list) and the chat page (transcript).
import { forgetPrompts } from "./promptHistory";
import { create } from "zustand";
import { api, errText, type AgentId, type Chat } from "./api";
import { useApp } from "./store";
import type { WorkSummary } from "./jobs";

/** The open chat's latest plan and live sub-agents, for the Overview panel. */
export interface OpenChatWork {
  chatId: string;
  plan: { content: string; status: "pending" | "in_progress" | "completed" }[];
  subAgents: SubAgentWork[];
  live: boolean;
  /** The agent's latest steps, newest first. */
  steps: WorkStep[];
  summary: WorkSummary;
}

export interface WorkStep { id: string; verb: string; what: string; state: "running" | "done" | "failed"; at: number | null }

export interface SubAgentWork {
  id: string; agent: string; task: string; running: boolean; failed: boolean;
  /** Its steps so far while it runs, its answer afterwards. */
  output: string;
  startedAt?: number | null; endedAt?: number | null;
}

interface ChatStore {
  /** Project the list belongs to; a list of another project is never shown. */
  projectId: string | null;
  chats: Chat[] | null;
  error: string | null;
  creating: boolean;
  /** Chats with a turn started from this window (the backend status may lag). */
  running: Set<string>;
  load: (projectId: string) => Promise<void>;
  /** Create a chat with the project's defaults and open it. */
  create: (agent?: AgentId) => Promise<Chat | null>;
  upsert: (c: Chat) => void;
  remove: (id: string) => Promise<void>;
  setRunning: (id: string, on: boolean) => void;
  setError: (e: string | null) => void;
  work: OpenChatWork | null;
  setWork: (w: OpenChatWork | null) => void;
  /** A plan card's button, handled by the chat page (which owns the draft and sending). */
  planAction: { chatId: string; kind: "run" | "revise"; n: number } | null;
  requestPlanAction: (chatId: string, kind: "run" | "revise") => void;
}

const newest = (list: Chat[]) => list.slice().sort((a, b) => b.updatedAt - a.updatedAt);

/** Told when a chat is deleted (the live status listens here; it cannot be imported, it imports this file). */
export const gone = new Set<(chatId: string) => void>();

export const useChats = create<ChatStore>((set, get) => ({
  projectId: null,
  chats: null,
  error: null,
  creating: false,
  running: new Set(),
  load: async (projectId) => {
    if (get().projectId !== projectId) set({ projectId, chats: null, error: null });
    try {
      const list = await api.listChats(projectId);
      if (get().projectId === projectId) set({ chats: newest(list), error: null });
    } catch (e) {
      if (get().projectId === projectId) set((s) => ({ error: `Could not load chats: ${errText(e)}`, chats: s.chats ?? [] }));
    }
  },
  create: async (agent = "builtin") => {
    const projectId = useApp.getState().projectId ?? get().projectId;
    if (!projectId || get().creating) return null;
    set({ creating: true, error: null });
    try {
      // No provider/model/permission: the backend applies the project's defaults.
      const c = await api.saveChat({ projectId, agent });
      if (get().projectId === projectId) set((s) => ({ chats: [c, ...(s.chats ?? []).filter((x) => x.id !== c.id)] }));
      useApp.getState().openChat(c.id);
      return c;
    } catch (e) {
      set({ error: `Could not start a chat: ${errText(e)}` });
      return null;
    } finally {
      set({ creating: false });
    }
  },
  upsert: (c) => set((s) => (s.projectId === c.projectId ? { chats: newest([c, ...(s.chats ?? []).filter((x) => x.id !== c.id)]) } : {})),
  remove: async (id) => {
    if (get().running.has(id)) await api.stopTurn(id).catch(() => { /* ignore */ });
    await api.deleteChat(id);
    forgetPrompts({ chatId: id });
    gone.forEach((tell) => tell(id));
    set((s) => ({ chats: (s.chats ?? []).filter((c) => c.id !== id) }));
    if (useApp.getState().chatId === id) useApp.setState({ chatId: null });
  },
  setRunning: (id, on) => set((s) => {
    if (s.running.has(id) === on) return {};
    const n = new Set(s.running);
    if (on) n.add(id); else n.delete(id);
    return { running: n };
  }),
  setError: (error) => set({ error }),
  work: null,
  setWork: (work) => set({ work }),
  planAction: null,
  requestPlanAction: (chatId, kind) => set((s) => ({ planAction: { chatId, kind, n: (s.planAction?.n ?? 0) + 1 } })),
}));
