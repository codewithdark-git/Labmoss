// Mo in the app: it lives on the edges of things (the message box, cards, the side panel, the results, the bottom of
// the window), goes where the work is, and shows how that goes. It can be picked up, thrown, petted and clicked, and it
// feels that for a while. Edges are elements marked with data-perch (kinds in lib/companion.ts). The body and its way
// through the window are in moBody.ts. Mo is decoration: everything it shows is also written elsewhere, so it is
// hidden from screen readers and never takes the keyboard focus.
import { useEffect, useMemo, useRef, useState } from "react";
import { create } from "zustand";
import { api, events, type Run } from "../../lib/api";
import { useChats } from "../../lib/chats";
import { waitedRun } from "../../lib/chatFacts";
import { goalPerch, homePerch, nextAct, propFor, restFor, sayFor, wanted } from "../../lib/companion";
import { jobState } from "../../lib/jobs";
import { changesAt, feelingAt, feelingWord, freshFelt, landed, noStrokes, petted, shownFeeling, stroke, type Feeling } from "../../lib/moFeelings";
import { runMood, stateMood, type Mood } from "../../lib/mood";
import { runTitle } from "../../lib/runFacts";
import { fmtMetric, isTerminalRun, useLive } from "../../lib/status";
import { useApp } from "../../lib/store";
import { useJobs } from "../home/live";
import { cn } from "../ui";
import { Mo, type Act } from "./Mo";
import { moBody, stillMotion, type MoBody } from "./moBody";
import { SIZE, covers, dialogOpen, freeSpot, places, type Place } from "./moStage";

const KEY = "lf.companion", CALM = "lf.companion.calm";
const read = (key: string) => { try { return localStorage.getItem(key); } catch { return null; } };
const keep = (key: string, v: string) => { try { localStorage.setItem(key, v); } catch { /* until the app closes */ } };
export const useCompanion = create<{ on: boolean; calm: boolean; setOn: (on: boolean) => void; setCalm: (calm: boolean) => void }>((set) => ({
  on: read(KEY) !== "off",
  /** Stays in its corner. */
  calm: read(CALM) === "on",
  setOn: (on) => { keep(KEY, on ? "on" : "off"); set({ on }); },
  setCalm: (calm) => { keep(CALM, calm ? "on" : "off"); set({ calm }); },
}));

/** The best result of the open project, when a new one arrives; for a short while. */
function useNewBest() {
  const projectId = useApp((s) => (s.projectOpen ? s.projectId : null));
  const [text, setText] = useState<string | null>(null);
  useEffect(() => {
    setText(null);
    if (!projectId) return;
    let alive = true, timer = 0, best: string | null | undefined;
    const look = () => void api.researchOverview(projectId).then((o) => {
      if (!alive) return;
      const now = o.bestId ?? null, e = o.experiments.find((x) => x.id === now);
      if (best !== undefined && now && now !== best && typeof e?.metric === "number" && o.experiments.length > 1) {
        setText(`New best: ${fmtMetric(e.metric)}${o.goal?.metric ? ` ${o.goal.metric}` : ""}.`);
        window.clearTimeout(timer);
        timer = window.setTimeout(() => setText(null), 16_000);
      }
      best = now;
    }, () => { /* no results to look at */ });
    look();
    const sub = events.onChatDone(look);
    return () => { alive = false; window.clearTimeout(timer); void sub.then((f) => f()).catch(() => { /* already gone */ }); };
  }, [projectId]);
  return text;
}

