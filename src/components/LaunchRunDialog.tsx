// Launch a tracked run: on this PC in the project folder, on Kaggle from a copy of it.
// Defaults come from the project's settings (Runs on, Kaggle GPU on/off, accelerator).
// Only the chosen compute is talked about: a local run shows nothing about Kaggle.
import { runLabel, useLive } from "../lib/status";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { SWEEP_MAX, expandSweep, oneLine } from "../lib/sweep";
import { TriangleAlert, CircleCheck, Cpu, Info, Zap } from "lucide-react";
import {
  api, errText, KAGGLE_ACCELERATORS,
  type Backend, type GoogleStatus, type KaggleStatus, type Project, type Run, type SystemReport,
} from "../lib/api";
import { useApp, type SettingsTab } from "../lib/store";
import { Button, Collapse, ErrorNote, Field, Input, Notice, Select, Skeleton, Textarea } from "./ui";
import { BACKENDS, BACKENDS_LABEL, ChoiceCard as Choice, ChoiceGroup, Modal } from "./dialog";
import { backendLabel } from "../lib/labels";
import { QuotaMeter, quotaInfo, useKaggleQuota } from "./setup/ComputeSetup";
import { GOOGLE_ENABLED } from "../lib/features";

type Hint = { tone: "good" | "warn" | "info"; text: string; fix?: { label: string; tab: SettingsTab } };

const DEFAULT_ACCELERATOR = KAGGLE_ACCELERATORS[0].id;

/** What was typed in a form that was closed without launching, per project and run; kept while the app is open. */
interface Draft { command: string; note: string }
const drafts = new Map<string, Draft>();

