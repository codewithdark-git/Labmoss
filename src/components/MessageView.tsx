// Renders one chat message: user bubble, notice card (hidden notice deliveries), or assistant
// parts in the order they happened: a group of steps behind one line, what the agent said, the
// next group. NOTHING_NEW replies collapse to one line.
import { memo, useEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  BookOpen, Bookmark, Brain, Check, ChevronRight, Copy, Database,
  FilePen, FileSearch, FileText, FlaskConical, FolderTree, Globe, History, Lightbulb, ListChecks, Search,
  SquareTerminal, Target, UploadCloud, Users, Wrench,
} from "lucide-react";
import type { Message, Part, ToolStatus } from "../lib/api";
import { useApp, type FileSpot } from "../lib/store";
import { useChats } from "../lib/chats";
import { AttachmentChip, splitAttachments } from "./Composer";
import { MentionChip } from "./SlashMenu";
import { splitMentions } from "../lib/mentions";
import { isNothingNew } from "../lib/notify";
import { editPairs, deniedSteps, failedSteps, groupLabel, isEdit, isRead, isShell, outputTail, segments, workSpan, type ToolPart } from "../lib/steps";
import { Dots } from "./StatusBadge";
import { backendLabel } from "../lib/labels";
import {
  Button, Collapse, Dot, ErrorNote, IconButton, SectionHeader, Status, Tooltip, cn, formatClock, formatTime, useDisclosure, useNow, type StatusTone,
} from "./ui";
import FailureDetails from "./FailureDetails";
import { RunCard } from "./RunProgress";
import UndoEdits from "./UndoEdits";
import PlanChecklist, { type PlanItem } from "./PlanChecklist";
import { EXPERIMENT_STATUS } from "../lib/labels";
import { normalizePermission } from "./PermissionPicker";

type NoticePart = Extract<Part, { type: "notice" }>;

function safeOpen(href?: string) {
  if (!href) return;
  if (!/^(https?:|mailto:)/i.test(href)) return;
  openUrl(href).catch(() => { /* opener errors are non-fatal */ });
}

const mdComponents: ComponentProps<typeof ReactMarkdown>["components"] = {
  a: ({ href, children, node: _node, ...rest }) => (
    <a
      {...rest}
      href={href}
      title={href}
      onClick={(e) => { e.preventDefault(); safeOpen(href); }}
    >
      {children}
    </a>
  ),
  // A picture from the web would load by itself, which tells its server the text was read. It shows as a link.
  img: ({ src, alt }) => {
    const url = typeof src === "string" ? src : "";
    const label = alt?.trim() || url;
    if (!/^https?:/i.test(url)) return <span className="text-fg-subtle">{label}</span>;
    return <a href={url} title={url} onClick={(e) => { e.preventDefault(); safeOpen(url); }}>{label}</a>;
  },
  pre: ({ node: _node, ...rest }) => <CodeBlock {...rest} />,
};

/** Copies text to the clipboard; the icon turns into a tick for a moment. */
export function CopyButton({ text, label = "Copy", tipSide, className }: {
  text: () => string; label?: string; tipSide?: "top" | "bottom"; className?: string;
}) {
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return;
    const t = window.setTimeout(() => setDone(false), 1500);
    return () => window.clearTimeout(t);
  }, [done]);
  return (
    <IconButton
      size="sm"
      label={label}
      tip={done ? "Copied" : label}
      tipSide={tipSide}
      className={className}
      onClick={() => { navigator.clipboard.writeText(text()).then(() => setDone(true)).catch(() => { /* clipboard unavailable */ }); }}
    >
      {done ? <Check /> : <Copy />}
    </IconButton>
  );
}

/** A fenced code block with a copy button that shows on hover or focus. */
function CodeBlock(props: ComponentProps<"pre">) {
  const ref = useRef<HTMLPreElement>(null);
  return (
    <div data-code className="group/code relative">
      <pre ref={ref} {...props} />
      <div className="absolute right-1.5 top-1.5 opacity-0 transition-opacity duration-150 focus-within:opacity-100 group-hover/code:opacity-100">
        <CopyButton label="Copy code" tipSide="bottom" text={() => ref.current?.textContent ?? ""} className="bg-chrome" />
      </div>
    </div>
  );
}

/**
 * Transcript markdown. The reading tune (type-scale headings, quiet inline code, borderless code
 * blocks) lives in `.prose-lf` in index.css, inside `@layer components`, so utilities here win without "!".
 */
const PROSE = "prose-lf text-fg";

/** Smaller, muted prose for narration between steps and sub-agent answers (13px). */
const PROSE_SMALL = "[&_.prose-lf]:text-[13px]";

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <div className={PROSE}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={mdComponents}>{text}</ReactMarkdown>
    </div>
  );
});

// ---------- disclosure ----------

