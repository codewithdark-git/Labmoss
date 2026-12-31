// Literature: paper search (arXiv and OpenAlex) everywhere; inside a project also its saved papers, with
// the open PDF in the project's literature/ folder when there is one. Search results are chatcn
// SearchResults rows (site, title link, date and the abstract with the query words set heavier), each
// with the paper's own actions under it.
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Bookmark, BookmarkCheck, Check, ChevronRight, Copy, Download, ExternalLink, FileText, MessageSquare, Search, Trash2, X } from "lucide-react";
import { SearchResults, type SearchResult } from "@/components/ui/chatcn/search-results";
import { safeOpen } from "../components/chat/SafeMarkdown";
import { api, errText, type Paper, type SavedPaper } from "../lib/api";
import { useApp } from "../lib/store";
import { useChats } from "../lib/chats";
import { plainMath } from "../lib/plainMath";
import {
  Button, Collapse, EmptyState, ErrorNote, IconButton, InlineConfirm, Input, PageHeader, Skeleton, Tooltip, UnderlineTabs, cn, underlineTabPanelProps, useDisclosure, FOCUS_RING, REVEAL,
} from "../components/ui";

const RECENT_KEY = "lf.literature.recent";


/** Display names for stored source values. */
const SOURCE: Record<string, string> = {
  arxiv: "arXiv", openalex: "OpenAlex", crossref: "Crossref", semanticscholar: "Semantic Scholar", doi: "DOI", web: "Web", local: "Local file",
};

/** The id people cite: "arXiv:1706.03762" or the DOI. Web pages have none. */
function citeId(p: Paper): string | null {
  if (p.doi) return p.doi;
  return /arxiv\.org\//i.test(p.url) ? `arXiv:${p.id}` : null;
}

function authorsLine(a: string[]) {
  if (a.length <= 4) return a.join(", ");
  return `${a.slice(0, 3).join(", ")} +${a.length - 3} more`;
}

/** Opens http(s) links in the system browser, never in the app window. */
const open = (url?: string | null) => safeOpen(url ?? undefined);

function readRecent(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(0, 6) : [];
  } catch { return []; }
}

function writeRecent(list: string[]) {
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, 6))); } catch { /* per-viewer convenience only */ }
}

const normTitle = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** Is this search result already in the project's list? */
function isSaved(p: Paper, saved: SavedPaper[]) {
  const t = normTitle(p.title);
  return saved.some((s) => (s.url && s.url.includes(p.id)) || normTitle(s.title) === t);
}

// ---------- rows ----------

/** List rows sit on the sheet (no hairlines); hover and focus mark the row the revealed actions belong to. */
const ROW = "group lf-row -mx-3 rounded-lg px-3 py-3 hover:bg-surface-2 focus-within:bg-surface-2";
/** Hover fill for controls inside a row, one step above the row's own surface-2 hover. */
const IN_ROW_HOVER = "hover:bg-surface-3";
const TITLE = "text-left text-read font-medium leading-snug text-fg";
const TITLE_LINK = `rounded-md decoration-fg-subtle underline-offset-2 transition-colors duration-150 hover:underline ${FOCUS_RING}`;

/** A search result as chatcn's SearchResults expects it: the source and venue as the site, the abstract as the snippet. */
function toResult(p: Paper): SearchResult {
  const source = SOURCE[p.source?.toLowerCase()] ?? p.source;
  return {
    id: p.id,
    url: p.url,
    title: plainMath(p.title.replace(/\s+/g, " ").trim()),
    snippet: plainMath(p.summary.replace(/\s+/g, " ").trim()) || undefined,
    site: [source, p.venue].filter(Boolean).join(" · ") || undefined,
    date: p.published || undefined,
  };
}

const openResult = (r: SearchResult, _i: number, e: { preventDefault: () => void }) => { e.preventDefault(); safeOpen(r.url); };

/**
 * One paper of a search: the chatcn SearchResults row (one result, no header: the list has one), then
 * what the row cannot hold: authors and citations, the full abstract, copy id, save and the PDF.
 */
