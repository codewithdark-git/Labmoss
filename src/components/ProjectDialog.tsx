// Create a project: a folder, a name, and optionally a run command and where runs go ("Runs on").
// Everything else (agent defaults, instructions, removing the project) lives in Project settings.
import { useState, type FormEvent } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { FolderOpen } from "lucide-react";
import { api, errText, type Backend, type Project } from "../lib/api";
import { Button, Collapse, ErrorNote, Field, Input, Notice, Toggle } from "./ui";
import { BACKENDS, BACKENDS_LABEL, ChoiceCard, ChoiceGroup, Modal } from "./dialog";

// Modal, ChoiceGroup, ChoiceCard and the BACKENDS copy live in dialog.tsx; re-exported for old imports.
export { BACKENDS, BACKENDS_LABEL, ChoiceCard, ChoiceGroup, Modal } from "./dialog";

function baseName(path: string) {
  const parts = path.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || "";
}

/** New project. Edits to an existing project happen in Project settings. */
export default function ProjectDialog({
  onClose, onSaved,
}: { onClose: () => void; onSaved: (p: Project) => void }) {
  const [name, setName] = useState("");
  const [path, setPath] = useState("");
  const [runCommand, setRunCommand] = useState("");
  const [backend, setBackend] = useState<Backend>("local");
  const [kaggleGpu, setKaggleGpu] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const browse = async () => {
    setError(null);
    try {
      const picked = await openDialog({ directory: true, multiple: false, title: "Choose the project folder", defaultPath: path || undefined });
      if (typeof picked === "string" && picked) {
        setPath(picked);
        if (!name.trim()) setName(baseName(picked));
      }
    } catch (e) {
      setError(`Could not open the folder picker: ${errText(e)}. Type the path instead.`);
    }
  };

  const [missing, setMissing] = useState<string | null>(null);
  const submit = async (e?: FormEvent, createFolder = false) => {
    e?.preventDefault();
    // Enter in a field and a click on Create can both land here; create the project once.
    if (saving) return;
    const n = name.trim(), p = path.trim();
    if (!n) return setError("Give the project a name.");
    if (!p) return setError("Choose the project folder (Browse) or type its full path, for example C:\\research\\my-model.");
    setSaving(true);
    setError(null);
    setMissing(null);
    try {
      const saved = await api.saveProject({
        name: n, path: p, runCommand: runCommand.trim(), defaultBackend: backend, createFolder,
        // Omitting settings uses the defaults; send them only when the GPU switch is on.
        settings: kaggleGpu ? { kaggleGpu, instructions: "" } : undefined,
      });
      onSaved(saved);
    } catch (err) {
      const why = errText(err);
      if (why.startsWith("This folder does not exist")) setMissing(p);
      else setError(why);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      title="New project"
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={saving} onClick={() => submit()}>Create project</Button>
        </>
      }
    >
      <form onSubmit={submit} className="space-y-5">
        <Field label="Folder" hint="The agent works in this folder, and so do runs on this PC: what your script writes ends up here. Kaggle runs get a copy.">
          <div className="flex gap-2">
            <Input value={path} onChange={(e) => setPath(e.target.value)} placeholder="C:\research\my-model" className="min-w-0 flex-1 font-mono text-xs" spellCheck={false} autoFocus title={path || undefined} />
            <Button type="button" onClick={browse} className="shrink-0"><FolderOpen className="size-3.5" aria-hidden /> Browse</Button>
          </div>
        </Field>
        <Field label="Name">
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="nanoGPT ablations" />
        </Field>
        <Field label="Run command" hint="Optional. What a run executes by default; you can edit it for each run.">
          <Input value={runCommand} onChange={(e) => setRunCommand(e.target.value)} placeholder="python train.py" className="font-mono text-xs" spellCheck={false} />
        </Field>
        <div>
          <div className="mb-1.5 text-xs font-medium text-fg-muted" id="lf-proj-where">{BACKENDS_LABEL}</div>
          <ChoiceGroup labelledBy="lf-proj-where" columns={BACKENDS.length === 3 ? 3 : 2}>
            {BACKENDS.map((b) => (
              <ChoiceCard key={b.id} checked={backend === b.id} onClick={() => setBackend(b.id)} icon={b.icon} label={b.label} blurb={b.blurb} />
            ))}
          </ChoiceGroup>
          {/* Closed: inert, so Tab skips the switch; the spacing sits inside so it takes no room. */}
          <Collapse open={backend === "kaggle"}>
            <label className="mt-2 flex cursor-pointer items-center justify-between gap-3 rounded-lg bg-surface-2 px-3 py-2.5">
              <span className="min-w-0">
                <span className="block text-[13px] leading-5 text-fg">Use a Kaggle GPU</span>
                <span className="block text-xs leading-4 text-fg-muted">Spends your weekly Kaggle GPU time. Pick the GPU type in Project settings.</span>
              </span>
              <Toggle checked={kaggleGpu} onChange={setKaggleGpu} label="Use a Kaggle GPU" />
            </label>
          </Collapse>
        </div>
        {missing === path.trim() && missing && (
          <Notice
            tone="warn"
            role="alert"
            action={<Button size="sm" type="button" disabled={saving} onClick={() => void submit(undefined, true)}>Create it</Button>}
          >
            This folder does not exist. Check the path, or create it as a new empty folder.
          </Notice>
        )}
        <ErrorNote error={error} />
        {/* Enter in any field submits. */}
        <button type="submit" className="hidden" aria-hidden tabIndex={-1} disabled={saving} />
      </form>
    </Modal>
  );
}
