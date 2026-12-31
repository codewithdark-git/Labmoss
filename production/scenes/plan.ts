// One plan for picture, sound and subtitles. Times are seconds inside each scene; a bar is 2.5 s.
export type Sfx = { kind: "click" | "type" | "whoosh" | "impact" | "riser" | "tick" | "bell"; t: number; dur?: number; gain?: number; note?: number; pan?: number; notes?: number[] };
export type SceneId = "hook" | "meet" | "space" | "agent" | "run" | "gpu" | "auto" | "eco" | "brand";
export type SceneDef = { id: SceneId; d: number; short?: boolean; vo: { id: string; t: number }[]; sfx: Sfx[]; energy: number[]; chords: string[] };
export type CutId = "master" | "x" | "vertical" | "square";
const w = (t: number, gain = 1): Sfx => ({ kind: "whoosh", t, gain });
const c = (t: number): Sfx => ({ kind: "click", t });
/** The moments the long AutoResearch chart lands its measurements (see scenes/auto.tsx). */
export const AUTO_LONG = { switchAt: 1.55, chart: 2.6, first: 3.2, step: 0.68, page: 9.1 };
export const AUTO_SHORT = { switchAt: 1.15, chart: 1.95, first: 2.45, step: 0.53, page: 7.1 };
const PENTA = [62, 65, 67, 69, 72, 74, 77, 79, 81];
const ticks = (a: typeof AUTO_LONG, n = 8): Sfx[] => Array.from({ length: n }, (_, i) => ({ kind: "tick", t: a.first + i * a.step, note: PENTA[i], pan: -0.5 + i / n }));

