// Chats: the open chat's transcript and composer. The chat's title and actions live in the top bar
// (components/TopBar.tsx); model, permissions and tool approvals live in the composer.
import { openModelPicker } from "../components/ModelPicker";
import { Activity, BookOpen, Bug, Database, FileText, GitCompare, NotebookPen, Rocket, RotateCw, SlidersHorizontal, Trophy, type LucideIcon } from "lucide-react";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { TriangleAlert, Pause, Plus } from "lucide-react";
import {
  api, errText, events, isBuiltinAgent, type AgentId, type Chat, type Checkpoint, type Message, type Provider,
} from "../lib/api";
import { LOCAL_AGENTS_ENABLED } from "../lib/features";
import { useApp } from "../lib/store";
import { useChats, type SubAgentWork, type WorkStep } from "../lib/chats";
import { workSummary } from "../lib/jobs";
import { describeTool } from "../components/chat/toolView";
import { JobHeader } from "../components/mission/JobHeader";
import { isWorking, useChatStatus } from "../lib/status";
import { agentLabel } from "../lib/labels";
import { Button, EmptyState, ErrorNote, MissingProviderNotice, Notice, Skeleton, cn, FOCUS_RING } from "../components/ui";
import MessageView, { planItems } from "../components/MessageView";
import Composer from "../components/Composer";
import { useComposerBridge } from "../lib/composerBridge";
import { Conversation, ConversationContent } from "@/components/ui/chatcn/conversation";
import { ScrollToBottom } from "@/components/ui/chatcn/scroll-to-bottom";
import { EmptyState as ChatEmptyState } from "@/components/ui/chatcn/empty-state";
import { Suggestion, Suggestions } from "@/components/ui/chatcn/suggestions";
import { useOpenChatFeed } from "../lib/openChatFeed";
import type { ToolPart } from "../components/ApprovalBar";
import { QueuedMessages } from "@/components/ui/chatcn/queued-messages";
import { PlanStrip } from "../components/PlanChecklist";
import { RunNext } from "../components/chat/RunNext";
import { lastRunOf } from "../lib/chatFacts";
import { launchedRun } from "../lib/steps";
import { lastSentIn, noteSend, noteStop, useChatQueue, useQueue } from "../lib/messageQueue";
import { HELD_TEXT } from "../lib/queueRules";
import { projectSuggestions, type SuggestionKind } from "../lib/suggestions";

interface Example { title: string; prompt: string; icon: LucideIcon }
const EXAMPLES: Example[] = [
  { title: "Understand the code", icon: BookOpen, prompt: "Read the code and explain the training loop, the data pipeline and where the metrics are computed." },
  { title: "Run it in the background", icon: Rocket, prompt: "Launch train.py on Kaggle and tell me when it finishes, with the final metrics." },
  { title: "Instrument and smoke-test", icon: Activity, prompt: "Add ::lf:: metric logging to train.py and run a short smoke test on this PC." },
  { title: "Find what broke", icon: Bug, prompt: "Look at my last failed run, find the cause in the log and propose a fix." },
];

const INTERN_EXAMPLES: Example[] = [
  { title: "Fine-tune a model", icon: SlidersHorizontal, prompt: "Fine-tune a small text classifier on the IMDB dataset from the Hub, smoke-test it, train it on Kaggle and push the checkpoint to my Hugging Face repo." },
  { title: "Reproduce a paper", icon: FileText, prompt: "Find a recent paper on efficient image classification, pick one idea we can test on CIFAR-10 here, and run baseline vs. the idea." },
  { title: "Pick the right dataset", icon: Database, prompt: "Find three Hub datasets for sentiment analysis, inspect their columns and sizes, and recommend one for this project." },
  { title: "Beat my best result", icon: Trophy, prompt: "Look at the research memory, propose the next experiment most likely to beat our best result, and run it." },
];

const IDEA_ICONS: Record<SuggestionKind, LucideIcon> = {
  continue: RotateCw, explain: Bug, notes: NotebookPen, readme: BookOpen, compare: GitCompare, code: BookOpen,
};

/** The Work panel opened by itself once already. */
let workShown = false;

/** Last known message count per chat, so reopening a chat picks its layout before the transcript loads. */
const knownCounts = new Map<string, number>();

