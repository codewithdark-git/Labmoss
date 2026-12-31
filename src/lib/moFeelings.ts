// What Mo feels about what is done to it: dropped, thrown, petted, left alone. These feelings pass by themselves, and
// they never hide the news about the work (lib/mood.ts), which its stalks always show. Pure, tested in tests/moFeelings.test.ts.
import type { Mood } from "./mood";
import { fellFor } from "./moPhysics.ts";

export type Feeling =
  /** Set down gently. */ | "happy"
  /** The moment of a hard landing. */ | "oof"
  /** Sits with turning eyes and stars. */ | "dizzy"
  /** Upset with the person: turned away, arms crossed. */ | "cross"
  /** Too much of it: down in its moss. */ | "hiding"
  /** Petted. */ | "pleased"
  /** Left alone: sits, looks around. */ | "bored"
  /** Left alone for long. */ | "asleep";

export interface Felt { /** What comes one after the other, each until its time. */ line: { feeling: Feeling; until: number }[]; /** When it was dropped hard lately. */ drops: number[]; /** When it was last touched or the app used. */ used: number }
export const freshFelt = (now: number): Felt => ({ line: [], drops: [], used: now });

const chain = (now: number, ...parts: [Feeling, number][]): Felt["line"] => {
  let t = now;
  return parts.map(([feeling, ms]) => ({ feeling, until: (t += ms) }));
};

/** Falls from a height in pixels: up to this it is a nice landing, from the next one it was thrown. */
export const SOFT = 150, HARD = 560;
const LATELY = 70_000;

/** It came down with `speed` (the hardest knock on the way counts, a wall too). */
export function landed(f: Felt, now: number, speed: number): Felt {
  const fell = fellFor(speed);
  if (fell < SOFT) {
    // Still upset from before: a gentle hand does not undo it at once.
    const sulks = feelingAt(f, now) === "cross" || feelingAt(f, now) === "hiding";
    return { ...f, used: now, line: sulks ? f.line : fell > 4 ? chain(now, ["happy", 1500]) : f.line };
  }
  const drops = [...f.drops.filter((t) => now - t < LATELY), now];
  if (drops.length >= 3) return { used: now, drops, line: chain(now, ["oof", 520], ["dizzy", 1700], ["hiding", 15_000]) };
  if (fell >= HARD) return { used: now, drops, line: chain(now, ["oof", 720], ["dizzy", 3800], ["cross", 11_000]) };
  return { used: now, drops, line: chain(now, ["oof", 520], ["dizzy", 2300], ["cross", 6000]) };
}

/** Petted. It makes up at once, but a dizzy head needs its time. */
export function petted(f: Felt, now: number): Felt {
  const is = feelingAt(f, now);
  if (is === "oof" || is === "dizzy") return f;
  return { used: now, drops: is === "cross" || is === "hiding" ? [] : f.drops, line: chain(now, ["pleased", 3000]) };
}

const BORED = 75_000, ASLEEP = 5 * 60_000;
export function feelingAt(f: Felt, now: number): Feeling | null {
  const first = f.line.find((p) => now < p.until);
  if (first) return first.feeling;
  const alone = now - f.used;
  return alone > ASLEEP ? "asleep" : alone > BORED ? "bored" : null;
}
/** When `feelingAt` will next give something else; for one timer instead of looking all the time. */
export function changesAt(f: Felt, now: number): number {
  const first = f.line.find((p) => now < p.until);
  if (first) return first.until;
  const alone = now - f.used;
  return alone <= BORED ? f.used + BORED + 1 : alone <= ASLEEP ? f.used + ASLEEP + 1 : Infinity;
}

/** Facts first: with a failure or an open question only the knock itself shows, and boredom only when there is no work. */
export function shownFeeling(feeling: Feeling | null, mood: Mood): Feeling | null {
  if (!feeling || feeling === "oof" || feeling === "dizzy") return feeling;
  if (mood === "ask" || mood === "upset" || mood === "worse") return null;
  if (feeling === "bored" || feeling === "asleep") return mood === "rest" ? feeling : null;
  return feeling;
}

/** Petting: the pointer goes back and forth over it. */
export interface Strokes { x: number; dir: number; turns: number; at: number }
export const noStrokes = (): Strokes => ({ x: NaN, dir: 0, turns: 0, at: 0 });
/** True once it went over three times; `s` then starts again. */
export function stroke(s: Strokes, x: number, now: number): boolean {
  if (now - s.at > 900 || Number.isNaN(s.x)) { s.x = x; s.dir = 0; s.turns = 0; s.at = now; return false; }
  const d = x - s.x;
  if (Math.abs(d) < 9) return false;
  const dir = Math.sign(d);
  if (dir !== s.dir) { s.turns++; s.dir = dir; }
  s.x = x; s.at = now;
  if (s.turns < 4) return false;
  Object.assign(s, noStrokes());
  return true;
}

/** What it says when it is picked up or let go too often; mostly nothing. */
export function feelingWord(feeling: Feeling | null): string | null {
  return feeling === "cross" ? "Hmph. That was high." : feeling === "hiding" ? "I stay in here for a bit." : feeling === "dizzy" ? "Everything turns." : null;
}
