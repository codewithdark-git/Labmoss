"""Contact sheet of recorded frames. usage: peek.py <take> <start> <step> <count> [cols]"""
import sys, glob
from PIL import Image
a = sys.argv; fs = sorted(glob.glob(f"recordings/{a[1]}/*.jpg")); s, st, n = map(int, a[2:5]); c = int(a[5]) if len(a) > 5 else 2
if s < 0: s += len(fs)
fs = fs[s::st][:n]; w = 1900 // c; h = w * 9 // 16
o = Image.new("RGB", (w * c, h * ((len(fs) + c - 1) // c)))
for i, f in enumerate(fs):
    im = Image.open(f); im.draft("RGB", (w * 2, h * 2)); o.paste(im.convert("RGB").resize((w, h)), ((i % c) * w, (i // c) * h))
o.save(".cache/v.png"); print(len(fs), fs[0][-9:], fs[-1][-9:])
