// "On it now": each job the agent works on, with its step, its runs and a way to stop it.
import { useRef, useState } from "react";
import { Square } from "lucide-react";
import { ShimmerText } from "@/components/ui/chatcn/shimmer-text";
import { api, errText, type Run } from "../../lib/api";
import { JOB_WORD } from "../../lib/jobs";
import { noteStop } from "../../lib/messageQueue";
import { isStopping, runTitle } from "../../lib/runFacts";
import { RUN_STATUS_TEXT, openChatAnywhere, openRunAnywhere, useLive } from "../../lib/status";
import { AgentMark, Moss } from "../mission/Presence";
import { runMood } from "../../lib/mood";
import { RunProgressLine, StopRun, useRunProgress } from "../RunProgress";
import { ErrorNote, FOCUS_RING, IconButton, InlineConfirm, cn, formatClock } from "../ui";
import { WorkGroup, WorkRow } from "./WorkRow";
import { stepText } from "../../lib/oneplace";
import { runsOfJob, type Job } from "./facts";
import { inStateSince } from "./live";

/** The runs of a job stand under it, on the column of its title. */
function RunLine({ run, now }: { run: Run; now: number }) {
  const p = useRunProgress(run);
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="pl-[34px] pr-1">
      <div className="flex h-7 min-w-0 items-center gap-2">
        <button type="button" onClick={() => void openRunAnywhere(run)} title={`Open run: ${runTitle(run)}`} className={cn("min-w-0 truncate rounded-sm text-left text-xs text-fg-muted hover:text-fg", FOCUS_RING)}>{runTitle(run)}</button>
        <span className="min-w-0 flex-1 truncate text-xs text-fg-subtle">{runWord(run, p?.reason)}</span>
        <span className="tabular shrink-0 pr-2 text-xs text-fg-subtle">{formatClock(now - (run.startedAt ?? run.createdAt))}</span>
        <StopRun icon run={run} now={now} onError={setError} onChanged={() => { /* the live list follows by itself */ }} />
      </div>
      <RunProgressLine p={p} className="mb-1.5 max-w-md" />
      <ErrorNote error={error} />
    </div>
  );
}
const runWord = (run: Run, reason?: string | null) => (isStopping(run) ? "Saving before stopping" : run.status === "running" ? "Running" : reason || RUN_STATUS_TEXT[run.status]);

/** A run that no job at work shows: a line of its own. */
function LoneRun({ run, now, project }: { run: Run; now: number; project?: string }) {
  const p = useRunProgress(run);
  const [error, setError] = useState<string | null>(null);
  return (
    <WorkRow
      perch="run" sign={<Moss mood={runMood(run)} />} title={runTitle(run)} project={project} note={runWord(run, p?.reason)}
      time={formatClock(now - (run.startedAt ?? run.createdAt))} onOpen={() => void openRunAnywhere(run)}
      actions={<StopRun icon run={run} now={now} onError={setError} onChanged={() => { /* the live list follows by itself */ }} />}
    >
      <div className="pl-[34px] pr-1"><RunProgressLine p={p} className="mb-1.5 max-w-md" /><ErrorNote error={error} /></div>
    </WorkRow>
  );
}

function JobRow({ job, now, project }: { job: Job; now: number; project?: string }) {
  const { chat, state } = job;
  const status = useLive((s) => s.byChat[chat.id]);
  const live = useLive((s) => s.runs);
  const runs = runsOfJob(chat.id, status, live);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const stopBtn = useRef<HTMLButtonElement>(null);
  const title = chat.title || "New chat";
  const at = inStateSince(chat.id);
  const waitsForRun = state === "waiting" && runs.length > 0;
  const stop = async () => {
    setBusy(true);
    // What is queued in the chat waits for the person then, as after Stop in the chat itself.
    noteStop(chat.id);
    try { await api.stopTurn(chat.id); setAsking(false); } catch (e) { setError(`Could not stop: ${errText(e)}`); } finally { setBusy(false); }
  };
  return (
    <WorkRow
      perch="card" sign={<AgentMark state={state} />} title={title} project={project} onOpen={() => void openChatAnywhere(chat.id)}
      note={<><span className="sr-only">{JOB_WORD[state]}: </span><ShimmerText active={state === "working"} className="font-normal">{waitsForRun ? "Waiting for its run" : stepText(status, state, () => null)}</ShimmerText></>}
      // While it waits, the time that counts is the run's own.
      time={at != null && !waitsForRun ? formatClock(now - at) : undefined} timeTitle={at != null ? `${JOB_WORD[state]} since ${new Date(at).toLocaleTimeString()}` : undefined}
      // While it waits for a run no turn is going: there the run is what can be stopped.
      actions={state === "working" && !asking && <IconButton ref={stopBtn} size="sm" label={`Stop ${title}`} tip="Stop" tipAlign="end" onClick={() => { setError(null); setAsking(true); }}><Square className="size-3! fill-current" /></IconButton>}
    >
      {asking && <InlineConfirm className="mb-1.5 ml-[34px] mt-1" question="Stop this job?" consequence={runs.length ? "The agent stops where it is. Its runs go on." : "The agent stops where it is. You can go on in the chat."} verb="Stop" busy={busy} onConfirm={() => void stop()} onCancel={() => setAsking(false)} returnFocus={() => stopBtn.current} />}
      {runs.map((r) => <RunLine key={r.id} run={r} now={now} />)}
      <ErrorNote error={error} />
    </WorkRow>
  );
}

export default function OnItNow({ jobs, lone, now, projectNames }: { jobs: Job[]; lone: Run[]; now: number; projectNames: Record<string, string> }) {
  const busy = jobs.filter((j) => j.state === "working" || j.state === "waiting");
  if (!busy.length && !lone.length) return null;
  const several = Object.keys(projectNames).length > 1;
  const name = (id: string) => (several ? projectNames[id] : undefined);
  return (
    <div className="animate-lf-fade">
      <WorkGroup id="lf-home-now" title="On it now">
        {busy.map((j) => <JobRow key={j.chat.id} job={j} now={now} project={name(j.chat.projectId)} />)}
        {lone.map((r) => <LoneRun key={r.id} run={r} now={now} project={name(r.projectId)} />)}
      </WorkGroup>
    </div>
  );
}
