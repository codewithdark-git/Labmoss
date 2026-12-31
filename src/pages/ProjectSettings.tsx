// Settings that apply only to the current project: basics, where runs go, agent defaults,
// extra instructions for the agent, and removing the project from Labmoss.
// App-wide settings (theme, model providers, Kaggle account) live in Settings.
import { forgetPrompts } from "../lib/promptHistory";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { openPath } from "@tauri-apps/plugin-opener";
import { FolderOpen, ShieldCheck, TriangleAlert } from "lucide-react";
import {
  api, EFFORT_INFO, errText, KAGGLE_ACCELERATORS, PERMISSION_INFO,
  type Backend, type Effort, type HfStatus, type KaggleStatus, type PermissionMode, type PermissionRule, type Project, type ProjectSettings as Settings, type Provider,
} from "../lib/api";
import { useApp, type SettingsTab } from "../lib/store";
import {
  Button, ErrorNote, Input, Notice, PageHeader, Segmented, Select, SettingGroup, SettingRow, Status, Textarea, Toggle, Tooltip, cn, timeAgo,
} from "../components/ui";
import { InlineConfirm, TextButton } from "../components/setup/common";
import DatasetsSection from "../components/DatasetsSection";
import { BACKENDS, BACKENDS_LABEL, Modal } from "../components/dialog";

const PERMISSIONS: PermissionMode[] = ["plan", "ask", "auto", "yolo"];
const DEFAULT_ACCELERATOR = KAGGLE_ACCELERATORS[0].id;
const SEP = "\u0001";
const MAX_MODELS = 200;

interface Form {
  name: string;
  path: string;
  runCommand: string;
  backend: Backend;
  kaggleGpu: boolean;
  accelerator: string;
  /** "" = the app default; else `${providerId}${SEP}${model}` (model may be "" = that provider's default). */
  model: string;
  permission: PermissionMode;
  instructions: string;
  effort: Effort;
  hfRepo: string;
  hfAutoPush: boolean;
  autoresearch: boolean;
}

function toForm(p: Project): Form {
  const s = p.settings ?? { kaggleGpu: false, instructions: "" };
  const perm = s.defaultPermission && PERMISSIONS.includes(s.defaultPermission) ? s.defaultPermission : "ask";
  return {
    name: p.name,
    path: p.path,
    runCommand: p.runCommand ?? "",
    backend: BACKENDS.some((b) => b.id === p.defaultBackend) ? p.defaultBackend : "local",
    kaggleGpu: !!s.kaggleGpu,
    accelerator: s.kaggleAccelerator && KAGGLE_ACCELERATORS.some((a) => a.id === s.kaggleAccelerator) ? s.kaggleAccelerator : DEFAULT_ACCELERATOR,
    model: s.defaultProviderId ? `${s.defaultProviderId}${SEP}${s.defaultModel ?? ""}` : "",
    permission: perm,
    instructions: s.instructions ?? "",
    effort: s.defaultEffort ?? "medium",
    hfRepo: s.hfRepo ?? "",
    hfAutoPush: !!s.hfAutoPush,
    autoresearch: !!s.defaultAutoresearch || (s.defaultPermission as string | null | undefined) === "autoresearch",
  };
}

function toSettings(f: Form, prev: Settings | undefined): Settings {
  const [providerId, model] = f.model ? f.model.split(SEP) : ["", ""];
  return {
    ...(prev ?? {}),
    defaultProviderId: providerId || null,
    defaultModel: providerId && model ? model : null,
    defaultPermission: f.permission,
    defaultAutoresearch: f.autoresearch,
    kaggleGpu: f.kaggleGpu,
    // Keep the accelerator even when GPU is off, so turning GPU back on restores the choice.
    kaggleAccelerator: f.accelerator || null,
    instructions: f.instructions.trim(),
    defaultEffort: f.effort,
    hfRepo: f.hfRepo.trim() || null,
    hfAutoPush: f.hfAutoPush,
  };
}

