// Mo's body as a small physics engine: gravity, edges to stand on, walls, bounces, a pendulum while it is held, and
// springs for its squash and its stalks. A fixed time step, no DOM. Pure, tested in tests/moPhysics.test.ts.

/** Seconds per step. The caller adds up the time of a frame and runs whole steps. */
export const STEP = 1 / 120;
export const GRAVITY = 2400; // px per second squared
/** Mo is round: this is how far its middle is from what it touches, whichever way up it is. */
export const RADIUS = 21;
/** From the hand to the middle of the body. */
export const HANG = 30;
const TOP_SPEED = 2600;
const BOUNCE = 0.36, WALL = 0.55;

/** `x`, `y`: the point under its feet. `a`: the turn around its middle (radians, clockwise); `w`: its speed. */
export interface Body { x: number; y: number; vx: number; vy: number; a: number; w: number; /** The ledge it rolls on. */ on: number | null }
export interface Ledge { left: number; right: number; top: number }
export type Hit = { kind: "land" | "bounce" | "wall" | "roof"; speed: number; ledge: number } | null;

export const bodyAt = (x: number, y: number): Body => ({ x, y, vx: 0, vy: 0, a: 0, w: 0, on: null });
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
const TURN = Math.PI * 2;

/** One step through the air or along a ledge. Ledges hold only what comes from above. `glide`: under a leaf. */
export function fly(b: Body, ledges: Ledge[], room: { width: number; height: number }, dt = STEP, glide = false): Hit {
  if (b.on != null) {
    const l = ledges[b.on];
    if (l && b.x >= l.left && b.x <= l.right) {
      b.y = l.top; b.vy = 0;
      b.vx *= Math.exp(-3.2 * dt);
      if (Math.abs(b.vx) > 46) {
        b.w = b.vx / RADIUS;
        b.a += b.w * dt;
      } else {
        // Slow enough: it comes to its feet.
        b.vx *= Math.exp(-14 * dt);
        const up = Math.round(b.a / TURN) * TURN;
        b.w += (-190 * (b.a - up) - 21 * b.w) * dt;
        b.a += b.w * dt;
      }
      b.x += b.vx * dt;
      if (b.x < RADIUS || b.x > room.width - RADIUS) { b.x = clamp(b.x, RADIUS, room.width - RADIUS); b.vx *= -WALL; }
      return null;
    }
    b.on = null; // over the edge
  }
  const before = b.y;
  b.vy += GRAVITY * (glide ? 0.22 : 1) * dt;
  if (glide) { b.vy = Math.min(b.vy, 150); b.a += (Math.sin(b.y / 34) * 0.22 - b.a) * 6 * dt; }
  else { b.vx *= Math.exp(-0.25 * dt); b.w *= Math.exp(-0.5 * dt); b.a += b.w * dt; }
  b.vy = clamp(b.vy, -TOP_SPEED, TOP_SPEED);
  b.x += b.vx * dt;
  b.y += b.vy * dt;

  if (b.x < RADIUS || b.x > room.width - RADIUS) {
    const speed = Math.abs(b.vx);
    b.x = clamp(b.x, RADIUS, room.width - RADIUS);
    b.vx *= -WALL;
    if (!glide) b.w = -b.w * 0.5 + (b.vx >= 0 ? 1 : -1) * Math.min(9, Math.abs(b.vy) / 160);
    return { kind: "wall", speed, ledge: -1 };
  }
  if (b.y - 2 * RADIUS < 0 && b.vy < 0) {
    const speed = -b.vy;
    b.y = 2 * RADIUS; b.vy *= -WALL;
    return { kind: "roof", speed, ledge: -1 };
  }
  if (b.vy <= 0) return null;
  let at = -1;
  for (let i = 0; i < ledges.length; i++) {
    const l = ledges[i];
    if (before <= l.top + 1 && b.y >= l.top && b.x >= l.left && b.x <= l.right && (at < 0 || l.top < ledges[at].top)) at = i;
  }
  if (at < 0) return null;
  const speed = b.vy;
  b.y = ledges[at].top;
  if (speed > 520 && !glide) {
    b.vy = -speed * BOUNCE;
    b.vx *= 0.72;
    // Rolling on: the ground turns it the way it goes.
    b.w = b.w * 0.35 + (b.vx / RADIUS) * 0.65;
    return { kind: "bounce", speed, ledge: at };
  }
  b.vy = 0; b.on = at;
  if (Math.abs(b.a) < 0.35 && Math.abs(b.vx) < 420) { b.vx *= 0.15; }
  return { kind: "land", speed, ledge: at };
}

