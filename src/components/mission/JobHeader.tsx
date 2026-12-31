// The line under the top bar of a chat, and the one place that says how this job stands: its state, the step it
// is on, the time, and how far the goal is. When nothing goes on, what the job came to.
import { useEffect, useState } from "react";
import { ShimmerText } from "@/components/ui/chatcn/shimmer-text";
import type { Chat, Project } from "../../lib/api";
import { useChats } from "../../lib/chats";
import { JOB_WORD, jobState, summaryWords } from "../../lib/jobs";
import { chatGoal, headerText } from "../../lib/oneplace";
import { shortTime, useResearch } from "../../lib/projectState";
import { runTitle } from "../../lib/runFacts";
import { fmtMetric, useLive } from "../../lib/status";
import { useApp } from "../../lib/store";
import { FOCUS_RING, Tooltip, cn, useNow } from "../ui";
import { StatePill } from "./Presence";

export function JobHeader({ chat, project, running }: { chat: Chat; project: Project; running: boolean }) {
  const status = useLive((s) => s.byChat[chat.id]);
  const work = useChats((s) => (s.work?.chatId === chat.id ? s.work : null));
  const research = useResearch(project.id).value;
  const state = jobState(status, running);
  const going = state === "working" || state === "waiting" || state === "needs";
  const now = useNow(going);
  // What it had worked when this window saw it start, and since when: the summary itself counts the live turn too.
  const [start, setStart] = useState<{ ms: number; at: number } | null>(null);
  const done = work?.summary.ms;
  useEffect(() => {
    setStart((s) => (!going ? null : s ?? (done == null ? null : { ms: done, at: Date.now() })));
  }, [going, done]);

  const goal = chatGoal(chat, research);
  const step = work?.steps.find((s) => s.state === "running");
  const facts = work ? summaryWords(work.summary) : [];
  const runs = useLive((s) => s.runs);
  const text = headerText(status, state, step ? `${step.verb} ${step.what}`.trim() : null, facts, (id) => (runs[id] ? runTitle(runs[id]) : null));
  const worked = start ? start.ms + Math.max(0, now - start.at) : 0;

  return (
    <div className="shrink-0 px-8">
      <div className="mx-auto flex h-11 w-full max-w-[760px] items-center gap-3 border-b border-border text-xs text-fg-muted">
        <StatePill state={state}>{state === "idle" && facts.length ? "Finished" : JOB_WORD[state]}</StatePill>
        <span className="min-w-0 flex-1 truncate" role="status" title={going ? text : undefined}>
          {state === "working" ? <ShimmerText className="max-w-full truncate font-normal">{text}</ShimmerText> : text}
        </span>
        {going && worked >= 1000 && <span className="tabular shrink-0 text-fg-subtle">{shortTime(worked)}</span>}
        {goal && (
          <Tooltip content={goal.reached ? "Goal reached. Open Research" : "Open Research"} side="bottom" align="end" className="flex shrink-0">
            <button type="button" onClick={() => useApp.getState().setView("research")} className={cn("tabular flex h-7 items-center gap-2 rounded-lg px-1.5 hover:bg-surface-2", FOCUS_RING)}>
              <span className="font-semibold text-fg">{fmtMetric(goal.best!)}</span>
              {goal.target != null && (
                <>
                  <span aria-hidden className="h-1.5 w-16 overflow-hidden rounded-full bg-surface-3">
                    <span className={cn("block h-full origin-left rounded-full transition-transform duration-300", goal.reached ? "bg-good" : "bg-accent")} style={{ transform: `scaleX(${goal.part ?? 0})` }} />
                  </span>
                  <span className={goal.reached ? "text-good" : undefined}><span className="sr-only">goal </span>{fmtMetric(goal.target)}</span>
                </>
              )}
            </button>
          </Tooltip>
        )}
      </div>
    </div>
  );
}
