// Mo: Labmoss's character. A cushion of moss with a face, two hands, two feet and the three stalks of the app's icon
// on its head. The stalks go the way the numbers go, whatever Mo does or feels: only its face, hands and feet turn.
// Drawing only; components/mission/Companion.tsx makes it walk, fall and swing.
import { useEffect, useRef, type CSSProperties } from "react";
import { nextBeat, type Prop } from "../../lib/companion";
import type { Feeling } from "../../lib/moFeelings";
import type { Mood } from "../../lib/mood";
import { cn } from "../ui";
import "./mo.css";

export type Act = "stand" | "walk" | "climb" | "air" | "glide" | "held" | "sit" | "dangle" | "peek";

const X = [21.5, 32, 42.5];
const FOOT = 37;
type Head = [x: number, y: number, bend?: number];
const UP: Head[] = [[20.8, 22], [32, 14.5], [43.2, 7]];
const STALKS: Record<Mood, Head[]> = {
  rest: UP, grow: UP, up: UP, cheer: UP, ask: UP,
  down: [[20.8, 7], [32, 14.5], [43.2, 22]],
  flat: [[20.8, 14.5], [32, 14.5], [43.2, 14.5]],
  sleep: [[16.5, 26, 4], [31, 22], [48, 26, 4]],
  worse: [[24, 10.5, 2.5], [35.5, 18, 3], [47.5, 26, 3.5]],
  // Wilted: each head hangs at its own side, so that nothing crosses.
  upset: [[4.8, 38.5, 16.5], [35.4, 22, 9.5], [59.2, 38.5, 16.5]],
};
/** Bent, a stalk goes up first and then over, and the head hangs `bend` below the top. */
const curve = (x: number, [hx, hy, bend = 0]: Head) => {
  const top = bend ? hy - bend : (FOOT + hy) / 2;
  return `M ${x} ${FOOT} C ${x} ${top} ${hx} ${top} ${hx} ${hy}`;
};

/** The cushion: one outline, drawn once wider in the dark colour as its rim. */
const TUFTS: [number, number, number][] = [[13.6, 44, 6.8], [20.4, 37, 7.6], [31.8, 33.8, 8.6], [43.4, 36.8, 7.7], [50.4, 43.8, 6.8]];
const CUSHION = "M7 51.5C7 41 18 34.5 32 34.5S57 41 57 51.5C57 58 52.6 61 46 61H18C11.4 61 7 58 7 51.5Z";
const Cushion = () => <>{TUFTS.map(([cx, cy, r]) => <circle key={cx} cx={cx} cy={cy} r={r} />)}<path d={CUSHION} /></>;

const EYE = [25.8, 38.2];
type Look = "open" | "wide" | "happy" | "shut" | "squint" | "dizzy" | "cross" | "flat" | "sad" | "worried" | "down";
function lookOf(mood: Mood, act: Act, feeling: Feeling | null, prop: Prop): Look {
  if (feeling === "oof") return "squint";
  if (feeling === "dizzy") return "dizzy";
  if (act === "held" || act === "air") return "wide";
  if (feeling === "cross") return "cross";
  if (feeling === "happy" || feeling === "pleased") return "happy";
  if (feeling === "hiding" || feeling === "asleep" || mood === "sleep") return "shut";
  if (mood === "cheer") return "happy";
  if (mood === "upset") return "sad";
  if (mood === "worse") return "worried";
  if (mood === "flat") return "flat";
  return prop === "laptop" ? "down" : "open";
}

