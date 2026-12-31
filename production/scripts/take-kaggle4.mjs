import { connect, sleep, take } from "./cap.mjs";
const app = await connect(); const T = await take(app, "kaggle4"); const NAV = "nav button, aside button";
const p = (await app.invoke("list_projects"))[0]; const k = async () => (await app.invoke("list_runs", { projectId: p.id })).find((r) => r.backend === "kaggle");
await app.js("[...document.querySelectorAll('main button')].find(b=>b.innerText.trim()==='Done')?.click()"); await sleep(400);
await T.click({ css: NAV, text: "Runs" }, "Runs", { settle: 700, after: 1 });
const r0 = await app.js(`(()=>{const e=[...document.querySelectorAll('main *')].filter(e=>e.children.length===0&&/^python train.py$/.test(e.textContent.trim()))[0];const r=e.getBoundingClientRect();return {x:r.x+60,y:r.y+r.height/2}})()`);
await T.click(r0, "kaggle-run", { settle: 700, after: 2 });
const end = Date.now() + Number(process.argv[2] ?? 540) * 1000; let last = "";
while (Date.now() < end) { const r = await k(); const s = r.status + JSON.stringify(r.metrics).slice(0, 120); if (s !== last) { console.log(new Date().toISOString().slice(11, 19), s); last = s; } await T.frame(r.status); if (!["queued", "running", "preparing"].includes(r.status)) { await sleep(2500); await T.frame("end"); break; } await sleep(2500); }
T.save(); app.close();