export default function LaunchRunDialog({
  project, onClose, onLaunched, chatId, initial,
}: {
  project: Project; onClose: () => void; chatId?: string;
  /** A run to start again with changes: its command, place and note fill the form. */
  initial?: Run;
  /** `all` is set when the command had choices and started several runs. */
  onLaunched: (r: Run, all?: Run[]) => void;
}) {
  const settings = project.settings;
  const initialBackend: Backend = BACKENDS.some((b) => b.id === project.defaultBackend) ? project.defaultBackend : "local";
  const again = initial && BACKENDS.some((b) => b.id === initial.backend) ? (initial.backend as Backend) : null;
  const [backend, setBackend] = useState<Backend>(initialBackend !== "local" ? initialBackend : again ?? initialBackend);
  const fresh: Draft = { command: initial?.command ?? project.runCommand ?? "", note: runLabel(initial ?? {}) ?? "" };
  const draftKey = `${project.id}:${initial?.id ?? ""}`;
  const [kept, setKept] = useState(() => drafts.get(draftKey) ?? null);
  const [command, setCommand] = useState(kept?.command ?? fresh.command);
  // GPU choice is kept per place: Kaggle GPU spends weekly quota, a local GPU costs nothing.
  const [gpuPicked, setGpuLocal] = useState<boolean | null>(again === "local" ? initial!.gpu !== false : null);
  // The live readings know this PC's GPU at once; the full check below takes seconds.
  const liveGpu = useLive((s) => (s.compute ? s.compute.gpus[0]?.name ?? "" : null));
  const gpuLocal = gpuPicked ?? liveGpu !== "";
  const [gpuKaggle, setGpuKaggle] = useState(again === "kaggle" ? !!initial!.gpu : !!settings?.kaggleGpu);
  const [accelerator, setAccelerator] = useState(
    KAGGLE_ACCELERATORS.some((a) => a.id === settings?.kaggleAccelerator) ? settings!.kaggleAccelerator! : DEFAULT_ACCELERATOR,
  );
  const [note, setNote] = useState(kept?.note ?? fresh.note);
  // A click outside or Escape closes the form, but what was typed is there again the next time.
  const keep = () => {
    if (command.trim() !== fresh.command.trim() || note.trim() !== fresh.note.trim()) drafts.set(draftKey, { command, note });
    else drafts.delete(draftKey);
    onClose();
  };
  const startOver = () => { drafts.delete(draftKey); setKept(null); setCommand(fresh.command); setNote(fresh.note); };
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [sys, setSys] = useState<SystemReport | null>(null);
  const [kaggle, setKaggle] = useState<KaggleStatus | null>(null);
  const [google, setGoogle] = useState<GoogleStatus | null>(null);
  const [checked, setChecked] = useState({ sys: false, kaggle: false, google: !GOOGLE_ENABLED });

  const isKaggle = backend === "kaggle";
  // Only what this place needs is waited for.
  const checking = !(isKaggle ? checked.kaggle : backend === "local" ? checked.sys : checked.google);
  const gpu = isKaggle ? gpuKaggle : gpuLocal;
  const setGpu = isKaggle ? setGpuKaggle : setGpuLocal;
  const kaggleGpuRun = isKaggle && gpu;
  const quota = useKaggleQuota(kaggleGpuRun && !!kaggle?.configured);

  useEffect(() => {
    let alive = true;
    const read = <T,>(what: keyof typeof checked, p: Promise<T>, set: (v: T) => void) =>
      p.then((v) => { if (alive) set(v); }).catch(() => { /* shown as unknown */ }).finally(() => { if (alive) setChecked((c) => ({ ...c, [what]: true })); });
    void read("sys", api.systemCheck(), setSys);
    void read("kaggle", api.kaggleStatus(), setKaggle);
    if (GOOGLE_ENABLED) void read("google", api.googleStatus(), setGoogle);
    return () => { alive = false; };
  }, []);

  const cudaGpu = sys?.gpus.find((g) => g.cuda);
  const hints: Hint[] = [];
  if (!checking) {
    if (backend === "local") {
      if (sys && !sys.python.found) hints.push({ tone: "warn", text: "Python was not found. Install Python 3 or pick an interpreter so local runs can start.", fix: { label: "Choose Python", tab: "general" } });
      if (gpu && cudaGpu && sys?.python.found && sys.python.torch && sys.python.torchCuda === false) {
        hints.push({ tone: "warn", text: `PyTorch ${sys.python.torch} is installed without CUDA, so the run will use the CPU. Install a CUDA build of torch to use the GPU.` });
      }
    } else if (isKaggle) {
      if (!kaggle?.configured) hints.push({ tone: "warn", text: "Kaggle is not connected yet. Add your Kaggle username and API key once, in Settings.", fix: { label: "Connect Kaggle", tab: "compute" } });
      else if (!kaggle.cliInstalled) hints.push({ tone: "warn", text: "The Kaggle command-line tool is not installed. Install it in Settings → Kaggle.", fix: { label: "Install CLI", tab: "compute" } });
      else hints.push({ tone: "good", text: `Ready. Runs as a private notebook in ${kaggle.username ? `${kaggle.username}'s` : "your"} Kaggle account.` });
      if (kaggle?.configured && gpu && quota.quota) {
        const q = quotaInfo(quota.quota);
        if (q.level === "out") hints.push({ tone: "warn", text: "Your Kaggle GPU time for this week is used up. The notebook will not get a GPU: switch to CPU or wait for the weekly reset." });
        else if (q.level === "low") hints.push({ tone: "warn", text: `Only about ${q.leftH! < 1 ? `${Math.round(q.leftH! * 60)} min` : `${q.leftH!.toFixed(1)} h`} of Kaggle GPU time is left this week. A long run may be stopped when it runs out.` });
      }
      hints.push({ tone: "info", text: "The log streams in while the notebook runs. The project folder must be under 400 MB." });
    } else if (backend === "colab") {
      if (!google?.signedIn) hints.push({ tone: "warn", text: "Sign in with Google first: Colab runs are synced through your Google Drive.", fix: { label: "Sign in", tab: "google" } });
      else hints.push({ tone: "good", text: `Drive: ${google.email ?? "signed in"}.` });
      hints.push({ tone: "info", text: "Colab opens in your browser. Pick a GPU runtime there, then press Runtime → Run all." });
    }
  }

  const gpuBlurb = isKaggle
    ? "Uses your weekly Kaggle GPU time"
    : cudaGpu?.name || liveGpu || (checking && liveGpu == null ? "Checking this PC" : "No NVIDIA GPU found: uses the CPU");
  const cpuBlurb = isKaggle ? "Uses no GPU time" : "The run cannot see the GPU";

  const variants = useMemo(() => expandSweep(command.trim()), [command]);
  const many = variants ? variants.length : SWEEP_MAX + 1;
  const [sent, setSent] = useState(0);
  const blocking = !checking && ((isKaggle && !kaggle?.configured) || (backend === "colab" && !google?.signedIn));

  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    // Enter in a field submits the form too; never start a second run while one is being launched.
    if (busy) return;
    const cmd = command.trim();
    if (!cmd) return setError("Enter the command to run, for example: python train.py --epochs 1");
    if (blocking) return;
    if (!variants) return setError(`That is more than ${SWEEP_MAX} runs. Use fewer choices.`);
    setBusy(true);
    setError(null);
    const started: Run[] = [];
    try {
      // One after the other, so they queue in the order written.
      for (const v of variants) {
        started.push(await api.launchRun({
          projectId: project.id, backend, command: v.command, gpu, chatId,
          accelerator: kaggleGpuRun ? accelerator : undefined,
          note: [note.trim(), v.label].filter(Boolean).join(": ") || undefined,
        }));
        setSent(started.length);
      }
      drafts.delete(draftKey);
      onLaunched(started[0], started.length > 1 ? started : undefined);
    } catch (err) {
      // Runs that did start keep running: show them instead of hiding them behind the error.
      if (started.length) onLaunched(started[0], started);
      else setError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  const goFix = (tab: SettingsTab) => {
    keep();
    useApp.getState().openSettings(tab);
  };

  return (
    <Modal
      title={initial ? "Run again" : "New run"}
      onClose={keep}
      footer={
        <>
          <span className="mr-auto min-w-0 truncate text-xs text-fg-subtle" title={project.path}>{backend === "local" ? "Runs in the project folder" : "Starts from a copy of the project folder"}</span>
          <Button variant="ghost" onClick={() => { drafts.delete(draftKey); onClose(); }}>Cancel</Button>
          <Button variant="primary" loading={busy} disabled={blocking || !variants} onClick={() => submit()}>
            {busy && many > 1 ? `Started ${sent} of ${many}` : many > 1 && variants ? `Launch ${many} runs` : "Launch run"}
          </Button>
        </>
      }
    >
      <form onSubmit={submit} className="space-y-5">
        {kept && (
          <Notice role="status" action={<Button size="sm" variant="ghost" onClick={startOver}>Start over</Button>}>
            This is what you typed before you closed the form.
          </Notice>
        )}
        <Field label="Command" hint={many > 1 ? undefined : <>To try several values at once, write them in braces: <span className="font-mono">--lr {"{1e-3,3e-4}"}</span></>}>
          {/* Grows with the command. It stays one command line, so Enter launches and a pasted line break becomes a space. */}
          <Textarea
            rows={1} value={command} onChange={(e) => setCommand(oneLine(e.target.value))} placeholder="python train.py" spellCheck={false} autoFocus
            onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); void submit(); } }}
            className="block max-h-48 min-h-8 resize-none overflow-y-auto py-1.5 font-mono text-xs leading-5 [field-sizing:content] [overflow-wrap:anywhere]"
          />
        </Field>
        {many > 1 && (
          <div className="-mt-3 animate-lf-fade rounded-lg bg-surface-2 px-3 py-2 text-xs">
            {!variants ? (
              <span className="text-danger">That is more than {SWEEP_MAX} runs. Use fewer choices.</span>
            ) : (
              <>
                <div className="pb-1 text-fg-muted">
                  {many} runs, one per combination.{" "}
                  {backend === "kaggle" ? "They go to Kaggle one at a time." : gpu ? "On this PC, GPU runs go one at a time." : "On this PC they start together: check that it has the memory."}
                </div>
                {backend === "local" && (
                  <div className="pb-1 text-fg-subtle">
                    They share the project folder. Save checkpoints under the folder in the <span className="font-mono">LF_OUT</span> variable, or they overwrite each other.
                  </div>
                )}
                <ul className="max-h-24 overflow-y-auto font-mono text-micro leading-5 text-fg-subtle">
                  {variants.map((v) => <li key={v.label} className="truncate">{v.label}</li>)}
                </ul>
              </>
            )}
          </div>
        )}

        <div className="space-y-1.5">
          <div className="text-xs font-medium text-fg-muted" id="lf-where">{BACKENDS_LABEL}</div>
          {/* Branch on the backend the run will really use: a remote default that is turned off falls back to this PC. */}
          {initialBackend !== "local" ? (
            <Notice>
              <span className="font-medium text-fg">{backendLabel(initialBackend)}.</span> This project runs remotely,
              so nothing runs on this PC. Change Runs on in Project settings.
            </Notice>
          ) : (
            <ChoiceGroup labelledBy="lf-where" columns={BACKENDS.length === 3 ? 3 : 2}>
              {BACKENDS.map((b) => (
                <Choice key={b.id} checked={backend === b.id} onClick={() => setBackend(b.id)} icon={b.icon} label={b.label} blurb={b.blurb} />
              ))}
            </ChoiceGroup>
          )}
        </div>

        {backend !== "colab" && (
          <div>
            <div className="mb-1.5 text-xs font-medium text-fg-muted" id="lf-hw">Hardware</div>
            <ChoiceGroup labelledBy="lf-hw" columns={2}>
              <Choice checked={gpu} onClick={() => setGpu(true)} icon={Zap} label="GPU" blurb={gpuBlurb} />
              <Choice checked={!gpu} onClick={() => setGpu(false)} icon={Cpu} label="CPU only" blurb={cpuBlurb} />
            </ChoiceGroup>
            {/* Kaggle GPU details open in place; closed, they are inert and take no room. */}
            <Collapse open={kaggleGpuRun}>
              <div className="mt-2 space-y-3 rounded-lg bg-surface-2 p-3">
                <Field label="Kaggle GPU">
                  <Select value={accelerator} onChange={(e) => setAccelerator(e.target.value)}>
                    {KAGGLE_ACCELERATORS.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}
                  </Select>
                </Field>
                {kaggle?.configured && (
                  quota.loading && !quota.quota ? (
                    <div role="status" className="space-y-1.5" aria-label="Reading your weekly GPU time">
                      <Skeleton className="h-3 w-1/2" /><Skeleton className="h-1.5 w-full rounded-full" />
                    </div>
                  ) : quota.quota ? (
                    <QuotaMeter quota={quota.quota} compact />
                  ) : (
                    <div className="text-xs text-fg-muted">{quota.error ?? "Weekly GPU time unknown."}</div>
                  )
                )}
              </div>
            </Collapse>
          </div>
        )}

        <Field label="Note" hint="Optional. What this run tests; shown in the runs list and to the agent.">
          <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="baseline, lr=3e-4" />
        </Field>

        {checking ? (
          <div role="status" className="space-y-2 py-0.5" aria-label="Checking that everything is ready">
            <Skeleton className="h-3 w-2/3" /><Skeleton className="h-3 w-1/2" />
          </div>
        ) : hints.length > 0 && (
          <div className="animate-lf-fade space-y-2">
            {/* Problems are notices with their fix; good news and tips stay quiet lines under them. */}
            {hints.filter((h) => h.tone === "warn").map((h, i) => (
              <Notice
                key={`w${i}`}
                tone="warn"
                icon={<TriangleAlert />}
                action={h.fix && <Button size="sm" onClick={() => goFix(h.fix!.tab)}>{h.fix.label}</Button>}
              >
                {h.text}
              </Notice>
            ))}
            {hints.filter((h) => h.tone !== "warn").map((h, i) => (
              <div key={`i${i}`} className="flex items-start gap-2 text-xs leading-relaxed text-fg-muted">
                {h.tone === "good"
                  ? <CircleCheck className="mt-[3px] size-3.5 shrink-0 text-good" aria-hidden />
                  : <Info className="mt-[3px] size-3.5 shrink-0 text-fg-subtle" aria-hidden />}
                <span className="min-w-0 flex-1">{h.text}</span>
              </div>
            ))}
          </div>
        )}
        <ErrorNote error={error} />
        <button type="submit" className="hidden" aria-hidden tabIndex={-1} disabled={busy || blocking} />
      </form>
    </Modal>
  );
}
