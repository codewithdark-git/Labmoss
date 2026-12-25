import React from "react";
import { AbsoluteFill, Composition, Sequence, Still, registerRoot } from "remotion";
import captions from "../assets/captions.json";
import { C, Headline, LAYOUT, Logo, Night, Screen, Words, ramp, useFmt, useT, type Cur, type Step } from "../components/kit";
import { Brand, Hook, Meet } from "./open";
import { Agent, Gpu, Run } from "./work";
import { Auto, EXPS } from "./auto";
import { CUTS, FPS, starts, total, type CutId, type SceneDef } from "./plan";
import shots from "../assets/shots.json";

const Space: React.FC = () => {
  const L = LAYOUT.wide; const s = shots.tour;
  return (
    <Night x={65}>
      <Headline text={"Everything your research needs.\n*In* *one* *workspace.*"} at={0.1} />
      <Screen take="eco,tour" stage={L.view} fit={1} mask enter={0} steps={s.steps as Step[]} cams={s.cams} cursor={s.cursor as Cur[]} />
    </Night>
  );
};
const Eco: React.FC = () => {
  const t = useT(); const L = LAYOUT.wide; const list = shots.eco; const i = Math.min(list.length - 1, Math.floor(t / 0.8)); const v = { ...L.view, y: 150, h: 740, w: 1316, x: 302 };
  return (
    <Night x={50}>
      {list.map((e: any, k: number) => { const a = k * 0.8, lt = t - a; if (lt < 0 || lt > 1.05 && k < list.length - 1) return null; const out = k < list.length - 1 ? ramp(lt, 0.78, 1.0) : 0;
        return <Sequence key={k} from={Math.round(a * FPS)} layout="none"><AbsoluteFill style={{ transform: `translateX(${(1 - ramp(lt, 0, 0.4)) * 210}px) scale(${1 - out * 0.05})`, opacity: ramp(lt, 0, 0.16) * (1 - out) }}><Screen take="eco,eco2" stage={v} fit={1} mask enter={0} steps={[[0, e.frame]]} cams={[{ t: 0, x: e.x, y: e.y, z: e.z }, { t: 1.4, x: e.x, y: e.y, z: e.z * 1.05 }]} /></AbsoluteFill></Sequence>; })}
      <div style={{ position: "absolute", top: 56, left: 0, right: 0, display: "flex", justifyContent: "center", gap: 44 }}>
        {list.map((e: any, k: number) => <div key={k} style={{ fontFamily: `"Bricolage Grotesque Variable"`, fontSize: 34, fontWeight: k === i ? 620 : 440, color: k === i ? C.leaf : "#7f8a81" }}>{e.label}</div>)}
      </div>
      <div style={{ position: "absolute", bottom: 62, left: 0, right: 0 }}><Words text="Your entire research workflow. *Connected.*" at={0.15} size={62} weight={600} /></div>
    </Night>
  );
};

const Captions: React.FC<{ cut: CutId }> = ({ cut }) => {
  const t = useT(); const f = useFmt(); const L = LAYOUT[f]; const c = captions[cut].find((k) => t >= k.a && t < k.b + 0.12); if (!c) return null;
  const s = CUTS[cut].scenes, at = starts(s); const id = s[at.findIndex((a, i) => t >= a && t < a + s[i].d)]?.id; if (id === "brand") return null;
  return <div style={{ position: "absolute", left: 0, right: 0, top: L.cap, textAlign: "center" }}><span style={{ display: "inline-block", fontFamily: `"Bricolage Grotesque Variable"`, fontWeight: 580, fontSize: L.capSize, lineHeight: 1.15, color: "#fff", background: "rgba(5,9,6,0.82)", padding: "10px 26px 14px", borderRadius: 18, maxWidth: f === "wide" ? 1500 : 980 }}>{c.text}</span></div>;
};
const one = (s: SceneDef) => {
  switch (s.id) {
    case "hook": return <Hook short={s.short} d={s.d} />;
    case "meet": return <Meet short={s.short} d={s.d} />;
    case "space": return <Space />;
    case "agent": return <Agent short={s.short} />;
    case "run": return <Run short={s.short} />;
    case "gpu": return <Gpu last={shots.gpu as [number, number]} />;
    case "auto": return <Auto short={s.short} d={s.d} page={shots.page} />;
    case "eco": return <Eco />;
    case "brand": return <Brand d={s.d} />;
  }
};
export const Film: React.FC<{ cut: CutId }> = ({ cut }) => {
  const def = CUTS[cut]; const at = starts(def.scenes);
  return (
    <AbsoluteFill style={{ background: C.ink }}>
      {def.scenes.map((s, i) => <Sequence key={i} from={Math.round(at[i] * FPS)} durationInFrames={Math.round(s.d * FPS)}>{one(s)}</Sequence>)}
      {def.captions && <Captions cut={cut} />}
    </AbsoluteFill>
  );
};
const Thumb: React.FC = () => (
  <Night glow={1.3} x={25}>
    <div style={{ position: "absolute", left: 84, top: 0, bottom: 0, width: 800, display: "flex", flexDirection: "column", justifyContent: "center" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 24, marginBottom: 46 }}><Logo size={112} grown /><Words text="Labmoss" at={-3} size={84} color={C.cream} weight={640} /></div>
      <Words align="left" text={"An AI\nresearch lab\non your\n*desktop.*"} at={-3} size={136} weight={650} leading={0.98} />
    </div>
    <Screen take={shots.page.take} steps={[[-3, shots.page.frame]]} stage={{ x: 900, y: 130, w: 1120, h: 820 }} fit={1} mask enter={0} cams={[{ t: -3, x: 762, y: 500, z: 1.6 }]} />
  </Night>
);
registerRoot(() => (
  <>
    {(Object.keys(CUTS) as CutId[]).map((c) => <Composition key={c} id={c} component={Film} defaultProps={{ cut: c }} width={CUTS[c].width} height={CUTS[c].height} fps={FPS} durationInFrames={total(c) * FPS} />)}
    <Still id="thumbnail" component={Thumb} width={1920} height={1080} />
  </>
));
void EXPS;
