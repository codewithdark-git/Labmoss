// Live status shared by the whole UI: per-chat agent state (chat://status), unseen reports,
// the compute profile (compute://status) with a short history, the active-run list, live
// per-run resource samples (run://resources), the compute overview and recent notices.
// Started once from App via startLiveFeeds(); components read it with the hooks below.
import { useMemo } from "react";
import { create } from "zustand";
import {
  KAGGLE_ACCELERATORS, api, errText, events, type Chat, type ChatState, type ChatStatus, type ComputeOverview, type ComputeStatus,
  type Notice, type Project, type ResourceSample, type Run, type RunStatus,
} from "./api";
import { useApp } from "./store";
import { gone, useChats } from "./chats";
import { waitsForAnswer } from "./chatFacts";
import { runResult } from "./jobs";

export const HISTORY_LEN = 60;
export const TERMINAL_RUN: RunStatus[] = ["succeeded", "diverged", "failed", "cancelled", "lost"];
export const isTerminalRun = (s: RunStatus) => TERMINAL_RUN.includes(s);

/** The agent is actively doing something in this chat (a turn is in flight). */
export const isBusy = (s?: ChatState | null) => s === "thinking" || s === "running_tools" || s === "waiting_approval";
/** The same for a whole status: a chat paused only because nobody answered its question is still in its turn. */
export const isWorking = (s?: ChatStatus | null) => isBusy(s?.state) || waitsForAnswer(s);
/** Worth a dot in the nav: busy, parked on a run, or paused until the user continues. */
export const needsEye = (s?: ChatState | null) => isBusy(s) || s === "waiting_run" || s === "paused";

export interface ComputeSample { t: number; cpu: number; ram: number | null; gpus: (number | null)[] }

interface LiveStore {
  byChat: Record<string, ChatStatus>;
  /** Chats whose turn finished while the user was not looking at them. */
  unseen: Record<string, true>;
  compute: ComputeStatus | null;
  computeError: string | null;
  history: ComputeSample[];
  /** Non-terminal runs across all projects, keyed by id. */
  runs: Record<string, Run>;
  /** Live resource samples per run (last RESOURCE_LEN), from run://resources. */
  resources: Record<string, ResourceSample[]>;
  /** Bumped when the backend replaced a run's stored samples (empty run://resources event): re-fetch. */
  resourcesVersion: Record<string, number>;
  /** Every chat in every project, keyed by id (titles + project for dots and feeds). */
  chats: Record<string, Chat>;
  /** Whole-app compute picture; null until the first load. */
  overview: ComputeOverview | null;
  overviewError: string | null;
  /** Recent notices across all chats, newest first; null until the first load. */
  notices: Notice[] | null;
  noticesError: string | null;
  setStatus: (s: ChatStatus) => void;
  markSeen: (chatId: string) => void;
  markUnseen: (chatId: string) => void;
}

export const useLive = create<LiveStore>((set) => ({
  byChat: {},
  unseen: {},
  compute: null,
  computeError: null,
  history: [],
  runs: {},
  resources: {},
  resourcesVersion: {},
  chats: {},
  overview: null,
  overviewError: null,
  notices: null,
  noticesError: null,
  setStatus: (s) => set((st) => {
    const prev = st.byChat[s.chatId];
    if (prev && prev.updatedAt > s.updatedAt) return st; // stale (initial fetch raced an event)
    return { byChat: { ...st.byChat, [s.chatId]: s } };
  }),
  markSeen: (chatId) => set((st) => {
    if (!st.unseen[chatId]) return st;
    const unseen = { ...st.unseen };
    delete unseen[chatId];
    return { unseen };
  }),
  markUnseen: (chatId) => set((st) => (st.unseen[chatId] ? st : { unseen: { ...st.unseen, [chatId]: true } })),
}));

export const useChatStatus = (chatId?: string | null) => useLive((s) => (chatId ? s.byChat[chatId] : undefined));
export const useActiveRuns = () => useLive((s) => s.runs);
const NO_SAMPLES: ResourceSample[] = [];
/** Live resource samples of one run (empty until the first run://resources event). */
export const useRunSamples = (runId?: string | null) => useLive((s) => (runId ? s.resources[runId] ?? NO_SAMPLES : NO_SAMPLES));
/** Changes whenever a run's stored samples were replaced; use it as an effect dependency to re-fetch. */
export const useResourcesVersion = (runId?: string | null) => useLive((s) => (runId ? s.resourcesVersion[runId] ?? 0 : 0));