/** What Mo has to show and to say about the work, from the open chat, else from all jobs. */
function useWork() {
  const chatId = useApp((s) => (s.view === "chat" ? s.chatId : null));
  const status = useLive((s) => (chatId ? s.byChat[chatId] : undefined));
  const running = useChats((s) => !!chatId && s.running.has(chatId));
  const runs = useLive((s) => s.runs);
  const all = useJobs().now.state;
  const state = chatId ? jobState(status, running) : all;
  const run = useMemo(() => {
    const waited = waitedRun(status);
    if (waited && runs[waited]) return runs[waited];
    const mine = Object.values(runs).filter((r) => !chatId || r.chatId === chatId);
    return mine.length === 1 ? mine[0] : null;
  }, [runs, status, chatId]);
  // The end of a run is felt for a while.
  const [ended, setEnded] = useState<{ mood: Mood; text: string } | null>(null);
  useEffect(() => {
    let timer = 0;
    const seen = new Set<string>();
    const sub = events.onRunUpdate((r: Run) => {
      if (!isTerminalRun(r.status)) { seen.add(r.id); return; }
      if (!seen.delete(r.id) || r.status === "cancelled") return;
      const mood = runMood(r);
      const words = mood === "upset" ? `${runTitle(r)} failed.` : r.facts?.health.text ? `${runTitle(r)} finished. ${r.facts.health.text}` : `${runTitle(r)} finished.`;
      setEnded({ mood, text: words });
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setEnded(null), 14_000);
    });
    return () => { window.clearTimeout(timer); void sub.then((f) => f()).catch(() => { /* already gone */ }); };
  }, []);
  const best = useNewBest();

  let mood = stateMood(state), fact = "";
  const waiting = state === "waiting";
  if (state === "needs") { /* the question comes first */ }
  else if (ended?.mood === "upset") { mood = ended.mood; fact = ended.text; }
  else if (best) { mood = "cheer"; fact = best; }
  else if (ended) { mood = ended.mood; fact = ended.text; }
  else if (run && (waiting || state === "idle")) {
    const m = runMood(run);
    mood = m === "grow" ? "rest" : m;
    fact = run.facts?.health.text ?? "";
  }
  const step = status?.message ?? "";
  return { mood, fact, state, waiting, step, newBest: !!best, prop: propFor(mood, step, waiting && (mood === "rest" || mood === "up" || mood === "down")) };
}
type Work = ReturnType<typeof useWork>;

/** What it says about the work when it is clicked. */
function lineOf(w: Work): string {
  if (w.fact) return w.fact;
  if (w.state === "working") return w.step || "Working on it.";
  if (w.state === "waiting") return "I am waiting for the run.";
  if (w.state === "needs") return "I need your answer here.";
  if (w.state === "paused") return "I stopped here. Tell me to go on.";
  if (w.state === "failed") return "Something went wrong. Have a look at the chat.";
  return "Ready. Give me something to work on.";
}

export function Companion() {
  const on = useCompanion((s) => s.on);
  return on ? <Creature /> : null;
}

/** While somebody works at the screen Mo keeps still for longer. */
const BUSY_FOR = 25_000;