/** Lies still, the right way up. */
export const rests = (b: Body) => b.on != null && Math.abs(b.vx) < 4 && Math.abs(b.w) < 0.12 && Math.abs(b.a - Math.round(b.a / TURN) * TURN) < 0.02;

/** The start speed for a jump from here to there that rises `up` above the higher of the two. */
export function leap(from: { x: number; y: number }, to: { x: number; y: number }, up: number): { vx: number; vy: number; time: number } {
  const top = Math.min(from.y, to.y) - up;
  const rise = Math.sqrt((2 * (from.y - top)) / GRAVITY), fall = Math.sqrt((2 * (to.y - top)) / GRAVITY);
  return { vx: (to.x - from.x) / (rise + fall), vy: -GRAVITY * rise, time: rise + fall };
}

/** The start of a way down under a leaf that ends there. */
export function drift(from: { x: number; y: number }, to: { x: number; y: number }): { vx: number; vy: number } {
  const g = GRAVITY * 0.22, dx = to.x - from.x;
  for (let up = Math.max(0, from.y - to.y) + 34; ; up += 24) {
    // Up against gravity, then faster until the leaf holds it at 150, then on at that speed.
    const rise = Math.sqrt((2 * up) / g), down = to.y - from.y + up, till = (150 * 150) / (2 * g);
    const time = rise + (down <= till ? Math.sqrt((2 * down) / g) : 150 / g + (down - till) / 150);
    if (Math.abs(dx) / time < 300 || up > 260) return { vx: dx / time, vy: -g * rise };
  }
}

/** How far it fell, in pixels, for a speed on the ground. */
export const fellFor = (speed: number) => (speed * speed) / (2 * GRAVITY);

export interface Grip { x: number; y: number; vx: number; vy: number }
/** Hanging from the hand: `hand` moves to the pointer, the body swings under it. Stiff, so that it never lags behind. */
export function hang(b: Body, hand: Grip, to: { x: number; y: number }, dt = STEP): void {
  const k = 1 - Math.exp(-45 * dt), px = hand.vx, py = hand.vy;
  const nx = hand.x + (to.x - hand.x) * k, ny = hand.y + (to.y - hand.y) * k;
  hand.vx = (nx - hand.x) / dt; hand.vy = (ny - hand.y) / dt;
  hand.x = nx; hand.y = ny;
  const ax = clamp((hand.vx - px) / dt, -26000, 26000), ay = clamp((hand.vy - py) / dt, -26000, 26000);
  b.w += (-((GRAVITY - ay * 0.4) / HANG) * Math.sin(b.a) * 0.8 + (ax / HANG) * Math.cos(b.a) * 0.32 - 2.6 * b.w) * dt;
  b.w = clamp(b.w, -22, 22);
  b.a += b.w * dt;
  b.x = hand.x - Math.sin(b.a) * HANG;
  b.y = hand.y + Math.cos(b.a) * HANG + RADIUS;
  b.vx = hand.vx; b.vy = hand.vy; b.on = null;
}

/** The speed of the hand when it lets go, from where it was in the last tenth of a second. */
export function throwSpeed(path: { x: number; y: number; t: number }[], now: number): { vx: number; vy: number } {
  const seen = path.filter((p) => now - p.t <= 100), a = seen[0], z = seen[seen.length - 1];
  if (!a || !z || z.t - a.t < 8) return { vx: 0, vy: 0 };
  const s = (z.t - a.t) / 1000, vx = (z.x - a.x) / s, vy = (z.y - a.y) / s, v = Math.hypot(vx, vy), f = v > TOP_SPEED ? TOP_SPEED / v : 1;
  return { vx: vx * f, vy: vy * f };
}

/** A value on a spring. */
export interface Spring { at: number; v: number }
export function spring(s: Spring, to: number, stiff: number, damp: number, dt = STEP): void {
  s.v += (stiff * (to - s.at) - damp * s.v) * dt;
  s.at += s.v * dt;
}
export const calm = (s: Spring, eps = 0.004) => Math.abs(s.at) < eps && Math.abs(s.v) < eps * 20;

/** The stalks lag behind the body. `push`: the sideways pull the head feels, in px per second squared. */
export function sway(stalks: Spring[], push: number, dt = STEP): void {
  stalks.forEach((s, i) => {
    s.v += clamp(push, -110000, 110000) * 0.011 * dt;
    // The longer the stalk, the slower.
    spring(s, 0, 210 - i * 45, 7.5 - i * 0.8, dt);
    s.at = clamp(s.at, -0.95, 0.95);
  });
}
