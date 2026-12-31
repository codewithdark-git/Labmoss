// What a tool part means for the transcript: its title words, its chatcn display state, its timing,
// and the shapes the chatcn renderers take (diff lines, code matches, sub-agent steps). Pure apart
// from the client-side timing maps.
import type { Part } from "../../lib/api";
import type { ToolDisplayState } from "@/lib/chatcn-types";
import { diffLines, type DiffLine } from "@/components/ui/chatcn/tool-file-edit";
import type { CodeMatch } from "@/components/ui/chatcn/tool-search-code";
import { editPairs, isEdit, isRead, isShell, type ToolPart } from "../../lib/steps";
import { backendLabel } from "../../lib/labels";
import { turnChange, type FileEdit, type LineCount } from "../../lib/turnChanges";

export function parseInput(input: string): unknown {
  try { return JSON.parse(input); } catch { return input; }
}

export function inputRecord(input: string): Record<string, unknown> {
  const v = parseInput(input);
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

export function oneLine(s: string, max = 90) {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
}

/** First line of model text without Markdown marks, for a folded row. */
export function plainFirstLine(text: string, max = 140): string | undefined {
  const line = text.split("\n").map((l) => l.trim()).find((l) => l && !/^(```|---|\|)/.test(l));
  if (!line) return undefined;
  return oneLine(line.replace(/^#+\s*|^[-*>]\s+|\*\*|__|`/g, "").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1"), max);
}

/** Short human summary of a tool call's input. */
export function summarize(input: string): string {
  const v = parseInput(input);
  if (typeof v === "string") return oneLine(v);
  if (!v || typeof v !== "object") return "";
  const o = v as Record<string, unknown>;
  for (const k of ["command", "cmd", "path", "file_path", "filePath", "query", "pattern", "url", "run_id", "description", "prompt"]) {
    const x = o[k];
    if (typeof x === "string" && x.trim()) return oneLine(x);
    if (Array.isArray(x) && x.length && typeof x[0] === "string") return oneLine(x.join(" "));
  }
  if (o.backend || o.note) return oneLine([o.backend, o.note].filter(Boolean).join(" · "));
  if (Array.isArray(o.changes)) return `${o.changes.length} file change${o.changes.length === 1 ? "" : "s"}`;
  const first = Object.entries(o).find(([, x]) => typeof x === "string" && (x as string).trim());
  return first ? oneLine(`${first[0]}: ${first[1]}`) : "";
}

const humanize = (name: string) => {
  const w = name.replace(/[_-]+/g, " ").trim();
  return w.charAt(0).toUpperCase() + w.slice(1);
};

/** Plain-language title of a tool call: [verb, detail]. */
export function describeTool(name: string, input: string, running: boolean): [string, string] {
  const o = inputRecord(input);
  const str = (k: string) => (typeof o[k] === "string" ? (o[k] as string) : "");
  const ing = (now: string, past: string) => (running ? now : past);
  switch (name) {
    case "list_files": return [ing("Listing files", "Listed files"), str("path") || "project root"];
    case "read_file": return [ing("Reading", "Read"), str("path")];
    case "write_file": return [ing("Writing", "Wrote"), str("path")];
    case "edit_file": return [ing("Editing", "Edited"), str("path")];
    case "run_shell": return [ing("Running", "Ran"), oneLine(str("command"), 80)];
    case "search_files": return [ing("Searching", "Searched"), str("pattern")];
    case "web_search": return [ing("Searching the web", "Searched the web"), str("query")];
    case "search_papers": return [ing("Searching papers", "Searched papers"), str("query")];
    case "fetch_url": return [ing("Reading page", "Read page"), str("url")];
    case "get_paper": return [ing("Getting paper", "Got paper"), oneLine(str("paper"), 90)];
    case "save_paper": return [ing("Saving paper", "Saved paper"), oneLine(str("title"), 90)];
    case "stop_run": return [ing("Stopping run", "Stopped run"), str("run_id")];
    case "setup_python_env": return [ing("Setting up Python", "Set up Python"), ".venv"];
    case "launch_run": {
      const where = backendLabel(str("backend"), true);
      return [ing("Launching a run", "Launched a run") + (where ? ` on ${where}` : ""), str("note") || str("command")];
    }
    case "continue_run": return [ing("Continuing run", "Continued run"), str("run_id")];
    case "run_status": return ["Checked run", str("run_id") || "latest runs"];
    case "compare_runs": return [ing("Comparing runs", "Compared runs"), Array.isArray(o.run_ids) ? `${o.run_ids.length} runs` : "latest finished runs"];
    case "wait_for_run": return [ing("Waiting for run", "Waited for run"), str("run_id")];
    case "update_plan": return ["Updated the plan", ""];
    case "delegate": return [`${(str("agent") || "sub-agent").replace(/^./, (c) => c.toUpperCase())} sub-agent`, oneLine(str("task"), 90)];
    case "use_skill": return [ing("Loading skill", "Loaded skill"), str("name") + (str("file") ? ` / ${str("file")}` : "")];
    case "hf_search": return [ing(`Searching the Hub ${str("kind")}`, `Searched the Hub ${str("kind")}`).trim(), str("query")];
    case "find_dataset": return [ing("Searching datasets", "Searched datasets"), str("query")];
    case "get_dataset": return [ing("Downloading dataset", "Downloaded dataset"), str("dataset")];
    case "inspect_dataset":
    case "hf_dataset_info": return [ing("Inspecting dataset", "Inspected dataset"), str("dataset")];
    case "hub_push": return [ing("Pushing to Hugging Face", "Pushed to Hugging Face"), str("run_id")];
    case "set_research_goal": return ["Set the research goal", `${o.direction === "min" ? "minimize" : "maximize"} ${str("metric")}`];
    case "record_experiment": return ["Recorded experiment", oneLine(str("hypothesis"), 90)];
    case "research_state": return ["Reviewed research memory", ""];
    case "add_lesson": return ["Saved a lesson", oneLine(str("text"), 90)];
    case "remember": return [ing("Remembering", "Remembered"), oneLine(str("text"), 90)];
    case "forget": return [ing("Forgetting", "Forgot a memory"), ""];
    case "restore_code": return [ing("Restoring code from", "Restored code from"), str("run_id")];
    case "render_ui": return ["Showed a view", ""];
    default: return [humanize(name), summarize(input)];
  }
}

// ---------- state ----------

export interface StepState {
  state: ToolDisplayState;
  /** Waiting for the user's answer in the approval bar. */
  pending: boolean;
  running: boolean;
  /** The turn ended before it was approved. */
  stale: boolean;
  /** The turn ended before it finished. */
  unfinished: boolean;
}

/**
 * ToolStatus to chatcn's display state. Only a running turn can wait for approval or still run:
 * what an ended turn left behind never ran, or never finished.
 */
export function stepState(part: ToolPart, live: boolean): StepState {
  const pending = part.status === "pending_approval" && live;
  const stale = part.status === "pending_approval" && !live;
  const running = part.status === "running" && live;
  const unfinished = part.status === "running" && !live;
  const state: ToolDisplayState =
    pending ? "approval-requested"
      : running ? "input-available"
        : stale || unfinished ? "cancelled"
          : part.status === "done" ? "output-available"
            : part.status === "error" ? "output-error"
              : "output-denied";
  return { state, pending, running, stale, unfinished };
}

// Client-side timing for tool calls without stored timestamps: first seen running, first seen finished.
const toolStarts = new Map<string, number>();
const toolEnds = new Map<string, number>();

export function trackTiming(part: ToolPart) {
  if (!part.id) return;
  if (part.status === "running" && !toolStarts.has(part.id)) toolStarts.set(part.id, Date.now());
  if (part.status !== "running" && part.status !== "pending_approval" && toolStarts.has(part.id) && !toolEnds.has(part.id)) {
    toolEnds.set(part.id, Date.now());
  }
}

/** When it started (for a live counter) and how long it took: stored timestamps first, else what this window saw. */
export function toolTiming(part: ToolPart): { startedAt?: number; durationMs?: number } {
  const start = part.startedAt ?? toolStarts.get(part.id);
  const end = part.endedAt ?? toolEnds.get(part.id);
  return { startedAt: start ?? undefined, durationMs: start && end && end >= start ? end - start : undefined };
}

// ---------- shapes for the renderers ----------

/** The command, its output without the trailing "[exit code N]", and the code. */
export function shellOf(part: ToolPart) {
  const o = inputRecord(part.input);
  const out = part.output ?? "";
  const m = /\n?\[exit code (-?\d+)\]\s*$/.exec(out);
  const command = typeof o.command === "string" ? o.command : typeof o.cmd === "string" ? o.cmd : "";
  return { command, output: m ? out.slice(0, m.index) : out, exitCode: m ? Number(m[1]) : undefined };
}

/** Only project-relative paths open in the Files panel. */
export const projectPath = (path: string | undefined) => (path && !/^([a-z]:|[\\/])/i.test(path) ? path : undefined);

export const normPath = (path: string) => path.replace(/\\/g, "/").replace(/^\.\//, "");

export function pathOf(part: ToolPart): string {
  const o = inputRecord(part.input);
  const p = [o.path, o.file_path, o.filePath].find((x) => typeof x === "string") as string | undefined;
  return p ?? "";
}

/** A read: the path, where it read, and what it saw as numbered code when the output has line numbers. */
export function readOf(part: ToolPart) {
  const o = inputRecord(part.input);
  const path = pathOf(part);
  const num = (k: string) => (typeof o[k] === "number" ? (o[k] as number) : undefined);
  const off = num("offset"), lim = num("limit");
  const pages = typeof o.pages === "string" ? o.pages : num("pages") ? String(num("pages")) : "";
  const page = parseInt(pages, 10);
  const at = page > 0 ? { page } : off || lim ? { from: off ?? 1, to: lim ? (off ?? 1) + lim - 1 : undefined } : undefined;
  const range = pages ? `page ${pages}` : off || lim ? `lines ${off ?? 1}–${lim ? (off ?? 1) + lim - 1 : "end"}` : undefined;
  // read_file numbers lines as "{:>6}\t{line}"; anything else (PDF text, a picture) is plain text.
  const rows = (part.output ?? "").replace(/\n$/, "").split("\n");
  const numbered = rows.map((r) => /^\s*(\d+)\t(.*)$/.exec(r));
  const code = numbered.length > 0 && numbered.filter(Boolean).length >= Math.max(1, numbered.length - 2)
    ? { startLine: Number(numbered.find(Boolean)![1]), text: numbered.filter(Boolean).map((m) => m![2]).join("\n") }
    : undefined;
  return { path, rel: projectPath(path), at, range, code };
}

export type EditInfo = ReturnType<typeof computeEdit>;
const edits = new WeakMap<ToolPart, EditInfo>();

/** An edit as diff lines (one block per change, "…" between them) and its counts. Cached per part. */
export function editOf(part: ToolPart): EditInfo {
  let e = edits.get(part);
  if (!e) { e = computeEdit(part); edits.set(part, e); }
  return e;
}

function computeEdit(part: ToolPart) {
  const o = inputRecord(part.input);
  const pairs = editPairs(o);
  const isWrite = part.name === "write_file" || part.name === "write";
  const content = typeof o.content === "string" ? o.content : undefined;
  if (!pairs.length && content !== undefined) pairs.push({ old: "", new: content });
  const lines: DiffLine[] = [];
  pairs.forEach((p, i) => {
    if (i > 0) lines.push({ type: "context", text: "…" });
    // Line numbers are relative to each change, not the file, so they are left out.
    for (const l of diffLines(p.old, p.new)) lines.push({ type: l.type, text: l.text });
  });
  const additions = lines.filter((l) => l.type === "add").length;
  const deletions = lines.filter((l) => l.type === "remove").length;
  return { path: pathOf(part), isWrite, content: isWrite ? content : undefined, pairs, lines, additions, deletions };
}

/** write_file made a new file; the line may follow the one about a syntax error. */
export const madeFile = (part: ToolPart) => /(^|\n)Created /.test(part.output ?? "");

/** Lines each file gained and lost over one answer, first state to last. A whole file it read first makes that exact. */
export function turnCounts(parts: Part[]): Map<string, LineCount> {
  const known = new Map<string, string>();
  const edits = new Map<string, FileEdit[]>();
  for (const p of parts) {
    if (p.type !== "tool" || p.status !== "done") continue;
    const path = normPath(pathOf(p));
    if (!path) continue;
    if (isRead(p.name) && !edits.has(path)) {
      const r = readOf(p);
      const whole = r.code?.startLine === 1 && !r.range && (p.output ?? "").replace(/\n$/, "").split("\n").every((l) => /^\s*\d+\t/.test(l));
      if (whole) known.set(path, r.code!.text); else known.delete(path);
    } else if (isEdit(p.name)) {
      const e = editOf(p);
      edits.set(path, [...(edits.get(path) ?? []), e.isWrite ? { content: e.content ?? "", created: madeFile(p) } : { pairs: e.pairs }]);
    }
  }
  return new Map([...edits].map(([path, list]) => [path, turnChange(list, known.get(path))]));
}

/** search_files output, "path:line: text" per match, as chatcn code matches. */
export function codeMatches(output: string | undefined): CodeMatch[] {
  if (!output || /^No matches for /.test(output)) return [];
  return output.split("\n").flatMap((row) => {
    if (!row.trim() || /^\[partial:/.test(row)) return [];
    const m = /^(.+?):(\d+):\s?(.*)$/.exec(row);
    return m ? [{ path: m[1], line: Number(m[2]), text: m[3] }] : [];
  });
}

/** The verdict word record_experiment wrote: KEEP, DISCARD, CRASH or BASELINE. */
export function verdictOf(part: ToolPart): "keep" | "discard" | "crash" | "baseline" | undefined {
  if (part.name !== "record_experiment" || !part.output) return undefined;
  const w = /as (KEEP|DISCARD|CRASH|BASELINE)/.exec(part.output)?.[1];
  return w ? (w.toLowerCase() as "keep" | "discard" | "crash" | "baseline") : undefined;
}

// ---------- sub-agents ----------

export interface AgentLogStep { id: string; tool: string; label: string; detail: string; ok: boolean }

/** sub.rs writes one line per finished step: "✓ tool detail" or "✗ tool detail". */
export function agentLog(log: string | undefined): AgentLogStep[] {
  return (log ?? "").split("\n").flatMap((line, i) => {
    const m = /^([✓✗])\s+(\S+)\s?(.*)$/.exec(line.trim());
    if (!m) return [];
    return [{ id: String(i), tool: m[2], label: describeTool(m[2], "", false)[0], detail: m[3], ok: m[1] === "✓" }];
  });
}

export interface DelegateInfo { agent: string; name: string; task: string }

export function delegateOf(part: ToolPart): DelegateInfo {
  const o = inputRecord(part.input);
  // Without an agent argument the backend runs the researcher (delegated() in agents/builtin.rs).
  const agent = typeof o.agent !== "string" ? "researcher" : o.agent.trim() || "sub-agent";
  return { agent, name: `${agent.replace(/^./, (c) => c.toUpperCase())} sub-agent`, task: typeof o.task === "string" ? o.task : "" };
}

/** Sub-agents that search and read the literature or the web: shown as a research run. */
const RESEARCH_AGENTS = new Set(["researcher", "paper-search", "web-search"]);
export const isResearchDelegate = (part: ToolPart) => part.name === "delegate" && RESEARCH_AGENTS.has(delegateOf(part).agent.toLowerCase());

const SEARCH_TOOLS = new Set(["search_papers", "web_search", "hf_search", "find_dataset", "search_files"]);
const READ_TOOLS = new Set(["fetch_url", "get_paper", "read_file", "inspect_dataset"]);
export const researchKind = (tool: string): "search" | "read" | null => (SEARCH_TOOLS.has(tool) ? "search" : READ_TOOLS.has(tool) ? "read" : null);

export { isEdit, isRead, isShell };