const line = { fill: "none", stroke: "var(--mo-ink)", strokeLinecap: "round", strokeLinejoin: "round" } as const;
function Eyes({ look }: { look: Look }) {
  const both = (f: (x: number, side: -1 | 1) => React.ReactNode) => EYE.map((x, i) => <g key={x} transform={`translate(${x} 47.6)`}>{f(x, i ? 1 : -1)}</g>);
  if (look === "happy") return <>{both(() => <path d="M-3.2 1.3Q0-3.9 3.2 1.3" {...line} strokeWidth="2.2" />)}</>;
  if (look === "shut") return <>{both(() => <path d="M-3 0Q0 2.8 3 0" {...line} strokeWidth="2" />)}</>;
  if (look === "squint") return <>{both((_, s) => <path d="M-2.4-2.6L2 0L-2.4 2.6" transform={s > 0 ? "scale(-1 1)" : undefined} {...line} strokeWidth="2.1" />)}</>;
  if (look === "dizzy") return <>{both(() => <path className="mo-spin" d="M0 0C.9-1.3 2.3-.2 1.7 1.1C.9 2.8-1.8 2.5-2.4.4C-3.1-2.2-.6-4.1 1.6-3.7" {...line} strokeWidth="1.5" />)}</>;
  const wide = look === "wide";
  const [rx, ry] = wide ? [3.5, 4.2] : look === "flat" || look === "cross" ? [2.8, 3] : look === "sad" ? [3.1, 3.7] : [2.8, 3.5];
  return (
    <>
      <g className="mo-look">
        <g className="mo-blink" transform={look === "down" ? "translate(0 1)" : undefined}>
          {both(() => (
            <>
              <ellipse rx={rx} ry={ry} fill="var(--mo-ink)" />
              <circle cx={wide ? 1.2 : 0.95} cy={wide ? -1.5 : -1.2} r={wide ? 1.35 : 1.05} fill="#fff" />
              {(look === "sad" || wide) && <circle cx="-1.1" cy="1.5" r="0.7" fill="#fff" opacity="0.8" />}
              {(look === "flat" || look === "cross") && <rect x="-3.6" y="-3.6" width="7.2" height={look === "cross" ? 3 : 2.6} fill="var(--mo-face)" />}
            </>
          ))}
        </g>
      </g>
      {look === "cross" && both((_, s) => <path d={s < 0 ? "M-3.4-2.4L3-.2" : "M3.4-2.4L-3-.2"} {...line} strokeWidth="2" />)}
      {look === "flat" && both(() => <path d="M-3.2-1.1H3.2" {...line} strokeWidth="1.7" />)}
      {(look === "sad" || look === "worried") && both((_, s) => <path d={s < 0 ? "M-3.2-4.5L2.2-6.4" : "M3.2-4.5L-2.2-6.4"} {...line} strokeWidth="1.6" />)}
    </>
  );
}

function Mouth({ look, mood }: { look: Look; mood: Mood }) {
  if (look === "wide") return <ellipse cx="32" cy="53.4" rx="1.9" ry="2.3" fill="var(--mo-ink)" />;
  if (look === "happy") return <g><path d="M28.4 51.2h7.2a3.6 4 0 0 1-7.2 0z" fill="var(--mo-ink)" /><path d="M30.4 54.2a2.2 1.5 0 0 1 3.2 0 3 2.4 0 0 1-3.2 0z" fill="var(--mo-blush)" /></g>;
  const d = look === "squint" || look === "dizzy" ? "M28.4 53.2q1.2-1.6 2.4 0t2.4 0 2.4 0"
    : look === "cross" ? "M29.6 53.6q2.2-1.9 4.8-.5"
    : look === "sad" || look === "worried" ? "M29 54q3-3 6 0"
    : look === "flat" ? "M29.4 53h5.2"
    : look === "shut" ? "M31 52.4q1 1 2 0"
    : mood === "up" || mood === "down" ? "M28.4 51.4q3.6 3.8 7.2 0" : "M29.4 51.6q2.6 2.6 5.2 0";
  return <path d={d} {...line} strokeWidth="1.7" />;
}

