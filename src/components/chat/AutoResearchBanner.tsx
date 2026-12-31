// The AutoResearch strip above the message box: how far it is, and the one step that makes sense now:
// Start, Cancel while it waits for a run, or Raise the budget once the runs are used up.
import { useEffect, useState } from "react";
import { Play } from "lucide-react";
import { api, errText, events, type Chat, type ChatStatus, type Project, type ResearchOverview } from "../../lib/api";
import { budgetOf, waitedRun } from "../../lib/chatFacts";
import { isTerminalRun } from "../../lib/status";
import { useApp } from "../../lib/store";
import { fmtMetric } from "../MetricChart";
import { Button, Dot, ErrorNote, Input } from "../ui";

export function AutoResearchBanner({ chat, project, running, status, approvalPending, hasNote, sending, disabled, onStart, onTurnOff }: {
  chat: Chat; project: Project | null; running: boolean; status?: ChatStatus; approvalPending: boolean;
  /** Something is typed or attached: Start sends it along. */
  hasNote: boolean; sending: boolean; disabled: boolean;
  onStart: () => void;
  /** Saves the switch as off; false when that failed. */
  onTurnOff: () => Promise<boolean>;
}) {
  const [overview, setOverview] = useState<ResearchOverview | null>(null);
  const [tick, setTick] = useState(0);
  const [form, setForm] = useState<"cancel" | "budget" | null>(null);
  const [budget, setBudget] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const waiting = !running && status?.state === "waiting_run";

  // The agent sets the goal and records experiments during a turn, and a run counts when it ends.
  useEffect(() => {
    let alive = true;
    api.researchOverview(chat.projectId).then((o) => { if (alive) setOverview(o); }, () => { /* the last numbers stay */ });
    return () => { alive = false; };
  }, [chat.projectId, running, status?.state, tick]);
  useEffect(() => {
    let timer = 0;
    const un = events.onRunUpdate((r) => {
      if (r.projectId !== chat.projectId || !isTerminalRun(r.status)) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setTick((n) => n + 1), 800);
    });
    return () => { window.clearTimeout(timer); un.then((f) => f()).catch(() => { /* already gone */ }); };
  }, [chat.projectId]);
  useEffect(() => { setForm(null); setError(null); }, [chat.id, running, waiting]);

  const goal = overview ? overview.goal ?? null : project?.settings.goal ?? null;
  const best = overview?.experiments.find((e) => e.id === overview.bestId);
  const { used, budget: allowed, spent } = budgetOf(chat.id, goal, overview);
  const runs = `${used} of ${allowed} runs used in this chat`;
  const reached = !!overview?.targetReached;
  const runId = waitedRun(status);

  const cancel = async (stopRun: boolean) => {
    setBusy(true);
    setError(null);
    try {
      // First the switch: a stopped run reports back, and that report must not start the next experiment.
      if (await onTurnOff() && stopRun && runId) await api.cancelRun(runId);
    } catch (e) {
      setError(`Could not stop the run: ${errText(e)}`);
    } finally {
      setBusy(false);
    }
  };
  const next = Number(budget);
  const valid = Number.isInteger(next) && next > used && next <= 10_000;
  const raise = async () => {
    if (!valid || busy) return;
    setBusy(true);
    setError(null);
    try {
      // The stored project: the goal may have changed since this page read it.
      const p = (await api.listProjects()).find((x) => x.id === chat.projectId);
      if (!p?.settings.goal) throw new Error("This project has no research goal any more.");
      const saved = await api.saveProject({
        id: p.id, name: p.name, path: p.path, runCommand: p.runCommand, defaultBackend: p.defaultBackend,
        settings: { ...p.settings, goal: { ...p.settings.goal, maxRuns: next } },
      });
      useApp.setState((s) => ({ projects: s.projects.map((x) => (x.id === saved.id ? saved : x)) }));
      setForm(null);
      setTick((n) => n + 1);
    } catch (e) {
      setError(`Could not raise the budget: ${errText(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const title = reached ? "AutoResearch reached the target" : spent && !running && !waiting ? "AutoResearch used its budget" : waiting ? "AutoResearch waits for a run" : "AutoResearch is on";
  const text = running ? `The agent is working on the next step. ${runs}.`
    : waiting ? `The loop continues when the run finishes. ${runs}.`
      : spent ? `${runs}. Raise the budget to let it try more.`
        : reached ? `${runs}. Raise the target on the Research page, or write a new direction to keep going.`
          : goal?.metric ? `The agent optimizes ${goal.metric} on its own (${runs}). Start it, or write a direction first.`
            : "No research goal yet. The agent infers the metric from your code, or set one on the Research page.";

  return (
    <div data-perch="card" className="mb-2 animate-lf-rise rounded-xl bg-surface px-4 py-3 shadow-sheet">
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2 text-ui">
            <Dot tone={reached ? "good" : spent && !running && !waiting ? "neutral" : "live"} />
            <span className="shrink-0 font-medium text-fg">{title}</span>
            {goal?.metric && best?.metric != null && (
              <span className="tabular truncate text-xs text-fg-muted">
                Best {goal.metric} <span className="font-mono text-fg">{fmtMetric(best.metric)}</span>
                {goal.target != null && <> of <span className="font-mono">{fmtMetric(goal.target)}</span></>}
              </span>
            )}
          </div>
          <div className="mt-0.5 pl-3.5 text-xs leading-snug text-fg-muted">{text}</div>
        </div>
        {!form && !approvalPending && !running && (waiting ? (
          <Button size="sm" variant="secondary" onClick={() => setForm("cancel")}>Cancel</Button>
        ) : spent ? (
          <Button size="sm" variant="secondary" onClick={() => {
            if (!goal) { useApp.getState().setView("research"); return; }
            setBudget(String(Math.max(used, allowed) + 5));
            setForm("budget");
          }}>Raise the budget</Button>
        ) : (
          <Button size="sm" variant="secondary" loading={sending} disabled={disabled} onClick={onStart}>
            {!sending && <Play className="size-3.5" />} {hasNote ? "Start with my note" : "Start"}
          </Button>
        ))}
      </div>
      {form === "cancel" && (
        <div className="mt-2.5 flex flex-wrap items-center justify-end gap-2 pl-3.5">
          <span className="mr-auto text-xs text-fg-muted">Both turn AutoResearch off in this chat.</span>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => setForm(null)}>Keep waiting</Button>
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => void cancel(false)}>Let the run finish</Button>
          {runId && <Button size="sm" variant="danger" loading={busy} onClick={() => void cancel(true)}>Stop the run</Button>}
        </div>
      )}
      {form === "budget" && (
        <div className="mt-2.5 flex flex-wrap items-center justify-end gap-2 pl-3.5">
          <label htmlFor="lf-ar-budget" className="mr-auto text-xs text-fg-muted">Runs allowed per chat, for the whole project</label>
          <Input
            id="lf-ar-budget" size="sm" inputMode="numeric" autoFocus value={budget} aria-invalid={!valid} className="w-20"
            onChange={(e) => setBudget(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") { e.preventDefault(); void raise(); }
              if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setForm(null); }
            }}
          />
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => setForm(null)}>Cancel</Button>
          <Button size="sm" variant="primary" loading={busy} disabled={!valid} onClick={() => void raise()}>Save</Button>
        </div>
      )}
      <ErrorNote error={error} />
    </div>
  );
}
