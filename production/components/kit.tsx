// Shared look and motion of the film: colours from Labmoss' own Moss theme and logo.
import React from "react";
import { AbsoluteFill, Easing, Img, interpolate, spring, staticFile, useCurrentFrame, useVideoConfig } from "remotion";
import "@fontsource-variable/bricolage-grotesque/wght.css";

export const C = { ink: "#070b08", night: "#0b100c", moss: "#2f5237", cream: "#e9f0d8", paper: "#eef3e4", leaf: "#6ad18a", deep: "#0b7a3e", text: "#e8ede9", mute: "#8d968e", inkText: "#142017", violet: "#c4a4fe", amber: "#eeb154" };
export const DISPLAY = `"Bricolage Grotesque Variable", "Segoe UI", sans-serif`;
export const MONO = `"Cascadia Code", "Cascadia Mono", Consolas, monospace`;
export const inOut = Easing.bezier(0.65, 0, 0.2, 1);
export const out = Easing.bezier(0.16, 1, 0.3, 1);
const clamp = { extrapolateLeft: "clamp", extrapolateRight: "clamp" } as const;
/** Seconds since the start of the enclosing sequence. */
export const useT = () => useCurrentFrame() / useVideoConfig().fps;
export const ramp = (t: number, a: number, b: number, from = 0, to = 1, easing = out) => interpolate(t, [a, b], [from, to], { ...clamp, easing });

/** Night: near-black green with one soft light from above, like the app's own pages. */
export const Night: React.FC<{ glow?: number; x?: number; children?: React.ReactNode }> = ({ glow = 1, x = 50, children }) => {
  const t = useT();
  return (
    <AbsoluteFill style={{ background: C.ink }}>
      <AbsoluteFill style={{ background: `radial-gradient(75% 60% at ${x + Math.sin(t * 0.25) * 4}% -12%, rgba(74,150,96,${0.34 * glow}), transparent 70%), radial-gradient(60% 50% at ${100 - x}% 118%, rgba(40,110,110,${0.16 * glow}), transparent 70%)` }} />
      {children}
    </AbsoluteFill>
  );
};
export const Paper: React.FC<{ children?: React.ReactNode }> = ({ children }) => (
  <AbsoluteFill style={{ background: `radial-gradient(90% 80% at 50% 30%, #f7faf0, ${C.paper} 60%, #e3ead6)` }}>{children}</AbsoluteFill>
);

/** Words settle one after another out of a soft blur. `*word*` takes the accent colour. */
export const Words: React.FC<{ text: string; at?: number; out?: number; size: number; color?: string; accent?: string; weight?: number; gap?: number; align?: "center" | "left"; leading?: number; width?: number | string; style?: React.CSSProperties }> = ({
  text, at = 0, out: end, size, color = C.text, accent = C.leaf, weight = 560, gap = 0.075, align = "center", leading = 1.08, width, style,
}) => {
  const t = useT();
  const gone = end === undefined ? 0 : ramp(t, end, end + 0.35, 0, 1, inOut);
  let i = 0;
  return (
    <div style={{ fontFamily: DISPLAY, fontWeight: weight, fontSize: size, lineHeight: leading, letterSpacing: "-0.028em", color, textAlign: align, width, opacity: 1 - gone, filter: gone ? `blur(${gone * size * 0.08}px)` : undefined, transform: `translateY(${-gone * size * 0.18}px)`, ...style }}>
      {text.split("\n").map((line, k) => (
        <div key={k}>
          {line.split(" ").map((w, j) => {
            const p = ramp(t, at + i * gap, at + i++ * gap + 0.6);
            const hot = w.startsWith("*"); const clean = w.replace(/\*/g, "");
            return <span key={j} style={{ display: "inline-block", whiteSpace: "pre", color: hot ? accent : undefined, opacity: p, transform: `translateY(${(1 - p) * size * 0.32}px)`, filter: p < 1 ? `blur(${(1 - p) * size * 0.1}px)` : undefined }}>{clean + (j < line.split(" ").length - 1 ? " " : "")}</span>;
          })}
        </div>
      ))}
    </div>
  );
};

// ---------- the official logo (public/logo.svg), split into its parts so it can grow ----------
const STALKS = [[74, 114], [128, 84], [182, 54]] as const;
export const Logo: React.FC<{ size: number; at?: number; grown?: boolean; plate?: number }> = ({ size, at = 0, grown, plate }) => {
  const f = useCurrentFrame(); const { fps } = useVideoConfig(); const t = f / fps;
  const pop = grown ? 1 : spring({ frame: f - at * fps, fps, config: { damping: 16, stiffness: 120, mass: 0.8 } });
  const hill = grown ? 1 : ramp(t, at + 0.12, at + 0.7);
  return (
    <svg width={size} height={size} viewBox="0 0 256 256" style={{ overflow: "visible" }}>
      <rect width="256" height="256" rx="58" fill="#2f5237" opacity={plate ?? 1} style={{ transformOrigin: "128px 128px", transform: `scale(${0.6 + 0.4 * pop})` }} fillOpacity={Math.min(1, Math.max(0, pop))} />
      <g style={{ transformOrigin: "128px 206px", transform: `scale(${hill})` }}><path fill="#e9f0d8" d="M34 206a94 60 0 0 1 188 0z" /></g>
      {STALKS.map(([x, y], i) => {
        const s = grown ? 1 : spring({ frame: f - (at + 0.35 + i * 0.13) * fps, fps, config: { damping: 13, stiffness: 130, mass: 0.7 } });
        const cy = 190 + (y - 190) * s;
        return <g key={i} opacity={s > 0.02 ? 1 : 0}><line x1={x} x2={x} y1={190} y2={cy} stroke="#e9f0d8" strokeWidth={15} /><circle cx={x} cy={cy} r={20 * Math.min(1, s * 1.3)} fill="#e9f0d8" /></g>;
      })}
    </svg>
  );
};

