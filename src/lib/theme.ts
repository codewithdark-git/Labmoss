// Light or dark, and the colour theme. Kept in the settings, with a copy in this window's storage so
// the first frame already has the right colours.
import { PALETTES } from "./palettes";

export type Mode = "system" | "light" | "dark";
const KEY = "labmoss.look";

export const asMode = (v: unknown): Mode => (v === "light" || v === "dark" ? v : "system");
export const asPalette = (v: unknown): string => PALETTES.find((p) => p.id === v)?.id ?? PALETTES[0].id;

export function applyLook(mode: Mode, palette: string) {
  const d = document.documentElement.dataset;
  if (mode === "system") delete d.theme;
  else d.theme = mode;
  d.palette = palette;
  try { localStorage.setItem(KEY, JSON.stringify({ mode, palette })); } catch { /* only the copy for the next start */ }
}

export function applyStoredLook() {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "null") as { mode?: unknown; palette?: unknown } | null;
    if (v) applyLook(asMode(v.mode), asPalette(v.palette));
  } catch { /* the settings set it a moment later */ }
}

const PARTS = ["home", "runs", "research", "papers", "skills", "settings"] as const;
export type Part = (typeof PARTS)[number];
/** The colour of one part of the app, for `.lf-tile` and icons. */
export const partColor = (p: Part) => `var(--lf-part-${p})`;
/** A steady colour for a project, from its id. */
export function projectColor(id: string) {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return partColor(PARTS[h % PARTS.length]);
}
