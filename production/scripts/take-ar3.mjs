// Start the loop, stay on the chat, and visit the Research page after every archived experiment.
import { writeFileSync } from "node:fs";
import { connect, sleep, take, ROOT } from "./cap.mjs";
const app = await connect(); const T = await take(app, "ar3"); const p = (await app.invoke("list_projects"))[0];
const blur = () => app.js("document.activeElement?.blur()"); const NAV = "nav button, aside button";
if (process.argv[2] !== "resume") { await T.frame("ready"); await T.mark("start", { css: "main button", text: "Start" }); await T.click({ css: "main button", text: "Start" }, "start", { settle: 500, after: 3 }); }
await blur();
const end = Date.now() + 55 * 60e3; let seen = -1, idle = 0;
while (Date.now() < end) {
  await T.frame("chat");
  const o = await app.invoke("research_overview", { projectId: p.id }); const n = o.experiments.length;
  if (n !== seen) {
    if (seen >= 0) {
      await T.click({ css: NAV, text: "Research" }, "nav-research", { settle: 700, after: 1 }); await blur(); await sleep(600); await T.frame(`research-${n}`);
      const e = o.experiments.reduce((a, b) => (a.createdAt > b.createdAt ? a : b)); console.log(n, e.status, e.metric, (e.change || e.hypothesis).slice(0, 110));
      await sleep(1500); await T.frame(`research-${n}`);
      await T.click({ x: 110, y: 337 }, "nav-chat", { settle: 700, after: 1 }); await blur();
    }
    seen = n; writeFileSync(`${ROOT}/assets/autoresearch.json`, JSON.stringify(o, null, 1)); T.save();
  }
  const st = (await app.invoke("chat_statuses")); const mine = JSON.stringify(st);
  if (/thinking|running_tools|waiting_run|waiting_approval/.test(mine)) idle = 0; else if ((await app.invoke("list_runs", { projectId: p.id })).some((r) => r.backend === "local" && ["running", "submitting"].includes(r.status))) idle = 0; else if (++idle > 14) { console.log("loop ended"); break; }
  if (/waiting_approval/.test(mine)) { console.log("APPROVAL", (await app.js("document.querySelector('[aria-label=\"Approval needed\"]')?.innerText")) ?? ""); await sleep(4000); }
  await sleep(2200);
}
for (let i = 0; i < 3; i++) { await sleep(500); await T.frame("chat-end"); }
T.save(); console.log((await app.js("document.querySelector('main').innerText")).slice(-2500)); app.close();
