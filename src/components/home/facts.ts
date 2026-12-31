// What the home page and the sidebar say about the agent's jobs. Facts only. Pure, tested in tests/home.test.ts.
import type { Chat, ChatStatus, Notice, ResearchGoal, ResearchOverview, Run } from "../../lib/api";
import { jobState, runResult, type JobState } from "../../lib/jobs.ts";
import { waitedRun } from "../../lib/chatFacts.ts";

const DAY = 86_400_000;

export interface Job { chat: Chat; state: JobState }
interface LiveChats { chats: Record<string, Chat>; byChat: Record<string, ChatStatus>; running: ReadonlySet<string>; unseen: Record<string, true> }

const RANK: Record<JobState, number> = { needs: 0, working: 1, waiting: 2, failed: 3, paused: 3, done: 3, idle: 3 };
const stateOf = (l: Omit<LiveChats, "chats">, id: string) => jobState(l.byChat[id], l.running.has(id), !!l.unseen[id]);

/** Every job, what needs the person first, then what is going on, then the newest. */
export function jobsOf(l: LiveChats): Job[] {
  return sortJobs(Object.values(l.chats), l);
}
export function sortJobs(chats: Chat[], l: Omit<LiveChats, "chats">): Job[] {
  return chats.map((chat) => ({ chat, state: stateOf(l, chat.id) }))
    .sort((a, b) => RANK[a.state] - RANK[b.state] || b.chat.updatedAt - a.chat.updatedAt);
}

export interface Presence { state: "needs" | "working" | "idle"; text: string; detail: string; /** What a click opens. */ chatId: string | null; runId: string | null }
const many = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
/** The agent as a whole, over all projects. `lone`: live runs that belong to no job at work. */
export function presence(jobs: Job[], lone: Pick<Run, "id">[]): Presence {
  const needs = jobs.filter((j) => j.state === "needs");
  const busy = jobs.filter((j) => j.state === "working" || j.state === "waiting");
  const runs = lone.length ? `${many(lone.length, "run")} going` : "";
  const working = busy.length ? `Working on ${many(busy.length, "job")}` : "";
  const runId = lone[0]?.id ?? null;
  if (needs.length) return { state: "needs", text: needs.length === 1 ? "1 job needs you" : `${needs.length} jobs need you`, detail: working || runs, chatId: needs[0].chat.id, runId: null };
  if (busy.length) return { state: "working", text: working, detail: runs, chatId: busy[0].chat.id, runId: null };
  if (lone.length) return { state: "working", text: runs, detail: "", chatId: null, runId };
  return { state: "idle", text: "", detail: "", chatId: null, runId: null };
}

/** The live runs of a job: those it started, and the one its status says it waits for. */
export function runsOfJob(chatId: string, status: ChatStatus | undefined, live: Record<string, Run>): Run[] {
  const waits = waitedRun(status);
  return Object.values(live).filter((r) => r.chatId === chatId || r.id === waits)
    .sort((a, b) => Number(b.id === waits) - Number(a.id === waits) || b.createdAt - a.createdAt);
}
/** Live runs that no job at work shows. */
export function loneRuns(jobs: Job[], byChat: Record<string, ChatStatus>, live: Record<string, Run>): Run[] {
  const shown = new Set(jobs.filter((j) => j.state === "working" || j.state === "waiting").flatMap((j) => runsOfJob(j.chat.id, byChat[j.chat.id], live).map((r) => r.id)));
  return Object.values(live).filter((r) => !shown.has(r.id)).sort((a, b) => b.createdAt - a.createdAt);
}

/** Midnight at the start of yesterday, in local time. */
export function yesterday(now: number): number {
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - 1).getTime();
}
/** The calendar day of a moment, not how many hours ago it was. */
export function dayOf(at: number, now: number): "today" | "yesterday" | "earlier" {
  return at >= new Date(now).setHours(0, 0, 0, 0) ? "today" : at >= yesterday(now) ? "yesterday" : "earlier";
}

export interface DoneItem {
  id: string; kind: "answer" | "run" | "command"; tone: "good" | "bad" | "neutral"; title: string; projectId: string | null;
  chatId?: string; runId?: string; /** The number that matters most, with its name. */ metric?: [string, number]; best?: boolean; note?: string; at: number;
}
const RUN_TONE: Record<string, DoneItem["tone"]> = { succeeded: "good", failed: "bad", diverged: "bad", lost: "bad", cancelled: "neutral" };
const RUN_WORD: Record<string, string> = { succeeded: "Finished", failed: "Failed", diverged: "Diverged", lost: "Connection lost", cancelled: "Stopped" };

