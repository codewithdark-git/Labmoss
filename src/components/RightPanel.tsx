// Right panel with tabs opened from the top bar: Files (project tree + viewer), Terminal (a shell in
// the project folder), Overview (environment, context, changes, tasks), Ask about a run, and Sources
// (the open chat's searches).
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject, type ReactNode } from "react";
import {
  ArrowLeft, ChevronRight, Code2, ExternalLink, File, FileCode2, FileImage, FileText, Folder, FolderOpen,
  RefreshCw, Search, X,
} from "lucide-react";
import hljs from "highlight.js/lib/common";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { openPath } from "@tauri-apps/plugin-opener";
import { api, errText, events, type FileEntry, type FilePreview, type Project } from "../lib/api";
import { diffLines } from "../lib/diff";
import { ChangesView } from "./DiffView";
import { parseNotebook, type NbCell } from "../lib/notebook";
import { PANEL_TABS, small, useDrawer } from "./panelTabs";
import { isEdit } from "../lib/steps";
import { useApp, type FileSpot, type PanelTab } from "../lib/store";
import { Markdown } from "./MessageView";
import { FileMarkdown } from "./chat/SafeMarkdown";
import { escapeTaken } from "./ApprovalBar";
import { TasksBody } from "./ActivityRail";
import { PageBody, pageTitle } from "./OverviewPages";
import RunAsk from "./RunAsk";
import SourcesPanel, { SourcesAutoShow } from "./SourcesPanel";
import {
  Button, Collapse, EmptyState, ErrorNote, IconButton, Input, Notice, Skeleton, cn, formatMb, useDisclosure, FOCUS_RING,
} from "./ui";

/** "Ctrl+Shift+E" as an aria-keyshortcuts value ("Control+Shift+E"). */
const ariaKeys = (keys: string[]) => keys.map((k) => (k === "Ctrl" ? "Control" : k)).join("+");

/** Panel-level empty state: always vertically centred in the panel body, so every one sits at the same height. */
function PanelEmpty({ children }: { children: ReactNode }) {
  return <div className="flex flex-1 flex-col justify-center px-6 pb-12">{children}</div>;
}

/** Panel rows: 28px, 13px, list hover / selected on the sheet. */
const ROW =
  `lf-row flex h-7 w-full min-w-0 items-center rounded-lg text-left text-ui ${FOCUS_RING}`;
/** Toolbar under the panel title (Files tree and viewer share it, so swapping them never shifts). */
const TOOLBAR = "flex h-9 shrink-0 items-center gap-1 px-2 pb-2";

// Panel width bounds for the keyboard resize; the store clamps drags to the same range.
const MIN_W = 280;
const MAX_W = 900;
const DEFAULT_W = 380;

const fmtSize = (b: number) => (b < 1024 ? `${b} B` : b < 1024 * 1024 ? `${(b / 1024).toFixed(1)} KB` : formatMb(b / 1024 / 1024));

function fileIcon(name: string) {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  if (["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp"].includes(ext)) return FileImage;
  if (["md", "txt", "pdf", "rst", "csv", "tsv"].includes(ext)) return FileText;
  if (["py", "ts", "tsx", "js", "rs", "json", "yaml", "yml", "toml", "sh", "ipynb", "cfg", "ini"].includes(ext)) return FileCode2;
  return File;
}

// ---------- files: tree ----------

type TreeProps = {
  projectId: string; depth: number; selected: string | null; onOpen: (p: string) => void;
  /** Expanded folder paths, owned by FileTree so they survive a refresh. */
  expanded: Set<string>; onToggle: (path: string, open: boolean) => void;
  /** Bumped by Refresh: open folders re-read their listing in place. */
  nonce: number;
};