export default function ProjectSettings() {
  const project = useApp((s) => s.projects.find((p) => p.id === s.projectId) ?? null);
  if (!project) return null;
  return <ProjectSettingsForm key={project.id} project={project} />;
}

function ProjectSettingsForm({ project }: { project: Project }) {
  const [saved, setSaved] = useState<Form>(() => toForm(project));
  const [form, setForm] = useState<Form>(saved);
  const [saving, setSaving] = useState(false);
  const [justSaved, setJustSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [providers, setProviders] = useState<Provider[] | null>(null);
  const [appDefaultProvider, setAppDefaultProvider] = useState<string | null>(null);
  const [kaggle, setKaggle] = useState<KaggleStatus | null>(null);
  // A Settings page the user asked to open while the form has invalid edits: confirm discarding them first.
  const [pendingTab, setPendingTab] = useState<SettingsTab | null>(null);

  useEffect(() => {
    let alive = true;
    // Load each independently: the Kaggle check can take seconds (it runs the CLI)
    // and must not hold back the model list.
    api.listProviders().then((p) => { if (alive) setProviders(p); }, () => { if (alive) setProviders([]); });
    api.getSettings().then((s) => {
      if (!alive) return;
      const d = s["builtin.providerId"];
      setAppDefaultProvider(typeof d === "string" && d ? d : null);
    }, () => {});
    api.kaggleStatus().then((k) => { if (alive) setKaggle(k); }, () => {});
    return () => { alive = false; };
  }, []);

  const set = (patch: Partial<Form>) => { setForm((f) => ({ ...f, ...patch })); setJustSaved(false); };
  const dirty = JSON.stringify(form) !== JSON.stringify(saved);

  const nameError = !form.name.trim() ? "Give the project a name." : null;
  const pathError = !form.path.trim() ? "Choose the project folder." : null;
  const valid = !nameError && !pathError;

  /** Saves the form; true when it was saved (or there was nothing to save). */
  const save = async (e?: FormEvent): Promise<boolean> => {
    e?.preventDefault();
    if (!dirty) return true;
    if (!valid) return false;
    setSaving(true);
    setError(null);
    try {
      // The research goal is edited on the Research page and by the agent: take the stored one.
      const fresh = (await api.listProjects().catch(() => [])).find((x) => x.id === project.id);
      const p = await api.saveProject({
        id: project.id,
        name: form.name.trim(),
        path: form.path.trim(),
        runCommand: form.runCommand.trim(),
        defaultBackend: form.backend,
        settings: { ...toSettings(form, project.settings), goal: fresh ? fresh.settings?.goal ?? null : project.settings?.goal ?? null },
      });
      // Refresh the sidebar and everyone reading the project; keep this form in sync.
      useApp.setState((s) => ({ projects: s.projects.map((x) => (x.id === p.id ? p : x)) }));
      const next = toForm(p);
      setSaved(next);
      setForm(next);
      setJustSaved(true);
      return true;
    } catch (err) {
      setError(errText(err));
      return false;
    } finally {
      setSaving(false);
    }
  };

  // Opening another settings page unmounts this form: save valid edits first, or confirm discarding them.
  const leave = async (tab: SettingsTab) => {
    if (dirty) {
      if (valid) {
        if (!(await save())) return;
      } else {
        setPendingTab(tab);
        return;
      }
    }
    useApp.getState().openSettings(tab);
  };

  // Ctrl+S saves.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") { e.preventDefault(); void save(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader title="Project settings" width={680} />
      <form onSubmit={save} className="flex min-h-0 flex-1 flex-col">
        <div className="lf-page-scroll min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto max-w-[680px] animate-lf-fade space-y-8 px-6 pb-10 pt-2">
            <BasicsSection form={form} set={set} nameError={nameError} pathError={pathError} savedPath={saved.path} />
            <ComputeSection form={form} set={set} kaggle={kaggle} leave={leave} />
            <AgentSection form={form} set={set} providers={providers} appDefaultProvider={appDefaultProvider} leave={leave} />
            <RulesSection projectId={project.id} />
            <HubSection form={form} set={set} projectName={form.name} leave={leave} />
            <SettingGroup title="Instructions">
              <SettingRow
                label="Project instructions"
                htmlFor="lf-instructions"
                description="Added to the agent's instructions here. The goal, conventions, datasets, or what not to touch."
                below={
                  <>
                    <Textarea
                      id="lf-instructions"
                      rows={7}
                      value={form.instructions}
                      onChange={(e) => set({ instructions: e.target.value })}
                      placeholder={"e.g. The goal is to beat 0.82 validation accuracy.\nUse the data in ./data and never modify it.\nPrefer small smoke tests (1 epoch) before long runs."}
                      aria-label="Project instructions for the agent"
                      className="resize-y"
                    />
                    {form.instructions.trim() && (
                      <p className="tabular text-xs text-fg-subtle">{form.instructions.trim().length.toLocaleString()} characters</p>
                    )}
                  </>
                }
              />
            </SettingGroup>
            <DatasetsSection projectId={project.id} />
            <RemoveSection project={project} />
          </div>
        </div>

        <div className="shadow-[0_-1px_0_var(--lf-border)]">
          <div className="mx-auto flex min-h-14 max-w-[680px] items-center gap-2 px-6 py-2">
            <div className="min-w-0 flex-1 text-xs">
              {error ? (
                <ErrorNote error={error} />
              ) : !valid ? (
                <Status tone="bad">{nameError ?? pathError}</Status>
              ) : dirty ? (
                <Status tone="warn">Unsaved changes</Status>
              ) : justSaved ? (
                <Status tone="good" detail="New chats and runs use these settings" className="animate-lf-fade">Saved</Status>
              ) : null}
            </div>
            {dirty && <Button type="button" variant="ghost" onClick={() => { setForm(saved); setError(null); }} disabled={saving}>Discard</Button>}
            <Tooltip content="Save" shortcut={["Ctrl", "S"]} align="end">
              <Button type="submit" variant="primary" loading={saving} disabled={!dirty || !valid}>
                Save
              </Button>
            </Tooltip>
          </div>
        </div>
      </form>
      {pendingTab && (
        <Modal
          title="Discard unsaved changes?"
          onClose={() => setPendingTab(null)}
          footer={
            <>
              <Button variant="ghost" onClick={() => setPendingTab(null)} autoFocus>Cancel</Button>
              <Button variant="danger" onClick={() => { const tab = pendingTab; setPendingTab(null); useApp.getState().openSettings(tab); }}>
                Discard changes
              </Button>
            </>
          }
        >
          <p className="text-ui leading-relaxed text-fg-muted">
            {nameError ?? pathError} Until then these edits cannot be saved, and leaving discards them.
          </p>
        </Modal>
      )}
    </div>
  );
}

