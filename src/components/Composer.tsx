// Bottom of the chat: a quiet status line, the approval card (when a tool call waits for the user),
// the AutoResearch strip, and the message box with attachment chips and a toolbar with attach, the
// model picker, effort + AutoResearch, the permission picker, project context and Send / Stop.
import { useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent, type KeyboardEvent } from "react";
import { ArrowUp, Bot, Cloud, FileText, ImageIcon, Loader2, Paperclip, Play, Plus, Square, X } from "lucide-react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import {
  api, errText, isBuiltinAgent, type Chat, type ChatState, type ChatStatus, type Effort, type PermissionMode, type Project, type Provider, type ResearchOverview,
} from "../lib/api";
import EffortPicker from "./EffortPicker";
import { Button, Dot, IconButton, Kbd, Status, Tooltip, cn, FOCUS_RING } from "./ui";
import ApprovalBar, { type ToolPart } from "./ApprovalBar";
import ModelPicker from "./ModelPicker";
import { fmtMetric } from "./MetricChart";
import AgentPicker from "./AgentPicker";
import { MentionChip, SlashMenu, useSlashMenu } from "./SlashMenu";
import PermissionPicker, { normalizePermission } from "./PermissionPicker";
import { useApp } from "../lib/store";
import { withMentions, type Mention } from "../lib/mentions";
import { LOCAL_AGENTS_ENABLED } from "../lib/features";
import { agentLabel, backendLabel } from "../lib/labels";

/** Attachments are listed at the end of the message so the agent (and the transcript) see them. */
export const ATTACH_PREFIX = "Attached files: ";
export function withAttachments(text: string, paths: string[]): string {
  return paths.length ? `${text}\n\n${ATTACH_PREFIX}${paths.map((p) => `\`${p}\``).join(", ")}` : text;
}
/** Split a user message into its text and attachment paths. */
export function splitAttachments(text: string): { text: string; paths: string[] } {
  const i = text.lastIndexOf(`\n\n${ATTACH_PREFIX}`);
  if (i < 0) return { text, paths: [] };
  const paths = Array.from(text.slice(i + 2 + ATTACH_PREFIX.length).matchAll(/`([^`]+)`/g), (m) => m[1]);
  return paths.length ? { text: text.slice(0, i), paths } : { text, paths: [] };
}

const isImage = (p: string) => /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(p);

function readAsBase64(f: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ""));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(f);
  });
}

export function AttachmentChip({ path, onRemove }: { path: string; onRemove?: () => void }) {
  const Icon = isImage(path) ? ImageIcon : FileText;
  const name = path.split("/").pop() ?? path;
  return (
    <span className={cn("inline-flex h-7 max-w-[240px] items-center gap-0.5 rounded-md bg-surface-2 text-xs text-fg-muted", onRemove ? "pl-2 pr-0.5" : "px-2")}>
      <button
        type="button"
        className="flex min-w-0 items-center gap-1.5 transition-colors duration-150 hover:text-fg focus:outline-none focus-visible:underline"
        title={`Open ${path}`}
        onClick={() => useApp.getState().openFile(path)}
      >
        <Icon className="size-3.5 shrink-0 text-fg-subtle" />
        <span className="truncate">{name}</span>
      </button>
      {onRemove && (
        <IconButton
          label={`Remove ${name}`}
          tip="Remove"
          size="sm"
          onClick={onRemove}
          className="text-fg-subtle hover:bg-surface-3"
        >
          <X />
        </IconButton>
      )}
    </span>
  );
}

const STATE_LABEL: Partial<Record<ChatState, string>> = {
  waiting_approval: "Needs approval", waiting_run: "Waiting for run",
};

/**
 * States the transcript cannot show, as one quiet line above the box. Thinking and working are shown
 * once, in the transcript (the running step or the trailing dots), so they are not repeated here.
 * An error shows only with the backend's message; the turn error itself renders inline.
 */
function StatusLine({ status }: { status?: ChatStatus }) {
  const state = status?.state;
  const msg = status?.message?.trim() ?? "";
  const label = state === "error" ? msg : state ? STATE_LABEL[state] : undefined;
  if (!state || !label) return null;
  const title = msg && msg !== label ? `${label}: ${msg}` : label;
  return (
    <span role="status" className="inline-flex min-w-0 animate-lf-fade">
      {state === "error"
        ? <Status tone="bad" detail={msg} title={msg}>Error</Status>
        : <Status tone={state === "waiting_approval" ? "warn" : "neutral"} title={title}>{label}</Status>}
    </span>
  );
}

