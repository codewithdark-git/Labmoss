// What Mo finds in the window: the edges it can stand on and what it would cover there. Reads the page, changes nothing.
import type { Perch, PerchKind } from "../../lib/companion";

export const SIZE = 56;
/** Room for Mo to one side of the middle of its feet. */
const HALF = SIZE / 2;
const TITLE_BAR = 44;

export interface Place extends Perch { /** Null: the bottom of the window. */ el: HTMLElement | null }

/** Marked edges, and the cards of the chat that come from the component library. */
const EDGES = "[data-perch], [data-slot=table], [data-slot=research-progress], [data-slot=subagent]";
const KINDS: PerchKind[] = ["ask", "run", "chart", "box", "card", "panel", "row"];
const kindOf = (el: HTMLElement): PerchKind => KINDS.find((k) => k === el.dataset.perch) ?? "card";
export const floorPlace = (): Place => ({ left: HALF, right: window.innerWidth - HALF, top: window.innerHeight - 2, kind: "floor", el: null });

/** The first thing at a point that is not Mo. */
const under = (x: number, y: number) => document.elementsFromPoint(x, y).find((e) => !e.closest("[data-mo]")) ?? null;

/** The edge of an element as it is now; null when it is gone, too small, or not to be seen. */
export function placeOf(el: HTMLElement): Place | null {
  if (!el.isConnected) return null;
  const r = el.getBoundingClientRect();
  // The panels begin right under the title bar: there it stands a little lower, so that its head stays in the window.
  const kind = kindOf(el), panel = kind === "panel", top = panel ? r.top + 5 : r.top;
  if (r.width < 150 || r.height < 12 || (panel ? top < SIZE - 8 : top < SIZE + TITLE_BAR) || top > window.innerHeight - 14) return null;
  return { left: Math.max(HALF, r.left + HALF + 2), right: Math.min(window.innerWidth - HALF, r.right - HALF - 2), top, kind, el };
}
/** Not scrolled away under something else. */
const seen = (p: Place, x = (p.left + p.right) / 2) => { const at = under(x, p.top + 6); return !at || !p.el || p.el.contains(at) || at.contains(p.el); };

/** Every edge in view, with the bottom of the window at the end. */
export function places(): Place[] {
  const out: Place[] = [];
  for (const el of document.querySelectorAll<HTMLElement>(EDGES)) {
    const p = placeOf(el);
    if (p && p.right > p.left && seen(p)) out.push(p);
  }
  out.push(floorPlace());
  return out;
}

/** A dialog is open: Mo is away then. */
export const dialogOpen = () => !!document.querySelector("[data-slot=dialog-content], [aria-modal=true], dialog[open]");

const CONTROL = "button, a, input, textarea, select, [role=button], [role=tab], [role=menuitem], [role=separator], [contenteditable=true], label";
/** The point lies on words, not only in the box of a paragraph. */
function onWords(el: Element, x: number, y: number): boolean {
  for (const n of el.childNodes) {
    if (n.nodeType !== Node.TEXT_NODE || !n.textContent?.trim()) continue;
    const range = document.createRange();
    range.selectNodeContents(n);
    for (const r of range.getClientRects()) if (x >= r.left - 3 && x <= r.right + 3 && y >= r.top - 2 && y <= r.bottom + 2) return true;
  }
  return false;
}
/** What Mo hides when its feet are here. */
export function covers(x: number, top: number): "control" | "text" | null {
  let text = false;
  for (const dy of [7, 21, 36]) for (const dx of [-19, 0, 19]) {
    const el = under(x + dx, top - dy);
    if (!el) continue;
    if (el.closest(CONTROL)) return "control";
    if (!text && onWords(el, x + dx, top - dy)) text = true;
  }
  return text ? "text" : null;
}
/** The free spot on an edge that is nearest to `x`; null when there is none. */
export function freeSpot(p: Place, x: number): number | null {
  const from = Math.min(p.right, Math.max(p.left, x));
  for (let d = 0; d <= p.right - p.left; d += 26) {
    for (const at of d ? [from + d, from - d] : [from]) {
      if (at < p.left || at > p.right || (p.el && !seen(p, at))) continue;
      if (!covers(at, p.top)) return at;
    }
  }
  return null;
}