function PaperResult({ p, query, saved, onSave }: { p: Paper; query: string; saved?: boolean; onSave?: () => Promise<void> }) {
  const [saving, setSaving] = useState(false);
  const [copied, setCopied] = useState(false);
  const full = useDisclosure();
  const absId = useId();
  const copyTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(copyTimer.current), []);
  const cite = citeId(p);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(cite ?? p.url);
      setCopied(true);
      window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopied(false), 1400);
    } catch { /* clipboard unavailable */ }
  };
  const result = toResult(p);
  const summary = result.snippet ?? "";
  // The row shows two lines of the abstract; offer the rest when there is clearly more.
  const long = summary.length > 220;
  const authors = authorsLine(p.authors) || "Unknown authors";
  const cites = p.citations ? `${p.citations.toLocaleString()} citation${p.citations === 1 ? "" : "s"}` : null;
  return (
    <li className="group border-b border-chatcn-border last:border-b-0">
      {/* aria-label undefined: one result per instance, so no landmark per paper. */}
      <SearchResults results={[result]} query={query} hideHeader onResultClick={openResult} aria-label={undefined} />
      <div className="-mt-1.5 pb-3">
        <p className="flex min-w-0 items-baseline gap-1.5 text-xs">
          <span className="truncate text-fg-muted" title={p.authors.join(", ")}>{authors}</span>
          {cites && <span className="tabular shrink-0 text-fg-subtle">· {cites}</span>}
        </p>
        {long && (
          <Collapse open={full.open} mounted={full.mounted} id={absId}>
            <p className="mt-1.5 text-ui leading-5 text-fg-muted">{summary}</p>
          </Collapse>
        )}
        <div className="-ml-2 mt-1.5 flex h-7 items-center gap-1">
          <Tooltip content={copied ? "Copied" : cite ? "Copy id" : "Copy link"} align="start">
            <button
              type="button"
              onClick={copy}
              aria-label={cite ? `Copy id ${cite}` : "Copy link"}
              className={cn("lf-row inline-flex h-7 items-center gap-1.5 rounded-lg px-2 text-micro text-fg-subtle hover:text-fg", IN_ROW_HOVER, FOCUS_RING)}
            >
              {copied ? <Check aria-hidden className="size-3.5 text-good" /> : <Copy aria-hidden className="size-3.5" />}
              <span className="tabular max-w-[18rem] truncate font-mono">{cite ?? "Copy link"}</span>
            </button>
          </Tooltip>
          <span className="sr-only" role="status">{copied ? "Copied" : ""}</span>
          {long && (
            <button
              type="button"
              onClick={full.toggle}
              aria-expanded={full.open}
              aria-controls={absId}
              className={cn("inline-flex h-7 items-center gap-1 rounded-lg px-2 text-xs text-fg-muted transition-colors duration-150 hover:text-fg", IN_ROW_HOVER, FOCUS_RING)}
            >
              <ChevronRight aria-hidden className={cn("size-3.5 transition-transform duration-200 ease-[var(--ease-out)] motion-reduce:transition-none", full.open && "rotate-90")} />
              Full abstract
            </button>
          )}
          <div className="flex-1" />
          {onSave && saved && (
            <span className="inline-flex h-7 items-center gap-1.5 px-2 text-xs text-fg-muted" title="Already in this project's literature">
              <BookmarkCheck aria-hidden className="size-3.5 text-good" /> Saved
            </span>
          )}
          {onSave && !saved && (
            <Button
              size="sm"
              variant="ghost"
              loading={saving}
              onClick={async () => { setSaving(true); try { await onSave(); } finally { setSaving(false); } }}
              title="Save to this project's literature with its open PDF, where agents can read it"
              className={IN_ROW_HOVER}
            >
              {!saving && <Bookmark className="size-3.5" />} Save to project
            </Button>
          )}
          {p.pdfUrl && (
            <IconButton label={`Open PDF of ${result.title}`} tip="Open PDF" onClick={() => safeOpen(p.pdfUrl ?? undefined)} className={cn(IN_ROW_HOVER, REVEAL)}>
              <FileText className="size-4" />
            </IconButton>
          )}
        </div>
      </div>
    </li>
  );
}

