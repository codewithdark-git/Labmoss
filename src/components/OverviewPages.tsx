// The pages behind the Overview panel's rows: instructions, memory, context, a file's changes, a
// sub-agent and the runs that ended. The panel's header has the title and the way back.
import { useEffect, useMemo, useRef, useState } from "react";
import { Pencil, Plus, Trash2 } from "lucide-react";
import { api, errText, isBuiltinAgent, type Memory, type MemoryKind, type Project, type RunStatus } from "../lib/api";
import { useChats } from "../lib/chats";
import { parseUnified } from "../lib/diff";
import { shortTime, useMemory, useProjectRuns } from "../lib/projectState";
import { fmtMetric, headlineMetric, useLive, isTerminalRun, openChatAnywhere, openRunAnywhere, runName, RUN_STATUS_TEXT } from "../lib/status";
import { useApp, type PanelPage } from "../lib/store";
import { agentLabel, BACKEND_LABEL } from "../lib/labels";
import { ChangesView } from "./DiffView";
import ContextPanel from "./ContextPanel";
import { Markdown } from "./MessageView";
import { LeadDot, LINE, ROW, Row } from "./PanelRow";
import { Button, EmptyState, ErrorNote, IconButton, RelTime, Segmented, Skeleton, Textarea, cn, formatClock, useNow, type StatusTone, REVEAL } from "./ui";
import { FileText } from "lucide-react";

export function pageTitle(p: PanelPage): string {
  switch (p.kind) {
    case "instructions": return "Instructions";
    case "memory": return "Memory";
    case "context": return "Context";
    case "finished": return "Finished runs";
    case "diff": return p.path;
    case "agent": return "Sub-agent";
  }
}

export function PageBody({ page, project }: { page: PanelPage; project: Project }) {
  switch (page.kind) {
    case "instructions": return <InstructionsPage project={project} />;
    case "memory": return <MemoryPage project={project} />;
    case "context": return <ContextPage project={project} />;
    case "finished": return <FinishedPage project={project} />;
    case "diff": return <DiffPage project={project} path={page.path} />;
    case "agent": return <AgentPage id={page.id} />;
  }
}

const PAGE = "min-h-0 flex-1 animate-lf-fade overflow-y-auto overflow-x-hidden px-4 pb-6";
const LEAD = "pb-3 text-xs leading-relaxed text-fg-muted";

/** Put a request in the open chat's composer; the user reads it and sends it. */
function askAgent(projectId: string, text: string) {
  const app = useApp.getState();
  app.setPendingDraft({ projectId, text });
  if (app.view !== "chat") app.setView("chat");
}

// ---------- instructions ----------

const GUIDES = [
  { path: "AGENTS.md", what: "How this code works: commands, conventions, what not to touch. Kept with the code." },
  { path: "NOTES.md", what: "The agent's own running notes." },
];

