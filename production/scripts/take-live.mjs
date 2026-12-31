import { connect, sleep, take } from "./cap.mjs";
const app = await connect(); const T = await take(app, "live");
const PID = (await app.invoke("list_projects"))[0].id;
const runs = () => app.invoke("list_runs", { projectId: PID });
const blur = () => app.js("document.activeElement?.blur()");
const has = (t) => app.js(`[...document.querySelectorAll('button')].some(b=>b.innerText.trim().startsWith(${JSON.stringify(t)}))`);
await T.click({ css: "nav button, aside button", text: "Inspect this" }, "nav-chat", { settle: 900, after: 1 });
await blur(); await sleep(600); await T.frame("approval");
await T.mark("approval", { css: "[aria-label='Approval needed']" }); await T.mark("allow", { css: "button", text: "Allow" });
const before = new Set((await runs()).map((r) => r.id)); let live = null;
for (let k = 0; k < 40 && !live; k++) {
  if (await has("Allow")) await T.click({ css: "button", text: "Allow" }, "allow", { settle: 350, after: 2 }); else { await T.frame("chat"); await sleep(300); }
  live = (await runs()).find((r) => !before.has(r.id));
}
console.log("live", live?.command);
await T.click({ css: "nav button, aside button", text: "Runs" }, "nav-runs", { settle: 350, after: 1 }); await blur(); await T.frame("runs");
await sleep(300); await T.click({ x: 415, y: 258 }, "live-run", { settle: 400, after: 1 }); console.log(await app.js("document.querySelector(\"main\").innerText.slice(0,900)"));
const end = Date.now() + 3 * 60e3; let doneAt = 0;
while (Date.now() < end) {
  await T.frame("live"); const r = (await runs()).find((x) => x.id === live.id);
  if (!["running", "submitting", "queued"].includes(r.status) && !doneAt) doneAt = Date.now();
  if (doneAt && Date.now() - doneAt > 3500) break;
}
T.save(); console.log(JSON.stringify((await runs()).map((r) => [r.command, r.status, r.metrics.val_acc])));
app.close();
