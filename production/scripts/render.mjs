// usage: render.mjs <cut> <scale> <from> <to> [concurrency]  -> out/parts/<cut>-<from>.mp4 (picture only; frames inclusive)
import { renderMedia, selectComposition } from "@remotion/renderer"; import { join, resolve } from "node:path"; import { mkdirSync, existsSync, renameSync } from "node:fs";
const root = resolve(import.meta.dirname, ".."); const [cut, scale, from, to, conc = "3"] = process.argv.slice(2); const serveUrl = process.env.BUNDLE_DIR || join(root, "out", "bundle"); const dir = join(root, "out/parts"); mkdirSync(dir, { recursive: true });
const c = await selectComposition({ serveUrl, id: cut, chromiumOptions: { gl: "angle" } }); const t = Date.now(); const last = Math.min(Number(to), c.durationInFrames - 1);
const f = join(dir, `${cut}-${from.padStart(4, "0")}.mp4`);
await renderMedia({ composition: c, serveUrl, codec: "h264", muted: true, scale: Number(scale), frameRange: [Number(from), last], concurrency: Number(conc), imageFormat: "jpeg", jpegQuality: 92, crf: 15, pixelFormat: "yuv420p", colorSpace: "bt709", x264Preset: "medium", outputLocation: f + ".tmp.mp4", chromiumOptions: { gl: "angle" }, offthreadVideoCacheSizeInBytes: 1e8 });
renameSync(f + ".tmp.mp4", f); console.log(cut, from, last, ((Date.now() - t) / 1000).toFixed(0) + " s");
