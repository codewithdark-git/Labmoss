// usage: stills.mjs <cut> <scale> t1 t2 ...   -> .cache/stills/<cut>-<t>.jpg
import { openBrowser, renderStill, selectComposition } from "@remotion/renderer"; import { join, resolve } from "node:path"; import { mkdirSync } from "node:fs";
const root = resolve(import.meta.dirname, ".."); const [cut, scale, ...ts] = process.argv.slice(2); const serveUrl = process.env.BUNDLE_DIR || join(root, "out", "bundle"); mkdirSync(join(root, ".cache/stills"), { recursive: true });
const b = await openBrowser("chrome"); const c = await selectComposition({ serveUrl, id: cut, puppeteerInstance: b });
for (const t of ts) await renderStill({ composition: c, serveUrl, puppeteerInstance: b, frame: Math.min(c.durationInFrames - 1, Math.round(Number(t) * c.fps)), scale: Number(scale), imageFormat: "jpeg", jpegQuality: 88, output: join(root, `.cache/stills/${cut}-${t}.jpg`) });
await b.close({ silent: true }); console.log("ok", ts.length);
