// A chat seen as a job the agent does: its state in one word, how far its goal is, and what it came to. Facts only, worked out from what is stored. Pure, tested in tests/jobs.test.ts.
import type { ChatStatus, Experiment, Message, ResearchGoal } from "./api";
import { waitsForAnswer } from "./chatFacts.ts";
import { mainMetric } from "./runGroups.ts";
import { isSetting } from "./sweep.ts";

/** The states of a job, a run and a sub-agent; every screen uses the same words, colours and signs. */
export type JobState = "working" | "waiting" | "needs" | "paused" | "failed" | "done" | "idle";
export const JOB_WORD: Record<JobState, string> = {
  working: "Working", waiting: "Waiting for a run", needs: "Needs you", paused: "Paused", failed: "Stopped by an error", done: "New result", idle: "Ready",
};

/** What the agent wants to do, by tool. Every place that says why a chat needs the person reads this table. */
const WANTS: Record<string, string> = {
  launch_run: "start a run", continue_run: "continue a run", stop_run: "stop a run", run_shell: "run a command", write_file: "write a file", edit_file: "edit a file",
  restore_code: "restore earlier code", setup_python_env: "set up Python", hub_push: "upload to Hugging Face", get_dataset: "download a dataset", delegate: "ask a sub-agent",
};
/** Why a chat needs the person, to stand after "Needs you": "wants to start a run". "" when its status does not say. */
export function askReason(message: string | null | undefined): string {
  const m = (message ?? "").trim();
  const what = m.replace(/^waiting for (your (approval|answer)|you to (allow|approve))[:.]?\s*/i, "");
  if (!what || what === "a step of the agent") return "";
  // The core says a tool as its id or with spaces for the underscores.
  const known = WANTS[what.toLowerCase().replace(/ /g, "_")];
  if (known) return `wants to ${known}`;
  // Words of its own stay as they are; a tool's id never does.
  if (what === m && !/^[a-z0-9]+(_+[a-z0-9]+)+$/i.test(m)) return m;
  if (/^\w+$/.test(what)) return `wants to use ${what.replace(/_+/g, " ").trim()}`;
  const step = what.replace(/^(write|edit) file (?=\S)/, "$1 ");
  return /^(run|start|continue|write|edit)\b/.test(step) ? `wants to ${step}` : `wants to use ${step}`;
}

/** The one number that says how a run did: the goal's metric when the run reports it, else the most telling one. */
export function runResult(metrics: Record<string, number> | null | undefined, goalMetric?: string | null): [string, number] | null {
  const m = metrics ?? {};
  const k = mainMetric(m, goalMetric) ?? Object.keys(m).filter((x) => x !== "step" && !isSetting(x) && Number.isFinite(m[x])).sort()[0];
  return k ? [k, m[k]] : null;
}

/** `running`: a turn is in flight although no status arrived yet. `unseen`: it finished while nobody looked. */
export function jobState(s: ChatStatus | null | undefined, running = false, unseen = false): JobState {
  if (s?.state === "waiting_approval" || waitsForAnswer(s)) return "needs";
  if (s?.state === "thinking" || s?.state === "running_tools") return "working";
  if (s?.state === "waiting_run") return "waiting";
  if (running) return "working";
  if (s?.state === "paused") return "paused";
  if (s?.state === "error") return "failed";
  return unseen ? "done" : "idle";
}

export interface GoalProgress { start: number | null; best: number | null; target: number | null; /** 0 to 1; null while it cannot be known. */ part: number | null; reached: boolean }
const known = (n: number | null | undefined): n is number => typeof n === "number" && Number.isFinite(n);
const counts = (e: Experiment) => known(e.metric) && !e.doubt && (e.status === "keep" || e.status === "baseline");

/** From the starting point to the target. `target` in the unit the runs report. */
export function goalProgress(goal: ResearchGoal | null | undefined, experiments: Experiment[], target?: number | null): GoalProgress | null {
  if (!goal) return null;
  const up = goal.direction !== "min";
  const ok = experiments.filter(counts).sort((a, b) => a.createdAt - b.createdAt);
  const best = ok.length ? ok.map((e) => e.metric as number).reduce((a, b) => (up ? Math.max(a, b) : Math.min(a, b))) : null;
  const start = known(goal.baseline) ? goal.baseline : ok.find((e) => e.status === "baseline")?.metric ?? ok[0]?.metric ?? null;
  const to = target ?? goal.target ?? null;
  const reached = best != null && to != null && (up ? best >= to : best <= to);
  let part: number | null = null;
  if (reached) part = 1;
  else if (best != null && start != null && to != null && to !== start) part = Math.min(1, Math.max(0, (best - start) / (to - start)));
  return { start, best, target: to, part, reached };
}

export interface ResultPoint { id: string; name: string; value: number | null; best: number | null; kept: boolean; failed: boolean }
/** Every experiment in order, with the best value so far, for the results chart. */
export function resultLine(experiments: Experiment[], direction: "max" | "min" = "max"): ResultPoint[] {
  let best: number | null = null;
  return [...experiments].sort((a, b) => a.createdAt - b.createdAt).map((e) => {
    const value = known(e.metric) && !e.doubt ? e.metric : null;
    if (value != null && counts(e) && (best == null || (direction === "max" ? value > best : value < best))) best = value;
    return { id: e.id, name: e.change || e.hypothesis || "Experiment", value, best, kept: counts(e), failed: e.status === "crash" || value == null };
  });
}

const many = (n: number, one: string, more = `${one}s`) => `${n} ${n === 1 ? one : more}`;

export interface WorkSummary { /** Time the agent worked, without waiting for answers. */ ms: number; steps: number; runs: number; files: number; searches: number }
const SEARCHES = new Set(["search_papers", "web_search", "hf_search", "find_dataset", "get_paper", "fetch_url"]);
const EDITS = new Set(["write_file", "edit_file"]);
/** What the agent did in this chat, counted from its steps. */
export function workSummary(messages: Message[]): WorkSummary {
  const out: WorkSummary = { ms: 0, steps: 0, runs: 0, files: 0, searches: 0 };
  const files = new Set<string>();
  for (const m of messages) {
    if (m.role !== "assistant") continue;
    let from = Infinity, to = 0, waited = 0;
    for (const p of m.parts) {
      if (p.type !== "tool" || p.name === "update_plan") continue;
      out.steps++;
      if ((p.name === "launch_run" || p.name === "continue_run") && p.status === "done") out.runs++;
      if (SEARCHES.has(p.name)) out.searches++;
      if (EDITS.has(p.name) && p.status === "done") {
        try { const path = (JSON.parse(p.input) as { path?: string }).path; if (path) files.add(path.replace(/\\/g, "/").toLowerCase()); } catch { /* cut off input */ }
      }
      if (p.startedAt) { from = Math.min(from, p.startedAt); to = Math.max(to, p.endedAt ?? p.startedAt); }
      waited += p.waitedMs ?? 0;
    }
    if (to > from) out.ms += Math.max(0, to - from - waited);
  }
  out.files = files.size;
  return out;
}
export function summaryWords(s: WorkSummary): string[] {
  return [
    s.runs ? many(s.runs, "run") : null, s.files ? `${many(s.files, "file")} changed` : null, s.searches ? many(s.searches, "source lookup") : null,
    !s.runs && !s.files && !s.searches && s.steps ? many(s.steps, "step") : null,
  ].filter((x): x is string => !!x);
}