// ---------- plain-language labels shared by the sidebar, dashboard and rail ----------

export type ComputeKind = "cpu" | "kaggle-cpu" | "kaggle-gpu";
export const COMPUTE_LABEL: Record<ComputeKind, string> = { cpu: "CPU", "kaggle-cpu": "Kaggle CPU", "kaggle-gpu": "Kaggle GPU" };
export const COMPUTE_HINT: Record<ComputeKind, string> = {
  cpu: "Runs on this PC",
  "kaggle-cpu": "Runs on Kaggle without a GPU",
  "kaggle-gpu": "Runs on a Kaggle GPU",
};

/** The compute a project uses by default. */
export function projectCompute(p: Pick<Project, "defaultBackend" | "settings">): ComputeKind {
  if (p.defaultBackend === "kaggle") return p.settings?.kaggleGpu ? "kaggle-gpu" : "kaggle-cpu";
  return "cpu";
}

/** The compute a run used. */
export function runCompute(r: Pick<Run, "backend" | "gpu">): ComputeKind {
  if (r.backend === "kaggle") return r.gpu ? "kaggle-gpu" : "kaggle-cpu";
  return "cpu";
}

/** Human name for a Kaggle accelerator id ("NvidiaTeslaT4" -> "2 × T4"). */
export function acceleratorLabel(id?: string | null): string {
  if (!id) return "Kaggle GPU";
  const known = KAGGLE_ACCELERATORS.find((a) => a.id === id);
  if (known) return known.label.replace(/\s*\([^)]*\)\s*$/, "");
  if (/p100/i.test(id)) return "P100 (retired, ran on T4)";
  return id.replace(/^Nvidia(Tesla)?/, "").replace(/X(\d+)$/, " ×$1") || id;
}

export const RUN_STATUS_TEXT: Record<RunStatus, string> = {
  submitting: "Starting", waiting_user: "Needs you", queued: "Queued", running: "Running",
  succeeded: "Finished", diverged: "Diverged", failed: "Failed", cancelled: "Cancelled", lost: "Lost",
};

/** The name given at launch. A run's `note` is status text ("Finished on Kaggle"), never its name. */
export const runLabel = (r: { handle?: Record<string, unknown> }): string | undefined => {
  const l = r.handle?.label;
  return (typeof l === "string" && l.trim()) || undefined;
};
/** What a run is called in lists: its name, else its command. */
export const runName = (r: Pick<Run, "command"> & { handle?: Record<string, unknown> }) => runLabel(r) || r.command || "Run";

/** A run's most telling metric where no goal is known (runResult in jobs.ts is the rule). */
export const headlineMetric = (m?: Record<string, number> | null) => runResult(m);

/** Compact number for metrics: 4 significant digits, exponent for extremes. */
export function fmtMetric(v: number) {
  if (!Number.isFinite(v)) return String(v);
  const a = Math.abs(v);
  if (a !== 0 && (a >= 1e5 || a < 1e-3)) return v.toExponential(2);
  return Number(v.toPrecision(4)).toString();
}

/** The latest point of a run's live samples, collapsed across GPUs (mean util, summed power). */
export interface LivePoint { t: number; cpuPct?: number; ramMb?: number; gpuUtil?: number; gpuMemMb?: number; gpuMemTotalMb?: number; powerW?: number; gpus: number }
export function collapseSamples(samples: ResourceSample[]): LivePoint[] {
  const byT = new Map<number, ResourceSample[]>();
  for (const s of samples) {
    const a = byT.get(s.t);
    if (a) a.push(s); else byT.set(s.t, [s]);
  }
  const out: LivePoint[] = [];
  const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
  for (const [t, group] of [...byT.entries()].sort((a, b) => a[0] - b[0])) {
    const p: LivePoint = { t, gpus: 0 };
    const util = group.map((g) => g.gpuUtil).filter(num);
    const power = group.map((g) => g.powerW).filter(num);
    const mem = group.map((g) => g.gpuMemMb).filter(num);
    const memT = group.map((g) => g.gpuMemTotalMb).filter(num);
    const cpu = group.map((g) => g.cpuPct).filter(num);
    const ram = group.map((g) => g.ramMb).filter(num);
    p.gpus = group.filter((g) => g.gpuIndex != null || num(g.gpuUtil)).length;
    if (util.length) p.gpuUtil = util.reduce((a, b) => a + b, 0) / util.length;
    if (power.length) p.powerW = power.reduce((a, b) => a + b, 0);
    if (mem.length) p.gpuMemMb = mem.reduce((a, b) => a + b, 0);
    if (memT.length) p.gpuMemTotalMb = memT.reduce((a, b) => a + b, 0);
    if (cpu.length) p.cpuPct = Math.max(...cpu);
    if (ram.length) p.ramMb = Math.max(...ram);
    out.push(p);
  }
  return out;
}