function TreeNode({ entry, ...props }: TreeProps & { entry: FileEntry }) {
  const { projectId, depth, selected, onOpen, expanded, onToggle, nonce } = props;
  const d = useDisclosure(expanded.has(entry.path));
  const open = d.open;
  const [kids, setKids] = useState<FileEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try { setKids(await api.listDir(projectId, entry.path)); setError(null); } catch (e) { setError(errText(e)); setKids((k) => k ?? []); }
  }, [projectId, entry.path]);
  // Restored as open (a refresh re-created this node): read its listing.
  useEffect(() => { if (entry.dir && open && !kids) void load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // Refresh: open folders re-read without clearing what is on screen; closed ones re-read on next open.
  const openRef = useRef(open);
  openRef.current = open;
  useEffect(() => {
    if (nonce === 0 || !entry.dir) return;
    if (openRef.current) void load(); else setKids(null);
  }, [nonce]); // eslint-disable-line react-hooks/exhaustive-deps
  const toggle = async () => {
    if (!entry.dir) { onOpen(entry.path); return; }
    const next = !open;
    d.setOpen(next);
    onToggle(entry.path, next);
    if (next && !kids) await load();
  };
  const Icon = entry.dir ? (open ? FolderOpen : Folder) : fileIcon(entry.name);
  const pad = 8 + depth * 14;
  // Child rows (loading, error, empty) line up with the children's names: chevron + icon + gaps.
  const childPad = pad + 14 + 22;
  return (
    <li>
      <button
        type="button"
        onClick={toggle}
        title={entry.dir ? entry.path : `${entry.path} · ${fmtSize(entry.size)}`}
        aria-expanded={entry.dir ? open : undefined}
        aria-current={selected === entry.path || undefined}
        className={cn(
          ROW, "gap-1.5 pr-2",
          selected === entry.path ? "bg-surface-2 text-fg" : "hover:bg-surface-2 hover:text-fg",
          selected !== entry.path && (entry.ignored ? "text-fg-subtle" : "text-fg-muted"),
        )}
        style={{ paddingLeft: pad }}
      >
        {entry.dir
          ? <ChevronRight aria-hidden className={cn("size-3.5 shrink-0 text-fg-subtle transition-transform duration-200 ease-[var(--ease-out)]", open && "rotate-90")} />
          : <span aria-hidden className="w-3.5 shrink-0" />}
        <Icon aria-hidden className="size-4 shrink-0 text-fg-subtle" />
        <span className="min-w-0 flex-1 truncate">{entry.name}</span>
      </button>
      {entry.dir && (
        // -mb-1 cancels Collapse's pb-1 so nested folders keep the 28px row rhythm.
        <Collapse open={open} mounted={d.mounted} className="-mb-1">
          <ul>
            {error && <li className="py-1 pr-2 text-xs leading-snug text-danger" style={{ paddingLeft: childPad }}>{error}</li>}
            {open && !kids && <li aria-hidden className="flex h-7 items-center" style={{ paddingLeft: childPad }}><Skeleton className="h-2.5 w-24" /></li>}
            {kids?.length === 0 && !error && <li className="flex h-7 items-center text-xs text-fg-subtle" style={{ paddingLeft: childPad }}>Empty folder</li>}
            {kids?.map((k) => <TreeNode key={k.path} {...props} entry={k} depth={depth + 1} />)}
          </ul>
        </Collapse>
      )}
    </li>
  );
}

function FileTree({ project, selected, onOpen }: { project: Project; selected: string | null; onOpen: (p: string) => void }) {
  const [root, setRoot] = useState<FileEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<FileEntry[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [nonce, setNonce] = useState(0);
  const [busy, setBusy] = useState(false);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const onToggle = useCallback((path: string, open: boolean) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (open) next.add(path); else next.delete(path);
      return next;
    });
  }, []);

  useEffect(() => {
    let alive = true;
    // A refresh keeps the tree on screen, with its open folders and scroll; only the icon spins.
    if (nonce === 0) setRoot(null);
    setBusy(true);
    api.listDir(project.id)
      .then((l) => { if (alive) { setRoot(l); setError(null); } })
      .catch((e) => { if (alive) { setError(errText(e)); setRoot((r) => r ?? []); } })
      .finally(() => { if (alive) setBusy(false); });
    return () => { alive = false; };
  }, [project.id, nonce]);

  useEffect(() => {
    const q = query.trim();
    if (!q) { setHits(null); setSearching(false); return; }
    let alive = true;
    setSearching(true);
    // Folders are left out: a hit opens a file.
    const t = setTimeout(() => {
      api.findFiles(project.id, q)
        .then((h) => { if (alive) setHits(h.filter((x) => !x.dir)); })
        .catch(() => { if (alive) setHits([]); })
        .finally(() => { if (alive) setSearching(false); });
    }, 180);
    return () => { alive = false; clearTimeout(t); };
  }, [query, project.id]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className={TOOLBAR}>
        <Input
          size="sm"
          leading={<Search />}
          wrapperClassName="min-w-0 flex-1"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Escape" && query) { e.preventDefault(); setQuery(""); } }}
          placeholder="Find a file"
          aria-label="Find a file"
          trailing={query ? (
            <IconButton size="sm" label="Clear" tip={false} onClick={() => setQuery("")}><X /></IconButton>
          ) : undefined}
        />
        <IconButton label="Refresh" tipSide="bottom" aria-busy={busy || undefined} onClick={() => { if (!busy) setNonce((n) => n + 1); }}>
          <RefreshCw className={cn("size-4", busy && nonce > 0 && "animate-spin")} />
        </IconButton>
        <IconButton label="Open the folder in Explorer" tipSide="bottom" tipAlign="end" onClick={() => void openPath(project.path).catch(() => { /* ignore */ })}>
          <ExternalLink className="size-4" />
        </IconButton>
      </div>
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-2 pb-4">
        {error && <div className="pb-2"><ErrorNote error={error} /></div>}
        {query.trim() && !hits && searching ? (
          <div aria-hidden>
            {["w-28", "w-20"].map((w) => (
              <div key={w} className="flex h-7 items-center gap-2 px-2"><Skeleton className="size-4 rounded-md" /><Skeleton className={cn("h-2.5", w)} /></div>
            ))}
          </div>
        ) : hits ? (
          hits.length === 0 ? (
            <p className="flex h-7 items-center px-2 text-xs text-fg-subtle">No files match.</p>
          ) : (
            <ul className="animate-lf-fade">
              {hits.map((h) => {
                const Icon = fileIcon(h.name);
                const on = selected === h.path;
                const dir = h.path.slice(0, Math.max(0, h.path.length - h.name.length)).replace(/[\\/]+$/, "");
                return (
                  <li key={h.path}>
                    <button
                      type="button"
                      onClick={() => onOpen(h.path)}
                      title={h.path}
                      aria-current={on || undefined}
                      className={cn(ROW, "gap-2 overflow-hidden px-2", on ? "bg-surface-2 text-fg" : "text-fg-muted hover:bg-surface-2 hover:text-fg")}
                    >
                      <Icon aria-hidden className="size-4 shrink-0 text-fg-subtle" />
                      <span className="min-w-0 max-w-full shrink-0 truncate">{h.name}</span>
                      {dir && <span className="min-w-0 flex-1 truncate font-mono text-micro text-fg-subtle" dir="rtl"><bdi dir="ltr">{dir}</bdi></span>}
                    </button>
                  </li>
                );
              })}
            </ul>
          )
        ) : !root ? (
          <div aria-hidden>
            {["w-32", "w-24", "w-28", "w-20"].map((w) => (
              <div key={w} className="flex h-7 items-center gap-1.5 pl-7 pr-2"><Skeleton className="size-4 rounded-md" /><Skeleton className={cn("h-2.5", w)} /></div>
            ))}
          </div>
        ) : root.length === 0 && !error ? (
          <PanelEmpty><EmptyState compact title="This folder is empty">Files you or the agent add show up here.</EmptyState></PanelEmpty>
        ) : (
          // Fades in only on the first load (skeleton to tree); a refresh updates rows in place.
          <ul className={nonce === 0 ? "animate-lf-fade" : undefined}>
            {root.map((e) => (
              <TreeNode
                key={e.path}
                entry={e}
                projectId={project.id}
                depth={0}
                selected={selected}
                onOpen={onOpen}
                expanded={expanded}
                onToggle={onToggle}
                nonce={nonce}
              />
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

// ---------- files: viewer ----------

const LANG_BY_EXT: Record<string, string> = {
  py: "python", ts: "typescript", tsx: "typescript", js: "javascript", jsx: "javascript", rs: "rust", json: "json", ipynb: "json",
  yaml: "yaml", yml: "yaml", toml: "ini", ini: "ini", cfg: "ini", sh: "bash", ps1: "powershell", bat: "dos", c: "c", h: "c",
  cpp: "cpp", cu: "cpp", java: "java", go: "go", sql: "sql", html: "xml", xml: "xml", css: "css", r: "r", jl: "julia",
};

const LINE_PX = 18;

const CodeView = memo(function CodeView({ text, ext, spot }: { text: string; ext: string; spot?: FileSpot | null }) {
  const html = useMemo(() => {
    const lang = LANG_BY_EXT[ext];
    if (!lang || text.length > 400_000 || !hljs.getLanguage(lang)) return null;
    try { return hljs.highlight(text, { language: lang, ignoreIllegals: true }).value; } catch { return null; }
  }, [text, ext]);
  const lines = useMemo(() => text.split("\n").length, [text]);
  const mark = useRef<HTMLDivElement>(null);
  const from = spot?.from ? Math.min(spot.from, lines) : 0;
  const to = Math.min(spot?.to ?? lines, lines);
  useEffect(() => { if (from) mark.current?.scrollIntoView({ block: "start" }); }, [from, to]);
  return (
    <div className="lf-code relative flex min-w-max font-mono text-xs leading-[18px]">
      {from > 0 && (
        <div
          ref={mark}
          aria-hidden
          className="pointer-events-none absolute inset-x-0 scroll-mt-9 bg-accent/10"
          style={{ top: (from - 1) * LINE_PX, height: Math.max(1, to - from + 1) * LINE_PX }}
        />
      )}
      <pre aria-hidden className="select-none pl-3 pr-2 text-right text-fg-subtle">
        {Array.from({ length: lines }, (_, i) => i + 1).join("\n")}
      </pre>
      {html ? (
        <pre className="px-3 text-fg" dangerouslySetInnerHTML={{ __html: html }} />
      ) : (
        <pre className="px-3 text-fg">{text}</pre>
      )}
    </div>
  );
});

function NotebookView({ cells }: { cells: NbCell[] }) {
  if (!cells.length) return <PanelEmpty><EmptyState compact title="This notebook is empty" /></PanelEmpty>;
  return (
    <div className="space-y-4 px-4 pb-6 pt-1">
      {cells.map((c, i) => c.type === "markdown" ? <Markdown key={i} text={c.source} /> : (
        <div key={i} className="space-y-2">
          <div className="overflow-x-auto rounded-lg bg-chrome py-2"><CodeView text={c.source} ext={c.type === "code" ? "py" : ""} /></div>
          {c.outputs.map((o, j) => o.kind === "image"
            ? <img key={j} src={o.src} alt={`Output of cell ${i + 1}`} className="max-w-full rounded-lg bg-white" />
            : <pre key={j} className={cn("max-h-80 overflow-auto whitespace-pre-wrap break-words px-3 font-mono text-xs leading-[18px]", o.kind === "error" ? "text-danger" : "text-fg-muted")}>{o.text}</pre>)}
        </div>
      ))}
    </div>
  );
}

/** A small CSV/TSV preview: the first 200 rows, quoted fields handled. */
function CsvView({ text, sep }: { text: string; sep: string }) {
  const rows = useMemo(() => {
    const out: string[][] = [];
    let row: string[] = [], field = "", quoted = false;
    for (let i = 0; i < text.length && out.length < 201; i++) {
      const ch = text[i];
      if (quoted) {
        if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
        else if (ch === '"') quoted = false;
        else field += ch;
      } else if (ch === '"') quoted = true;
      else if (ch === sep) { row.push(field); field = ""; }
      else if (ch === "\n") { row.push(field.replace(/\r$/, "")); out.push(row); row = []; field = ""; }
      else field += ch;
    }
    if ((field || row.length) && out.length < 201) { row.push(field); out.push(row); }
    return out;
  }, [text, sep]);
  const [head, ...body] = rows;
  if (!head) return <PanelEmpty><EmptyState compact title="This file is empty" /></PanelEmpty>;
  return (
    <div className="px-2 pb-2">
      <table className="lf-table">
        <thead className="sticky top-0 z-[1] bg-bg">
          <tr>{head.map((h, i) => <th key={i} title={h}><div className="max-w-[240px] truncate">{h}</div></th>)}</tr>
        </thead>
        <tbody>
          {body.map((r, i) => (
            <tr key={i}>
              {/* max-width is ignored on auto-layout cells, so the cap sits on an inner block. */}
              {r.map((c, j) => <td key={j} className="whitespace-nowrap" title={c}><div className="max-w-[240px] truncate">{c}</div></td>)}
            </tr>
          ))}
        </tbody>
        {body.length >= 200 && <caption className="caption-bottom px-2 py-2 text-left text-xs text-fg-subtle">Showing the first 200 rows.</caption>}
      </table>
    </div>
  );
}

function useBlobUrl(preview: FilePreview | null) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!preview?.data || !preview.mime) { setUrl(null); return; }
    const bin = atob(preview.data);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const u = URL.createObjectURL(new Blob([bytes], { type: preview.mime }));
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [preview]);
  return url;
}

function FileViewer({ project, path, onBack }: { project: Project; path: string; onBack: () => void }) {
  const [preview, setPreview] = useState<FilePreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const [raw, setRaw] = useState(false);
  const [busy, setBusy] = useState(false);
  const url = useBlobUrl(preview);
  const spot = useApp((s) => s.fileSpot);
  // The text as it was when the file was opened; the agent's edits are shown against it.
  const [base, setBase] = useState<string | null>(null);
  const [showChanges, setShowChanges] = useState(false);
  const seen = useRef<Set<string>>(new Set());
  // Opened from a step that read some lines: show those, not the changes.
  useEffect(() => { if (spot) setShowChanges(false); }, [spot]);
  useEffect(() => {
    const here = path.replace(/\\/g, "/").toLowerCase();
    const un = events.onChatUpdate((m) => {
      for (const p of m.parts) {
        if (p.type !== "tool" || p.status !== "done" || !isEdit(p.name) || seen.current.has(p.id)) continue;
        seen.current.add(p.id);
        let target = "";
        try { const o = JSON.parse(p.input) as Record<string, unknown>; target = String(o.path ?? o.file_path ?? o.filePath ?? ""); } catch { /* not a file edit */ }
        target = target.replace(/\\/g, "/").toLowerCase();
        if (target === here || target.endsWith(`/${here}`)) { setShowChanges(true); setNonce((n) => n + 1); }
      }
    });
    return () => { un.then((f) => f()).catch(() => { /* already gone */ }); };
  }, [path]);
  useEffect(() => {
    let alive = true;
    // Keyed by path, so this starts from the skeleton; a refresh keeps the file on screen while it reloads.
    setError(null);
    setBusy(true);
    api.readProjectFile(project.id, path)
      .then((p) => { if (alive) { setPreview(p); setBase((b) => b ?? p.text ?? null); } })
      .catch((e) => { if (alive) { setPreview(null); setError(errText(e)); } })
      .finally(() => { if (alive) setBusy(false); });
    return () => { alive = false; };
  }, [project.id, path, nonce]);
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  const isMd = ext === "md" || ext === "markdown";
  const isCsv = ext === "csv" || ext === "tsv";
  const cells = useMemo(() => (ext === "ipynb" && preview?.text ? parseNotebook(preview.text) : null), [ext, preview]);
  const changes = useMemo(() => (base != null && preview?.text != null && preview.text !== base ? diffLines(base, preview.text) : null), [base, preview]);
  const counts = changes && { add: changes.filter((r) => r.kind === "add").length, del: changes.filter((r) => r.kind === "del").length };
  const slash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  const full = `${project.path.replace(/[\\/]+$/, "")}\\${path.replace(/\//g, "\\")}`;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className={TOOLBAR}>
        <IconButton label="Back to files" tipSide="bottom" tipAlign="start" onClick={onBack}><ArrowLeft className="size-4" /></IconButton>
        <span className="flex min-w-0 flex-1 items-baseline overflow-hidden px-1 font-mono text-xs" title={path}>
          {slash > 0 && <span className="min-w-0 shrink-[2] truncate text-fg-subtle" dir="rtl"><bdi dir="ltr">{path.slice(0, slash + 1)}</bdi></span>}
          <span className="min-w-0 max-w-full shrink-0 truncate text-fg">{path.slice(slash + 1)}</span>
        </span>
        {preview && <span className="tabular shrink-0 px-1 text-micro text-fg-subtle">{fmtSize(preview.size)}</span>}
        {counts && counts.add + counts.del > 0 && (
          <button
            type="button"
            aria-pressed={showChanges}
            onClick={() => setShowChanges((v) => !v)}
            title={showChanges ? "Show the file" : "Show what changed since you opened it"}
            className={cn("tabular h-7 shrink-0 rounded-lg px-2 font-mono text-micro transition-[background-color,transform] duration-[160ms] ease-out hover:bg-surface-2 active:scale-[0.97]", showChanges && "bg-surface-2", FOCUS_RING)}
          >
            <span className="text-good">+{counts.add}</span> <span className="text-danger">−{counts.del}</span>
          </button>
        )}
        {(isMd || isCsv || cells) && preview?.kind === "text" && !(showChanges && changes) && (
          <IconButton
            label="Show source"
            tipSide="bottom"
            active={raw}
            aria-pressed={raw}
            onClick={() => setRaw((r) => !r)}
          >
            <Code2 className="size-4" />
          </IconButton>
        )}
        <IconButton label="Refresh" tipSide="bottom" aria-busy={busy || undefined} onClick={() => { if (!busy) setNonce((n) => n + 1); }}>
          <RefreshCw className={cn("size-4", busy && nonce > 0 && "animate-spin")} />
        </IconButton>
        <IconButton label="Open with the default app" tipSide="bottom" tipAlign="end" onClick={() => void openPath(full).catch(() => { /* ignore */ })}>
          <ExternalLink className="size-4" />
        </IconButton>
      </div>
      <div className="flex min-h-0 flex-1 flex-col overflow-auto">
        {error && <div className="px-2 pb-2"><ErrorNote error={error} /></div>}
        {!preview && !error && (
          // Left edge matches the code gutter (pl-3), so nothing shifts when the file lands.
          <div aria-hidden className="space-y-2 pb-2 pl-3 pr-4 pt-1">
            <Skeleton className="h-2.5 w-3/4" /><Skeleton className="h-2.5 w-1/2" /><Skeleton className="h-2.5 w-2/3" /><Skeleton className="h-2.5 w-2/5" />
          </div>
        )}
        {preview?.kind === "text" && (
          <div key={raw ? "raw" : "view"} className="flex shrink-0 grow animate-lf-fade flex-col">
            {showChanges && changes ? <ChangesView rows={changes} />
              : cells && !raw ? <NotebookView cells={cells} />
              : isMd && !raw && !spot?.from ? <div className="px-4 pb-6 pt-1"><FileMarkdown projectId={project.id} file={path} text={preview.text ?? ""} /></div>
              : isCsv && !raw ? <CsvView text={preview.text ?? ""} sep={ext === "tsv" ? "\t" : ","} />
              : <div className="pb-4"><CodeView text={preview.text ?? ""} ext={ext} spot={spot} /></div>}
          </div>
        )}
        {preview?.kind === "image" && url && (
          <div className="flex justify-center px-4 pb-4 pt-1"><img src={url} alt={path} className="max-w-full animate-lf-fade rounded-lg bg-surface-2 shadow-sheet" /></div>
        )}
        {preview?.kind === "pdf" && url && <iframe title={path} src={spot?.page ? `${url}#page=${spot.page}` : url} key={spot?.page ?? 0} className="min-h-0 w-full flex-1 border-0 bg-surface" />}
        {(preview?.kind === "binary" || preview?.kind === "too_large") && (
          <PanelEmpty>
            <EmptyState
              compact
              title={preview.kind === "binary" ? "No preview for this file" : "Too large to preview"}
              action={<Button variant="secondary" onClick={() => void openPath(full).catch(() => { /* ignore */ })}>Open with the default app</Button>}
            >
              {preview.kind === "binary" ? "Open it in the app that handles this type." : `${fmtSize(preview.size)} is over the preview limit.`}
            </EmptyState>
          </PanelEmpty>
        )}
      </div>
    </div>
  );
}

function FilesTab({ project }: { project: Project }) {
  const filePath = useApp((s) => s.filePath);
  const openFile = useApp((s) => s.openFile);
  // The tree stays mounted while a file is open, so expanded folders and the scroll position
  // survive "Back to files", and the last opened file stays highlighted.
  const [lastFile, setLastFile] = useState<string | null>(filePath);
  useEffect(() => { if (filePath) setLastFile(filePath); }, [filePath]);
  return (
    <>
      <div className={cn("min-h-0 flex-1 flex-col", filePath ? "hidden" : "flex")}>
        <FileTree project={project} selected={lastFile} onOpen={openFile} />
      </div>
      {filePath && <FileViewer key={filePath} project={project} path={filePath} onBack={() => openFile(null)} />}
    </>
  );
}

// ---------- terminal ----------

function TerminalTab({ project }: { project: Project }) {
  const host = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [ended, setEnded] = useState(false);
  const [live, setLive] = useState(false);
  const [nonce, setNonce] = useState(0);
  const remote = project.defaultBackend === "kaggle";

  useEffect(() => {
    if (remote || !host.current) return;
    const css = getComputedStyle(document.documentElement);
    // Fallbacks are the dark theme's token values (index.css), used only if a variable is missing.
    const term = new Terminal({
      fontFamily: '"Cascadia Mono", Consolas, monospace',
      fontSize: 12,
      cursorBlink: true,
      theme: {
        background: css.getPropertyValue("--lf-bg").trim() || "#1b1b1a",
        foreground: css.getPropertyValue("--lf-fg").trim() || "#ecebe7",
        cursor: css.getPropertyValue("--lf-accent").trim() || "#9ba4ff",
        selectionBackground: (() => {
          const acc = css.getPropertyValue("--lf-accent").trim();
          return /^#[0-9a-f]{6}$/i.test(acc) ? `${acc}45` : "#9ba4ff45";
        })(),
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host.current);
    try { fit.fit(); } catch { /* not laid out yet */ }
    let id: string | null = null;
    let disposed = false;
    setEnded(false);
    setError(null);
    setLive(false);
    // The shell can speak before its id is known here. Its first words ask where the cursor is, and it waits for the
    // answer: lost, the terminal would stay empty.
    const early: { id: string; data?: string; exit?: boolean }[] = [];
    const unData = events.onTermData((d) => { if (d.id === id) term.write(d.data); else if (id === null) early.push(d); });
    const unExit = events.onTermExit((d) => { if (d.id === id) setEnded(true); else if (id === null) early.push({ ...d, exit: true }); });
    Promise.all([unData, unExit]).then(() => (disposed ? null : api.termOpen(project.id, term.cols, term.rows)))
      .then((tid) => {
        if (tid === null) return;
        if (disposed) { void api.termClose(tid); return; }
        id = tid;
        for (const d of early.splice(0)) if (d.id === tid) { if (d.exit) setEnded(true); else term.write(d.data ?? ""); }
        setLive(true);
        term.focus();
      })
      .catch((e) => setError(errText(e)));
    const input = term.onData((data) => { if (id) void api.termWrite(id, data).catch(() => setEnded(true)); });
    const ro = new ResizeObserver(() => {
      try { fit.fit(); } catch { return; }
      if (id) void api.termResize(id, term.cols, term.rows).catch(() => { /* closed */ });
    });
    ro.observe(host.current);
    return () => {
      disposed = true;
      ro.disconnect();
      input.dispose();
      unData.then((f) => f());
      unExit.then((f) => f());
      if (id) void api.termClose(id);
      term.dispose();
    };
  }, [project.id, remote, nonce]);

  if (remote) {
    return (
      <PanelEmpty>
        <EmptyState compact title="No shell for Kaggle projects">Run logs are on the Runs page.</EmptyState>
      </PanelEmpty>
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {error && (
        <Notice
          tone="danger"
          role="alert"
          className="mx-2 mb-2 shrink-0"
          action={<Button size="sm" variant="ghost" onClick={() => setNonce((n) => n + 1)}>Try again</Button>}
        >
          Could not start a shell: {error}
        </Notice>
      )}
      {ended && (
        <Notice
          role="status"
          className="mx-2 mb-2 shrink-0"
          action={<Button size="sm" variant="ghost" className="text-fg" onClick={() => setNonce((n) => n + 1)}>Start a new shell</Button>}
        >
          The shell has exited.
        </Notice>
      )}
      {/* Kept laid out (invisible, not hidden) until the shell starts, so xterm can measure its size. */}
      <div ref={host} className={cn("min-h-0 flex-1 bg-bg pb-2 pl-3 pr-1", !live && "invisible")} />
    </div>
  );
}

// ---------- panel ----------

/** As a drawer the panel works like a dialog: it takes the focus, Escape closes it, and the focus goes back to what opened it. */
function useDrawerFocus(box: RefObject<HTMLElement | null>, tab: PanelTab | null) {
  const drawer = useDrawer();
  const opener = useRef<HTMLElement | null>(null);
  const last = useRef<PanelTab | null>(null);
  const place = useApp((s) => `${s.view}:${s.projectId}:${s.chatId}:${s.runId}`);
  const lastPlace = useRef(place);

  useLayoutEffect(() => {
    const at = document.activeElement as HTMLElement | null;
    const free = !at || at === document.body || !!box.current?.contains(at);
    if (drawer) {
      last.current = tab;
      if (!free) opener.current = at;
      // The terminal takes the focus by itself once its shell is up.
      if (!box.current?.contains(at)) box.current?.focus({ preventScroll: true });
      return;
    }
    const from = opener.current, was = last.current;
    opener.current = null;
    last.current = null;
    // Still open, now beside the page: the focus is where it belongs.
    if (!was || tab || !free) return;
    // What opened it can be gone (an item of a menu): then the panel's own button in the title bar.
    const label = PANEL_TABS.find((t) => t.id === was)?.label;
    const back = from?.isConnected ? from : document.querySelector<HTMLElement>(`[role="toolbar"][aria-label="Panels"] [aria-label="${label}"]`);
    back?.focus({ preventScroll: true });
  }, [drawer, tab, box]);

  // Another page was asked for: the drawer would only cover it.
  useEffect(() => {
    if (lastPlace.current === place) return;
    lastPlace.current = place;
    const { panel, togglePanel } = useApp.getState();
    if (small.matches && panel) togglePanel(panel);
  }, [place]);

  useEffect(() => {
    if (!drawer) return;
    // On the document: after the fields and rows of the page, which close their own things first, and before
    // the window, where Escape would refuse the agent's request. Menus and dictation take the key before both.
    const onKey = (e: KeyboardEvent) => {
      const t = e.target instanceof Element ? e.target : null;
      if (e.key !== "Escape" || e.isComposing || escapeTaken(e) || t?.closest(".xterm")) return;
      // The field that had the key is gone: it used the key to close itself.
      if (t && !t.isConnected) return;
      const { panel, togglePanel } = useApp.getState();
      if (!panel) return;
      e.preventDefault();
      e.stopPropagation();
      togglePanel(panel);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [drawer]);
  return drawer;
}

export default function RightPanel() {
  const panel = useApp((s) => s.panel);
  const width = useApp((s) => s.panelWidth);
  const setWidth = useApp((s) => s.setPanelWidth);
  const togglePanel = useApp((s) => s.togglePanel);
  const project = useApp((s) => (s.projectOpen ? s.projects.find((p) => p.id === s.projectId) ?? null : null));
  const drag = useRef<{ x: number; w: number } | null>(null);
  const [dragging, setDragging] = useState(false);

  const onMove = useCallback((e: PointerEvent) => {
    if (drag.current) setWidth(drag.current.w + (drag.current.x - e.clientX));
  }, [setWidth]);
  const onUp = useCallback(() => {
    drag.current = null;
    setDragging(false);
    document.body.style.cursor = "";
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
  }, [onMove]);

  // The shell survives switching tabs and closing the panel; it ends with the project.
  const [termFor, setTermFor] = useState<string | null>(null);
  useEffect(() => { if (panel === "terminal" && project) setTermFor(project.id); }, [panel, project]);
  useEffect(() => { if (termFor && project?.id !== termFor) setTermFor(null); }, [project, termFor]);

  const openPage = useApp((s) => s.openPage);
  const wanted = useApp((s) => s.page);
  const tab = PANEL_TABS.find((t) => t.id === panel);
  // Every page is about the open project.
  const page = tab?.id === "tasks" && project ? wanted : null;
  const needsProject = !!tab?.needsProject && !project;
  const box = useRef<HTMLElement>(null);
  const drawer = useDrawerFocus(box, panel);
  return (
    <aside
      ref={box}
      tabIndex={drawer ? -1 : undefined}
      // Beside the page where there is room for both; in a window under 1200px it lies over the page, as a drawer
      // under the title bar, whose buttons open and close it.
      className={cn(
        "relative mb-2 mr-2 mt-px focus-visible:outline-none! max-w-[calc(100vw-44rem)] shrink-0",
        "max-[1199px]:absolute max-[1199px]:bottom-0 max-[1199px]:right-0 max-[1199px]:top-10 max-[1199px]:z-30 max-[1199px]:max-w-[calc(100vw-16rem)] max-[1199px]:animate-lf-slide-in",
        tab ? "flex" : "hidden",
      )}
      style={{ width }}
      aria-label={tab?.label ?? "Panel"}
    >
      {/* Searches that start in the open chat bring up Sources (or mark its tab). */}
      <SourcesAutoShow />
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize the panel"
        aria-valuemin={MIN_W}
        aria-valuemax={MAX_W}
        aria-valuenow={Math.round(width)}
        aria-valuetext={`${Math.round(width)} pixels`}
        tabIndex={0}
        className="group absolute inset-y-0 -left-2 z-10 w-2 cursor-col-resize focus:outline-none"
        onDoubleClick={() => setWidth(DEFAULT_W)}
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft") { e.preventDefault(); setWidth(Math.min(MAX_W, width + 16)); }
          else if (e.key === "ArrowRight") { e.preventDefault(); setWidth(Math.max(MIN_W, width - 16)); }
          else if (e.key === "Home") { e.preventDefault(); setWidth(DEFAULT_W); }
        }}
        onPointerDown={(e) => {
          e.preventDefault();
          drag.current = { x: e.clientX, w: width };
          setDragging(true);
          document.body.style.cursor = "col-resize";
          window.addEventListener("pointermove", onMove);
          window.addEventListener("pointerup", onUp);
        }}
      >
        <span
          aria-hidden
          className={cn(
            "absolute inset-y-3 left-1/2 w-0.5 -translate-x-1/2 rounded-full transition-opacity duration-150",
            // Neutral on hover; the accent only marks focus and an active drag.
            dragging ? "bg-accent/60 opacity-100"
              : "bg-border-strong opacity-0 group-hover:opacity-100 group-hover:delay-150 group-focus-visible:bg-accent/60 group-focus-visible:opacity-100 group-focus-visible:delay-0",
          )}
        />
      </div>

      <div data-perch="panel" className="flex min-w-0 flex-1 flex-col overflow-hidden rounded-xl bg-bg shadow-sheet max-[1199px]:shadow-pop">
        {tab && (
          <div className={cn("flex h-10 shrink-0 items-center gap-2 pr-2", page ? "pl-2" : "pl-4")}>
            {page && <IconButton label="Back to the overview" tipSide="bottom" tipAlign="start" onClick={() => openPage(null)}><ArrowLeft className="size-4" /></IconButton>}
            <h2 className="min-w-0 flex-1 truncate text-ui font-medium text-fg">{page ? pageTitle(page) : tab.label}</h2>
            <IconButton
              label={`Close ${tab.label}`}
              shortcut={tab.shortcut}
              aria-keyshortcuts={ariaKeys(tab.shortcut)}
              tipSide="bottom"
              tipAlign="end"
              onClick={() => togglePanel(tab.id)}
            >
              <X className="size-4" />
            </IconButton>
          </div>
        )}
        {needsProject && (
          <PanelEmpty>
            <EmptyState compact title="No project open">
              Open a project to see its {tab?.id === "files" ? "files" : "terminal"}.
            </EmptyState>
          </PanelEmpty>
        )}
        {tab?.id === "files" && project && <FilesTab key={project.id} project={project} />}
        {termFor && project?.id === termFor && (
          <div className={cn("min-h-0 flex-1 flex-col", tab?.id === "terminal" ? "flex" : "hidden")}>
            <TerminalTab key={project.id} project={project} />
          </div>
        )}
        {tab?.id === "tasks" && (page && project ? <PageBody key={JSON.stringify(page) + project.id} page={page} project={project} /> : <TasksBody />)}
        {tab?.id === "ask" && <RunAsk />}
        {tab?.id === "sources" && <SourcesPanel />}
      </div>
    </aside>
  );
}
