// Run with: npm test. The tool outputs below follow websearch.rs, scholar.rs, hf.rs and fetch_url.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Message, Part } from "../src/lib/api.ts";
import {
  chatSearches, isHttpUrl, linksIn, liveSearches, parseAbout, parseFetch, parseFindDataset, parseGetPaper, parseHubSearch, parsePaperSearch, parseWebSearch,
  searchKind, toGroup,
} from "../src/lib/searchResults.ts";

type Tool = Extract<Part, { type: "tool" }>;
const tool = (name: string, input: object, output?: string, extra: Partial<Tool> = {}): Tool =>
  ({ type: "tool", id: `${name}-${JSON.stringify(input)}`, name, input: JSON.stringify(input), output, status: "done", startedAt: 1000, endedAt: 1420, ...extra });
const msg = (parts: Part[]): Message => ({ id: "m", chatId: "c", role: "assistant", parts, createdAt: 0 });

test("web_search blocks become results", () => {
  const out = "1. Line length\n   https://nngroup.com/articles/line-length\n   Keep lines at 50 to 75 characters.\n\n2. Second\n   https://example.org/b\n   ";
  assert.deepEqual(parseWebSearch(out), [
    { title: "Line length", url: "https://nngroup.com/articles/line-length", snippet: "Keep lines at 50 to 75 characters." },
    { title: "Second", url: "https://example.org/b", snippet: undefined },
  ]);
  assert.deepEqual(parseWebSearch('No web results for "x".'), []);
});

test("paper details are read from the about part", () => {
  assert.deepEqual(parseAbout("2017-06-12, NeurIPS, 98000 citations, open PDF"), { published: "2017-06-12", venue: "NeurIPS", citations: 98000, openPdf: true });
  assert.deepEqual(parseAbout("Journal of A, B and C, no open PDF known"), { venue: "Journal of A, B and C", openPdf: false });
});

test("search_papers output, with an empty authors line and a note", () => {
  const out = [
    "1. Attention Is All You Need (2017-06-12, NeurIPS, 98000 citations, open PDF)",
    "   A. Vaswani, N. Shazeer, N. Parmar, J. Uszkoreit et al.",
    "   https://arxiv.org/abs/1706.03762",
    "   The dominant sequence transduction models…",
    "",
    "2. A (very) odd title (2020, no open PDF known)",
    "   ",
    "   https://doi.org/10.1/x",
    "",
    "",
    "Note: one index did not answer, so results may be missing. OpenAlex timed out.",
  ].join("\n");
  const r = parsePaperSearch(out);
  assert.equal(r.results.length, 2);
  assert.equal(r.results[0].title, "Attention Is All You Need");
  assert.equal(r.results[0].site, "NeurIPS");
  assert.equal(r.results[0].date, "2017-06-12");
  assert.deepEqual(r.results[0].paper?.authors, ["A. Vaswani", "N. Shazeer", "N. Parmar", "J. Uszkoreit"]);
  assert.match(r.results[0].snippet ?? "", /^A\. Vaswani, N\. Shazeer, N\. Parmar et al\. · 98,000 citations\. The dominant/);
  assert.equal(r.results[1].title, "A (very) odd title");
  assert.equal(r.results[1].url, "https://doi.org/10.1/x");
  assert.deepEqual(r.results[1].paper?.authors, []);
  assert.match(r.note ?? "", /OpenAlex timed out/);
  assert.deepEqual(parsePaperSearch('No papers found for "x". Try broader or different keywords.').results, []);
});

test("get_paper output is one paper with its abstract", () => {
  const out = "Attention Is All You Need (2017, open PDF)\nA. Vaswani\nhttps://arxiv.org/abs/1706.03762\n\nPDF saved to literature/x.pdf (also on the Literature page). Read it with read_file.\n\nAbstract: We propose the Transformer.\n";
  const [p] = parseGetPaper(out);
  assert.equal(p.title, "Attention Is All You Need");
  assert.equal(p.url, "https://arxiv.org/abs/1706.03762");
  assert.match(p.snippet ?? "", /A\. Vaswani\. We propose the Transformer\./);
});