/** Run ids named by a hidden notice message (for the "No new findings from run X" line). */
function runIdsOf(m?: Message): string[] | undefined {
  if (!m?.hidden) return undefined;
  // The same array for the same message, so memo(MessageView) holds while another message streams.
  if (runIdCache.has(m)) return runIdCache.get(m);
  const ids = m.parts.flatMap((p) => (p.type === "notice" && p.runId ? [p.runId] : []));
  const out = ids.length ? Array.from(new Set(ids)) : undefined;
  runIdCache.set(m, out);
  return out;
}
const runIdCache = new WeakMap<Message, string[] | undefined>();

/**
 * A live update of a message, keeping each part object that did not change. The backend sends the
 * whole message each time; reusing unchanged parts keeps per-part caches (diffs, file reads, search
 * groups) and memos from redoing their work on every streamed token.
 */
function reconcile(prev: Message, next: Message): Message {
  if (prev.parts.length === 0) return next;
  // Flat comparison: part fields are strings and numbers (a nested value is compared as JSON).
  const same = (a: Record<string, unknown>, b: Record<string, unknown>) => {
    const ka = Object.keys(a), kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    return ka.every((k) => a[k] === b[k] || (typeof a[k] === "object" && a[k] !== null && JSON.stringify(a[k]) === JSON.stringify(b[k])));
  };
  const parts = next.parts.map((p, i) => {
    const old = prev.parts[i];
    if (!old || old.type !== p.type) return p;
    // Text parts grow with every token: comparing them is the work being saved, so only tools
    // (and other small parts) are compared.
    if (p.type === "text" || p.type === "reasoning") return p;
    return same(old as unknown as Record<string, unknown>, p as unknown as Record<string, unknown>) ? old : p;
  });
  return { ...next, parts };
}

// ---------- page ----------

/** Unsent text per chat, for as long as the app is open. */
let keptDrafts: Record<string, string> = {};