// ---------- sections ----------

type SetForm = (patch: Partial<Form>) => void;
/** Opens a Settings page, saving (or confirming the loss of) unsaved project edits first. */
type Leave = (tab: SettingsTab) => Promise<void>;

function BasicsSection({
  form, set, nameError, pathError, savedPath,
}: { form: Form; set: SetForm; nameError: string | null; pathError: string | null; savedPath: string }) {
  const [msg, setMsg] = useState<string | null>(null);
  const browse = async () => {
    setMsg(null);
    try {
      const picked = await openDialog({ directory: true, multiple: false, title: "Choose the project folder", defaultPath: form.path || undefined });
      if (typeof picked === "string" && picked) set({ path: picked });
    } catch (e) {
      setMsg(`Could not open the folder picker: ${errText(e)}. Type the path instead.`);
    }
  };
  const openFolder = async () => {
    setMsg(null);
    try { await openPath(savedPath); } catch (e) { setMsg(`Could not open the folder: ${errText(e)}`); }
  };
  return (
    <SettingGroup title="General">
      <SettingRow label="Name" htmlFor="lf-proj-name">
        <Input
          id="lf-proj-name"
          value={form.name}
          onChange={(e) => set({ name: e.target.value })}
          aria-invalid={!!nameError}
          className={cn("w-64", nameError && "border-danger/60")}
        />
      </SettingRow>
      <SettingRow
        label="Folder"
        htmlFor="lf-proj-path"
        description="Runs on this PC work in this folder itself; runs on Kaggle get a copy of it."
        below={
          <>
            <div className="flex gap-2">
              <Input
                id="lf-proj-path"
                value={form.path}
                onChange={(e) => set({ path: e.target.value })}
                className={cn("font-mono text-xs", pathError && "border-danger/60")}
                spellCheck={false}
                aria-invalid={!!pathError}
              />
              <Button type="button" onClick={() => void browse()}>Change…</Button>
              <Tooltip content="Open in File Explorer">
                <Button type="button" variant="ghost" onClick={() => void openFolder()} disabled={!savedPath}>
                  <FolderOpen className="size-3.5" /> Open
                </Button>
              </Tooltip>
            </div>
            {msg && <ErrorNote error={msg} />}
          </>
        }
      />
      <SettingRow
        label="Run command"
        htmlFor="lf-proj-cmd"
        description={<>Used when a run names no command. Scripts report metrics by printing <code className="font-mono">{'::lf:: {"step": 1, "loss": 0.9}'}</code>.</>}
        below={
          <Input id="lf-proj-cmd" value={form.runCommand} onChange={(e) => set({ runCommand: e.target.value })} placeholder="python train.py" className="font-mono text-xs" spellCheck={false} />
        }
      />
    </SettingGroup>
  );
}

