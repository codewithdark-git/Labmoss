// "Undo" on an answer's changed files: puts the files the agent changed in it back as they were, one by
// one or all at once, and does them again (redo).
import { useState } from "react";
import { Undo2 } from "lucide-react";
import { Button as ChatcnButton } from "@/components/ui/chatcn/button";
import { api, errText, type UndoFile } from "../lib/api";
import { midPath } from "../lib/chatFacts";
import { Modal } from "./dialog";
import { Button, ErrorNote } from "./ui";

export default function UndoEdits({ chatId, messageId, undone = false }: {
  chatId: string; messageId: string;
  /** Some of it was undone before, so there may be something to redo. */
  undone?: boolean;
}) {
  const [files, setFiles] = useState<UndoFile[] | null>(null);
  /** "undo:" or "redo:" with the path; no path means all of them. */
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const read = async () => {
    try { setFiles(await api.undoFiles(messageId)); } catch (e) { setError(errText(e)); setFiles((f) => f ?? []); }
  };
  const open = () => { setError(null); void read(); };
  const act = async (what: "undo" | "redo", path?: string) => {
    setBusy(`${what}:${path ?? ""}`);
    setError(null);
    try {
      await (what === "undo" ? api.undoAnswer : api.redoAnswer)(chatId, messageId, path);
      if (path) await read(); else setFiles(null);
    } catch (e) {
      setError(errText(e));
      void read();
    } finally {
      setBusy(null);
    }
  };
  // A core that does not say which files are undone can only undo all of them, once.
  const each = !!files?.length && files.every((f) => typeof f.undone === "boolean");
  const back = files?.filter((f) => !f.changedSince && !f.undone) ?? [];
  const again = files?.filter((f) => !f.changedSince && f.undone) ?? [];
  const count = (n: number) => (n === 1 ? "1 file" : `${n} files`);
  const state = (f: UndoFile) => f.changedSince ? "Changed again since, so it stays as it is"
    : f.undone ? (f.created ? "Undone: the new file was removed" : "Undone")
      : f.created ? "New: undoing deletes it" : "Goes back to how it was before this answer";
  return (
    <>
      <ChatcnButton size="sm" aria-label={undone ? "Undo or redo the file changes of this answer" : "Undo the file changes of this answer"} onClick={open}>
        <Undo2 aria-hidden /> {undone ? "Undo or redo" : "Undo"}
      </ChatcnButton>
      {files && (
        <Modal
          title="File changes of this answer"
          onClose={() => setFiles(null)}
          footer={<>
            <Button variant="ghost" onClick={() => setFiles(null)}>Close</Button>
            {again.length > 0 && <Button variant="secondary" loading={busy === "redo:"} disabled={!!busy} onClick={() => void act("redo")}>Redo {count(again.length)}</Button>}
            {back.length > 0 && <Button variant="primary" loading={busy === "undo:"} disabled={!!busy} onClick={() => void act("undo")}>Undo {count(back.length)}</Button>}
          </>}
        >
          <div className="space-y-3 text-ui text-fg-muted">
            {files.length > 0 && (
              <ul className="divide-y divide-border">
                {files.map((f) => (
                  <li key={f.path} className="flex min-h-11 items-center gap-3 py-1.5">
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-mono text-xs text-fg" title={f.path}>{midPath(f.path)}</p>
                      <p className="text-xs text-fg-subtle">{state(f)}</p>
                    </div>
                    {each && !f.changedSince && (
                      <Button
                        size="sm" variant="ghost" disabled={!!busy} loading={busy === `${f.undone ? "redo" : "undo"}:${f.path}`}
                        aria-label={`${f.undone ? "Redo" : "Undo"} ${f.path}`} onClick={() => void act(f.undone ? "redo" : "undo", f.path)}
                      >{f.undone ? "Redo" : "Undo"}</Button>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {!files.length && !error && <p>Nothing is left to undo.</p>}
            <p>Only edits the agent made with its file tools can be undone, not what its commands changed.</p>
            <ErrorNote error={error} />
          </div>
        </Modal>
      )}
    </>
  );
}