/** New answers and ended runs since `since`, newest first. `skip`: ids of runs that "Needs you" lists. */
export function finishedLately(input: {
  jobs: Job[]; byChat: Record<string, ChatStatus>; runs: Run[]; live: Record<string, Run>; notices: Notice[]; skip: ReadonlySet<string>; since: number;
  goals: Record<string, ResearchOverview | undefined>; nameOf: (r: Run) => string;
}): DoneItem[] {
  const { jobs, byChat, runs, live, notices, skip, since, goals, nameOf } = input;
  const out: DoneItem[] = [];
  const chats = new Map(jobs.map((j) => [j.chat.id, j.chat]));
  for (const { chat, state } of jobs) {
    // A new answer stays until it is read, however old it is.
    if (state === "done") out.push({ id: `chat:${chat.id}`, kind: "answer", tone: "good", title: chat.title || "New chat", projectId: chat.projectId, chatId: chat.id, note: "New result", at: byChat[chat.id]?.updatedAt ?? chat.updatedAt });
  }
  for (const r of runs) {
    if (!RUN_TONE[r.status] || live[r.id] || skip.has(r.id) || (r.endedAt ?? 0) < since) continue;
    const o = goals[r.projectId];
    const metric = r.status === "succeeded" ? runResult(r.metrics, o?.goal?.metric) : null;
    const best = !!o?.bestId && o.experiments.some((e) => e.id === o.bestId && e.runId === r.id);
    const health = r.facts?.health;
    out.push({
      id: `run:${r.id}`, kind: "run", tone: RUN_TONE[r.status], title: nameOf(r), projectId: r.projectId, runId: r.id, best, at: r.endedAt as number,
      metric: metric ?? undefined, note: metric ? undefined : health && health.level === "bad" ? health.text : RUN_WORD[r.status],
    });
  }
  for (const n of notices) {
    if (n.kind !== "shell_done" || n.createdAt < since) continue;
    const command = typeof n.payload?.command === "string" ? n.payload.command.trim() : "";
    out.push({ id: `notice:${n.id}`, kind: "command", tone: "neutral", title: command || "Background command", projectId: chats.get(n.chatId)?.projectId ?? null, chatId: n.chatId, note: "Command ended", at: n.createdAt });
  }
  return out.sort((a, b) => b.at - a.at);
}

/** Runs that ended in the last seven days: "12 runs finished, 2 failed this week". Null when there were none. */
export function weekText(runs: Run[], now: number): string | null {
  const week = runs.filter((r) => (r.endedAt ?? 0) > now - 7 * DAY);
  const ok = week.filter((r) => r.status === "succeeded").length;
  const bad = week.filter((r) => r.status === "failed" || r.status === "diverged" || r.status === "lost").length;
  if (!ok && !bad) return null;
  return `${[ok ? `${many(ok, "run")} finished` : null, bad ? (ok ? `${bad} failed` : `${many(bad, "run")} failed`) : null].filter(Boolean).join(", ")} this week`;
}

export type StarterId = "improve" | "paper" | "dataset" | "explain";
/** An editable first prompt. What the person must fill in stands in [brackets]. */
export function starterPrompt(id: StarterId, goal: ResearchGoal | null | undefined, lastRun: string | null): string {
  if (id === "improve") {
    const to = goal?.target != null ? String(goal.target) : "[target]";
    return `Improve ${goal?.metric || "[metric]"} to ${to}. Measure where we are first, then try one change at a time and keep only what helps.`;
  }
  if (id === "paper") return "Reproduce the main result of [paper title or arXiv link]. Start small, compare with the reported numbers, and tell me what differs.";
  if (id === "dataset") return "Find a dataset for [task]. Compare the best three by size, licence and quality, and recommend one.";
  return `Explain my last run${lastRun ? ` (${lastRun})` : ""}: what it did, whether I can trust the result, and what to try next.`;
}
/** Where the first [blank] is, brackets included; the end of the text when there is none. */
export function blankAt(text: string): [number, number] {
  const m = /\[[^\]]+\]/.exec(text);
  return m ? [m.index, m.index + m[0].length] : [text.length, text.length];
}
