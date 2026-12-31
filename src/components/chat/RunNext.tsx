// What to do after a run: under the answer that ends with one. Each button is the user's own step;
// Continue says what it will do and asks once more, because it starts training again.
import { useEffect, useState } from "react";
import { api, errText, events, type ContinueInfo, type Run } from "../../lib/api";
import { useComposerBridge } from "../../lib/composerBridge";
import { isTerminalRun, runName } from "../../lib/status";
import { useApp } from "../../lib/store";
import CompareRuns from "../CompareRuns";
import { Modal } from "../dialog";
import { Button, ErrorNote } from "../ui";

export function RunNext({ runId, chatId, carded }: { runId: string; chatId: string; /** The answer already shows the run's card, with its own Open run. */ carded: boolean }) {
  const [run, setRun] = useState<Run | null>(null);
  const [how, setHow] = useState<ContinueInfo | null>(null);
  const [best, setBest] = useState<Run | null>(null);
  const [asking, setAsking] = useState(false);
  const [comparing, setComparing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    api.getRun(runId).then((r) => { if (alive) setRun(r); }, () => { /* deleted: nothing to offer */ });
    const un = events.onRunUpdate((r) => { if (alive && r.id === runId) setRun(r); });
    return () => { alive = false; un.then((f) => f()).catch(() => { /* already gone */ }); };
  }, [runId]);

  const ended = !!run && isTerminalRun(run.status);
  const projectId = run?.projectId;
  useEffect(() => {
    if (!ended || !projectId) return;
    let alive = true;
    // Each button only shows once Labmoss knows that it can be done.
    api.continueInfo(runId).then((i) => { if (alive) setHow(i); }, () => { /* no Continue */ });
    api.researchOverview(projectId).then(async (o) => {
      const id = o.experiments.find((e) => e.id === o.bestId)?.runId;
      if (!id || id === runId) return;
      const b = await api.getRun(id);
      if (alive) setBest(b);
    }).catch(() => { /* no best run to compare with */ });
    return () => { alive = false; };
  }, [ended, projectId, runId]);

  if (!run || !ended || (carded && !how && !best && run.status !== "failed")) return null;
  const own = !how?.checkpoint || how.checkpoint.own;
  const step = how?.step != null ? ` from step ${how.step.toLocaleString()}` : "";
  const go = async () => {
    setBusy(true);
    setError(null);
    try {
      const next = await api.launchRun({ projectId: run.projectId, chatId, continueFrom: run.id });
      setAsking(false);
      useApp.getState().openRun(next.id);
    } catch (e) {
      setError(`Could not continue the run: ${errText(e)}`);
    } finally {
      setBusy(false);
    }
  };
  const fix = () => useComposerBridge.getState().insert(chatId, `Run ${run.id} failed. Find the cause in its log, fix it and test the fix with a short run.`);

  return (
    <section aria-label={`Next steps for ${runName(run)}`} className="animate-lf-fade space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        {how && !asking && (
          // A checkpoint from outside the run's folder needs a look first: the run page shows it.
          <Button size="sm" variant="secondary" title={how.note ?? undefined} onClick={() => (own ? setAsking(true) : useApp.getState().openRun(run.id))}>Continue the run{step}</Button>
        )}
        {run.status === "failed" && <Button size="sm" variant="secondary" onClick={fix}>Fix the error</Button>}
        {best && <Button size="sm" variant="secondary" onClick={() => setComparing(true)}>Compare with best</Button>}
        {!carded && <Button size="sm" variant="ghost" onClick={() => useApp.getState().openRun(run.id)}>Open run</Button>}
      </div>
      {asking && how && (
        <div data-perch="card" className="rounded-lg bg-surface px-4 py-3 shadow-sheet">
          <p className="text-ui text-fg">Continue {runName(run)}{step}?</p>
          <p className="mt-1 text-xs leading-relaxed text-fg-muted">
            {how.note} {run.backend === "kaggle" ? `It runs on Kaggle${run.gpu ? " and uses your weekly GPU quota" : ""}.` : "It runs on this PC."}
          </p>
          <div className="mt-2.5 flex justify-end gap-2">
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setAsking(false)}>Cancel</Button>
            <Button size="sm" variant="primary" loading={busy} onClick={() => void go()}>Continue run</Button>
          </div>
        </div>
      )}
      <ErrorNote error={error} />
      {comparing && best && (
        <Modal title="Compared with the best run" width="sm:max-w-[960px]" onClose={() => setComparing(false)}>
          <div className="-mx-5"><CompareRuns runs={[run, best]} /></div>
        </Modal>
      )}
    </section>
  );
}
