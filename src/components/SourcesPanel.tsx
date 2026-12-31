// The right panel's Sources tab: every search of the open chat, newest first, one chatcn
// SearchResults per search call (papers, the web, the Hugging Face Hub), and the pages the agent
// read as one compact list. Results open in the system browser, never in the app window.
// useSourcesAutoShow opens the tab when a search starts in the open chat (see RightPanel).
import { memo, useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { BookmarkCheck, BookmarkPlus, BookOpen, Boxes, FileText, Globe, LayoutList, List } from "lucide-react";
import { SearchResults, type SearchResult, type SearchResultsVariant } from "@/components/ui/chatcn/search-results";
import { safeOpen } from "./chat/SafeMarkdown";
import { api, errText, type Message, type SavedPaper } from "../lib/api";
import { DRAWER_QUERY } from "../lib/oneplace";
import { useOpenChatFeed } from "../lib/openChatFeed";
import {
  chatSearches, filterGroups, liveSearches, type SearchGroup, type SourceFilter, type SourceKind, type SourceResult,
} from "../lib/searchResults";
import { useSourcesDot } from "../lib/sourcesDot";
import { useApp } from "../lib/store";
import { EmptyState, ErrorNote, IconButton, RelTime, Segmented, useNow } from "./ui";

const FILTERS: { id: SourceFilter; label: string; title?: string }[] = [
  { id: "all", label: "All" },
  { id: "papers", label: "Papers", title: "search_papers and get_paper" },
  { id: "web", label: "Web", title: "Web searches" },
  { id: "hub", label: "Models", title: "Models and datasets on the Hugging Face Hub and Kaggle" },
  { id: "pages", label: "Pages", title: "Pages read" },
];

const KIND_ICON: Record<SourceKind, typeof Globe> = { papers: BookOpen, web: Globe, hub: Boxes, pages: FileText };
const HUB_LABEL: Record<string, string> = { models: "Hub models", datasets: "Hub datasets", papers: "Hub papers", spaces: "Hub spaces" };

function groupLabel(g: SearchGroup) {
  if (g.kind === "pages") {
    if (g.status === "error") return "Page not read";
    const n = g.results.length;
    return g.status === "running" || g.status === "waiting" ? "Reading pages" : `${n} page${n === 1 ? "" : "s"} read`;
  }
  if (g.kind === "papers") return /get_?paper/i.test(g.tool) ? "Paper" : "Papers";
  if (g.kind === "hub") return /find_?dataset/i.test(g.tool) ? "Datasets" : HUB_LABEL[g.hubKind ?? ""] ?? "Hugging Face Hub";
  return "Web";
}

const read = (key: string, ok: (v: string) => boolean, fallback: string) => {
  try { const v = localStorage.getItem(key); return v && ok(v) ? v : fallback; } catch { return fallback; }
};
const keep = (key: string, v: string) => { try { localStorage.setItem(key, v); } catch { /* per-viewer convenience only */ } };

/** The feed's messages when they are the open chat's: during a chat switch the feed can still hold
 *  the previous chat's list for a moment, and that list must not count for this one. */
const ownMessages = (messages: Message[], chatId: string | null): Message[] =>
  !chatId || messages.some((m) => m.chatId && m.chatId !== chatId) ? [] : messages;

const urlKey = (u?: string | null) => (u ?? "").trim().toLowerCase().replace(/^https?:\/\/(www\.)?/, "").replace(/\/+$/, "");
const titleKey = (t?: string | null) => (t ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const paperSource = (url: string) => (/arxiv\.org/i.test(url) ? "arxiv" : /doi\.org/i.test(url) ? "doi" : "web");

/** The open project's saved papers, to mark results already on the Literature page. */
function useSavedPapers(projectId: string | null, wanted: boolean) {
  const [saved, setSaved] = useState<SavedPaper[]>([]);
  const load = useCallback(() => {
    if (!projectId) return;
    api.listProjectPapers(projectId).then(setSaved, () => { /* the Save button still works */ });
  }, [projectId]);
  useEffect(() => {
    setSaved([]);
    if (!wanted) return;
    load();
    // Agents save papers mid-turn (save_paper, get_paper); look again when the window comes back.
    window.addEventListener("focus", load);
    return () => window.removeEventListener("focus", load);
  }, [load, wanted]);
  const keys = useMemo(() => {
    const s = new Set<string>();
    for (const p of saved) { if (p.url) s.add(`u:${urlKey(p.url)}`); s.add(`t:${titleKey(p.title)}`); }
    return s;
  }, [saved]);
  const has = useCallback((r: SourceResult) => keys.has(`u:${urlKey(r.url)}`) || keys.has(`t:${titleKey(r.title)}`), [keys]);
  const add = useCallback((p: SavedPaper) => setSaved((l) => [p, ...l.filter((x) => x.id !== p.id)]), []);
  return useMemo(() => ({ has, add }), [has, add]);
}

function SaveButton({ result, saved, onSave }: { result: SourceResult; saved: boolean; onSave: (r: SourceResult) => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  if (saved) {
    return (
      <IconButton size="sm" label="Saved to Literature. Open Literature" tipAlign="end" onClick={() => useApp.getState().setView("literature")}>
        <BookmarkCheck className="text-accent" />
      </IconButton>
    );
  }
  return (
    <IconButton
      size="sm"
      label="Save to Literature"
      tipAlign="end"
      aria-busy={busy || undefined}
      disabled={busy}
      onClick={async () => { setBusy(true); try { await onSave(result); } finally { setBusy(false); } }}
    >
      <BookmarkPlus />
    </IconButton>
  );
}

const Group = memo(function Group({
  group, variant, now, onOpen, actions,
}: {
  group: SearchGroup; variant: SearchResultsVariant; now: number;
  onOpen: (r: SearchResult, i: number, e: MouseEvent) => void;
  actions?: (r: SearchResult, i: number) => ReactNode;
}) {
  const Icon = KIND_ICON[group.kind];
  const pages = group.kind === "pages";
  const waiting = group.status === "waiting";
  return (
    <article aria-label={`${groupLabel(group)}${group.query && !pages ? `: ${group.query}` : ""}`} className="py-3">
      <div className="flex items-center gap-1.5 text-micro text-fg-subtle">
        <Icon aria-hidden className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate font-medium uppercase tracking-wide">{groupLabel(group)}</span>
        <RelTime ms={group.startedAt} now={now} />
      </div>
      {waiting && !pages ? (
        <p className="pt-2 text-ui text-fg-muted">
          <span className="font-medium text-fg">{group.query || "Search"}</span> is waiting for your approval in the chat.
        </p>
      ) : (
        <SearchResults
          className="pt-1"
          results={group.results}
          query={pages ? undefined : group.query || undefined}
          hideHeader={pages}
          durationMs={group.durationMs}
          variant={pages ? "compact" : variant}
          loading={group.status === "running" && !pages}
          error={group.error}
          highlight={!pages}
          onResultClick={onOpen}
          resultActions={actions}
          empty={group.kind === "papers" ? "No papers matched. The agent may try other words." : "The agent may try other words."}
        />
      )}
      {group.note && <p className="pt-1 text-xs leading-relaxed text-fg-subtle">{group.note}</p>}
    </article>
  );
});

export default function SourcesPanel() {
  const chatId = useOpenChatFeed((s) => s.chatId);
  const messages = useOpenChatFeed((s) => s.messages);
  const projectId = useApp((s) => (s.projectOpen ? s.projectId : null));
  const [filter, setFilterState] = useState<SourceFilter>(() => read("lf.sources.kind", (v) => FILTERS.some((f) => f.id === v), "all") as SourceFilter);
  const [variant, setVariantState] = useState<SearchResultsVariant>(() => read("lf.sources.view", (v) => v === "list" || v === "compact", "list") as SearchResultsVariant);
  const setFilter = (f: SourceFilter) => { setFilterState(f); keep("lf.sources.kind", f); };
  const setVariant = (v: SearchResultsVariant) => { setVariantState(v); keep("lf.sources.view", v); };
  const [saveError, setSaveError] = useState<string | null>(null);

  const groups = useMemo(() => chatSearches(ownMessages(messages, chatId)), [chatId, messages]);
  const shown = useMemo(() => filterGroups(groups, filter), [groups, filter]);
  const counts = useMemo(() => {
    const c: Record<SourceFilter, number> = { all: groups.length, papers: 0, web: 0, hub: 0, pages: 0 };
    for (const g of groups) c[g.kind] += 1;
    return c;
  }, [groups]);
  const anyPapers = counts.papers > 0;
  const saved = useSavedPapers(projectId, anyPapers);
  const now = useNow(groups.length > 0, 30_000);

  const onOpen = useCallback((r: SearchResult, _i: number, e: MouseEvent) => { e.preventDefault(); safeOpen(r.url); }, []);
  const savePaper = useCallback(async (r: SourceResult) => {
    if (!projectId) return;
    setSaveError(null);
    try {
      const s = await api.saveProjectPaper(projectId, {
        title: r.title, authors: r.paper?.authors ?? [], year: r.paper?.published?.slice(0, 4) || null, source: paperSource(r.url), url: r.url,
      });
      saved.add(s);
      // Its open PDF follows, as on the Literature page; the saved row keeps "Get PDF" if this fails.
      if (r.paper?.openPdf) void api.getPaper(projectId, r.url).then((g) => saved.add(g.paper), () => {});
    } catch (e) {
      setSaveError(`Could not save the paper: ${errText(e)}`);
    }
  }, [projectId, saved]);
  const paperActions = useCallback((r: SearchResult) => {
    const src = r as SourceResult;
    if (!projectId || !src.paper) return null;
    return <SaveButton result={src} saved={saved.has(src)} onSave={savePaper} />;
  }, [projectId, saved, savePaper]);

  if (!chatId) {
    return (
      <div className="flex flex-1 flex-col justify-center px-6 pb-12">
        <EmptyState compact title="No chat open">Open a chat to see the papers, pages and models its agent finds.</EmptyState>
      </div>
    );
  }
  if (!groups.length) {
    return (
      <div className="flex flex-1 flex-col justify-center px-6 pb-12">
        <EmptyState compact title="No searches yet">
          When the agent searches for papers, on the web or on the Hugging Face Hub, its results show here.
        </EmptyState>
      </div>
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1.5 px-3 pb-2">
        <Segmented
          size="sm"
          label="Show searches"
          value={filter}
          onChange={setFilter}
          className="min-w-0"
          items={FILTERS.map((f) => ({
            id: f.id, title: f.title,
            label: <>{f.label}{f.id !== "all" && counts[f.id] > 0 && <>{" "}<span className="tabular text-fg-subtle">{counts[f.id]}</span></>}</>,
          }))}
        />
        <span className="flex-1" />
        {filter !== "pages" && (
          <Segmented
            size="sm"
            label="Result view"
            value={variant}
            onChange={setVariant}
            className="shrink-0"
            items={[
              { id: "list", title: "List", label: <><LayoutList aria-hidden className="size-3.5" /><span className="sr-only">List</span></> },
              { id: "compact", title: "Compact", label: <><List aria-hidden className="size-3.5" /><span className="sr-only">Compact</span></> },
            ]}
          />
        )}
      </div>
      {saveError && <div className="px-4"><ErrorNote error={saveError} /></div>}
      <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-4 pb-6">
        {shown.length === 0 ? (
          <EmptyState compact title="Nothing here yet">
            {filter === "pages" ? "The agent has not read a page in this chat." : `This chat has no ${FILTERS.find((f) => f.id === filter)?.title?.toLowerCase() ?? "searches"} yet.`}
          </EmptyState>
        ) : (
          <div className="divide-y divide-border">
            {shown.map((g) => (
              <Group key={g.id} group={g} variant={variant} now={now} onOpen={onOpen} actions={g.kind === "papers" ? paperActions : undefined} />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * Shows the Sources tab when a search starts in the open chat: opens the closed panel the first
 * time, and otherwise (and in a small window) marks the tab with a dot. It never switches away from a tab the user opened,
 * and searches that were already there when the chat was opened do nothing.
 */
/** useSourcesAutoShow in a component of its own, so the streaming feed re-renders only it. */
export function SourcesAutoShow() {
  useSourcesAutoShow();
  return null;
}

export function useSourcesAutoShow() {
  const chatId = useOpenChatFeed((s) => s.chatId);
  const messages = useOpenChatFeed((s) => s.messages);
  const panel = useApp((s) => s.panel);
  const st = useRef<{ chatId: string | null; openedAt: number; baseline: Set<string> | null; handled: Set<string>; opened: boolean }>(
    { chatId: null, openedAt: 0, baseline: null, handled: new Set(), opened: false },
  );
  useEffect(() => { if (panel === "sources") useSourcesDot.getState().set(false); }, [panel]);
  useEffect(() => {
    const s = st.current;
    if (s.chatId !== chatId) Object.assign(s, { chatId, openedAt: Date.now(), baseline: null, handled: new Set<string>(), opened: false });
    if (!chatId) return;
    // Only a list that is this chat's counts; the baseline is built from the first non-empty one.
    const own = ownMessages(messages, chatId);
    if (!own.length) return;
    const live = liveSearches(own);
    if (s.baseline === null) {
      // The first messages of the chat: what is already under way was not started here.
      s.baseline = new Set(live.filter((l) => !l.startedAt || l.startedAt < s.openedAt).map((l) => l.id));
    }
    const fresh = live.filter((l) => !s.handled.has(l.id) && !s.baseline!.has(l.id));
    if (!fresh.length) return;
    for (const l of fresh) s.handled.add(l.id);
    const app = useApp.getState();
    if (app.panel === "sources") return;
    // Where the panel is a drawer it would cover the chat, so there only the mark tells.
    if (app.panel === null && !s.opened && !window.matchMedia(DRAWER_QUERY).matches) { s.opened = true; app.openPanel("sources"); return; }
    useSourcesDot.getState().set(true);
  }, [chatId, messages]);
}
