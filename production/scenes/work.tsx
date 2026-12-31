import React from "react";
import { AbsoluteFill } from "remotion";
import { C, Headline, LAYOUT, Night, Screen, Words, ramp, useFmt, useT, type Cam, type Cur, type Step } from "../components/kit";
import { Card, Shift } from "./open";

const B = 10000; // second take of a shot, third is 2 * B
const LEAD = 0.5;
const shift = <T extends { t: number }>(a: T[], by: number): T[] => a.map((k) => ({ ...k, t: k.t - by }));
const steps = (a: Step[], by: number): Step[] => a.map((s) => (s.length === 2 ? [s[0] - by, s[1]] : [s[0] - by, s[1], s[2] - by, s[3]]) as Step);
/** The same shot in scene time: full window when wide, a framed crop when narrow. */
const Shot: React.FC<{ at: number; take: string; steps: Step[]; wide: Cam[]; narrow: Cam[]; cursor?: Cur[]; children?: React.ComponentProps<typeof Screen>["children"]; leave?: number }> = ({ at: cardEnd, take, steps: st, wide, narrow, cursor, children, leave }) => {
  const at = cardEnd ? cardEnd - LEAD : 0; // already there when the light card opens onto it
  const f = useFmt(); const n = f !== "wide"; const L = LAYOUT[f]; 
  const c = n ? narrow.map((k) => (f === "square" ? { ...k, z: k.z * 0.94 } : k)) : wide;
  return <Shift by={at}><Screen take={take} steps={steps(st, at)} cams={shift(c, at)} cursor={cursor && shift(cursor, at)} stage={n ? L.view : undefined} fit={n ? 1 : 0.84} mask={n} enter={at ? 0 : 0.4} leave={leave}>{children}</Screen></Shift>;
};
/** Small honest label for footage whose waiting time was cut. */
export const Cut: React.FC<{ at: number; until: number; low?: boolean }> = ({ at, until, low }) => {
  const t = useT(); const f = useFmt(); const L = LAYOUT[f]; const o = ramp(t, at, at + 0.4) * (1 - ramp(t, until, until + 0.3)); if (!o) return null;
  const pos = f === "wide" ? { right: 44, bottom: 34 } : { right: 1080 - L.view.x - L.view.w + 18, top: low ? (f === "tall" ? 640 : 358) : L.view.y + 18 };
  return <div style={{ position: "absolute", ...pos, opacity: o * 0.92, fontFamily: `"Bricolage Grotesque Variable", sans-serif`, fontWeight: 480, fontSize: f === "wide" ? 23 : 27, color: C.cream, background: "rgba(7,11,8,0.78)", border: "1px solid rgba(233,240,216,0.18)", borderRadius: 99, padding: "7px 18px 9px" }}>Real run, waiting time cut</div>;
};

export const Agent: React.FC<{ short?: boolean }> = ({ short }) => {
  const o = short ? 2.1 : 0; const at = short ? 0 : 1.6; const q = (x: number) => x - o;
  const st: Step[] = [[q(1.6), 9], [q(2.4), 11, q(4.35), 86], [q(4.6), 87], [q(4.95), 90], [q(5.3), 91, q(7.0), 126], [q(7.0), 126, q(8.0), 170], [q(8.15), 176]];
  const s = short ? st.map((k) => (k.length === 2 ? k : k)) : st;
  return (
    <Night>
      <Shot at={at} take="agent" steps={s}
        wide={[{ t: at + 0.1, x: 760, y: 440, z: 1.0 }, { t: q(2.75), x: 836, y: 500, z: 1.78 }, { t: q(4.9), x: 850, y: 505, z: 1.86 }, { t: q(5.7), x: 836, y: 300, z: 1.6 }, { t: q(7.2), x: 836, y: 330, z: 1.66 }, { t: q(8.6), x: 836, y: 395, z: 1.42 }, { t: q(10), x: 836, y: 400, z: 1.5 }]}
        narrow={[{ t: at + 0.1, x: 836, y: 470, z: 1.5 }, { t: q(2.75), x: 836, y: 490, z: 1.74 }, { t: q(4.9), x: 836, y: 495, z: 1.78 }, { t: q(5.7), x: 836, y: 330, z: 1.74 }, { t: q(8.6), x: 836, y: 400, z: 1.74 }]}
        cursor={[{ t: q(short ? 2.2 : 1.9), x: 1050, y: 640 }, { t: q(2.3), x: 700, y: 478, click: !short }, { t: q(3.4), x: 700, y: 520 }, { t: q(4.85), x: 1190, y: 551, click: true }, { t: q(5.6), x: 1245, y: 600, hide: true }]} />
      <Headline2 text={"An *AI* *agent* that\nunderstands your research."} />
      {!short && <Card text={"An AI agent that\n*understands* your research."} until={1.6} />}
      <Cut at={q(5.4)} until={q(9.4)} />
    </Night>
  );
};
/** Narrow formats keep their headline above the framed app; wide uses the light card instead. */
const Headline2: React.FC<{ text: string; at?: number; out?: number }> = (p) => (useFmt() === "wide" ? null : <Headline {...p} />);

