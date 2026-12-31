// The Ask tab: questions about a run while agents and runs go on. It answers and never launches,
// stops or changes anything.
import { useEffect, useMemo, useRef, useState } from "react";
import { runTitle } from "../lib/runFacts";
import { ArrowUp, Eraser, Square } from "lucide-react";
import { api, events, type Run } from "../lib/api";
import { useApp } from "../lib/store";
import { useRunChat } from "../lib/runChat";
import { RUN_STATUS_TEXT, isTerminalRun } from "../lib/status";
import { Markdown } from "./MessageView";
import { Button, EmptyState, ErrorNote, IconButton, Select, Skeleton, Textarea, cn } from "./ui";

const SUGGESTIONS = ["How is it going?", "Should I stop it now?", "What should I change next?"];

/** The project's runs, newest first, kept current; every project's live ones when none is open. Null while they load. */
function useRunChoices(projectId: string | null): { runs: Run[] | null; error: string | null } {
  const [runs, setRuns] = useState<Run[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    setRuns(null);
    setError(null);
    api.listRuns(projectId ?? undefined).then((r) => { if (alive) { setRuns(r); setError(null); } }, () => { if (alive) setError("Could not load the runs."); });
    const un = events.onRunUpdate((r) => {
      if (!alive || (projectId && r.projectId !== projectId)) return;
      // The first answer has this run too; until then one run would pass for all of them.
      setRuns((l) => (!l ? l : l.some((x) => x.id === r.id) ? l.map((x) => (x.id === r.id ? r : x)) : [r, ...l]));
    });
    return () => { alive = false; un.then((f) => f()).catch(() => { /* already gone */ }); };
  }, [projectId]);
  return { runs, error };
}

/** Long names differ at their end ("… from step 32k"). */
const shortTitle = (t: string) => (t.length > 60 ? `${t.slice(0, 34)}…${t.slice(-25)}` : t);

const NONE: Run[] = [];

export default function RunAsk() {
  const projectId = useApp((s) => (s.projectOpen ? s.projectId : null));
  const openRun = useApp((s) => (s.view === "runs" ? s.railRun : null));
  const { runs: loaded, error } = useRunChoices(projectId);
  const runs = loaded ?? NONE;
  const picked = useRunChat((s) => s.runId);
  const setRun = useRunChat((s) => s.setRun);
  // The questions are about the run on screen: when this tab opens, and when another run is shown.
  const openId = openRun?.id ?? null;
  useEffect(() => { if (openId) useRunChat.getState().follow(openId); }, [openId]);

  const choices = useMemo(() => {
    const live = runs.filter((r) => !isTerminalRun(r.status));
    return [...live, ...runs.filter((r) => isTerminalRun(r.status))].slice(0, 40);
  }, [runs]);
  const run = runs.find((r) => r.id === picked) ?? runs.find((r) => r.id === openId) ?? choices[0];
  if (!run && !loaded && !error) {
    return (
      <div className="space-y-4 px-3 pt-0.5" role="status" aria-label="Loading the runs">
        <Skeleton className="h-7 w-full" />
        <Skeleton className="h-3 w-3/5" />
      </div>
    );
  }
  if (!run) {
    return (
      <div className="flex flex-1 flex-col justify-center px-6 pb-12">
        <ErrorNote error={error} />
        {!error && <EmptyState compact title="No runs yet">Launch a run, then ask here how it is going while it trains.</EmptyState>}
      </div>
    );
  }
  return (
    <>
      <div className="flex shrink-0 items-center gap-1 px-3 pb-2">
        <Select aria-label="Run to ask about" className="min-w-0 flex-1" value={run.id} onChange={(e) => setRun(e.target.value)}>
          {(choices.some((r) => r.id === run.id) ? choices : [run, ...choices]).map((r) => (
            <option key={r.id} value={r.id}>{shortTitle(runTitle(r))} · {RUN_STATUS_TEXT[r.status]}</option>
          ))}
        </Select>
      </div>
      <Conversation key={run.id} run={run} />
    </>
  );
}

function Conversation({ run }: { run: Run }) {
  const turns = useRunChat((s) => s.turns[run.id]);
  const asking = useRunChat((s) => s.asking[run.id]);
  const { ask, analyze, stop, clear } = useRunChat.getState();
  const [draft, setDraft] = useState("");
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => { end.current?.scrollIntoView({ block: "end" }); }, [turns?.length, asking?.text]);
  const send = (q: string) => {
    if (!q.trim() || asking) return;
    setDraft("");
    void ask(run.id, q);
  };
  const empty = !turns?.length;
  return (
    <>
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-2" role="log" aria-label="Questions about this run">
        {empty && (
          <div className="space-y-3 pt-2">
            <p className="text-ui text-fg-muted">Ask anything about this run. Answers come from its numbers, log and script. Nothing is started, stopped or changed from here.</p>
            <div className="flex flex-wrap gap-1.5">
              <Button size="sm" variant="primary" onClick={() => analyze(run.id)}>Analyze this run</Button>
              {SUGGESTIONS.map((q) => <Button key={q} size="sm" onClick={() => send(q)}>{q}</Button>)}
            </div>
          </div>
        )}
        {turns?.map((t, i) => t.role === "user"
          ? <p key={i} className="ml-8 whitespace-pre-wrap break-words rounded-lg bg-surface-2 px-3 py-2 text-ui text-fg">{t.text}</p>
          : t.error ? <p key={i} className="text-ui text-fg-muted" role="status">{t.text}</p> : <Markdown key={i} text={t.text} />)}
        {asking && (asking.text
          ? <Markdown text={asking.text} />
          : <p className="animate-pulse text-ui text-fg-subtle" role="status">{asking.status ?? "Reading the run"}</p>)}
        {asking?.text && asking.status && <p className="text-xs text-fg-subtle" role="status">{asking.status}</p>}
        <div ref={end} />
      </div>
      <div className="shrink-0 px-3 pb-3 pt-1">
        <div className="relative">
          <Textarea
            aria-label="Question about this run" rows={2} value={draft} placeholder="Ask about this run" className="resize-none pr-20"
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(draft); } }}
          />
          <div className={cn("absolute bottom-2 right-1.5 flex items-center gap-0.5")}>
            {!empty && !asking && <IconButton label="Clear these questions" onClick={() => clear(run.id)}><Eraser className="size-4" /></IconButton>}
            {asking
              ? <IconButton label="Stop answering" onClick={() => stop(run.id)}><Square className="size-3.5 fill-current" /></IconButton>
              : <IconButton label="Ask" disabled={!draft.trim()} onClick={() => send(draft)}><ArrowUp className="size-4" /></IconButton>}
          </div>
        </div>
      </div>
    </>
  );
}
