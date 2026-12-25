// Prints a take's clicks, marks and frame labels with the frame number each one happened at.
import { readFileSync } from "node:fs";
for (const n of process.argv.slice(2)) {
  const { events } = JSON.parse(readFileSync(new URL(`../recordings/${n}/events.json`, import.meta.url))); let f = -1, last = "", run = 0; const o = [];
  for (const e of events) {
    if (e.kind === "frame") { f = +e.file.slice(1, 5); if (e.label !== last) { o.push(`f${f}:${e.label}`); last = e.label; } }
    else if (e.kind === "click") o.push(`CLICK@f${f}(${Math.round(e.x)},${Math.round(e.y)})${e.label}`);
    else if (e.kind === "rect") o.push(`[${e.label} ${[e.x, e.y, e.w, e.h].map(Math.round)}]`);
  }
  console.log(`${n} (${f + 1})  ` + o.join("  "));
}
