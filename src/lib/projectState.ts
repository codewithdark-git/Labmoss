// What the Overview panel shows about the open project, kept current while the agent works.
import { useCallback, useEffect, useRef, useState } from "react";
import { api, errText, events, type GitInfo, type Memory, type ResearchOverview, type Run } from "./api";
import { isTerminalRun, useLive } from "./status";
import { isEdit } from "./steps";

/** Load `get` now, after `deps` change and whenever `subscribe` calls back. A failed reload keeps the last value. */
function useLoaded<T>(get: () => Promise<T>, deps: unknown[], subscribe?: (reload: () => void) => () => void) {
  const [value, setValue] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const reload = useCallback(async () => {
    const n = ++seq.current;
    try {
      const v = await get();
      if (n === seq.current) { setValue(v); setError(null); }
    } catch (e) {
      if (n === seq.current) setError(errText(e));
    }
  }, deps);
  useEffect(() => {
    setValue(null);
    setError(null);
    void reload();
    const off = subscribe?.(() => void reload());
    return () => { seq.current++; off?.(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reload]);
  return { value, error, reload };
}

const off = (p: Promise<() => void>) => () => { p.then((f) => f()).catch(() => { /* already gone */ }); };

/** Git state of the project, read again after edits, at the end of a turn and when the window gets focus. */
export function useGit(projectId: string) {
  return useLoaded<GitInfo>(() => api.gitInfo(projectId), [projectId], (reload) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const soon = () => { clearTimeout(timer); timer = setTimeout(reload, 700); };
    const seen = new Set<string>();
    const update = off(events.onChatUpdate((m) => {
      for (const p of m.parts) {
        if (p.type !== "tool" || p.status !== "done" || seen.has(p.id)) continue;
        seen.add(p.id);
        if (isEdit(p.name) || p.name === "run_shell") soon();
      }
    }));
    const done = off(events.onChatDone(soon));
    // A run writes files while it goes on and when it ends; an editor or a terminal does at any time.
    const run = off(events.onRunUpdate((r) => { if (r.projectId === projectId && isTerminalRun(r.status)) soon(); }));
    const poll = setInterval(() => { if (document.visibilityState === "visible" && document.hasFocus()) reload(); }, 20_000);
    window.addEventListener("focus", soon);
    return () => { clearTimeout(timer); clearInterval(poll); update(); done(); run(); window.removeEventListener("focus", soon); };
  });
}

export function useMemory(projectId: string) {
  return useLoaded<Memory[]>(() => api.listMemory(projectId), [projectId], (reload) =>
    off(events.onMemory((p) => { if (p === projectId) reload(); })));
}

/** Goal, results and next step; read again when a turn ends, since only the agent records results. */
export function useResearch(projectId: string) {
  return useLoaded<ResearchOverview>(() => api.researchOverview(projectId), [projectId], (reload) => off(events.onChatDone(reload)));
}

/** The project's runs, newest first. Read again when the number of active runs changes. */
export function useProjectRuns(projectId: string) {
  const active = useLive((s) => Object.keys(s.runs).sort().join());
  return useLoaded<Run[]>(() => api.listRuns(projectId), [projectId, active]);
}

/** "12s", "4m", "1h 20m". */
export function shortTime(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`;
}
