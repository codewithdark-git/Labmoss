// One project on the home screen: its name, how far its goal is, and when it last changed.
import type { CSSProperties } from "react";
import { projectColor } from "../lib/theme";
import type { Project, ProjectUsage, ResearchOverview, Run } from "../lib/api";
import { goalProgress } from "../lib/jobs";
import { COMPUTE_HINT, fmtMetric, headlineMetric, projectCompute, runName, RUN_STATUS_TEXT } from "../lib/status";
import { GoalBar } from "./mission/Goal";
import { RelTime, Skeleton, Status, cn, formatHours, FOCUS_RING, type StatusTone } from "./ui";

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
  overview?: ResearchOverview;
  latestRun?: Run;
  lastActivity?: number | null;
  /** The chat to open on click: the first one that needs an answer, else one with a new result. */
  attentionChatId?: string | null;
}

function Progress({ d, loading }: { d: ProjectCardData; loading?: boolean }) {
  const goal = d.overview?.goal;
  const p = goal ? goalProgress(goal, d.overview?.experiments ?? [], d.overview?.target) : null;
  if (goal && p) return <GoalBar compact p={p} metric={goal.metric} />;
  if (d.latestRun) {
    const m = headlineMetric(d.latestRun.metrics);
    return (
      <Status tone={RESULT_TONE[d.latestRun.status] ?? "neutral"} title={runName(d.latestRun)} detail={m ? <span className="tabular">{fmtMetric(m[1])} {m[0]}</span> : undefined}>
        {RUN_STATUS_TEXT[d.latestRun.status]}
      </Status>
    );
  }
  return loading ? <Skeleton className="h-3 w-24" /> : <span className="text-xs text-fg-subtle">No runs yet</span>;
}

export default function ProjectCard({
  d, now, onOpen, loading,
}: { d: ProjectCardData; now: number; onOpen: () => void; loading?: boolean }) {
  const { project, usage, lastActivity } = d;
  const week = usage
    ? [
        { label: "This PC", s: usage.localSecondsWeek },
        { label: "Kaggle CPU", s: usage.kaggleCpuSecondsWeek },
        { label: "Kaggle GPU", s: usage.kaggleGpuSecondsWeek },
      ].filter((x) => x.s > 0).map((x) => `${x.label} ${formatHours(x.s)}`)
    : [];
  const tip = [project.path, COMPUTE_HINT[projectCompute(project)], week.length ? `This week: ${week.join(", ")}` : null].filter(Boolean).join("\n");
  const goal = d.overview?.goal?.objective;
  return (
    // No aria-label: the row's own text (name, progress, time) names the button.
    <button type="button" onClick={onOpen} title={goal ? `${goal}\n${tip}` : tip} className={cn("lf-row flex w-full items-start gap-2.5 rounded-md px-2 py-2 text-left hover:bg-surface-2", FOCUS_RING)}>
      <span aria-hidden className="lf-tile flex size-5 shrink-0 items-center justify-center rounded-md text-micro font-semibold leading-none" style={{ "--tile": projectColor(project.id) } as CSSProperties}>
        {(project.name.trim().charAt(0) || "P").toUpperCase()}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-ui font-medium text-fg">{project.name}</span>
          <RelTime ms={lastActivity} now={now} />
        </span>
        <span className="mt-0.5 block min-w-0"><Progress d={d} loading={loading} /></span>
      </span>
    </button>
  );
}
