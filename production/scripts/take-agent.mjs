import { connect, sleep, take } from "./cap.mjs";
const app = await connect(); const T = await take(app, "agent");
await app.js("location.reload()"); await sleep(4000); await T.frame("home");
await T.click({ css: "main button, main a, main li", text: "projects\\few-label-digits" }, "project", { after: 3 });
if (!(await app.js(`!!document.querySelector('[data-composer] textarea')`))) await T.click({ text: "New chat" }, "new chat");
await T.click({ css: "textarea[aria-label=Message]" }, "composer");
await T.type("Inspect this machine learning project, understand the current training pipeline, establish a baseline, and identify one experiment that could improve validation performance. Explain your proposed changes before running anything.", 3);
await T.mark("send", { css: "button[aria-label^=Send]" });
await T.click({ css: "button[aria-label^=Send]" }, "send", { settle: 250, after: 3 });
const end = Date.now() + 9 * 60e3; let found = false;
while (Date.now() < end) {
  await T.frame("agent"); 
  if (await app.js(`[...document.querySelectorAll('button')].some(b=>b.innerText.trim()==='Run this plan')`)) { found = true; break; }
  await sleep(500);
}
for (let i = 0; i < 6; i++) { await sleep(700); await T.frame("plan"); }
await T.mark("run-plan", { text: "Run this plan" });
T.save(); console.log("plan", found);
console.log(await app.js(`document.querySelector('main').innerText`));
app.close();
