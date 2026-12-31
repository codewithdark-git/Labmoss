import { connect, sleep, ROOT } from "./cap.mjs";
const app = await connect({ dsf: 3 });
const p = await app.invoke("save_project", { input: { name: "Few-label digits", path: "D:/labmoss-film-build/projects/few-label-digits", runCommand: "python train.py", defaultBackend: "local",
  settings: { defaultPermission: "plan", kaggleGpu: true, kaggleAccelerator: "NvidiaTeslaT4", instructions: "", defaultEffort: "medium" } } });
console.log(p.id);
await app.js("location.reload()"); await sleep(5000);
for (const d of [2, 3, 4]) { await app.cdp("Emulation.setDeviceMetricsOverride", { width: 1440, height: 810, deviceScaleFactor: d, mobile: false }); await sleep(600); const t = Date.now(); await app.shot(`${ROOT}/.cache/t${d}.jpg`); console.log(d, Date.now() - t, "ms"); }
app.close();