export function Chevron({ open, className }: { open: boolean; className?: string }) {
  return <ChevronRight aria-hidden className={cn("size-3.5 shrink-0 transition-transform duration-200 ease-[var(--ease-out)]", open && "rotate-90", className)} />;
}

/** The quiet text disclosure ("Worked for …", "Details", "No new findings"): label, then a chevron. */
export function DisclosureButton({ open, onClick, children, className }: {
  open: boolean; onClick: () => void; children: ReactNode; className?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-expanded={open}
      className={cn(
        "-ml-1.5 inline-flex h-7 max-w-full items-center gap-1.5 rounded-lg px-1.5 text-[13px] text-fg-subtle transition-colors duration-150 hover:bg-surface-2 hover:text-fg-muted focus:outline-none focus-visible:bg-surface-2 focus-visible:ring-2 focus-visible:ring-accent/45",
        className,
      )}
    >
      {children}
      <Chevron open={open} />
    </button>
  );
}

const ROW = "lf-row group flex h-7 w-full min-w-0 items-center gap-2 rounded-lg px-1.5 text-left text-[13px] hover:bg-surface-2 focus:outline-none focus-visible:bg-surface-2 focus-visible:ring-2 focus-visible:ring-accent/45";
const BLOCK = "overflow-auto whitespace-pre-wrap break-words rounded-lg bg-chrome px-3 py-2.5 font-mono text-xs leading-relaxed";

// ---------- tool cards ----------

function toolIcon(name: string) {
  const n = name.toLowerCase();
  if (n === "update_plan") return ListChecks;
  if (n === "delegate") return Users;
  if (n === "use_skill") return BookOpen;
  if (/dataset/.test(n)) return Database;
  if (n === "hf_search") return Search;
  if (n === "hub_push") return UploadCloud;
  if (n === "set_research_goal") return Target;
  if (n === "record_experiment" || n === "research_state") return FlaskConical;
  if (n === "add_lesson" || n === "remember" || n === "forget") return Lightbulb;
  if (n === "restore_code") return History;
  if (/shell|bash|exec|command|terminal|powershell/.test(n)) return SquareTerminal;
  if (/write|edit|patch|apply|create|multiedit/.test(n)) return FilePen;
  if (/read|view|cat|open/.test(n)) return FileText;
  if (/list|ls|tree|glob/.test(n)) return FolderTree;
  if (/grep|find|search_files/.test(n)) return FileSearch;
  if (n === "save_paper") return Bookmark;
  if (/paper|arxiv|literature/.test(n)) return Search;
  if (/web|fetch|url|http|browse/.test(n)) return Globe;
  if (/run|launch|status|experiment/.test(n)) return FlaskConical;
  if (/todo|task|plan/.test(n)) return ListChecks;
  return Wrench;
}

/** Plain-language title of a tool call: [verb, detail]. Detail is shown in a quieter style. */
function describeTool(name: string, input: string, running: boolean): [string, string] {
  const v = parseInput(input);
  const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const str = (k: string) => (typeof o[k] === "string" ? (o[k] as string) : "");
  const ing = (now: string, past: string) => (running ? now : past);
  switch (name) {
    case "list_files": return [ing("Listing files", "Listed files"), str("path") || "project root"];
    case "read_file": return [ing("Reading", "Read"), str("path")];
    case "write_file": return [ing("Writing", "Wrote"), str("path")];
    case "edit_file": return [ing("Editing", "Edited"), str("path")];
    case "run_shell": return [ing("Running", "Ran"), oneLine(str("command"), 80)];
    case "search_papers": return [ing("Searching papers", "Searched papers"), str("query")];
    case "fetch_url": return [ing("Reading page", "Read page"), str("url")];
    case "get_paper": return [ing("Getting paper", "Got paper"), oneLine(str("paper"), 90)];
    case "save_paper": return [ing("Saving paper", "Saved paper"), oneLine(str("title"), 90)];
    case "stop_run": return [ing("Stopping run", "Stopped run"), str("run_id")];
    case "launch_run": {
      const b = str("backend");
      const where = backendLabel(b, true);
      return [ing("Launching a run", "Launched a run") + (where ? ` on ${where}` : ""), str("note") || str("command")];
    }
    case "run_status": return ["Checked run", str("run_id") || "latest runs"];
    case "compare_runs": return [ing("Comparing runs", "Compared runs"), Array.isArray(o.run_ids) ? `${o.run_ids.length} runs` : "latest finished runs"];
    case "wait_for_run": return ["Waiting for run", str("run_id")];
    case "update_plan": return ["Updated the plan", ""];
    case "delegate": return [`${(str("agent") || "sub-agent").replace(/^./, (c) => c.toUpperCase())} sub-agent`, oneLine(str("task"), 90)];
    case "use_skill": return [ing("Loading skill", "Loaded skill"), str("name") + (str("file") ? ` / ${str("file")}` : "")];
    case "hf_search": return [ing(`Searching Hub ${str("kind") || ""}`, `Searched Hub ${str("kind") || ""}`).trim(), str("query")];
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
    default: return [name, summarize(input)];
  }
}

