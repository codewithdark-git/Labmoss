"""Original score, sound effects and final mix, synthesised with numpy. No samples, no third-party audio.
usage: soundtrack.py <cut>    reads audio/cues-<cut>.json (written by scripts/cues.ts), writes audio/mix-<cut>.wav

96 BPM: one bar is exactly 2.5 s, so scene changes sit on bar lines."""
import json, os, sys
import numpy as np, soundfile as sf
from scipy.signal import butter, sosfilt, fftconvolve

SR = 48000
BAR = 2.5; BEAT = BAR / 4
ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
cut = sys.argv[1]
C = json.load(open(f"{ROOT}/audio/cues-{cut}.json"))
DUR = C["duration"]; N = int(DUR * SR)
rng = np.random.default_rng(7)

def tt(d): return np.arange(int(d * SR)) / SR
def filt(x, f, kind="low", order=2): return sosfilt(butter(order, np.array(f) / (SR / 2), kind, output="sos"), x, axis=0)
def hz(m): return 440 * 2 ** ((m - 69) / 12)
def bus(): return np.zeros((N, 2))
def put(b, x, t, g=1.0, pan=0.0):
    i = int(t * SR)
    if i < 0: x = x[-i:]; i = 0
    if i >= N or not len(x): return
    if x.ndim == 1: x = np.stack([x * np.cos((pan + 1) * np.pi / 4), x * np.sin((pan + 1) * np.pi / 4)], 1) * 1.2
    n = min(len(x), N - i); b[i:i + n] += g * x[:n]
def env(n, a, r):
    e = np.ones(n); a = max(1, int(a * SR)); r = max(1, int(r * SR))
    e[:a] = np.sin(np.linspace(0, np.pi / 2, a)) ** 2; e[-r:] *= np.cos(np.linspace(0, np.pi / 2, r)) ** 2; return e

# ---------- instruments ----------
def pad(notes, d, bright):
    t = tt(d + 1.4); out = np.zeros((len(t), 2))
    for m in notes:
        for ch, det in ((0, -0.055), (1, 0.06), (0, 0.02), (1, -0.025)):
            ph = rng.random(); f = hz(m + det)
            s = 2 * ((t * f + ph) % 1) - 1
            out[:, ch] += s
    out = filt(out, bright, order=2); out = filt(out, bright * 1.6, order=2)
    lfo = 1 + 0.10 * np.sin(2 * np.pi * 0.4 * t)[:, None]
    return out * lfo * env(len(t), 0.7, 1.6)[:, None] / (len(notes) * 2)
def pluck(m, d=1.1, bright=2.2):
    t = tt(d); f = hz(m)
    mod = np.sin(2 * np.pi * f * 2 * t) * bright * np.exp(-t * 14)
    return (np.sin(2 * np.pi * f * t + mod) * np.exp(-t * 4.2) + 0.25 * np.sin(2 * np.pi * f * 2 * t) * np.exp(-t * 8)) * env(len(t), 0.002, 0.1)
def bell(m, d=4.5):
    t = tt(d); f = hz(m)
    return sum(a * np.sin(2 * np.pi * f * r * t) * np.exp(-t * k) for r, a, k in ((1, 1, 1.0), (2.0, .5, 1.6), (3.01, .22, 2.6), (5.43, .08, 5))) * env(len(t), 0.003, 0.5) / 1.8
def sub(m, d):
    t = tt(d); f = hz(m); return np.tanh(1.5 * np.sin(2 * np.pi * f * t)) * env(len(t), 0.02, 0.18)
def kick():
    t = tt(0.32); f = 46 + 90 * np.exp(-t * 38); return np.sin(2 * np.pi * np.cumsum(f) / SR) * np.exp(-t * 11) * env(len(t), 0.001, 0.05)
def hat(d=0.05):
    t = tt(d); return filt(rng.standard_normal(len(t)), 7500, "high") * np.exp(-t * 85)
def rim():
    t = tt(0.12); return filt(rng.standard_normal(len(t)), [1400, 5200], "band") * np.exp(-t * 42) + 0.4 * np.sin(2 * np.pi * 420 * t) * np.exp(-t * 60)

