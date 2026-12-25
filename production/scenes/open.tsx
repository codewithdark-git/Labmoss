import React from "react";
import { AbsoluteFill } from "remotion";
import { C, DISPLAY, Headline, LAYOUT, Logo, MONO, Night, Paper, Screen, Words, ramp, inOut, useFmt, useT } from "../components/kit";

// ---------- hook: the raw material of research, all real: the demo project's code, its logs, papers its agent found ----------
const CODE = ["loss = F.cross_entropy(model(xtr[idx]), ytr[idx])", "opt = torch.optim.SGD(model.parameters(), lr=a.lr)", "x, y = load_digits(return_X_y=True)", "train_size=300, test_size=600, stratify=y", "nn.Linear(64, hidden), nn.ReLU(), nn.Linear(hidden, 10)"];
const LOGS = ["epoch  10/60  train_loss 2.2183", "epoch  30/60  train_loss 1.9243  val_acc 0.7050", "epoch  40/60  train_loss 1.6576  val_acc 0.8100", "epoch  50/60  train_loss 1.3409  val_acc 0.8417", "final val_acc 0.8667"].slice(1);
const PAPERS = ["Why Do We Need Weight Decay in Modern Deep Learning?", "A Close Look at Deep Learning with Small Data"];
const ALL = [...CODE.map((s) => [s, 0] as const), ...LOGS.map((s) => [s, 1] as const), ...PAPERS.map((s) => [s, 2] as const)];
export const Hook: React.FC<{ short?: boolean; d: number }> = ({ short, d }) => {
  const t = useT(); const f = useFmt(); const n = f === "tall" ? 20 : f === "square" ? 13 : 12; const pull = ramp(t, d - 0.75, d, 0, 1, inOut);
  return (
    <Night glow={0.5 + ramp(t, 0, 2, 0, 0.5)}>
      <AbsoluteFill style={{ transform: `scale(${1 + ramp(t, 0, d, 0, 0.09, (x) => x) - pull * 0.96})`, opacity: 1 - pull ** 3, maskImage: "radial-gradient(64% 44% at 50% 50%, rgba(0,0,0,0) 62%, #000 118%)" }}>
        {Array.from({ length: n * 2 }, (_, i) => {
          const [s, kind] = ALL[(i * 5 + 1) % ALL.length]; const row = i % n; const near = (i * 7) % 3; const dir = row % 2 ? 1 : -1;
          const y = ((row + 0.5) / n) * 100; const x = (i < n ? -3 : 56) + ((i * 37) % 17) * 0.5 + dir * t * (1.1 + near * 0.9);
          const p = ramp(t, 0.02 * i, 0.02 * i + 0.4);
          return <div key={i} style={{ position: "absolute", top: `${y}%`, left: `${x}%`, whiteSpace: "nowrap", fontFamily: kind === 2 ? DISPLAY : MONO, fontSize: (kind === 2 ? 27 : 21) + near * 4, color: kind === 1 ? C.leaf : kind === 2 ? C.cream : C.mute, opacity: p * (0.2 + near * 0.16), filter: near === 0 ? "blur(1.6px)" : undefined, transform: "translateY(-50%)" }}>{s}</div>;
        })}
      </AbsoluteFill>
      <AbsoluteFill style={{ alignItems: "center", justifyContent: "center" }}>
        <Words text={f === "wide" ? "Research shouldn't stop\nat *asking* *questions.*" : "Research\nshouldn't stop\nat *asking*\n*questions.*"} at={short ? 0.12 : 1.15} gap={short ? 0.06 : 0.2} out={d - 0.45} size={f === "wide" ? 128 : f === "tall" ? 134 : 118} weight={600} />
      </AbsoluteFill>
      <AbsoluteFill style={{ alignItems: "center", justifyContent: "center" }}><div style={{ width: 22, height: 22, borderRadius: 99, background: C.cream, transform: `scale(${ramp(t, d - 0.35, d)})` }} /></AbsoluteFill>
    </Night>
  );
};