/** Duration of a tool call: stored timestamps first, else what this window observed. */
function toolElapsed(part: ToolPart, now: number): number | null {
  if (part.startedAt) {
    if (part.endedAt) return part.endedAt - part.startedAt;
    return part.status === "running" ? now - part.startedAt : null;
  }
  const start = toolStarts.get(part.id);
  const end = toolEnds.get(part.id);
  return start ? (part.status === "running" ? now - start : end ? end - start : null) : null;
}

function parseInput(input: string): unknown {
  try { return JSON.parse(input); } catch { return input; }
}

function oneLine(s: string, max = 90) {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
}

/** Short human summary of a tool call's input. */
function summarize(input: string): string {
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

function prettyInput(input: string): string {
  const v = parseInput(input);
  if (typeof v === "string") return v;
  try { return JSON.stringify(v, null, 2); } catch { return input; }
}

/** Trailing status word of a step row; done steps show nothing. */
const STATUS_WORD: Partial<Record<ToolStatus, { label: string; cls: string }>> = {
  error: { label: "Failed", cls: "text-danger" },
  denied: { label: "Denied", cls: "text-warn" },
};


// Client-side timing for tool calls (the stored part has no timestamps): first seen running, first seen finished.
const toolStarts = new Map<string, number>();
const toolEnds = new Map<string, number>();
function trackTiming(part: ToolPart) {
  if (!part.id) return;
  if (part.status === "running" && !toolStarts.has(part.id)) toolStarts.set(part.id, Date.now());
  if (part.status !== "running" && part.status !== "pending_approval" && toolStarts.has(part.id) && !toolEnds.has(part.id)) {
    toolEnds.set(part.id, Date.now());
  }
}

// ---------- step rows ----------

type DiffLine = { sign: "+" | "-"; text: string };
interface StepInfo {
  kind: "shell" | "edit" | "read" | "other";
  detail?: string; path?: string; at?: FileSpot; command?: string; output?: string; exit?: number;
  added?: number; removed?: number; diff?: DiffLine[];
}

const linesOf = (t: string) => (t ? t.replace(/\n$/, "").split("\n") : []);

/** What a compact step row shows: commands with their exit code, edits with +/− counts, reads with a range. */
function stepInfo(part: ToolPart): StepInfo {
  const v = parseInput(part.input);
  const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const str = (...ks: string[]) => { for (const k of ks) if (typeof o[k] === "string" && (o[k] as string)) return o[k] as string; return ""; };
  const num = (k: string) => (typeof o[k] === "number" ? (o[k] as number) : undefined);
  const n = part.name;
  if (isShell(n)) {
    const out = part.output ?? "";
    const m = /\n?\[exit code (-?\d+)\]\s*$/.exec(out);
    return { kind: "shell", command: str("command", "cmd"), output: m ? out.slice(0, m.index) : out, exit: m ? Number(m[1]) : undefined };
  }
  if (isEdit(n)) {
    const path = str("path", "file_path", "filePath");
    const pairs = editPairs(o);
    if (!pairs.length) pairs.push({ old: "", new: str("content") });
    const diff: DiffLine[] = pairs.flatMap((p) => [
      ...linesOf(p.old).map((t) => ({ sign: "-" as const, text: t })),
      ...linesOf(p.new).map((t) => ({ sign: "+" as const, text: t })),
    ]);
    const added = diff.filter((l) => l.sign === "+").length;
    return { kind: "edit", path, detail: path, added, removed: diff.length - added, diff };
  }
  if (isRead(n)) {
    const path = str("path", "file_path", "filePath");
    const off = num("offset"), lim = num("limit");
    const range = off || lim ? ` · lines ${off ?? 1}–${lim ? (off ?? 1) + lim - 1 : "end"}` : "";
    // Only project-relative paths can open in the Files panel.
    const rel = path && !/^([a-z]:|[\\/])/i.test(path) ? path : undefined;
    const pages = str("pages") || (num("pages") ? String(num("pages")) : "");
    const page = parseInt(pages, 10);
    const at: FileSpot | undefined = page > 0 ? { page } : off || lim ? { from: off ?? 1, to: lim ? (off ?? 1) + lim - 1 : undefined } : undefined;
    return { kind: "read", path: rel, at, detail: path + (pages ? ` · page ${pages}` : range) };
  }
  return { kind: "other" };
}

function DiffView({ lines }: { lines: DiffLine[] }) {
  const shown = lines.slice(0, 400);
  if (!shown.length) return <div className="text-xs text-fg-subtle">No changes in this step.</div>;
  return (
    <pre className="max-h-80 overflow-auto rounded-lg bg-chrome py-2 font-mono text-xs leading-[18px]">
      {shown.map((l, i) => (
        <div key={i} className={cn("whitespace-pre-wrap break-words px-3", l.sign === "+" ? "bg-good/10 text-fg" : "bg-danger/10 text-fg-muted")}>
          <span className={cn("select-none pr-2", l.sign === "+" ? "text-good" : "text-danger")}>{l.sign}</span>{l.text}
        </div>
      ))}
      {lines.length > shown.length && <div className="px-3 pt-1 text-fg-subtle">{lines.length - shown.length} more lines</div>}
    </pre>
  );
}

function ToolCard({ part, live = false }: { part: ToolPart; chatId: string; live?: boolean }) {
  // Only a running turn can wait for approval; a card left pending by an interrupted turn never ran.
  const stale = part.status === "pending_approval" && !live;
  const pending = part.status === "pending_approval" && live;
  const running = part.status === "running";
  const d = useDisclosure();
  const Icon = toolIcon(part.name);
  trackTiming(part);
  const now = useNow(running);
  const elapsed = toolElapsed(part, now);
  const [did, detail] = describeTool(part.name, part.input, running || pending);
  // "Edited" and "+3 −1" are for what happened.
  const notDone = part.status === "denied" || (part.status === "error" && isEdit(part.name)) || stale;
  const verb = notDone && isEdit(part.name) ? "Edit" : did;
  const verdictWord = part.name === "record_experiment" && part.output ? /as (KEEP|DISCARD|CRASH|BASELINE)/.exec(part.output)?.[1] : undefined;
  // record_experiment verdicts, worded and toned like the Research page.
  const verdict = verdictWord ? EXPERIMENT_STATUS[verdictWord.toLowerCase() as keyof typeof EXPERIMENT_STATUS] : undefined;
  const step = stepInfo(part);
  if (part.name === "delegate") return <SubAgentCard part={part} live={live} elapsed={elapsed} />;
  const opensFile = step.kind === "read" && !!step.path;
  const toggle = () => {
    // A read opens the file in the right panel; everything else expands in place.
    if (opensFile && !running) useApp.getState().openFile(step.path!, step.at);
    else d.toggle();
  };
  const word = STATUS_WORD[part.status];
  const shownDetail = step.detail ?? detail;
  // A running command shows its last lines without being opened.
  const tail = running ? outputTail(part.output) : [];

  return (
    <div className={cn("rounded-lg", pending && "bg-warn/10")}>
      <Tooltip content={opensFile ? "Open in the Files panel" : undefined} align="start" className="flex w-full min-w-0">
      <button
        type="button"
        onClick={toggle}
        aria-expanded={opensFile ? undefined : d.open}
        className={ROW}
      >
        <Icon className={cn("size-3.5 shrink-0", pending ? "text-warn" : part.status === "error" ? "text-danger" : "text-fg-subtle")} />
        <span className={cn("shrink-0", running ? "text-fg" : "text-fg-muted")}>{verb}</span>
        <span className="min-w-0 flex-1 truncate font-mono text-xs text-fg-subtle" title={shownDetail}>{shownDetail}</span>
        {step.added != null && !notDone && (
          <span className="tabular shrink-0 font-mono text-[11px]">
            <span className="text-good">+{step.added}</span> <span className="text-danger">−{step.removed ?? 0}</span>
          </span>
        )}
        {verdict && <Status tone={verdict.tone} className="shrink-0">{verdict.label}</Status>}
        {elapsed != null && elapsed >= 1000 && (
          <span className="tabular shrink-0 text-[11px] text-fg-subtle" title={running ? "Running for" : "Took"}>{formatClock(elapsed)}</span>
        )}
        {running ? (
          <span className="shrink-0 text-accent" role="status" aria-label="Running"><Dots /></span>
        ) : pending ? (
          <span className="shrink-0 text-[11px] text-warn">Waiting for approval</span>
        ) : stale ? (
          <span className="shrink-0 text-[11px] text-fg-subtle" title="The turn ended before this was approved">Not run</span>
        ) : step.exit != null && part.status !== "denied" ? (
          <span className={cn("tabular shrink-0 font-mono text-[11px]", step.exit === 0 ? "text-fg-subtle" : "text-danger")}>exit {step.exit}</span>
        ) : word ? (
          <span className={cn("shrink-0 text-[11px]", word.cls)}>{word.label}</span>
        ) : null}
        {!opensFile && (
          <Chevron open={d.open} className={cn("text-fg-subtle transition-[opacity,transform]", d.open ? "opacity-100" : "opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100")} />
        )}
      </button>
      </Tooltip>
      {running && !d.open && tail.length > 0 && (
        <div className="pb-1 pl-7 pr-1.5 font-mono text-xs leading-5 text-fg-subtle" aria-label="Latest output">
          {tail.map((l, i) => <div key={i} className="truncate" title={l}>{l}</div>)}
        </div>
      )}
      <Collapse open={d.open} mounted={d.mounted} className="pb-1 pl-7 pr-1.5 pt-1">
        {step.kind === "shell" && (
          <pre className={cn(BLOCK, "max-h-80 text-fg")}>
            <span className="select-none text-fg-subtle">$ </span>{step.command}
            {"\n"}
            <span className={part.status === "error" ? "text-danger" : "text-fg-muted"}>{step.output || (running ? "" : "(no output)")}</span>
          </pre>
        )}
        {step.kind === "edit" && (
          <>
            <DiffView lines={step.diff ?? []} />
            {part.status === "error" && part.output && <div className="mt-1.5 font-mono text-xs text-danger">{part.output}</div>}
          </>
        )}
        {(step.kind === "other" || (step.kind === "read" && !step.path)) && (
          <div className="space-y-2.5">
            <div>
              <div className="mb-1 text-xs font-medium text-fg-subtle">Input <span className="font-mono font-normal">{part.name}</span></div>
              <pre className={cn(BLOCK, "max-h-64 text-fg")}>{prettyInput(part.input) || "(empty)"}</pre>
            </div>
            {part.output != null && part.output !== "" && (
              <div>
                <div className="mb-1 text-xs font-medium text-fg-subtle">Output</div>
                <pre className={cn(BLOCK, "max-h-80", part.status === "error" ? "text-danger" : "text-fg")}>{part.output}</pre>
              </div>
            )}
          </div>
        )}
      </Collapse>
    </div>
  );
}

// ---------- plan + sub-agents ----------

export type { PlanItem };

export function planItems(part: ToolPart): PlanItem[] {
  const v = parseInput(part.input);
  const items = v && typeof v === "object" ? (v as { items?: unknown }).items : undefined;
  if (!Array.isArray(items)) return [];
  return items
    .filter((i): i is { content: string; status?: string } => !!i && typeof i === "object" && typeof (i as { content?: unknown }).content === "string")
    .map((i) => ({
      content: i.content,
      status: i.status === "completed" || i.status === "in_progress" ? i.status : "pending",
    }));
}

function PlanSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <SectionHeader as="h4" title={title} className="mb-0.5 min-h-6" />
      {children}
    </section>
  );
}

