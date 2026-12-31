// Goal form -> new chat -> AutoResearch switch -> Start.
import { connect, sleep, take } from "./cap.mjs";
const app = await connect(); const p = (await app.invoke("list_projects"))[0];
await app.invoke("save_project", { input: { id: p.id, name: p.name, path: p.path, runCommand: p.runCommand, defaultBackend: p.defaultBackend, settings: { ...p.settings, defaultPermission: "auto" } } });
await app.js("location.reload()"); await sleep(4000);
const T = await take(app, "ar1"); const blur = () => app.js("document.activeElement?.blur()");
await T.click({ css: "main button, main a, main li", text: "projects\\few-label-digits" }, "project", { after: 1 });
await T.click({ css: "nav button, aside button", text: "Research" }, "nav-research", { settle: 600, after: 2 }); await blur(); await T.frame("research-empty");
await T.click({ css: "main button", text: "Set goal" }, "set-goal", { settle: 500, after: 2 });
await T.type("Raise validation accuracy while training on only 300 labelled digits. Keep the data split and the 60-epoch budget fixed.", 6);
for (const [ph, v] of [["val_acc", "val_acc"], ["0.82", "0.8667"], ["0.90", "0.96"], ["20", "8"]]) { await T.click({ css: `main input[placeholder="${ph}"]` }, "field " + ph, { settle: 120, after: 0 }); await T.type(v, 8); }
await T.mark("save-goal", { css: "main button", text: "Save goal" });
await T.click({ css: "main button", text: "Save goal" }, "save-goal", { settle: 600, after: 3 }); await blur(); await T.frame("goal-saved");
await T.click({ css: "nav button, aside button", text: "New chat" }, "new-chat", { settle: 700, after: 2 });
await T.click({ css: "button[aria-label^=Effort]" }, "effort", { settle: 500, after: 2 });
await T.click({ css: "[role=switch][aria-label=AutoResearch], button[aria-label=AutoResearch], input[aria-label=AutoResearch]" }, "ar-switch", { settle: 500, after: 2 });
await T.click({ css: "button", text: "Turn on AutoResearch" }, "ar-confirm", { settle: 500, after: 3 });
await T.key("Escape", "Escape", 27); await sleep(500); await T.frame("ar-on"); await T.mark("start", { css: "button", text: "Start" });
T.save(); console.log((await app.js("document.querySelector('main').innerText")).slice(0, 900)); app.close();
