import { test } from "node:test";
import assert from "node:assert/strict";
import { goalPerch, homePerch, landing, nextAct, nextBeat, propFor, restFor, sayFor, wanted, wayTo, type Perch } from "../src/lib/companion.ts";
import type { Mood } from "../src/lib/mood.ts";

const box: Perch = { left: 100, right: 500, top: 600, kind: "box" }, card: Perch = { left: 100, right: 500, top: 300, kind: "ask" };
const chart: Perch = { left: 700, right: 900, top: 400, kind: "chart" };
const s = (mood: Mood, more = {}) => ({ mood, feeling: null, calm: false, busy: false, ...more });

test("Mo holds what fits the step", () => {
  assert.equal(propFor("grow", "Editing a file", false), "laptop");
  assert.equal(propFor("grow", "Searching papers", false), "lens");
  assert.equal(propFor("rest", "", true), "hourglass");
  assert.equal(propFor("upset", "Editing", false), null);
});

test("Mo goes where the news is and stays when it is there", () => {
  const ask = wanted({ mood: "ask", waiting: false, newBest: true });
  assert.equal(goalPerch([box, card, chart], 0, 200, 600, ask), 1);
  assert.equal(goalPerch([box, card, chart], 1, 200, 300, ask), null);
  assert.equal(goalPerch([box, card, chart], 0, 200, 600, wanted({ mood: "up", waiting: false, newBest: true })), 2);
  assert.equal(goalPerch([chart, box], 0, 700, 400, wanted({ mood: "rest", waiting: true, newBest: false })), 1);
  assert.equal(goalPerch([box, card], 0, 200, 600, wanted({ mood: "rest", waiting: false, newBest: false })), null);
  assert.equal(homePerch([card, box]), 1);
  assert.equal(homePerch([card, chart]), 1);
  assert.equal(homePerch([]), null);
});

test("put down, Mo stands under the hand or at the nearest place", () => {
  assert.deepEqual(landing([box, card], 200, 100), { i: 1, x: 200 });
  assert.deepEqual(landing([box, card], 200, 400), { i: 0, x: 200 });
  assert.deepEqual(landing([box], 900, 650), { i: 0, x: 500 });
  assert.equal(landing([], 1, 1), null);
});

test("it jumps near, climbs up and glides down", () => {
  assert.equal(wayTo({ x: 200, y: 600 }, { ...card, top: 500 }), "jump");
  assert.equal(wayTo({ x: 200, y: 600 }, card), "climb");
  assert.equal(wayTo({ x: 200, y: 300 }, box), "glide");
});

test("Mo never leaves its edge by walking, and stays put when upset, asking, sulking or calm", () => {
  for (const mood of ["upset", "sleep", "ask", "worse"] as const) assert.equal(nextAct(s(mood), [box], 0, 200, [0.4, 0.5]).do, "stay");
  assert.equal(nextAct(s("rest", { calm: true }), [box, card], 0, 200, [0.9, 0.5]).do, "stay");
  assert.equal(nextAct(s("rest", { feeling: "cross" }), [box, card], 0, 200, [0.9, 0.5]).do, "stay");
  for (let i = 0; i <= 10; i++) for (const mood of ["rest", "grow"] as const) {
    const n = nextAct(s(mood), [box], 0, 490, [mood === "rest" ? 0.4 : 0.8, i / 10]);
    assert.ok(n.do === "walk" && n.x >= 100 && n.x <= 500);
  }
  assert.deepEqual(nextAct(s("rest"), [box, card], 0, 200, [0.9, 0.99]), { do: "hop", perch: 1 });
  // While somebody types it never goes to another place.
  for (let i = 0; i < 20; i++) assert.notEqual(nextAct(s("rest", { busy: true }), [box, card], 0, 200, [i / 20, 0.5]).do, "hop");
});

test("at most a few movements a minute while somebody works", () => {
  assert.ok(restFor(true, 0) >= 20_000);
  assert.ok(restFor(false, 0) >= 10_000);
});

test("every small motion ends and is followed by a pause", () => {
  for (const mood of ["rest", "grow", "ask", "upset", "sleep", "cheer"] as const) for (const prop of [null, "laptop", "hourglass"] as const) for (let i = 0; i < 20; i++) {
    const b = nextBeat({ mood, feeling: null, prop, act: "stand" }, [i / 20, i / 20]);
    assert.ok(b.ms <= 3000 && b.after >= 1500);
  }
});

test("Mo speaks only when something changed", () => {
  assert.equal(sayFor("up", "up", "loss still falling"), null);
  assert.equal(sayFor("up", "flat", "Loss flat for 400 steps"), "Loss flat for 400 steps");
  assert.equal(sayFor("grow", "ask", ""), "I need your answer here.");
});