const S = {
  hook: (): SceneDef => ({ id: "hook", d: 5, vo: [{ id: "hook", t: 1.25 }], energy: [0.05, 0.15], chords: ["Dm", "Dm"], sfx: [{ kind: "impact", t: 0.02, gain: 0.45 }, { kind: "riser", t: 3.2, dur: 1.8, gain: 0.7 }] }),
  hookShort: (): SceneDef => ({ id: "hook", short: true, d: 2.5, vo: [], energy: [0.15], chords: ["Dm"], sfx: [{ kind: "impact", t: 0.02, gain: 0.6 }, { kind: "riser", t: 1.2, dur: 1.3, gain: 0.7 }] }),
  meet: (): SceneDef => ({ id: "meet", d: 7.5, vo: [{ id: "meet", t: 0.75 }], energy: [0.4, 0.45, 0.45], chords: ["Bb", "F", "C"], sfx: [{ kind: "impact", t: 0 }, { kind: "bell", t: 0.05, notes: [65, 69, 72], gain: 0.7 }, w(2.75)] }),
  meetShort: (): SceneDef => ({ id: "meet", short: true, d: 5, vo: [{ id: "meet", t: 0.4 }], energy: [0.4, 0.5], chords: ["Bb", "F"], sfx: [{ kind: "impact", t: 0 }, { kind: "bell", t: 0.05, notes: [65, 69, 72], gain: 0.7 }, w(2.0)] }),
  space: (): SceneDef => ({ id: "space", d: 7.5, vo: [{ id: "space", t: 0.35 }], energy: [0.5, 0.55, 0.55], chords: ["Dm", "Bb", "F"], sfx: [w(0), c(1.45), c(2.6), c(3.7), c(4.4), c(5.3), c(6.2)] }),
  agent: (): SceneDef => ({ id: "agent", d: 10, vo: [{ id: "agent", t: 0.5 }], energy: [0.35, 0.55, 0.6, 0.6], chords: ["Dm", "Dm", "Bb", "C"], sfx: [w(1.75), { kind: "type", t: 2.35, dur: 2.0 }, c(4.85), w(7.0, 0.6)] }),
  agentShort: (): SceneDef => ({ id: "agent", short: true, d: 7.5, vo: [{ id: "agent", t: 0.3 }], energy: [0.55, 0.6, 0.6], chords: ["Dm", "Bb", "C"], sfx: [w(0), { kind: "type", t: 0.5, dur: 1.75 }, c(2.75), w(4.9, 0.6)] }),
  run: (): SceneDef => ({ id: "run", d: 12.5, vo: [{ id: "run", t: 0.7 }], energy: [0.4, 0.6, 0.8, 0.8, 0.6], chords: ["Dm", "F", "Bb", "C", "Am"], sfx: [w(1.6), c(2.7), w(3.2, 0.5), c(4.35), w(4.75, 0.7), w(8.35, 0.8)] }),
  runShort: (): SceneDef => ({ id: "run", short: true, d: 7.5, vo: [{ id: "run_s", t: 0.35 }], energy: [0.6, 0.8, 0.8], chords: ["Dm", "F", "Bb"], sfx: [w(0), c(1.0), c(2.45), w(2.95, 0.7), w(5.4, 0.7)] }),
  gpu: (): SceneDef => ({ id: "gpu", d: 7.5, vo: [{ id: "gpu", t: 0.6 }], energy: [0.5, 0.55, 0.35], chords: ["Gm", "Bb", "C"], sfx: [w(0), c(1.95), c(3.75), w(4.25, 0.7), { kind: "riser", t: 5.6, dur: 1.9, gain: 0.8 }] }),
  auto: (): SceneDef => ({ id: "auto", d: 12.5, vo: [{ id: "auto1", t: 0.45 }, { id: "auto2", t: 2.95 }], energy: [0.5, 0.8, 0.9, 1, 0.9], chords: ["Dm", "Bb", "F", "C", "Dm"], sfx: [{ kind: "impact", t: 0, gain: 0.7 }, c(AUTO_LONG.switchAt), w(AUTO_LONG.chart, 0.9), ...ticks(AUTO_LONG), w(AUTO_LONG.page, 0.9)] }),
  autoShort: (): SceneDef => ({ id: "auto", short: true, d: 10, vo: [{ id: "auto_s", t: 0.35 }], energy: [0.6, 0.85, 1, 0.9], chords: ["Dm", "Bb", "F", "C"], sfx: [{ kind: "impact", t: 0, gain: 0.7 }, c(AUTO_SHORT.switchAt), w(AUTO_SHORT.chart, 0.9), ...ticks(AUTO_SHORT), w(AUTO_SHORT.page, 0.9)] }),
  eco: (): SceneDef => ({ id: "eco", d: 5, vo: [{ id: "eco", t: 0.3 }], energy: [0.9, 0.7], chords: ["Bb", "C"], sfx: [0, 0.8, 1.6, 2.4, 3.2].map((t) => w(t + 0.05, 0.6)) }),
  brand: (d = 7.5): SceneDef => ({ id: "brand", d, short: d < 7, vo: [{ id: "brand", t: 0.75 }, { id: "free", t: d < 7 ? 3.1 : 3.8 }].slice(0, d < 5.1 ? 1 : 2), energy: [0.3, 0.12, 0.05].slice(0, Math.round(d / 2.5)), chords: ["F", "F", "F"], sfx: [{ kind: "impact", t: 0, gain: 0.9 }, { kind: "bell", t: 0.1, notes: [53, 60, 65, 69, 72], gain: 1 }, { kind: "bell", t: d - 2.6, notes: [77, 81], gain: 0.35 }] }),
};
export const CUTS: Record<CutId, { width: number; height: number; scenes: SceneDef[]; captions: boolean }> = {
  master: { width: 1920, height: 1080, captions: false, scenes: [S.hook(), S.meet(), S.space(), S.agent(), S.run(), S.gpu(), S.auto(), S.eco(), S.brand()] },
  x: { width: 1920, height: 1080, captions: true, scenes: [S.hookShort(), S.meetShort(), S.agentShort(), S.runShort(), S.autoShort(), S.brand()] },
  vertical: { width: 1080, height: 1920, captions: true, scenes: [S.hookShort(), S.meetShort(), S.agentShort(), S.runShort(), S.autoShort(), S.brand()] },
  square: { width: 1080, height: 1080, captions: true, scenes: [S.hookShort(), S.meetShort(), S.runShort(), S.autoShort(), S.brand(5)] },
};
export const FPS = 30;
export const starts = (scenes: SceneDef[]) => scenes.map((_, i) => scenes.slice(0, i).reduce((a, s) => a + s.d, 0));
export const total = (cut: CutId) => CUTS[cut].scenes.reduce((a, s) => a + s.d, 0);