# ---------- effects ----------
def click():
    a = tt(0.05); b = tt(0.05)
    dn = filt(rng.standard_normal(len(a)), [1800, 6500], "band") * np.exp(-a * 190) + 0.5 * np.sin(2 * np.pi * 1250 * a) * np.exp(-a * 160)
    up = filt(rng.standard_normal(len(b)), [2600, 8000], "band") * np.exp(-b * 260) * 0.5
    out = np.zeros(int(0.16 * SR)); out[:len(dn)] += dn; o = int(0.075 * SR); out[o:o + len(up)] += up; return out
def keytap():
    t = tt(0.045); f = rng.uniform(1100, 2100)
    return filt(rng.standard_normal(len(t)), [f, f * 2.6], "band") * np.exp(-t * rng.uniform(130, 200)) * rng.uniform(0.55, 1)
def whoosh(d=0.9):
    t = tt(d); n = rng.standard_normal((len(t), 2)); out = np.zeros_like(n); p = t / d
    for f0, c in ((400, .28), (900, .45), (1900, .6), (3600, .72)):
        out += filt(n, [f0 * .7, f0 * 1.5], "band") * np.exp(-((p - c) / .16) ** 2)[:, None]
    x = np.linspace(-.5, .5, len(t)); out[:, 0] *= 1 - x; out[:, 1] *= 1 + x
    return out * env(len(t), 0.05, 0.12)[:, None]
def impact():
    t = tt(2.6); f = 34 + 52 * np.exp(-t * 9)
    x = np.tanh(1.6 * np.sin(2 * np.pi * np.cumsum(f) / SR)) * np.exp(-t * 1.9)
    return x + 0.16 * filt(rng.standard_normal(len(t)), 700) * np.exp(-t * 7)
def riser(d):
    t = tt(d); p = t / d; n = rng.standard_normal((len(t), 2)); out = np.zeros_like(n)
    for f0, c in ((500, .35), (1200, .6), (2600, .85), (5200, 1.05)): out += filt(n, [f0 * .7, f0 * 1.4], "band") * np.exp(-((p - c) / .25) ** 2)[:, None]
    tone = np.sin(2 * np.pi * np.cumsum(146.8 * 2 ** (p ** 1.6)) / SR) * p ** 2 * .25
    return (out + tone[:, None]) * (p ** 1.8)[:, None] * env(len(t), 0.05, 0.03)[:, None]
def tick(m):  # a measured point landing on the chart
    return pluck(m, 0.7, 1.2) * 0.8 + 0

music, drums, fx = bus(), bus(), bus()
# D minor, moving to its relative major for the reveal and the close: (root, chord)
CH = {"Dm": (38, [50, 57, 60, 64, 65]), "Bb": (34, [46, 53, 57, 60, 65]), "F": (41, [53, 57, 60, 64, 67]), "C": (36, [48, 55, 60, 62, 67]), "Gm": (43, [50, 55, 58, 62, 65]), "Am": (45, [52, 57, 60, 64, 67])}
bars = int(round(DUR / BAR))
for b in range(bars):
    s = C["bars"][b]; t0 = b * BAR; root, notes = CH[s["chord"]]; e = s["energy"]
    put(music, pad(notes, BAR, 380 + 1500 * e), t0 - 0.12, 0.27 - 0.05 * e)
    if s.get("sub", e > .2): put(music, sub(root - (12 if root > 40 else 0), BAR * .96), t0, 0.17)
    if s.get("arp", e >= .4):
        seq = [0, 2, 4, 1, 3, 2, 4, 3] if b % 2 == 0 else [4, 2, 3, 1, 4, 3, 2, 0]
        for i, k in enumerate(seq):
            put(music, pluck(notes[k] + 12, bright=1 + 1.8 * e), t0 + i * BEAT / 2, 0.17 + 0.10 * e, pan=(-.45, .45)[i % 2])
            if e > .75: put(music, pluck(notes[k] + 24, .5, 1), t0 + (i + .5) * BEAT / 2, 0.075, pan=(.6, -.6)[i % 2])
    if s.get("kick", e >= .45):
        for q in ((0, 2) if e < .75 else (0, 1, 2, 3)): put(drums, kick(), t0 + q * BEAT, 0.50)
        for i in range(8): put(drums, hat(), t0 + (i + .5) * BEAT / 2 * 1, 0.08 + .07 * (i % 2), pan=.25)
        for q in (1, 3): put(drums, rim(), t0 + q * BEAT, 0.10, pan=-.15)