function ComputeSection({ form, set, kaggle, leave }: { form: Form; set: SetForm; kaggle: KaggleStatus | null; leave: Leave }) {
  const isKaggle = form.backend === "kaggle";
  const current = BACKENDS.find((b) => b.id === form.backend) ?? BACKENDS[0];
  return (
    <SettingGroup title="Environment">
      <SettingRow label={BACKENDS_LABEL} labelId="lf-backend" description={current.hint} align="start">
        <Segmented<Backend>
          value={form.backend}
          onChange={(b) => set({ backend: b })}
          labelledBy="lf-backend"
          items={BACKENDS.map((b) => ({ id: b.id, label: b.label }))}
        />
      </SettingRow>
      {isKaggle && (
        <div className="animate-lf-fade">
          {kaggle && !kaggle.configured && (
            <SettingRow label="Kaggle account" description="Kaggle runs need a connected account.">
              <Status tone="warn">Not connected</Status>
              <Button type="button" size="sm" onClick={() => void leave("compute")}>Connect Kaggle</Button>
            </SettingRow>
          )}
          <SettingRow label="Use a GPU" description="GPU runs use your weekly Kaggle GPU time (about 30 h a week). CPU runs use none.">
            <Toggle checked={form.kaggleGpu} onChange={(v) => set({ kaggleGpu: v })} label="Use a Kaggle GPU" />
          </SettingRow>
          {form.kaggleGpu && (
            <SettingRow label="GPU type" htmlFor="lf-accel" description="2 × T4 is Kaggle's standard GPU. Kaggle gives L4 only for some competitions, so a run asking for it may never start." className="animate-lf-fade">
              <Select id="lf-accel" value={form.accelerator} onChange={(e) => set({ accelerator: e.target.value })} className="w-48">
                {KAGGLE_ACCELERATORS.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}
              </Select>
            </SettingRow>
          )}
        </div>
      )}
    </SettingGroup>
  );
}

