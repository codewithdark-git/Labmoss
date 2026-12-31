# Labmoss launch film

Source project for the launch film and its three short cuts. Nothing here changes the Labmoss app.

| File | Format |
|---|---|
| `renders/labmoss-launch-master-4k.mp4` | 75 s, 3840 x 2160 |
| `renders/labmoss-launch-x.mp4` | 40 s, 1920 x 1080, captions burned in |
| `renders/labmoss-launch-vertical.mp4` | 40 s, 1080 x 1920, captions burned in |
| `renders/labmoss-launch-square.mp4` | 30 s, 1080 x 1080, captions burned in |
| `renders/labmoss-thumbnail.png` | 3840 x 2160 |
| `renders/labmoss-subtitles.srt` | subtitles for the master; `-x`, `-vertical` and `-square` match the short cuts |

The storyboard is in `storyboards/`, the checks in `qa/quality-report.md`.

## Render it again from the recordings

Needs Node 24, Python 3.12 (through `uv`) and ffmpeg. Run in Git Bash from this folder.

```bash
npm install
uv venv --python 3.12 .cache/tts
uv pip install --python .cache/tts/Scripts/python.exe kokoro-onnx soundfile scipy numpy
# voice model, once: kokoro-v1.0.onnx and voices-v1.0.bin into .cache/
# from https://github.com/thewh1teagle/kokoro-onnx/releases/tag/model-files-v1.0

.cache/tts/Scripts/python.exe scripts/voiceover.py        # audio/vo/*.wav and their lengths
.cache/tts/Scripts/python.exe scripts/pauses.py            # pauses in the voice, for caption timing
node scripts/cues.ts                                      # mixer cues, captions, .srt files from scenes/plan.ts
.cache/tts/Scripts/python.exe scripts/soundtrack.py master   # also: x, vertical, square
node scripts/bundle.mjs

node scripts/render.mjs master 2 0 149 2                  # cut, scale, first frame, last frame, browser tabs
                                                          # repeat in steps of 150 up to frame 2249
sh scripts/finish.sh master labmoss-launch-master-4k.mp4  # joins the parts, adds sound at -14 LUFS
node scripts/stills.mjs master 0.5 12 34.5                # quick stills while editing
```

The short cuts use scale 1: 1200 frames for `x` and `vertical`, 900 for `square`.

## Record the app again

`recordings/` is not in git (about 600 MB of screenshots). To make it again:

1. Build a separate copy of the app, so your own projects and settings are never touched:
   `CARGO_TARGET_DIR=<somewhere> npx tauri build --debug --no-bundle --config '{"identifier":"dev.labmoss.launchfilm"}'`
2. Start it with `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS="--remote-debugging-port=9444"`.
3. Run `scripts/setup.mjs` and `setup2.mjs`, then the `scripts/take-*.mjs` files.

`cap.mjs` clicks and types with real input events and takes a 4320 x 2430 screenshot after each step. The cursor is not part of a page screenshot, so the edit draws it at the logged positions. The agent's answers differ from run to run: frame numbers in `assets/shots.json` and `scenes/work.tsx` belong to the takes recorded on 26 December 2026.

## Where things are

- `scenes/plan.ts`: one timeline for picture, sound and subtitles
- `scenes/*.tsx`: the scenes; `components/kit.tsx`: type, logo, camera, cursor
- `assets/autoresearch.json`: the experiment record exported from the app; the hero chart draws from it

## Licences

- Music and sound effects: synthesised by `scripts/soundtrack.py`, original, no samples
- Voice: Kokoro 82M, voice `am_michael`, Apache 2.0. It is a synthetic narrator, not a real person
- Type: Bricolage Grotesque, SIL Open Font License
- Remotion: free for individuals and companies of up to three people; larger companies need a [company licence](https://www.remotion.dev/license)
