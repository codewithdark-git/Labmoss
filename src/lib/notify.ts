// Desktop notifications, only while the Labmoss window is not focused:
//  - a background (notice) turn finished with a real report (not NOTHING_NEW),
//  - a chat has been waiting for an approval for 6 s, and again when it pauses because nobody answered,
//  - a run failed.
// Controlled by the "ui.notifications" setting (default on), read at send time so a
// Settings toggle applies immediately.
import { isPermissionGranted, requestPermission, sendNotification } from "@tauri-apps/plugin-notification";
import { api, events, type Message, type Run } from "./api";
import { createElement } from "react";
import { toast } from "sonner";
import { Moss } from "../components/mission/Presence";
import { findChat, openRunAnywhere, runLabel, useLive } from "./status";
import { useApp } from "./store";
import { waitsForAnswer } from "./chatFacts";

export const NOTHING_NEW = "NOTHING_NEW";
const APPROVAL_GRACE_MS = 6000;

/** Text the assistant wrote in a message (text parts only). */
export function messageText(m: Message): string {
  return m.parts.map((p) => (p.type === "text" ? p.text : "")).join("").trim();
}

/** True when an assistant reply is the "nothing to report" sentinel. */
export function isNothingNew(m: Message): boolean {
  return m.role === "assistant" && messageText(m) === NOTHING_NEW && !m.parts.some((p) => p.type === "tool");
}

/** Markdown-ish text flattened to one line for a notification body. */
export function plainSnippet(text: string, max = 120): string {
  const t = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/[*_~>|]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > max ? t.slice(0, max - 1).trimEnd() + "…" : t;
}

/**
 * The report of the most recent turn if that turn was a notice delivery (its user message
 * is hidden). Returns null for user turns, NOTHING_NEW replies and empty replies.
 */
export function noticeReport(messages: Message[]): string | null {
  let u = -1;
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === "user") { u = i; break; }
  if (u < 0 || !messages[u].hidden) return null;
  const replies = messages.slice(u + 1).filter((m) => m.role === "assistant");
  if (!replies.length || replies.every(isNothingNew)) return null;
  const text = replies.map(messageText).filter((t) => t && t !== NOTHING_NEW).join("\n").trim();
  return text || null;
}

async function enabled(): Promise<boolean> {
  try {
    const s = await api.getSettings();
    return s["ui.notifications"] !== false;
  } catch {
    return true;
  }
}

let permission: Promise<boolean> | null = null;
function ensurePermission(): Promise<boolean> {
  if (!permission) {
    permission = (async () => {
      try {
        if (await isPermissionGranted()) return true;
        return (await requestPermission()) === "granted";
      } catch {
        return false;
      }
    })();
    // A denial is re-checked next time (the user may allow it in Windows settings).
    permission.then((ok) => { if (!ok) permission = null; });
  }
  return permission;
}

const unfocused = () => typeof document !== "undefined" && !document.hasFocus();

/** Send a notification if the window is unfocused, the setting is on and Windows allows it. */
export async function notify(title: string, body: string) {
  if (!unfocused()) return;
  if (!(await enabled())) return;
  if (!(await ensurePermission())) return;
  if (!unfocused()) return; // the user came back while we were checking
  try { sendNotification({ title, body }); } catch { /* notifications are best effort */ }
}

async function chatTitle(chatId: string) {
  const c = await findChat(chatId).catch(() => null);
  return c?.title?.trim() || "Chat";
}

/** Wire the notification triggers. Returns a cleanup function. */
export function startNotifications(): () => void {
  const approvalTimers = new Map<string, number>();
  const failedRuns = new Set<string>();
  const unsubs: Promise<() => void>[] = [];

  unsubs.push(events.onChatDone(async (d) => {
    if (d.error || !unfocused()) return;
    try {
      const msgs = await api.getMessages(d.chatId);
      const report = noticeReport(msgs);
      if (report) await notify(`Labmoss · ${await chatTitle(d.chatId)}`, plainSnippet(report));
    } catch { /* best effort */ }
  }));

  unsubs.push(events.onChatStatus((s) => {
    const t = approvalTimers.get(s.chatId);
    if (s.state !== "waiting_approval") {
      if (t) { window.clearTimeout(t); approvalTimers.delete(s.chatId); }
      if (waitsForAnswer(s)) void chatTitle(s.chatId).then((title) => notify(`Labmoss · ${title}`, plainSnippet(`Paused. ${s.message}`)));
      return;
    }
    if (t) return;
    approvalTimers.set(s.chatId, window.setTimeout(async () => {
      approvalTimers.delete(s.chatId);
      if (useLive.getState().byChat[s.chatId]?.state !== "waiting_approval") return;
      let what = "an action";
      try {
        const msgs = await api.getMessages(s.chatId);
        for (let i = msgs.length - 1; i >= 0 && what === "an action"; i--) {
          const p = msgs[i].parts.find((x) => x.type === "tool" && x.status === "pending_approval");
          if (p && p.type === "tool") what = p.name;
        }
      } catch { /* keep generic wording */ }
      await notify(`Labmoss · ${await chatTitle(s.chatId)}`, `The agent is waiting for your approval to run ${what}.`);
    }, APPROVAL_GRACE_MS));
  }));

  // In the app: a run that was live in this session and ends gets a toast with a way to it, unless its
  // page is already open. Only runs seen live here, so old runs never toast on start.
  const liveRuns = new Set<string>();
  const toasted = new Set<string>();
  unsubs.push(events.onRunUpdate(async (r: Run) => {
    if (r.status === "running" || r.status === "queued") { liveRuns.add(r.id); return; }
    if (!liveRuns.has(r.id) || toasted.has(r.id) || unfocused()) return;
    if (r.status !== "failed" && r.status !== "succeeded" && r.status !== "diverged" && r.status !== "cancelled") return;
    toasted.add(r.id);
    const app = useApp.getState();
    if (app.view === "runs" && app.runId === r.id) return;
    if (!(await enabled())) return;
    const what = plainSnippet(runLabel(r) || r.command, 80);
    const icon = createElement(Moss, { mood: r.status === "succeeded" ? "cheer" : r.status === "cancelled" ? "sleep" : "upset", className: "size-5" });
    const open = { label: "Open", onClick: () => { void openRunAnywhere(r); } };
    if (r.status === "failed") toast("Run failed", { icon, description: what, action: open });
    else if (r.status === "diverged") toast("Run ended with NaN loss", { icon, description: what, action: open });
    else if (r.status === "cancelled") toast("Run stopped", { icon, description: what, action: open });
    else toast("Run finished", { icon, description: what, action: open });
  }));

  unsubs.push(events.onRunUpdate(async (r: Run) => {
    if (r.status !== "failed" || failedRuns.has(r.id)) return;
    failedRuns.add(r.id);
    const what = runLabel(r) || r.command;
    const exit = r.exitCode != null ? ` (exit ${r.exitCode})` : "";
    const where = r.backend === "kaggle" ? "Kaggle" : r.backend === "local" ? "this PC" : r.backend;
    await notify("Labmoss · Run failed", plainSnippet(`${what} on ${where}${exit}`));
  }));

  return () => {
    for (const t of approvalTimers.values()) window.clearTimeout(t);
    approvalTimers.clear();
    for (const u of unsubs) u.then((f) => f()).catch(() => { /* already gone */ });
  };
}
