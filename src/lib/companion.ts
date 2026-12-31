// How Mo, the moss creature that lives in the app, decides what to do. Mo only acts out what is true: the state of
// the job, what the agent's current step is, and how the run's numbers go. Pure, tested in tests/companion.test.ts.
import type { Mood } from "./mood";
import type { Feeling } from "./moFeelings";

/** What Mo holds: a laptop while the agent writes, a lens while it looks for something, a glass of sand while it waits. */
export type Prop = "laptop" | "lens" | "hourglass" | null;

export function propFor(mood: Mood, step: string, waiting: boolean): Prop {
  if (waiting) return "hourglass";
  if (mood !== "grow") return null;
  if (/search|look|read|check|list|find|compar|paper|fetch|open|review|inspect/i.test(step)) return "lens";
  return "laptop";
}

/** What an edge belongs to: an open question, a run, a chart of results, the message box, another card, the side panel,
 *  a row of the sidebar, or the bottom of the window. */
export type PerchKind = "ask" | "run" | "chart" | "box" | "card" | "panel" | "row" | "floor";
export interface Perch { left: number; right: number; top: number; kind: PerchKind }

const at = (p: Perch, x: number) => Math.min(p.right, Math.max(p.left, x));
const gap = (p: Perch, x: number, y: number) => Math.hypot(at(p, x) - x, p.top - y);

/** Where the news is: the question, the results after a new best, the run it waits for. Empty: anywhere is fine. */
export function wanted(s: { mood: Mood; waiting: boolean; newBest: boolean }): PerchKind[] {
  if (s.mood === "ask") return ["ask", "box"];
  if (s.newBest) return ["chart", "box"];
  if (s.waiting) return ["run", "card", "box"];
  return [];
}

/** The nearest edge of the first kind there is. Null: nothing to go to, or it is there already. */
export function goalPerch(perches: Perch[], now: number | null, x: number, y: number, kinds: PerchKind[]): number | null {
  for (const kind of kinds) {
    if (now != null && perches[now]?.kind === kind) return null;
    let best: number | null = null;
    perches.forEach((p, i) => { if (p.kind === kind && (best == null || gap(p, x, y) < gap(perches[best], x, y))) best = i; });
    if (best != null) return best;
  }
  return null;
}

/** Where it lives when nothing is going on: the message box, else the lowest edge. */
export function homePerch(perches: Perch[]): number | null {
  if (!perches.length) return null;
  const box = perches.findIndex((p) => p.kind === "box");
  return box >= 0 ? box : perches.reduce((best, p, i) => (p.top > perches[best].top ? i : best), 0);
}

/** Where Mo lands when it is put down without motion: the first edge under the hand, else the nearest one. */
export function landing(perches: Perch[], x: number, y: number): { i: number; x: number } | null {
  if (!perches.length) return null;
  const under = perches.map((p, i) => ({ p, i })).filter(({ p }) => x >= p.left && x <= p.right && p.top >= y - 8).sort((a, b) => a.p.top - b.p.top)[0];
  if (under) return { i: under.i, x };
  const i = perches.reduce((best, p, k) => (gap(p, x, y) < gap(perches[best], x, y) ? k : best), 0);
  return { i, x: at(perches[i], x) };
}

/** How to get to an edge: a jump when it is near, a climb up its side, or down under a leaf. */
export function wayTo(from: { x: number; y: number }, to: Perch): "jump" | "climb" | "glide" {
  const dy = to.top - from.y, dx = Math.abs(at(to, from.x) - from.x);
  if (dy < -170) return "climb";
  if (dy > 200 || dx > 420) return "glide";
  return "jump";
}

