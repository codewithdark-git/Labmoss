// The user's own earlier prompts, kept on this PC only (localStorage) for the home prompt's ghost
// completion. Never sent anywhere; capped so it stays small. Prompts that look like they hold a key
// or token are never kept, and the history goes with the chat or project it came from.
const KEY = "lf.promptHistory";
const MAX = 60;
/** Longer prompts are pasted documents, not something to complete from. */
const LONGEST = 600;

export interface PromptEntry { text: string; chatId?: string; projectId?: string }

/** Keys, tokens and private keys people paste into a prompt; such a prompt is not kept. */
const SECRETS: RegExp[] = [
  /\bhf_[A-Za-z0-9]{16,}/,
  /\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}/,
  /\bgh[pousr]_[A-Za-z0-9]{16,}/,
  /\bgithub_pat_[A-Za-z0-9_]{8,}/,
  /\bAKIA[0-9A-Z]{12,}/,
  /\bxox[abprs]-[A-Za-z0-9-]{6,}/,
  /-----BEGIN[A-Z ]*-----/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i,
  /\b[0-9a-f]{32,}\b/i,
];

/** True when the text holds something that looks like a key or token. */
export function looksSecret(text: string): boolean {
  if (SECRETS.some((r) => r.test(text))) return true;
  // A long base64-like run with digits and both cases (not a path or a snake_case name).
  for (const m of text.matchAll(/[A-Za-z0-9+=_-]{32,}/g)) {
    const s = m[0];
    if (/\d/.test(s) && /[a-z]/.test(s) && /[A-Z]/.test(s)) return true;
  }
  return false;
}

function readEntries(): PromptEntry[] {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    if (!Array.isArray(v)) return [];
    // Older lists held plain strings.
    return v.flatMap((x): PromptEntry[] => typeof x === "string" ? [{ text: x }]
      : x && typeof x === "object" && typeof x.text === "string"
        ? [{ text: x.text, ...(typeof x.chatId === "string" ? { chatId: x.chatId } : {}), ...(typeof x.projectId === "string" ? { projectId: x.projectId } : {}) }]
        : []);
  } catch {
    return [];
  }
}

function writeEntries(list: PromptEntry[]) {
  try {
    if (list.length) localStorage.setItem(KEY, JSON.stringify(list));
    else localStorage.removeItem(KEY);
  } catch { /* storage full or off: no suggestions, nothing else */ }
}

/** Newest first. Prompts that look like they hold a secret are dropped, also from older lists. */
export function recallPrompts(): string[] {
  const all = readEntries();
  const kept = all.filter((e) => !looksSecret(e.text));
  // Secret-looking prompts from older lists leave the disk, not just the suggestions.
  if (kept.length !== all.length) writeEntries(kept);
  return kept.map((e) => e.text);
}

/** Newest first, each prompt once. */
export function rememberPrompt(text: string, from?: { chatId?: string | null; projectId?: string | null }) {
  const t = text.trim();
  if (t.length < 4 || t.length > LONGEST || looksSecret(t)) return;
  const entry: PromptEntry = { text: t, ...(from?.chatId ? { chatId: from.chatId } : {}), ...(from?.projectId ? { projectId: from.projectId } : {}) };
  writeEntries([entry, ...readEntries().filter((p) => p.text !== t && !looksSecret(p.text))].slice(0, MAX));
}

/** Drops the prompts written in a chat or a project that is being deleted. */
export function forgetPrompts(of: { chatId?: string; projectId?: string }) {
  if (!of.chatId && !of.projectId) return;
  writeEntries(readEntries().filter((p) => !(of.chatId && p.chatId === of.chatId) && !(of.projectId && p.projectId === of.projectId)));
}

/** Drops every kept prompt (Settings, General). */
export function clearPromptHistory() {
  writeEntries([]);
}

/**
 * The rest of the newest earlier prompt that starts with `text` (case ignored), up to the end of
 * its line. Empty when nothing matches or the text is too short to guess from.
 */
export function completePrompt(text: string, history: string[]): string {
  if (text.trim().length < 3 || text.includes("\n")) return "";
  const lower = text.toLowerCase();
  for (const p of history) {
    if (p.length > text.length && p.toLowerCase().startsWith(lower)) {
      const rest = p.slice(text.length);
      const nl = rest.indexOf("\n");
      return nl < 0 ? rest : rest.slice(0, nl);
    }
  }
  return "";
}