/** The hands go with what they do. */
type Arms = "rest" | "up" | "flail" | "wave" | "type" | "lens" | "glass" | "cross" | "lap" | "climb";
function armsOf(mood: Mood, act: Act, feeling: Feeling | null, prop: Prop): Arms {
  if (act === "held" || act === "air") return "flail";
  if (act === "glide") return "up";
  if (act === "climb") return "climb";
  if (feeling === "cross") return "cross";
  if (feeling === "hiding") return "rest";
  if (feeling === "happy" || (!feeling && mood === "cheer")) return "up";
  if (feeling === "dizzy") return "rest";
  if (act === "sit" || act === "dangle" || feeling === "pleased") return "lap";
  if (act === "walk") return "rest";
  if (mood === "ask") return "wave";
  return prop === "laptop" ? "type" : prop === "lens" ? "lens" : prop === "hourglass" ? "glass" : "rest";
}
const Arm = ({ side, x }: { side: "a" | "b"; x: number }) => (
  <g transform={`translate(${x} 49)`}>
    <g className={`mo-arm mo-arm-${side}`}>
      <g className="mo-limb">
        <path d="M0 0V5" stroke="var(--mo-rim)" strokeWidth="7" strokeLinecap="round" /><circle cy="6.2" r="4.3" fill="var(--mo-rim)" />
        <path d="M0 0V5" stroke="var(--mo-body)" strokeWidth="4.6" strokeLinecap="round" /><circle cy="6.2" r="3.1" fill="var(--mo-lit)" />
      </g>
    </g>
  </g>
);

function Held({ prop }: { prop: Prop }) {
  if (prop === "laptop") {
    return (
      <g className="mo-prop">
        <path d="M21.4 50.6h21.2q1.4 0 1.6 1.4l1.4 10.2H18.4l1.4-10.2q.2-1.4 1.6-1.4z" fill="var(--mo-case)" stroke="var(--mo-case-rim)" strokeWidth="1" />
        {/* The lid carries the app's sign. */}
        <g stroke="var(--mo-stem)" strokeWidth="1.1" strokeLinecap="round" fill="var(--mo-stem)"><path d="M29 59v-1.4M32 59v-2.8M35 59v-4.2" /><circle cx="29" cy="57.2" r=".9" /><circle cx="32" cy="55.8" r=".9" /><circle cx="35" cy="54.4" r=".9" /></g>
      </g>
    );
  }
  if (prop === "lens") {
    return (
      <g className="mo-prop mo-lens">
        <path d="M44.4 53.6l6 6.4" stroke="var(--mo-wood)" strokeWidth="3.4" strokeLinecap="round" />
        <circle cx="38.6" cy="47.6" r="8" fill="var(--mo-glass)" stroke="var(--mo-case-rim)" strokeWidth="2" />
        <g className="mo-look"><g className="mo-blink"><ellipse cx="38.4" cy="47.8" rx="4.2" ry="5.1" fill="var(--mo-ink)" /><circle cx="40" cy="45.8" r="1.6" fill="#fff" /></g></g>
        <path d="M33.4 44.4q1.5-2.6 4-3.1" stroke="#fff" strokeWidth="1.4" strokeLinecap="round" fill="none" opacity="0.9" />
      </g>
    );
  }
  if (prop === "hourglass") {
    return (
      <g className="mo-prop mo-glass">
        <path d="M58.8 47.4h7q0 4.4-2.8 6.6 2.8 2.2 2.8 6.6h-7q0-4.4 2.8-6.6-2.8-2.2-2.8-6.6z" fill="var(--mo-glass)" stroke="var(--mo-case-rim)" strokeWidth="1" />
        <path d="M59.8 60q.4-3 2.5-3.6 2.1.6 2.5 3.6zM60.3 49.6h4q-.6 2.4-2 3.5-1.4-1.1-2-3.5z" fill="var(--mo-gold)" />
        <path d="M57.4 46.8h9.8M57.4 61.2h9.8" stroke="var(--mo-wood)" strokeWidth="2.2" strokeLinecap="round" />
      </g>
    );
  }
  return null;
}

