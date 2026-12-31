// When a queued message may go out. Pure, tested in tests/queueRules.test.ts.
import type { Message } from "./api";

export interface Queued { id: string; text: string }
/** One chat's queue. `held`: why it waits for the user's click instead of going out after the turn. */
export interface ChatQueue { items: Queued[]; held: "stopped" | "error" | "failed" | null }

export const HELD_TEXT: Record<NonNullable<ChatQueue["held"]>, string> = {
  stopped: "You stopped the agent, so nothing is sent until you choose.",
  error: "The last answer ended with an error, so nothing is sent until you choose.",
  failed: "The last message could not be sent.",
};

/** The turn was stopped by the user: the agent leaves "Stopped." at its end. */
export function wasStopped(messages: Message[]): boolean {
  const last = messages[messages.length - 1];
  const end = last?.role === "assistant" ? last.parts[last.parts.length - 1] : undefined;
  return end?.type === "text" && end.text.trim() === "Stopped.";
}

/** After a turn: the message to send now, or why the queue waits. */
export function afterTurn(q: ChatQueue, turn: { error?: string | null; stopped: boolean }): { send: Queued | null; held: ChatQueue["held"] } {
  if (!q.items.length) return { send: null, held: null };
  if (turn.stopped) return { send: null, held: "stopped" };
  if (turn.error) return { send: null, held: "error" };
  return q.held ? { send: null, held: q.held } : { send: q.items[0], held: null };
}

/** A send refused because another turn began first (a run's report): not a failure, the next end tries again. */
export const beaten = (error: string) => /turn is already running/i.test(error);
