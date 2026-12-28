// One project on the home screen, as a list row.
import type { CSSProperties } from "react";
import { projectColor } from "../lib/theme";
import type { Project, ProjectUsage, Run } from "../lib/api";
import {
  COMPUTE_HINT, fmtMetric, headlineMetric, isTerminalRun, projectCompute, runName, RUN_STATUS_TEXT,
} from "../lib/status";
import { Dot, RelTime, Skeleton, Status, formatClock, formatHours, type StatusTone } from "./ui";

// The one relative-time rule lives in ui.tsx; re-exported for old imports.
export { shortAgo } from "./ui";

/** Last two segments of a folder path: "...\\research\\nanogpt". */
export function shortPath(p: string) {
  const parts = p.split(/[\\/]+/).filter(Boolean);
  return parts.length <= 2 ? p : `…\\${parts.slice(-2).join("\\")}`;
}

const RESULT_TONE: Record<string, StatusTone> = {
  succeeded: "good", diverged: "bad", failed: "bad", lost: "bad", cancelled: "neutral",
};

export interface ProjectCardData {
  project: Project;
  usage?: ProjectUsage;
  activeRuns: Run[];
  latestRun?: Run;
  lastActivity?: number | null;
  needsApproval: number;
  unseen: number;
  /** The chat to open on click: the first one waiting for approval, else one with a new report. */
  attentionChatId?: string | null;
}

/** What the project is doing, as a dot and a word: approval first, then live runs, then the last result. */
function ProjectState({ d, now, loading }: { d: ProjectCardData; now: number; loading?: boolean }) {
  const { activeRuns, latestRun, needsApproval } = d;
  if (needsApproval > 0) {
    return <Status tone="warn">{needsApproval === 1 ? "Needs approval" : `${needsApproval} chats need approval`}</Status>;
  }
  if (activeRuns.length) {
    const r = activeRuns[0];
    const word = activeRuns.length > 1
      ? `${activeRuns.length} runs active`
      : r.status === "running" ? "Running" : RUN_STATUS_TEXT[r.status];
    return (
      <Status
        tone="live"
        pulse
        title={activeRuns.map(runName).join("\n")}
        detail={activeRuns.length === 1 && r.status === "running"
          ? <span className="tabular">{formatClock(now - (r.startedAt ?? r.createdAt))}</span>
          : undefined}
      >
        {word}
      </Status>
    );
  }
  if (latestRun && isTerminalRun(latestRun.status)) {
    const metric = headlineMetric(latestRun.metrics);
    return (
      <Status
        tone={RESULT_TONE[latestRun.status] ?? "neutral"}
        title={runName(latestRun)}
        detail={metric
          ? <span className="tabular">{metric[0]} <span className="text-fg-muted">{fmtMetric(metric[1])}</span></span>
          : undefined}
      >
        {RUN_STATUS_TEXT[latestRun.status]}
      </Status>
    );
  }
  if (loading) return <Skeleton className="h-3 w-24" />;
  return <span className="text-xs text-fg-subtle">No runs yet</span>;
}

export default function ProjectCard({
  d, now, onOpen, loading,
}: { d: ProjectCardData; now: number; onOpen: () => void; loading?: boolean }) {
  const { project, usage, lastActivity, needsApproval, unseen } = d;
  const kind = projectCompute(project);
  const week = usage
    ? [
        { label: "This PC", s: usage.localSecondsWeek },
        { label: "Kaggle CPU", s: usage.kaggleCpuSecondsWeek },
        { label: "Kaggle GPU", s: usage.kaggleGpuSecondsWeek },
      ].filter((x) => x.s > 0).map((x) => `${x.label} ${formatHours(x.s)}`)
    : [];
  const tip = [project.path, COMPUTE_HINT[kind], week.length ? `This week: ${week.join(", ")}` : null].filter(Boolean).join("\n");
  const reports = unseen === 1 ? "New report" : `${unseen} new reports`;

  return (
    <button
      type="button"
      onClick={onOpen}
      title={tip}
      className="lf-row grid min-h-11 w-full grid-cols-[2rem_minmax(0,1fr)_minmax(0,200px)_2.5rem] items-center gap-4 rounded-lg px-3 py-1.5 text-left hover:bg-surface-2 focus:outline-none focus-visible:bg-surface-2 focus-visible:ring-2 focus-visible:ring-accent/45"
    >
      {/* No aria-label: the row's own text (name, state, report dot, time) names the button. */}
      <span aria-hidden className="lf-tile flex size-8 items-center justify-center rounded-lg font-display text-[13px] font-semibold" style={{ "--tile": projectColor(project.id) } as CSSProperties}>
        {(project.name.trim().charAt(0) || "P").toUpperCase()}
      </span>
      <span className="min-w-0">
        <span className="flex items-center gap-2">
          <span className="truncate text-[13px] font-medium leading-5 text-fg" title={project.name}>{project.name}</span>
          {needsApproval > 0 && <span className="sr-only">, opens the chat that needs approval</span>}
          {unseen > 0 && <Dot tone="live" label={reports} />}
        </span>
        <span className="block truncate font-mono text-xs leading-4 text-fg-subtle">{shortPath(project.path)}</span>
      </span>
      <span className="flex min-w-0">
        <ProjectState d={d} now={now} loading={loading} />
      </span>
      <span className="flex justify-end">
        <RelTime ms={lastActivity} now={now} />
      </span>
    </button>
  );
}