function AgentSection({
  form, set, providers, appDefaultProvider, leave,
}: { form: Form; set: SetForm; providers: Provider[] | null; appDefaultProvider: string | null; leave: Leave }) {
  const enabled = useMemo(() => (providers ?? []).filter((p) => p.enabled), [providers]);
  const appDefault = enabled.find((p) => p.id === appDefaultProvider) ?? enabled[0] ?? null;
  const known = !form.model || !providers || enabled.some((p) => form.model.startsWith(`${p.id}${SEP}`));
  return (
    <SettingGroup title="Agent defaults" description="What new chats here start with. Each chat can change them next to the message box.">
      <SettingRow
        label="Model"
        htmlFor="lf-proj-model"
        description={enabled.length === 0 && providers
          ? <>No model provider yet. <TextButton className="relative after:absolute after:-inset-1" onClick={() => void leave("providers")}>Add provider</TextButton></>
          : "From the providers in Settings → Model providers."}
        below={
          <Select id="lf-proj-model" value={form.model} onChange={(e) => set({ model: e.target.value })} disabled={!providers}>
            <option value="">
              Same as the app{appDefault ? ` (${appDefault.name}${appDefault.defaultModel ? ` · ${appDefault.defaultModel}` : ""})` : ""}
            </option>
            {!known && <option value={form.model}>{form.model.split(SEP)[1] || "Saved model"} (provider removed or disabled)</option>}
            {enabled.map((p) => {
              const models = [...new Set([...(p.defaultModel ? [p.defaultModel] : []), ...p.models])].slice(0, MAX_MODELS);
              return (
                <optgroup key={p.id} label={p.name}>
                  <option value={`${p.id}${SEP}`}>{p.name}: its default model{p.defaultModel ? ` (${p.defaultModel})` : ""}</option>
                  {models.map((m) => <option key={m} value={`${p.id}${SEP}${m}`}>{m}</option>)}
                </optgroup>
              );
            })}
          </Select>
        }
      />
      <SettingRow
        label="Permission"
        labelId="lf-perm"
        description={PERMISSION_INFO[form.permission].hint}
        below={
          <>
            <Segmented<PermissionMode>
              value={form.permission}
              onChange={(m) => set({ permission: m })}
              labelledBy="lf-perm"
              items={PERMISSIONS.map((m) => ({ id: m, label: PERMISSION_INFO[m].label }))}
            />
            {form.permission === "yolo" && (
              <Notice tone="warn" icon={<TriangleAlert />}>YOLO never asks: the agent can run any shell command and spend Kaggle GPU time on its own.</Notice>
            )}
          </>
        }
      />
      <SettingRow label="AutoResearch" description="Start new chats with AutoResearch on.">
        <Toggle checked={form.autoresearch} onChange={(v) => set({ autoresearch: v })} label="Start new chats with AutoResearch on" />
      </SettingRow>
      <SettingRow
        label="Effort"
        labelId="lf-effort"
        description={EFFORT_INFO[form.effort].hint}
        below={
          <Segmented<Effort>
            value={form.effort}
            onChange={(e) => set({ effort: e })}
            labelledBy="lf-effort"
            items={(Object.keys(EFFORT_INFO) as Effort[]).map((e) => ({ id: e, label: EFFORT_INFO[e].label, title: EFFORT_INFO[e].hint }))}
          />
        }
      />
    </SettingGroup>
  );
}

/** What the user allowed for good here ("Always allow" on an approval). */
function RulesSection({ projectId }: { projectId: string }) {
  const [rules, setRules] = useState<PermissionRule[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    // A core without rules (an older one) has no such list: then there is nothing to show here.
    api.listPermissionRules(projectId).then((r) => { if (alive) setRules(r); }, (e) => { if (alive && !/not found/i.test(errText(e))) setError(`Could not read the allowed actions: ${errText(e)}`); });
    return () => { alive = false; };
  }, [projectId]);
  if (!rules && !error) return null;
  const remove = async (id: string) => {
    setBusy(id);
    setError(null);
    try {
      await api.deletePermissionRule(projectId, id);
      setRules((r) => (r ?? []).filter((x) => x.id !== id));
    } catch (e) {
      setError(`Could not remove it: ${errText(e)}`);
    } finally {
      setBusy(null);
    }
  };
  return (
    <SettingGroup title="Always allowed" description="The agent does these in this project without asking. Everything else follows the permission of the chat.">
      {rules?.length === 0 && (
        <div className="mt-2 flex items-start gap-3 rounded-lg bg-surface px-4 py-3 shadow-sheet">
          <ShieldCheck aria-hidden className="mt-0.5 size-4 shrink-0 text-fg-subtle" />
          <div className="text-xs leading-relaxed text-fg-muted">
            <p className="text-ui font-medium text-fg">Nothing is always allowed yet</p>
            <p>When the agent asks to run a command, choose “Always allow in this project” and it is listed here.</p>
          </div>
        </div>
      )}
      {!!rules?.length && (
        <ul className="divide-y divide-border">
          {rules.map((r) => (
            <li key={r.id} className="flex min-h-11 items-center gap-4 py-2">
              <div className="min-w-0 flex-1">
                <p className="text-ui text-fg [overflow-wrap:anywhere]">{r.label}</p>
                <p className="text-xs text-fg-subtle">{r.tool === "launch_run" ? "Launching a run" : r.tool === "continue_run" ? "Continuing a run" : r.tool === "run_shell" ? "Shell command" : r.tool.replace(/_/g, " ")} · allowed {timeAgo(r.createdAt)}</p>
              </div>
              <Button type="button" size="sm" variant="ghost" loading={busy === r.id} disabled={!!busy} aria-label={`Remove ${r.label}`} onClick={() => void remove(r.id)}>Remove</Button>
            </li>
          ))}
        </ul>
      )}
      <ErrorNote error={error} />
    </SettingGroup>
  );
}

