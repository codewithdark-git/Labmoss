// One tool call in the transcript, drawn with chatcn's ToolCall (inline variant) and the matching
// tool renderer: commands as a terminal, reads and edits with their code, searches as a short
// result list (the full list is in the right panel's Sources tab), everything else as a summary.
import { useMemo, type ReactNode } from "react";
import {
  BookOpen, Bookmark, Database, FileSearch, FileText, FlaskConical, FolderTree, History, Lightbulb, ListChecks,
  PanelRight, Search, Target, UploadCloud, Wrench,
} from "lucide-react";
import { Button } from "@/components/ui/chatcn/button";
import { ToolCall, ToolCallCode, ToolCallSection } from "@/components/ui/chatcn/tool-call";
import { ToolBash } from "@/components/ui/chatcn/tool-bash";
import { ToolCodePreview } from "@/components/ui/chatcn/tool-file-read";
import { DiffPreview, DiffStat } from "@/components/ui/chatcn/tool-file-edit";
import { ToolFallback, ToolDetail, ToolPath, type ToolBaseProps } from "@/components/ui/chatcn/tool-fallback";
import { ToolSearchCode } from "@/components/ui/chatcn/tool-search-code";
import { ToolWebFetch } from "@/components/ui/chatcn/tool-web-fetch";
import { ToolWebSearch } from "@/components/ui/chatcn/tool-web-search";
import type { Source } from "@/components/ui/chatcn/sources";
import { FileTextIcon, FilePlus2Icon, PencilIcon } from "@/lib/chatcn-icons";
import { useApp, type FileSpot } from "../../lib/store";
import { EXPERIMENT_STATUS } from "../../lib/labels";
import { toGroup } from "../../lib/searchResults";
import type { ToolPart } from "../../lib/steps";
import { syntaxErrorOf } from "../../lib/chatFacts";
import { Status, cn } from "../ui";
import {
  codeMatches, describeTool, editOf, isEdit, madeFile, isRead, isShell, parseInput, projectPath, readOf, shellOf, stepState, toolTiming,
  trackTiming, verdictOf, type StepState,
} from "./toolView";

function toolIcon(name: string): ReactNode {
  const n = name.toLowerCase();
  const I =
    n === "update_plan" ? ListChecks
      : n === "use_skill" ? BookOpen
        : /dataset/.test(n) ? Database
          : n === "hub_push" ? UploadCloud
            : n === "set_research_goal" ? Target
              : n === "record_experiment" || n === "research_state" ? FlaskConical
                : n === "add_lesson" || n === "remember" || n === "forget" ? Lightbulb
                  : n === "restore_code" ? History
                    : /list|ls|tree|glob/.test(n) ? FolderTree
                      : /grep|find|search_files/.test(n) ? FileSearch
                        : n === "save_paper" ? Bookmark
                          : /paper|arxiv|literature|search/.test(n) ? Search
                            : /run|launch|status|experiment/.test(n) ? FlaskConical
                              : /read|view|cat|open/.test(n) ? FileText
                                : Wrench;
  return <I aria-hidden />;
}

/** The header word for a step that did not get its answer, ran, or finished. */
function statusLabel(s: StepState): ReactNode {
  if (s.pending) return <span className="text-warn">Waiting for approval</span>;
  if (s.stale) return <span title="The turn ended before this was approved">Not run</span>;
  if (s.unfinished) return <span title="The turn ended before this step finished">Not finished</span>;
  return undefined;
}

/** "Open in Files" under a read or an edit: the file opens in the right panel's viewer. */
function OpenInFiles({ path, at }: { path: string; at?: FileSpot }) {
  return (
    <div>
      <Button size="xs" className="-ms-2" onClick={() => useApp.getState().openFile(path, at)}>
        <PanelRight aria-hidden />
        Open in Files
      </Button>
    </div>
  );
}

