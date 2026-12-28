// Bottom of the chat: a quiet status line, the approval card (when a tool call waits for the user),
// the AutoResearch strip, and the message box (chatcn's rich editor: @ for project files, / for
// skills and agents as inline chips) with attachment chips and a toolbar with attach, the model
// picker, effort + AutoResearch, the permission picker, project context, dictation, the context
// meter and Send / Stop.
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { BookOpen, Bot, Cloud, FileText, ImageIcon, Loader2, Paperclip, Play, Plus, X } from "lucide-react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import type { Editor } from "@tiptap/react";
import {
  api, errText, isBuiltinAgent, type Chat, type ChatState, type ChatStatus, type Effort, type PermissionMode, type Project, type Provider, type ResearchOverview,
} from "../lib/api";
import EffortPicker from "./EffortPicker";
import { Button, Dot, IconButton, Kbd, Status, Tooltip, cn } from "./ui";
import ApprovalBar, { escapeTaken, type ToolPart } from "./ApprovalBar";
import { QueueButton, SendButton, StopButton } from "./chat/SendButtons";
import ModelPicker from "./ModelPicker";
import { fmtMetric } from "./MetricChart";
import AgentPicker from "./AgentPicker";
import PermissionPicker, { normalizePermission } from "./PermissionPicker";
import { useContextUse } from "./ContextPanel";
import { useApp } from "../lib/store";
import { withMentions, type Mention } from "../lib/mentions";
import { LOCAL_AGENTS_ENABLED } from "../lib/features";
import { agentLabel, backendLabel } from "../lib/labels";
import { useComposerBridge } from "../lib/composerBridge";
import { rememberPrompt } from "../lib/promptHistory";
import { PromptInputAttachments, type FileSource } from "@/components/ui/chatcn/prompt-input";
import { RichPromptInput, RichPromptInputEditor, type RichPromptInputHandle } from "@/components/ui/chatcn/rich-prompt-input";
import { DictationButton } from "@/components/ui/chatcn/dictation-button";
import { ContextMeter, type ContextSegment } from "@/components/ui/chatcn/context-meter";
import { useChatcnDictation } from "@/hooks/use-chatcn-dictation";
import type { MentionItem, RichPromptJSON, RichPromptValue, SlashCommand } from "@/lib/chatcn-rich-input";

/** Attachments are listed at the end of the message so the agent (and the transcript) see them. */
export const ATTACH_PREFIX = "Attached files: ";
/** How long Stop shows its spinner before it can be pressed again if the turn is still running. */
const STOP_RETRY_MS = 12_000;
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

/** Pasted text this long becomes a file in inputs/ instead of flooding the box. */
const PASTE_AS_FILE_AT = 4000;

/** Plain text as an editor document, one paragraph per line (no {{variables}}: Labmoss has no templates). */
function textDoc(text: string): RichPromptJSON {
  return {
    type: "doc",
    content: text.split("\n").map((line) => (line ? { type: "paragraph", content: [{ type: "text", text: line }] } : { type: "paragraph" })),
  };
}

/**
 * The message text from the editor document, with the / chips for skills and agents taken out: they
 * travel as the "Using:" line (lib/mentions.ts) the backend reads. File mentions become @path.
 */
function splitCommands(json: RichPromptJSON, kinds: Map<string, Mention["kind"]>): { text: string; used: Mention[] } {
  const used: Mention[] = [];
  const lines = (json.content ?? []).map((p) => {
    let line = "";
    let eat = false;
    for (const n of p.content ?? []) {
      const a = (n.attrs ?? {}) as Record<string, string>;
      if (n.type === "text") {
        const t = n.text ?? "";
        line += eat && t.startsWith(" ") ? t.slice(1) : t;
      } else if (n.type === "mention") {
        line += `@${a.value || a.label || ""}`;
      } else if (n.type === "variable") {
        line += `{{${a.name ?? ""}}}`;
      } else if (n.type === "command") {
        const kind = kinds.get(a.name ?? "");
        if (!kind) { line += `/${a.name ?? ""}`; eat = false; continue; }
        if (!used.some((u) => u.name === a.name && u.kind === kind)) used.push({ name: a.name, kind });
        eat = true;
        continue;
      }
      eat = false;
    }
    return line;
  });
  return { text: lines.join("\n").trim(), used };
}

