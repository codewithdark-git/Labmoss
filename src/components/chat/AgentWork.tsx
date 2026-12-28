// Sub-agents in the transcript. A research sub-agent (researcher, paper-search, web-search) is a
// chatcn ResearchProgress card: phases from what it is doing, sources read, the page it read last.
// Any other sub-agent is a chatcn Subagent row: its latest step as the live line, its steps, its answer.
import { useMemo, useState } from "react";
import { Subagent, type SubagentStatus } from "@/components/ui/chatcn/subagent";
import {
  ResearchProgress, type ResearchActivity, type ResearchPhase, type ResearchStatus,
} from "@/components/ui/chatcn/research-progress";
import type { ToolPart } from "../../lib/steps";
import { Markdown } from "./SafeMarkdown";
import { agentLog, delegateOf, oneLine, plainFirstLine, researchKind, stepState, toolTiming, trackTiming } from "./toolView";

/** While it runs, a delegate's output is its step log; once it is done, its answer. */
function useDelegate(part: ToolPart, live: boolean) {
  trackTiming(part);
  const s = stepState(part, live);
  const info = delegateOf(part);
  const log = useMemo(() => (s.running ? agentLog(part.output) : []), [s.running, part.output]);
  const answer = part.status === "done" ? part.output ?? "" : "";
  return { s, info, log, answer, timing: toolTiming(part) };
}

export function SubagentStep({ part, live }: { part: ToolPart; live: boolean }) {
  const { s, info, log, answer, timing } = useDelegate(part, live);
  const status: SubagentStatus = s.running ? "running" : s.pending ? "waiting" : s.unfinished || s.stale ? "cancelled"
    : part.status === "error" ? "failed" : part.status === "denied" ? "cancelled" : "done";
  const last = log[log.length - 1];
  return (
    <Subagent
      name={info.name}
      status={status}
      statusText={s.unfinished ? "Not finished" : s.stale ? "Not run" : part.status === "denied" ? "Denied" : s.pending ? "Waiting for approval" : undefined}
      task={info.task ? oneLine(info.task, 400) : undefined}
      activity={last ? `${last.label} ${last.detail}`.trim() : s.running ? "Starting" : undefined}
      steps={log.map((l) => ({ id: l.id, label: l.label, detail: l.detail || undefined, status: l.ok ? "done" : "failed" }))}
      toolCount={log.length || undefined}
      summary={answer ? <Markdown text={answer} size="sm" /> : part.status === "error" && part.output ? <p className="whitespace-pre-wrap">{part.output}</p> : undefined}
      summaryLine={answer ? plainFirstLine(answer) : part.status === "error" ? plainFirstLine(part.output ?? "") : undefined}
      startedAt={timing.startedAt}
      durationMs={timing.durationMs}
      className={s.unfinished || s.stale ? "opacity-60" : undefined}
    />
  );
}

export function ResearchAgentCard({ part, live }: { part: ToolPart; live: boolean }) {
  const { s, info, log, answer, timing } = useDelegate(part, live);
  const [report, setReport] = useState(false);
  const status: ResearchStatus = s.running || s.pending ? "running"
    : part.status === "error" ? "failed" : part.status === "done" ? "complete" : "cancelled";
  const activity: ResearchActivity[] = log.flatMap((l) => {
    const kind = researchKind(l.tool);
    if (!kind) return [];
    const url = /^https?:\/\//.test(l.detail) ? l.detail : undefined;
    return [{ id: l.id, kind, text: l.detail || l.label, url }];
  });
  const last = activity[activity.length - 1];
  // Until its first search or read, it is planning.
  const phase: ResearchPhase | undefined = status === "running" ? (last?.kind === "read" ? "reading" : last ? "searching" : "planning") : undefined;
  const read = activity.filter((a) => a.kind === "read").length;
  return (
    <div className={s.unfinished || s.stale ? "opacity-60" : undefined}>
      <ResearchProgress
        title={info.task ? oneLine(info.task, 160) : info.name}
        status={status}
        phase={phase}
        phaseLabels={{ searching: "Searching", reading: "Reading" }}
        sourcesRead={status === "running" ? read : undefined}
        current={last ? { kind: last.kind, text: last.text, url: last.url } : undefined}
        activity={activity.length ? activity : undefined}
        startedAt={timing.startedAt}
        durationMs={timing.durationMs}
        error={part.status === "error" ? oneLine(part.output ?? "", 400) || "The sub-agent stopped with an error." : undefined}
        summary={answer ? plainFirstLine(answer, 200) : undefined}
        onOpenReport={answer ? () => setReport((v) => !v) : undefined}
        reportLabel={report ? "Hide report" : "Read report"}
        cancelledLabel={s.stale ? "Not run" : part.status === "denied" ? "Denied" : "Not finished"}
        aria-label={`${info.name}: research progress`}
      />
      {report && answer && (
        <div className="px-1 pt-3" aria-label={`${info.name} report`}>
          <Markdown text={answer} size="sm" />
        </div>
      )}
    </div>
  );
}
