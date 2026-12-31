// Project settings → Datasets: what the agent found or downloaded for this project, the runs that
// used it, and a way to free the space. Downloads are shared by all projects on this PC.
import { useCallback, useEffect, useRef, useState } from "react";
import { openPath } from "@tauri-apps/plugin-opener";
import { FolderOpen, Trash2 } from "lucide-react";
import { api, errText, type SavedDataset } from "../lib/api";
import { useApp } from "../lib/store";
import { Button, ErrorNote, IconButton, SettingGroup, formatMb } from "./ui";
import { ExtLink, InlineConfirm, RowsSkeleton, TextButton } from "./setup/common";

const SOURCE: Record<SavedDataset["source"], string> = {
  hf: "Hugging Face", kaggle: "Kaggle", competition: "Kaggle competition", web: "Web",
};

export default function DatasetsSection({ projectId }: { projectId: string }) {
  const [list, setList] = useState<SavedDataset[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setList(await api.listDatasets(projectId));
      setError(null);
    } catch (e) {
      setError(`Could not read the datasets: ${errText(e)}`);
    }
  }, [projectId]);
  useEffect(() => { void load(); }, [load]);

  return (
    <SettingGroup title="Datasets" description="Data the agent used here. Downloads go to one folder that all projects share.">
      {error ? (
        <div className="space-y-2 py-2.5">
          <ErrorNote error={error} />
          <Button type="button" size="sm" onClick={() => void load()}>Try again</Button>
        </div>
      ) : !list ? (
        <RowsSkeleton rows={2} />
      ) : list.length === 0 ? (
        <p className="py-2.5 text-xs text-fg-subtle">None yet. Ask the agent for a dataset by name, by link or by topic.</p>
      ) : (
        list.map((d) => <DatasetRow key={d.key} d={d} onChanged={load} />)
      )}
    </SettingGroup>
  );
}

function DatasetRow({ d, onChanged }: { d: SavedDataset; onChanged: () => Promise<void> }) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const removeRef = useRef<HTMLButtonElement>(null);
  const name = d.key.replace(/^(hf|kaggle|competition):/, "");

  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.deleteDataset(d.projectId, d.key, d.present);
      await onChanged();
    } catch (e) {
      setError(errText(e));
      setBusy(false);
    }
  };

  const openFolder = async () => {
    setError(null);
    try { if (d.path) await openPath(d.path); } catch (e) { setError(`Could not open the folder: ${errText(e)}`); }
  };

  if (confirm) {
    return (
      <div className="py-2.5">
        <InlineConfirm
          className="min-h-8"
          question={d.present ? `Delete “${name}” from this PC?` : `Remove “${name}” from the list?`}
          consequence={d.present
            ? `Frees ${formatMb(d.bytes / 1048576)}. Other projects that use it have to download it again.`
            : "Nothing is deleted online."}
          verb={d.present ? "Delete" : "Remove"}
          busy={busy}
          onConfirm={() => void remove()}
          onCancel={() => setConfirm(false)}
          returnFocus={() => removeRef.current}
        />
        <ErrorNote error={error} />
      </div>
    );
  }

  return (
    <div className="py-2.5">
      <div className="flex min-h-8 items-center gap-4">
        <div className="min-w-0 flex-1">
          <div className="truncate text-ui font-medium text-fg" title={name}>
            {d.url ? <ExtLink href={d.url}>{name}</ExtLink> : name}
          </div>
          <div className="tabular mt-0.5 truncate text-xs text-fg-subtle">
            {[
              SOURCE[d.source] ?? d.source,
              d.present ? `${formatMb(d.bytes / 1048576)}, ${d.files.toLocaleString()} ${d.files === 1 ? "file" : "files"}` : "not on this PC",
              d.license ? `licence ${d.license}` : null,
            ].filter(Boolean).join(" · ")}
            {d.runs.length > 0 && (
              <>
                {" · "}
                <TextButton onClick={() => useApp.getState().openRun(d.runs[0])}>
                  {d.runs.length === 1 ? "used by 1 run" : `used by ${d.runs.length} runs`}
                </TextButton>
              </>
            )}
          </div>
        </div>
        {d.present && <IconButton label="Open the folder" onClick={() => void openFolder()}><FolderOpen className="size-4" /></IconButton>}
        <IconButton ref={removeRef} tone="danger" label={d.present ? "Delete from this PC" : "Remove from the list"} onClick={() => setConfirm(true)}>
          <Trash2 className="size-4" />
        </IconButton>
      </div>
      <ErrorNote error={error} />
    </div>
  );
}
