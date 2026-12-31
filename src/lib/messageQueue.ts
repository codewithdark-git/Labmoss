// Messages written while the agent works that wait for the end of its turn. In memory only: after a
// restart there is no queue, so nothing is ever sent that the user did not write in this session.
import { create } from "zustand";
import { api, errText, events } from "./api";
import { useChats } from "./chats";
import { afterTurn, beaten, wasStopped, type ChatQueue, type Queued } from "./queueRules";

const EMPTY: ChatQueue = { items: [], held: null };
let seq = 0;
let listening = false;
/** Chats where the user pressed Stop in the turn that is ending. */
const stopped = new Set<string>();

interface QueueStore {
  byChat: Record<string, ChatQueue>;
  add: (chatId: string, text: string) => void;
  set: (chatId: string, items: Queued[]) => void;
  remove: (chatId: string, id: string) => void;
  hold: (chatId: string, held: ChatQueue["held"]) => void;
}

const patch = (chatId: string, f: (q: ChatQueue) => ChatQueue): void =>
  useQueue.setState((s: QueueStore) => {
    const next = f(s.byChat[chatId] ?? EMPTY);
    const byChat = { ...s.byChat };
    if (next.items.length) byChat[chatId] = next; else delete byChat[chatId];
    return { byChat };
  });

export const useQueue = create<QueueStore>(() => ({
  byChat: {},
  add: (chatId, text) => {
    listen();
    patch(chatId, (q) => ({ ...q, items: [...q.items, { id: `q${++seq}`, text }] }));
  },
  set: (chatId, items) => patch(chatId, (q) => ({ ...q, items })),
  remove: (chatId, id) => patch(chatId, (q) => ({ ...q, items: q.items.filter((i) => i.id !== id) })),
  hold: (chatId, held) => patch(chatId, (q) => ({ ...q, held })),
}));

export const useChatQueue = (chatId: string | null) => useQueue((s) => (chatId ? s.byChat[chatId] : undefined)) ?? EMPTY;

/** Stop was pressed: what waits stays until the user sends it. */
export const noteStop = (chatId: string) => { stopped.add(chatId); };
/** The last message sent in each chat, so that a failed turn can be tried again without typing it. */
export const lastSentIn: Record<string, string> = {};
/** A message goes out: a Stop that ended nothing does not count for its turn. */
export const noteSend = (chatId: string, text: string) => { stopped.delete(chatId); lastSentIn[chatId] = text; };

async function turnEnded(chatId: string, error?: string | null) {
  const byUser = stopped.delete(chatId);
  if (!useQueue.getState().byChat[chatId]) return;
  // Stop can also be pressed elsewhere (the Research page): the answer itself says so. No messages: the chat is gone.
  const messages = byUser ? null : await api.getMessages(chatId).catch(() => null);
  const q = useQueue.getState().byChat[chatId];
  if (!q) return;
  const next = afterTurn(q, { error, stopped: byUser || !messages?.length || wasStopped(messages) });
  if (!next.send) { useQueue.getState().hold(chatId, next.held); return; }
  const { id, text } = next.send;
  // Taken out first, so that no second end of a turn can send it again.
  useQueue.getState().remove(chatId, id);
  noteSend(chatId, text);
  useChats.getState().setRunning(chatId, true);
  try {
    await api.sendMessage(chatId, text);
  } catch (e) {
    const busy = beaten(errText(e));
    if (!busy) useChats.getState().setRunning(chatId, false);
    patch(chatId, (now) => ({ items: [{ id, text }, ...now.items], held: busy ? now.held : "failed" }));
  }
}

/** Follows the turns for the whole session, also while another page is open. */
function listen() {
  if (listening) return;
  listening = true;
  events.onChatDone((d) => { void turnEnded(d.chatId, d.error); }).catch(() => { listening = false; });
}