function Creature() {
  const work = useWork();
  const calm = useCompanion((s) => s.calm);
  const box = useRef<HTMLDivElement>(null), tilt = useRef<HTMLDivElement>(null), shade = useRef<HTMLDivElement>(null);
  const [act, setAct] = useState<Act>("stand");
  const [turn, setTurn] = useState<-1 | 0 | 1>(0);
  const [shown, setShown] = useState(false);
  const [words, setWords] = useState<{ text: string; x: number } | null>(null);
  const [feeling, setFeeling] = useState<Feeling | null>(null);
  const [knocked, setKnocked] = useState(false);
  const [menu, setMenu] = useState<{ x: number } | null>(null);
  const [stay, setStay] = useState(false);
  const show = knocked ? "oof" as const : shownFeeling(feeling, work.mood);

  // Everything that changes often is kept outside React; only the pose and the face are drawn by it.
  const body = useRef<MoBody | null>(null);
  const now = useRef({ work, calm, stay, show, felt: freshFelt(Date.now()), used: 0, put: 0, mouse: { x: 0, y: 0 }, over: null as ReturnType<typeof covers>, bad: 0, timer: 0 });
  Object.assign(now.current, { work, calm, stay, show });

  const say = useRef(0);
  const speak = (text: string, ms = 5000) => {
    setWords({ text, x: body.current?.x ?? 0 });
    window.clearTimeout(say.current);
    say.current = window.setTimeout(() => setWords(null), ms);
  };
  /** One timer, for the moment the feeling will change. */
  const feel = useRef(() => {
    const n = now.current, t = Date.now(), is = feelingAt(n.felt, t);
    setFeeling(is);
    window.clearTimeout(n.timer);
    const at = changesAt(n.felt, t);
    if (Number.isFinite(at)) n.timer = window.setTimeout(() => feel.current(), Math.max(50, at - t + 5));
  });

  const plans = useRef<{ news: () => void; corner: () => void; soon: () => void } | null>(null);

  useEffect(() => {
    if (!box.current || !tilt.current || !shade.current) return;
    const n = now.current;
    const m = moBody(box.current, tilt.current, shade.current, {
      act: setAct, turn: setTurn, shown: setShown,
      knock: () => setKnocked(true),
      fell: () => { if (!n.stay) plan(1600); },
      landed: (speed) => {
        setKnocked(false);
        n.felt = landed(n.felt, Date.now(), speed);
        // It turns its back to the hand that did it.
        setTurn(feelingAt(n.felt, Date.now()) === "oof" && n.mouse.x > m.x ? -1 : 1);
        n.put = Date.now(); n.bad = 0; n.over = covers(m.x, m.y);
        feel.current();
      },
    });
    body.current = m;
    setAct("stand"); setTurn(0); setKnocked(false); // a new body starts on its feet
    feel.current();

    const home = (list: Place[]): [Place, number] => {
      const p = list[homePerch(list)!];
      return [p, freeSpot(p, p.right) ?? p.right];
    };
    const goTo = (p: Place, x: number) => { m.stand(); m.travel(p, x); n.bad = 0; n.over = null; };
    /** It stands in front of a question. */
    const inFront = () => [...document.querySelectorAll("[data-perch=ask]")].some((el) => {
      const r = el.getBoundingClientRect();
      return m.x + SIZE / 2 > r.left && m.x - SIZE / 2 < r.right && m.y > r.top + 4 && m.y - SIZE < r.bottom;
    });
    /** Where the news is, if it is not there yet. True when it goes. */
    const toNews = (): boolean => {
      if (!m.idle || !m.at) return false;
      // Its corner is in front of the buttons of a question: then it goes up also when it otherwise stays.
      if ((n.calm || n.stay) && !(n.work.mood === "ask" && inFront())) return false;
      const list = places(), here = list.findIndex((p) => p.el === m.at!.el);
      const i = goalPerch(list, here < 0 ? null : here, m.x, m.y, wanted(n.work));
      if (i == null) return false;
      const spot = freeSpot(list[i], m.x) ?? (list[i].kind === "ask" ? list[i].right : null);
      if (spot == null) return false;
      goTo(list[i], spot);
      return true;
    };
    const cannot = () => document.hidden || !m.idle || dialogOpen();
    const sulks = () => n.show === "cross" || n.show === "hiding" || n.show === "dizzy" || n.show === "oof";

    // Its edge: read again when something moves, and now and then in case nothing said so.
    let tries = 0, start = 0;
    const begin = () => {
      const list = places();
      // The page is not there yet.
      if (list.length < 2 && ++tries < 12) { start = window.setTimeout(begin, 400); return; }
      const [p, x] = home(list);
      m.appear(p, x);
      if (!stillMotion()) { m.pose("peek", 1100); window.setTimeout(() => { if (m.idle) m.hop(12); }, 1150); }
    };
    start = window.setTimeout(begin, 500);
    let asked = 0, scrolled = false;
    const soon = (scroll: boolean) => {
      scrolled ||= scroll;
      if (!asked) asked = requestAnimationFrame(() => { asked = 0; const s = scrolled; scrolled = false; m.follow(s); });
    };
    const onScroll = (e: Event) => { const el = m.at?.el; if (el && e.target instanceof Node && e.target.contains(el)) soon(true); };
    const onResize = () => soon(true);
    window.addEventListener("scroll", onScroll, { capture: true, passive: true });
    window.addEventListener("resize", onResize);
    const poll = window.setInterval(() => m.follow(), 700);
    const dialogs = new MutationObserver(() => m.follow());
    dialogs.observe(document.body, { childList: true });
    const seen = () => { if (!document.hidden) { m.run(); m.follow(true); } };
    document.addEventListener("visibilitychange", seen);

    // It does not stand in the way: what it covers is looked at from time to time.
    const check = window.setInterval(() => {
      if (cannot() || sulks() || n.stay || !m.at) return;
      n.over = covers(m.x, m.y);
      if (!n.over || Date.now() - n.put < 15_000) { n.bad = 0; return; }
      // On the floor it stands right in front of the page: there it leaves at once.
      if (++n.bad < 5 && m.at.kind !== "floor") return;
      if (m.at.kind === "floor") { const [p, x] = home(places()); if (p.kind !== "floor") { goTo(p, x); return; } }
      const near = freeSpot(m.at as Place, m.x);
      if (near != null) { goTo(m.at as Place, near); return; }
      // Its corner is right in front of the buttons.
      if (n.work.mood === "ask" && m.at.kind === "ask") return;
      const [p, x] = home(places());
      if (p.el !== m.at.el) goTo(p, x);
    }, 1200);

    // Now and then something to do.
    let next = 0;
    const plan = (ms = restFor(Date.now() - n.used < BUSY_FOR, Math.random())) => { window.clearTimeout(next); next = window.setTimeout(() => { plan(); live(); }, ms); };
    const live = () => {
      if (cannot() || stillMotion() || !m.at || n.stay || Date.now() - n.put < 20_000 || sulks()) return;
      const list = places(), here = list.findIndex((p) => p.el === m.at!.el);
      if (n.calm) { if (n.work.mood === "ask") { toNews(); return; } const [p, x] = home(list); if (p.el !== m.at.el) goTo(p, x); return; }
      if (toNews()) return;
      // The bottom of the window is only for when it fell there.
      if (m.at.kind === "floor" && list.length > 1) { const [p] = home(list); goTo(p, freeSpot(p, m.x) ?? p.right); return; }
      const what = nextAct({ mood: n.work.mood, feeling: n.show, calm: false, busy: Date.now() - n.used < BUSY_FOR }, list, Math.max(0, here), m.x, [Math.random(), Math.random()]);
      if (what.do === "walk") { m.stand(); const x = freeSpot(list[Math.max(0, here)], what.x); if (x != null) m.walk(x); }
      else if (what.do === "hop") { const p = list[what.perch], x = p.kind === "floor" ? null : freeSpot(p, p.left + Math.random() * (p.right - p.left)); if (x != null) goTo(p, x); }
      else if (what.do === "look") { setTurn(Math.random() < 0.5 ? -1 : 1); window.setTimeout(() => { if (m.idle) setTurn(0); }, 2600); }
      else if (what.do !== "stay" && m.at.kind !== "floor") m.pose(what.do, 12_000 + Math.random() * 14_000);
    };
    plan(9000);
    let again = 0;
    /** Still on its way somewhere when a question comes: it goes there right after. */
    const news = (left = 12) => {
      window.clearTimeout(again);
      if (toNews()) return;
      if (n.work.mood === "ask") { if (!m.idle && left > 0) again = window.setTimeout(() => news(left - 1), 300); return; }
      if (n.work.mood === "cheer") { m.stand(); m.hops(3); }
    };
    plans.current = { news, corner: () => { if (!m.idle) return; const [p, x] = home(places()); goTo(p, x); }, soon: () => plan(2200) };

    // Any use of the app counts as company; keys and the wheel mean that somebody is at work.
    const use = () => {
      const t = Date.now(), is = feelingAt(n.felt, t);
      n.used = t; n.felt.used = t;
      if (is === "bored" || is === "asleep") { m.stand(); feel.current(); }
    };
    // The eyes follow the pointer when it is near, and Mo steps aside when it is on its way to a control.
    let looking = 0;
    const look = (e: PointerEvent) => {
      n.mouse = { x: e.clientX, y: e.clientY };
      if (looking) return;
      const dx = e.clientX - m.x, dy = e.clientY - (m.y - 20), far = Math.hypot(dx, dy);
      if (far > 260 && !box.current?.style.getPropertyValue("--mo-x")) return;
      looking = window.setTimeout(() => {
        looking = 0;
        const el = box.current;
        if (!el) return;
        if (far > 260) { el.style.removeProperty("--mo-x"); el.style.removeProperty("--mo-y"); return; }
        el.style.setProperty("--mo-x", `${((dx / (far || 1)) * 1.8).toFixed(2)}px`);
        el.style.setProperty("--mo-y", `${((dy / (far || 1)) * 1.4).toFixed(2)}px`);
        if (far < 90 && far > 26 && n.over === "control" && !n.stay && m.idle && m.at && !sulks()) {
          const p = m.at as Place, x = freeSpot(p, m.x + (dx > 0 ? -60 : 60));
          if (x != null && Math.abs(x - m.x) > 20) { m.stand(); m.travel(p, x); n.over = null; }
          else if (n.work.mood !== "ask" || p.kind !== "ask") { const [q, hx] = home(places()); if (q.el !== p.el) goTo(q, hx); }
        }
      }, 60);
    };
    window.addEventListener("pointermove", look, { passive: true });
    window.addEventListener("pointerdown", use);
    window.addEventListener("keydown", use);
    window.addEventListener("wheel", use, { passive: true });
    return () => {
      m.end(); body.current = null;
      for (const t of [start, next, n.timer, looking, again]) window.clearTimeout(t);
      window.clearInterval(poll); window.clearInterval(check); cancelAnimationFrame(asked); dialogs.disconnect();
      window.removeEventListener("scroll", onScroll, { capture: true }); window.removeEventListener("resize", onResize);
      document.removeEventListener("visibilitychange", seen);
      window.removeEventListener("pointermove", look); window.removeEventListener("pointerdown", use); window.removeEventListener("keydown", use); window.removeEventListener("wheel", use);
    };
  }, []);

  // A word and a way when the mood changes for a reason.
  const before = useRef<Mood | null>(null);
  useEffect(() => {
    const text = sayFor(before.current, work.mood, work.fact);
    if (before.current != null && text) speak(text);
    else if (before.current !== work.mood) setWords(null); // what it said is no longer so
    before.current = work.mood;
    const t = window.setTimeout(() => plans.current?.news(), 700);
    return () => window.clearTimeout(t);
  }, [work.mood, work.fact, work.waiting, work.newBest]);
  // Another page: from the bottom of the window it goes back up.
  const page = useApp((s) => `${s.view} ${s.chatId ?? ""}`);
  useEffect(() => { if (body.current?.at?.kind === "floor") plans.current?.soon(); }, [page]);
  useEffect(() => { if (calm) plans.current?.corner(); }, [calm]);
  useEffect(() => () => window.clearTimeout(say.current), []);
  // What it feels goes before a pose it took on its own.
  useEffect(() => { if (show && show !== "bored" && show !== "asleep") body.current?.stand(); if (show === "happy") body.current?.hop(14); }, [show]);

  const down = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault(); // the text box keeps the focus
    setMenu(null);
    const m = body.current, n = now.current, from = { x: e.clientX, y: e.clientY }, el = e.currentTarget;
    if (!m) return;
    let held = false;
    el.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => {
      if (!held && Math.hypot(ev.clientX - from.x, ev.clientY - from.y) < 5) return;
      if (!held) { held = true; setWords(null); setKnocked(false); m.take(from.x, from.y); }
      m.drag(ev.clientX, ev.clientY);
    };
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
      if (held) { m.drop(); return; }
      if (!m.idle) return;
      speak(feelingWord(n.show) ?? lineOf(n.work));
      if (!n.show || n.show === "bored" || n.show === "asleep") { m.stand(); m.hop(18); }
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
  };
  const strokes = useRef(noStrokes());
  const over = (e: React.PointerEvent) => {
    if (e.buttons || !body.current?.idle || !stroke(strokes.current, e.clientX, Date.now())) return;
    now.current.felt = petted(now.current.felt, Date.now());
    feel.current();
  };

  return (
    <div aria-hidden data-mo>
      <div ref={shade} className="pointer-events-none fixed left-0 top-0 z-40 h-1 w-11 origin-center rounded-full bg-black/30 opacity-0" />
      <div ref={box} style={{ width: SIZE, height: SIZE }} className={cn("pointer-events-none fixed left-0 top-0 z-40 transition-opacity duration-200", shown ? "opacity-100" : "invisible opacity-0")}>
        <div ref={tilt} className="absolute inset-0 origin-[50%_33px]">
          <Mo mood={work.mood} act={act} feeling={show} prop={work.prop} turn={turn} className="size-14" />
          <div
            onPointerDown={down}
            onPointerMove={over}
            onContextMenu={(e) => { e.preventDefault(); setWords(null); setMenu({ x: body.current?.x ?? 0 }); }}
            className={cn("absolute inset-x-1.5 bottom-0 top-5 touch-none select-none rounded-[45%]", shown && "pointer-events-auto", act === "held" ? "cursor-grabbing" : "cursor-grab")}
          />
        </div>
        {words && !menu && act !== "held" && act !== "air" && <Words text={words.text} x={words.x} />}
        {menu && (
          <Menu
            x={menu.x} stay={stay} close={() => setMenu(null)}
            onStay={() => setStay((v) => !v)}
            onHide={() => useCompanion.getState().setOn(false)}
          />
        )}
      </div>
    </div>
  );
}

