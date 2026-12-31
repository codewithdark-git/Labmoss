// Records the real Labmoss window over its WebView2 debug port.
// Every frame is a screenshot of the running app; every click and key goes through real input events.
// The cursor is not in the page, so its positions are logged and drawn in the edit.
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const W = 1440, H = 810;

export async function connect({ port = 9444, dsf = 3, dark = true } = {}) {
  const pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const page = pages.find((p) => p.type === "page");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let seq = 0;
  const wait = new Map();
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    const p = wait.get(m.id);
    if (!p) return;
    wait.delete(m.id);
    m.error ? p[1](new Error(JSON.stringify(m.error))) : p[0](m.result);
  };
  const cdp = (method, params = {}) => new Promise((res, rej) => { const id = ++seq; wait.set(id, [res, rej]); ws.send(JSON.stringify({ id, method, params })); });
  await cdp("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: dsf, mobile: false });
  await cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: dark ? "dark" : "light" }] });
  await cdp("Emulation.setFocusEmulationEnabled", { enabled: true });
  const js = async (expression) => {
    const r = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  const invoke = async (cmd, payload = {}) => {
    const r = await js(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(cmd)}, ${JSON.stringify(payload)}).then(v=>({ok:1,v}),e=>({e:String(e)}))`);
    if (!r.ok) throw new Error(`${cmd}: ${r.e}`);
    return r.v;
  };
  const shot = async (file, quality = 90) => {
    const r = await cdp("Page.captureScreenshot", { format: "jpeg", quality, optimizeForSpeed: true });
    writeFileSync(file, Buffer.from(r.data, "base64"));
  };
  return { cdp, js, invoke, shot, close: () => ws.close() };
}

// Finds a visible element: css selector, or text inside clickable things.
const FIND = `(q) => {
  const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 1 && r.height > 1 && r.bottom > 0 && r.top < innerHeight && getComputedStyle(e).visibility !== "hidden"; };
  let els = [...document.querySelectorAll(q.css || "button,a,[role=tab],[role=menuitem],[role=menuitemradio],[role=option],[role=switch],[role=radio],tr,li,summary")].filter(vis);
  if (q.text) { const t = q.text.toLowerCase();
    const s = (e) => ((e.innerText || "") + " " + (e.getAttribute("aria-label") || "")).trim().toLowerCase();
    const ex = els.filter((e) => (e.innerText||"").trim().toLowerCase() === t || (e.getAttribute("aria-label")||"").toLowerCase() === t);
    els = ex.length ? ex : els.filter((e) => s(e).includes(t)).sort((a, b) => s(a).length - s(b).length); }
  const e = els[q.nth || 0]; if (!e) return null;
  const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height };
}`;

export async function take(app, name) {
  const dir = join(ROOT, "recordings", name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const t0 = Date.now(), events = [];
  let n = 0, cur = { x: W * 0.55, y: H * 0.6 };
  const log = (kind, data = {}) => events.push({ t: Date.now() - t0, kind, ...data });
  const T = {
    log, events,
    async frame(label) { const f = `f${String(n++).padStart(4, "0")}.jpg`; await app.shot(join(dir, f)); log("frame", { file: f, label }); return f; },
    async find(q, timeout = 8000) {
      const end = Date.now() + timeout;
      for (;;) {
        const r = await app.js(`(${FIND})(${JSON.stringify(q)})`);
        if (r) return r;
        if (Date.now() > end) throw new Error("not found: " + JSON.stringify(q));
        await sleep(150);
      }
    },
    async mark(label, q) { const r = await T.find(q).catch(() => null); if (r) log("rect", { label, ...r }); return r; },
    async move(q, label) {
      const r = q.x === undefined ? await T.find(q) : { x: q.x, y: q.y, w: 0, h: 0 };
      const x = r.x + r.w * (q.fx ?? 0.5), y = r.y + r.h * (q.fy ?? 0.5);
      for (let i = 1; i <= 4; i++) await app.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: cur.x + (x - cur.x) * i / 4, y: cur.y + (y - cur.y) * i / 4 });
      cur = { x, y }; log("move", { x, y, label, rect: r }); return r;
    },
    async click(q, label, { settle = 450, after = 2 } = {}) {
      await T.move(q, label); await sleep(180); await T.frame("hover " + (label ?? ""));
      log("click", { ...cur, label });
      const b = { x: cur.x, y: cur.y, button: "left", clickCount: 1 };
      await app.cdp("Input.dispatchMouseEvent", { type: "mousePressed", ...b });
      await app.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", ...b });
      for (let i = 0; i < after; i++) { await sleep(settle); await T.frame("after " + (label ?? "")); }
    },
    async type(text, every = 4) {
      for (let i = 0; i < text.length; i += every) { const s = text.slice(i, i + every); await app.cdp("Input.insertText", { text: s }); log("key", { n: s.length }); await sleep(20); await T.frame("type"); }
    },
    async key(key, code = key, vk = 0, text) {
      log("key", { key });
      await app.cdp("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", key, code, windowsVirtualKeyCode: vk, text });
      await app.cdp("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: vk });
    },
    save() { writeFileSync(join(dir, "events.json"), JSON.stringify({ name, width: W, height: H, events }, null, 1)); console.log(name, n, "frames", Date.now() - t0, "ms"); },
  };
  return T;
}
