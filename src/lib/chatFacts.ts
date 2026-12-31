// Small readings of a chat that the page shows as words or buttons. Pure, tested in tests/chatFacts.test.ts.
import type { ChatStatus, Message, Part, ResearchGoal, ResearchOverview } from "./api";
import { launchedRun } from "./steps.ts";

export const DEFAULT_BUDGET = 20;

/** Runs of the AutoResearch budget this chat has used, and whether any are left. */
export function budgetOf(chatId: string, goal: ResearchGoal | null | undefined, overview: ResearchOverview | null): { used: number; budget: number; spent: boolean } {
  const recorded = overview?.experiments.filter((e) => e.chatId === chatId).length ?? 0;
  // Finished runs that nobody described yet count too (0.6.1 sent no chatRuns).
  const used = Math.max(overview?.chatRuns?.[chatId] ?? 0, recorded);
  const budget = goal?.maxRuns ?? DEFAULT_BUDGET;
  return { used, budget, spent: used >= budget };
}

const RUN_ID = /\brun_[A-Za-z0-9_]+/;
/** The run a chat waits for, named in its status. */
export const waitedRun = (s?: Pick<ChatStatus, "state" | "message"> | null): string | null =>
  (s?.state === "waiting_run" ? RUN_ID.exec(s.message ?? "")?.[0] : null) ?? null;

/** Nobody answered an approval for a while: the chat says paused, but the turn still waits for the answer. */
export const waitsForAnswer = (s?: Pick<ChatStatus, "state" | "message"> | null): boolean =>
  s?.state === "paused" && /^Waiting for your answer/i.test(s.message ?? "");

/** The run the last answer is about: the one it launched, or the one whose report it got. */
export function lastRunOf(messages: Message[]): string | null {
  for (let i = messages.length - 1; i >= Math.max(0, messages.length - 2); i--) {
    const m = messages[i];
    if (m.role === "user" && !m.hidden) return null;
    for (const p of m.parts.slice().reverse()) {
      if (p.type === "notice" && p.kind === "terminal" && p.runId) return p.runId;
      const launched = p.type === "tool" ? launchedRun(p) : null;
      if (launched) return launched;
    }
  }
  return null;
}

/** What an edit says when the file it saved no longer parses, on one line; null when it is fine. */
export function syntaxErrorOf(p: Extract<Part, { type: "tool" }>): string | null {
  const out = p.status === "done" ? (p.output ?? "").trimStart() : "";
  if (!/^Saved, but the file has a syntax error/i.test(out)) return null;
  const line = out.split(/\r?\n/)[0].trim();
  return line.length > 300 ? `${line.slice(0, 299)}…` : line;
}

/** A path that keeps its file name and its first folder: "D:\work\…\models\train.py". */
export function midPath(path: string, max = 56): string {
  if (path.length <= max) return path;
  const sep = path.includes("\\") ? "\\" : "/";
  const parts = path.split(sep);
  const name = parts.pop() ?? "";
  // The drive alone says little: keep the folder after it too, when there is room.
  let head = parts.slice(0, /^[a-z]:$/i.test(parts[0] ?? "") || parts[0] === "" ? 2 : 1).join(sep);
  let tail = name;
  const fits = (t: string, h = head) => `${h}${sep}…${sep}${t}`.length <= max;
  if (!fits(tail)) head = parts[0] ?? "";
  if (!fits(tail)) return `…${sep}${name}`;
  for (let i = parts.length - 1; i > 0 && fits(`${parts[i]}${sep}${tail}`); i--) tail = `${parts[i]}${sep}${tail}`;
  return `${head}${sep}…${sep}${tail}`;
}
