// A one-way line from anywhere in a chat (the selection toolbar's Ask, an empty state's
// suggestion) into that chat's composer. The composer takes the request, puts the text in its
// field (quote first, then the question) and focuses it; `send: true` sends it at once, but only
// when the box was empty (text the user typed or attached is never sent along unasked).
import { create } from "zustand";

export interface ComposerRequest { id: number; chatId: string | null; text: string; send?: boolean; /** When it was asked: an old one is never sent by itself. */ at: number }
/** A message that failed to send from the composer of `chatId` went through another way (Retry). */
export interface ComposerSent { id: number; chatId: string; text: string }

interface Bridge {
  request: ComposerRequest | null;
  /** Ask the composer of `chatId` (null: the home prompt) to take `text`. */
  insert: (chatId: string | null, text: string, opts?: { send?: boolean }) => void;
  /** Called by the composer once it has taken the request. */
  take: (id: number) => void;
  sent: ComposerSent | null;
  /**
   * Tell the composer of `chatId` that `text` (the whole message, as it was handed to onSend) has
   * been sent: if its box still holds that failed message, it clears it as after its own send.
   */
  markSent: (chatId: string, text: string) => void;
  /** Called by the composer once it has handled `sent`. */
  takeSent: (id: number) => void;
}

let seq = 0;
export const useComposerBridge = create<Bridge>((set, get) => ({
  request: null,
  insert: (chatId, text, opts) => set({ request: { id: ++seq, chatId, text, send: opts?.send, at: Date.now() } }),
  take: (id) => { if (get().request?.id === id) set({ request: null }); },
  sent: null,
  markSent: (chatId, text) => set({ sent: { id: ++seq, chatId, text } }),
  takeSent: (id) => { if (get().sent?.id === id) set({ sent: null }); },
}));

/** "> quoted line" for each line of a selection, then a blank line. */
export const quoteBlock = (text: string) => text.trim().split("\n").map((l) => `> ${l}`).join("\n") + "\n\n";