# pump the pads a little under the kick
duck = np.ones(N)
for b in range(bars):
    e = C["bars"][b]["energy"]
    if e >= .75:
        for q in range(4):
            i = int((b * BAR + q * BEAT) * SR); n = int(.3 * SR); g = 1 - .28 * np.exp(-np.linspace(0, 5, n)); duck[i:i + n] = np.minimum(duck[i:i + n], g[:max(0, N - i)])
music *= duck[:, None]
for c in C["sfx"]:
    k, t, g = c["kind"], c["t"], c.get("gain", 1)
    if k == "click": put(fx, click(), t, .50 * g)
    elif k == "type":
        x = t
        while x < t + c["dur"]: put(fx, keytap(), x, .30 * g, pan=rng.uniform(-.2, .2)); x += rng.uniform(.045, .095)
    elif k == "whoosh": put(fx, whoosh(c.get("dur", .9)), t - c.get("dur", .9) * .55, .20 * g)
    elif k == "impact": put(fx, impact(), t, .62 * g)
    elif k == "riser": put(fx, riser(c["dur"]), t, .22 * g)
    elif k == "tick": put(fx, tick(c.get("note", 74)), t, .20 * g, pan=c.get("pan", 0))
    elif k == "bell":
        for i, m in enumerate(c["notes"]): put(fx, bell(m), t + i * .07, .16 * g, pan=(-.3, .3, 0, .4, -.4)[i % 5])
# room
ir_t = tt(2.2); ir = rng.standard_normal((len(ir_t), 2)) * np.exp(-ir_t * 3.2)[:, None]; ir = filt(filt(ir, 5200), 220, "high"); ir /= np.sqrt((ir ** 2).sum(0))
wet = lambda x, g: x + g * np.stack([fftconvolve(x[:, c], ir[:, c])[:N] for c in (0, 1)], 1)
music = wet(music, .30); fx = wet(fx, .14)
# voice
vo = bus(); active = np.zeros(N)
for v in C["vo"]:
    a, sr = sf.read(f"{ROOT}/audio/vo/{v['id']}.wav"); a = a if a.ndim == 1 else a[:, 0]
    a = np.interp(np.arange(int(len(a) * SR / sr)) * sr / SR, np.arange(len(a)), a)
    a = filt(a, 75, "high"); a = a + .22 * filt(a, 3200, "high"); a *= .19 / np.sqrt(np.mean(a[np.abs(a) > .01] ** 2)); a = np.tanh(a * 1.5) / 1.5
    i = int(v["t"] * SR); n = min(len(a), N - i); vo[i:i + n] += a[:n, None]; active[max(0, i - int(.12 * SR)): i + n + int(.15 * SR)] = 1
vo = wet(vo, .035)
k = int(.18 * SR); sm = np.convolve(active, np.hanning(k) / np.hanning(k).sum(), "same")
music *= (1 - .66 * sm)[:, None]; drums *= (1 - .5 * sm)[:, None]; fx *= (1 - .4 * sm)[:, None]
mix = .85 * music + .9 * drums + fx + 1.15 * vo
fade = np.ones(N); f = int(C.get("fade", .8) * SR); fade[-f:] = np.cos(np.linspace(0, np.pi / 2, f)) ** 2
fin = int(.03 * SR); fade[:fin] = np.linspace(0, 1, fin)
mix = np.tanh(mix * fade[:, None] * 1.05)
mix *= .89 / np.abs(mix).max()
sf.write(f"{ROOT}/audio/mix-{cut}.wav", mix, SR, subtype="PCM_24")
_vb = lambda x: float(np.sqrt((filt(x, [250, 5000], "band")[active > 0] ** 2).mean()))
print("voice band: speech over bed", round(20 * np.log10(_vb(1.15 * vo) / _vb(.85 * music + .9 * drums + fx)), 1), "dB")
print(cut, DUR, "s  peak", round(float(np.abs(mix).max()), 2), " vo rms", round(float(np.sqrt((vo[active > 0] ** 2).mean())), 3), " bed under vo", round(float(np.sqrt(((.85 * music + .9 * drums + fx)[active > 0] ** 2).mean())), 3))