/** Each chat's editor document (with its chips), so switching chats or pages keeps them. */
/** Per chat: the last message that failed to send, while the box still holds it, so a Retry from
 * the transcript that gets it through clears the box like a send from here (one per chat). */
const failedSends = new Map<string, { message: string; text: string }>();
/** Chats with a send under way, so switching away and back cannot send the same message twice. */
const sendsInFlight = new Set<string>();
const keptDocs = new Map<string, { text: string; json: RichPromptJSON }>();

/** Project files for the @ menu: the top level for a bare @, else a search. Latest query wins. */
function useFileMentions(projectId: string) {
  const seq = useRef(0);
  return useCallback(async (query: string): Promise<MentionItem[]> => {
    const mine = ++seq.current;
    // Typing fast: only the query the user stopped at goes to the backend.
    await new Promise((r) => setTimeout(r, query ? 120 : 0));
    if (mine !== seq.current) return [];
    const q = query.trim();
    const list = await (q ? api.findFiles(projectId, q) : api.listDir(projectId, "")).catch(() => []);
    return list
      .slice()
      .sort((a, b) => Number(a.ignored) - Number(b.ignored))
      .slice(0, 40)
      .map((f) => {
        const slash = f.path.lastIndexOf("/");
        return {
          id: `${f.dir ? "dir" : "file"}:${f.path}`,
          kind: f.dir ? "folder" : "file",
          label: f.name,
          detail: slash > 0 ? f.path.slice(0, slash) : undefined,
          value: f.path,
        } satisfies MentionItem;
      });
  }, [projectId]);
}

/** Enabled skills and (for Labmoss's own agent) agents, as / commands. Re-read on focus, at most every 10 s. */
function useSlashCommands(projectId: string, agents: boolean) {
  const [items, setItems] = useState<{ name: string; description: string; kind: Mention["kind"] }[]>([]);
  const readAt = useRef(0);
  const load = useCallback(() => {
    if (Date.now() - readAt.current < 10_000) return;
    readAt.current = Date.now();
    void Promise.all([api.listSkills(projectId).catch(() => []), agents ? api.listAgentDefs().catch(() => []) : []]).then(([skills, defs]) => {
      setItems([
        ...skills.filter((s) => s.enabled).map((s) => ({ name: s.name, description: s.description, kind: "skill" as const })),
        ...defs.map((a) => ({ name: a.name, description: a.description, kind: "agent" as const })),
      ]);
    });
  }, [projectId, agents]);
  useEffect(() => { readAt.current = 0; load(); }, [load]);
  // A skill and an agent with the same name: the first (the skill) wins, in the menu and in what is sent.
  const unique = useMemo(() => {
    const seen = new Set<string>();
    return items.filter((i) => !seen.has(i.name) && seen.add(i.name));
  }, [items]);
  const commands = useMemo<SlashCommand[]>(() => {
    return unique.map((i) => ({
      name: i.name,
      description: i.description,
      kind: i.kind === "skill" ? "skill" : "command",
      category: i.kind === "skill" ? "Skills" : "Agents",
      icon: i.kind === "skill" ? <BookOpen /> : <Bot />,
    }));
  }, [unique]);
  const kinds = useMemo(() => new Map(unique.map((i) => [i.name, i.kind] as const)), [unique]);
  return { commands, kinds, refresh: load };
}

const STATE_LABEL: Partial<Record<ChatState, string>> = {
  waiting_approval: "Needs approval", waiting_run: "Waiting for run",
};

/**
 * States the transcript cannot show, as one quiet line above the box. Thinking and working are shown
 * once, in the transcript (the running step or the trailing dots), so they are not repeated here.
 */
