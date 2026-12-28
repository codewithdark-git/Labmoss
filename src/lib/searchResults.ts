// The searches of a chat, read back from its tool calls for the right panel's Sources tab.
// Pure functions over the tool output text the backend writes (websearch.rs, scholar.rs, hf.rs,
// datasets.rs and fetch_url in agents/builtin.rs), tolerant of anything else: an unknown shape falls back to the
// links found in the text. Tested in tests/searchResults.test.ts.
import type { Message, Part } from "./api";

type ToolPart = Extract<Part, { type: "tool" }>;

export type SourceKind = "papers" | "web" | "hub" | "pages";

export interface PaperMeta {
  authors: string[];
  /** "2023-05-01" or "2023", as the index gave it. */
  published?: string;
  venue?: string;
  citations?: number;
  /** The index knows an open-access PDF. */
  openPdf?: boolean;
}

export interface SourceResult {
  url: string;
  title: string;
  snippet?: string;
  /** Shown above the title in place of the domain. */
  site?: string;
  date?: string;
  paper?: PaperMeta;
}

export interface SearchGroup {
  /** The tool call id; a merged run of pages takes the newest call's id. */
  id: string;
  kind: SourceKind;
  tool: string;
  query: string;
  /** For hf_search: models, datasets, papers or spaces. */
  hubKind?: string;
  results: SourceResult[];
  status: "waiting" | "running" | "done" | "error";
  error?: string;
  /** A line the tool added, such as "one index did not answer". */
  note?: string;
  startedAt?: number;
  durationMs?: number;
  /** Pages read one after another are listed as one group; this is how many calls it holds. */
  calls?: number;
}

const norm = (name: string) => name.toLowerCase().replace(/[^a-z]/g, "");

/** Which kind of search a tool call is, or null when it is not one. */
export function searchKind(tool: string): SourceKind | null {
  const n = norm(tool);
  if (n === "searchpapers" || n === "getpaper") return "papers";
  if (n === "websearch") return "web";
  if (n === "hfsearch" || n === "finddataset") return "hub";
  if (n === "fetchurl" || n === "webfetch") return "pages";
  return null;
}

export const isSearchTool = (tool: string) => searchKind(tool) !== null;

