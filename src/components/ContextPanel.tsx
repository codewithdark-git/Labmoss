// "Context" in the right panel: how full the model's window is and what fills it, then what the agent
// is told about the project folder at the start of every turn.
import { useEffect, useState } from "react";
import { ChevronRight, RefreshCw } from "lucide-react";
import { api, errText, events, type ContextMap, type ContextUse } from "../lib/api";
import { Collapse, ErrorNote, IconButton, Meter, Skeleton, cn, useDisclosure, FOCUS_RING } from "./ui";

/** 950 → "950", 42,300 → "42k", 1,250,000 → "1.3M". */
export function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 999_500) return `${n < 9950 ? (n / 1000).toFixed(1) : Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

const PARTS: { key: keyof ContextUse["parts"]; label: string; bar: string }[] = [
  { key: "instructions", label: "Instructions and project notes", bar: "bg-accent" },
  { key: "tools", label: "Tool descriptions", bar: "bg-accent/60" },
  { key: "chat", label: "Conversation", bar: "bg-good" },
  { key: "results", label: "Files and tool results", bar: "bg-warn" },
];

function Usage({ u }: { u: ContextUse }) {
  const pct = u.window > 0 ? (u.used / u.window) * 100 : null;
  return (
    <div className="space-y-2">
      <Meter
        label={u.exact ? "Used" : "Used, about"}
        value={`${formatTokens(u.used)} of ${formatTokens(u.window)}`}
        detail={pct == null ? undefined : `${Math.round(pct)}%`}
        pct={pct}
      />
      <ul className="space-y-0.5">
        {PARTS.map((p) => (
          <li key={p.key} className="flex items-center gap-2 text-[11px] leading-4 text-fg-subtle">
            <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", p.bar)} />
            <span className="min-w-0 flex-1 truncate">{p.label}</span>
            <span className="tabular">{formatTokens(u.parts[p.key])}</span>
          </li>
        ))}
      </ul>
      <p className="truncate text-[11px] leading-4 text-fg-subtle" title={u.model}>
        {u.model} · {formatTokens(u.reserved)} kept free for the answer
      </p>
      {pct != null && pct >= 75 && (
        <p className="text-xs text-fg-muted">Older tool results are shortened when the window fills up. For a new topic, a new chat gives better answers.</p>
      )}
    </div>
  );
}

function ProjectMap({ projectId }: { projectId: string }) {
  const d = useDisclosure();
  const [map, setMap] = useState<ContextMap | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = async () => {
    setLoading(true);
    setError(null);
    try { setMap(await api.projectContext(projectId)); }
    catch (e) { setError(errText(e)); }
    finally { setLoading(false); }
  };
  const facts = map ? [
    `${map.files} file${map.files === 1 ? "" : "s"}`,
    map.readme,
    ...map.configs,
    map.pdfs.length ? `${map.pdfs.length} PDF${map.pdfs.length === 1 ? "" : "s"}` : null,
  ].filter(Boolean).join(" · ") : "";
  return (
    <div>
      <div className="flex h-7 items-center gap-1">
        <button
          type="button"
          aria-expanded={d.open}
          onClick={() => { if (!d.open) void load(); d.toggle(); }}
          className={cn("flex min-w-0 flex-1 items-center gap-1 rounded text-left text-xs text-fg-muted hover:text-fg", FOCUS_RING)}
        >
          <ChevronRight aria-hidden className={cn("size-3.5 shrink-0 transition-transform", d.open && "rotate-90")} />
          What the agent knows about the project
        </button>
        {d.open && (
          <IconButton label="Refresh" tipAlign="end" onClick={() => void load()} disabled={loading} aria-busy={loading} className="disabled:opacity-100">
            <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
          </IconButton>
        )}
      </div>
      <Collapse open={d.open} mounted={d.mounted}>
        <ErrorNote error={error} />
        {!map && loading && <Skeleton className="h-28 w-full rounded-lg" />}
        {map && (
          <>
            <p className="text-[11px] leading-4 text-fg-subtle">{facts}{map.truncated ? " · shortened" : ""}</p>
            <pre className="mt-1.5 max-h-72 overflow-auto whitespace-pre-wrap rounded-lg bg-chrome px-3 py-2 font-mono text-[11px] leading-relaxed text-fg-muted">
              {map.text.trim()}
            </pre>
          </>
        )}
      </Collapse>
    </div>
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

export default function ContextPanel({ chatId, projectId }: { chatId: string; projectId: string }) {
  const use = useContextUse(chatId);
  return (
    <div className="space-y-2 px-2 pt-1">
      {use ? <Usage u={use} /> : <p className="text-xs text-fg-subtle">Shown after the agent's next step.</p>}
      <ProjectMap key={projectId} projectId={projectId} />
    </div>
  );
}
