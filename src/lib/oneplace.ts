// One fact, one place: which part of the window says what goes on, so that nothing is said twice.
// - The open chat's state, step, time and goal: its job header. The steps themselves: the transcript.
// - A live run: the card in its chat, the Runs page or the home card. The Work panel has only the others.
// - Other chats of the project: their sidebar row. Work that no row in view shows: the line at the sidebar's foot.
// - On home: "Needs you" and "On it now".
// Pure, tested in tests/oneplace.test.ts.
import type { Chat, ChatStatus, Message, ResearchOverview, Run } from "./api";
import { waitedRun } from "./chatFacts.ts";
import { JOB_WORD, askReason, goalProgress, type GoalProgress, type JobState } from "./jobs.ts";
import { launchedRun } from "./steps.ts";

/** Below this width the side panel is a drawer over the page. The same number as the max-[1199px] classes of RightPanel. */
export const DRAWER_QUERY = "(max-width: 1199px)";

const DOING: Record<string, string> = {
  run_shell: "Running a command", read_file: "Reading a file", write_file: "Writing a file", edit_file: "Editing a file", launch_run: "Starting a run", continue_run: "Continuing a run",
};
const toolOf = (message: string) => /^Running ([a-z][a-z0-9]*(?:_[a-z0-9]+)*)$/.exec(message)?.[1];

/** The step in plain words: no tool names and no run ids. */
export function stepText(s: ChatStatus | undefined, state: JobState, nameOf: (runId: string) => string | null): string {
  const m = (s?.message ?? "").trim();
  if (state === "waiting") {
    const id = waitedRun(s);
    const name = id && nameOf(id);
    return name ? `Waiting for ${name}` : "Waiting for a run to finish";
  }
  if (state === "needs") return askReason(m) || "Waiting for your answer";
  const tool = toolOf(m);
  if (tool) return DOING[tool] ?? (tool.includes("_") ? `Using ${tool.replace(/_/g, " ")}` : m);
  return m || "Thinking";
}

/** What stands beside the state in the job header. The state's own word is there already, so it is not said again. */
export function headerText(s: ChatStatus | undefined, state: JobState, step: string | null, facts: string[], nameOf: (runId: string) => string | null): string {
  const m = (s?.message ?? "").trim();
  if (state === "working") return step && (!m || m === "Thinking" || toolOf(m)) ? step : stepText(s, state, nameOf);
  if (state === "waiting") { const id = waitedRun(s); return (id && nameOf(id)) || ""; }
  if (state === "needs") return askReason(m) || "Answer below and I go on";
  // Why it is paused or failed stands in the transcript, next to the button that goes on.
  return facts.join(" · ");
}

/** The goal as the header of this chat shows it. Null when the chat has no part in it or nothing is measured yet. */
export function chatGoal(chat: Pick<Chat, "id" | "autoresearch"> | null | undefined, r: ResearchOverview | null | undefined): GoalProgress | null {
  if (!chat || !r || !(chat.autoresearch || r.experiments.some((e) => e.chatId === chat.id))) return null;
  const p = goalProgress(r.goal, r.experiments, r.target);
  return p?.best != null ? p : null;
}

/** How much of the results the Work panel shows: everything, everything but the goal's numbers, or nothing. */
export function panelResults(view: string, inHeader: boolean): "all" | "chart" | "none" {
  if (view === "research") return "none";
  return view === "chat" && inHeader ? "chart" : "all";
}

/** The runs that have their card in this transcript. */
export function cardedRuns(messages: Message[]): Set<string> {
  const out = new Set<string>();
  for (const m of messages) for (const p of m.parts) {
    const id = p.type === "tool" ? launchedRun(p) : null;
    if (id) out.add(id);
  }
  return out;
}