function SavedRow({ p, onDelete, onGetPdf }: { p: SavedPaper; onDelete: () => Promise<boolean>; onGetPdf: () => Promise<string | null> }) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [getting, setGetting] = useState(false);
  const [noPdf, setNoPdf] = useState<string | null>(null);
  const openFile = useApp((s) => s.openFile);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const remove = async () => {
    setBusy(true);
    // On success the row unmounts; on failure the error shows above the list and the confirm stays open.
    if (!(await onDelete())) setBusy(false);
  };
  const chat = useChats((s) => (p.chatId ? s.chats?.find((c) => c.id === p.chatId) : undefined));
  const openChat = useApp((s) => s.openChat);
  const meta = [p.year, p.source ? SOURCE[p.source.toLowerCase()] ?? p.source : null].filter(Boolean).join(" · ");
  const linked = !!p.url && /^https?:/i.test(p.url);
  return (
    <article className={cn(ROW, confirm && "bg-surface-2")}>
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <h3 className="min-w-0">
            {linked ? (
              <button type="button" className={cn(TITLE, TITLE_LINK)} onClick={() => open(p.url)} title={p.url ?? undefined}>{plainMath(p.title)}</button>
            ) : <span className={TITLE}>{plainMath(p.title)}</span>}
          </h3>
          <div className="mt-0.5 flex min-w-0 items-baseline gap-1.5 text-xs">
            <span className="truncate text-fg-muted" title={p.authors.join(", ")}>{authorsLine(p.authors) || "Unknown authors"}</span>
            {meta && <span className="tabular shrink-0 text-fg-subtle">· {meta}</span>}
          </div>
          {p.note && <p className="mt-1.5 text-ui leading-5 text-fg-muted">{p.note}</p>}
          {p.pdfPath ? (
            <Button size="sm" variant="ghost" onClick={() => openFile(p.pdfPath!)} title={p.pdfPath} className={cn("-ml-2 mt-1.5", IN_ROW_HOVER)}>
              <FileText className="size-3.5" /> Open PDF
            </Button>
          ) : linked && !noPdf && (
            <Button
              size="sm"
              variant="ghost"
              loading={getting}
              onClick={async () => { setGetting(true); try { setNoPdf(await onGetPdf()); } finally { setGetting(false); } }}
              title="Save the open-access PDF into this project's literature folder"
              className={cn("-ml-2 mt-1.5", IN_ROW_HOVER)}
            >
              {!getting && <Download className="size-3.5" />} Get PDF
            </Button>
          )}
          {noPdf && (
            <p role="status" className="mt-1.5 text-xs leading-5 text-fg-muted">
              {noPdf} If you have access, put the PDF into the project's literature folder.{" "}
              <button type="button" onClick={() => open(p.url)} className={cn("inline-flex items-center gap-1 rounded-md text-fg underline-offset-2 hover:underline", FOCUS_RING)}>Open the page <ExternalLink aria-hidden className="size-3" /></button>
            </p>
          )}
          {p.chatId && (
            <button
              type="button"
              disabled={!chat}
              onClick={() => chat && openChat(chat.id)}
              className={cn("-ml-1 mt-1.5 inline-flex h-6 max-w-full items-center gap-1.5 rounded-md px-1 text-xs text-fg-subtle transition-colors duration-150 enabled:hover:bg-surface-3 enabled:hover:text-fg", FOCUS_RING)}
              title={chat ? "Open the chat that saved it" : "The chat was deleted"}
            >
              <MessageSquare aria-hidden className="size-3.5 shrink-0" />
              <span className="truncate">Saved by the agent{chat ? ` in “${chat.title || "Untitled chat"}”` : ""}</span>
            </button>
          )}
        </div>
        {confirm ? (
          <InlineConfirm
            layout="row"
            question="Remove this paper?"
            verb="Remove paper"
            busy={busy}
            onConfirm={() => void remove()}
            onCancel={() => setConfirm(false)}
            returnFocus={() => triggerRef.current}
            className="-mr-1 -mt-1"
          />
        ) : (
          <IconButton
            ref={triggerRef}
            label={`Remove ${p.title}`}
            tip="Remove paper…"
            tipSide="bottom"
            tipAlign="end"
            tone="danger"
            onClick={() => setConfirm(true)}
            className={cn("-mr-1 -mt-1", REVEAL)}
          >
            <Trash2 className="size-4" />
          </IconButton>
        )}
      </div>
    </article>
  );
}

function RowSkeleton() {
  return (
    <div className="space-y-1" aria-hidden>
      {[0, 1, 2, 3].map((i) => (
        <div key={i} className="space-y-2 py-3">
          <div className="flex gap-4">
            <Skeleton className={cn("h-4", i % 2 ? "w-2/3" : "w-3/4")} />
            <Skeleton className="ml-auto h-3 w-12" />
          </div>
          <Skeleton className="h-3 w-1/3" />
          <Skeleton className="h-3 w-full" />
          <Skeleton className="h-3 w-5/6" />
        </div>
      ))}
    </div>
  );
}

function List({ children }: { children: ReactNode }) {
  return <div className="space-y-1">{children}</div>;
}

// ---------- page ----------

type Tab = "saved" | "search";

/** The last search, so that a look at another page does not lose it. Kept until Labmoss closes. */
let lastSearch: { query: string; results: Paper[]; notes: string[]; took?: number } | null = null;

