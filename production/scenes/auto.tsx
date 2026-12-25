import React from "react";
import { spring, useCurrentFrame, useVideoConfig } from "remotion";
import data from "../assets/autoresearch.json";
import { C, DISPLAY, Headline, LAYOUT, MONO, Night, Screen, Words, inOut, ramp, useFmt, useT, type Step } from "../components/kit";
import { Shift } from "./open";
import { Cut } from "./work";
import { AUTO_LONG, AUTO_SHORT } from "./plan";

/** The loop as it really ran: every experiment Labmoss archived, in order. */
export const EXPS = [...data.experiments].sort((a, b) => a.createdAt - b.createdAt).filter((e) => e.metric != null) as { status: string; metric: number; change: string }[];
/** Short names for the changes; the wording follows the archive (assets/autoresearch.json). */
import names from "../assets/experiment-names.json";
const isKept = (e: { status: string }) => e.status === "keep" || e.status === "baseline";
const PHASES = ["Baseline", "Propose", "Experiment", "Evaluate", "Keep or discard", "Repeat"];

const Chart: React.FC<{ a: typeof AUTO_LONG; x: number; y: number; w: number; h: number }> = ({ a, x, y, w, h }) => {
  const f = useCurrentFrame(); const { fps } = useVideoConfig(); const t = f / fps; const n = EXPS.length; const fm = useFmt(); const u = fm === "wide" ? 1 : 1.12;
  const lo = 0.845, hi = 0.963; const base = y + h - 40; const px = (i: number) => x + w * (0.075 + (0.85 * i) / (n - 1)); const top = (m: number) => base - 90 - (h - 190) * ((m - lo) / (hi - lo));
  const at = (i: number) => a.first + i * a.step; const hill = ramp(t, a.chart + 0.05, a.chart + 0.8);
  const ground = (X: number) => { const q = (X - (x + w / 2)) / (w * 0.56); return base + 34 - 92 * Math.sqrt(Math.max(0, 1 - q * q)) * hill; };
  let best = 0, path = ""; let end = px(0);
  EXPS.forEach((e, i) => { if (t < at(i)) return; const p = ramp(t, at(i) - 0.02, at(i) + 0.3, 0, 1, inOut); const X = i ? px(i - 1) + (px(i) - px(i - 1)) * p : px(0); if (isKept(e) && e.metric > best) { path += path ? `H${X}` + (p > 0.95 ? `V${top(e.metric)}` : "") : `M${X},${top(e.metric)}`; best = e.metric; } else path += `H${X}`; end = X; });
  const cur = Math.max(0, Math.min(n - 1, Math.floor((t - at(0)) / a.step + 0.001)));
  return (
    <svg width="100%" height="100%" style={{ position: "absolute", inset: 0 }}>
      {t > a.chart && <line x1={x} x2={x + w * ramp(t, a.chart + 0.2, a.chart + 0.9)} y1={top(0.96)} y2={top(0.96)} stroke={C.cream} strokeOpacity={0.4} strokeWidth={2} strokeDasharray="8 9" />}
      <text x={x + 4} y={top(0.96) - 14} fill={C.cream} fillOpacity={0.75 * hill} fontFamily={DISPLAY} fontSize={25 * u}>Target 0.960</text>
      {EXPS.map((e, i) => {
        const s = t < at(i) - 0.22 ? 0 : spring({ frame: f - (at(i) - 0.22) * fps, fps, config: { damping: 14, stiffness: 150, mass: 0.7 } }); if (!s) return null;
        const drop = isKept(e) ? 0 : ramp(t, at(i) + 0.22, at(i) + 0.5, 0, 1, inOut); const g = ground(px(i)) + 14; const yy = g + (top(e.metric) - g) * s; const col = isKept(e) ? C.cream : "#5d6a60"; const r = 21 * u;
        return (
          <g key={i} opacity={1 - drop * 0.42}>
            <line x1={px(i)} x2={px(i)} y1={g} y2={yy} stroke={drop > 0.5 ? "#5d6a60" : C.cream} strokeWidth={13 * u} />
            <circle cx={px(i)} cy={yy} r={r * (1 - 0.18 * drop)} fill={drop > 0.5 ? C.ink : isKept(e) ? C.leaf : C.cream} stroke={drop > 0.5 ? col : "none"} strokeWidth={6} />
            <text x={px(i)} y={Math.min(yy, top(Math.max(e.metric, ...EXPS.slice(0, i).filter(isKept).map((k) => k.metric))) + (yy - top(e.metric))) - 40 * u} textAnchor="middle" stroke="#070d09" strokeWidth={12} strokeLinejoin="round" style={{ paintOrder: "stroke" }} fontFamily={MONO} fontWeight={600} fontSize={(i === cur ? 33 : 27) * u} fill={isKept(e) ? C.leaf : "#a5afa6"} opacity={ramp(t, at(i), at(i) + 0.2)}>{e.metric.toFixed(3)}</text>
          </g>
        );
      })}
      {path && <path d={path} stroke={C.leaf} strokeWidth={4} fill="none" strokeOpacity={0.55} strokeLinejoin="round" />}
      <path d={`M${x - 10},${base + 40} ` + Array.from({ length: 41 }, (_, i) => { const X = x + w * (-0.06 + (1.12 * i) / 40); return `L${X},${ground(X)}`; }).join(" ") + ` L${x + w * 1.06},${base + 40} Z`} fill={C.moss} />
      <rect x={end} width={0} height={0} />
    </svg>
  );
};
const Story: React.FC<{ a: typeof AUTO_LONG; big: number }> = ({ a, big }) => {
  const t = useT(); const i = Math.max(0, Math.min(EXPS.length - 1, Math.floor((t - a.first + 0.22) / a.step))); const e = EXPS[i]; const lt = t - (a.first + i * a.step); const kept = isKept(e);
  const verdict = e.status === "baseline" ? "Baseline" : kept ? "Kept" : "Discarded";
  return (
    <div style={{ opacity: ramp(t, a.first - 0.3, a.first), fontFamily: DISPLAY }}>
      <div style={{ fontSize: big * 0.5, color: C.mute, fontWeight: 480 }}>Experiment {i + 1}</div>
      <div style={{ fontSize: big, lineHeight: 1.06, fontWeight: 600, letterSpacing: "-0.025em", color: C.text, marginTop: 4, minHeight: big * 2.12, display: "flex", alignItems: "flex-start" }}><span style={{ transform: `translateY(${(1 - ramp(lt, -0.22, 0.05)) * 18}px)`, opacity: ramp(lt, -0.22, 0.02) }}>{(names as string[])[i]}</span></div>
      <div style={{ display: "inline-flex", alignItems: "center", gap: 14, marginTop: 16, fontSize: big * 0.6, fontWeight: 580, color: kept ? C.leaf : "#a5afa6", opacity: ramp(lt, 0.08, 0.22) }}><span style={{ width: 16, height: 16, borderRadius: 9, background: kept ? C.leaf : "transparent", border: `3px solid ${kept ? C.leaf : "#a5afa6"}` }} />{verdict}</div>
    </div>
  );
};
const Cycle: React.FC<{ a: typeof AUTO_LONG; row?: boolean; size: number }> = ({ a, row, size }) => {
  const t = useT(); const i = Math.floor((t - a.first + 0.22) / a.step); const lt = (t - a.first + 0.22) / a.step - i; const act = t < a.first - 0.22 ? -1 : i === 0 ? 0 : i >= EXPS.length ? 5 : lt < 0.25 ? 1 : lt < 0.45 ? 2 : lt < 0.65 ? 3 : lt < 0.93 ? 4 : 5;
  return (
    <div style={{ display: "flex", flexDirection: row ? "row" : "column", flexWrap: "wrap", justifyContent: row ? "center" : undefined, gap: row ? "12px 30px" : 15 }}>
      {PHASES.map((p, k) => <div key={p} style={{ display: "flex", alignItems: "center", gap: 14, fontFamily: DISPLAY, fontSize: size, fontWeight: k === act ? 640 : 460, color: k === act ? C.leaf : "#7f8a81", opacity: ramp(t, a.chart + 0.1 + k * 0.05, a.chart + 0.5 + k * 0.05) }}><span style={{ width: 12, height: 12, borderRadius: 9, background: k === act ? C.leaf : "#3c483f" }} />{p}</div>)}
    </div>
  );
};

