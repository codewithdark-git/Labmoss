import { connect, sleep, take } from "./cap.mjs";
const app = await connect(); const T = await take(app, "tour"); const blur = () => app.js("document.activeElement?.blur()"); const NAV = "nav button, aside button";
await app.js("location.reload()"); await sleep(5000); await blur(); await T.frame("home"); 
await T.click({ css: "main button, main a, main li", text: "projects\\few-label-digits" }, "project", { settle: 900, after: 1 }); await blur(); await T.frame("project");
for (const [l, q] of [["overview", { css: "button[aria-label*=Overview]" }], ["files", { css: "button[aria-label*=Files]" }], ["terminal", { css: "button[aria-label*=Terminal]" }]]) {
  await T.click(q, l, { settle: l === "terminal" ? 2600 : 1200, after: 1 }); await blur(); await sleep(300); await T.frame(l);
  if (l === "files") { await T.click({ text: "train.py", css: "button, [role=treeitem], li" }, "open-file", { settle: 900, after: 1 }); await T.frame("file"); }
}
await T.click({ css: "button[aria-label*=Terminal]" }, "close-panel", { settle: 500, after: 1 });
for (const n of ["Runs", "Research", "Literature", "Skills", "Settings"]) { await T.click({ css: NAV, text: n }, n, { settle: 1300, after: 1 }); await blur(); await T.frame(n); }
T.save(); console.log(await app.js("[...document.querySelectorAll('header button, button[aria-label]')].map(b=>b.getAttribute('aria-label')).join('|')")); app.close();