/** propose_plan (Plan mode): the structured plan, with Run this plan / Revise. */
function PlanProposalCard({ part, chatId, latest }: { part: ToolPart; chatId: string; latest: boolean }) {
  const v = parseInput(part.input);
  const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const str = (k: string) => (typeof o[k] === "string" ? (o[k] as string).trim() : "");
  const list = (k: string) => (Array.isArray(o[k]) ? (o[k] as unknown[]).filter((x): x is string => typeof x === "string" && !!x.trim()) : []);
  const steps = list("steps"), files = list("files"), risks = list("risks");
  const mode = useChats((s) => s.chats?.find((c) => c.id === chatId)?.permissionMode);
  const inPlan = normalizePermission(mode) === "plan";
  return (
    <div className="rounded-xl bg-surface px-5 py-4 shadow-sheet">
      <div className="flex items-baseline gap-1.5 text-xs text-fg-subtle">
        <span className="font-medium">Plan</span>
        {steps.length > 0 && <span className="tabular">· {steps.length} step{steps.length === 1 ? "" : "s"}</span>}
      </div>
      {str("goal") && <p className="mt-1 text-[14px] font-medium leading-relaxed text-fg">{str("goal")}</p>}
      <div className="mt-3 space-y-3">
        {str("context") && (
          <PlanSection title="Context">
            <p className="whitespace-pre-wrap text-[13px] leading-relaxed text-fg-muted">{str("context")}</p>
          </PlanSection>
        )}
        {steps.length > 0 && (
          <PlanSection title="Steps">
            <ol className="space-y-1">
              {steps.map((x, i) => (
                <li key={i} className="flex gap-3 text-[13px] leading-relaxed text-fg">
                  <span className="tabular w-4 shrink-0 text-right text-fg-subtle">{i + 1}</span>
                  <span className="min-w-0">{x}</span>
                </li>
              ))}
            </ol>
          </PlanSection>
        )}
        {files.length > 0 && (
          <PlanSection title="Files to change">
            <ul className="space-y-0.5">
              {files.map((x, i) => <li key={i} className="truncate font-mono text-xs leading-5 text-fg-muted" title={x}>{x}</li>)}
            </ul>
          </PlanSection>
        )}
        {str("experiments") && (
          <PlanSection title="Experiments and compute">
            <p className="whitespace-pre-wrap text-[13px] leading-relaxed text-fg">{str("experiments")}</p>
          </PlanSection>
        )}
        {risks.length > 0 && (
          <PlanSection title="Risks">
            <ul className="list-disc space-y-0.5 pl-4 text-[13px] leading-relaxed text-fg-muted marker:text-fg-subtle">
              {risks.map((x, i) => <li key={i}>{x}</li>)}
            </ul>
          </PlanSection>
        )}
      </div>
      {latest && part.status === "done" && (
        <div className="mt-4 flex items-center gap-2">
          <Button size="sm" variant="primary" onClick={() => useChats.getState().requestPlanAction(chatId, "run")}>Run this plan</Button>
          <Button size="sm" variant="ghost" onClick={() => useChats.getState().requestPlanAction(chatId, "revise")}>Revise</Button>
          {inPlan && <span className="ml-auto truncate text-xs text-fg-subtle">Running switches this chat from Plan to Auto.</span>}
        </div>
      )}
    </div>
  );
}