// ---------- chat directory (titles + projects for notifications and the activity rail) ----------

const chatDir = new Map<string, Chat>();
let dirLoad: Promise<void> | null = null;
/** Deleted while a list that still has them may be on its way. */
const deleted = new Set<string>();

async function loadChatDir() {
  const projects = await api.listProjects().catch(() => useApp.getState().projects);
  const lists = await Promise.allSettled(projects.map((p) => api.listChats(p.id)));
  for (const r of lists) if (r.status === "fulfilled") for (const c of r.value) if (!deleted.has(c.id)) chatDir.set(c.id, c);
  useLive.setState({ chats: Object.fromEntries(chatDir) });
}

/** Re-read every project's chats (titles, update times) into the shared directory. */
export function refreshChatDir(): Promise<void> {
  if (!dirLoad) dirLoad = loadChatDir().finally(() => { dirLoad = null; });
  return dirLoad;
}

// A deleted chat is nothing to answer or to look at any more, on any page.
gone.add((id) => {
  deleted.add(id);
  chatDir.delete(id);
  useLive.setState((s) => {
    const byChat = { ...s.byChat };
    delete byChat[id];
    return { byChat, chats: Object.fromEntries(chatDir) };
  });
});

/** Look up a chat by id in any project (cached; refreshes once on a miss). */
export async function findChat(chatId: string, fresh = false): Promise<Chat | null> {
  if (!fresh && chatDir.has(chatId)) return chatDir.get(chatId)!;
  await refreshChatDir();
  return chatDir.get(chatId) ?? null;
}

/** Open a chat even if it belongs to another project. */
export async function openChatAnywhere(chatId: string) {
  const chat = await findChat(chatId);
  await enterProject(chat?.projectId);
  useApp.getState().openChat(chatId);
}

/** Open a run on the Runs page, switching project first when needed. */
export async function openRunAnywhere(run: Pick<Run, "id" | "projectId">) {
  await enterProject(run.projectId);
  useApp.getState().openRun(run.id);
}

/** Switch to a project, also one the list on screen does not have yet (made by an agent or a moment ago). */
async function enterProject(id: string | null | undefined) {
  if (!id || id === useApp.getState().projectId) return;
  if (!useApp.getState().projects.some((p) => p.id === id)) await useApp.getState().refreshProjects().catch(() => []);
  if (useApp.getState().projects.some((p) => p.id === id)) useApp.getState().selectProject(id);
}

// ---------- feeds ----------

function applyCompute(c: ComputeStatus) {
  useLive.setState((st) => {
    const sample: ComputeSample = {
      t: c.sampledAt || Date.now(),
      cpu: Number.isFinite(c.cpuPct) ? c.cpuPct : 0,
      ram: c.ramTotalMb > 0 ? (c.ramUsedMb / c.ramTotalMb) * 100 : null,
      gpus: (c.gpus ?? []).map((g) => (g.utilPct == null ? null : g.utilPct)),
    };
    const last = st.history[st.history.length - 1];
    const history = last && last.t === sample.t ? st.history : [...st.history, sample].slice(-HISTORY_LEN);
    const runs: Record<string, Run> = {};
    for (const r of c.activeRuns ?? []) if (!isTerminalRun(r.status)) runs[r.id] = r;
    return { compute: c, computeError: null, history, runs };
  });
}

function applyRun(r: Run) {
  useLive.setState((st) => {
    const has = !!st.runs[r.id];
    if (isTerminalRun(r.status)) {
      if (!has) return st;
      const runs = { ...st.runs };
      delete runs[r.id];
      return { runs };
    }
    return { runs: { ...st.runs, [r.id]: r } };
  });
}

