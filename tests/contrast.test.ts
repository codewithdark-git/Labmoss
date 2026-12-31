// The colours of every theme, in light and dark, read as WCAG AA asks: small text 4.5:1, the focus ring 3:1.
// themes.css is written by scripts/themes.py; the ring and the project tile are mixes in index.css.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (name: string) => readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const themes = read("themes.css");
const index = read("index.css");

type RGB = [number, number, number];
type Tokens = Record<string, string>;

const hex = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255) as RGB;
const linear = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const gamma = (v: number) => { const x = Math.min(1, Math.max(0, v)); return x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055; };
const luminance = ([r, g, b]: RGB) => 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
const contrast = (a: RGB, b: RGB) => { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
/** A colour at `share` of its strength on top of another. */
const over = (top: RGB, under: RGB, share: number) => top.map((v, i) => share * v + (1 - share) * under[i]) as RGB;

function toLab(c: RGB): RGB {
  const [r, g, b] = c.map(linear);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
}
function fromLab([L, a, b]: RGB): RGB {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3, m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3, s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s].map(gamma) as RGB;
}
/** color-mix(in oklab, a share, b) */
const mix = (a: RGB, b: RGB, share: number) => fromLab(over(toLab(a), toLab(b), share));

const blocks: { name: string; dark: boolean; t: Tokens }[] = [...themes.matchAll(/(:root[^{]*)\{([^}]*)\}/g)].map((m) => ({
  name: m[1].trim(), dark: /color-scheme: dark/.test(m[2]),
  t: Object.fromEntries([...m[2].matchAll(/--lf-([\w-]+):\s*(#[0-9a-f]{6});/g)].map((x) => [x[1], x[2]])),
}));
const share = (re: RegExp) => { const m = re.exec(index); assert.ok(m, `not found in index.css: ${re}`); return Number(m[1]) / 100; };

const SURFACES = ["bg", "chrome", "surface", "surface-2", "raised"];
const PARTS = ["home", "runs", "research", "papers", "skills", "settings"];

/** Every pair that does not reach `want`, by name, so one failure lists them all. */
const failing = (want: number, pairs: (t: Tokens) => [string, RGB, RGB][]) =>
  blocks.flatMap(({ name, t }) => pairs(t).filter(([, a, b]) => !(contrast(a, b) >= want)).map(([what, a, b]) => `${name} ${what} ${contrast(a, b).toFixed(2)}`));

test("six themes, each light, dark by system and dark by choice", () => {
  assert.equal(blocks.length, 18);
  assert.equal(blocks.filter((b) => b.dark).length, 12);
});

test("text in every tone reads on every surface", () => {
  assert.deepEqual(failing(4.5, (t) => ["fg", "fg-muted", "fg-subtle"].flatMap((f) => SURFACES.map((s): [string, RGB, RGB] => [`${f} on ${s}`, hex(t[f]), hex(t[s])]))), []);
});

test("the three text tones stay apart", () => {
  for (const { name, t } of blocks) {
    const [fg, muted, subtle] = ["fg", "fg-muted", "fg-subtle"].map((k) => toLab(hex(t[k]))[0]);
    assert.ok(Math.abs(fg - muted) > 0.1 && Math.abs(muted - subtle) > 0.08, `${name}: ${[fg, muted, subtle].map((v) => v.toFixed(3)).join(" ")}`);
  }
});

test("the focus ring is seen on every surface", () => {
  const strength = share(/--lf-ring: color-mix\(in oklab, var\(--lf-accent\) (\d+)%, transparent\)/);
  assert.deepEqual(failing(3, (t) => SURFACES.map((s): [string, RGB, RGB] => [`ring on ${s}`, over(hex(t.accent), hex(t[s]), strength), hex(t[s])])), []);
});

test("the letter on a project tile reads, also on a selected sidebar row", () => {
  const letter = share(/\.lf-tile \{ color: color-mix\(in oklab, var\(--tile\) (\d+)%, var\(--lf-fg\)\)/);
  const tint = share(/\.lf-tile \{[^}]*background: color-mix\(in oklab, var\(--tile\) (\d+)%, transparent\)/);
  assert.deepEqual(failing(4.5, (t) => PARTS.flatMap((p) => [...SURFACES, "chrome-hover", "chrome-selected"].map((s): [string, RGB, RGB] => {
    const tile = hex(t[`part-${p}`]);
    return [`${p} tile on ${s}`, mix(tile, hex(t.fg), letter), over(tile, hex(t[s]), tint)];
  }))), []);
});
