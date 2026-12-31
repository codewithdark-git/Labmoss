// Where the user was when Labmoss closed: the page, the project, the chat or run. Only what to show; opening
// a chat never starts or sends anything.
import type { View } from "./store";

const KEY = "lf.place";
const IN_PROJECT: View[] = ["chat", "runs", "research", "project-settings"];
const KEPT: View[] = [...IN_PROJECT, "dashboard", "literature", "skills"];

export interface Place { view: View; projectId: string | null; projectOpen: boolean; chatId: string | null; runId: string | null }

/** A saved place that still exists: its project may be gone. */
export function readPlace(saved: string | null, projectIds: string[]): Place | null {
  let v: Partial<Place> | null = null;
  try { v = JSON.parse(saved ?? "null") as Partial<Place> | null; } catch { return null; }
  if (!v || typeof v !== "object" || !v.view || !KEPT.includes(v.view)) return null;
  const id = typeof v.projectId === "string" && projectIds.includes(v.projectId) ? v.projectId : null;
  if (!id && (v.projectOpen || IN_PROJECT.includes(v.view))) return null;
  const text = (x: unknown) => (id && typeof x === "string" ? x : null);
  return { view: v.view, projectId: id, projectOpen: !!v.projectOpen, chatId: text(v.chatId), runId: text(v.runId) };
}

export function lastPlace(projectIds: string[]): Partial<Place> | null {
  let saved: string | null = null;
  try { saved = localStorage.getItem(KEY); } catch { return null; }
  const p = readPlace(saved, projectIds);
  if (!p) return null;
  // Without a project of its own the place leaves the chosen one alone.
  return p.projectId ? p : { view: p.view, projectOpen: false };
}

let written = "";
export function keepPlace(s: Place) {
  if (!KEPT.includes(s.view)) return;
  const text = JSON.stringify({ view: s.view, projectId: s.projectId, projectOpen: s.projectOpen, chatId: s.chatId, runId: s.runId });
  if (text === written) return;
  written = text;
  try { localStorage.setItem(KEY, text); } catch { /* only where the next start opens */ }
}
