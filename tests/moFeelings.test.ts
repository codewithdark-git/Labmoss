import { test } from "node:test";
import assert from "node:assert/strict";
import { changesAt, feelingAt, freshFelt, landed, noStrokes, petted, shownFeeling, stroke } from "../src/lib/moFeelings.ts";
import { GRAVITY } from "../src/lib/moPhysics.ts";

const from = (height: number) => Math.sqrt(2 * GRAVITY * height);
const T = 1_000_000;
/** The feelings one after the other. */
const line = (f: ReturnType<typeof freshFelt>, now: number) => { const out: unknown[] = []; for (let t = now; out.length < 6; t = changesAt(f, t)) { const is = feelingAt(f, t); out.push(is); if (is == null) break; } return out; };

test("gently put down it is happy, from a height it is dizzy and then upset, and that passes", () => {
  assert.deepEqual(line(landed(freshFelt(T), T, from(60)), T), ["happy", null]);
  assert.deepEqual(line(landed(freshFelt(T), T, from(300)), T), ["oof", "dizzy", "cross", null]);
});

test("thrown hard it is upset for longer", () => {
  const end = (h: number) => landed(freshFelt(T), T, from(h)).line.at(-1)!.until;
  assert.ok(end(900) > end(300) + 3000);
});

test("dropped again and again it hides, and forgets it later", () => {
  let f = freshFelt(T);
  for (let i = 0; i < 3; i++) f = landed(f, T + i * 5000, from(300));
  assert.deepEqual(line(f, T + 10_000), ["oof", "dizzy", "hiding", null]);
  f = landed(f, T + 200_000, from(300));
  assert.equal(line(f, T + 200_000)[2], "cross");
});

test("petting makes up for it, but not while it is dizzy", () => {
  const f = landed(freshFelt(T), T, from(300));
  assert.equal(feelingAt(petted(f, T + 1000), T + 1000), "dizzy");
  const g = petted(f, T + 4000);
  assert.deepEqual(line(g, T + 4000), ["pleased", null]);
  assert.equal(g.drops.length, 0);
});

test("a soft landing does not end the sulking", () => {
  const f = landed(freshFelt(T), T, from(300));
  assert.equal(feelingAt(landed(f, T + 4000, from(40)), T + 4000), "cross");
});

test("left alone it gets bored, then sleeps", () => {
  const f = freshFelt(T);
  assert.equal(feelingAt(f, T + 10_000), null);
  assert.equal(feelingAt(f, changesAt(f, T)), "bored");
  assert.equal(feelingAt(f, T + 6 * 60_000), "asleep");
  assert.equal(changesAt(f, T + 6 * 60_000), Infinity);
});

test("a failure or a question is never hidden by a feeling", () => {
  for (const mood of ["upset", "ask", "worse"] as const) {
    for (const f of ["happy", "cross", "hiding", "pleased", "bored", "asleep"] as const) assert.equal(shownFeeling(f, mood), null);
    assert.equal(shownFeeling("oof", mood), "oof");
  }
  assert.equal(shownFeeling("asleep", "grow"), null);
  assert.equal(shownFeeling("cross", "up"), "cross");
});

test("back and forth is petting, passing by is not", () => {
  const s = noStrokes();
  assert.equal([0, 20, 40, 60, 80, 100].some((x, i) => stroke(s, x, T + i * 50)), false);
  const p = noStrokes();
  assert.equal([0, 20, 0, 20, 0, 20].some((x, i) => stroke(p, x, T + i * 120)), true);
  const slow = noStrokes();
  assert.equal([0, 20, 0, 20, 0, 20].some((x, i) => stroke(slow, x, T + i * 1500)), false);
});
