import { connect, sleep, take } from "./cap.mjs";
const app = await connect(); const T = await take(app, "runs");
const PID = (await app.invoke("list_projects"))[0].id;
const runs = () => app.invoke("list_runs", { projectId: PID });
await T.frame("chat");
await T.click({ css: "nav button, aside button", text: "Runs" }, "nav-runs", { settle: 400, after: 2 });
const end = Date.now() + 5 * 60e3; let picked = null, doneAt = 0;
while (Date.now() < end) {
  await T.frame("runs");
  const rs = await runs(); const live = rs.find((r) => r.status === "running");
  if (live && !picked) { picked = live.id; const i = rs.findIndex((r) => r.id === live.id); console.log("live", live.command, i); await T.log("live", { command: live.command }); }
  if (picked && rs.find((r) => r.id === picked).status !== "running" && !doneAt) doneAt = Date.now();
  if (doneAt && Date.now() - doneAt > 4000) break;
  await sleep(100);
}
T.save(); console.log(JSON.stringify((await runs()).map((r) => [r.command, r.status, r.metrics.val_acc])));
app.close();
