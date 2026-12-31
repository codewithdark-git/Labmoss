import { connect, sleep, take } from "./cap.mjs";
const app = await connect(); const T = await take(app, "kaggle3"); const p = (await app.invoke("list_projects"))[0];
const end = Date.now() + 15 * 60e3; let last = "", doneAt = 0;
while (Date.now() < end) {
  const r = (await app.invoke("list_runs", { projectId: p.id })).find((x) => x.backend === "kaggle");
  if (r.status !== last) { console.log(Math.round((Date.now() - r.createdAt) / 1000) + "s", r.status); last = r.status; }
  await T.frame(r.status); await sleep(r.status === "queued" ? 6000 : 1200);
  if (!["queued", "running", "submitting"].includes(r.status)) { doneAt ||= Date.now(); if (Date.now() - doneAt > 9000) break; }
}
const m = await app.js(`(()=>{const e=[...document.querySelectorAll('main *')].filter(x=>x.scrollHeight>x.clientHeight+80&&getComputedStyle(x).overflowY==='auto').pop();return e?[e.className,e.scrollHeight,e.clientHeight]:null})()`); console.log(m);
T.save(); console.log((await app.js("document.querySelector('main').innerText")).slice(-2200)); app.close();