export type Next = { do: "walk"; x: number } | { do: "hop"; perch: number } | { do: "sit" | "dangle" | "peek" | "look" | "stay" };
/** The next small thing to do on its own. `dice` are two numbers from 0 to 1. `busy`: the person types or reads. */
export function nextAct(s: { mood: Mood; feeling: Feeling | null; calm: boolean; busy: boolean }, perches: Perch[], here: number, x: number, dice: [number, number]): Next {
  // Upset, asleep or with a question open, it stays where it is.
  if (s.calm || s.mood === "upset" || s.mood === "sleep" || s.mood === "ask" || s.mood === "worse") return { do: "stay" };
  if (s.feeling === "cross" || s.feeling === "hiding" || s.feeling === "asleep" || s.feeling === "dizzy" || s.feeling === "oof") return { do: "stay" };
  const p = perches[here];
  if (!p) return { do: "stay" };
  const [a, b] = dice;
  if (s.feeling === "bored") return { do: a < 0.4 ? "dangle" : a < 0.7 ? "sit" : a < 0.85 ? "peek" : "look" };
  // At work it works, and beside somebody who works it keeps still; it moves over a little now and then.
  if (s.mood === "grow" || s.busy) {
    if (a > 0.78) return { do: "walk", x: at(p, x + (b - 0.5) * 180) };
    return { do: s.mood === "grow" || a < 0.3 ? "stay" : a < 0.55 ? "sit" : "dangle" };
  }
  if (perches.length > 1 && a > 0.72) return { do: "hop", perch: (here + 1 + Math.floor(b * (perches.length - 1))) % perches.length };
  if (a > 0.5) return { do: (["dangle", "sit", "look", "peek"] as const)[Math.min(3, Math.floor(b * 4))] };
  if (a > 0.2) return { do: "walk", x: at(p, p.left + b * (p.right - p.left)) };
  return { do: "stay" };
}
/** Milliseconds to the next one. Never more than two or three a minute while somebody works at the screen. */
export const restFor = (busy: boolean, dice: number) => (busy ? 28_000 + dice * 26_000 : 11_000 + dice * 15_000);

/** The small motions of a body that stands still. Each runs once and ends, so that nothing moves in between. */
export type Beat = "blink" | "blink2" | "glance" | "breathe" | "work" | "wave" | "sigh" | "turn";
export function nextBeat(s: { mood: Mood; feeling: Feeling | null; prop: Prop; act: string }, dice: [number, number]): { beat: Beat; ms: number; after: number } {
  const [a, b] = dice;
  const wait = (from: number, to: number) => from + b * (to - from);
  if (s.act === "stand" && !s.feeling) {
    if (s.mood === "ask") return a < 0.6 ? { beat: "wave", ms: 1700, after: wait(4500, 9000) } : { beat: "blink", ms: 180, after: wait(1500, 3500) };
    if (s.prop === "hourglass" && a < 0.2) return { beat: "turn", ms: 1300, after: wait(5000, 9000) };
    if (s.prop && a < 0.6) return { beat: "work", ms: 2400, after: wait(1500, 5000) };
  }
  if ((s.mood === "upset" || s.mood === "worse") && a < 0.4) return { beat: "sigh", ms: 2600, after: wait(4000, 9000) };
  if (s.mood === "sleep" || s.feeling === "asleep" || s.feeling === "hiding") return { beat: "breathe", ms: 3000, after: wait(2500, 5000) };
  if (a < 0.5) return { beat: "blink", ms: 180, after: wait(1800, 6000) };
  if (a < 0.6) return { beat: "blink2", ms: 420, after: wait(2500, 6500) };
  if (a < 0.78) return { beat: "glance", ms: 1500, after: wait(2000, 6000) };
  return { beat: "breathe", ms: 2800, after: wait(1500, 5000) };
}

/** One short line for a change Mo has something to say about. Null when it is not worth a word. */
export function sayFor(before: Mood | null, now: Mood, fact: string): string | null {
  if (before === now) return null;
  if (now === "ask") return "I need your answer here.";
  if (now === "upset" || now === "worse" || now === "flat" || now === "up" || now === "down" || now === "cheer") return fact || null;
  return null;
}