/** A delegate call: the sub-agent's task, its live step log and its answer. */
function SubAgentCard({ part, live, elapsed }: { part: ToolPart; live: boolean; elapsed: number | null }) {
  const running = part.status === "running" && live;
  const d = useDisclosure();
  const v = parseInput(part.input);
  const o = (v && typeof v === "object" ? v : {}) as { agent?: string; task?: string };
  const agent = (o.agent || "sub-agent").replace(/^./, (c) => c.toUpperCase());
  const log = running ? part.output ?? "" : "";
  const steps = log.split("\n").filter(Boolean);
  return (
    <div>
      <button type="button" onClick={d.toggle} aria-expanded={d.open} className={ROW}>
        <Users className={cn("size-3.5 shrink-0", part.status === "error" ? "text-danger" : "text-fg-subtle")} />
        <span className={cn("shrink-0", running ? "text-fg" : "text-fg-muted")}>{agent} sub-agent</span>
        <span className="min-w-0 flex-1 truncate text-xs text-fg-subtle" title={o.task}>{o.task}</span>
        {elapsed != null && elapsed >= 1000 && <span className="tabular shrink-0 text-[11px] text-fg-subtle">{formatClock(elapsed)}</span>}
        {running && <span className="shrink-0 text-accent" role="status" aria-label="Running"><Dots /></span>}
        {part.status === "error" && <span className="shrink-0 text-[11px] text-danger">Failed</span>}
        <Chevron open={d.open} className={cn("text-fg-subtle transition-[opacity,transform]", d.open ? "opacity-100" : "opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100")} />
      </button>
      {running && steps.length > 0 && (
        <div className="space-y-0.5 pb-1 pl-7 pr-1.5 pt-0.5 font-mono text-xs leading-5 text-fg-subtle">
          {steps.slice(-4).map((l, i) => <div key={i} className="truncate" title={l}>{l}</div>)}
        </div>
      )}
      <Collapse open={d.open} mounted={d.mounted} className="pb-1 pl-7 pr-1.5 pt-1">
        {!running && part.output ? (
          part.status === "error"
            ? <div className="whitespace-pre-wrap text-[13px] text-danger">{part.output}</div>
            : <div className={PROSE_SMALL}><Markdown text={part.output} /></div>
        ) : (
          <div className="text-xs text-fg-subtle">{running ? "The answer appears here when the sub-agent finishes." : "No answer."}</div>
        )}
      </Collapse>
    </div>
  );
}

