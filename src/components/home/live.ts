// The agent's jobs over all projects, for the home page and the sidebar.
import { useEffect, useMemo, useState } from "react";
import { api, events, type Project, type ResearchOverview } from "../../lib/api";
import { useChats } from "../../lib/chats";
import { jobState, type JobState } from "../../lib/jobs";
import { isTerminalRun, useLive } from "../../lib/status";
import { jobsOf, loneRuns, presence } from "./facts";

export function useJobs() {
  const chats = useLive((s) => s.chats);
  const byChat = useLive((s) => s.byChat);
  const unseen = useLive((s) => s.unseen);
  const live = useLive((s) => s.runs);
  const running = useChats((s) => s.running);
  return useMemo(() => {
    const jobs = jobsOf({ chats, byChat, unseen, running });
    const lone = loneRuns(jobs, byChat, live);
    return { jobs, lone, now: presence(jobs, lone) };
  }, [chats, byChat, unseen, live, running]);
}

// When each job came into its state. A status is renewed at every step, so its own time says only when the step began.
const since = new Map<string, { state: JobState; at: number }>();
const note = (byChat: ReturnType<typeof useLive.getState>["byChat"]) => {
  for (const s of Object.values(byChat)) {
    const state = jobState(s);
    if (since.get(s.chatId)?.state !== state) since.set(s.chatId, { state, at: s.updatedAt });
  }
};
note(useLive.getState().byChat);
useLive.subscribe((s, before) => { if (s.byChat !== before.byChat) note(s.byChat); });
export const inStateSince = (chatId: string) => since.get(chatId)?.at ?? null;

/** Goal and results of each project, read again when a turn or a run ends. */
export function useGoals(projects: Project[]): Record<string, ResearchOverview | undefined> {
  const [goals, setGoals] = useState<Record<string, ResearchOverview | undefined>>({});
  const ids = projects.map((p) => p.id).join();
  useEffect(() => {
    let alive = true, timer = 0;
    const load = () => {
      for (const id of ids.split(",").filter(Boolean)) {
        api.researchOverview(id).then((o) => { if (alive) setGoals((g) => ({ ...g, [id]: o })); }, () => { /* the row shows without its goal */ });
      }
    };
    const soon = () => { window.clearTimeout(timer); timer = window.setTimeout(load, 500); };
    load();
    const subs = [events.onChatDone(soon), events.onRunUpdate((r) => { if (isTerminalRun(r.status)) soon(); })];
    return () => { alive = false; window.clearTimeout(timer); for (const s of subs) s.then((f) => f()).catch(() => { /* already gone */ }); };
  }, [ids]);
  return goals;
}

const SEEN = "lf.home.seen";
const readSeen = () => {
  let at = 0;
  try { at = Number(localStorage.getItem(SEEN)); } catch { /* the default below */ }
  return at > 0 ? at : Date.now() - 86_400_000;
};
/** When the person last left the home page or hid the window; a day ago when that is not known. */
export function useLastLook(): number {
  const [at, setAt] = useState(readSeen);
  useEffect(() => {
    const leave = () => { try { localStorage.setItem(SEEN, String(Date.now())); } catch { /* then a day ago */ } };
    const change = () => { if (document.hidden) leave(); else setAt(readSeen()); };
    document.addEventListener("visibilitychange", change);
    window.addEventListener("pagehide", leave);
    return () => { document.removeEventListener("visibilitychange", change); window.removeEventListener("pagehide", leave); leave(); };
  }, []);
  return at;
}