test("hf_search repos and papers", () => {
  const models = parseHubSearch("Matched \"bert\" (the Hub searches repo ids, so use short keywords), most downloaded first:\n- google-bert/bert-base-uncased [fill-mask] · 51234567 downloads · 2100 likes\n- me/secret (private) · 0 downloads · 0 likes · gated\n", "models");
  assert.equal(models.results[0].url, "https://huggingface.co/google-bert/bert-base-uncased");
  assert.equal(models.results[0].site, "fill-mask");
  assert.equal(models.results[0].snippet, "51,234,567 downloads · 2,100 likes");
  assert.equal(models.results[1].snippet, "0 downloads · 0 likes · private · gated");
  assert.match(models.note ?? "", /^Matched "bert"/);
  const ds = parseHubSearch("- stanfordnlp/imdb [text-classification] · 10 downloads · 1 likes\n", "datasets");
  assert.equal(ds.results[0].url, "https://huggingface.co/datasets/stanfordnlp/imdb");
  const papers = parseHubSearch("- arXiv 2401.00001 · A paper (▲12)\n  It does things.\n", "papers");
  assert.deepEqual(papers.results[0], { url: "https://huggingface.co/papers/2401.00001", title: "A paper", site: "arXiv 2401.00001", snippet: "12 upvotes. It does things." });
  assert.deepEqual(parseHubSearch("No results.", "models").results, []);
});

test("fetch_url gives the page title and address", () => {
  const p = parseFetch("URL: https://example.org/a\n\nTitle: Example & Co\nHello world\n\n… [truncated: showing 20000 of 30000 characters]", "https://example.org");
  assert.deepEqual(p, { url: "https://example.org/a", title: "Example & Co", snippet: "Hello world" });
  assert.equal(parseFetch("URL: https://x.org/\n\n", "https://x.org")?.title, "x.org");
});

test("unknown shapes fall back to the links in the text", () => {
  assert.deepEqual(linksIn('Links: [{"title":"A \\"b\\"","url":"https://a.org"}] and [C](https://c.org) or https://d.org/x.'), [
    { url: "https://a.org", title: 'A "b"' }, { url: "https://c.org", title: "C" }, { url: "https://d.org/x", title: "d.org" },
  ]);
  assert.equal(searchKind("WebSearch"), "web");
  assert.equal(searchKind("WebFetch"), "pages");
  assert.equal(searchKind("read_file"), null);
});

test("a chat's searches, newest first, with pages read merged", () => {
  const parts: Part[] = [
    tool("web_search", { query: "a" }, "1. A\n   https://a.org\n   x"),
    tool("fetch_url", { url: "https://a.org" }, "URL: https://a.org\n\nTitle: A"),
    tool("fetch_url", { url: "https://b.org" }, "URL: https://b.org\n\nTitle: B"),
    tool("search_papers", { query: "p" }, undefined, { status: "running", endedAt: null }),
    tool("hf_search", { kind: "models", query: "x" }, "rate limited", { status: "error" }),
  ];
  const g = chatSearches([msg(parts)]);
  assert.deepEqual(g.map((x) => [x.kind, x.status]), [["hub", "error"], ["papers", "running"], ["pages", "done"], ["web", "done"]]);
  assert.equal(g[0].error, "rate limited");
  assert.deepEqual(g[2].results.map((r) => r.title), ["B", "A"]);
  assert.equal(g[2].calls, 2);
  assert.equal(g[2].durationMs, 840, "the merged pages take the time of both reads");
  assert.equal(g[3].durationMs, 420);
  assert.deepEqual(liveSearches([msg(parts)]).map((s) => s.id), [parts[3].type === "tool" ? parts[3].id : ""]);
  assert.equal(toGroup(tool("read_file", { path: "x" })), null);
});