/** Beside the middle of Mo, but never out of the window. */
const shiftOf = (x: number, width: number) => Math.round(Math.min(window.innerWidth - 10 - width - (x - SIZE / 2), Math.max(10 - (x - SIZE / 2), SIZE / 2 - width / 2)));

function Words({ text, x }: { text: string; x: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const [left, setLeft] = useState<number | null>(null);
  useEffect(() => { setLeft(shiftOf(x, ref.current?.offsetWidth ?? 0)); }, [text, x]);
  return (
    <div ref={ref} style={{ left: left ?? 0 }} className={cn("absolute bottom-full mb-1 w-max max-w-60 rounded-xl bg-raised px-3 py-1.5 text-xs leading-5 text-fg shadow-pop", left == null ? "opacity-0" : "animate-lf-pop")}>
      <span className="line-clamp-3">{text}</span>
    </div>
  );
}

const MENU_W = 148;
function Menu({ x, stay, close, onStay, onHide }: { x: number; stay: boolean; close: () => void; onStay: () => void; onHide: () => void }) {
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); close(); } };
    const away = (e: PointerEvent) => { if (!(e.target instanceof Element && e.target.closest("[data-mo-menu]"))) close(); };
    window.addEventListener("keydown", key, true);
    window.addEventListener("pointerdown", away, true);
    window.addEventListener("blur", close);
    return () => { window.removeEventListener("keydown", key, true); window.removeEventListener("pointerdown", away, true); window.removeEventListener("blur", close); };
  }, [close]);
  const item = "flex h-8 w-full items-center rounded-lg px-2.5 text-left text-ui text-fg hover:bg-surface-2";
  const pick = (f: () => void) => () => { close(); f(); };
  // Both are in Settings too; here they never take the focus from the text box.
  return (
    <div data-mo-menu onPointerDown={(e) => e.preventDefault()} style={{ left: shiftOf(x, MENU_W), width: MENU_W }} className="pointer-events-auto absolute bottom-full mb-1 animate-lf-pop rounded-xl bg-raised p-1 shadow-pop">
      <button type="button" tabIndex={-1} onClick={pick(onStay)} className={item}>{stay ? "Walk around" : "Stay here"}</button>
      <button type="button" tabIndex={-1} onClick={pick(onHide)} className={item}>Hide Mo</button>
    </div>
  );
}