function args(input: string): Record<string, unknown> {
  try {
    const v = JSON.parse(input || "{}");
    return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

const URL_LINE = /^https?:\/\/\S+$/i;
/** Only http(s) addresses become results: a javascript:, data: or file: URL is dropped. */
export const isHttpUrl = (url: string) => /^https?:\/\/[^\s/]/i.test(url.trim());
const clean = (s: string) => s.replace(/\s+/g, " ").trim();
const hostOf = (url: string) => { try { return new URL(url).host.replace(/^www\./, ""); } catch { return ""; } };

// ---------- web_search ----------

/** "1. Title\n   https://…\n   extract" blocks, joined by blank lines. */
export function parseWebSearch(out: string): SourceResult[] {
  if (/^No web results for /.test(out.trim())) return [];
  const results: SourceResult[] = [];
  let cur: string[] | null = null;
  const flush = () => {
    if (!cur) return;
    const head = cur[0].replace(/^\d+\.\s+/, "");
    const rest = cur.slice(1).map((l) => l.trim()).filter(Boolean);
    const i = rest.findIndex((l) => URL_LINE.test(l));
    if (i >= 0) {
      const extra = rest.slice(0, i);
      results.push({ title: clean([head, ...extra].join(" ")) || rest[i], url: rest[i], snippet: clean(rest.slice(i + 1).join(" ")) || undefined });
    }
    cur = null;
  };
  for (const line of out.split(/\r?\n/)) {
    if (/^\d+\.\s/.test(line)) { flush(); cur = [line]; } else if (cur) cur.push(line);
  }
  flush();
  return results.length ? results : linksIn(out);
}

// ---------- search_papers, get_paper ----------

/** "2023-05-01, NeurIPS, 120 citations, open PDF" from scholar.rs `about`. */
export function parseAbout(about: string): Omit<PaperMeta, "authors"> {
  const parts = topLevelParts(about);
  const meta: Omit<PaperMeta, "authors"> = {};
  const venue: string[] = [];
  for (const p of parts) {
    if (/^no open PDF known$/i.test(p)) meta.openPdf = false;
    else if (/^open PDF$/i.test(p)) meta.openPdf = true;
    else if (/^\d+ citations?$/i.test(p)) meta.citations = Number(p.split(" ")[0]);
    else if (!meta.published && !venue.length && /^\d{4}(-\d{2}(-\d{2})?)?/.test(p)) meta.published = p;
    else venue.push(p);
  }
  if (venue.length) meta.venue = venue.join(", ");
  return meta;
}

/** Splits on ", " outside parentheses: a venue such as "arXiv (Cornell University, US)" stays one part. */
function topLevelParts(about: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let cur = "";
  for (let i = 0; i < about.length; i++) {
    const c = about[i];
    if (c === "(") depth += 1;
    else if (c === ")") depth = Math.max(0, depth - 1);
    if (depth === 0 && c === "," && about[i + 1] === " ") { parts.push(cur); cur = ""; i += 1; continue; }
    cur += c;
  }
  parts.push(cur);
  return parts.map((s) => s.trim()).filter(Boolean);
}

/** "Title (about)": the about part is the last parenthesised group, if it reads like one. It may
 *  hold one level of its own parentheses, as OpenAlex venues do ("arXiv (Cornell University)"). */
function titleAndAbout(line: string): { title: string; meta: Omit<PaperMeta, "authors"> } {
  const m = /^(.*\S)\s+\(((?:[^()]|\([^()]*\))*)\)\s*$/.exec(line.trim());
  if (m && /(open PDF|citations?|^\d{4})/i.test(m[2])) return { title: m[1], meta: parseAbout(m[2]) };
  return { title: line.trim(), meta: {} };
}

const splitAuthors = (line: string) =>
  line.replace(/\s*et al\.?$/, "").split(/,\s*/).map((a) => a.trim()).filter(Boolean);

function paperResult(head: string, body: string[]): SourceResult | null {
  const { title, meta } = titleAndAbout(head);
  const lines = body.map((l) => l.trim());
  const i = lines.findIndex((l) => URL_LINE.test(l));
  if (i < 0) return null;
  const authors = splitAuthors(lines.slice(0, i).filter(Boolean).join(", "));
  const summary = clean(lines.slice(i + 1).filter((l) => !/^(PDF saved to|No PDF:)/.test(l)).map((l) => l.replace(/^Abstract:\s*/, "")).join(" "));
  const paper: PaperMeta = { authors, ...meta };
  return { title: clean(title), url: lines[i], ...paperFields(paper, summary) };
}

/** Where a paper's details go in a search result row: venue above the title, the year as its
 *  date, and authors and citations ahead of the abstract. */
function paperFields(paper: PaperMeta, summary: string): Pick<SourceResult, "site" | "date" | "snippet" | "paper"> {
  const authors = paper.authors.length > 3 ? `${paper.authors.slice(0, 3).join(", ")} et al.` : paper.authors.join(", ");
  const cites = paper.citations != null ? `${paper.citations.toLocaleString("en-US")} citation${paper.citations === 1 ? "" : "s"}` : "";
  const lead = [authors, cites].filter(Boolean).join(" · ");
  return {
    paper,
    site: paper.venue || undefined,
    date: paper.published || undefined,
    // "et al." already ends in a period: no second one before the abstract.
    snippet: [lead, summary].filter(Boolean).join(lead && summary ? (lead.endsWith(".") ? " " : ". ") : "") || undefined,
  };
}

export interface PaperSearch { results: SourceResult[]; note?: string }

/** scholar.rs `render`: "1. Title (about)\n   authors\n   url\n   summary", plus "Note: …" lines. */
export function parsePaperSearch(out: string): PaperSearch {
  const notes: string[] = [];
  const results: SourceResult[] = [];
  let cur: string[] | null = null;
  const flush = () => {
    if (cur) { const r = paperResult(cur[0].replace(/^\d+\.\s+/, ""), cur.slice(1)); if (r) results.push(r); }
    cur = null;
  };
  for (const line of out.split(/\r?\n/)) {
    if (/^\d+\.\s/.test(line)) { flush(); cur = [line]; }
    else if (/^Note:\s/.test(line)) { flush(); notes.push(clean(line.replace(/^Note:\s*/, ""))); }
    else if (/^No papers found for /.test(line)) flush();
    else if (cur) cur.push(line);
  }
  flush();
  const note = notes.length ? notes.join(" ") : undefined;
  if (!results.length && !/^No papers found for /m.test(out)) return { results: linksIn(out), note };
  return { results, note };
}

/** scholar.rs `tool_get`: "Title (about)\nauthors\nurl\n\n…\n\nAbstract: …". */
export function parseGetPaper(out: string): SourceResult[] {
  const lines = out.split(/\r?\n/);
  const first = lines.findIndex((l) => l.trim());
  if (first < 0) return [];
  const r = paperResult(lines[first], lines.slice(first + 1));
  return r ? [r] : linksIn(out);
}

// ---------- hf_search ----------

const HUB = "https://huggingface.co";
const HUB_KIND: Record<string, string> = { models: "Model", datasets: "Dataset", spaces: "Space", papers: "Paper" };

/** hf.rs: "- id [task] (private) · N downloads · N likes · gated" rows, or for papers
 *  "- arXiv id · title (▲N)\n  summary". A "Matched …" line comes first when the query was split. */
export function parseHubSearch(out: string, kind: string): { results: SourceResult[]; note?: string } {
  const results: SourceResult[] = [];
  let note: string | undefined;
  const nf = (n: string) => Number(n).toLocaleString("en-US");
  const prefix = kind === "datasets" ? "/datasets/" : kind === "spaces" ? "/spaces/" : "/";
  for (const line of out.split(/\r?\n/)) {
    const paper = /^- arXiv (\S+) · (.*?)(?: \(▲(-?\d+)\))?\s*$/.exec(line);
    if (paper) {
      results.push({ url: `${HUB}/papers/${paper[1]}`, title: clean(paper[2]) || paper[1], site: `arXiv ${paper[1]}`, snippet: paper[3] && paper[3] !== "0" ? `${nf(paper[3])} upvotes` : undefined });
      continue;
    }
    const repo = /^- (\S+?)(?: \[([^\]]+)\])?( \(private\))? · (\d+) downloads · (\d+) likes( · gated)?\s*$/.exec(line);
    if (repo) {
      const bits = [`${nf(repo[4])} downloads`, `${nf(repo[5])} likes`, repo[3] ? "private" : "", repo[6] ? "gated" : ""].filter(Boolean);
      results.push({ url: `${HUB}${prefix}${repo[1]}`, title: repo[1], site: repo[2] || HUB_KIND[kind] || "Hugging Face", snippet: bits.join(" · ") });
      continue;
    }
    if (/^\s{2}\S/.test(line) && results.length && kind === "papers") {
      const last = results[results.length - 1];
      last.snippet = [last.snippet, clean(line)].filter(Boolean).join(". ");
      continue;
    }
    if (/^Matched /.test(line)) note = clean(line.replace(/:$/, ""));
  }
  if (!results.length && out.trim() !== "No results.") return { results: linksIn(out), note };
  return { results, note };
}

// ---------- find_dataset ----------

/** datasets.rs `find`: a "Hugging Face (use as hf:<id>):" and a "Kaggle (use as kaggle:<id>):"
 *  section, each with hf.rs dataset rows or "- owner/name · title · 12.0 MB · N downloads · licence"
 *  rows (every field after the id may be missing), "No results." or "could not search: …", then a hint. */
export function parseFindDataset(out: string): { results: SourceResult[]; note?: string } {
  const results: SourceResult[] = [];
  const notes: string[] = [];
  let section: "hf" | "kaggle" | null = null;
  let sections = 0;
  let hub: string[] = [];
  const endHub = () => {
    if (!hub.length) return;
    const r = parseHubSearch(hub.join("\n"), "datasets");
    results.push(...r.results.map((x) => (x.site === HUB_KIND.datasets ? { ...x, site: "Hugging Face" } : x)));
    if (r.note) notes.push(r.note);
    hub = [];
  };
  for (const line of out.split(/\r?\n/)) {
    if (/^Hugging Face \(use as hf:/.test(line)) { endHub(); section = "hf"; sections += 1; continue; }
    if (/^Kaggle \(use as kaggle:/.test(line)) { endHub(); section = "kaggle"; sections += 1; continue; }
    if (/^Check a candidate with inspect_dataset/.test(line)) { endHub(); section = null; continue; }
    if (!section) continue;
    const failed = /^could not search:\s*(.*)$/.exec(line.trim());
    if (failed) { notes.push(clean(`${section === "hf" ? "The Hub" : "Kaggle"} could not be searched: ${failed[1]}`)); continue; }
    if (section === "hf") { hub.push(line); continue; }
    const row = /^- (\S+)(?: · (.*))?$/.exec(line.trim());
    if (!row) continue;
    let title = "";
    const bits: string[] = [];
    for (const [i, b] of (row[2] ?? "").split(" · ").map(clean).filter(Boolean).entries()) {
      const dl = /^(\d+) downloads?$/.exec(b);
      if (dl) bits.push(`${Number(dl[1]).toLocaleString("en-US")} downloads`);
      else if (i === 0 && !/^\d+(\.\d+)? (B|KB|MB|GB)$/.test(b)) title = b;
      else bits.push(b);
    }
    results.push({ url: `https://www.kaggle.com/datasets/${row[1]}`, title: title || row[1], site: "Kaggle", snippet: [title ? row[1] : "", ...bits].filter(Boolean).join(" · ") || undefined });
  }
  endHub();
  const note = notes.length ? notes.join(" ") : undefined;
  if (!sections && !results.length) return { results: linksIn(out), note };
  return { results, note };
}

// ---------- fetch_url ----------

/** "URL: final\n\nTitle: …\n…text". The title is the page's <title>, else its first line. */
export function parseFetch(out: string, asked: string): SourceResult | null {
  const lines = out.split(/\r?\n/);
  const urlLine = lines.find((l) => /^URL:\s/i.test(l));
  const given = urlLine ? urlLine.replace(/^URL:\s*/i, "").trim() : "";
  const url = isHttpUrl(given) ? given : isHttpUrl(asked) ? asked.trim() : "";
  if (!url) return null;
  const rest = lines.filter((l) => l !== urlLine).map((l) => l.trim()).filter(Boolean);
  const titled = rest.find((l) => /^Title:\s/.test(l));
  const title = titled ? titled.replace(/^Title:\s*/, "") : rest[0] ?? "";
  const text = rest.filter((l) => l !== titled && !/^… \[(truncated|download truncated)/.test(l));
  const snippet = clean(text.slice(titled ? 0 : 1, 6).join(" ")).slice(0, 240);
  return { url, title: clean(title).slice(0, 160) || hostOf(url) || url, snippet: snippet || undefined };
}

// ---------- anything else ----------

/** Links found in any text: a JSON list of {title, url}, Markdown links, then bare addresses. */
export function linksIn(text: string): SourceResult[] {
  const seen = new Set<string>();
  const out: SourceResult[] = [];
  const add = (url: string, title?: string) => {
    const u = url.replace(/[).,;\]]+$/, "");
    if (!isHttpUrl(u) || seen.has(u)) return;
    seen.add(u);
    out.push({ url: u, title: clean(title || "") || hostOf(u) || u });
  };
  for (const m of text.matchAll(/\{[^{}]*"url"\s*:\s*"([^"]+)"[^{}]*\}/g)) {
    const t = /"title"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(m[0]);
    add(m[1], t ? t[1].replace(/\\(.)/g, "$1") : undefined);
  }
  for (const m of text.matchAll(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/gi)) add(m[2], m[1]);
  for (const m of text.matchAll(/https?:\/\/[^\s"'<>)\]]+/gi)) add(m[0]);
  return out;
}

// ---------- a chat's searches ----------

function errorText(p: ToolPart) {
  if (p.status === "denied") return "Not run: it was declined.";
  const first = (p.output ?? "").split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? "The tool gave no reason.";
  return first.length > 240 ? `${first.slice(0, 240)}…` : first;
}

/** One search tool call as a group of results; null when the part is not a search. */
/** Parsed groups per part object: live updates keep unchanged parts (Chat.tsx reconcile). */
const groupCache = new WeakMap<ToolPart, SearchGroup | null>();

export function toGroup(p: ToolPart): SearchGroup | null {
  if (groupCache.has(p)) return groupCache.get(p)!;
  const g = parseGroup(p);
  groupCache.set(p, g);
  return g;
}

function parseGroup(p: ToolPart): SearchGroup | null {
  const kind = searchKind(p.name);
  if (!kind) return null;
  const a = args(p.input);
  const n = norm(p.name);
  const status: SearchGroup["status"] =
    p.status === "pending_approval" ? "waiting" : p.status === "running" ? "running" : p.status === "done" ? "done" : "error";
  const g: SearchGroup = {
    id: p.id, kind, tool: p.name, status, results: [],
    query: str(a.query) || str(a.paper) || str(a.url) || str(a.prompt),
    startedAt: p.startedAt ?? undefined,
    durationMs: p.startedAt && p.endedAt && p.endedAt >= p.startedAt ? p.endedAt - p.startedAt : undefined,
  };
  if (kind === "hub") g.hubKind = n === "finddataset" ? "datasets" : str(a.kind) || undefined;
  if (status === "error") { g.error = errorText(p); return g; }
  const out = p.output ?? "";
  if (status !== "done") {
    if (kind === "pages" && isHttpUrl(g.query)) g.results = [{ url: g.query, title: hostOf(g.query) || g.query }];
    return g;
  }
  if (kind === "web") g.results = parseWebSearch(out);
  else if (kind === "papers") {
    if (n === "getpaper") g.results = parseGetPaper(out);
    else { const r = parsePaperSearch(out); g.results = r.results; g.note = r.note; }
  } else if (kind === "hub") {
    const r = n === "finddataset" ? parseFindDataset(out) : parseHubSearch(out, g.hubKind ?? "");
    g.results = r.results; g.note = r.note;
  }
  else { const page = parseFetch(out, g.query); g.results = page ? [page] : []; }
  g.results = g.results.filter((r) => isHttpUrl(r.url));
  return g;
}

/** Every search of a chat, newest first. Pages read one after another become one group. */
export function chatSearches(messages: Message[]): SearchGroup[] {
  const all: SearchGroup[] = [];
  for (const m of messages) {
    for (const p of m.parts) {
      if (p.type !== "tool") continue;
      const g = toGroup(p);
      if (g) all.push(g);
    }
  }
  all.reverse();
  const merged: SearchGroup[] = [];
  for (const g of all) {
    const last = merged[merged.length - 1];
    if (g.kind === "pages" && g.status !== "error" && last?.kind === "pages" && last.status !== "error") {
      const urls = new Set(last.results.map((r) => r.url));
      last.results.push(...g.results.filter((r) => !urls.has(r.url)));
      last.calls = (last.calls ?? 1) + 1;
      if (g.status === "running" || g.status === "waiting") last.status = g.status;
      last.startedAt = Math.min(last.startedAt ?? Infinity, g.startedAt ?? Infinity);
      if (!Number.isFinite(last.startedAt)) last.startedAt = undefined;
      // The time spent reading, summed over the calls that finished: the calls run one after another.
      last.durationMs = last.durationMs != null || g.durationMs != null ? (last.durationMs ?? 0) + (g.durationMs ?? 0) : undefined;
      continue;
    }
    merged.push({ ...g, results: [...g.results] });
  }
  return merged;
}

export type SourceFilter = "all" | SourceKind;

export const filterGroups = (groups: SearchGroup[], f: SourceFilter) => (f === "all" ? groups : groups.filter((g) => g.kind === f));

/** Search calls in the messages that are under way, with when they started: what makes the
 *  Sources tab show itself. */
export function liveSearches(messages: Message[]): { id: string; startedAt?: number }[] {
  const out: { id: string; startedAt?: number }[] = [];
  for (const m of messages) {
    for (const p of m.parts) {
      if (p.type === "tool" && p.status === "running" && isSearchTool(p.name)) {
        out.push({ id: p.id, startedAt: p.startedAt ?? undefined });
      }
    }
  }
  return out;
}
