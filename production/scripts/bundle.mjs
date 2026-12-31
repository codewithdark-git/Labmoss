// Bundles the film without copying the footage: the bundle's rec folder is a junction to recordings/.
import { bundle } from "@remotion/bundler"; import { mkdirSync, symlinkSync, rmSync, existsSync, lstatSync, unlinkSync } from "node:fs"; import { join, resolve } from "node:path";
const root = resolve(import.meta.dirname, ".."), out = process.env.BUNDLE_DIR || join(root, "out", "bundle"), empty = join(root, "out", "public");
mkdirSync(empty, { recursive: true }); const link = join(out, "public", "rec"); if (existsSync(link) && lstatSync(link).isSymbolicLink()) unlinkSync(link); rmSync(out, { recursive: true, force: true });
await bundle({ entryPoint: join(root, "scenes/film.tsx"), outDir: out, publicDir: empty, enableCaching: true });
mkdirSync(join(out, "public"), { recursive: true }); symlinkSync(join(root, "recordings"), link, "junction"); console.log("bundled", out);
