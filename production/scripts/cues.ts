// plan.ts -> audio/cues-<cut>.json for the mixer, assets/captions.json for the picture, renders/*.srt
import { readFileSync, writeFileSync } from "node:fs";
import { CUTS, starts, total, type CutId } from "../scenes/plan.ts";
const root = new URL("..", import.meta.url); const vo = new Map<string, { text: string; dur: number; pauses: number[] }>();
for (const l of JSON.parse(readFileSync(new URL("audio/vo.json", root), "utf8")).lines) vo.set(l.id, l);
const caps: Record<string, { a: number; b: number; text: string }[]> = {};
const stamp = (t: number) => { const ms = Math.round(t * 1000); const p = (n: number, w = 2) => String(n).padStart(w, "0"); return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`; };
/** Split a line where it breathes, at most `max` characters, timed by length. */
function chunks(text: string, a: number, dur: number, max: number, pauses: number[]) {
  const parts: string[] = [];
  for (const sentence of text.match(/[^.]+\.?/g)!.map((s) => s.trim()).filter(Boolean)) {
    // As few captions as fit, with their lengths evened out so none is left with a single word.
    const words = sentence.split(" "); const n = Math.ceil(sentence.length / max); let left = sentence.length, cur = "", used = 0;
    for (const w of words) { const next = cur ? `${cur} ${w}` : w; const goal = left / (n - used); if (cur && used < n - 1 && next.length > max + 3 || (cur && used < n - 1 && Math.abs(cur.length - goal) <= Math.abs(next.length - goal))) { parts.push(cur); left -= cur.length + 1; used++; cur = w; } else cur = next; }
    parts.push(cur);
  }
  const weight = (s: string) => s.length + (/[.]$/.test(s) ? 9 : /,$/.test(s) ? 4 : 0); const sum = parts.reduce((n, s) => n + weight(s), 0);
  const at = [0]; for (const s of parts) at.push(at.at(-1)! + (dur * weight(s)) / sum);
  // Where a sentence or clause ends, use the moment the voice really resumes; spread the rest between those points.
  const fixed = at.map((x, i) => { if (i === 0 || i === parts.length) return x; if (!/[.,]$/.test(parts[i - 1])) return null; const p = pauses.filter((q) => Math.abs(q - x) < 0.6).sort((m, n) => Math.abs(m - x) - Math.abs(n - x))[0]; return p === undefined ? null : p - 0.04; });
  const out = at.map((x, i) => { if (fixed[i] !== null) return fixed[i]!; let l = i, r = i; while (fixed[l] === null) l--; while (fixed[r] === null) r++; return fixed[l]! + ((x - at[l]) / (at[r] - at[l])) * (fixed[r]! - fixed[l]!); });
  return parts.map((text, i) => ({ a: a + out[i], b: a + out[i + 1], text }));
}
for (const [cut, def] of Object.entries(CUTS) as [CutId, (typeof CUTS)[CutId]][]) {
  const at = starts(def.scenes); const v = def.scenes.flatMap((s, i) => s.vo.map((x) => ({ id: x.id, t: at[i] + x.t })));
  for (let i = 1; i < v.length; i++) { const gap = v[i].t - (v[i - 1].t + vo.get(v[i - 1].id)!.dur); if (gap < 0.05) console.log(`! ${cut}: ${v[i - 1].id} runs into ${v[i].id} by ${(-gap).toFixed(2)} s`); }
  writeFileSync(new URL(`audio/cues-${cut}.json`, root), JSON.stringify({ duration: total(cut), vo: v, sfx: def.scenes.flatMap((s, i) => s.sfx.map((x) => ({ ...x, t: at[i] + x.t }))), bars: def.scenes.flatMap((s) => s.energy.map((energy, k) => ({ energy, chord: s.chords[k] }))) }, null, 1));
  caps[cut] = v.flatMap((x) => { const l = vo.get(x.id)!; return chunks(l.text, x.t, l.dur - 0.05, cut === "master" ? 42 : 30, l.pauses); });
  writeFileSync(new URL(`renders/labmoss-subtitles${cut === "master" ? "" : `-${cut}`}.srt`, root), caps[cut].map((c, i) => `${i + 1}\n${stamp(c.a)} --> ${stamp(c.b)}\n${c.text}\n`).join("\n"));
  console.log(cut, total(cut), "s", caps[cut].length, "captions");
}
writeFileSync(new URL("assets/captions.json", root), JSON.stringify(caps, null, 1));
