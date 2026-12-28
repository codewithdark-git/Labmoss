// The messages of the chat open on the Chat page, for views outside it (the right panel's
// Sources tab). Chat.tsx publishes; readers select what they need.
import { create } from "zustand";
import type { Message } from "./api";

interface Feed { chatId: string | null; messages: Message[]; publish: (chatId: string | null, messages: Message[] | null) => void }

export const useOpenChatFeed = create<Feed>((set) => ({
  chatId: null,
  messages: [],
  publish: (chatId, messages) => set({ chatId, messages: messages ?? [] }),
}));