function OpenInSources() {
  return (
    <Button size="xs" className="-ms-2" onClick={() => useApp.getState().openPanel("sources")}>
      <PanelRight aria-hidden />
      All in Sources
    </Button>
  );
}

function ErrorSection({ text }: { text?: string }) {
  return (
    <ToolCallSection label="Error">
      <ToolCallCode className="text-chatcn-fg">{text || "The tool failed without a message."}</ToolCallCode>
    </ToolCallSection>
  );
}

const SEARCH_LABEL: Record<string, { running: string; done: string }> = {
  web_search: { running: "Searching the web", done: "Searched the web" },
  search_papers: { running: "Searching papers", done: "Searched papers" },
  hf_search: { running: "Searching the Hub", done: "Searched the Hub" },
  find_dataset: { running: "Searching datasets", done: "Searched datasets" },
};

/** A tool call as a chatcn tool row. `live`: the turn it belongs to is still running. */
export function ToolStep({ part, live }: { part: ToolPart; live: boolean }) {
  trackTiming(part);
  const s = stepState(part, live);
  const timing = toolTiming(part);
  // The approval buttons live in the approval bar above the composer, so no `approval` is passed.
  const base: ToolBaseProps = {
    state: s.state,
    variant: "inline",
    statusLabel: statusLabel(s),
    errorText: part.status === "error" ? part.output || undefined : undefined,
    startedAt: timing.startedAt,
    durationMs: timing.durationMs,
    className: cn(s.pending && "rounded-lg bg-warn/10", (s.stale || s.unfinished) && "opacity-60"),
  };
  const done = part.status === "done";
  const n = part.name;

  // While its card is open above the message box, the step only points to it: the command is on screen once.
  if (s.pending) {
    const verb = isShell(n) ? "Run a command" : n === "launch_run" ? "Launch a run" : n === "continue_run" ? "Continue a run" : isEdit(n) ? "Change a file" : describeTool(n, "", false)[0];
    return <ToolFallback {...base} name={n} title={verb} open={false} detail="see the request below" icon={toolIcon(n)} />;
  }

  if (isShell(n)) {
    const sh = shellOf(part);
    return <ToolBash {...base} name={n} command={sh.command} output={sh.output || undefined} exitCode={sh.exitCode} />;
  }
  if (isRead(n)) return <ReadStep part={part} base={base} s={s} />;
  if (isEdit(n)) return <EditStep part={part} base={base} s={s} />;
  if (n === "search_files") {
    const o = parseInput(part.input) as Record<string, unknown>;
    return (
      <ToolSearchCode
        {...base}
        name={n}
        query={typeof o?.pattern === "string" ? o.pattern : undefined}
        regex
        initialFiles={4}
        matches={done ? codeMatches(part.output) : []}
      />
    );
  }
  if (SEARCH_LABEL[n]) {
    const g = toGroup(part);
    const results: Source[] = (g?.results ?? []).map((r) => ({
      url: r.url, title: r.title, snippet: r.snippet,
      domain: n === "hf_search" || n === "find_dataset" ? r.site : r.paper ? r.date?.slice(0, 4) : undefined,
    }));
    return (
      <ToolWebSearch
        {...base}
        name={n}
        icon={n === "web_search" ? undefined : <Search aria-hidden />}
        label={SEARCH_LABEL[n]}
        query={g?.query}
        results={results}
        initialCount={3}
        footer={done && results.length > 0 ? <OpenInSources /> : undefined}
      />
    );
  }
  if (n === "fetch_url" || n === "get_paper") {
    const g = toGroup(part);
    const r = done ? g?.results[0] : undefined;
    return (
      <ToolWebFetch
        {...base}
        name={n}
        icon={n === "get_paper" ? <Bookmark aria-hidden /> : undefined}
        label={n === "get_paper" ? { running: "Getting paper", done: "Got paper" } : undefined}
        url={r?.url ?? (n === "fetch_url" ? g?.query : undefined)}
        pageTitle={r?.title}
        excerpt={r?.snippet}
      />
    );
  }

  const [verb, detail] = describeTool(n, part.input, s.running || s.pending);
  const verdict = verdictOf(part);
  const v = verdict ? EXPERIMENT_STATUS[verdict] : undefined;
  return (
    <ToolFallback
      {...base}
      name={n}
      title={verb}
      detail={detail || undefined}
      icon={toolIcon(n)}
      meta={v ? <Status tone={v.tone}>{v.label}</Status> : undefined}
      input={parseInput(part.input)}
      output={done ? part.output : undefined}
    />
  );
}

