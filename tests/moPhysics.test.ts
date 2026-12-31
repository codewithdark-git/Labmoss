import { test } from "node:test";
import assert from "node:assert/strict";
import { GRAVITY, HANG, RADIUS, STEP, bodyAt, calm, fellFor, drift, fly, hang, leap, rests, spring, sway, throwSpeed, type Hit, type Ledge } from "../src/lib/moPhysics.ts";

const room = { width: 1000, height: 800 }, floor: Ledge = { left: 0, right: 1000, top: 800 }, shelf: Ledge = { left: 300, right: 500, top: 400 };
const run = (b: ReturnType<typeof bodyAt>, ledges = [floor], seconds = 12) => {
  const hits: NonNullable<Hit>[] = [];
  let steps = 0;
  for (; steps < seconds / STEP && !rests(b); steps++) { const h = fly(b, ledges, room); if (h) hits.push(h); assert.ok(b.x >= RADIUS && b.x <= room.width - RADIUS && b.y <= 801); }
  return { hits, time: steps * STEP };
};

test("a low drop lands and stands", () => {
  const b = bodyAt(200, 760);
  const { hits, time } = run(b);
  assert.deepEqual(hits.map((h) => h.kind), ["land"]);
  assert.ok(fellFor(hits[0].speed) < 50 && time < 1 && b.y === 800);
});

test("a high drop bounces lower each time and comes to rest", () => {
  const b = bodyAt(200, 100);
  const { hits } = run(b);
  const speeds = hits.map((h) => h.speed);
  assert.ok(hits[0].kind === "bounce" && Math.abs(fellFor(speeds[0]) - 700) < 40);
  assert.ok(speeds.every((s, i) => !i || s < speeds[i - 1]));
  assert.ok(rests(b));
});

test("thrown at the wall it comes back, tumbles and ends on its feet", () => {
  const b = { ...bodyAt(700, 500), vx: 2400, vy: -300, w: 6 };
  const { hits } = run(b);
  assert.ok(hits.some((h) => h.kind === "wall"));
  assert.ok(rests(b));
  const turns = b.a / (Math.PI * 2);
  assert.ok(Math.abs(turns - Math.round(turns)) < 0.01);
});

test("an edge holds what comes from above, lets through what comes from below, and ends at its sides", () => {
  const b = bodyAt(400, 350);
  run(b, [floor, shelf]);
  assert.equal(b.y, 400);
  const up = { ...bodyAt(400, 700), vy: -1500 };
  let through = false;
  for (let i = 0; i < 100 && !through; i++) { fly(up, [floor, shelf], room); through = up.y < 380; }
  assert.ok(through);
  const roll = { ...bodyAt(480, 390), vx: 900 };
  run(roll, [floor, shelf]);
  assert.equal(roll.y, 800);
});

test("a leap comes down where it should", () => {
  const b = bodyAt(100, 700), v = leap(b, { x: 400, y: 400 }, 40);
  Object.assign(b, v);
  for (let i = 0; i < 600 && b.on == null; i++) fly(b, [shelf], room);
  assert.ok(b.y === 400 && Math.abs(b.x - 390) < 22, `${b.x}`);
});

test("under a leaf it comes down slowly", () => {
  const b = bodyAt(400, 100);
  let top = 0;
  for (let i = 0; i < 2000 && b.on == null; i++) { const h = fly(b, [floor], room, STEP, true); if (h) top = h.speed; }
  assert.ok(top > 0 && top <= 150);
});

test("a leaf carries it to where it should go, also far to the side", () => {
  for (const to of [{ x: 700, y: 780 }, { x: 900, y: 320 }]) {
    const b = bodyAt(100, 300);
    Object.assign(b, drift(b, to));
    const l = [{ left: to.x - 40, right: to.x + 40, top: to.y }];
    for (let i = 0; i < 3000 && b.on == null && b.y < 900; i++) fly(b, l, { width: 1000, height: 900 }, STEP, true);
    assert.ok(b.on === 0 && Math.abs(b.x - to.x) < 30, `${b.x} ${b.y}`);
  }
});

test("held, it swings with the hand and comes to hang straight", () => {
  const b = bodyAt(300, 300), hand = { x: 300, y: 250, vx: 0, vy: 0 };
  let most = 0;
  for (let i = 0; i < 40; i++) { hang(b, hand, { x: 300 + i * 12, y: 250 }); most = Math.max(most, b.a); }
  assert.ok(most > 0.15, `${most}`); // pulled to the right, the body stays behind
  for (let i = 0; i < 600; i++) hang(b, hand, { x: 770, y: 250 });
  assert.ok(Math.abs(b.a) < 0.02 && Math.abs(b.x - 770) < 1 && Math.abs(b.y - (250 + HANG + RADIUS)) < 1);
});

test("the throw is the speed of the hand in its last moment", () => {
  const path = [0, 20, 40, 60, 80].map((t) => ({ x: t * 2, y: 0, t }));
  assert.equal(Math.round(throwSpeed(path, 80).vx), 2000);
  assert.deepEqual(throwSpeed(path, 400), { vx: 0, vy: 0 }); // held still first
  assert.ok(Math.hypot(...Object.values(throwSpeed([{ x: 0, y: 0, t: 0 }, { x: 900, y: 0, t: 30 }], 30))) <= 2601);
});

test("springs settle, and the longest stalk is the last", () => {
  const s = { at: 1, v: 0 };
  for (let i = 0; i < 300; i++) spring(s, 0, 400, 20);
  assert.ok(calm(s));
  const stalks = [0, 1, 2].map(() => ({ at: 0, v: 0 }));
  for (let i = 0; i < 12; i++) sway(stalks, GRAVITY);
  assert.ok(stalks.every((x) => x.at > 0 && x.at < 1));
  for (let i = 0; i < 900; i++) sway(stalks, 0);
  assert.ok(stalks.every((x) => calm(x)));
});