// ---------- reveal: the logo grows out of the dot, then the real app rises under it ----------
export const Meet: React.FC<{ short?: boolean; d: number }> = ({ short, d }) => {
  const t = useT(); const f = useFmt(); const L = LAYOUT[f]; const go = short ? 1.85 : 2.6; const m = ramp(t, go, go + 0.8, 0, 1, inOut);
  const big = f === "wide" ? 230 : 250; const cy = f === "wide" ? 540 : f === "tall" ? 860 : 500;
  const nar = f !== "wide";
  return (
    <Night>
      <div style={{ position: "absolute", left: 0, right: 0, top: cy - big / 2 - m * (cy + big), display: "flex", alignItems: "center", justifyContent: "center", gap: 46, flexDirection: nar ? "column" : "row", opacity: 1 - ramp(t, go - 0.1, go + (nar ? 0.18 : 0.45)) }}>
        <Logo size={big} at={0} />
        <Words text="Meet Labmoss." at={0.55} gap={0.14} size={nar ? 128 : 150} weight={640} color={C.cream} />
      </div>
      {t > go - 0.05 && <Shift by={go}>
        <Headline text={"An *AI* *research* *lab*\non your desktop."} at={nar ? 0.55 : 0.25} />
        <Screen take="eco" steps={[[0, 2]]} cams={nar ? [{ t: 0, x: 836, y: 420, z: 1.3 }, { t: d - go, x: 836, y: 420, z: 1.62 }] : [{ t: 0.3, x: 720, y: 405, z: 1 }, { t: d - go, x: 740, y: 420, z: 1.09 }]} stage={L.view} fit={1} mask enter={1} tilt={nar ? 0 : 16} />
      </Shift>}
    </Night>
  );
};
import { Sequence, useVideoConfig } from "remotion";
export const Shift: React.FC<{ by: number; children: React.ReactNode }> = ({ by, children }) => { const { fps } = useVideoConfig(); return <Sequence from={Math.round(by * fps)} layout="none">{children}</Sequence>; };
/** A light statement card between two dark shots; it closes into the next shot. */
export const Card: React.FC<{ text: string; until: number; at?: number }> = ({ text, until, at = 0.12 }) => {
  const t = useT(); const f = useFmt(); const g = ramp(t, until - 0.4, until + 0.15, 0, 1, inOut); if (t > until + 0.2) return null;
  return <AbsoluteFill style={{ clipPath: `inset(0 0 ${g * 100}% 0)` }}><Paper><AbsoluteFill style={{ alignItems: "center", justifyContent: "center", transform: `translateY(${-g * 80}px)` }}><Words text={text} at={at} size={LAYOUT[f].card} color={C.inkText} accent={C.deep} weight={600} /></AbsoluteFill></Paper></AbsoluteFill>;
};

// ---------- close ----------
export const Brand: React.FC<{ d: number }> = ({ d }) => {
  const t = useT(); const f = useFmt(); const w = f === "wide"; const s = d < 6; const b = s ? 2.4 : 3.6;
  const fade = ramp(t, d - 0.55, d - 0.05, 0, 1, inOut);
  return (
    <Night glow={1.25}>
      <AbsoluteFill style={{ alignItems: "center", justifyContent: "center", flexDirection: "column", opacity: 1 - fade, paddingBottom: f === "tall" ? 160 : 0 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 26, marginBottom: w ? 50 : 60 }}><Logo size={w ? 124 : 150} at={0.05} /><Words text="Labmoss" at={0.4} size={w ? 92 : 108} color={C.cream} weight={640} /></div>
        <Words text={w ? "Your Research. Your Lab. *Your* *AI.*" : "Your Research.\nYour Lab.\n*Your* *AI.*"} at={0.75} gap={0.22} size={w ? 108 : f === "tall" ? 124 : 104} weight={600} />
        <Words text={w ? "Open source. Free. Built for researchers." : "Open source. Free.\nBuilt for researchers."} at={b} size={w ? 42 : 48} color="#b9c2b6" weight={440} style={{ marginTop: w ? 34 : 44, letterSpacing: "-0.01em" }} leading={1.3} />
        <div style={{ marginTop: w ? 52 : 56, display: "flex", flexDirection: w ? "row" : "column", alignItems: "center", gap: 28, opacity: ramp(t, b + 0.5, b + 1.1), transform: `translateY(${(1 - ramp(t, b + 0.5, b + 1.1)) * 22}px)` }}>
          <div style={{ fontFamily: DISPLAY, fontWeight: 620, fontSize: w ? 34 : 42, color: C.inkText, background: C.cream, borderRadius: 99, padding: w ? "15px 34px 17px" : "20px 44px 23px" }}>Explore Labmoss</div>
          <div style={{ fontFamily: MONO, fontSize: w ? 29 : f === "tall" ? 34 : 32, color: C.text }}>github.com/codewithdark-git/Labmoss</div>
        </div>
      </AbsoluteFill>
    </Night>
  );
};
