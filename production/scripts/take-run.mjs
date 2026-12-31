import { connect, sleep, take } from "./cap.mjs";
const app = await connect(); const T = await take(app, "run");
const has = (t) => app.js(`[...document.querySelectorAll('button')].some(b=>b.innerText.trim().startsWith(${JSON.stringify(t)}))`);
await T.frame("plan");
await T.click({ text: "Run this plan" }, "run-plan", { settle: 350, after: 3 });
const PID = (await app.invoke("list_projects"))[0].id;
const end = Date.now() + 8 * 60e3; let approvals = 0, onRuns = false, doneAt = 0;
while (Date.now() < end) {
  await T.frame(onRuns ? "runs" : "chat");
  if (!onRuns && await has("Allow")) { approvals++; await T.mark("approval", { css: "[aria-label='Approval needed']" }); await sleep(500); await T.frame("approval"); await T.click({ text: "Allow" }, "allow", { settle: 350, after: 2 }); }
  const runs = await app.invoke("list_runs", { projectId: PID }).catch(() => []);
  const live = runs.find((r) => r.status === "running");
  if (live && !onRuns) { await T.frame("launched"); await T.click({ text: "Runs" }, "nav-runs", { settle: 400, after: 2 }); onRuns = true; }
  if (onRuns && !doneAt && runs.length && !live && runs.every((r) => ["succeeded", "failed", "cancelled"].includes(r.status))) doneAt = Date.now();
  if (doneAt && Date.now() - doneAt > 2500) break;
  await sleep(150);
}
T.save(); console.log("approvals", approvals, JSON.stringify((await app.invoke("list_runs", { projectId: PID })).map((r) => [r.command, r.status, r.metrics, r.note])));
app.close();