export default function Literature() {
  const [q, setQ] = useState(lastSearch?.query ?? "");
  const [results, setResults] = useState<Paper[] | null>(lastSearch?.results ?? null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notes, setNotes] = useState<string[]>(lastSearch?.notes ?? []);
  const [lastQuery, setLastQuery] = useState(lastSearch?.query ?? "");
  const [took, setTook] = useState<number | undefined>(lastSearch?.took);
  const [recent, setRecent] = useState<string[]>(readRecent);
  const projectId = useApp((s) => (s.projectOpen ? s.projectId : null));
  const [tab, setTab] = useState<Tab>(projectId && !lastSearch ? "saved" : "search");
  const [saved, setSaved] = useState<SavedPaper[] | null>(null);
  const [savedError, setSavedError] = useState<string | null>(null);
  const seq = useRef(0);

  const loadSaved = useCallback(async () => {
    if (!projectId) return;
    try { setSaved(await api.listProjectPapers(projectId)); setSavedError(null); }
    catch (e) { setSavedError(`Could not load saved papers: ${errText(e)}`); setSaved((s) => s ?? []); }
  }, [projectId]);
  useEffect(() => { setSaved(null); setTab(projectId && !lastSearch ? "saved" : "search"); void loadSaved(); }, [projectId, loadSaved]);
  // Agents save papers mid-turn; refresh when the window regains focus or the tab is shown.
  useEffect(() => {
    if (!projectId) return;
    const f = () => void loadSaved();
    window.addEventListener("focus", f);
    return () => window.removeEventListener("focus", f);
  }, [projectId, loadSaved]);

  const savePaper = async (p: Paper) => {
    if (!projectId) return;
    try {
      // Saved at once; its PDF follows, so a slow publisher never holds the button.
      const s = await api.saveProjectPaper(projectId, {
        title: p.title.replace(/\s+/g, " ").trim(), authors: p.authors, year: p.published.slice(0, 4) || null, source: p.source, url: p.url,
      });
      setSaved((list) => [s, ...(list ?? []).filter((x) => x.id !== s.id)]);
      if (p.pdfUrl) void getPdf(s).catch(() => { /* "Get PDF" stays on the saved row */ });
    } catch (e) {
      setError(`Could not save the paper: ${errText(e)}`);
    }
  };
  /** Save the open PDF of a listed paper. Returns why there is none, or null. */
  const getPdf = async (s: SavedPaper): Promise<string | null> => {
    if (!projectId || !s.url) return null;
    const r = await api.getPaper(projectId, s.url);
    setSaved((l) => (l ?? []).map((x) => (x.id === s.id || x.id === r.paper.id ? r.paper : x)));
    return r.noPdf ?? null;
  };
  const removePaper = async (id: string) => {
    try {
      await api.deleteProjectPaper(id);
      setSaved((l) => (l ?? []).filter((x) => x.id !== id));
      setSavedError(null);
      return true;
    } catch (e) {
      setSavedError(`Could not remove the paper: ${errText(e)}`);
      return false;
    }
  };

  const search = async (override?: string) => {
    const query = (override ?? q).trim();
    if (!query) return;
    if (override != null) setQ(override);
    const my = ++seq.current;
    setLoading(true);
    setError(null);
    try {
      setTab("search");
      const t0 = performance.now();
      const r = await api.searchPapers(query, 20);
      if (my !== seq.current) return;
      // Also when the page was left meanwhile: the results are there on the way back.
      lastSearch = { query, results: r.papers, notes: r.notes, took: performance.now() - t0 };
      setTook(lastSearch.took);
      setResults(r.papers);
      setNotes(r.notes);
      setLastQuery(query);
      const next = [query, ...recent.filter((x) => x.toLowerCase() !== query.toLowerCase())].slice(0, 6);
      setRecent(next);
      writeRecent(next);
    } catch (e) {
      if (my !== seq.current) return;
      setError(`Search failed: ${errText(e).replace(/\.$/, "")}. Check your connection and try again.`);
    } finally {
      if (my === seq.current) setLoading(false);
    }
  };

  const showSaved = !!projectId && tab === "saved";

  const tabIds = useId();
  const selectTab = (t: Tab) => { setTab(t); if (t === "saved") void loadSaved(); };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader
        width={760}
        title="Literature"
        subtitle={projectId ? "Agents see the saved papers in every chat of this project." : undefined}
      />
      <div className="mx-auto w-full max-w-[760px] shrink-0">
        <div className="px-6">
          <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); void search(); }}>
            <Input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              leading={<Search />}
              wrapperClassName="flex-1"
              placeholder="Keywords, title, DOI, arXiv id or a link to a paper"
              autoFocus
              aria-label="Search papers"
              spellCheck={false}
            />
            <Button type="submit" variant="primary" loading={loading} disabled={!q.trim()}>Search</Button>
          </form>

          {recent.length > 0 && (
            <div className="mt-2 flex flex-wrap items-center gap-1">
              <span className="mr-1 text-xs text-fg-subtle">Recent</span>
              {recent.map((r) => (
                <button
                  key={r}
                  type="button"
                  onClick={() => void search(r)}
                  title={r}
                  className={cn("lf-row h-6 max-w-[16rem] truncate rounded-md bg-surface-2 px-2 text-xs text-fg-muted hover:bg-surface-3 hover:text-fg", FOCUS_RING)}
                >
                  {r}
                </button>
              ))}
              <IconButton size="sm" label="Clear recent searches" onClick={() => { setRecent([]); writeRecent([]); }}>
                <X />
              </IconButton>
            </div>
          )}
        </div>

        {projectId && (
          <UnderlineTabs<Tab>
            className="mt-6 px-6"
            label="Literature"
            idBase={tabIds}
            value={tab}
            onChange={selectTab}
            items={[
              { id: "saved", label: "Saved", count: saved ? saved.length : null },
              { id: "search", label: "Search results" },
            ]}
          />
        )}
      </div>

      <div className="sr-only" role="status" aria-live="polite">
        {loading ? "Searching papers…" : results && !showSaved ? `${results.length} result${results.length === 1 ? "" : "s"} for ${lastQuery}` : ""}
      </div>
      <div className="lf-page-scroll min-h-0 flex-1 overflow-y-auto">
        <div
          key={showSaved ? "saved" : "search"}
          {...(projectId ? underlineTabPanelProps(tabIds, tab) : {})}
          className={cn("mx-auto w-full max-w-[760px] px-6 pb-10 focus:outline-none", projectId ? "pt-4" : "pt-6")}
        >
          {showSaved ? (
            <div className="space-y-3">
              <ErrorNote error={savedError} />
              {!saved && <RowSkeleton />}
              {saved && saved.length === 0 && (
                <EmptyState title="No saved papers">
                  Save papers from a search, or ask the agent to find and save related work.
                </EmptyState>
              )}
              {saved && saved.length > 0 && (
                <List>{saved.map((p) => <SavedRow key={p.id} p={p} onDelete={() => removePaper(p.id)} onGetPdf={() => getPdf(p).catch((e) => `Could not get the PDF: ${errText(e).replace(/\.$/, "")}.`)} />)}</List>
              )}
            </div>
          ) : (
            <div className="space-y-3">
              <ErrorNote error={error} />
              {loading && !results && <RowSkeleton />}
              {!loading && !results && !error && (
                <EmptyState title="Find related work">
                  Searches arXiv and OpenAlex, which covers every field and publisher.
                </EmptyState>
              )}
              {results && results.length === 0 && !loading && (
                <EmptyState title={`No papers match “${lastQuery}”`}>
                  Try broader keywords, or paste a DOI or a link to the paper.
                </EmptyState>
              )}
              {results && results.length > 0 && (
                <section aria-label={`Search results for ${lastQuery}`}>
                  {/* chatcn SearchResults' header, for the whole list (each row below is its own one-result instance). */}
                  <header className="flex min-h-8 flex-wrap items-baseline gap-x-3 gap-y-0.5">
                    <h2 className="chatcn-text-14 min-w-0 truncate text-chatcn-fg-muted">
                      Results for <span className="font-medium text-chatcn-fg">{lastQuery}</span>
                    </h2>
                    <p className="chatcn-text-12 tabular shrink-0 text-chatcn-fg-subtle">
                      {loading ? "Updating" : `${results.length.toLocaleString()} ${results.length === 1 ? "result" : "results"}${took != null ? ` in ${(took / 1000).toFixed(took < 10_000 ? 2 : 1)} s` : ""}`}
                    </p>
                  </header>
                  {notes.map((n) => <p key={n} className="text-xs text-warn">Some results may be missing. {n}</p>)}
                  <ul className={cn("transition-opacity duration-150 ease-out", loading && "opacity-60")}>
                    {results.map((p) => (
                      <PaperResult
                        key={p.id}
                        p={p}
                        query={lastQuery}
                        saved={projectId ? isSaved(p, saved ?? []) : undefined}
                        onSave={projectId ? () => savePaper(p) : undefined}
                      />
                    ))}
                  </ul>
                </section>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
