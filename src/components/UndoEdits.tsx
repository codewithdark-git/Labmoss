// "Undo changes" under an answer: puts the files the agent changed in it back as they were.
import { useState } from "react";
import { Undo2 } from "lucide-react";
import { api, errText, type UndoFile } from "../lib/api";
import { Modal } from "./dialog";
import { Button, ErrorNote } from "./ui";

export default function UndoEdits({ chatId, messageId }: { chatId: string; messageId: string }) {
  const [files, setFiles] = useState<UndoFile[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const open = async () => {
    setError(null);
    try { setFiles(await api.undoFiles(messageId)); } catch (e) { setError(errText(e)); setFiles([]); }
  };
  const undo = async () => {
    setBusy(true);
    setError(null);
    try { await api.undoAnswer(chatId, messageId); setFiles(null); } catch (e) { setError(errText(e)); } finally { setBusy(false); }
  };
  const back = files?.filter((f) => !f.changedSince) ?? [];
  const left = files?.filter((f) => f.changedSince) ?? [];
  const row = (f: UndoFile) => <li key={f.path} className="truncate font-mono text-xs text-fg" title={f.path}>{f.path}{f.created && <span className="font-sans text-fg-subtle"> · new, will be deleted</span>}</li>;
  return (
    <>
      <button type="button" className="inline-flex items-center gap-1 rounded px-1 text-xs text-fg-subtle hover:text-fg focus-visible:outline-2" onClick={() => void open()}>
        <Undo2 aria-hidden className="size-3.5" /> Undo file changes
      </button>
      {files && (
        <Modal
          title="Undo the file changes of this answer?"
          onClose={() => setFiles(null)}
          footer={<>
            <Button variant="ghost" onClick={() => setFiles(null)}>{back.length ? "Cancel" : "Close"}</Button>
            {back.length > 0 && <Button variant="primary" loading={busy} onClick={() => void undo()}>Undo {back.length === 1 ? "1 file" : `${back.length} files`}</Button>}
          </>}
        >
          <div className="space-y-3 text-[13px] text-fg-muted">
            {back.length > 0 && <><p>These go back to how they were before this answer:</p><ul className="space-y-1">{back.map(row)}</ul></>}
            {left.length > 0 && <><p>These changed again since, so they stay as they are:</p><ul className="space-y-1">{left.map((f) => row({ ...f, created: false }))}</ul></>}
            {!files.length && !error && <p>Nothing is left to undo. Only edits the agent made with its file tools can be undone, not what its commands changed.</p>}
            {files.length > 0 && <p>What commands changed is not undone.</p>}
            <ErrorNote error={error} />
          </div>
        </Modal>
      )}
    </>
  );
}