// ---------- recorded footage ----------
export type Cam = { t: number; x: number; y: number; z: number };
/** [time, frame] jumps to a recorded frame; [t0, f0, t1, f1] plays the recording from f0 to f1. */
export type Step = [number, number] | [number, number, number, number];
export type Cur = { t: number; x: number; y: number; click?: boolean; hide?: boolean };
export const AW = 1440, AH = 810;

const camAt = (cams: Cam[], t: number): Cam => {
  if (t <= cams[0].t) return cams[0];
  for (let i = 0; i < cams.length - 1; i++) {
    const a = cams[i], b = cams[i + 1];
    if (t < b.t) { const p = inOut((t - a.t) / (b.t - a.t)); const z = Math.exp(Math.log(a.z) + (Math.log(b.z) - Math.log(a.z)) * p); return { t, x: a.x + (b.x - a.x) * p, y: a.y + (b.y - a.y) * p, z }; }
  }
  return cams[cams.length - 1];
};
const frameAt = (steps: Step[], t: number): { cur: number; prev: number; since: number } => {
  let cur = steps[0][1], prev = cur, since = 9;
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i]; if (t < s[0] && i > 0) break;
    const before = cur;
    if (s.length === 2) { cur = s[1]; if (i > 0) { prev = before; since = t - s[0]; } }
    else { const p = Math.min(1, Math.max(0, (t - s[0]) / (s[2] - s[0]))); cur = Math.round(s[1] + (s[3] - s[1]) * p); if (i > 0 && t - s[0] < 0.2) { prev = before; since = t - s[0]; } else since = 9; }
  }
  return { cur, prev, since };
};
export const pad4 = (n: number) => String(n).padStart(4, "0");
/** Several takes in one shot: "a,b" with frame 10000 + n meaning frame n of b. */
const src = (take: string, n: number) => staticFile(`rec/${take.split(",")[Math.floor(n / 10000)]}/f${pad4(n % 10000)}.jpg`);

/** The app window seen through a camera. `cams` aim at a point of the app (1440 x 810) with a zoom; zoom 1 fits `fit` of the stage width. */
export const Screen: React.FC<{ take: string; steps: Step[]; cams: Cam[]; cursor?: Cur[]; stage?: { x: number; y: number; w: number; h: number }; fit?: number; enter?: number; leave?: number; tilt?: number; mask?: boolean; children?: (s: { sx: (x: number) => number; sy: (y: number) => number; k: number }) => React.ReactNode }> = ({
  take, steps, cams, cursor, stage, fit = 0.82, enter = 0.7, leave, tilt = 0, mask, children,
}) => {
  const t = useT(); const { width, height } = useVideoConfig();
  const st = stage ?? { x: 0, y: 0, w: width, h: height };
  const c0 = camAt(cams, t); const k = Math.max((st.w * fit / AW) * c0.z, mask ? st.h / AH : 0);
  // A framed view never looks past the edge of the window.
  const hold = (v: number, half: number, size: number) => (mask ? Math.min(size - half, Math.max(half, v)) : v);
  const c = { x: hold(c0.x, st.w / k / 2, AW), y: hold(c0.y, st.h / k / 2, AH) };
  const { cur, prev, since } = frameAt(steps, t);
  const mix = since < 0.16 ? since / 0.16 : 1;
  const inn = enter ? ramp(t, 0, enter) : 1; const lv = leave !== undefined ? ramp(t, leave, leave + 0.4, 0, 1, inOut) : 0;
  const left = st.x + st.w / 2 - c.x * k, top = st.y + st.h / 2 - c.y * k;
  const sx = (x: number) => left + x * k, sy = (y: number) => top + y * k;
  const tl = tilt * (1 - ramp(t, 0, 1.8, 0, 1, inOut));
  const shadow = "0 0 0 1px rgba(233,240,216,0.12), 0 34px 90px rgba(0,0,0,0.55), 0 8px 24px rgba(0,0,0,0.4)";
  const ox = mask ? st.x : 0, oy = mask ? st.y : 0;
  const body = (
    <>
      <div style={{ position: "absolute", left: left - ox, top: top - oy, width: AW * k, height: AH * k, borderRadius: mask ? 0 : 11 * k, overflow: "hidden", background: C.night, boxShadow: mask ? undefined : shadow }}>
        {mix < 1 && <Img src={src(take, prev)} style={{ position: "absolute", width: "100%", height: "100%" }} />}
        <Img src={src(take, cur)} style={{ position: "absolute", width: "100%", height: "100%", opacity: mix }} />
      </div>
      {children?.({ sx: (x) => sx(x) - ox, sy: (y) => sy(y) - oy, k })}
      {cursor && <Cursor path={cursor} sx={(x) => sx(x) - ox} sy={(y) => sy(y) - oy} />}
    </>
  );
  return (
    <AbsoluteFill style={{ opacity: Math.min(1, inn * 1.6) * (1 - lv), perspective: 2400 }}>
      <AbsoluteFill style={{ transform: `translateY(${(1 - inn) * 46 - lv * 24}px) scale(${0.965 + 0.035 * inn + lv * 0.02}) rotateX(${tl}deg)` }}>
        {mask ? <div style={{ position: "absolute", left: st.x, top: st.y, width: st.w, height: st.h, borderRadius: 24, overflow: "hidden", background: C.night, boxShadow: shadow }}>{body}</div> : body}
      </AbsoluteFill>
    </AbsoluteFill>
  );
};