const Foot = ({ x, side, y = 60.2 }: { x: number; side: string; y?: number }) => (
  <g className={`mo-foot mo-foot-${side}`}><ellipse cx={x} cy={y} rx="5.8" ry="3.4" fill="var(--mo-rim)" /><ellipse cx={x} cy={y - 0.3} rx="4.7" ry="2.4" fill="var(--mo-foot)" /></g>
);
/** Legs that hang down, over an edge or in the air. */
const Leg = ({ x, side, long }: { x: number; side: string; long: number }) => (
  <g className={`mo-leg mo-leg-${side}`} style={{ transformOrigin: `${x}px 58px` }}>
    <path d={`M${x} 57v${long}`} stroke="var(--mo-rim)" strokeWidth="5.4" strokeLinecap="round" /><ellipse cx={x} cy={58 + long} rx="4.9" ry="3.5" fill="var(--mo-rim)" />
    <path d={`M${x} 57v${long}`} stroke="var(--mo-foot)" strokeWidth="3.2" strokeLinecap="round" /><ellipse cx={x} cy={57.8 + long} rx="3.8" ry="2.5" fill="var(--mo-foot)" />
  </g>
);
/** Sitting: the soles look at you. */
const Sole = ({ x }: { x: number }) => (
  <g><ellipse cx={x} cy="58.8" rx="5" ry="4.9" fill="var(--mo-rim)" /><ellipse cx={x} cy="58.8" rx="3.9" ry="3.8" fill="var(--mo-foot)" /><ellipse cx={x} cy="59.6" rx="1.9" ry="1.6" fill="var(--mo-lit)" opacity="0.7" /></g>
);
const Star = ({ i }: { i: number }) => <path className="mo-star" style={{ "--i": i } as CSSProperties} d="M0-3.4L.95-.95 3.4 0 .95.95 0 3.4-.95.95-3.4 0-.95-.95Z" fill="var(--mo-gold)" stroke="var(--mo-gold-rim)" strokeWidth="0.6" />;

