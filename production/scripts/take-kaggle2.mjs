import { connect, sleep, take } from "./cap.mjs";
const app = await connect(); const T = await take(app, "kaggle2"); const p = (await app.invoke("list_projects"))[0];
await T.frame("dialog"); await T.mark("dialog", { css: "[role=dialog]" });
await T.click({ css: "[role=dialog] button", text: "Launch run" }, "launch", { settle: 500, after: 3 });
await app.js("document.activeElement?.blur()"); 
for (let i = 0; i < 18; i++) { await T.frame("queued"); await sleep(900); }
T.save(); console.log(JSON.stringify((await app.invoke("list_runs", { projectId: p.id })).slice(0, 1).map((r) => [r.id, r.backend, r.command, r.status, r.gpu]))); app.close();