function HubSection({ form, set, projectName, leave }: { form: Form; set: SetForm; projectName: string; leave: Leave }) {
  const [hf, setHf] = useState<HfStatus | null>(null);
  useEffect(() => { api.hfStatus().then(setHf, () => setHf(null)); }, []);
  const slug = projectName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "project";
  const fallback = hf?.user ? `${hf.user}/labmoss-${slug}` : "you/labmoss-" + slug;
  return (
    <SettingGroup title="Hugging Face Hub">
      {hf && !hf.configured && (
        <SettingRow label="Hugging Face account" description="Pushing runs needs a connected account.">
          <Status tone="warn">Not connected</Status>
          <Button type="button" size="sm" onClick={() => void leave("huggingface")}>Connect Hugging Face</Button>
        </SettingRow>
      )}
      <SettingRow
        label="Repository"
        htmlFor="lf-hf-repo"
        description={<>The run card, metrics, log and checkpoints (never the code) go to <code className="font-mono">runs/&lt;run id&gt;/</code>. Empty uses <code className="font-mono">{fallback}</code>.</>}
        below={
          <Input id="lf-hf-repo" value={form.hfRepo} onChange={(e) => set({ hfRepo: e.target.value })} placeholder={fallback} spellCheck={false} className="font-mono text-xs" />
        }
      />
      <SettingRow label="Push successful runs automatically" description="Outputs over 20 GB are skipped; push those from the run page.">
        <Toggle checked={form.hfAutoPush} onChange={(v) => set({ hfAutoPush: v })} label="Push successful runs automatically" />
      </SettingRow>
    </SettingGroup>
  );
}

function RemoveSection({ project }: { project: Project }) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const removeRef = useRef<HTMLButtonElement>(null);
  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.deleteProject(project.id);
      forgetPrompts({ projectId: project.id });
      try { localStorage.removeItem("lf.project"); } catch { /* ignore */ }
      useApp.setState({ chatId: null, runId: null, projectId: null });
      await useApp.getState().refreshProjects();
      useApp.getState().closeProject();
    } catch (e) {
      setError(errText(e));
      setBusy(false);
    }
  };
  return (
    <SettingGroup>
      {confirm ? (
        <InlineConfirm
          className="min-h-8 py-2.5"
          question={`Remove “${project.name}”?`}
          consequence="Its chats and run history are deleted for good. The folder and your files stay on disk."
          verb="Remove project"
          busy={busy}
          onConfirm={() => void remove()}
          onCancel={() => setConfirm(false)}
          returnFocus={() => removeRef.current}
        />
      ) : (
        <SettingRow label="Remove project" description="Deletes its chats and run history from Labmoss. The folder and your files stay on disk.">
          <Button ref={removeRef} type="button" variant="secondary" tone="danger" size="sm" onClick={() => setConfirm(true)}>Remove…</Button>
        </SettingRow>
      )}
      <ErrorNote error={error} />
    </SettingGroup>
  );
}