export const RESOURCE_LEN = 60;

function applyResources(d: { runId: string; samples: ResourceSample[] }) {
  if (!d?.runId) return;
  if (!d.samples?.length) {
    // Empty payload = "reload this run": the backend replaced its stored samples (Kaggle's full
    // 5 s file arrived). Drop the coarse live buffer and bump the version so viewers re-fetch.
    useLive.setState((st) => {
      const resources = { ...st.resources };
      delete resources[d.runId];
      return { resources, resourcesVersion: { ...st.resourcesVersion, [d.runId]: (st.resourcesVersion[d.runId] ?? 0) + 1 } };
    });
    return;
  }
  useLive.setState((st) => {
    const prev = st.resources[d.runId] ?? [];
    const lastT = prev.length ? prev[prev.length - 1].t : -Infinity;
    // A Kaggle log replay re-sends old markers: keep only newer timestamps (same-t rows are other GPUs).
    const fresh = d.samples.filter((s) => s.t >= lastT && !prev.some((p) => p.t === s.t && p.gpuIndex === s.gpuIndex));
    if (!fresh.length) return st;
    const merged = [...prev, ...fresh].sort((a, b) => a.t - b.t);
    // Keep the last RESOURCE_LEN distinct timestamps (each may hold several GPU rows).
    const ts = [...new Set(merged.map((s) => s.t))];
    const cut = ts.length > RESOURCE_LEN ? ts[ts.length - RESOURCE_LEN] : -Infinity;
    const resources = { ...st.resources, [d.runId]: merged.filter((s) => s.t >= cut) };
    // Drop buffers of runs that are no longer active (keeps memory bounded over long sessions).
    for (const id of Object.keys(resources)) if (id !== d.runId && !st.runs[id]) delete resources[id];
    return { resources };
  });
}

// ---------- which compute is actually in use ----------

/**
 * Whether Kaggle is actually used (not merely connected), and whether its GPU is. The backend
 * includes `overview.kaggle` whenever credentials exist, so the UI decides from real usage:
 * active or past Kaggle runs, time this week, or a project set to run on Kaggle.
 */
export function useKaggleUse(): { used: boolean; gpu: boolean } {
  const k = useLive((s) => s.overview?.kaggle);
  const live = useLive((s) => s.runs);
  const projects = useApp((s) => s.projects);
  return useMemo(() => {
    const liveK = Object.values(live).filter((r) => r.backend === "kaggle");
    const projK = projects.filter((p) => p.defaultBackend === "kaggle");
    const used = !!k && (k.activeRuns > 0 || k.recent.length > 0 || k.gpuSecondsWeek + k.cpuSecondsWeek > 0)
      || liveK.length > 0 || projK.length > 0;
    const gpu = used && (
      (k?.gpuSecondsWeek ?? 0) > 0 || !!k?.recent.some((r) => r.gpu) || liveK.some((r) => r.gpu) || projK.some((p) => !!p.settings?.kaggleGpu)
    );
    return { used, gpu };
  }, [k, live, projects]);
}

// ---------- overview + notices (shared by the dashboard and the rail) ----------

let overviewLoad: Promise<void> | null = null;
/** Re-read the compute overview. Keeps the previous value while loading (no flashing). */
export function refreshOverview(): Promise<void> {
  if (!overviewLoad) {
    overviewLoad = api.computeOverview()
      .then((overview) => useLive.setState({ overview, overviewError: null }))
      .catch((e) => useLive.setState({ overviewError: `Could not read compute usage: ${errText(e)}` }))
      .finally(() => { overviewLoad = null; });
  }
  return overviewLoad;
}

let noticesLoad: Promise<void> | null = null;
export function refreshNotices(): Promise<void> {
  if (!noticesLoad) {
    noticesLoad = api.listNotices()
      .then((list) => useLive.setState({ notices: list.slice().sort((a, b) => b.createdAt - a.createdAt).slice(0, 30), noticesError: null }))
      .catch((e) => useLive.setState((st) => ({ notices: st.notices ?? [], noticesError: `Could not load notices: ${errText(e)}` })))
      .finally(() => { noticesLoad = null; });
  }
  return noticesLoad;
}

const pstr = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);

