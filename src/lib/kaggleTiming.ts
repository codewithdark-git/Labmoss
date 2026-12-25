// Kaggle queue-time instrumentation recorded by the backend in run.handle.timing.
import type { Run } from "./api";
import { isTerminalRun } from "./status";

export interface KaggleTiming {
  /** Time from push to the run starting on Kaggle (final once it started). */
  queueMs: number | null;
  /** Still waiting in Kaggle's queue. */
  waiting: boolean;
  checks: number;
  failures: number;
  lastError: string | null;
  /** When Kaggle was last asked. */
  checkedAt: number | null;
  /** How the start was seen: the runner's receipt, Kaggle's status, or the live log. */
  startSource: "receipt" | "status" | "log" | null;
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

export function kaggleTiming(run: Run, now: number): KaggleTiming | null {
  if (run.backend !== "kaggle") return null;
  const t = run.handle?.timing as Record<string, unknown> | undefined;
  const pushed = num(t?.pushedAt);
  if (!t || pushed == null) return null;
  const onKaggle = num(t.startedOnKaggleAt);
  const running = num(t.runningAt);
  const start = onKaggle ?? running;
  const terminal = ["succeeded", "diverged", "failed", "cancelled", "lost"].includes(run.status);
  const waiting = start == null && !terminal;
  const queueMs = num(t.queueMs) ?? (start != null ? start - pushed : waiting ? now - pushed : null);
  const polls = num(t.polls) ?? 0;
  const failures = num(t.pollFailures) ?? 0;
  const src = onKaggle != null ? "receipt" : t.runningSource === "log" || t.runningSource === "status" ? t.runningSource : null;
  return {
    queueMs: queueMs != null && queueMs >= 0 ? queueMs : null,
    waiting,
    checks: polls + failures,
    failures,
    lastError: typeof t.lastPollError === "string" ? t.lastPollError : null,
    checkedAt: num(t.lastPollAt),
    startSource: src as KaggleTiming["startSource"],
  };
}

export function shortDuration(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

/** Asked to stop, and still saving its files on Kaggle. Stop now ends it at once, without them. */
export const isStopping = (run: Run) => !isTerminalRun(run.status) && typeof run.handle?.stoppingAt === "number";
/** Ended on Kaggle, but its files have not arrived here. */
export const filesMissing = (run: Run) => isTerminalRun(run.status) && Array.isArray(run.handle?.filesOnKaggle);
