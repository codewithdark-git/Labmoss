// How the moss character feels, worked out only from facts: a run's own numbers, or the results of a job.
// Its stalks go the way the numbers go; how they stand and their colour say whether that is good.
// Pure, tested in tests/mood.test.ts.
import type { Experiment, Run } from "./api";
import type { JobState } from "./jobs";

export type Mood =
  /** Ready, nothing to report. */ | "rest"
  /** At work: the stalks grow in turn. */ | "grow"
  /** Numbers go up, and that is good. */ | "up"
  /** Numbers go down, and that is good (a loss that falls). */ | "down"
  /** No progress: all stalks are level. */ | "flat"
  /** Getting worse: the stalks slope down and lean over. */ | "worse"
  /** Failed: the heads hang. */ | "upset"
  /** Something finished well. */ | "cheer"
  /** One stalk waves: it needs you. */ | "ask"
  /** Paused or stopped. */ | "sleep";

export const MOOD_WORD: Record<Mood, string> = {
  rest: "Ready", grow: "Working", up: "Improving", down: "Falling, as it should", flat: "Not improving", worse: "Getting worse",
  upset: "Failed", cheer: "Done", ask: "Needs you", sleep: "Paused",
};

const OF_STATE: Record<JobState, Mood> = { working: "grow", waiting: "rest", needs: "ask", paused: "sleep", failed: "upset", done: "cheer", idle: "rest" };
export const stateMood = (s: JobState): Mood => OF_STATE[s];

/** The words are those of `line` in src-tauri/src/health.rs. */
export function runMood(run: Pick<Run, "status" | "facts">): Mood {
  if (run.status === "failed" || run.status === "diverged" || run.status === "lost") return "upset";
  if (run.status === "cancelled") return "sleep";
  if (run.status === "queued") return "rest";
  const h = run.facts?.health;
  const live = run.status !== "succeeded";
  if (!h || !run.facts?.points) return live ? "grow" : "cheer";
  if (h.level === "bad") return "upset";
  if (/level(l)?ed|flat|plateau|not (moving|learning|improving|changing)|stuck|same (score|value)|every time/i.test(h.text)) return "flat";
  if (h.level === "warn") return "worse";
  if (/falling|fell/i.test(h.text)) return "down";
  return live ? "up" : "cheer";
}

/** How the results of a job go: the last one against the best before it. Null without a result. */
export function resultsMood(experiments: Experiment[], direction: "max" | "min" = "max"): Mood | null {
  const xs = [...experiments].sort((a, b) => a.createdAt - b.createdAt);
  const last = xs[xs.length - 1];
  if (!last) return null;
  if (last.status === "crash") return "upset";
  const value = (e: Experiment) => (typeof e.metric === "number" && Number.isFinite(e.metric) && !e.doubt ? e.metric : null);
  const now = value(last);
  if (now == null) return null;
  const before = xs.slice(0, -1).map(value).filter((v): v is number => v != null);
  if (!before.length) return "rest";
  const best = direction === "max" ? Math.max(...before) : Math.min(...before);
  const gain = direction === "max" ? now - best : best - now;
  // Less than half a percent of the value is not a difference worth a mood.
  if (Math.abs(gain) <= Math.abs(best) * 0.002) return "flat";
  return gain > 0 ? (direction === "max" ? "up" : "down") : "worse";
}