/** Plain-language summary of a notice for feeds. */
export function noticeSummary(n: Notice): { tone: "good" | "bad" | "warn" | "neutral"; title: string; detail: string } {
  const p = n.payload ?? {};
  const what = pstr(p.note) ?? pstr(p.command) ?? "";
  switch (n.kind) {
    case "terminal": {
      const status = pstr(p.status) ?? "finished";
      const tone = status === "succeeded" ? "good" : status === "failed" || status === "lost" || status === "diverged" ? "bad" : "neutral";
      const label = RUN_STATUS_TEXT[status as RunStatus] ?? status;
      return { tone, title: `Run ${label.toLowerCase()}`, detail: what };
    }
    case "attention":
      return { tone: "warn", title: "Run needs attention", detail: pstr(p.message) ?? pstr(p.detail) ?? what };
    case "recovered":
      return { tone: "good", title: "Run reachable again", detail: what };
    case "started":
      return { tone: "good", title: "Run started", detail: pstr(p.message) ?? what };
    case "shell_done":
      return { tone: "neutral", title: "Background command finished", detail: pstr(p.command) ?? "" };
    default:
      return { tone: "neutral", title: String(n.kind), detail: what };
  }
}

/** Subscribe to every live feed. Returns a cleanup function (safe under StrictMode double-mount). */
export function startLiveFeeds(): () => void {
  let alive = true;
  let lastCompute = 0;
  const unsubs: Promise<() => void>[] = [];

  unsubs.push(events.onChatStatus((s) => useLive.getState().setStatus(s)));
  unsubs.push(events.onChatDone((d) => {
    // Here and not only on the chat page: a turn can end before that page is open, or after it was left.
    useChats.getState().setRunning(d.chatId, false);
    const { view, chatId } = useApp.getState();
    const looking = view === "chat" && chatId === d.chatId && document.hasFocus();
    if (!looking) useLive.getState().markUnseen(d.chatId);
    findChat(d.chatId, true).catch(() => { /* directory refresh is best effort */ });
  }));
  unsubs.push(events.onComputeStatus((c) => { lastCompute = Date.now(); applyCompute(c); }));
  unsubs.push(events.onRunUpdate(applyRun));
  unsubs.push(events.onRunResources(applyResources));
  // Usage totals change when a run starts or ends; coalesce bursts of updates.
  let ovTimer = 0;
  unsubs.push(events.onRunUpdate(() => {
    window.clearTimeout(ovTimer);
    ovTimer = window.setTimeout(() => { if (alive) void refreshOverview(); }, 1200);
  }));
  unsubs.push(events.onNotice(() => { void refreshNotices(); }));
  unsubs.push(events.onChatDone(() => { void refreshNotices(); })); // delivery state changes when a notice turn ends
  unsubs.push(events.onChatStatus((s) => { if (!chatDir.has(s.chatId)) void refreshChatDir(); }));
  void refreshOverview();
  void refreshNotices();
  void refreshChatDir();
  const ovPoll = window.setInterval(() => { void refreshOverview(); }, 30_000);

  api.chatStatuses()
    .then((list) => { if (alive) for (const s of list) useLive.getState().setStatus(s); })
    .catch(() => { /* older backend: statuses arrive with the next event */ });

  // Seed active runs from the run list so the rail is right before the first compute sample.
  api.listRuns()
    .then((runs) => {
      if (!alive || lastCompute) return;
      const active: Record<string, Run> = {};
      for (const r of runs) if (!isTerminalRun(r.status)) active[r.id] = r;
      useLive.setState({ runs: active });
    })
    .catch(() => { /* shown as empty */ });

  const poll = async () => {
    try {
      const c = await api.getComputeStatus();
      if (alive && Date.now() - lastCompute > 4000) applyCompute(c);
    } catch (e) {
      if (alive) useLive.setState({ computeError: `Could not read the compute profile: ${errText(e)}` });
    }
  };
  poll();
  // Fallback when the sampler is not broadcasting (it normally emits every ~2 s).
  const timer = window.setInterval(() => { if (Date.now() - lastCompute > 6000) poll(); }, 5000);

  return () => {
    alive = false;
    window.clearInterval(timer);
    window.clearInterval(ovPoll);
    window.clearTimeout(ovTimer);
    for (const u of unsubs) u.then((f) => f()).catch(() => { /* already gone */ });
  };
}
