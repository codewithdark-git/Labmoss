"""Writes src/themes.css: the app's colour themes, each for light and dark.

Colours are chosen in OKLCH (even steps to the eye) and written as sRGB hex, because the terminal and
the charts read them too. Every text colour is checked against the surfaces it stands on (WCAG).
Run: python scripts/themes.py
"""
import math, pathlib, sys

# name: (hue of the surfaces, their chroma, accent hue, accent chroma, hue of the second colour)
THEMES = {
    "moss":     (150, 0.012, 152, 0.140, 195),
    "ocean":    (235, 0.018, 240, 0.140, 190),
    "orchid":   (310, 0.016, 312, 0.160, 350),
    "ember":    (45, 0.013, 42, 0.150, 80),
    "midnight": (275, 0.022, 277, 0.160, 310),
    "graphite": (95, 0.003, 275, 0.120, 230),
}
# One hue per part of the app, the same in every theme.
PARTS = {"home": 160, "runs": 50, "research": 300, "papers": 245, "skills": 350, "settings": 210}


def rgb(l, c, h):
    a, b = c * math.cos(math.radians(h)), c * math.sin(math.radians(h))
    L, M, S = (l + .3963377774*a + .2158037573*b)**3, (l - .1055613458*a - .0638541728*b)**3, (l - .0894841775*a - 1.291485548*b)**3
    return (4.0767416621*L - 3.3077115913*M + .2309699292*S, -1.2684380046*L + 2.6097574011*M - .3413193965*S, -.0041960863*L - .7034186147*M + 1.707614701*S)


def color(l, c, h):
    """Hex; the chroma goes down until the colour exists in sRGB."""
    while c > 0 and not all(-1e-4 <= v <= 1.0001 for v in rgb(l, c, h)):
        c -= 0.002
    enc = lambda v: 12.92*v if v <= .0031308 else 1.055*v**(1/2.4) - .055
    return "#" + "".join(f"{round(255*enc(min(1, max(0, v)))):02x}" for v in rgb(l, max(c, 0), h))


def lum(x):
    f = lambda v: v/12.92 if v <= .04045 else ((v + .055)/1.055)**2.4
    r, g, b = (f(int(x[i:i+2], 16)/255) for i in (1, 3, 5))
    return .2126*r + .7152*g + .0722*b


def contrast(a, b):
    x, y = sorted((lum(a), lum(b)), reverse=True)
    return (x + .05)/(y + .05)


def reach(l, c, h, on, want, step):
    """The colour nearest to lightness `l` that reads on every surface in `on`."""
    while min(contrast(color(l, c, h), s) for s in on) < want:
        l += step
    return color(l, c, h)


def theme(name, dark):
    h, c, ah, ac, h2 = THEMES[name]
    s = lambda l, k=1.0: color(l, c*k, h)
    if dark:
        t = {"chrome": s(.165), "chrome-hover": s(.215, 1.2), "chrome-selected": s(.255, 1.6), "bg": s(.2), "surface": s(.22), "surface-2": s(.26, 1.1),
             "surface-3": s(.32, 1.2), "raised": s(.24), "border": s(.29, 1.1), "border-strong": s(.36, 1.2), "fg": s(.94, .6), "fg-muted": s(.79, 1.0)}
        up = 1
    else:
        t = {"chrome": s(.955), "chrome-hover": s(.925, 1.3), "chrome-selected": s(.895, 2.0), "bg": s(.99, .4), "surface": "#ffffff", "surface-2": s(.957, .9),
             "surface-3": s(.92, 1.1), "raised": "#ffffff", "border": s(.905, .9), "border-strong": s(.85, 1.1), "fg": s(.22, 1.2), "fg-muted": s(.42, 1.3)}
        up = -1
    on = [t["bg"], t["surface-2"], t["chrome"]]
    pick = lambda l, k, hue, want=4.5: reach(l, k, hue, on, want, .004*up)
    # Times, results and field help are written in it, so it has to read like any other small text.
    t["fg-subtle"] = pick(.58, c*1.1, h)
    t["accent"] = pick(.78 if dark else .52, ac, ah)
    t["accent-2"] = pick(.8 if dark else .55, ac*.8, h2, 3.0)
    t["accent-fg"] = color(.18, .03, ah) if dark else "#ffffff"
    # Filled buttons: white on a full colour, in both modes.
    p = .58
    while contrast(color(p, ac, ah), "#ffffff") < 4.6: p -= .004
    t["primary"], t["primary-2"], t["primary-fg"] = color(p, ac, ah), color(p - .03, ac, (ah + (18 if h2 > ah else -18))), "#ffffff"
    t["good"], t["warn"], t["danger"] = pick(.78 if dark else .53, .14, 152), pick(.8 if dark else .56, .13, 75), pick(.7 if dark else .55, .17, 20)
    for k, hue in PARTS.items():
        t[f"part-{k}"] = pick(.78 if dark else .55, .13, hue, 3.0)
    bad = [(k, round(contrast(t[k], x), 2)) for k in ("fg", "fg-muted") for x in on + [t["surface-3"]] if contrast(t[k], x) < 4.5]
    assert not bad, (name, dark, bad)
    assert contrast(t["primary-2"], "#ffffff") >= 4.5, (name, "primary-2")
    return t


def block(sel, t, dark, pad=""):
    lines = [f"{pad}  --lf-{k}: {v};" for k, v in t.items()] + [f"{pad}  color-scheme: {'dark' if dark else 'light'};"]
    return f"{pad}{sel} {{\n" + "\n".join(lines) + f"\n{pad}}}\n"


out = ["/* Written by scripts/themes.py. Change the theme there, not here. */\n"]
for n in THEMES:
    sel = ":root" if n == "moss" else f':root[data-palette="{n}"]'
    light, dark = theme(n, False), theme(n, True)
    out += [block(sel, light, False), "@media (prefers-color-scheme: dark) {\n" + block(f'{sel}:not([data-theme="light"])', dark, True, "  ") + "}\n", block(f'{sel}[data-theme="dark"]', dark, True)]
root = pathlib.Path(__file__).resolve().parent.parent
(root/"src/themes.css").write_text("\n".join(out), encoding="utf-8", newline="\n")
sw = ",\n".join(f'  {{ id: "{n}", label: "{n.capitalize()}", light: {[theme(n, False)[k] for k in ("chrome", "bg", "primary", "accent-2")]}, dark: {[theme(n, True)[k] for k in ("chrome", "bg", "primary", "accent-2")]} }}'.replace("'", '"') for n in THEMES)
(root/"src/lib/palettes.ts").write_text(f'''// Written by scripts/themes.py: the colour themes and what their preview shows
// (sidebar, page, buttons, second colour).
export type Swatch = [string, string, string, string];
export const PALETTES: {{ id: string; label: string; light: Swatch; dark: Swatch }}[] = [
{sw},
];
''', encoding="utf-8", newline="\n")
print("ok", {n: theme(n, True)["accent"] for n in THEMES})
