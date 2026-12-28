// What a finished turn did to files. Files it wrote whole are chatcn Artifact cards (one per file per
// turn) that open in the right panel's Files viewer, with ArtifactVersions when the chat wrote or
// edited the same file more than once. Every file it changed is listed in chatcn ChangedFiles, with
// Undo as its action.
import { useMemo, useState } from "react";
import { Artifact, type ArtifactKind } from "@/components/ui/chatcn/artifact";
import { ArtifactVersions, type ArtifactVersion } from "@/components/ui/chatcn/artifact-versions";
import { ChangedFiles, type ChangedFile } from "@/components/ui/chatcn/changed-files";
import type { Message } from "../../lib/api";
import { useApp } from "../../lib/store";
import { useOpenChatFeed } from "../../lib/openChatFeed";
import { isEdit, type ToolPart } from "../../lib/steps";
import UndoEdits from "../UndoEdits";
import { editOf, normPath, projectPath } from "./toolView";

const doneEdits = (m: Message) =>
  m.parts.filter((p): p is ToolPart => p.type === "tool" && p.status === "done" && isEdit(p.name) && !!editOfPath(p));
const editOfPath = (p: ToolPart) => normPath(editOf(p).path);

interface FileVersion extends ArtifactVersion { messageId: string }

/** The chat's finished writes and edits of these paths as one string, which changes only when one
 *  of them does: a streamed token elsewhere in the chat leaves it, and the cards, as they are.
 *  Empty when this message is not in the list (the list is then another chat's or not loaded yet). */
function editsKey(messages: Message[], messageId: string, paths: Set<string>): string {
  if (!paths.size || !messages.some((m) => m.id === messageId)) return "";
  const bits: string[] = [];
  for (const m of messages) {
    for (const p of doneEdits(m)) if (paths.has(editOfPath(p))) bits.push(`${m.id}/${p.id}/${p.endedAt ?? ""}`);
  }
  return bits.join("|");
}

/** Applies an edit's replacements to the content before it; undefined when one no longer matches. */
function applyEdit(before: string | undefined, pairs: { old: string; new: string; all?: true }[]): string | undefined {
  if (before === undefined) return undefined;
  let text = before;
  for (const p of pairs) {
    if (!p.old || !text.includes(p.old)) return undefined;
    text = p.all ? text.split(p.old).join(p.new) : text.replace(p.old, () => p.new);
  }
  return text;
}

/** Every write and edit of each file across the chat, oldest first. Edits rebuild the content when they can. */
function chatVersions(messages: Message[], paths: Set<string>): Map<string, FileVersion[]> {
  const out = new Map<string, FileVersion[]>();
  if (!paths.size) return out;
  for (const m of messages) {
    for (const p of doneEdits(m)) {
      const e = editOf(p);
      const path = normPath(e.path);
      if (!paths.has(path)) continue;
      const list = out.get(path) ?? [];
      const prev = list[list.length - 1]?.content;
      const created = /^Created /.test(p.output ?? "");
      list.push({
        id: p.id,
        messageId: m.id,
        label: e.isWrite ? (created ? "Created" : "Rewrote") : "Edited",
        createdAt: p.endedAt ?? m.createdAt,
        ...(e.isWrite
          ? { content: e.content }
          : { content: applyEdit(prev, e.pairs), additions: e.additions, deletions: e.deletions }),
      });
      out.set(path, list);
    }
  }
  return out;
}

const EXT_LABEL: Record<string, [string, ArtifactKind]> = {
  py: ["Python", "code"], ipynb: ["Notebook", "code"], ts: ["TypeScript", "code"], tsx: ["TypeScript", "code"],
  js: ["JavaScript", "code"], json: ["JSON", "code"], yaml: ["YAML", "code"], yml: ["YAML", "code"], toml: ["TOML", "code"],
  sh: ["Shell script", "code"], ps1: ["PowerShell script", "code"], rs: ["Rust", "code"], cfg: ["Config", "code"], ini: ["Config", "code"],
  md: ["Markdown", "document"], txt: ["Text", "document"], tex: ["LaTeX", "document"], csv: ["CSV", "document"], html: ["Web page", "html"],
};
const kindOf = (path: string): [string | undefined, ArtifactKind] => EXT_LABEL[path.split(".").pop()?.toLowerCase() ?? ""] ?? [undefined, "code"];

function FileArtifact({ path, versions, turnLatest }: { path: string; versions: FileVersion[]; turnLatest: string }) {
  const [value, setValue] = useState(turnLatest);
  const index = Math.max(0, versions.findIndex((v) => v.id === value));
  const shown = versions[index];
  const rel = projectPath(path);
  const open = useApp((s) => !!rel && s.panel === "files" && s.filePath === rel);
  const [label, kind] = kindOf(path);
  return (
    <div className="flex min-w-0 items-center gap-2">
      <Artifact
        title={path}
        kind={kind}
        label={label}
        version={versions.length > 1 ? index + 1 : undefined}
        content={shown?.content}
        open={open}
        disabled={!rel}
        onOpenChange={(next) => useApp.getState().openFile(next && rel ? rel : null)}
        aria-label={`${path}, ${open ? "close" : "open"} in the Files panel`}
      />
      {versions.length > 1 && <ArtifactVersions versions={versions} value={shown?.id} onValueChange={setValue} />}
    </div>
  );
}

/** The files a finished turn changed: cards for files written whole, then the list with Undo. */
export function TurnFiles({ message, chatId, undoable }: { message: Message; chatId: string; undoable: boolean }) {
  const edits = useMemo(() => doneEdits(message), [message]);

  const files = useMemo<ChangedFile[]>(() => {
    const by = new Map<string, ChangedFile>();
    for (const p of edits) {
      const e = editOf(p);
      const path = normPath(e.path);
      const f: ChangedFile = by.get(path) ?? { path, status: /^Created /.test(p.output ?? "") ? "added" : "modified", additions: 0, deletions: 0 };
      f.additions += e.additions;
      f.deletions += e.deletions;
      by.set(path, f);
    }
    return [...by.values()];
  }, [edits]);

  // One card per file this turn wrote whole, on its latest version from this turn.
  const written = useMemo(() => {
    const seen = new Map<string, string>();
    for (const p of edits) if (editOf(p).isWrite) seen.set(editOfPath(p), p.id);
    for (const p of edits) if (seen.has(editOfPath(p))) seen.set(editOfPath(p), p.id);
    return [...seen];
  }, [edits]);
  const paths = useMemo(() => new Set(written.map(([path]) => path)), [written]);
  // A string, so the store's equality check keeps this card still while the chat streams.
  const key = useOpenChatFeed((s) => (s.chatId === chatId ? editsKey(s.messages, message.id, paths) : ""));
  const versions = useMemo(() => {
    const feed = useOpenChatFeed.getState();
    const all = key && feed.chatId === chatId ? feed.messages : [message];
    return chatVersions(all, paths);
  }, [key, chatId, message, paths]);

  if (!files.length) return null;
  return (
    <div className="space-y-2">
      {written.map(([path, id]) => {
        const list = versions.get(path) ?? [];
        return list.length ? <FileArtifact key={path} path={path} versions={list} turnLatest={id} /> : null;
      })}
      <ChangedFiles
        variant="card"
        title="Changed files"
        files={files}
        defaultValue={null}
        onOpen={(path) => { const rel = projectPath(path); if (rel) useApp.getState().openFile(rel); }}
        actions={undoable ? <UndoEdits chatId={chatId} messageId={message.id} /> : undefined}
        className="max-w-xl"
      />
    </div>
  );
}
