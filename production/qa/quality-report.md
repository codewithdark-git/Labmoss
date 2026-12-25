# Quality report

Labmoss launch film, 26 December 2026. App version recorded: 0.6.0.

## Exports (measured with ffprobe and ffmpeg)

| File | Duration | Size | Frames | Video | Audio | Loudness | Peak | File size |
|---|---|---|---|---|---|---|---|---|
| `labmoss-launch-master-4k.mp4` | 75.0 s | 3840 x 2160 | 2250 at 30 fps | H.264, yuv420p, 9.3 Mbit/s overall | AAC, 48 kHz stereo | -14.0 LUFS | -2.2 dBFS | 86.9 MB |
| `labmoss-launch-x.mp4` | 40.0 s | 1920 x 1080 | 1200 at 30 fps | H.264, yuv420p | AAC, 48 kHz | -13.9 LUFS | -2.7 dBFS | 23.9 MB |
| `labmoss-launch-vertical.mp4` | 40.0 s | 1080 x 1920 | 1200 at 30 fps | H.264, yuv420p | AAC, 48 kHz | -13.9 LUFS | -2.7 dBFS | 14.9 MB |
| `labmoss-launch-square.mp4` | 30.0 s | 1080 x 1080 | 900 at 30 fps | H.264, yuv420p | AAC, 48 kHz | -13.9 LUFS | -2.6 dBFS | 9.8 MB |
| `labmoss-thumbnail.png` | | 3840 x 2160 | | | | | | 1.7 MB |

## What the film shows, and what is behind it

Everything was done in the real app, on a demo project: 300 labelled and 600 validation images from the public UCI digits set.

| Shown | What really happened |
|---|---|
| Workspace | Real clicks through the project, Overview, Files, `train.py`, Runs and Research |
| Agent | The prompt was typed into the app. The agent read four files, searched for papers and wrote the plan |
| Local experiments | Four real runs on this PC. Baseline 0.8667 validation accuracy; weight decay 1e-4 0.8667, 1e-3 0.8650, 1e-2 0.8483. The idea failed, and the film highlights the agent saying so |
| Kaggle GPU | A real run on 2 x T4. It waited 24 min 29 s in Kaggle's queue, ran 39 s and scored 0.8667, the same as on the PC |
| AutoResearch | Eight real experiments from 0.8667 to 0.945: two kept, five discarded, one baseline. **The 0.960 target was not reached**, and both charts show that |
| Papers | A real search in Literature, 20 results |
| Datasets | A real chat: the agent found and compared three public Hugging Face datasets. Nothing was downloaded |
| Sub-agents, skills, run comparison | The app's own pages; the comparison holds four of the runs above |

## Edits a viewer cannot see

- Waiting time is cut. Most of the affected shots carry the label "Real run, waiting time cut".
- The cursor and its click ring are drawn in the edit, at the positions of the real clicks. Page screenshots do not include a cursor.
- The green highlight on "my hypothesis was wrong" is added.
- The AutoResearch stalks are a drawing, not app interface. They use the values exported from the app; the app's own Research page follows straight after. Experiment names are shortened.
- The home page was recorded after the experiments, so it shows finished runs before the story reaches them.

## Not shown

- Starting a Hugging Face upload, and the Hugging Face settings page.
- High GPU load. The model is tiny, so Kaggle's charts correctly read 0% average use and 161 MB.
- The terminal. It was recorded but left out because the pane was nearly empty.
- The app installer, other themes, and other model providers.

## Checks

- [x] All four files decode from start to end without an error
- [x] Master timestamps are even: 2250 packets, no gap
- [x] Contact sheets of every cut reviewed (1 to 2 frames a second), plus closer looks at transitions
- [x] No unintended black or frozen passages in the short cuts; only the closing card holds still
- [x] Speech is 9 to 10.5 dB above music and effects in the voice range
- [x] Captions change at measured pauses in the voice
- [x] No keys, tokens, email address or Windows user folder in the reviewed frames or project files
- [x] App source untouched; everything is in `production/`, and nothing is committed

Fixed on the way: a dark gap after each light card, the logo showing through the app window in the vertical cut, chart numbers crossed by lines, single-word captions, captions up to 0.4 s off, and music that was too loud.

## Known limitations

- **Nobody has listened to it yet.** Sound was checked by measurement only: levels, balance, spectrum and pauses. Please listen once, mainly to how the synthetic voice says "Labmoss" and "Kaggle".
- The narrator is a synthetic voice (Kokoro), not a real person.
- The public Kaggle name `codewithdark` can be read for a moment in the Kaggle shot. So can the demo folder path.
- A failed version check by the agent is briefly visible in the agent scene. It is real and was left in.
- On a phone, app text in the vertical cut is small. The headline and captions carry the story there.
- App footage is a series of screenshots, so motion inside the app steps rather than flows.
