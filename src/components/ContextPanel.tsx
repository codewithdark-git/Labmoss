// What the agent has in view: how full the model's window is and with what, the files it holds, the
// summary of older messages, and what it is told about the code at the start of every turn.
import { useCallback, useEffect, useState } from "react";
import { ChevronRight, FileText, RefreshCw } from "lucide-react";
import { api, errText, events, type Checkpoint, type ContextMap, type ContextUse, type Project } from "../lib/api";
import { useApp, type PanelPage } from "../lib/store";
import { useChatStatus, isBusy } from "../lib/status";
import { Markdown } from "./MessageView";
import { Row } from "./PanelRow";
import { Button, Collapse, ErrorNote, IconButton, Skeleton, cn, useDisclosure, FOCUS_RING } from "./ui";

/** 950 → "950", 42,300 → "42k", 1,250,000 → "1.3M". */
export function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 999_500) return `${n < 9950 ? (n / 1000).toFixed(1) : Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

type PartKey = keyof ContextUse["parts"];
/** Related kinds share a hue: what Labmoss sets, what is known about the project, the conversation. */
const PARTS: { key: PartKey; label: string; bar: string; page?: PanelPage }[] = [
  { key: "chat", label: "Conversation", bar: "bg-good" },
  { key: "results", label: "Files read and command output", bar: "bg-good/55" },
  { key: "summary", label: "Summary of older messages", bar: "bg-good/30" },
  { key: "map", label: "Project map and code outline", bar: "bg-accent" },
  { key: "memory", label: "Memory, results and earlier runs", bar: "bg-accent/70", page: { kind: "memory" } },
  { key: "instructions", label: "Your instructions, AGENTS.md, NOTES.md", bar: "bg-accent/45", page: { kind: "instructions" } },
  { key: "sources", label: "Saved papers and datasets", bar: "bg-accent/25" },
  { key: "skills", label: "Skills and sub-agents", bar: "bg-fg-subtle/70" },
  { key: "tools", label: "Tool descriptions", bar: "bg-fg-subtle/50" },
  { key: "rules", label: "Labmoss's own rules", bar: "bg-fg-subtle/30" },
];

/** The window as one bar; what is empty stays empty. */
export function ContextBar({ u }: { u: ContextUse }) {
  return (
    <div className="flex h-1.5 w-full gap-px overflow-hidden rounded-full bg-surface-3" role="img" aria-label={`${formatTokens(u.used)} of ${formatTokens(u.window)} tokens used`}>
      {PARTS.map((p) => u.parts[p.key] > 0 && (
        <span key={p.key} title={`${p.label}: ${formatTokens(u.parts[p.key])}`} className={cn("h-full min-w-px", p.bar)} style={{ width: `${(u.parts[p.key] / Math.max(1, u.window)) * 100}%` }} />
      ))}
    </div>
  );
}

const H3 = "pb-1 pt-6 text-xs font-medium text-fg-subtle";

function Usage({ u }: { u: ContextUse }) {
  const openPage = useApp((s) => s.openPage);
  return (
    <div>
      <div className="flex items-baseline gap-2 pb-2">
        <span className="font-display text-xl font-medium text-fg">{Math.round((u.used / Math.max(1, u.window)) * 100)}%</span>
        <span className="tabular text-xs text-fg-muted">{u.exact ? "" : "about "}{formatTokens(u.used)} of {formatTokens(u.window)} tokens</span>
      </div>
      <ContextBar u={u} />
      <ul className="pt-2">
        {PARTS.filter((p) => u.parts[p.key] > 0).map((p) => {
          const body = (
            <>
              <span aria-hidden className={cn("size-2 shrink-0 rounded-sm", p.bar)} />
              <span className="min-w-0 flex-1 truncate">{p.label}</span>
              <span className="tabular text-fg-subtle">{formatTokens(u.parts[p.key])}</span>
              {p.page ? <ChevronRight aria-hidden className="size-3 shrink-0 text-fg-subtle" /> : <span aria-hidden className="w-3 shrink-0" />}
            </>
          );
          const cls = "-mx-2 flex h-7 w-[calc(100%+1rem)] items-center gap-2 rounded-lg px-2 text-left text-xs text-fg-muted";
          return <li key={p.key}>{p.page ? <button type="button" className={cn(cls, "hover:bg-surface-2", FOCUS_RING)} onClick={() => openPage(p.page!)}>{body}</button> : <div className={cls}>{body}</div>}</li>;
        })}
      </ul>
      <p className="truncate pt-1 text-xs text-fg-subtle" title={u.model}>{u.model} · {formatTokens(u.reserved)} more is kept free for its answer</p>
    </div>
  );
}

function Files({ u }: { u: ContextUse }) {
  const openFile = useApp((s) => s.openFile);
  const [all, setAll] = useState(false);
  if (!u.files.length) return null;
  const sorted = [...u.files].sort((a, b) => Number(a.dropped) - Number(b.dropped));
  return (
    <section>
      <h3 className={H3}>Files it has read</h3>
      <div className="-mx-2">
        {sorted.slice(0, all ? undefined : 8).map((f) => (
          <Row
            key={f.path} icon={<FileText />} title={f.path} onClick={() => openFile(f.path)}
            label={<span className={f.dropped ? "text-fg-subtle" : undefined}>{f.path}</span>}
            right={f.dropped ? "cleared, reads again if needed" : "in view"}
          />
        ))}
        {sorted.length > 8 && <Button size="sm" variant="ghost" onClick={() => setAll((v) => !v)}>{all ? "Show fewer" : `Show ${sorted.length - 8} more`}</Button>}
      </div>
    </section>
  );
}

/** Older messages that were replaced by a summary, and the button that does it now. */
function Earlier({ chatId }: { chatId: string }) {
  const [c, setC] = useState<Checkpoint | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const working = isBusy(useChatStatus(chatId)?.state);
  const d = useDisclosure();
  const load = useCallback(() => { api.chatCheckpoint(chatId).then(setC, () => { /* shown at the next summary */ }); }, [chatId]);
  useEffect(() => {
    load();
    const un = events.onCheckpoint((id) => { if (id === chatId) load(); });
    return () => { un.then((f) => f()).catch(() => { /* already gone */ }); };
  }, [chatId, load]);
  const compact = async () => {
    setBusy(true);
    setError(null);
    try { setC(await api.compactChat(chatId)); } catch (e) { setError(errText(e)); } finally { setBusy(false); }
  };
  return (
    <section>
      <h3 className={H3}>Older messages</h3>
      <p className="text-xs leading-relaxed text-fg-muted">
        {c
          ? `The first ${c.messages} messages are now a summary: ${formatTokens(c.before)} tokens became ${formatTokens(c.after)}. You still see the whole chat; the agent works from the summary and the messages after it.`
          : "All of this chat is still in view. When it gets long, Labmoss summarizes the oldest part: your goal, what you corrected, decisions, results and what failed."}
      </p>
      <div className="flex items-center gap-1 pt-1">
        {c && (
          <Button size="sm" variant="ghost" aria-expanded={d.open} onClick={d.toggle}>{d.open ? "Hide the summary" : "Read the summary"}</Button>
        )}
        <Button size="sm" variant="ghost" loading={busy} disabled={working} title={working ? "Wait until the agent is done" : undefined} onClick={() => void compact()}>
          {busy ? "Summarizing" : "Summarize now"}
        </Button>
      </div>
      <ErrorNote error={error} />
      {c && <Collapse open={d.open} mounted={d.mounted}><div className="mt-1 rounded-lg bg-surface-2 px-3 py-2 text-[13px]"><Markdown text={c.text} /></div></Collapse>}
    </section>
  );
}

function CodeBase({ projectId }: { projectId: string }) {
  const d = useDisclosure();
  const [map, setMap] = useState<ContextMap | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try { setMap(await api.projectContext(projectId)); }
    catch (e) { setError(errText(e)); }
    finally { setLoading(false); }
  }, [projectId]);
  useEffect(() => { void load(); }, [load]);
  const n = (k: number, one: string) => `${k.toLocaleString()} ${one}${k === 1 ? "" : "s"}`;
  const facts = map ? [
    `the folder tree (${n(map.files, "file")})`,
    map.outlined ? `the classes and functions of ${n(map.outlined, "Python file")}` : null,
    map.readme ? `the start of ${map.readme}` : null,
    map.configs.length ? map.configs.join(", ") : null,
    map.pdfs.length ? n(map.pdfs.length, "PDF") : null,
  ].filter(Boolean) : [];
  return (
    <section>
      <div className="flex items-end">
        <h3 className={cn(H3, "flex-1")}>What it knows about the code</h3>
        <IconButton size="sm" label="Read the folder again" tipAlign="end" onClick={() => void load()} disabled={loading} aria-busy={loading}><RefreshCw className={cn(loading && "animate-spin")} /></IconButton>
      </div>
      <ErrorNote error={error} />
      {!map && loading && <Skeleton className="h-8 w-full rounded-lg" />}
      {map && (
        <>
          <p className="text-xs leading-relaxed text-fg-muted">
            {map.files ? <>Every turn starts with a fresh reading of the project: {facts.join(", ")}.{map.truncated ? " Large folders are shortened." : ""} It opens the files it needs from there.</> : "The project folder is empty."}
          </p>
          <Button size="sm" variant="ghost" className="mt-1" aria-expanded={d.open} onClick={d.toggle}>{d.open ? "Hide it" : "See exactly what it is told"}</Button>
          <Collapse open={d.open} mounted={d.mounted}>
            <pre className="mt-1 max-h-96 overflow-auto whitespace-pre-wrap rounded-lg bg-surface-2 px-3 py-2 font-mono text-[11px] leading-relaxed text-fg-muted">{map.text.trim()}</pre>
          </Collapse>
        </>
      )}
    </section>
  );
}

/** The last reading for a chat, kept current while its agent works. */
export function useContextUse(chatId: string): ContextUse | null {
  const [use, setUse] = useState<ContextUse | null>(null);
  useEffect(() => {
    let alive = true;
    setUse(null);
    api.chatContext(chatId).then((u) => { if (alive) setUse((now) => now ?? u); }, () => { /* the next step reports again */ });
    const un = events.onChatContext((u) => { if (alive && u.chatId === chatId) setUse(u); });
    return () => { alive = false; un.then((f) => f()).catch(() => { /* already gone */ }); };
  }, [chatId]);
  return use;
}

export default function ContextPanel({ chatId, project }: { chatId: string; project: Project }) {
  const use = useContextUse(chatId);
  return (
    <>
      {use
        ? <Usage u={use} />
        : <p className="text-xs leading-relaxed text-fg-muted">After the agent's first step in this chat, you see here how full the model's window is and with what.</p>}
      {use && <Files u={use} />}
      <Earlier chatId={chatId} />
      <CodeBase key={project.id} projectId={project.id} />
    </>
  );
}
