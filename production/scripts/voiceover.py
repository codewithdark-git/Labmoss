"""Narration with Kokoro (Apache-2.0, runs locally). One wav per line, plus durations for the edit.
usage: voiceover.py [voice]    writes audio/vo/*.wav and audio/vo.json"""
import json, os, sys
import numpy as np, soundfile as sf
from kokoro_onnx import Kokoro

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
VOICE = sys.argv[1] if len(sys.argv) > 1 else "am_michael"
LINES = [  # id, spoken text, caption text (None = same)
    ("hook", "Research shouldn't stop at asking questions.", None),
    ("meet", "Meet Lab moss. An AI research lab, on your desktop.", "Meet Labmoss. An AI research lab on your desktop."),
    ("space", "Open a project, and everything it needs is in one workspace. Files, runs, papers, and notes.", "Open a project, and everything it needs is in one workspace. Files, runs, papers and notes."),
    ("agent", "Tell the agent what you want to learn. It reads your code first, then proposes a plan you can check.", None),
    ("run", "Approve it, and the experiment runs for real. Live logs. Live metrics. And a plain-language report when it ends.", None),
    ("run_s", "Approve it, and the experiment runs for real, with live logs and live metrics.", None),
    ("auto_s", "Turn on Auto Research, and it keeps going. One idea at a time. The numbers decide what stays, and every result shapes the next.", "Turn on AutoResearch, and it keeps going. One idea at a time. The numbers decide what stays, and every result shapes the next."),
    ("gpu", "Run on your own PC, or send it to a Kaggle GPU.", None),
    ("auto1", "Then, turn on Auto Research.", "Then turn on AutoResearch."),
    ("auto2", "It sets a baseline, tries an idea, and measures it. The numbers decide what stays. And every result shapes the next experiment.", None),
    ("eco", "Papers, datasets, skills, and sub-agents. All connected.", "Papers, datasets, skills and sub-agents. All connected."),
    ("brand", "Your research. Your lab. Your AI.", None),
    ("free", "Lab moss is free, and open source.", "Labmoss is free and open source."),
]
os.makedirs(f"{ROOT}/audio/vo", exist_ok=True)
k = Kokoro(f"{ROOT}/.cache/kokoro-v1.0.onnx", f"{ROOT}/.cache/voices-v1.0.bin")
out = []
for id_, say, cap in LINES:
    a, sr = k.create(say, voice=VOICE, speed=1.0, lang="en-us")
    on = np.where(np.abs(a) > 0.006)[0]
    a = a[max(0, on[0] - 480): on[-1] + 2400]
    sf.write(f"{ROOT}/audio/vo/{id_}.wav", a, sr)
    out.append({"id": id_, "text": cap or say, "dur": round(len(a) / sr, 3)})
    print(id_, out[-1]["dur"], flush=True)
json.dump({"voice": VOICE, "lines": out}, open(f"{ROOT}/audio/vo.json", "w"), indent=1)
print("total", round(sum(o["dur"] for o in out), 1))