/** Blinks, breaths and glances at uneven times. Each is one short motion, so nothing is drawn in between. */
function useBeats(svg: React.RefObject<SVGSVGElement | null>, s: { mood: Mood; act: Act; feeling: Feeling | null; prop: Prop }, quiet: boolean) {
  const { mood, act, feeling, prop } = s;
  useEffect(() => {
    const el = svg.current;
    if (quiet || !el || act === "walk" || act === "climb" || act === "held" || act === "air" || act === "glide" || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    let t = 0;
    const next = (wait: number) => {
      t = window.setTimeout(() => {
        if (document.hidden) { next(4000); return; }
        const b = nextBeat({ mood, feeling, prop, act }, [Math.random(), Math.random()]);
        el.dataset.beat = b.beat;
        el.style.setProperty("--mo-side", Math.random() < 0.5 ? "-1" : "1");
        t = window.setTimeout(() => { delete el.dataset.beat; next(b.after); }, b.ms);
      }, wait);
    };
    next(mood === "ask" || prop ? 350 : 900 + Math.random() * 1600);
    return () => { window.clearTimeout(t); delete el.dataset.beat; };
  }, [svg, mood, act, feeling, prop, quiet]);
}

/** `className` sets the size. Decorative: the words are beside it. `turn`: -1 left, 0 to you, 1 right. */
export function Mo({ mood, act = "stand", feeling = null, prop = null, turn = 0, shadow = true, still = false, className }: {
  mood: Mood; act?: Act; feeling?: Feeling | null; prop?: Prop; turn?: -1 | 0 | 1; shadow?: boolean; /** No small motions of its own. */ still?: boolean; className?: string;
}) {
  const svg = useRef<SVGSVGElement>(null);
  const carries = act === "stand" && !feeling ? prop : null;
  useBeats(svg, { mood, act, feeling, prop: carries }, still);
  const look = lookOf(mood, act, feeling, carries), arms = armsOf(mood, act, feeling, carries);
  const sits = act === "sit" || feeling === "dizzy" || feeling === "asleep";
  const hangs = act === "dangle" && (!feeling || feeling === "bored"), flies = act === "held" || act === "air" || act === "glide";
  const pose = feeling === "hiding" ? "hide" : flies ? "fly" : hangs ? "dangle" : sits ? "sit" : act;
  return (
    <svg
      ref={svg} aria-hidden viewBox="0 0 64 64" data-mood={mood} data-act={act} data-pose={pose} data-feeling={feeling ?? undefined} data-arms={arms} data-prop={carries ?? undefined}
      style={{ "--mo-turn": feeling === "cross" ? turn * 1.7 || 1.7 : act === "climb" ? 0 : turn } as CSSProperties}
      className={cn("mo size-12 shrink-0 overflow-visible", className)}
    >
      {shadow && !flies && act !== "climb" && act !== "peek" && <ellipse className="mo-shadow" cx="32" cy="62.4" rx={hangs ? 21 : 24} ry="2.2" />}
      {act === "glide" && (
        <g className="mo-leaf">
          <path d="M13-7Q32 2 51-7" stroke="var(--mo-rim)" strokeWidth="1.3" fill="none" /><path d="M10-6L17 41M54-6L47 41" stroke="var(--mo-rim)" strokeWidth="1.1" fill="none" />
          <path d="M4-4Q10-27 32-27T60-4Q46-10 32-10T4-4Z" fill="var(--mo-lit)" stroke="var(--mo-rim)" strokeWidth="1.4" strokeLinejoin="round" /><path d="M32-27V-10M32-20L20-12M32-20L44-12M32-25L13-10M32-25L51-10" stroke="var(--mo-foot)" strokeWidth="1" fill="none" opacity="0.7" />
        </g>
      )}
      <g className="mo-pose">
        {flies && <><Leg x={25.5} side="a" long={6} /><Leg x={38.5} side="b" long={6} /></>}
        <g className="mo-body">
          {STALKS[mood].map((h, i) => (
            <g key={i} className="mo-lag" data-stalk={i} style={{ transformOrigin: `${X[i]}px ${FOOT}px` }}>
              <g className="mo-stalk" style={{ "--i": i, transformOrigin: `${X[i]}px ${FOOT}px` } as CSSProperties}>
                <path d={curve(X[i], h)} style={{ d: `path("${curve(X[i], h)}")` } as CSSProperties} className="mo-line" fill="none" stroke="var(--mo-rim)" strokeWidth="4.6" strokeLinecap="round" />
                <path d={curve(X[i], h)} style={{ d: `path("${curve(X[i], h)}")` } as CSSProperties} className="mo-line" fill="none" stroke="var(--mo-stem)" strokeWidth="2.6" strokeLinecap="round" />
                <g className="mo-head" style={{ transform: `translate(${h[0]}px, ${h[1]}px)` }}>
                  <circle r="5.6" fill="var(--mo-rim)" /><circle r="4.6" className="mo-ball" /><ellipse cx="-1.4" cy="-1.7" rx="1.5" ry="1.1" fill="#fff" opacity="0.6" transform="rotate(-30)" />
                </g>
              </g>
            </g>
          ))}
          <g fill="var(--mo-rim)" stroke="var(--mo-rim)" strokeWidth="2.4" strokeLinejoin="round"><Cushion /></g>
          <g fill="var(--mo-body)"><Cushion /></g>
          {/* Light from above, shade below, and the short leaves of the moss. */}
          <path d="M8.2 54.5Q32 62.5 55.8 54.5Q54 61 46 61H18Q10 61 8.2 54.5Z" fill="var(--mo-foot)" opacity="0.55" />
          <g fill="var(--mo-lit)"><path d="M14.4 37.2a6.2 5 0 0 1 9.6-4.6q-5.8.6-9.6 4.6z" /><path d="M25.6 30.6a7.2 5.6 0 0 1 12.2-.2q-6-2.4-12.2.2z" /><path d="M40 32.8a6.6 5 0 0 1 9.4 3.8q-4-3.6-9.4-3.8z" /><circle cx="11.6" cy="42.4" r="1.7" /><circle cx="52" cy="42.2" r="1.6" /></g>
          <g stroke="var(--mo-foot)" strokeWidth="1.3" strokeLinecap="round" fill="none"><path d="M10.8 50.4l1.4 2.2 1.4-2.2M50.6 50.8l1.4 2.2 1.4-2.2M17.4 40.6l1.1 1.8 1.1-1.8M45.4 39.8l1.1 1.8 1.1-1.8" /></g>

          {act === "climb" && <path d="M24 44l1.6 2.6 1.6-2.6M37 41.5l1.6 2.6 1.6-2.6M30 52l1.6 2.6 1.6-2.6M41.5 52.5l1.6 2.6 1.6-2.6" stroke="var(--mo-foot)" strokeWidth="1.5" strokeLinecap="round" fill="none" />}
          {pose === "hide" && <g className="mo-den"><path d="M17.5 50Q20 41.5 32 41.5T46.5 50Q41 57.5 32 57.5T17.5 50Z" fill="var(--mo-rim)" /><g className="mo-blink">{EYE.map((x) => <g key={x}><ellipse cx={x} cy="49.3" rx="3.7" ry="5.2" fill="var(--mo-face)" /><ellipse cx={x + 1.2} cy="50.4" rx="1.9" ry="3" fill="var(--mo-ink)" /></g>)}</g></g>}
          {act !== "climb" && pose !== "hide" && (
            <g className="mo-turn">
              <ellipse cx="32" cy="48.8" rx="15" ry="9.8" fill="var(--mo-face)" />
              {/* A fringe of moss over the forehead. */}
              <path d="M16.2 46Q18 37.6 32 37.6T47.8 46Q46 43.2 43.6 43.6 42.6 40.6 39.2 42.2 37.4 40.6 35.2 43.4 33.4 39.8 29.8 41.8 27.6 40 25.8 43.6 22.6 41 21.2 44 18.4 43.4 16.2 46Z" fill="var(--mo-body)" />
              <g className="mo-features">
                <g fill="var(--mo-blush)" className="mo-cheeks"><ellipse cx="21" cy="52" rx="2.5" ry="1.7" /><ellipse cx="43" cy="52" rx="2.5" ry="1.7" /></g>
                <Eyes look={look} />
                <Mouth look={look} mood={mood} />
                {mood === "upset" && look === "sad" && <path className="mo-tear" d="M24.2 51.4q-2.2 3.3 0 4.2 2.2-.9 0-4.2z" fill="var(--mo-tear)" />}
              </g>
            </g>
          )}
          {pose === "sit" && <><Sole x={22} /><Sole x={42} /></>}
          {(pose === "stand" || pose === "walk" || pose === "climb") && <><Foot x={23.6} side="a" /><Foot x={40.4} side="b" /></>}
          <Held prop={carries} />
          {act !== "peek" && pose !== "hide" && <><Arm side="a" x={11.8} /><Arm side="b" x={52.2} /></>}
        </g>
        {hangs && <><Leg x={25} side="a" long={9} /><Leg x={39} side="b" long={9} /></>}
      </g>
      {act === "peek" && <g className="mo-grip"><circle cx="16" cy="61.6" r="4.6" fill="var(--mo-rim)" /><circle cx="48" cy="61.6" r="4.6" fill="var(--mo-rim)" /><circle cx="16" cy="61.4" r="3.4" fill="var(--mo-lit)" /><circle cx="48" cy="61.4" r="3.4" fill="var(--mo-lit)" /></g>}
      {feeling === "dizzy" && <g transform="translate(32 24)">{[0, 1, 2].map((i) => <Star key={i} i={i} />)}</g>}
      {feeling === "cross" && <g className="mo-huff" fill="none" stroke="var(--mo-huff)" strokeWidth="1.9" strokeLinecap="round"><path d="M4 33q-3-1-3-4M8 28q-2.6-1.6-2-4.6" /></g>}
      {feeling === "pleased" && <path className="mo-heart" d="M55 18.4c-1.6-3-6-1.8-5.6 1.6.3 2.3 3 3.9 5.6 6 2.6-2.1 5.3-3.7 5.6-6 .4-3.4-4-4.6-5.6-1.6z" fill="var(--mo-heart)" />}
      {(feeling === "asleep" || (!feeling && mood === "sleep" && !flies)) && <g className="mo-z" fill="none" stroke="var(--mo-huff)" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><path d="M58 25h5.4l-5.4 6.4h5.4" /><path d="M64 14.5h4l-4 4.8h4" /></g>}
      {!feeling && mood === "cheer" && !flies && <g className="mo-spark" stroke="var(--mo-gold)" strokeWidth="2.2" strokeLinecap="round"><path d="M6 27l-3.6-3" /><path d="M57 27l3.6-3" /><path d="M10.5 17.5l-1.8-4" /><path d="M54 17l1.6-4" /></g>}
    </svg>
  );
}