/** Eased along a slight arc between the logged positions; dips and rings on a click. */
const Cursor: React.FC<{ path: Cur[]; sx: (x: number) => number; sy: (y: number) => number }> = ({ path, sx, sy }) => {
  const t = useT(); const { width, height } = useVideoConfig(); const s = Math.min(width, height) / 1080 * 1.5;
  let x = path[0].x, y = path[0].y;
  for (let i = 0; i < path.length - 1; i++) {
    const a = path[i], b = path[i + 1]; if (t < a.t) break;
    const d = Math.hypot(b.x - a.x, b.y - a.y); const move = Math.min(b.t - a.t, 0.35 + d / 1100);
    const p = ramp(t, b.t - move, b.t, 0, 1, Easing.bezier(0.45, 0, 0.15, 1));
    const bow = Math.sin(p * Math.PI) * d * 0.05;
    x = a.x + (b.x - a.x) * p; y = a.y + (b.y - a.y) * p - bow;
  }
  const lastHide = [...path].reverse().find((p) => t >= p.t)?.hide;
  const vis = (lastHide ? 0 : 1) * ramp(t, path[0].t - 0.3, path[0].t);
  const clicks = path.filter((p) => p.click);
  const press = clicks.reduce((m, p) => Math.max(m, t >= p.t - 0.07 && t < p.t + 0.16 ? 1 - Math.abs((t - p.t - 0.02) / 0.14) : 0), 0);
  return (
    <>
      {clicks.map((p, i) => { const q = (t - p.t) / 0.6; if (q < 0 || q > 1) return null; const r = (14 + 46 * out(q)) * s;
        return <div key={i} style={{ position: "absolute", left: sx(p.x) - r, top: sy(p.y) - r, width: r * 2, height: r * 2, borderRadius: "50%", border: `${2.5 * s}px solid ${C.leaf}`, background: "rgba(106,209,138,0.14)", opacity: 1 - q }} />; })}
      <svg width={34 * s} height={34 * s} viewBox="0 0 34 34" style={{ position: "absolute", left: sx(x) - 5 * s, top: sy(y) - 4 * s, opacity: vis, transformOrigin: "15% 12%", transform: `scale(${1 - 0.16 * Math.max(0, press)})`, filter: `drop-shadow(0 ${2 * s}px ${4 * s}px rgba(0,0,0,.55))` }}>
        <path d="M5 4 L5 26 L11 20.6 L15 29.6 L19 27.9 L15.1 19 L23.4 18.6 Z" fill="#0c120e" stroke="#fff" strokeWidth="2" strokeLinejoin="round" />
      </svg>
    </>
  );
};

/** Where headline, app viewport and captions sit in each format. */
export type Fmt = "wide" | "tall" | "square";
export const useFmt = (): Fmt => { const { width, height } = useVideoConfig(); return width > height ? "wide" : width === height ? "square" : "tall"; };
export const LAYOUT = {
  wide: { head: 84, size: 66, view: { x: 256, y: 232, w: 1408, h: 792 }, card: 118, cap: 940, capSize: 42 },
  tall: { head: 210, size: 84, view: { x: 40, y: 440, w: 1000, h: 960 }, card: 104, cap: 1462, capSize: 56 },
  square: { head: 62, size: 60, view: { x: 40, y: 224, w: 1000, h: 640 }, card: 88, cap: 896, capSize: 46 },
} as const;
export const Headline: React.FC<{ text: string; at?: number; out?: number }> = ({ text, at, out: o }) => {
  const f = useFmt(); const L = LAYOUT[f];
  return <div style={{ position: "absolute", left: 40, right: 40, top: L.head }}><Words text={f === "wide" ? text.replace(/\n/g, " ") : text} at={at} out={o} size={L.size} /></div>;
};
