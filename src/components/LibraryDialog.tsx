// Browse skills and agents and read one before installing it: the Labmoss library, or any public GitHub repository.
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { BookOpen, Check, Library, Users } from "lucide-react";
import { api, errText, type LibraryPreview, type Shelf, type ShelfItem } from "../lib/api";
import { useApp } from "../lib/store";
import { Modal } from "./dialog";
import { Markdown } from "./MessageView";
import { Button, EmptyState, ErrorNote, Input, Select, Skeleton, cn, FOCUS_RING } from "./ui";

/** Tool names as a sentence about what the agent may do. */
function access(tools: string[]): string {
  if (tools.includes("run_shell")) return "It may run commands on this PC.";
  if (tools.includes("write_file") || tools.includes("edit_file")) return "It may change files in the project.";
  return "It only reads.";
}

export default function LibraryDialog({ onClose, onInstalled }: { onClose: () => void; onInstalled: (kind: ShelfItem["kind"]) => void }) {
  const projectId = useApp((s) => (s.projectOpen ? s.projectId : null));
  const projectName = useApp((s) => s.projects.find((p) => p.id === s.projectId)?.name ?? "");
  const [place, setPlace] = useState("");
  const [shelf, setShelf] = useState<Shelf | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [filter, setFilter] = useState("");
  const [picked, setPicked] = useState<ShelfItem | null>(null);
  const [preview, setPreview] = useState<LibraryPreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [scope, setScope] = useState<"global" | "project">("global");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<Set<string>>(new Set());
  const asked = useRef(0);

  const open = useCallback(async (where: string) => {
    const n = ++asked.current;
    setLoading(true);
    setError(null);
    try {
      const s = await api.browseLibrary(where);
      if (n !== asked.current) return;
      setShelf(s);
      setFilter("");
      setDone(new Set());
      setPicked(s.items[0] ?? null);
    } catch (e) { if (n === asked.current) setError(errText(e)); }
    finally { if (n === asked.current) setLoading(false); }
  }, []);
  useEffect(() => { void open(""); }, [open]);

  useEffect(() => {
    setPreview(null);
    setPreviewError(null);
    if (!picked || !shelf) return;
    let alive = true;
    api.previewLibraryItem(shelf.source, picked).then((p) => { if (alive) setPreview(p); }, (e) => { if (alive) setPreviewError(errText(e)); });
    return () => { alive = false; };
  }, [picked, shelf]);

  const install = async () => {
    if (!picked || !shelf || busy) return;
    setBusy(true);
    setPreviewError(null);
    try {
      await api.installLibraryItem(shelf.source, picked, picked.kind === "agent" ? "global" : scope, projectId);
      setDone((d) => new Set(d).add(picked.main));
      onInstalled(picked.kind);
    } catch (e) { setPreviewError(errText(e)); }
    finally { setBusy(false); }
  };

  const q = filter.trim().toLowerCase();
  const items = shelf?.items.filter((i) => !q || i.main.toLowerCase().includes(q)) ?? [];
  const ready = !!picked && done.has(picked.main);
  const extra = picked ? picked.files.filter((f) => f !== picked.main) : [];
  return (
    <Modal title="Browse and install" onClose={onClose} width="max-w-[920px]">
      <form className="flex items-center gap-2" onSubmit={(e: FormEvent) => { e.preventDefault(); void open(place); }}>
        <Input
          wrapperClassName="min-w-0 flex-1" value={place} onChange={(e) => setPlace(e.target.value)} spellCheck={false}
          placeholder="owner/repo or a GitHub link" aria-label="GitHub repository to look through"
        />
        <Button type="submit" loading={loading && !!place.trim()} disabled={!place.trim()}>Look inside</Button>
        {shelf?.source.kind === "github" && <Button variant="ghost" type="button" onClick={() => { setPlace(""); void open(""); }}><Library className="size-3.5" />Labmoss library</Button>}
      </form>
      <div className="pt-2"><ErrorNote error={error} /></div>
      <div className="mt-2 flex h-[52vh] min-h-72 overflow-hidden rounded-lg shadow-[0_0_0_1px_var(--lf-border)]">
        <div className="flex w-64 shrink-0 flex-col border-r border-border">
          <div className="truncate px-3 pb-1 pt-2.5 text-xs font-medium text-fg-subtle" title={shelf?.title}>{shelf?.title ?? "Loading"}</div>
          {(shelf?.items.length ?? 0) > 12 && <div className="px-2 pb-1"><Input size="sm" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter" aria-label="Filter the list" /></div>}
          <ul className="min-h-0 flex-1 space-y-px overflow-y-auto px-1.5 pb-2">
            {!shelf && !error && [0, 1, 2].map((i) => <li key={i} className="px-2 py-2"><Skeleton /></li>)}
            {items.map((i) => (
              <li key={i.main}>
                <button
                  type="button" aria-current={picked?.main === i.main || undefined} onClick={() => setPicked(i)} title={i.main}
                  className={cn("lf-row flex h-8 w-full items-center gap-2 rounded-lg px-2 text-left text-[13px]", picked?.main === i.main ? "bg-surface-2 text-fg" : "text-fg-muted hover:bg-surface-2", FOCUS_RING)}
                >
                  {i.kind === "agent" ? <Users aria-hidden className="size-3.5 shrink-0 text-fg-subtle" /> : <BookOpen aria-hidden className="size-3.5 shrink-0 text-fg-subtle" />}
                  <span className="min-w-0 flex-1 truncate">{i.label}</span>
                  {done.has(i.main) && <Check aria-label="Installed" className="size-3.5 shrink-0 text-good" />}
                </button>
              </li>
            ))}
            {shelf && !items.length && <li className="px-2 py-1 text-xs text-fg-subtle">Nothing matches.</li>}
          </ul>
        </div>
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
            {!picked && !loading && <EmptyState compact title="Pick one to read it" />}
            {picked && !preview && !previewError && <div className="space-y-2"><Skeleton className="h-4 w-40" /><Skeleton /><Skeleton className="h-3 w-2/3" /></div>}
            {preview && (
              <div key={picked?.main} className="animate-lf-fade">
                <h3 className="text-[15px] font-semibold text-fg">{preview.name}</h3>
                <p className="pt-1 text-[13px] leading-relaxed text-fg-muted">{preview.description}</p>
                <p className="pt-2 text-xs text-fg-subtle">
                  {preview.kind === "agent" ? `A sub-agent. ${access(preview.tools)}` : "A skill: instructions the agent follows when they fit."}
                  {extra.length > 0 && ` Comes with ${extra.length} more file${extra.length === 1 ? "" : "s"}: ${extra.slice(0, 5).map((f) => f.split("/").pop()).join(", ")}${extra.length > 5 ? ", …" : ""}.`}
                </p>
                <div className="mt-4 border-t border-border pt-4 text-[13px]"><Markdown text={preview.text} /></div>
              </div>
            )}
            <ErrorNote error={previewError} />
          </div>
          {preview && (
            <div className="flex shrink-0 items-center gap-2 border-t border-border px-5 py-3">
              <p className="min-w-0 flex-1 text-xs leading-snug text-fg-subtle">
                {ready ? `Installed. Type / in a chat to use ${preview.name}.` : shelf?.source.kind === "github" ? "The agent follows this text. Install it only if you trust who wrote it." : "Written for Labmoss."}
              </p>
              {!ready && preview.kind === "skill" && projectId && (
                <Select value={scope} onChange={(e) => setScope(e.target.value === "project" ? "project" : "global")} aria-label="Install for" className="w-40">
                  <option value="global">Every project</option>
                  <option value="project">Only {projectName}</option>
                </Select>
              )}
              {!ready && <Button variant="primary" loading={busy} onClick={() => void install()}>{preview.installed ? "Replace" : "Install"}</Button>}
            </div>
          )}
        </div>
      </div>
      <p className="pt-3 text-xs text-fg-subtle">The same from a terminal: <code className="font-mono text-fg-muted">npx labmoss {shelf?.source.kind === "github" ? `${shelf.source.owner}/${shelf.source.repo}` : picked?.label ?? "name"}</code></p>
    </Modal>
  );
}