/** The live runs the Work panel lists: those the page beside it does not show. */
export function panelRuns<R extends Pick<Run, "id" | "projectId">>(runs: R[], at: { view: string; projectId: string | null; carded: ReadonlySet<string> }): R[] {
  if (at.view === "dashboard") return [];
  if (at.view === "runs") return runs.filter((r) => r.projectId !== at.projectId);
  if (at.view === "chat") return runs.filter((r) => !at.carded.has(r.id));
  return runs;
}

export interface ChatGroup<J> { label: "Needs you" | "Working" | "Today" | "Earlier"; jobs: J[] }
/** The sidebar's chats: what needs the person, what is worked on, then the rest by time. Only groups with chats. */
export function chatGroups<J extends { chat: Pick<Chat, "updatedAt">; state: JobState }>(jobs: J[], now: number): ChatGroup<J>[] {
  const today = new Date(now).setHours(0, 0, 0, 0);
  const of = (j: J): ChatGroup<J>["label"] => j.state === "needs" ? "Needs you" : j.state === "working" || j.state === "waiting" ? "Working" : j.chat.updatedAt >= today ? "Today" : "Earlier";
  return (["Needs you", "Working", "Today", "Earlier"] as const)
    .map((label) => ({ label, jobs: jobs.filter((j) => of(j) === label).sort((a, b) => b.chat.updatedAt - a.chat.updatedAt) }))
    .filter((g) => g.jobs.length > 0);
}

interface Work { chat: Pick<Chat, "id" | "projectId" | "title">; state: JobState }
export interface InView {
  view: string;
  /** The project the sidebar shows; null when it lists all projects. */
  projectId: string | null;
  /** The chat on screen. */
  chatId: string | null;
  /** Ids of the rows in view: chats in a project, else projects. Null while the list loads. */
  rows: ReadonlySet<string> | null;
}
/** The work that neither the page nor a sidebar row in view shows. */
export function hiddenWork<J extends Work, R extends Pick<Run, "id" | "projectId">>(jobs: J[], lone: R[], at: InView): { jobs: J[]; lone: R[] } {
  if (at.view === "dashboard") return { jobs: [], lone: [] };
  const out = (id: string) => at.rows != null && !at.rows.has(id);
  const here = (projectId: string) => projectId === at.projectId;
  return {
    jobs: jobs.filter((j) => (j.state === "needs" || j.state === "working" || j.state === "waiting") && j.chat.id !== at.chatId
      && (at.projectId == null ? out(j.chat.projectId) : !here(j.chat.projectId) || out(j.chat.id))),
    // The count beside "Runs" is always in view.
    lone: lone.filter((r) => (at.projectId == null ? out(r.projectId) : !here(r.projectId))),
  };
}

const many = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
export interface FootLine { state: JobState; text: string; detail: string; chatId: string | null; runId: string | null }
/** The line at the sidebar's foot. One job is named; more are counted. */
export function footLine(h: { jobs: Work[]; lone: Pick<Run, "id" | "projectId">[] }, projectName: (id: string) => string | undefined): FootLine | null {
  const { jobs, lone } = h;
  const runs = lone.length ? `${many(lone.length, "run")} going` : "";
  // The jobs come in order of urgency.
  const first = jobs[0];
  if (!first) return lone[0] ? { state: "waiting", text: runs, detail: lone.length === 1 ? projectName(lone[0].projectId) ?? "" : "", chatId: null, runId: lone[0].id } : null;
  if (jobs.length === 1) return { state: first.state, text: first.chat.title || "New chat", detail: [JOB_WORD[first.state], projectName(first.chat.projectId)].filter(Boolean).join(" · "), chatId: first.chat.id, runId: null };
  const needs = jobs.filter((j) => j.state === "needs").length;
  const busy = jobs.length - needs;
  const working = busy ? `Working on ${many(busy, "job")}` : "";
  return needs
    ? { state: "needs", text: needs === 1 ? "1 job needs you" : `${needs} jobs need you`, detail: working || runs, chatId: first.chat.id, runId: null }
    : { state: first.state, text: working, detail: runs, chatId: first.chat.id, runId: null };
}
