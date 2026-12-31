// Mo's body in the window: runs the engine of lib/moPhysics.ts, keeps Mo on its edge while the page scrolls and
// changes, and brings it from one edge to the next. Moves with transforms only, and asks for no frame while Mo stands.
import { wayTo } from "../../lib/companion";
import { RADIUS, STEP, bodyAt, calm, drift, fly, hang, leap, rests, spring, sway, throwSpeed, type Body, type Grip, type Spring } from "../../lib/moPhysics";
import type { Act } from "./Mo";
import { SIZE, dialogOpen, floorPlace, placeOf, places, type Place } from "./moStage";

type Phase = "away" | "rest" | "walk" | "climb" | "own" /* a jump of its own */ | "fall" /* let go, thrown, or its edge is gone */ | "held";
const WALK = 46; // px per second
const FEET = SIZE - 2;
export const stillMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

export interface Hears {
  act: (a: Act) => void; turn: (t: -1 | 0 | 1) => void; shown: (on: boolean) => void;
  /** Hard knock on the way down. */ knock: () => void; /** Lies still after its edge went away. */ fell: () => void; /** Lies still after the person let it go; the hardest knock. */ landed: (speed: number) => void;
}

export function moBody(box: HTMLElement, tilt: HTMLElement, shade: HTMLElement, on: Hears) {
  let b: Body = bodyAt(0, 0), phase: Phase = "away", act: Act = "stand", at: Place | null = null, dx = 0;
  let raf = 0, last = 0, acc = 0, off = false;
  let ledges: Place[] = [], glide = false, hardest = 0, thrown = false, lostAt = 0;
  let to: { x: number; place?: Place; then?: () => void } | null = null, speed = 0, climbing = 0, clock = 0;
  let wind = 0, go: (() => void) | null = null, hops = 0, pose = 0;
  let hand: Grip = { x: 0, y: 0, vx: 0, vy: 0 }, pointer = { x: 0, y: 0 }, path: { x: number; y: number; t: number }[] = [];
  const squash: Spring = { at: 0, v: 0 }, stalks: Spring[] = [0, 1, 2].map(() => ({ at: 0, v: 0 }));
  const heads = () => tilt.querySelectorAll<SVGGElement>(".mo-lag");

  const setAct = (a: Act) => { if (a !== act) { act = a; on.act(a); } };
  const draw = () => {
    const q = Math.max(-0.35, Math.min(0.5, squash.at));
    box.style.transform = `translate3d(${(b.x - SIZE / 2).toFixed(2)}px, ${(b.y - FEET).toFixed(2)}px, 0)`;
    tilt.style.transform = q || b.a ? `translateY(${(q * RADIUS).toFixed(2)}px) scale(${(1 + q * 0.6).toFixed(3)}, ${(1 - q).toFixed(3)}) rotate(${b.a.toFixed(3)}rad)` : "";
    heads().forEach((g, i) => { g.style.transform = stalks[i].at ? `rotate(${stalks[i].at.toFixed(3)}rad)` : ""; });
    const air = phase === "held" || phase === "fall" || phase === "own";
    let top = Infinity;
    if (air) for (const l of ledges) if (b.x >= l.left - 10 && b.x <= l.right + 10 && l.top >= b.y - 4 && l.top < top) top = l.top;
    const far = top - b.y;
    shade.style.opacity = air && far < 460 ? String(1 - far / 460) : "0";
    if (air && far < 460) shade.style.transform = `translate3d(${(b.x - 22).toFixed(1)}px, ${(top - 2).toFixed(1)}px, 0) scale(${(1 - far / 760).toFixed(3)})`;
  };

  const settle = (p: Place | null) => {
    at = p; dx = p ? b.x - (p.el?.getBoundingClientRect().left ?? 0) : 0;
    b = { ...bodyAt(b.x, p?.top ?? b.y) };
    phase = "rest"; to = null; glide = false;
    setAct("stand");
  };
  const jumpOff = (v: { vx: number; vy: number }, target: Place, under = false) => {
    ledges = [target]; at = null; glide = under;
    Object.assign(b, v, { a: 0, w: 0, on: null });
    phase = "own"; squash.v = -7;
    setAct(under ? "glide" : "air");
    on.turn(Math.abs(v.vx) < 20 ? 0 : v.vx < 0 ? -1 : 1);
  };
  /** Down a little first, as one does before a jump. */
  const crouch = (then: () => void) => { wind = 0.15; go = then; };

  const tick = (dt: number) => {
    clock += dt;
    const vx = b.vx, vy = b.vy, w = b.w;
    let push = 0;
    if (phase === "held") hang(b, hand, pointer, dt);
    else if (phase === "fall" || phase === "own") {
      const hit = fly(b, ledges, { width: window.innerWidth, height: window.innerHeight }, dt, glide);
      if (hit) {
        const hard = hit.kind === "wall" || hit.kind === "roof" ? hit.speed * 0.8 : hit.speed;
        hardest = Math.max(hardest, hard);
        if (hit.kind === "land" || hit.kind === "bounce") squash.v += Math.min(9, hit.speed / 130);
        if (phase === "fall" && thrown && hard > 850) on.knock();
        if (phase === "own" && hit.kind === "land") {
          settle(ledges[hit.ledge]);
          on.turn(0);
          if (hops > 0) { hops--; crouch(() => hop(22)); }
        }
      }
      if (phase === "own" && b.y > window.innerHeight + 60) settle(floorPlace());
      if (phase === "fall" && rests(b)) {
        const p = ledges[b.on ?? -1] ?? floorPlace(), knock = hardest, was = thrown;
        settle(p); thrown = false;
        if (was) on.landed(knock); else on.fell();
      }
    } else if (phase === "walk" && to) {
      const left = to.x - b.x, dir = Math.sign(left);
      // Starts and stops softly.
      const want = dir * Math.min(WALK, 14 + Math.abs(left) * 3);
      speed += Math.max(-200 * dt, Math.min(200 * dt, want - speed));
      b.vx = speed; b.x += speed * dt;
      push = Math.sin(clock * 12) * 900;
      if (Math.abs(to.x - b.x) < 1 || (to.x - b.x) * dir <= 0) {
        const then = to.then;
        b.x = to.x; b.vx = 0; speed = 0;
        settle(at); on.turn(0); then?.();
      }
    } else if (phase === "climb" && to?.place) {
      b.y -= climbing * dt; b.vy = 0;
      push = Math.sin(clock * 13.6) * 1100;
      if (b.y <= to.place.top + 6) { const p = to.place, x = to.x; b.y = p.top + 6; to = null; jumpOff(leap(b, { x, y: p.top }, 16), p); }
    }
    if (wind > 0 && (wind -= dt) <= 0) { const f = go; go = null; f?.(); }
    if (phase === "held" || phase === "fall" || phase === "own" || phase === "walk") push -= ((b.vx - vx) / dt) * Math.cos(b.a) + ((b.vy - vy) / dt) * Math.sin(b.a) + ((b.w - w) / dt) * 16;
    spring(squash, wind > 0 ? 0.22 : 0, 420, 19, dt);
    sway(stalks, push, dt);
  };

  const awake = () => phase === "held" || phase === "fall" || phase === "own" || phase === "walk" || phase === "climb" || wind > 0 || !calm(squash) || stalks.some((s) => !calm(s));
  const frame = (t: number) => {
    raf = 0;
    if (off || document.hidden) return;
    acc += Math.min(0.05, (t - last) / 1000); last = t;
    // The edge it walks on, and the one it climbs to, may move meanwhile.
    if (phase === "walk" && at) { const p = at.el ? placeOf(at.el) : floorPlace(); if (!p) { fall(); } else { at = p; b.y = p.top; } }
    if (phase === "climb" && to?.place?.el) { const p = placeOf(to.place.el); if (!p) fall(); else to.place = p; }
    while (acc >= STEP) { acc -= STEP; tick(STEP); }
    if (!awake()) { squash.at = squash.v = 0; for (const s of stalks) s.at = s.v = 0; b.a = 0; }
    draw();
    if (awake()) run();
  };
  const run = () => { if (!raf && !off) { if (performance.now() - last > 60) { last = performance.now(); acc = 0; } raf = requestAnimationFrame(frame); } };

  /** The edge is gone: down it goes. */
  const fall = () => {
    wind = 0; go = null; hops = 0; to = null; glide = false; thrown = false; hardest = 0; at = null;
    ledges = places();
    if (stillMotion()) { const p = ledges.find((l) => l.kind === "box") ?? floorPlace(); b.x = Math.min(p.right, Math.max(p.left, b.x)); b.y = p.top; settle(p); draw(); return; }
    b.on = null; phase = "fall"; setAct("air");
    run();
  };

  /** Stay on the edge while the page moves. `scroll`: it moves because somebody scrolls. */
  const follow = (scroll = false) => {
    if (off || document.hidden) return;
    const away = dialogOpen();
    if (away !== (phase === "away" && box.dataset.away === "1")) {
      if (away) { if (phase === "held") return; box.dataset.away = "1"; phase = "away"; on.shown(false); return; }
      delete box.dataset.away; phase = "rest"; setAct("stand"); on.shown(true);
      if (!at) { fall(); return; }
    }
    if (phase !== "rest" || !at) return;
    const p = at.el ? placeOf(at.el) : floorPlace();
    // Gone, or hidden under something, for example a list that ends above the message box.
    if (!p) {
      if (!lostAt) { lostAt = performance.now(); window.setTimeout(() => follow(), 320); }
      // Another page often has the same edge in the same place.
      const same = places().find((q) => q.kind === at!.kind && q.el && Math.abs(q.top - b.y) < 40 && b.x >= q.left - 30 && b.x <= q.right + 30);
      if (same) { lostAt = 0; b.x = Math.min(same.right, Math.max(same.left, b.x)); b.y = same.top; settle(same); draw(); return; }
      if (performance.now() - lostAt > 260) { lostAt = 0; fall(); }
      return;
    }
    lostAt = 0;
    const left = p.el?.getBoundingClientRect().left ?? 0;
    const x = Math.min(p.right, Math.max(p.left, left + dx)), dy = p.top - b.y;
    if (!dy && Math.abs(x - b.x) < 0.5) { at = p; return; }
    if (!scroll && Math.abs(dy) > 90 && !stillMotion()) {
      // The floor jumped away under its feet.
      if (dy > 0) { fall(); return; }
      b.x = x; jumpOff(leap(b, { x, y: p.top }, 30), p); run(); return;
    }
    at = p; b.x = x; b.y = p.top;
    stalks.forEach((s, i) => { s.v += Math.max(-3, Math.min(3, dy * 0.05 * (i % 2 ? -1 : 1))); });
    if (scroll && !stillMotion()) run();
    draw();
  };

  const hop = (up = 20) => {
    if (phase !== "rest" || !at || stillMotion()) return;
    jumpOff(leap(b, { x: b.x, y: at.top }, up), at); run();
  };
  const walk = (x: number, then?: () => void) => {
    if (phase !== "rest" || !at) return;
    const goal = Math.min(at.right, Math.max(at.left, x));
    if (stillMotion()) return;
    if (Math.abs(goal - b.x) < 10) { then?.(); return; }
    speed = 0; to = { x: goal, then }; phase = "walk"; setAct("walk"); on.turn(goal < b.x ? -1 : 1);
    run();
  };
  /** To a spot on another edge. */
  const travel = (p: Place, x: number) => {
    if (phase !== "rest") return;
    const goal = Math.min(p.right, Math.max(p.left, x));
    if (stillMotion()) { b.x = goal; b.y = p.top; settle(p); draw(); return; }
    if (at && at.el === p.el) { walk(goal); return; }
    const way = wayTo(b, p);
    const off = (f: () => void) => { crouch(f); run(); };
    if (way === "jump") { off(() => jumpOff(leap(b, { x: goal, y: p.top }, 34), p)); return; }
    if (way === "glide") { off(() => jumpOff(drift(b, { x: goal, y: p.top }), p, true)); return; }
    // Up its nearer side, if it can walk there; else one great jump.
    const r = p.el!.getBoundingClientRect(), side = Math.abs(b.x - r.left) < Math.abs(b.x - r.right) ? r.left + 6 : r.right - 6;
    if (!at || side < at.left - 40 || side > at.right + 40) { off(() => jumpOff(leap(b, { x: goal, y: p.top }, 40), p)); return; }
    const up = () => {
      const now = p.el && placeOf(p.el);
      if (!now) return;
      b.x = side; phase = "climb"; climbing = Math.max(95, (b.y - now.top) / 3.2); at = null;
      to = { x: Math.min(now.right, Math.max(now.left, side)), place: now };
      setAct("climb"); on.turn(0); run();
    };
    walk(side, up);
  };

  return {
    get x() { return b.x; }, get y() { return b.y; }, get act() { return act; }, get at() { return at; },
    /** Stands on its edge and does nothing. */
    get idle() { return phase === "rest" && wind <= 0 && !!at; },
    run, follow, walk, travel, hop,
    hops: (n: number) => { if (phase === "rest" && at) { hops = n - 1; crouch(() => hop(22)); run(); } },
    /** A pose for a while, then it stands again. */
    pose: (a: "sit" | "dangle" | "peek", ms: number) => {
      if (phase !== "rest") return;
      setAct(a); window.clearTimeout(pose);
      pose = window.setTimeout(() => { if (phase === "rest" && act === a) setAct("stand"); }, ms);
    },
    stand: () => { if (phase === "rest") setAct("stand"); },
    appear: (p: Place, x: number) => {
      b = bodyAt(Math.min(p.right, Math.max(p.left, x)), p.top); settle(p); draw(); on.shown(true);
    },
    take: (x: number, y: number) => {
      wind = 0; go = null; hops = 0; to = null; ledges = places(); at = null; lostAt = 0;
      pointer = { x, y }; path = [{ x, y, t: performance.now() }];
      // Held at the top of its head.
      hand = { x: b.x, y: b.y - RADIUS - 30, vx: 0, vy: 0 };
      b.a = 0; b.w = 0; phase = "held"; setAct("held"); on.turn(0);
      if (stillMotion()) { b.x = x; b.y = y + SIZE; draw(); } else run();
    },
    drag: (x: number, y: number) => {
      if (phase !== "held") return;
      pointer = { x, y };
      path.push({ x, y, t: performance.now() }); if (path.length > 12) path.shift();
      if (stillMotion()) { b.x = x; b.y = y + SIZE; draw(); }
    },
    drop: () => {
      if (phase !== "held") return;
      ledges = places();
      if (stillMotion()) {
        const p = ledges.filter((l) => b.x >= l.left && b.x <= l.right && l.top >= b.y - 10).sort((x, y) => x.top - y.top)[0] ?? floorPlace();
        b.x = Math.min(p.right, Math.max(p.left, b.x)); b.y = p.top; settle(p); draw(); on.landed(0); return;
      }
      const v = throwSpeed(path, performance.now());
      // Just above an edge it is meant for that edge.
      const near = ledges.find((l) => b.x >= l.left - 20 && b.x <= l.right + 20 && l.top < b.y && b.y - l.top < 26);
      if (near && Math.hypot(v.vx, v.vy) < 400) b.y = near.top - 1;
      b.x = Math.min(window.innerWidth - RADIUS, Math.max(RADIUS, b.x)); b.y = Math.min(b.y, window.innerHeight - 4);
      Object.assign(b, v); b.w += v.vx / 260;
      hardest = 0; thrown = true; phase = "fall"; glide = false; setAct("air");
      run();
    },
    end: () => { off = true; cancelAnimationFrame(raf); window.clearTimeout(pose); },
  };
}
export type MoBody = ReturnType<typeof moBody>;