test("only http(s) addresses become results", () => {
  for (const bad of ["javascript:alert(1)", "JAVASCRIPT:alert(1)", "data:text/html,<script>alert(1)</script>", "file:///C:/Windows/win.ini", "https://"]) {
    assert.equal(isHttpUrl(bad), false, bad);
    assert.equal(parseFetch(`URL: ${bad}\n\nTitle: X`, bad), null, bad);
    assert.deepEqual(parseWebSearch(`1. Bad\n   ${bad}\n   x`).filter((r) => r.url === bad), [], bad);
    const g = toGroup(tool("fetch_url", { url: bad }, `URL: ${bad}\n\nTitle: X`));
    assert.deepEqual(g?.results, [], bad);
    const running = toGroup(tool("fetch_url", { url: bad }, undefined, { status: "running" }));
    assert.deepEqual(running?.results, [], bad);
  }
  assert.equal(isHttpUrl("HTTPS://Example.org/a"), true);
  assert.deepEqual(parseWebSearch("1. Ok\n   HTTPS://example.org/a\n   x").map((r) => r.url), ["HTTPS://example.org/a"]);
  // A page that redirected to an unsafe address keeps the safe one it was asked for.
  assert.equal(parseFetch("URL: javascript:alert(1)\n\nTitle: X", "https://ok.org")?.url, "https://ok.org");
  assert.deepEqual(linksIn("see javascript:alert(1) and [x](file:///etc/passwd) and https://ok.org").map((r) => r.url), ["https://ok.org"]);
});

test("a venue with its own parentheses stays out of the title", () => {
  const r = parsePaperSearch("1. LoRA (2021-06-17, arXiv (Cornell University), 9000 citations, open PDF)\n   E. Hu\n   https://arxiv.org/abs/2106.09685\n");
  assert.equal(r.results[0].title, "LoRA");
  assert.deepEqual(r.results[0].paper, { authors: ["E. Hu"], published: "2021-06-17", venue: "arXiv (Cornell University)", citations: 9000, openPdf: true });
  assert.deepEqual(parseAbout("2020, Proc. (A, B), no open PDF known"), { published: "2020", venue: "Proc. (A, B)", openPdf: false });
  const [p] = parseGetPaper("A (very) odd title (2020, arXiv (Cornell University), open PDF)\nA. B\nhttps://doi.org/10.1/x\n");
  assert.equal(p.title, "A (very) odd title");
  assert.equal(p.site, "arXiv (Cornell University)");
});

test("find_dataset lists the Hub and Kaggle results", () => {
  const out = [
    "Hugging Face (use as hf:<id>):",
    "- stanfordnlp/imdb [text-classification] · 120000 downloads · 300 likes",
    "- someone/imdb-small · 12 downloads · 0 likes · gated",
    "",
    "Kaggle (use as kaggle:<id>):",
    "- lakshmi25npathi/imdb-dataset · IMDB Dataset of 50K Movie Reviews · 25.7 MB · 400000 downloads · other",
    "- bare/name",
    "",
    "Check a candidate with inspect_dataset before using it (columns, size, licence).",
  ].join("\n");
  const r = parseFindDataset(out);
  assert.deepEqual(r.results.map((x) => x.url), [
    "https://huggingface.co/datasets/stanfordnlp/imdb",
    "https://huggingface.co/datasets/someone/imdb-small",
    "https://www.kaggle.com/datasets/lakshmi25npathi/imdb-dataset",
    "https://www.kaggle.com/datasets/bare/name",
  ]);
  assert.deepEqual(r.results.map((x) => x.site), ["text-classification", "Hugging Face", "Kaggle", "Kaggle"]);
  assert.equal(r.results[2].title, "IMDB Dataset of 50K Movie Reviews");
  assert.equal(r.results[2].snippet, "lakshmi25npathi/imdb-dataset · 25.7 MB · 400,000 downloads · other");
  assert.equal(r.results[3].title, "bare/name");
  assert.equal(r.results[3].snippet, undefined);

  const failed = parseFindDataset("Hugging Face (use as hf:<id>):\nNo results.\n\nKaggle (use as kaggle:<id>):\ncould not search: Kaggle is not connected\n\nCheck a candidate with inspect_dataset before using it (columns, size, licence).");
  assert.deepEqual(failed.results, []);
  assert.equal(failed.note, "Kaggle could not be searched: Kaggle is not connected");

  assert.equal(searchKind("find_dataset"), "hub");
  const g = toGroup(tool("find_dataset", { query: "imdb" }, out));
  assert.equal(g?.query, "imdb");
  assert.equal(g?.hubKind, "datasets");
  assert.equal(g?.results.length, 4);
});
