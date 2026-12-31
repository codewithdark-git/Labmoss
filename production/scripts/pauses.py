"""Finds where speech resumes after each pause and stores it in audio/vo.json, so captions change with the voice."""
import json, itertools, os, numpy as np, soundfile as sf
R = os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."); p = f"{R}/audio/vo.json"; d = json.load(open(p))
for l in d["lines"]:
    a, sr = sf.read(f"{R}/audio/vo/{l['id']}.wav"); n = int(.02 * sr); quiet = np.sqrt(np.add.reduceat(a ** 2, range(0, len(a), n)) / n) < .006; i = 0; l["pauses"] = []
    for k, g in itertools.groupby(quiet):
        m = len(list(g))
        if k and i and m >= 6 and (i + m) * .02 < l["dur"] - .1: l["pauses"].append(round((i + m) * .02, 2))
        i += m
json.dump(d, open(p, "w"), indent=1)