function InstructionsPage({ project }: { project: Project }) {
  const saved = project.settings?.instructions ?? "";
  const [text, setText] = useState(saved);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [have, setHave] = useState<Set<string> | null>(null);
  useEffect(() => {
    let alive = true;
    api.listDir(project.id).then((l) => { if (alive) setHave(new Set(l.filter((f) => !f.dir).map((f) => f.name.toUpperCase()))); }, () => { if (alive) setHave(new Set()); });
    return () => { alive = false; };
  }, [project.id]);
  const dirty = text.trim() !== saved.trim();
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      // From the stored project, so a setting changed elsewhere meanwhile is kept.
      const now = (await api.listProjects()).find((p) => p.id === project.id) ?? project;
      await api.saveProject({
        id: now.id, name: now.name, path: now.path, runCommand: now.runCommand, defaultBackend: now.defaultBackend,
        settings: { ...(now.settings ?? { kaggleGpu: false, instructions: "" }), instructions: text.trim() },
      });
      await useApp.getState().refreshProjects();
    } catch (e) { setError(errText(e)); }
    finally { setBusy(false); }
  };
  return (
    <div className={PAGE}>
      <p className={LEAD}>Every agent follows these in every chat of this project.</p>
      <Textarea
        rows={9} value={text} onChange={(e) => setText(e.target.value)} aria-label="Instructions for this project" className="resize-y"
        onKeyDown={(e) => { if (e.key === "s" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); if (dirty) void save(); } }}
        placeholder={"The goal is to beat 0.82 validation accuracy.\nUse the data in ./data and never change it.\nTry one epoch before a long run."}
      />
      <div className="flex items-center gap-2 pt-2">
        <span className={cn("tabular min-w-0 flex-1 text-xs", text.trim().length > 4000 ? "text-warn" : "text-fg-subtle")}>
          {text.trim().length > 4000 ? "Only the first 4,000 characters are used." : dirty ? "Not saved yet" : saved ? "Saved" : ""}
        </span>
        <Button size="sm" variant="primary" disabled={!dirty} loading={busy} onClick={() => void save()}>Save</Button>
      </div>
      <ErrorNote error={error} />
      <h3 className="pb-1 pt-6 text-xs font-medium text-fg-subtle">Files the agent also reads</h3>
      <div className="-mx-2">
        {have && GUIDES.map((g) => have.has(g.path) ? (
          <Row key={g.path} icon={<FileText />} label={g.path} title={g.what} right="Open" onClick={() => useApp.getState().openFile(g.path)} />
        ) : (
          <Row
            key={g.path} icon={<FileText />} label={g.path} title={g.what} right={g.path === "AGENTS.md" ? "Ask the agent to write it" : "Not there yet"}
            onClick={g.path === "AGENTS.md" ? () => askAgent(project.id, "Read this project and write AGENTS.md in its root: what it is, how to set it up, the commands to train, test and evaluate, how the code is organized, the conventions it follows, and what not to touch. Keep it under 80 lines and only state what you checked.") : undefined}
          />
        ))}
      </div>
    </div>
  );
}

// ---------- memory ----------

const KINDS: { id: MemoryKind; label: string; heading: string; hint: string }[] = [
  { id: "preference", label: "Preference", heading: "What you want", hint: "Always report results in a table." },
  { id: "decision", label: "Decision", heading: "Decisions", hint: "We use AdamW because SGD diverged." },
  { id: "fact", label: "Fact", heading: "Facts", hint: "Labels are in data/labels.csv, column y." },
  { id: "lesson", label: "Lesson", heading: "Lessons", hint: "Batch size 64 does not fit on this GPU." },
];

function MemoryForm({ project, entry, onDone }: { project: Project; entry?: Memory; onDone: () => void }) {
  const [kind, setKind] = useState<MemoryKind>(entry?.kind ?? "fact");
  const [text, setText] = useState(entry?.text ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    try { await api.saveMemory(project.id, kind, text, entry?.id); onDone(); }
    catch (e) { setError(errText(e)); setBusy(false); }
  };
  return (
    <form className="space-y-2 rounded-lg bg-surface-2 p-3" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <Segmented label="Kind" value={kind} onChange={setKind} size="sm" items={KINDS.map((k) => ({ id: k.id, label: k.label }))} />
      <Textarea
        autoFocus rows={3} maxLength={400} value={text} onChange={(e) => setText(e.target.value)} aria-label="What to remember"
        placeholder={KINDS.find((k) => k.id === kind)?.hint}
        onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); onDone(); } if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void save(); } }}
      />
      <ErrorNote error={error} />
      <div className="flex justify-end gap-1">
        <Button size="sm" variant="ghost" type="button" onClick={onDone}>Cancel</Button>
        <Button size="sm" variant="primary" type="submit" loading={busy} disabled={!text.trim()}>{entry ? "Save" : "Remember"}</Button>
      </div>
    </form>
  );
}