function StatusLine({ status }: { status?: ChatStatus }) {
  const state = status?.state;
  const msg = status?.message?.trim() ?? "";
  // The transcript has the error and what to do about it.
  if (state === "error") return null;
  const label = state ? STATE_LABEL[state] : undefined;
  if (!state || !label) return null;
  const title = msg && msg !== label ? `${label}: ${msg}` : label;
  return (
    <span role="status" className="inline-flex min-w-0 animate-lf-fade">
      <Status tone={state === "waiting_approval" ? "warn" : "neutral"} title={title}>{label}</Status>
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
  onSend: (text: string) => Promise<boolean>;
  /** Stops the turn. Resolves to false when the stop could not be sent, so Stop can be pressed again. */
  onStop: () => void | Promise<boolean>;
  /** Messages the working agent has not read yet. */
  unread?: { id: string; text: string }[];
  /** Called with the saved chat after the model or permission changed. */
  onChatChange: (c: Chat) => void;
  onError: (msg: string | null) => void;
  /** Empty chat: the box sits under the greeting instead of docked at the bottom. */
  centered?: boolean;
}) {
  const editorRef = useRef<RichPromptInputHandle | null>(null);
  const [sending, setSending] = useState(false);
  // Set at once (state lags a render), so a double Enter cannot send the message twice.
  const sendingNow = useRef(false);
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
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  // The chat on screen now. Work that finishes after an await checks it, so a send, an attach or a
  // stop that ends after a switch does not touch the next chat's box.
  const chatIdRef = useRef(chat.id);
  chatIdRef.current = chat.id;
  const pendingSend = useRef<string | null>(null);
  // The composer is not remounted per chat: per-turn state must not follow the user to the next one.
  useEffect(() => {
    setAttachments([]);
    // A send still under way in this chat keeps its button busy when the user comes back to it.
    const busy = sendsInFlight.has(chat.id);
    setSending(busy);
    sendingNow.current = busy;
    setStopping(false);
    setAttaching(false);
    setSaving(false);
    setDragging(false);
    pendingSend.current = null;
  }, [chat.id]);
  const mentions = useFileMentions(chat.projectId);
  const slash = useSlashCommands(chat.projectId, builtin);
  const compose = (t: string, used: Mention[]) => withAttachments(withMentions(t, used), attachments);

  /**
   * Runs `fn` once the editor exists (TipTap creates it a frame after mount). With `forChat`, only
   * while that chat is still the one on screen.
   */
  const withEditor = useCallback((fn: (h: RichPromptInputHandle, ed: Editor) => void, forChat?: string, tries = 30) => {
    if (forChat !== undefined && chatIdRef.current !== forChat) return;
    const h = editorRef.current;
    const ed = h?.editor;
    if (h && ed && !ed.isDestroyed) fn(h, ed);
    else if (tries > 0) requestAnimationFrame(() => withEditor(fn, forChat, tries - 1));
  }, []);

  // The editor is uncontrolled: it starts from the chat's kept document (or its draft text), reports
  // every edit up as the draft, and takes the draft back only when it was changed elsewhere (a revised
  // plan, a message the agent did not read before it stopped).
  const lastText = useRef(draft);
  const seenChat = useRef(chat.id);
  if (seenChat.current !== chat.id) { seenChat.current = chat.id; lastText.current = draft; }
  const kept = keptDocs.get(chat.id);
  const initialDoc = kept && kept.text === draft ? kept.json : textDoc(draft);
  // Changing the box (text or files) means it no longer holds the failed message.
  const dropFailed = () => { failedSends.delete(chat.id); };
  const onValue = (v: RichPromptValue) => {
    lastText.current = v.text;
    keptDocs.set(chat.id, { text: v.text, json: v.json });
    const f = failedSends.get(chat.id);
    if (f && f.text !== v.text) failedSends.delete(chat.id);
    if (v.text !== draft) setDraft(v.text);
  };
  useEffect(() => {
    if (draft === lastText.current) return;
    const prev = lastText.current;
    lastText.current = draft;
    withEditor((h, ed) => {
      // Text put before or after what is in the box (a message the agent did not read before it
      // stopped) goes in around it, so the / and @ chips there stay chips.
      if (prev.trim() && !ed.isEmpty && draft.length > prev.length) {
        if (draft.endsWith(prev)) {
          ed.chain().insertContentAt(0, textDoc(draft.slice(0, draft.length - prev.length).replace(/\n$/, "")).content ?? []).run();
          return;
        }
        if (draft.startsWith(prev)) {
          ed.chain().insertContentAt(ed.state.doc.content.size, textDoc(draft.slice(prev.length).replace(/^\n/, "")).content ?? []).run();
          return;
        }
      }
      h.setContent(textDoc(draft));
    }, chat.id);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, withEditor]);

  const addPaths = async (paths: string[]) => {
    if (!paths.length) return;
    const cid = chat.id;
    const here = () => chatIdRef.current === cid;
    setAttaching(true);
    onError(null);
    try {
      const added = await api.importFiles(chat.projectId, paths);
      if (here()) { dropFailed(); setAttachments((a) => Array.from(new Set([...a, ...added]))); }
    } catch (e) {
      if (here()) onError(`Could not attach: ${errText(e)}`);
    } finally {
      if (here()) setAttaching(false);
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
  // Pasted images (screenshots) have no path: save their bytes. A very long text paste arrives here
  // too, as "Pasted text.txt". Drops and the attach button go through Tauri, with real paths.
  const onFiles = async (files: File[], source: FileSource) => {
    if (source !== "paste" || !files.length) return;
    const cid = chat.id;
    const here = () => chatIdRef.current === cid;
    setAttaching(true);
    onError(null);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    try {
      for (const f of files) {
        const name = f.name === "Pasted text.txt" ? `pasted-${stamp}.txt`
          : f.name && f.name !== "image.png" ? f.name : `pasted-${stamp}.png`;
        const rel = await api.saveAttachment(chat.projectId, name, await readAsBase64(f));
        if (here()) { dropFailed(); setAttachments((a) => [...a, rel]); }
      }
    } catch (err) {
      if (here()) onError(`Could not attach the pasted file: ${errText(err)}`);
    } finally {
      if (here()) setAttaching(false);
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

  useEffect(() => { withEditor((h) => h.focus("end"), chat.id); }, [chat.id, withEditor]);
  useEffect(() => { if (!running) setStopping(false); }, [running]);
  // A stop that was sent but the turn is still going after a while: give the button back, so it can be pressed again.
  useEffect(() => {
    if (!stopping) return;
    const t = window.setTimeout(() => setStopping(false), STOP_RETRY_MS);
    return () => window.clearTimeout(t);
  }, [stopping]);

  /**
   * Sends what is in the box. `fallback` is the text when nothing was typed (AutoResearch's Start).
   * `remember` false keeps the text out of the prompt history (text put in by the bridge, not typed).
   */
  const send = async (fallback?: string, remember = true) => {
    // The chat and editor this send belongs to: the user may switch chats while it is under way.
    const cid = chat.id;
    const h = editorRef.current;
    const v = h?.getValue();
    const { text, used } = v ? splitCommands(v.json, slash.kinds) : { text: draft.trim(), used: [] };
    const t = text || fallback || (attachments.length ? "Please look at the attached files." : used.length ? "Do what this is for in this project." : "");
    if (!t || sendingNow.current || attaching) return;
    sendingNow.current = true;
    setSending(true);
    sendsInFlight.add(cid);
    const message = compose(t, used);
    let ok = false;
    try { ok = await onSend(message); } finally { sendsInFlight.delete(cid); }
    if (ok) {
      if (remember) rememberPrompt(text, { chatId: cid, projectId: chat.projectId });
      keptDocs.delete(cid);
      // The draft setter of the chat that sent (it is bound to that chat).
      setDraft("");
      failedSends.delete(cid);
    } else {
      failedSends.set(cid, { message, text: v?.text ?? draft });
    }
    if (chatIdRef.current !== cid) return;
    sendingNow.current = false;
    setSending(false);
    // Same chat but a new editor (the user left and came back): leave what is in it alone.
    if (editorRef.current !== h) return;
    if (ok) {
      h?.clear();
      setAttachments([]);
    }
    h?.focus("end");
  };

  // A failed message that Retry (in the transcript) got through: clear the box as after a send here.
  const sentElsewhere = useComposerBridge((s) => s.sent);
  useEffect(() => {
    if (!sentElsewhere || sentElsewhere.chatId !== chat.id) return;
    useComposerBridge.getState().takeSent(sentElsewhere.id);
    const f = failedSends.get(chat.id);
    if (!f || f.message !== sentElsewhere.text) return;
    failedSends.delete(chat.id);
    keptDocs.delete(chat.id);
    setAttachments([]);
    withEditor((h) => h.clear(), chat.id);
    setDraft("");
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sentElsewhere, chat.id, withEditor]);

  // AutoResearch's Start uses the normal send path, so attachments go along and the guards apply.
  const startAr = () => {
    if (running || sending || attaching) return;
    void send("Start AutoResearch: establish the baseline if needed, then keep improving the goal metric.");
  };

  // The button ignores presses while a stop is under way; Esc always asks again.
  const stop = async () => {
    const cid = chat.id;
    setStopping(true);
    try {
      if ((await onStop()) === false && chatIdRef.current === cid) setStopping(false);
    } catch {
      if (chatIdRef.current === cid) setStopping(false);
    }
  };

  // Enter in the editor. With an approval pending and nothing typed, Enter belongs to the approval bar.
  const onSubmit = (v: RichPromptValue) => {
    if (approvalPending && !v.text.trim()) return;
    void send();
  };

  // Esc stops the turn from anywhere in the box, unless a menu (@, /) used it to close. An open
  // tooltip (the one on Stop says Esc) does not count, though it also marks the key as handled.
  const onKey = (e: KeyboardEvent<HTMLFormElement>) => {
    if (e.key !== "Escape" || escapeTaken(e.nativeEvent) || !e.currentTarget.contains(e.target as Node)) return;
    if (running && !approvalPending) {
      e.preventDefault();
      void stop();
    }
  };

  // Text from elsewhere in the chat (the selection toolbar's Ask, a suggestion): after what is typed,
  // then focus. `send` sends it only when the box was empty: what the user typed or attached is
  // never sent along with it unasked (the text then waits in the box for Enter).
  const request = useComposerBridge((s) => s.request);
  useEffect(() => {
    if (!request || request.chatId !== chat.id) return;
    const { id, text, send: now } = request;
    const cid = chat.id;
    withEditor((h, ed) => {
      useComposerBridge.getState().take(id);
      const empty = ed.isEmpty && attachmentsRef.current.length === 0;
      const doc = textDoc(text);
      if (ed.isEmpty) h.setContent(doc);
      else ed.chain().insertContentAt(ed.state.doc.content.size, doc.content ?? []).run();
      h.focus("end");
      if (now && empty) pendingSend.current = cid;
    }, cid);
  }, [request, chat.id, withEditor]);
  // Sent after the draft above has landed, through the same guards as Enter; never kept as history.
  useEffect(() => {
    const p = pendingSend.current;
    if (!p) return;
    pendingSend.current = null;
    if (p === chat.id) void send(undefined, false);
  });

  // Dictation (Web Speech). WebView2 may lack it: then the button is not shown at all.
  const dictation = useChatcnDictation({
    onTranscript: (heard) => withEditor((h, ed) => {
      const { from } = ed.state.selection;
      const before = ed.state.doc.textBetween(Math.max(0, from - 1), from, "\n", " ");
      h.insertText((before && !/\s/.test(before) ? " " : "") + heard.trim());
    }),
  });
  // Words heard for one chat must not land in the next one.
  const cancelDictation = useRef(dictation.cancel);
  cancelDictation.current = dictation.cancel;
  useEffect(() => () => cancelDictation.current(), [chat.id]);

  // How full the model's window is, from the agent's last step (built-in agent only).
  const use = useContextUse(chat.id);
  const segments = useMemo<ContextSegment[] | undefined>(() => use ? [
    { key: "system", label: "Instructions, memory and project map", tokens: use.parts.rules + use.parts.instructions + use.parts.memory + use.parts.map + use.parts.skills },
    { key: "tools", label: "Tools", tokens: use.parts.tools },
    { key: "messages", label: "Messages", tokens: use.parts.chat + use.parts.summary },
    { key: "files", label: "Files and tool results", tokens: use.parts.sources + use.parts.results },
  ] : undefined, [use]);
  const compact = async () => {
    onError(null);
    try { await api.compactChat(chat.id); } catch (e) { onError(`Could not summarize older messages: ${errText(e)}`); }
  };

  const save = async (patch: { agent?: Chat["agent"]; providerId?: string | null; model?: string | null; permissionMode?: string; effort?: Effort; autoresearch?: boolean }) => {
    const cid = chat.id;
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
      if (chatIdRef.current === cid) onError(`Could not save the chat settings: ${errText(e)}`);
      return false;
    } finally {
      if (chatIdRef.current === cid) setSaving(false);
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
  const canSend = (!!draft.trim() || attachments.length > 0) && !attaching;
  const placeholder = approvalPending ? "Allow or deny the request above"
    : running ? (builtin ? "Write to the agent while it works" : "Write the next message; it is sent when the agent finishes")
      : planMode ? "Describe the goal. The agent explores and proposes a plan without changing anything."
        : centered ? `Ask about ${project?.name ?? "this project"}. Type @ for files, / for skills and agents`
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
              <Button size="sm" variant="secondary" loading={sending} disabled={attaching} onClick={startAr}>
                {!sending && <Play className="size-3.5" />} {draft.trim() || attachments.length ? "Start with my note" : "Start"}
              </Button>
            )}
          </div>
        )}

        <div
          onFocus={slash.refresh}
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
          {/* chatcn's rich editor inside Labmoss's chrome: the form only holds the text, so the toolbar's
              portalled menus are not React children of it (a press in them must not move the caret). */}
          <RichPromptInput
            key={chat.id}
            editorRef={editorRef}
            defaultValue={initialDoc}
            onValueChange={onValue}
            onSubmit={onSubmit}
            clearOnSubmit={false}
            requireVariables={false}
            mentions={mentions}
            commands={slash.commands}
            onFiles={(files, source) => void onFiles(files, source)}
            pasteTextAsFileAt={PASTE_AS_FILE_AT}
            hasContent={attachments.length > 0}
            onKeyDown={onKey}
            className="rounded-none! bg-transparent! shadow-none! focus-within:shadow-none!"
          >
            <PromptInputAttachments className="flex flex-wrap gap-1.5 px-3 pt-3">
              {attachments.map((p) => <AttachmentChip key={p} path={p} onRemove={() => { dropFailed(); setAttachments((a) => a.filter((x) => x !== p)); }} />)}
            </PromptInputAttachments>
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
            <RichPromptInputEditor
              placeholder={placeholder}
              aria-label="Message"
              mentionEmptyHint="Type part of a file name or path in this project."
              className={centered ? "[&_[data-slot=rich-prompt-input-editor]]:min-h-[76px]" : "[&_[data-slot=rich-prompt-input-editor]]:min-h-[52px]"}
            />
          </RichPromptInput>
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
            {use && (
              <ContextMeter
                limit={use.window}
                used={use.used}
                breakdown={segments}
                model={use.model}
                onCompact={running ? undefined : () => void compact()}
                className="mr-0.5"
              />
            )}
            {dictation.supported && (
              <DictationButton
                size="sm"
                status={dictation.status}
                level={dictation.level}
                error={dictation.error}
                onStart={dictation.start}
                onStop={dictation.stop}
                className="mr-1"
              />
            )}
            {running && canSend && (
              <Tooltip content={builtin ? "The agent reads it before its next step" : "Sent when the agent finishes"} align="end">
                <QueueButton onClick={() => void send()} busy={sending} aria-label="Send to the working agent" className="mr-1" />
              </Tooltip>
            )}
            {running ? (
              // While an approval waits, Allow is the one ink button; Stop goes quiet.
              <Tooltip content={stopping ? "Stopping" : "Stop"} shortcut={approvalPending || stopping ? undefined : "Esc"} align="end">
                <StopButton onClick={() => void stop()} busy={stopping} quiet={approvalPending} />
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
                <SendButton onClick={() => void send()} disabled={!canSend} busy={sending} />
              </Tooltip>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
