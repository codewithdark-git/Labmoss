// The side chat about runs: its questions and answers per run, kept while the app is open. It only
// answers; the backend (run_chat.rs) gives the model no tools.
import { create } from "zustand";
import { api, errText, events } from "./api";
import { useApp } from "./store";

export interface RunTurn { role: "user" | "assistant"; text: string; error?: boolean }
interface Asking { askId: string; text: string; status: string | null }

interface RunChatStore {
  /** The run the Ask tab is about; null picks the open or newest one. */
  runId: string | null;
  turns: Record<string, RunTurn[]>;
  asking: Record<string, Asking | undefined>;
  setRun: (id: string | null) => void;
  /** Another run is on screen: the questions move to it, unless one is being answered. */
  follow: (id: string) => void;
  ask: (runId: string, question: string) => Promise<void>;
  /** Open the Ask tab with a full analysis of the run. */
  analyze: (runId: string) => void;
  stop: (runId: string) => void;
  clear: (runId: string) => void;
}

const ANALYZE = "Analyze this run";
let listening = false;

export const useRunChat = create<RunChatStore>((set, get) => {
  const put = (id: string, t: RunTurn) => set((s) => ({ turns: { ...s.turns, [id]: [...(s.turns[id] ?? []), t] } }));

  const send = async (runId: string, question: string, analyze: boolean) => {
    if (get().asking[runId]) return;
    if (!listening) {
      listening = true;
      await events.onRunChat(({ askId, text, status }) => {
        const hit = Object.entries(get().asking).find(([, a]) => a?.askId === askId);
        if (hit) set((s) => ({ asking: { ...s.asking, [hit[0]]: { askId, text, status: status ?? null } } }));
      }).catch(() => { listening = false; });
    }
    const history = (get().turns[runId] ?? []).filter((t) => !t.error).map(({ role, text }) => ({ role, text }));
    const askId = crypto.randomUUID();
    set((s) => ({ asking: { ...s.asking, [runId]: { askId, text: "", status: null } } }));
    put(runId, { role: "user", text: question });
    try {
      const text = await api.askRun(runId, askId, question, history, analyze);
      put(runId, text.trim() ? { role: "assistant", text } : { role: "assistant", text: "Stopped.", error: true });
    } catch (e) {
      put(runId, { role: "assistant", text: errText(e), error: true });
    } finally {
      set((s) => ({ asking: { ...s.asking, [runId]: undefined } }));
    }
  };

  return {
    runId: null, turns: {}, asking: {},
    setRun: (runId) => set({ runId }),
    follow: (id) => { const now = get().runId; if (now !== id && !(now && get().asking[now])) set({ runId: id }); },
    ask: (runId, question) => send(runId, question.trim(), false),
    analyze: (runId) => {
      set({ runId });
      useApp.getState().openPanel("ask");
      void send(runId, ANALYZE, true);
    },
    stop: (runId) => { const a = get().asking[runId]; if (a) void api.stopAsk(a.askId); },
    clear: (runId) => set((s) => ({ turns: { ...s.turns, [runId]: [] } })),
  };
});