export default function ChatPage() {
  const projectId = useApp((s) => s.projectId);
  const storeChatId = useApp((s) => s.chatId);
  const project = useApp((s) => s.projects.find((p) => p.id === s.projectId) ?? null);

  const chats = useChats((s) => (s.projectId === projectId ? s.chats : null));
  // The open chat, or (in the same render) the default one: the most recent chat of the project. The
  // store catches up in an effect below; resolving it here avoids a frame of "No chat open".
  const chatId = chats && !(storeChatId && chats.some((c) => c.id === storeChatId)) ? chats[0]?.id ?? null : storeChatId;
  const running = useChats((s) => s.running);
  const creating = useChats((s) => s.creating);
  const listError = useChats((s) => s.error);
  const [providers, setProviders] = useState<Provider[]>([]);
  const [providersLoading, setProvidersLoading] = useState(true);
  const [providersError, setProvidersError] = useState<string | null>(null);
  const [defaultProviderId, setDefaultProviderId] = useState<string | null>(null);
  // The transcript with the chat it belongs to: right after a switch the list is still the previous
  // chat's, and nothing here may treat it as the new one's (it reads as not loaded yet).
  const [loaded, setLoaded] = useState<{ chatId: string | null; list: Message[] | null }>({ chatId: null, list: null });
  const messages = loaded.chatId === chatId ? loaded.list : null;
  // The right panel's Sources tab reads the open chat's searches from here.
  useEffect(() => { useOpenChatFeed.getState().publish(chatId ?? null, messages); }, [chatId, messages]);
  useEffect(() => () => useOpenChatFeed.getState().publish(null, null), []);
  const [msgError, setMsgError] = useState<string | null>(null);
  const [turnError, setTurnError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  // Shown after Run plan paused AutoResearch, so it never comes back on without the user seeing it.
  const [planNote, setPlanNote] = useState<string | null>(null);
  // Kept outside the page, so text typed here is still there after a look at a run or the settings.
  const [drafts, setDraftsState] = useState<Record<string, string>>(keptDrafts);
  const setDrafts = (f: (d: Record<string, string>) => Record<string, string>) => setDraftsState((d) => (keptDrafts = f(d)));

  const chatRef = useRef<string | null>(chatId);
  chatRef.current = chatId;

  const chat = useMemo(() => chats?.find((c) => c.id === chatId) ?? null, [chats, chatId]);
  const status = useChatStatus(chatId);
  // A turn is running if we started it here or the backend says so (notice turns start on their own).
  const isRunning = !!chatId && (running.has(chatId) || isWorking(status));

  const loadChats = useCallback(async () => {
    if (projectId) await useChats.getState().load(projectId);
  }, [projectId]);

  const loadProviders = useCallback(async () => {
    setProvidersLoading(true);
    try {
      const [list, settings] = await Promise.all([api.listProviders(), api.getSettings().catch(() => ({} as Record<string, unknown>))]);
      setProviders(list);
      const d = settings["builtin.providerId"];
      setDefaultProviderId(typeof d === "string" && d ? d : null);
      setProvidersError(null);
    } catch (e) {
      setProvidersError(`Could not load model providers: ${errText(e)}`);
    } finally {
      setProvidersLoading(false);
    }
  }, []);

  // Initial data.
  useEffect(() => {
    loadChats();
    loadProviders();
    api.runningTurns().then((ids) => ids.forEach((id) => useChats.getState().setRunning(id, true))).catch(() => { /* ignore */ });
  }, [loadChats, loadProviders]);

  // Pick up providers added in Settings when the window regains focus.
  useEffect(() => {
    const onFocus = () => { loadProviders(); };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [loadProviders]);

  // Default selection: most recent chat of this project.
  useEffect(() => {
    if (!chats) return;
    if (storeChatId && chats.some((c) => c.id === storeChatId)) return;
    useApp.setState({ chatId: chats[0]?.id ?? null });
  }, [chats, storeChatId]);

  // Load the transcript of the open chat.
  useEffect(() => {
    setLoaded({ chatId, list: null });
    setMsgError(null);
    setTurnError(null);
    setActionError(null);
    setPlanNote(null);
    if (!chatId) return;
    let alive = true;
    api.getMessages(chatId)
      .then((m) => { if (alive) setLoaded({ chatId, list: m }); })
      .catch((e) => { if (alive) { setMsgError(`Could not load messages: ${errText(e)}`); setLoaded({ chatId, list: [] }); } });
    return () => { alive = false; };
  }, [chatId]);

  // Where the agent's summary of older messages ends.
  const [checkpoint, setCheckpoint] = useState<Checkpoint | null>(null);
  useEffect(() => {
    setCheckpoint(null);
    if (!chatId) return;
    let alive = true;
    const load = () => { api.chatCheckpoint(chatId).then((c) => { if (alive) setCheckpoint(c); }, () => { /* no divider */ }); };
    load();
    const un = events.onCheckpoint((id) => { if (id === chatId) load(); });
    return () => { alive = false; un.then((f) => f()).catch(() => { /* already gone */ }); };
  }, [chatId]);

  // Live events.
  useEffect(() => {
    const unUpdate = events.onChatUpdate((m) => {
      if (m.chatId !== chatRef.current) return;
      setLoaded((prev) => {
        const list = (prev.chatId === m.chatId ? prev.list : null) ?? [];
        const i = list.findIndex((x) => x.id === m.id);
        if (i < 0) return { chatId: m.chatId, list: [...list, m].sort((a, b) => a.createdAt - b.createdAt) };
        const next = list.slice();
        next[i] = reconcile(list[i], m);
        return { chatId: m.chatId, list: next };
      });
    });
    const unDone = events.onChatDone((d) => {
      useChats.getState().setRunning(d.chatId, false);
      if (d.chatId === chatRef.current && d.error) setTurnError(d.error);
      loadChats(); // titles and ordering may have changed
    });
    return () => { unUpdate.then((f) => f()); unDone.then((f) => f()); };
  }, [loadChats]);

  const replaceChat = (c: Chat) => useChats.getState().upsert(c);

  const newChat = async (agent: AgentId = "builtin") => {
    if (await useChats.getState().create(agent)) loadProviders();
  };

  // Written while the agent works, until it has read them (they then show inside its answer).
  const [waiting, setWaiting] = useState<Record<string, { id: string; text: string }[]>>({});
  useEffect(() => {
    const done = events.onChatDone(({ chatId: id }) => setWaiting((w) => ({ ...w, [id]: [] })));
    const unsent = events.onUnsent(({ chatId: id, text }) => setDrafts((d) => ({ ...d, [id]: [text, d[id]].filter((t) => t?.trim()).join("\n\n") })));
    return () => { for (const u of [done, unsent]) u.then((f) => f()).catch(() => { /* already gone */ }); };
  }, []);
  const heard = new Set(messages?.[messages.length - 1]?.parts.flatMap((p) => (p.type === "said" ? [p.id] : [])));
  const unread = (chatId ? waiting[chatId] ?? [] : []).filter((w) => !heard.has(w.id));

  const queue = useChatQueue(chatId);
  // The last message sent, so a failed turn can be retried without retyping it.
  const lastSent = (chatId && lastSentIn[chatId]) || "";
  /** Every message goes out through here, and only from something the user did: a key, a click. */
  const send = async (text: string, after = false): Promise<boolean> => {
    if (!chatId) return false;
    if (isRunning && (after || !chat || !isBuiltinAgent(chat.agent))) {
      // Kept here until the turn ends, so it can still be changed.
      useQueue.getState().add(chatId, text);
      return true;
    }
    if (isRunning) {
      try {
        const id = await api.say(chatId, text);
        if (id) {
          setWaiting((w) => ({ ...w, [chatId]: [...(w[chatId] ?? []), { id, text }] }));
          return true;
        }
        // It finished in this moment: send it as a normal message.
      } catch (e) {
        setActionError(`Could not send: ${errText(e)}`);
        return false;
      }
    }
    noteSend(chatId, text);
    setTurnError(null);
    setActionError(null);
    useChats.getState().setRunning(chatId, true);
    try {
      await api.sendMessage(chatId, text);
      if (chat && (chat.title === "New chat" || !chat.title.trim())) setTimeout(loadChats, 400);
      return true;
    } catch (e) {
      useChats.getState().setRunning(chatId, false);
      setTurnError(errText(e));
      return false;
    }
  };

  // A failed send leaves its text and files in the box; once the retry goes through, the composer
  // clears them (only if the box still holds that message), so nothing is sent twice.
  const retry = async () => {
    const text = lastSent;
    if (!text || isRunning || !chatId) return;
    const id = chatId;
    if (await send(text)) useComposerBridge.getState().markSent(id, text);
  };
  // The answer shows the error itself; the note under it then only has the ways out.
  const lastParts = messages?.[messages.length - 1]?.parts ?? [];
  const errorShown = !!turnError && lastParts.some((p) => p.type === "error" && (p.text.includes(turnError) || turnError.includes(p.text)));
  const modelFailed = !!turnError && /not available on your|default model|no model selected|choose another model|model '[^']+' exists/i.test(turnError);
  const turnNote = turnError && (
    <Notice
      tone={errorShown ? "neutral" : "danger"}
      role={errorShown ? undefined : "alert"}
      icon={errorShown ? undefined : <TriangleAlert />}
      action={
        <span className="flex gap-2">
          {modelFailed && chat && isBuiltinAgent(chat.agent) && <Button size="sm" variant="primary" disabled={isRunning} onClick={openModelPicker}>Choose another model</Button>}
          {lastSent && <Button size="sm" variant="secondary" disabled={isRunning} onClick={() => void retry()}>Retry</Button>}
        </span>
      }
    >
      {errorShown ? (modelFailed ? "This chat needs a model that answers." : "You can send the same message again.") : turnError}
    </Notice>
  );

  /** "Send now" on a queued message: said to the agent that works, else a message of its own. */
  const sendQueued = async (id: string) => {
    const item = queue.items.find((q) => q.id === id);
    if (!item || !chatId) return;
    const q = useQueue.getState();
    q.remove(chatId, id);
    if (await send(item.text)) q.hold(chatId, null);
    else q.set(chatId, [item, ...(useQueue.getState().byChat[chatId]?.items ?? [])]);
  };

  /** Asks the backend to stop the turn; false when it could not (the composer lets Stop be pressed again). */
  const stop = async (): Promise<boolean> => {
    if (!chatId) return false;
    // Noted before the turn can end: what is queued waits for the user then.
    noteStop(chatId);
    try { await api.stopTurn(chatId); return true; } catch (e) { setActionError(`Could not stop: ${errText(e)}`); return false; }
  };

  const enabledProviders = providers.filter((p) => p.enabled);
  const noProviders = !!chat && isBuiltinAgent(chat.agent) && !providersLoading && !providersError && enabledProviders.length === 0;
  const providerGone = !!chat && isBuiltinAgent(chat.agent) && !!chat.providerId && enabledProviders.length > 0
    && !enabledProviders.some((p) => p.id === chat.providerId);
  const localAgentOff = !!chat && !isBuiltinAgent(chat.agent) && !LOCAL_AGENTS_ENABLED;

  // Only a live turn can be waiting, and only in its own (last) message: a pending card left over
  // from an interrupted turn is stale (MessageView shows it as "Not run").
  const pending = useMemo<ToolPart[]>(() => {
    const lastMsg = messages?.[messages.length - 1];
    if (!isRunning || !lastMsg || lastMsg.role === "user") return [];
    return lastMsg.parts.filter((p): p is ToolPart => p.type === "tool" && p.status === "pending_approval");
  }, [messages, isRunning]);
  // Publish the plan and sub-agents of this chat for the Overview panel.
  useEffect(() => {
    const setWork = useChats.getState().setWork;
    if (!chatId || !messages) { setWork(null); return; }
    let plan: ReturnType<typeof planItems> = [];
    const subAgents: SubAgentWork[] = [];
    const steps: WorkStep[] = [];
    for (const m of messages) {
      for (const p of m.parts) {
        if (p.type !== "tool") continue;
        if (p.name === "update_plan" && p.status !== "error") plan = planItems(p as ToolPart);
        if (p.name !== "update_plan" && p.status !== "pending_approval") {
          const now = p.status === "running" && isRunning;
          const [verb, what] = describeTool(p.name, p.input, now);
          steps.push({ id: p.id, verb, what, state: now ? "running" : p.status === "error" || p.status === "denied" ? "failed" : "done", at: p.endedAt ?? p.startedAt ?? null });
        }
        if (p.name === "delegate") {
          let a: { agent?: string; task?: string } = {};
          try { a = JSON.parse(p.input || "{}"); } catch { /* partial input while streaming */ }
          subAgents.push({ id: p.id, agent: a.agent || "researcher", task: a.task || "", running: p.status === "running" && isRunning,
            failed: p.status === "error", output: p.output ?? "", startedAt: p.startedAt, endedAt: p.endedAt });
        }
      }
    }
    setWork({ chatId, plan, subAgents: subAgents.slice(-20).reverse(), live: isRunning, steps: steps.slice(-6).reverse(), summary: workSummary(messages) });
  }, [messages, chatId, isRunning]);
  useEffect(() => () => useChats.getState().setWork(null), []);

  // The first job that starts opens the Work panel, where there is room and no other tab is in use. Closing
  // it is remembered until Labmoss closes.
  // The plan is in the panel then, unless one of its pages is open.
  const planInPanel = useApp((s) => s.panel === "tasks" && !s.page);
  useEffect(() => {
    if (!isRunning || workShown || window.innerWidth < 1200) return;
    workShown = true;
    if (useApp.getState().panel === null) useApp.getState().openPanel("tasks");
  }, [isRunning]);

  // Buttons of a proposed plan card: Run switches Plan to Auto and starts; Revise prefills the box.
  const planAction = useChats((s) => s.planAction);
  useEffect(() => {
    if (!planAction) return;
    // A click meant for a chat that is not open is dropped: kept, it would run when that chat opens.
    if (planAction.chatId !== chatId) { useChats.setState({ planAction: null }); return; }
    if (!chat) return;
    // Taken once: a click that stayed in the store would run the plan again each time this page opens.
    useChats.setState({ planAction: null });
    if (planAction.kind === "revise") {
      useComposerBridge.getState().insert(chat.id, "Revise the plan: ");
      return;
    }
    void (async () => {
      setPlanNote(null);
      if (chat.permissionMode === "plan") {
        // The switch may have been set while in Plan, where it does nothing. Running the plan must not
        // quietly start the autonomous loop: it stays off, and the note says how to turn it back on.
        const arWasOn = !!chat.autoresearch;
        try {
          replaceChat(await api.saveChat({
            id: chat.id, projectId: chat.projectId, agent: chat.agent, providerId: chat.providerId ?? null,
            model: chat.model ?? null, permissionMode: "auto", title: chat.title, effort: chat.effort, autoresearch: false,
          }));
        } catch (e) {
          setActionError(`Could not switch to Auto: ${errText(e)}`);
          return;
        }
        if (arWasOn) setPlanNote("Running the plan in Auto with AutoResearch off. Turn AutoResearch on next to the effort menu to keep iterating after it.");
      }
      await send("Run the plan you proposed above, step by step. Keep the plan checklist current with update_plan.");
    })();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [planAction]);

  const last = messages?.[messages.length - 1];
  const waitingFirstToken = isRunning && (!last || last.role === "user");
  // Trailing dots where the next words will come, while nothing in the live message shows progress itself
  // (a running step, live reasoning or streaming text already does). What it does is in the job header.
  const lastShowsProgress = !!last && last.role !== "user" && !last.hidden && (
    last.parts.some((p) => p.type === "tool" && (p.status === "running" || p.status === "pending_approval"))
    || (() => { const t = last.parts[last.parts.length - 1]; return !!t && (t.type === "text" || t.type === "reasoning") && !!t.text.trim(); })()
  );
  const showThinking = isRunning && !!messages && status?.state !== "waiting_run" && status?.state !== "waiting_approval"
    && (waitingFirstToken || !lastShowsProgress);
  useEffect(() => { if (chatId && messages) knownCounts.set(chatId, messages.length); }, [chatId, messages]);
  const draft = (chatId && drafts[chatId]) || "";
  const setDraft = (s: string) => { if (chatId) setDrafts((d) => ({ ...d, [chatId]: s })); };

  // A chat with no messages yet: the greeting and the composer sit together in the middle; with the
  // first message the composer docks at the bottom. The composer keeps its place in the tree either
  // way, so its attachments and focus survive the switch.
  // Before the transcript arrives, guess from what we know so the layout does not jump on load: the
  // last count seen in this window, else an untouched chat (never renamed, never updated) is empty.
  const known = chatId ? knownCounts.get(chatId) : undefined;
  const probablyEmpty = !!chat && (known != null ? known === 0 : chat.createdAt === chat.updatedAt || chat.title === "New chat");
  const empty = !isRunning && !msgError && (messages ? messages.length === 0 : probablyEmpty);
  // The plan of the turn that runs, kept in view above the message box.
  const livePlan = useMemo(() => {
    if (!isRunning || !last || last.role === "user") return [];
    const p = last.parts.filter((x): x is ToolPart => x.type === "tool" && x.name === "update_plan" && x.status !== "error").pop();
    return p ? planItems(p) : [];
  }, [isRunning, last]);
  const nextRun = useMemo(() => (!isRunning && messages ? lastRunOf(messages) : null), [isRunning, messages]);

  // What a new chat suggests, read from the project when the page shows it. Null until it is known.
  const [ideas, setIdeas] = useState<Example[] | null>(null);
  const interned = chat?.agent === "mlintern";
  useEffect(() => {
    setIdeas(null);
    if (!empty || !projectId) return;
    let alive = true;
    // One agent does both: code and ML starters, interleaved (old ML Intern chats lead with ML).
    const general = interned ? INTERN_EXAMPLES : EXAMPLES.flatMap((ex, i) => (INTERN_EXAMPLES[i] ? [ex, INTERN_EXAMPLES[i]] : [ex])).slice(0, 4);
    Promise.all([api.listRuns(projectId).catch(() => []), api.listDir(projectId, "").catch(() => [])]).then(([runs, files]) => {
      if (!alive) return;
      const own = projectSuggestions(runs, files.filter((f) => !f.dir).map((f) => f.name));
      setIdeas(own.length ? own.map((s) => ({ title: s.title, prompt: s.prompt, icon: IDEA_ICONS[s.kind] })) : files.length ? EXAMPLES.slice(0, 1) : general);
    });
    return () => { alive = false; };
  }, [empty, projectId, interned]);

  const notes = chat && (
    <>
      {noProviders && (
        // The composer's model chip is the action here, so the note only points to it.
        <MissingProviderNotice hint="Add one from the model menu below." />
      )}
      {providerGone && (
        <Notice tone="warn" role="status" icon={<TriangleAlert />}>
          This chat's model provider was removed or turned off. Pick another model below.
        </Notice>
      )}
      {localAgentOff && (
        <Notice tone="warn" role="status" icon={<TriangleAlert />}>
          This chat uses {agentLabel(chat.agent)}, and local agents are turned off for now. Start a new chat to keep working.
        </Notice>
      )}
      <ErrorNote error={providersError} />
      <ErrorNote error={listError} />
      <ErrorNote error={msgError} />
    </>
  );

  if (!chat) {
    if (chats === null && !listError) {
      return (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="mx-auto w-full max-w-[760px] flex-1 px-6 pt-8"><TranscriptSkeleton /></div>
        </div>
      );
    }
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center px-6">
        {chats === null ? (
          <div className="w-full max-w-[480px]"><ErrorNote error={listError} /></div>
        ) : (
          <EmptyState
            title={chats.length ? "No chat open" : "No chats yet"}
            action={<Button variant="primary" loading={creating} onClick={() => newChat("builtin")}>{!creating && <Plus className="size-3.5" />}New chat</Button>}
          >
            {chats.length ? "Pick a chat in the sidebar, or start a new one." : `Start a chat to work on ${project?.name ?? "this project"}.`}
            {listError && <div className="mt-3 text-left"><ErrorNote error={listError} /></div>}
          </EmptyState>
        )}
      </div>
    );
  }

  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col">
      {!empty && project && <JobHeader key={chat.id} chat={chat} project={project} running={isRunning} />}
      {/* chatcn's stick-to-bottom: follows while at the bottom, lets go on the first scroll up, and
          brings a newly sent question near the top. Keyed so a loaded transcript starts at its end. */}
      <Conversation key={`${chat.id}:${messages ? "on" : "off"}`} anchor="[data-lf-turn=user]" className="min-h-0 flex-1">
        <ConversationContent
          label="Transcript"
          viewportClassName="[scrollbar-gutter:stable_both-edges]"
          className={cn("max-w-[760px] px-6 pt-8", empty ? "min-h-full animate-lf-rise justify-end gap-3 pb-7" : "gap-6 pb-8")}
        >
          {empty ? (
            <>
              {notes}
              <ChatEmptyState
                align="top"
                title={<span className="font-display">{chat.agent === "mlintern" ? "What should ML Intern build?" : "What should we work on?"}</span>}
                description={project?.path
                  ? <span className="block truncate font-mono text-xs text-fg-subtle" title={project.path}>{project.path}</span>
                  : undefined}
                className="mx-0 max-w-none flex-none px-1 pb-0 pt-0 sm:px-1"
              />
            </>
          ) : (
            <>
              {notes}
              {!messages && !msgError && <TranscriptSkeleton />}
              {messages?.map((m, i) => (
                <Fragment key={m.id}>
                  {/* data-slot="message": chatcn's stick-to-bottom counts these for the jump pill's unread number. */}
                  <div data-slot="message" data-lf-turn={m.role === "user" && !m.hidden ? "user" : undefined}>
                    <MessageView
                      message={m}
                      chatId={chat.id}
                      live={isRunning && i === messages.length - 1}
                      noticeRunIds={m.role === "assistant" ? runIdsOf(messages[i - 1]) : undefined}
                      last={i === messages.length - 1}
                    />
                  </div>
                  {checkpoint?.upto === m.id && i < messages.length - 1 && (
                    <button
                      type="button"
                      onClick={() => useApp.getState().openPage({ kind: "context" })}
                      title="Read the summary the agent works from"
                      className={cn("flex w-full items-center gap-3 rounded text-xs text-fg-subtle hover:text-fg", FOCUS_RING)}
                    >
                      <span aria-hidden className="h-px flex-1 bg-border" />Older messages are summarized for the agent<span aria-hidden className="h-px flex-1 bg-border" />
                    </button>
                  )}
                </Fragment>
              ))}
              {showThinking && (
                <div aria-hidden className="flex h-6 animate-lf-fade items-center gap-1.5 pl-0.5">
                  {[0, 1, 2].map((i) => <span key={i} style={{ animationDelay: `${i * 180}ms` }} className="size-1.5 rounded-full bg-fg-subtle motion-safe:animate-pulse" />)}
                </div>
              )}
              {turnNote}
              {nextRun && <RunNext key={nextRun} runId={nextRun} chatId={chat.id} carded={!!last?.parts.some((p) => p.type === "tool" && launchedRun(p) === nextRun)} />}
              {status?.state === "paused" && !isRunning && messages && (
                <Notice
                  tone="neutral"
                  role="status"
                  icon={<Pause />}
                  action={<Button size="sm" variant="secondary" onClick={() => void send("Continue from where you stopped.")}>Continue</Button>}
                >
                  {status.message ? `${status.message.replace(/\.$/, "")}. ` : ""}Nothing goes on until you continue.
                </Notice>
              )}
              {planNote && <Notice tone="neutral" role="status">{planNote}</Notice>}
              <ErrorNote error={actionError} />
            </>
          )}
        </ConversationContent>
        {!empty && <ScrollToBottom when="away" />}
      </Conversation>

      <div className={empty ? "flex min-h-0 flex-1 flex-col" : "shrink-0"}>
        {((livePlan.length > 0 && !planInPanel) || queue.items.length > 0) && (
          <div className="px-6">
            <div className="mx-auto max-w-[760px] space-y-2">
              {livePlan.length > 0 && !planInPanel && <PlanStrip key={chat.id} items={livePlan} />}
              {queue.items.length > 0 && (
                <QueuedMessages
                  key={chat.id}
                  items={queue.items.map((q) => ({ ...q, mode: "after-run" as const }))}
                  onItemsChange={(items) => useQueue.getState().set(chat.id, items.map(({ id, text }) => ({ id, text })))}
                  onSendNow={!isRunning || isBuiltinAgent(chat.agent) ? (id) => void sendQueued(id) : undefined}
                  hint={queue.held ? HELD_TEXT[queue.held] : isRunning ? "Sent when the agent finishes." : "Send it when you are ready."}
                  className="max-h-48 overflow-y-auto"
                />
              )}
            </div>
          </div>
        )}
        <Composer
          chat={chat}
          project={project}
          providers={providers}
          defaultProviderId={defaultProviderId}
          providersLoading={providersLoading}
          running={isRunning}
          status={status ?? (isRunning ? { chatId: chat.id, state: "thinking", message: "", updatedAt: 0 } : undefined)}
          pending={pending}
          draft={draft}
          setDraft={setDraft}
          onSend={send}
          unread={unread}
          onStop={stop}
          onChatChange={replaceChat}
          onError={setActionError}
          centered={empty}
        />
        {empty && (
          <div className="mx-auto w-full max-w-[760px] animate-lf-fade px-6 pb-8">
            {(turnError || actionError) && <div className="mb-3 space-y-2">{turnNote}<ErrorNote error={actionError} /></div>}
            {/* Starters go into the box (after anything typed), never straight to the agent. */}
            {ideas && <Suggestions variant="cards" label="Suggestions" className="px-1 [&>[role=group]]:-mx-1">
              {ideas.map((ex) => (
                <Suggestion
                  key={ex.prompt}
                  icon={<ex.icon aria-hidden />}
                  value={ex.prompt}
                  title={ex.prompt}
                  description={<span className="line-clamp-2">{ex.prompt}</span>}
                  onSelect={(prompt) => useComposerBridge.getState().insert(chat.id, prompt)}
                >
                  {ex.title}
                </Suggestion>
              ))}
            </Suggestions>}
          </div>
        )}
      </div>
    </section>
  );
}

function TranscriptSkeleton() {
  return (
    <div className="space-y-4" aria-hidden>
      <Skeleton className="ml-auto h-10 w-2/5 rounded-xl" />
      <div className="space-y-2.5"><Skeleton className="h-3 w-5/6" /><Skeleton className="h-3 w-3/4" /><Skeleton className="h-3 w-1/2" /></div>
    </div>
  );
}