export const Auto: React.FC<{ short?: boolean; d: number; page: { take: string; frame: number } }> = ({ short, d, page }) => {
  const t = useT(); const f = useFmt(); const L = LAYOUT[f]; const a = short ? AUTO_SHORT : AUTO_LONG; const w = f === "wide"; const mid = ramp(t, a.page - 0.35, a.page, 0, 1, inOut);
  const sw: Step[] = [[0, 50], [a.switchAt - 0.2, 51], [a.switchAt + 0.08, 52], [a.switchAt + 0.4, 55]];
  return (
    <Night x={42} glow={1.15}>
      {t < a.chart + 0.5 && <Screen take="ar1" steps={sw} stage={w ? undefined : L.view} mask={!w} fit={w ? 0.84 : 1} enter={0.5} leave={a.chart - 0.25}
        cams={w ? [{ t: 0, x: 900, y: 470, z: 1.5 }, { t: a.switchAt - 0.1, x: 985, y: 480, z: 2.0 }, { t: a.chart, x: 900, y: 490, z: 1.9 }] : [{ t: 0, x: 900, y: 460, z: 1.6 }, { t: a.switchAt - 0.1, x: 960, y: 480, z: 1.8 }, { t: a.chart, x: 850, y: 480, z: 1.74 }]}
        cursor={[{ t: 0.2, x: 900, y: 640 }, { t: a.switchAt, x: 1191, y: 486, click: true }, { t: a.chart + 0.4, x: 1230, y: 560 }]} />}
      {t > a.chart - 0.3 && t < a.page + 0.1 && <div style={{ position: "absolute", inset: 0, opacity: 1 - mid, transform: `scale(${1 + mid * 0.04})` }}>
        {w ? <>
          <Chart a={a} x={760} y={120} w={1050} h={840} />
          <div style={{ position: "absolute", left: 104, top: 150 }}><Cycle a={a} size={34} /></div>
          <div style={{ position: "absolute", left: 104, top: 560, width: 590 }}><Story a={a} big={60} /></div>
        </> : <>
          <Chart a={a} x={70} y={f === "tall" ? 730 : 400} w={940} h={f === "tall" ? 690 : 460} />
          <div style={{ position: "absolute", left: 70, right: 70, top: f === "tall" ? 440 : 216 }}><Story a={a} big={f === "tall" ? 72 : 50} /></div>
        </>}
      </div>}
      {!w && <><Headline text={"Turn on\n*AutoResearch.*"} out={a.page - 0.4} />{t > a.page - 0.1 && <Headline text={"Research that\n*keeps* *moving.*"} at={a.page} />}</>}
      {t > a.page - 0.1 && <Shift by={a.page - 0.05}>
        {w && <div style={{ position: "absolute", left: 0, right: 0, top: 56, textAlign: "center" }}><Words text="Research that *keeps* *moving.*" at={0.1} size={76} weight={600} /><Words text="An autonomous experiment loop. Guided by evidence." at={0.7} gap={0.05} size={34} weight={440} color="#b9c2b6" style={{ marginTop: 14, letterSpacing: "-0.005em" }} /></div>}
        <Screen take={page.take} steps={[[0, page.frame]]} stage={w ? { x: 256, y: 236, w: 1408, h: 792 } : f === "tall" ? { ...L.view, h: 820 } : L.view} fit={1} mask enter={0.6} cams={w ? [{ t: 0.1, x: 834, y: 420, z: 1.22 }, { t: 1.6, x: 834, y: 440, z: 1.36 }, { t: d - a.page, x: 834, y: 450, z: 1.41 }] : [{ t: 0.1, x: 834, y: 420, z: 1.4 }, { t: d - a.page, x: 834, y: 460, z: 1.46 }]} />
      </Shift>}
      <Cut low={!w} at={a.first} until={a.page - 0.5} />
    </Night>
  );
};
