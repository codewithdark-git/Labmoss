// First-time setup of the isolated demo profile. The provider keeps its id, so the app finds its key
// in Windows Credential Manager by itself; this script never reads a key.
import { connect, sleep } from "./cap.mjs";
let app; for (let i = 0; i < 40 && !app; i++) { app = await connect().catch(() => null); if (!app) await sleep(1000); }
for (let i = 0; i < 40; i++) { if (await app.js("!!window.__TAURI_INTERNALS__")) break; await sleep(500); }
const { NIM_PROVIDER_ID: id, NIM_MODEL: model, KAGGLE_USER, HF_USER } = process.env;
console.log((await app.invoke("list_projects")).map((p) => p.name));
const p = await app.invoke("save_provider", { input: { id, name: "NVIDIA NIM", preset: "nim", baseUrl: "https://integrate.api.nvidia.com/v1", defaultModel: model, enabled: true } });
console.log("provider key found:", p.hasKey);
for (const [key, value] of Object.entries({ "builtin.providerId": id, "onboarding.done": true, "ui.theme": "dark", "ui.palette": "moss", "kaggle.username": KAGGLE_USER, "hf.user": HF_USER }))
  await app.invoke("set_setting", { key, value });
const t = await app.invoke("test_provider", { providerId: id }).catch(async (e) => { console.log(String(e)); return await app.invoke("test_provider", { id }).catch((x) => ({ e: String(x) })); });
console.log(t.ok, t.models?.length, t.error ?? t.e ?? "", (t.models ?? []).filter((m) => /nemotron|qwen|kimi|glm|deepseek|gpt-oss|minimax/i.test(m)).join(" "));
console.log("kaggle", JSON.stringify(await app.invoke("kaggle_status")), "hf", JSON.stringify({ ...(await app.invoke("hf_status")) }));
app.close();