export const Run: React.FC<{ short?: boolean }> = ({ short }) => {
  // scene times of: plan click, approval in, allow click, runs page, report
  const T = short ? { at: 0, run: 1.0, ask: 1.5, allow: 2.45, live: 2.95, rep: 5.4, end: 7.5 } : { at: 1.5, run: 2.7, ask: 3.35, allow: 4.35, live: 4.85, rep: 8.35, end: 12.5 };
  const st: Step[] = [[T.at, 0], [T.run + 0.05, 3], [T.ask, B + 2], [T.allow - 0.25, B + 3], [T.allow + 0.06, B + 5], [T.live, B + 10], [T.live + 0.45, B + 74, T.rep - 0.35, B + 106], [T.rep, 2 * B + 14]];
  return (
    <Night x={60}>
      <Shot at={T.at} take="run,live,report" steps={st}
        wide={[{ t: T.at + 0.1, x: 800, y: 430, z: 1.15 }, { t: T.run - 0.35, x: 720, y: 480, z: 1.95 }, { t: T.run + 0.15, x: 720, y: 480, z: 1.95 }, { t: T.ask + 0.45, x: 840, y: 590, z: 1.9 }, { t: T.allow + 0.1, x: 860, y: 600, z: 1.98 }, { t: T.live + 0.3, x: 740, y: 410, z: 1.05 }, { t: T.live + 1.35, x: 985, y: 575, z: 1.72 }, { t: T.rep - 0.25, x: 985, y: 590, z: 1.8 }, { t: T.rep + 0.5, x: 836, y: 262, z: 1.7 }, { t: T.end, x: 832, y: 245, z: 1.95 }]}
        narrow={[{ t: T.at + 0.1, x: 836, y: 430, z: 1.74 }, { t: T.run - 0.3, x: 800, y: 480, z: 1.9 }, { t: T.run + 0.15, x: 800, y: 480, z: 1.9 }, { t: T.ask + 0.4, x: 836, y: 590, z: 1.76 }, { t: T.allow + 0.1, x: 836, y: 590, z: 1.76 }, { t: T.live + 0.6, x: 990, y: 440, z: 1.66 }, { t: T.rep - 0.2, x: 990, y: 560, z: 1.72 }, { t: T.rep + 0.45, x: 836, y: 275, z: 1.8 }, { t: T.end, x: 836, y: 265, z: 1.86 }]}
        cursor={[{ t: T.at + 0.2, x: 760, y: 600 }, { t: T.run, x: 554, y: 512, click: true }, { t: T.ask + 0.2, x: 700, y: 560 }, { t: T.allow, x: 1154, y: 654, click: true }, { t: T.live + 0.6, x: 1300, y: 700, hide: true }]}>
        {({ sx, sy, k }) => <Mark from={T.rep - T.at + (short ? 0.75 : 1.2 + LEAD)} x={sx(739)} y={sy(214.5)} w={161 * k} h={20 * k} />}
      </Shot>
      <Headline2 text={"From research *ideas*\nto *real* *experiments.*"} />
      {!short && <Card text={"From research ideas\nto *real* *experiments.*"} until={1.5} />}
      <Cut at={T.live + 0.5} until={T.rep - 0.3} />
    </Night>
  );
};
const Mark: React.FC<{ from: number; x: number; y: number; w: number; h: number }> = ({ from, x, y, w, h }) => { const t = useT(); return <div style={{ position: "absolute", left: x - 4, top: y, width: (w + 8) * ramp(t, from, from + 0.55), height: h, borderRadius: 5, background: "rgba(106,209,138,0.30)", borderBottom: `3px solid ${C.leaf}` }} />; };

export const Gpu: React.FC<{ last: [number, number] }> = ({ last }) => {
  const f = useFmt(); const d = 7.5;
  return (
    <Night x={30}>
      <div style={{ position: "absolute", left: 104, top: 0, bottom: 0, width: 620, display: "flex", flexDirection: "column", justifyContent: "center", gap: 14 }}>
        <Words align="left" text={"Run *locally.*"} at={0.15} size={96} weight={600} />
        <Words align="left" text={"Scale with\n*Kaggle* *GPUs.*"} at={1.75} size={96} weight={600} />
      </div>
      <Shot0 stage={{ x: 760, y: 130, w: 1060, h: 820 }} steps={[[0, 7], [2.0, 10], [2.55, B + 0], [3.8, B + 3], [4.3, B + 12], [4.75, 2 * B + last[0]], [6.0, 3 * B + 0, 6.7, 3 * B + 4]]}
        cams={[{ t: 0, x: 720, y: 380, z: 1.75 }, { t: 1.6, x: 720, y: 385, z: 1.9 }, { t: 3.0, x: 720, y: 440, z: 1.62 }, { t: 4.1, x: 720, y: 445, z: 1.62 }, { t: 5.0, x: 1005, y: 420, z: 1.5 }, { t: d, x: 1005, y: 450, z: 1.62 }]}
        cursor={[{ t: 0.4, x: 640, y: 560 }, { t: 1.95, x: 840, y: 302, click: true }, { t: 3.75, x: 911, y: 750, click: true }, { t: 4.4, x: 960, y: 800, hide: true }]} />
      {f === "wide" && <Cut at={4.6} until={7.0} />}
    </Night>
  );
};
const Shot0: React.FC<{ stage: { x: number; y: number; w: number; h: number }; steps: Step[]; cams: Cam[]; cursor?: Cur[] }> = (p) => <Screen take="kaggle,kaggle2,kaggle4,eco2" steps={p.steps} cams={p.cams} cursor={p.cursor} stage={p.stage} fit={1} mask enter={0.6} />;