export default function Composer({
  chat, project, providers, defaultProviderId, providersLoading, running, status, pending, draft, setDraft,
  onSend, onStop, onChatChange, onError, unread = [], centered = false,
}: {
  chat: Chat; project: Project | null; providers: Provider[];
  /** The app-wide default provider (setting "builtin.providerId"), used when the chat names none. */
  defaultProviderId?: string | null; providersLoading?: boolean;
  running: boolean; status?: ChatStatus; pending: ToolPart[];
  draft: string; setDraft: (s: string) => void;
  /** While the agent works, this leaves the message for its next step. */
  onSend: (text: string) => Promise<boolean>; onStop: () => void;
  /** Messages the working agent has not read yet. */
  unread?: { id: string; text: string }[];
  /** Called with the saved chat after the model or permission changed. */
  onChatChange: (c: Chat) => void;
  onError: (msg: string | null) => void;
  /** Empty chat: the box sits under the greeting instead of docked at the bottom. */
  centered?: boolean;
}) {
  const ta = useRef<HTMLTextAreaElement>(null);
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [saving, setSaving] = useState(false);
  const approvalPending = pending.length > 0;
  const builtin = isBuiltinAgent(chat.agent);
  // Local agents with a real effort setting (Claude Code --effort, Codex reasoning effort, Pi --thinking).
  const effortAgent = builtin || chat.agent === "claude" || chat.agent === "codex" || chat.agent === "pi";
  const planMode = builtin && normalizePermission(chat.permissionMode) === "plan";
  const autoresearch = builtin && !planMode && (!!chat.autoresearch || chat.permissionMode === "autoresearch");
  const [attachments, setAttachments] = useState<string[]>([]);
  const [attaching, setAttaching] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [picked, setPicked] = useState<Mention[]>([]);
  useEffect(() => { setAttachments([]); setPicked([]); }, [chat.id]);
  const slash = useSlashMenu({ projectId: chat.projectId, draft, setDraft, box: ta, picked, setPicked, enabled: true, agents: builtin });
  const compose = (t: string) => withAttachments(withMentions(t, picked), attachments);

  const addPaths = async (paths: string[]) => {
    if (!paths.length) return;
    setAttaching(true);
    onError(null);
    try {
      const added = await api.importFiles(chat.projectId, paths);
      setAttachments((a) => Array.from(new Set([...a, ...added])));
    } catch (e) {
      onError(`Could not attach: ${errText(e)}`);
    } finally {
      setAttaching(false);
    }
  };
  const pickFiles = async () => {
    const picked = await openDialog({ multiple: true, title: "Attach files to the message (copied into inputs/)" }).catch(() => null);
    const list = Array.isArray(picked) ? picked : picked ? [picked] : [];
    await addPaths(list.map(String));
  };
  // Files dropped on the window come from Tauri with their paths.
  useEffect(() => {
    let un: (() => void) | undefined;
    getCurrentWebview().onDragDropEvent((e) => {
      if (e.payload.type === "enter" || e.payload.type === "over") setDragging(true);
      else if (e.payload.type === "leave") setDragging(false);
      else if (e.payload.type === "drop") { setDragging(false); void addPaths(e.payload.paths); }
    }).then((f) => { un = f; }).catch(() => { /* not in Tauri */ });
    return () => un?.();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chat.id]);
  // Pasted images (screenshots) have no path: save their bytes.
  const onPaste = async (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(e.clipboardData.files);
    if (!files.length) return;
    e.preventDefault();
    setAttaching(true);
    try {
      for (const f of files) {
        const name = f.name && f.name !== "image.png" ? f.name : `pasted-${new Date().toISOString().replace(/[:.]/g, "-")}.png`;
        const rel = await api.saveAttachment(chat.projectId, name, await readAsBase64(f));
        setAttachments((a) => [...a, rel]);
      }
    } catch (err) {
      onError(`Could not attach the pasted file: ${errText(err)}`);
    } finally {
      setAttaching(false);
    }
  };
  const remoteEnv = project && project.defaultBackend !== "local" ? project.defaultBackend : null;
  // Live research state for the AutoResearch banner. The agent sets the goal and records
  // experiments during a turn, so re-read it whenever a turn ends or the run state changes.
  const [overview, setOverview] = useState<ResearchOverview | null>(null);
  useEffect(() => {
    if (!autoresearch) return;
    let alive = true;
    api.researchOverview(chat.projectId).then((o) => alive && setOverview(o)).catch(() => {});
    return () => { alive = false; };
  }, [autoresearch, chat.projectId, running, status?.state]);
  const goal = overview?.goal ?? project?.settings.goal ?? null;
  const mine = overview?.experiments.filter((e) => e.chatId === chat.id) ?? [];
  const best = overview?.experiments.find((e) => e.id === overview.bestId);
  const runsLine = `${mine.length} of ${goal?.maxRuns ?? 20} runs used in this chat`;

  useLayoutEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 240) + "px";
  }, [draft]);

  useEffect(() => { ta.current?.focus(); }, [chat.id]);
  useEffect(() => { if (!running) setStopping(false); }, [running]);

  const send = async () => {
    const t = draft.trim() || (attachments.length ? "Please look at the attached files." : picked.length ? "Do what this is for in this project." : "");
    if (!t || sending || attaching) return;
    setSending(true);
    const ok = await onSend(compose(t));
    setSending(false);
    if (ok) { setDraft(""); setAttachments([]); setPicked([]); }
    ta.current?.focus();
  };

  // AutoResearch's Start uses the normal send path, so attachments go along and the guards apply.
  const startAr = async () => {
    if (running || sending || attaching) return;
    const t = draft.trim() || "Start AutoResearch: establish the baseline if needed, then keep improving the goal metric.";
    setSending(true);
    const ok = await onSend(compose(t));
    setSending(false);
    if (ok) { setDraft(""); setAttachments([]); setPicked([]); }
  };

  const stop = () => { setStopping(true); onStop(); };

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (slash.onKey(e)) return;
    if (e.key === "Backspace" && !draft && picked.length) { setPicked((p) => p.slice(0, -1)); return; }
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      // With an approval pending and nothing typed, let Enter reach the approval bar.
      if (approvalPending && !draft.trim()) return;
      e.preventDefault();
      send();
    } else if (e.key === "Escape" && running && !approvalPending) {
      e.preventDefault();
      stop();
    }
  };

  const save = async (patch: { agent?: Chat["agent"]; providerId?: string | null; model?: string | null; permissionMode?: string; effort?: Effort; autoresearch?: boolean }) => {
    setSaving(true);
    onError(null);
    try {
      const c = await api.saveChat({
        id: chat.id, projectId: chat.projectId, agent: chat.agent, title: chat.title,
        providerId: chat.providerId ?? null, model: chat.model ?? null, permissionMode: chat.permissionMode,
        effort: chat.effort, autoresearch: !!chat.autoresearch,
        ...patch,
      });
      onChatChange(c);
      return true;
    } catch (e) {
      onError(`Could not save the chat settings: ${errText(e)}`);
      return false;
    } finally {
      setSaving(false);
    }
  };

  // Only built-in chats change mode here (local agent chats show theirs read-only). The backend
  // re-reads the mode at the next tool call, so a request already waiting is approved here when
  // the user turns on YOLO ("everything runs without asking" includes the one on screen).
  const setPermission = async (m: PermissionMode) => {
    const waiting = pending.map((p) => p.id);
    const ok = await save({ permissionMode: m });
    if (!ok || m !== "yolo") return;
    for (const id of waiting) await api.approveTool(chat.id, id, true).catch(() => false);
  };

  const busyState = !!status && status.state !== "idle";
  const canSend = (!!draft.trim() || attachments.length > 0 || picked.length > 0) && !attaching;
  const placeholder = approvalPending ? "Allow or deny the request above"
    : running ? (builtin ? "Write to the agent while it works" : "Write the next message; it is sent when the agent finishes")
      : planMode ? "Describe the goal. The agent explores and proposes a plan without changing anything."
        : centered ? `Ask about ${project?.name ?? "this project"}, or type / for skills and agents`
          : "Reply to the agent";

  return (
    <div data-composer className={cn("@container px-8", centered ? "pb-6" : "pb-5")}>
      <div className="mx-auto max-w-[760px]">
        {!centered && (
          <div className="flex h-7 items-center gap-2 px-1 text-xs" aria-live="polite">
            {busyState && !approvalPending && <StatusLine status={status} />}
            {status?.state === "waiting_run" && !running && (
              <span className="truncate text-fg-subtle">The result is reported here when the run finishes. You can leave this chat.</span>
            )}
          </div>
        )}

        <ApprovalBar chatId={chat.id} pending={pending} project={project} />

        {/* Stays mounted for the whole AutoResearch session (only its text changes), so the
            composer does not jump when a turn starts or ends. */}
        {autoresearch && (
          <div className="mb-2 flex animate-lf-rise items-center gap-3 rounded-xl bg-surface px-4 py-3 shadow-sheet">
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 items-center gap-2 text-[13px]">
                <Dot tone={overview?.targetReached ? "good" : "live"} />
                <span className="shrink-0 font-medium text-fg">
                  {overview?.targetReached ? "AutoResearch reached the target" : "AutoResearch is on"}
                </span>
                {goal?.metric && best?.metric != null && (
                  <span className="tabular truncate text-xs text-fg-muted">
                    Best {goal.metric} <span className="font-mono text-fg">{fmtMetric(best.metric)}</span>
                    {goal.target != null && <> of <span className="font-mono">{fmtMetric(goal.target)}</span></>}
                  </span>
                )}
              </div>
              <div className="mt-0.5 pl-3.5 text-xs leading-snug text-fg-muted">
                {running
                  ? `The agent is working on the next step. ${runsLine}.`
                  : status?.state === "waiting_run"
                  ? `An experiment is running; the loop continues when it finishes. ${runsLine}.`
                  : overview?.targetReached
                    ? `${runsLine}. Raise the target on the Research page, or write a new direction to keep going.`
                    : goal?.metric
                      ? `The agent optimizes ${goal.metric} on its own (${runsLine}). Start it, or write a direction first.`
                      : "No research goal yet. The agent infers the metric from your code, or set one on the Research page."}
              </div>
            </div>
            {!running && !approvalPending && status?.state !== "waiting_run" && (
              <Button size="sm" variant="secondary" loading={sending} disabled={attaching} onClick={() => void startAr()}>
                {!sending && <Play className="size-3.5" />} {draft.trim() || attachments.length ? "Start with my note" : "Start"}
              </Button>
            )}
          </div>
        )}

        <div
          className={cn(
            "relative rounded-[20px] bg-raised shadow-composer transition-[box-shadow,outline-color] duration-150 focus-within:ring-1 focus-within:ring-border-strong",
            dragging ? "outline-2 outline-offset-[3px] outline-dashed outline-fg-subtle" : "outline-0 outline-transparent",
          )}
        >
          {dragging && (
            <div className="pointer-events-none absolute inset-0 z-10 flex animate-lf-fade items-center justify-center gap-2 rounded-[20px] bg-raised/95 text-[13px] text-fg-muted">
              <Paperclip className="size-4 text-fg-subtle" /> Drop files to attach to <span className="font-mono text-xs">inputs/</span>
            </div>
          )}
          <SlashMenu menu={slash} />
          {(attachments.length > 0 || picked.length > 0) && (
            <div className="flex flex-wrap gap-1.5 px-3 pt-3">
              {picked.map((m) => <MentionChip key={`${m.kind}:${m.name}`} m={m} onRemove={() => setPicked((p) => p.filter((x) => x !== m))} />)}
              {attachments.map((p) => <AttachmentChip key={p} path={p} onRemove={() => setAttachments((a) => a.filter((x) => x !== p))} />)}
            </div>
          )}
          {unread.length > 0 && (
            <ul className="space-y-1 px-4 pt-3 text-xs text-fg-muted" aria-label="Not read yet">
              {unread.map((u) => (
                <li key={u.id} className="flex gap-2">
                  <span className="min-w-0 flex-1 truncate" title={u.text}>{u.text}</span>
                  <span className="shrink-0 text-fg-subtle">{builtin ? "Read at the next step" : "Sent when it finishes"}</span>
                </li>
              ))}
            </ul>
          )}
          <textarea
            ref={ta}
            rows={1}
            value={draft}
            onChange={(e) => { setDraft(e.target.value); slash.track(); }}
            onSelect={slash.track}
            onKeyDown={onKey}
            aria-autocomplete="list"
            aria-expanded={slash.open}
            aria-controls={slash.open ? "lf-slash" : undefined}
            aria-activedescendant={slash.open && slash.shown.length ? `lf-slash-${slash.index}` : undefined}
            onPaste={onPaste}
            placeholder={placeholder}
            aria-label="Message"
            className={cn(
              "block max-h-60 w-full resize-none bg-transparent px-4 pb-1.5 pt-3.5 text-[15px] leading-relaxed text-fg placeholder:text-fg-subtle focus:outline-none",
              centered ? "min-h-[76px]" : "min-h-[52px]",
            )}
          />
          <div className="flex items-center gap-0.5 px-2.5 pb-2.5">
            <IconButton
              label="Attach files"
              tip={<>Attach files to <span className="font-mono">inputs/</span>. You can also drop or paste them.</>}
              tipAlign="start"
              onClick={() => void pickFiles()}
              disabled={attaching}
            >
              {attaching ? <Loader2 className="size-4 animate-spin" /> : <Plus className="size-4" />}
            </IconButton>
            {centered && LOCAL_AGENTS_ENABLED && (
              <AgentPicker
                value={chat.agent}
                disabled={running || saving}
                // Models belong to an agent: the new one starts with its own default.
                onChange={(agent) => void save({ agent, providerId: null, model: null })}
              />
            )}
            {builtin ? (
              <ModelPicker
                providers={providers}
                providerId={chat.providerId}
                defaultProviderId={defaultProviderId}
                model={chat.model}
                loading={providersLoading && providers.length === 0}
                disabled={running || saving}
                onChange={(providerId, model) => save({ providerId, model })}
              />
            ) : !centered && (
              <Tooltip content="This chat uses a local agent with its own model settings" className="min-w-0">
                <span className="inline-flex h-7 min-w-0 items-center gap-1.5 px-2 text-xs text-fg-muted">
                  <Bot className="size-3.5 shrink-0" /> <span className="truncate">{agentLabel(chat.agent)}</span>
                </span>
              </Tooltip>
            )}
            {effortAgent && (
              <EffortPicker
                chatId={chat.id}
                value={chat.effort}
                onChange={(effort) => save({ effort })}
                autoresearch={autoresearch}
                onAutoresearch={(on) => save({ autoresearch: on, ...(chat.permissionMode === "autoresearch" ? { permissionMode: "auto" } : {}) })}
                planMode={planMode}
                hideAutoresearch={!builtin}
              />
            )}
            <PermissionPicker
              chatId={chat.id}
              value={chat.permissionMode}
              onChange={setPermission}
              disabled={saving}
              builtin={builtin}
              pendingCount={pending.length}
            />
            {remoteEnv && (
              <Tooltip content={`This project runs on ${backendLabel(remoteEnv)}. Nothing runs on this PC.`} className="hidden @2xl:inline-flex">
                <span className="inline-flex h-7 items-center gap-1.5 px-2 text-xs text-fg-subtle">
                  <Cloud className="size-3.5" /> {backendLabel(remoteEnv)}
                </span>
              </Tooltip>
            )}
            <div className="min-w-2 flex-1" />
            {running && canSend && (
              <Tooltip content={builtin ? "The agent reads it before its next step" : "Sent when the agent finishes"} align="end">
                <button
                  type="button" onClick={send} disabled={sending} aria-label="Send to the working agent"
                  className={`mr-1 inline-flex size-8 shrink-0 items-center justify-center rounded-full bg-surface-3 text-fg hover:bg-surface-2 ${FOCUS_RING}`}
                >
                  {sending ? <Loader2 className="size-4 animate-spin" /> : <ArrowUp className="size-4" />}
                </button>
              </Tooltip>
            )}
            {running ? (
              // While an approval waits, Allow is the one ink button; Stop goes quiet.
              <Tooltip content="Stop" shortcut={approvalPending ? undefined : "Esc"} align="end">
                <button
                  type="button"
                  onClick={stop}
                  disabled={stopping}
                  aria-label="Stop"
                  className={cn(
                    `inline-flex size-8 shrink-0 items-center justify-center rounded-full transition-[background-color,color,opacity,transform] duration-150 active:scale-95 ${FOCUS_RING} focus-visible:ring-offset-2 focus-visible:ring-offset-raised disabled:pointer-events-none disabled:opacity-60`,
                    approvalPending ? "bg-surface-3 text-fg-muted hover:bg-surface-2 hover:text-fg" : "bg-fg text-bg hover:bg-fg/85",
                  )}
                >
                  {stopping ? <Loader2 className="size-3.5 animate-spin" /> : <Square className="size-3 fill-current" />}
                </button>
              </Tooltip>
            ) : (
              <Tooltip
                content={(
                  <span className="flex items-center gap-1.5">
                    Send <Kbd>Enter</Kbd>
                    <span className="pl-1 text-fg-subtle">New line</span>
                    <span className="flex gap-0.5"><Kbd>Shift</Kbd><Kbd>Enter</Kbd></span>
                  </span>
                )}
                align="end"
              >
                <button
                  type="button"
                  onClick={send}
                  disabled={!canSend || sending}
                  aria-label="Send"
                  className={cn(
                    `inline-flex size-8 shrink-0 items-center justify-center rounded-full transition-[background-color,color,transform] duration-150 ${FOCUS_RING} focus-visible:ring-offset-2 focus-visible:ring-offset-raised`,
                    canSend ? "bg-fg text-bg hover:bg-fg/85 active:scale-95" : "cursor-default bg-surface-3 text-fg-subtle",
                  )}
                >
                  {sending ? <Loader2 className="size-4 animate-spin" /> : <ArrowUp className="size-4" />}
                </button>
              </Tooltip>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