function MemoryPage({ project }: { project: Project }) {
  const { value, error } = useMemory(project.id);
  const [form, setForm] = useState<string | null>(null);
  const [gone, setGone] = useState<Memory | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const now = useNow(true, 60_000);
  const act = async (f: () => Promise<unknown>) => { try { await f(); setFailed(null); } catch (e) { setFailed(errText(e)); } };
  return (
    <div className={PAGE}>
      <p className={LEAD}>Agents save what a later chat needs and could not find in the files. Every chat of this project starts with it. Change or delete anything that is wrong.</p>
      {form === "new"
        ? <MemoryForm project={project} onDone={() => setForm(null)} />
        : <Button size="sm" variant="secondary" onClick={() => setForm("new")}><Plus className="size-3.5" />Add something to remember</Button>}
      <div className="space-y-2 pt-2"><ErrorNote error={error ?? failed} /></div>
      {gone && (
        <div role="status" className="flex items-center gap-2 pt-2 text-xs text-fg-muted">
          <span className="min-w-0 flex-1 truncate">Deleted: {gone.text}</span>
          <Button size="sm" variant="ghost" onClick={() => void act(async () => { await api.saveMemory(project.id, gone.kind, gone.text); setGone(null); })}>Undo</Button>
        </div>
      )}
      {!value && !error && <div className="space-y-2 pt-4"><Skeleton /><Skeleton className="h-3 w-3/4" /></div>}
      {value?.length === 0 && form !== "new" && <EmptyState compact title="Nothing remembered yet">Tell the agent "remember that …", or add it here.</EmptyState>}
      {KINDS.map((k) => {
        const list = (value ?? []).filter((m) => m.kind === k.id).sort((a, b) => b.updatedAt - a.updatedAt);
        return !!list.length && (
          <section key={k.id} className="pt-5">
            <h3 className="pb-1 text-xs font-medium text-fg-subtle">{k.heading}</h3>
            <ul className="space-y-1">
              {list.map((m) => form === m.id ? <li key={m.id}><MemoryForm project={project} entry={m} onDone={() => setForm(null)} /></li> : (
                <li key={m.id} className="group -mx-2 flex items-start gap-1 rounded-lg px-2 py-1.5 hover:bg-surface-2">
                  <div className="min-w-0 flex-1">
                    <p className="text-[13px] leading-5 text-fg [overflow-wrap:anywhere]">{m.text}</p>
                    <p className="flex items-center gap-1 text-[11px] text-fg-subtle">
                      {m.chatId
                        ? <button type="button" className="rounded hover:text-fg hover:underline" onClick={() => void openChatAnywhere(m.chatId!)}>Learned in a chat</button>
                        : <span>{m.experimentId ? "From an experiment" : "Written by you"}</span>}
                      <span aria-hidden>·</span><RelTime ms={m.updatedAt} now={now} />
                    </p>
                  </div>
                  <IconButton size="sm" label="Edit" className={REVEAL} onClick={() => setForm(m.id)}><Pencil /></IconButton>
                  <IconButton size="sm" label="Delete" tone="danger" tipAlign="end" className={REVEAL} onClick={() => void act(async () => { await api.deleteMemory(project.id, m.id); setGone(m); })}><Trash2 /></IconButton>
                </li>
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

// ---------- context ----------

function ContextPage({ project }: { project: Project }) {
  const chatId = useApp((s) => s.chatId);
  const agent = useLive((s) => (chatId ? s.chats[chatId]?.agent : undefined));
  if (!chatId) return <div className={PAGE}><EmptyState compact title="No chat open">Open a chat to see what its agent has in view.</EmptyState></div>;
  if (agent && !isBuiltinAgent(agent)) {
    return (
      <div className={PAGE}>
        <EmptyState compact title={`${agentLabel(agent)} keeps its own context`}>
          Labmoss cannot see or summarize what this agent has in view. It still gets your instructions and the project's memory at the start.
        </EmptyState>
      </div>
    );
  }
  return <div className={PAGE}><ContextPanel key={chatId} chatId={chatId} project={project} /></div>;
}

// ---------- one file's changes ----------

function DiffPage({ project, path }: { project: Project; path: string }) {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    api.gitDiff(project.id, path).then((t) => { if (alive) setText(t); }, (e) => { if (alive) setError(errText(e)); });
    return () => { alive = false; };
  }, [project.id, path]);
  const rows = useMemo(() => (text == null ? null : parseUnified(text)), [text]);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-9 shrink-0 items-center gap-2 px-4 pb-2 text-xs text-fg-subtle">
        <span className="min-w-0 flex-1 truncate">Changes since the last commit</span>
        <Button size="sm" variant="ghost" onClick={() => useApp.getState().openFile(path)}>Open the file</Button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {error && <div className="px-4"><ErrorNote error={error} /></div>}
        {!rows && !error && <div className="space-y-2 px-4"><Skeleton /><Skeleton className="h-3 w-2/3" /></div>}
        {rows && (rows.length ? <ChangesView rows={rows} /> : <EmptyState compact title="No lines to show">The file is binary, or only its name or mode changed.</EmptyState>)}
      </div>
    </div>
  );
}

// ---------- a sub-agent ----------

function AgentPage({ id }: { id: string }) {
  const a = useChats((s) => s.work?.subAgents.find((x) => x.id === id));
  const now = useNow(!!a?.running);
  const end = useRef<HTMLDivElement>(null);
  const steps = a?.running ? a.output.split("\n").filter(Boolean) : [];
  useEffect(() => { end.current?.scrollIntoView({ block: "nearest" }); }, [steps.length]);
  if (!a) return <div className={PAGE}><EmptyState compact title="This sub-agent is not in the open chat" /></div>;
  const took = a.startedAt ? (a.endedAt ?? (a.running ? now : a.startedAt)) - a.startedAt : 0;
  return (
    <div className={PAGE}>
      <div className="flex items-center gap-2 pb-1">
        <LeadDot tone={a.running ? "live" : a.failed ? "bad" : "good"} pulse={a.running} />
        <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-fg">{a.agent.replace(/^./, (c) => c.toUpperCase())}</span>
        <span className="tabular text-xs text-fg-subtle">{a.running ? "Working" : a.failed ? "Failed" : "Done"}{took >= 1000 ? ` · ${a.running ? formatClock(took) : shortTime(took)}` : ""}</span>
      </div>
      <h3 className="pb-1 pt-3 text-xs font-medium text-fg-subtle">Its task</h3>
      <p className="whitespace-pre-wrap text-[13px] leading-5 text-fg">{a.task}</p>
      <h3 className="pb-1 pt-5 text-xs font-medium text-fg-subtle">{a.running ? "Steps so far" : a.failed ? "What went wrong" : "Its answer"}</h3>
      {a.running
        ? steps.length
          ? <ol className="space-y-0.5 font-mono text-xs leading-5 text-fg-muted">{steps.map((s, i) => <li key={i} className="truncate" title={s}>{s}</li>)}</ol>
          : <p className="text-xs text-fg-subtle">Reading the task.</p>
        : a.failed ? <ErrorNote error={a.output || "No details."} />
          : a.output ? <div className="text-[13px]"><Markdown text={a.output} /></div> : <p className="text-xs text-fg-subtle">No answer.</p>}
      <div ref={end} />
    </div>
  );
}

// ---------- finished runs ----------

const TONE: Partial<Record<RunStatus, StatusTone>> = { succeeded: "good", diverged: "bad", failed: "bad", lost: "bad" };

function FinishedPage({ project }: { project: Project }) {
  const { value, error } = useProjectRuns(project.id);
  const [failedOnly, setFailedOnly] = useState(false);
  const now = useNow(true, 60_000);
  const runs = (value ?? []).filter((r) => isTerminalRun(r.status));
  const bad = runs.filter((r) => TONE[r.status] === "bad");
  const shown = (failedOnly ? bad : runs).slice(0, 100);
  return (
    <div className={cn(PAGE, "px-2")}>
      <div className="px-2 pb-2">
        <ErrorNote error={error} />
        {bad.length > 0 && (
          <Segmented
            label="Which runs" value={failedOnly ? "failed" : "all"} onChange={(v) => setFailedOnly(v === "failed")}
            size="sm" items={[{ id: "all", label: `All ${runs.length}` }, { id: "failed", label: `Failed ${bad.length}` }]}
          />
        )}
      </div>
      {!value && !error && <div className="space-y-2 px-2"><Skeleton /><Skeleton className="h-3 w-3/4" /></div>}
      {value && !runs.length && <EmptyState compact title="No finished runs yet" />}
      <ul className="space-y-px">
        {shown.map((r) => {
          const m = headlineMetric(r.metrics);
          const took = r.startedAt && r.endedAt ? shortTime(r.endedAt - r.startedAt) : null;
          return (
            <li key={r.id}>
              <button type="button" className={ROW} onClick={() => openRunAnywhere(r)} title={r.command}>
                <LeadDot tone={TONE[r.status] ?? "neutral"} />
                <span className="min-w-0 flex-1">
                  <span className={LINE}><span className="min-w-0 flex-1 truncate text-[13px] text-fg">{runName(r)}</span><RelTime ms={r.endedAt ?? r.createdAt} now={now} /></span>
                  <span className="block truncate text-xs text-fg-subtle">
                    {[RUN_STATUS_TEXT[r.status], took, BACKEND_LABEL[r.backend], m ? `${m[0]} ${fmtMetric(m[1])}` : null].filter(Boolean).join(" · ")}
                  </span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
