import { connect, sleep, take } from "./cap.mjs";
const app = await connect(); const T = await take(app, "report");
await T.frame("runs"); await T.click({ css: "nav button, aside button", text: "Inspect this" }, "nav-chat", { settle: 700, after: 1 });
await app.js("document.activeElement?.blur()");
for (let i = 0; i < 28; i++) { await T.frame("report"); if (i > 6 && await app.js(`!document.querySelector('button[aria-label=Stop]') && !document.body.innerText.includes('Thinking')`)) break; await sleep(700); }
await T.frame("report-end"); T.save();
console.log((await app.js("document.querySelector('main').innerText")).slice(-2600)); app.close();
