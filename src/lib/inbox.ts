// What waits for the person, across all projects: questions first, then runs in trouble, then answers
// that nobody has looked at yet.
import type { Chat, ChatStatus, Run } from "./api";
import { waitsForAnswer } from "./chatFacts.ts";
import { askReason } from "./jobs.ts";

export interface InboxItem {
  id: string;
  kind: "approval" | "problem" | "run" | "answer";
  title: string;
  detail: string;
  projectId: string;
  chatId?: string;
  runId?: string;
  /** What putting it away is stored under (runs only). */
  seenKey?: string;
  at: number;
}

/** One trouble of a run. A warning that was put away while the run went on does not hide its failure later. */
const seenKeyOf = (r: Run, live: boolean) => `${r.id}:${live ? `live:${r.facts?.health.level}` : r.status}`;

const DAY = 86_400_000;
const BAD: Record<string, string> = { failed: "Failed", diverged: "Diverged", lost: "Connection lost" };
const ORDER: InboxItem["kind"][] = ["approval", "problem", "run", "answer"];

export function inboxItems(input: {
  chats: Record<string, Chat>;
  byChat: Record<string, ChatStatus>;
  unseen: Record<string, true>;
  runs: Run[];
  live: Record<string, Run>;
  /** Troubles put away or opened by the person (`seenKey`). A bare run id, as stored before, stands for an ended run. */
  seen: ReadonlySet<string>;
  now: number;
  nameOf: (r: Run) => string;
}): InboxItem[] {
  const { chats, byChat, unseen, runs, live, seen, now, nameOf } = input;
  const out: InboxItem[] = [];
  for (const c of Object.values(chats)) {
    const s = byChat[c.id];
    const base = { projectId: c.projectId, chatId: c.id, title: c.title || "New chat", at: s?.updatedAt ?? c.updatedAt };
    if (s?.state === "waiting_approval" || waitsForAnswer(s)) out.push({ ...base, id: `chat:${c.id}`, kind: "approval", detail: askReason(s.message) || "waits for your answer" });
    else if (s?.state === "error") out.push({ ...base, id: `chat:${c.id}`, kind: "problem", detail: s.message || "Stopped with an error" });
    else if (unseen[c.id]) out.push({ ...base, id: `chat:${c.id}`, kind: "answer", detail: "New answer" });
  }
  for (const r of runs) {
    if (!BAD[r.status] || live[r.id] || seen.has(r.id) || seen.has(seenKeyOf(r, false)) || now - (r.endedAt ?? r.createdAt) > 3 * DAY) continue;
    out.push({ id: `run:${r.id}`, kind: "run", projectId: r.projectId, runId: r.id, seenKey: seenKeyOf(r, false), title: nameOf(r), detail: r.facts?.health.level === "bad" ? r.facts.health.text : BAD[r.status] + (r.exitCode ? ` with exit code ${r.exitCode}` : ""), at: r.endedAt ?? r.createdAt });
  }
  for (const r of Object.values(live)) {
    const h = r.facts?.health;
    if (h && (h.level === "bad" || h.level === "warn") && !seen.has(seenKeyOf(r, true))) out.push({ id: `run:${r.id}`, kind: "run", projectId: r.projectId, runId: r.id, seenKey: seenKeyOf(r, true), title: nameOf(r), detail: h.text, at: r.startedAt ?? r.createdAt });
  }
  return out.sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind) || b.at - a.at);
}

const KEY = "lf.inbox.seen";
export function readSeen(): Set<string> {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  } catch { return new Set(); }
}
export function addSeen(keys: string[]): Set<string> {
  const all = [...new Set([...readSeen(), ...keys])].slice(-500);
  try { localStorage.setItem(KEY, JSON.stringify(all)); } catch { /* it only comes back once more */ }
  return new Set(all);
}