function ReadStep({ part, base, s }: { part: ToolPart; base: ToolBaseProps; s: StepState }) {
  const r = useMemo(() => readOf(part), [part]);
  const done = part.status === "done";
  const text = part.output ?? "";
  const body = done ? (
    <div className="flex flex-col gap-2">
      {r.code
        ? <ToolCodePreview code={r.code.text} startLine={r.code.startLine} maxLines={12} />
        : text.trim() ? <ToolCallCode>{text.length > 4000 ? `${text.slice(0, 4000)}…` : text}</ToolCallCode> : null}
      {r.rel && <OpenInFiles path={r.rel} at={r.at} />}
    </div>
  ) : part.status === "error" ? <ErrorSection text={part.output} /> : undefined;
  return (
    <ToolCall
      {...base}
      name={part.name}
      icon={<FileTextIcon />}
      title={s.running ? "Reading" : "Read"}
      detail={<ToolDetail meta={r.range}>{r.path ? <ToolPath path={r.path} /> : undefined}</ToolDetail>}
      input={parseInput(part.input)}
    >
      {body}
    </ToolCall>
  );
}

function EditStep({ part, base, s }: { part: ToolPart; base: ToolBaseProps; s: StepState }) {
  const e = useMemo(() => editOf(part), [part]);
  // "Edited" and "+3 −1" are for what happened; a step that was denied, failed or never ran is an "Edit".
  const happened = part.status === "done" || s.running || s.pending;
  const created = madeFile(part);
  const broken = syntaxErrorOf(part);
  const title = !happened || s.pending ? (e.isWrite ? "Write" : "Edit")
    : s.running ? (e.isWrite ? "Writing" : "Editing")
      : e.isWrite ? (created ? "Created" : "Wrote") : "Edited";
  const rel = projectPath(e.path);
  const preview = e.isWrite && e.content !== undefined
    ? (e.content ? <ToolCodePreview code={e.content} maxLines={12} /> : <p className="chatcn-text-13 text-chatcn-fg-subtle">Empty file</p>)
    : e.lines.length > 0 ? <DiffPreview lines={e.lines} /> : <p className="chatcn-text-13 text-chatcn-fg-subtle">No changes in this step.</p>;
  const step = (
    <ToolCall
      {...base}
      name={part.name}
      icon={e.isWrite ? <FilePlus2Icon /> : <PencilIcon />}
      title={title}
      detail={(
        <ToolDetail meta={happened && !s.pending ? <DiffStat additions={e.additions} deletions={e.deletions} /> : undefined}>
          {e.path ? <ToolPath path={e.path} /> : undefined}
        </ToolDetail>
      )}
    >
      <div className="flex flex-col gap-2">
        {preview}
        {part.status === "error" && <ErrorSection text={part.output} />}
        {part.status === "denied" && part.output && <p className="chatcn-text-12 text-chatcn-fg-subtle">{part.output}</p>}
        {part.status === "done" && rel && <OpenInFiles path={rel} />}
      </div>
    </ToolCall>
  );
  // Outside the fold: a file that does not parse is news, however many steps follow.
  return broken ? <div>{step}<p className="ps-6 text-xs leading-relaxed text-danger [overflow-wrap:anywhere]">{broken}</p></div> : step;
}