/**
 * Steps with no text between them. Finished steps fold behind one line ("Ran 3 commands, edited
 * train.py"); what is running or waiting stays in view below it. A lone step needs no line.
 */
function StepGroup({ parts, chatId, live, current }: {
  parts: Part[]; chatId: string; live: boolean;
  /** The group the running turn is working on. */
  current: boolean;
}) {
  const busy = (p: Part) => live && (p.type === "tool"
    ? p.status === "running" || p.status === "pending_approval"
    : p.type === "reasoning" && current && p === parts[parts.length - 1]);
  const done = parts.filter((p) => !busy(p));
  const active = parts.filter(busy);
  const errors = failedSteps(done);
  const d = useDisclosure();
  const { setOpen } = d;
  // A failure opens the group while the agent is on it, and the group closes when the agent moves on.
  const alert = live && current && errors > 0;
  const wasAlert = useRef(false);
  useEffect(() => {
    if (alert !== wasAlert.current) setOpen(alert);
    wasAlert.current = alert;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [alert]);
  const row = (p: Part, i: number, now: boolean) =>
    p.type === "tool" ? <ToolCard key={p.id || i} part={p} chatId={chatId} live={now} />
      : p.type === "reasoning" ? <Reasoning key={`r${i}`} text={p.text} live={busy(p)} /> : null;

  return (
    <div>
      {done.length === 1 ? row(done[0], 0, live) : done.length > 1 && (
        <>
          <DisclosureButton open={d.open} onClick={d.toggle}>
            <span className="truncate">{groupLabel(done)}</span>
            {errors > 0 && <span className="shrink-0 text-danger">· {errors} failed</span>}
            {deniedSteps(done) > 0 && <span className="shrink-0 text-warn">· {deniedSteps(done)} denied</span>}
          </DisclosureButton>
          <Collapse open={d.open} mounted={d.mounted} className="space-y-0.5 pt-1">{done.map((p, i) => row(p, i, live))}</Collapse>
        </>
      )}
      {active.map((p, i) => row(p, done.length + i, true))}
    </div>
  );
}

function Reasoning({ text, live }: { text: string; live: boolean }) {
  const d = useDisclosure();
  if (!text.trim()) return null;
  return (
    <div>
      <button type="button" onClick={d.toggle} aria-expanded={d.open} className={ROW}>
        <Brain className="size-3.5 shrink-0 text-fg-subtle" />
        <span className={live ? "text-fg" : "text-fg-muted"}>{live ? "Thinking" : "Thought process"}</span>
        {live && <span className="text-accent"><Dots /></span>}
        <span className="flex-1" />
        <Chevron open={d.open} className={cn("text-fg-subtle transition-[opacity,transform]", d.open ? "opacity-100" : "opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100")} />
      </button>
      <Collapse open={d.open} mounted={d.mounted} className="pb-1 pl-7 pr-1.5 pt-0.5">
        <div className="max-h-80 overflow-y-auto whitespace-pre-wrap text-[13px] leading-relaxed text-fg-subtle">{text}</div>
      </Collapse>
    </div>
  );
}

// ---------- notices ----------

function noticeTone(n: NoticePart): StatusTone {
  const t = n.title.toLowerCase();
  if (n.kind === "attention") return "warn";
  if (n.kind === "recovered") return "good";
  if (n.kind === "shell_done") return "neutral";
  if (/fail|lost|error/.test(t)) return "bad";
  if (/cancel/.test(t)) return "neutral";
  if (n.kind === "terminal") return "good";
  return "neutral";
}

function NoticeCard({ part, at }: { part: NoticePart; at: number }) {
  const failed = part.kind === "terminal" && noticeTone(part) === "bad";
  const d = useDisclosure();
  const detail = part.detail?.trim() ?? "";
  const firstLine = detail.split("\n")[0];
  return (
    <div className="rounded-lg bg-surface shadow-sheet">
      <div className="flex h-10 min-w-0 items-center gap-2.5 pl-3 pr-2">
        <Dot tone={noticeTone(part)} />
        <span className="min-w-0 flex-1 truncate text-[13px]" title={detail ? `${part.title}\n${detail}` : part.title}>
          <span className="text-fg">{part.title}</span>
          {firstLine && !d.open && <span className="ml-2 text-xs text-fg-subtle">{firstLine}</span>}
        </span>
        {part.runId && (
          <Button size="sm" variant="ghost" className="shrink-0" onClick={() => useApp.getState().openRun(part.runId!)}>
            Open run
          </Button>
        )}
        {detail && (
          <IconButton size="sm" tipSide="bottom" label={d.open ? "Hide details" : "Show details"} aria-expanded={d.open} onClick={d.toggle} className="text-fg-subtle">
            <Chevron open={d.open} />
          </IconButton>
        )}
        <time className="tabular shrink-0 pl-0.5 text-[11px] text-fg-subtle" dateTime={new Date(at).toISOString()} title={new Date(at).toLocaleString()}>{formatTime(at)}</time>
      </div>
      <Collapse open={d.open} mounted={d.mounted} className="pb-2 pl-7 pr-3">
        <div className="whitespace-pre-wrap break-words text-xs leading-relaxed text-fg-muted">{detail}</div>
      </Collapse>
      {failed && part.runId && <FailureDetails runId={part.runId} className="pb-3 pl-7 pr-3" />}
    </div>
  );
}

function NoticeMessage({ message }: { message: Message }) {
  const cards = message.parts.filter((p): p is NoticePart => p.type === "notice");
  return (
    <div className="animate-lf-rise space-y-1.5" aria-label="Background update">
      {cards.length ? cards.map((p, i) => <NoticeCard key={i} part={p} at={message.createdAt} />) : (
        <div className="flex h-7 items-center gap-2 px-1.5 text-xs text-fg-subtle">
          <Dot tone="neutral" /> Background update delivered to the agent
        </div>
      )}
    </div>
  );
}

function NothingNew({ message, runIds, children }: { message: Message; runIds?: string[]; children: ReactNode }) {
  const d = useDisclosure();
  const label = runIds?.length ? `No new findings from run ${runIds.join(", ")}` : "No new findings";
  return (
    <div className="animate-lf-rise">
      <DisclosureButton open={d.open} onClick={d.toggle}>
        <span className="truncate">{label}</span>
        <span className="tabular shrink-0 text-[11px]">· {formatTime(message.createdAt)}</span>
      </DisclosureButton>
      <Collapse open={d.open} mounted={d.mounted} className="pt-2">{children}</Collapse>
    </div>
  );
}

// ---------- message ----------

function AssistantParts({ message, chatId, live, last }: { message: Message; chatId: string; live: boolean; last?: boolean }) {
  // The plan is one card where it first appeared, with its latest items.
  const plans = message.parts.filter((p): p is ToolPart => p.type === "tool" && p.name === "update_plan" && p.status !== "error");
  const plan = plans.length ? planItems(plans[plans.length - 1]) : [];
  const list = segments(message.parts);
  const end = list[list.length - 1];
  const answer = end?.type === "text" ? end.text : "";
  const span = live ? null : workSpan(message.parts, message.createdAt);
  // Only the built-in agent's own edits are kept for undoing.
  const undoable = message.parts.some((p) => p.type === "tool" && p.status === "done" && (p.name === "edit_file" || p.name === "write_file"))
    && !message.parts.some((p) => p.type === "text" && p.text.includes("_The user undid the file changes of this answer"));
  return (
    <div className="group/answer min-w-0 space-y-3">
      {list.map((s, i) => {
        switch (s.type) {
          case "text": return <Markdown key={s.key} text={s.text} />;
          case "plan": return plan.length ? <PlanChecklist key={s.key} items={plan} container="card" /> : null;
          case "group": return <StepGroup key={s.key} parts={s.parts} chatId={chatId} live={live} current={i === list.length - 1} />;
          case "run": return <RunCard key={s.key} runId={s.runId} />;
          case "block":
            if (s.part.type === "error") return <ErrorNote key={s.key} error={s.part.text} />;
            if (s.part.type === "said") return <UserBubble key={s.key} raw={s.part.text} />;
            if (s.part.type === "notice") return <NoticeCard key={s.key} part={s.part} at={message.createdAt} />;
            return s.part.type === "tool" ? <PlanProposalCard key={s.key} part={s.part} chatId={chatId} latest={!!last && !live} /> : null;
        }
      })}
      {!live && (answer || span != null || undoable) && (
        <div className="-ml-1 !mt-1.5 flex h-6 items-center gap-1.5 text-xs text-fg-subtle">
          {span != null && span >= 1000 && <span className="tabular pl-1">Worked for {formatClock(span)}</span>}
          {answer && (
            <span className="opacity-0 transition-opacity duration-150 focus-within:opacity-100 group-hover/answer:opacity-100">
              <CopyButton label="Copy answer" text={() => answer} className="text-fg-subtle" />
            </span>
          )}
          {undoable && <UndoEdits chatId={chatId} messageId={message.id} />}
        </div>
      )}
    </div>
  );
}

/** What the user wrote, with its attachments and mentions as chips. */
function UserBubble({ raw }: { raw: string }) {
  const { text: body, paths } = splitAttachments(raw);
  const { text, mentions } = splitMentions(body);
  return (
    <div className="flex animate-lf-rise flex-col items-end gap-1.5">
      {(paths.length > 0 || mentions.length > 0) && (
        <div className="flex max-w-[85%] flex-wrap justify-end gap-1.5">
          {mentions.map((m) => <MentionChip key={`${m.kind}:${m.name}`} m={m} />)}
          {paths.map((p) => <AttachmentChip key={p} path={p} />)}
        </div>
      )}
      {text.trim() && (
        <div className="max-w-[85%] whitespace-pre-wrap break-words rounded-xl bg-surface-2 px-4 py-2.5 text-[14px] leading-relaxed text-fg">
          {text}
        </div>
      )}
    </div>
  );
}

function MessageViewImpl({
  message, chatId, live = false, noticeRunIds, last,
}: { message: Message; chatId: string; live?: boolean; noticeRunIds?: string[]; last?: boolean }) {
  if (message.hidden) return <NoticeMessage message={message} />;
  if (message.role === "user") {
    return <UserBubble raw={message.parts.map((p) => ("text" in p ? p.text : "")).join("\n")} />;
  }
  if (!live && isNothingNew(message)) {
    return (
      <NothingNew message={message} runIds={noticeRunIds}>
        <AssistantParts message={message} chatId={chatId} live={false} />
      </NothingNew>
    );
  }
  return <div className="animate-lf-rise"><AssistantParts message={message} chatId={chatId} live={live} last={last} /></div>;
}

const MessageView = memo(MessageViewImpl);
export default MessageView;
