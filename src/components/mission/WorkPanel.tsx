// Top of the Work panel: the plan, the team and the results of the job.
import { useState } from "react";
import { ChevronRight } from "lucide-react";
import type { Project } from "../../lib/api";
import { useChats, type SubAgentWork } from "../../lib/chats";
import { goalProgress, resultLine } from "../../lib/jobs";
import { chatGoal, panelResults } from "../../lib/oneplace";
import { useOpenChatFeed } from "../../lib/openChatFeed";
import { shortTime, useResearch } from "../../lib/projectState";
import { fmtMetric, useLive } from "../../lib/status";
import { useApp } from "../../lib/store";
import { LINE, LeadDot, ROW, Section } from "../PanelRow";
import PlanChecklist from "../PlanChecklist";
import { Button } from "../ui";
import { GoalBar, ResultsChart } from "./Goal";
import { MOOD_WORD, resultsMood, type Mood } from "../../lib/mood";
import { Moss } from "./Presence";

/** The open chat's plan and team. What the agent does now is in the job header and the transcript beside this. */
export function JobSections() {
  const work = useChats((s) => s.work);
  const view = useApp((s) => s.view);
  if (!work || view !== "chat") return null;
  // A sub-agent at work has its live card in the transcript.
  const team = work.subAgents.filter((a) => !a.running);
  const done = work.plan.filter((p) => p.status === "completed").length;
  return (
    <>
      {work.plan.length > 0 && (
        <Section title="Plan" actions={<span className="tabular text-xs text-fg-subtle">{done} of {work.plan.length} done</span>}>
          <PlanChecklist items={work.plan} title={null} className="px-2 pt-1" />
        </Section>
      )}
      {team.length > 0 && <Team agents={team} />}
    </>
  );
}

function Team({ agents }: { agents: SubAgentWork[] }) {
  const [all, setAll] = useState(false);
  return (
    <Section title="Team">
      <ul className="space-y-px">
        {(all ? agents : agents.slice(0, 4)).map((a) => {
          const took = a.startedAt && a.endedAt ? a.endedAt - a.startedAt : 0;
          return (
            <li key={a.id}>
              <button type="button" className={ROW} title={a.task} onClick={() => useApp.getState().openPage({ kind: "agent", id: a.id })}>
                <LeadDot tone={a.failed ? "bad" : "good"} />
                <span className="min-w-0 flex-1">
                  <span className={LINE}>
                    <span className="min-w-0 flex-1 truncate text-ui text-fg">{a.agent.charAt(0).toUpperCase() + a.agent.slice(1)}</span>
                    <span className="tabular shrink-0 text-micro text-fg-subtle">{a.failed ? "Failed" : took >= 1000 ? `Done in ${shortTime(took)}` : "Done"}</span>
                    <ChevronRight aria-hidden className="size-3.5 shrink-0 text-fg-subtle" />
                  </span>
                  <span className="block truncate text-xs text-fg-subtle">{a.task}</span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      {agents.length > 4 && <Button size="sm" variant="ghost" onClick={() => setAll((v) => !v)}>{all ? "Show fewer" : `Show ${agents.length - 4} more`}</Button>}
    </Section>
  );
}

/** What the last result says about the job. */
const RESULT_WORD: Partial<Record<Mood, string>> = {
  up: "The last change helped", down: "The last change helped", flat: "No gain from the last change", worse: "The last change made it worse",
  upset: "The last experiment crashed", cheer: "Goal reached", rest: "Starting point measured",
};

/** The goal, every experiment on one line, the best change so far and what comes next. */
export function ResultsSection({ project }: { project: Project }) {
  const r = useResearch(project.id).value;
  const view = useApp((s) => s.view);
  const chatId = useApp((s) => s.chatId);
  const chat = useLive((s) => (chatId ? s.chats[chatId] : undefined));
  const written = useOpenChatFeed((s) => s.messages.length > 0);
  // The numbers of the goal are in the job header of the chat that works on it, and all of it on the Research page.
  const show = panelResults(view, written && !!chatGoal(chat, r));
  if (show === "none" || !r || (!r.goal && !r.experiments.length)) return null;
  const metric = r.goal?.metric || "metric";
  const points = resultLine(r.experiments, r.goal?.direction ?? "max");
  const goal = goalProgress(r.goal, r.experiments, r.target);
  const best = r.experiments.find((e) => e.id === r.bestId);
  const kept = r.experiments.filter((e) => e.status === "keep").length;
  const open = () => useApp.getState().setView("research");
  const mood = goal?.reached ? "cheer" as const : resultsMood(r.experiments, r.goal?.direction ?? "max");
  const end = points[points.length - 1];
  const last = end ? <span className="block truncate" title={end.name}>Last: {end.name}{end.value != null ? ` · ${fmtMetric(end.value)}` : ""}</span> : null;
  return (
    <Section title="Results" actions={<Button size="sm" variant="ghost" onClick={open}>Open<ChevronRight aria-hidden className="size-3.5" /></Button>}>
      <div className="space-y-2 px-2 pt-1">
        {mood && (
          <div className="flex items-center gap-3 pb-1">
            <Moss mood={mood} className="size-8" />
            <p className="min-w-0 text-xs leading-5 text-fg-muted"><span className="block text-ui font-medium text-fg">{RESULT_WORD[mood] ?? MOOD_WORD[mood]}</span>{last}</p>
          </div>
        )}
        {goal && show === "all" && <GoalBar p={goal} metric={metric} />}
        <ResultsChart points={points} target={goal?.target} metric={metric} onOpen={open} />
        {points.length > 0 && (
          <p className="tabular text-xs text-fg-subtle">
            {show === "chart" && <>{metric} · </>}{points.length} tried · {kept} kept
            {best?.metric != null && <> · best: <span className="text-fg-muted">{best.change || best.hypothesis || fmtMetric(best.metric)}</span></>}
          </p>
        )}
        {r.strategy?.advice && !goal?.reached && <p className="text-xs leading-relaxed text-fg-muted"><span className="text-fg">Next:</span> {r.strategy.advice}</p>}
      </div>
    </Section>
  );
}
