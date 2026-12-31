// Release tests for runs on this PC that go on without the app: the restart check, Stop that lets a script
// save, Continue, closing and reopening, a crash, much output and child processes. Starts and ends the app itself, so it needs a build of its own:
//
//   npm run dev                                   (the development build loads its pages from there)
//   cargo build --manifest-path src-tauri/Cargo.toml
//   node e2e/background.mjs --exe <path of that labmoss.exe>
//
// It never touches the installed app or its data: LABMOSS_TEST_ID gives a development build another data folder
// (--id dev.labforge.<name>), and the app gets a proxy that does not exist, so nothing leaves this PC.
// --no-cmd: as on a PC where security software blocks cmd.exe.
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
const opt = (n) => (args.includes(n) ? args[args.indexOf(n) + 1] : undefined);
const EXE = opt("--exe");
const PORT = opt("--port") ?? "9334";
/** Run only the checks whose name contains this. */
const ONLY = opt("--only");
const ID = opt("--id") ?? "dev.labforge.e2e";
const DATA_DIR = join(process.env.APPDATA ?? "", ID);
const NO_CMD = args.includes("--no-cmd");
if (!EXE || !existsSync(EXE)) {
  console.error("Name the test build with --exe.");
  process.exit(2);
}
if (!/^dev\.labforge\.\w+$/.test(ID) || ID === "dev.labforge.app") {
  console.error("--id must be dev.labforge.<name>, and not the installed app's.");
  process.exit(2);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const root = join(tmpdir(), `labmoss-bg-${Date.now()}`);
mkdirSync(root, { recursive: true });

// ---------- the app ----------

let app, ws, seq = 0;
async function open() {
  app = spawn(EXE, [], {
    env: {
      ...process.env, LABMOSS_TEST_ID: ID, HTTP_PROXY: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9", NO_PROXY: "localhost,127.0.0.1",
      // Starting a folder fails with "Access is denied", like a program that Windows blocks.
      ...(NO_CMD ? { ComSpec: process.env.SystemRoot } : {}),
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT}`, WEBVIEW2_USER_DATA_FOLDER: join(root, "webview"),
    },
    stdio: "ignore",
  });
  const t0 = Date.now();
  for (;;) {
    const pages = await fetch(`http://127.0.0.1:${PORT}/json`).then((r) => r.json()).catch(() => null);
    const page = pages?.find((p) => p.type === "page" && !p.url.startsWith("about:"));
    if (page) {
      ws = new WebSocket(page.webSocketDebuggerUrl);
      await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
      for (let i = 0; !existsSync(join(DATA_DIR, "labforge.db")); i++) {
        if (i > 40) throw new Error(`the test build does not use ${DATA_DIR}`);
        await sleep(500);
      }
      const ready = await invoke("list_projects").then(() => true, () => false);
      if (ready) return;
      ws.close();
    }
    if (app.exitCode !== null) throw new Error(`the app ended at its start (code ${app.exitCode})`);
    if (Date.now() - t0 > 120_000) throw new Error("the app did not open");
    await sleep(500);
  }
}
/** End only the app's own process, as a crash would. */
async function crash() {
  ws.close();
  const gone = new Promise((r) => app.once("exit", r));
  execFileSync("taskkill", ["/F", "/PID", String(app.pid)], { stdio: "ignore" });
  await gone;
  await sleep(1500);
}
/** Close the window like a user and answer its question with `button`. */
async function close(button) {
  const gone = new Promise((r) => app.once("exit", r));
  app.unref();
  const script = `
Add-Type @"
using System; using System.Text; using System.Runtime.InteropServices;
public class W {
  public delegate bool F(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(F f, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr h, F f, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  public static bool Press(uint pid, string name) {
    bool hit = false;
    F child = (h, l) => { var t = new StringBuilder(200); GetWindowText(h, t, 200); if (!hit && t.ToString() == name) { hit = true; PostMessage(h, 0xF5, IntPtr.Zero, IntPtr.Zero); } return !hit; };
    EnumWindows((h, l) => { uint q; GetWindowThreadProcessId(h, out q); if (q == pid) EnumChildWindows(h, child, IntPtr.Zero); return !hit; }, IntPtr.Zero);
    return hit;
  }
}
"@
(Get-Process -Id ${app.pid}).CloseMainWindow() | Out-Null
for ($i = 0; $i -lt 40; $i++) { Start-Sleep -Milliseconds 250; if ([W]::Press(${app.pid}, '${button}')) { 'clicked'; exit } }
'not found'`;
  const said = execFileSync("powershell", ["-NoProfile", "-Command", script], { encoding: "utf8" }).trim();
  assert(said === "clicked", `the question had no "${button}" button: ${said}`);
  await Promise.race([gone, sleep(20_000).then(() => { throw new Error("the app did not close"); })]);
  ws.close();
  await sleep(1000);
}
function cdp(method, params) {
  return new Promise((res, rej) => {
    const id = ++seq;
    const on = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id !== id) return;
      ws.removeEventListener("message", on);
      m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result);
    };
    ws.addEventListener("message", on);
    ws.send(JSON.stringify({ id, method, params }));
  });
}
async function invoke(cmd, payload = {}) {
  const expression = `window.__TAURI_INTERNALS__.invoke(${JSON.stringify(cmd)}, ${JSON.stringify(payload)}).then(v => ({ ok: true, v }), e => ({ ok: false, e: String(e) }))`;
  const r = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
  if (!r.result.value.ok) throw new Error(r.result.value.e);
  return r.result.value.v;
}

// ---------- checks ----------

let failed = 0;
/** Every run started here: ended when the tests end, whatever happened. */
const started = [];
const assert = (c, m) => { if (!c) throw new Error(m); };
async function check(name, fn) {
  if (ONLY && !name.includes(ONLY)) return;
  try {
    const d = await fn();
    console.log(`PASS  ${name}${d ? ` — ${d}` : ""}`);
  } catch (e) {
    failed++;
    console.log(`FAIL  ${name} — ${String(e.message ?? e).split("\n").slice(0, 8).join(" | ")}`);
  }
}
const run = (id) => invoke("get_run", { id });
const log = async (id) => (await invoke("get_run_log", { id, offset: 0 })).text;
const over = (r) => ["succeeded", "failed", "cancelled", "lost", "diverged"].includes(r.status);
async function until(what, fn, secs = 60) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > secs * 1000) throw new Error(`timed out: ${what}`);
    await sleep(400);
  }
}
const ended = (id, secs) => until("the run to end", async () => { const r = await run(id); return over(r) && r; }, secs);
/** Process ids that are alive now, of those given. */
function alive(pids) {
  const out = execFileSync("powershell", ["-NoProfile", "-Command", `Get-Process -Id ${pids.join(",")} -ErrorAction SilentlyContinue | ForEach-Object Id; exit 0`], { encoding: "utf8" });
  return out.split(/\s+/).filter(Boolean).map(Number);
}
/** Processes whose command line names this file of the test project. */
function running(script) {
  const q = `Get-CimInstance Win32_Process -Filter "Name like 'py%'" | Where-Object { $_.CommandLine -like '*${script}*' } | ForEach-Object ProcessId`;
  return execFileSync("powershell", ["-NoProfile", "-Command", q], { encoding: "utf8" }).split(/\s+/).filter(Boolean).map(Number);
}
const steps = async (id, key = "loss") => (await invoke("get_run_metrics", { id })).filter((x) => x.key === key).map((x) => x.step);
const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
/** Every line of the log that `python` printed, once and in order. */
function whole(id, n, what) {
  const got = readFileSync(join(DATA_DIR, "runs", id, "run.log"), "utf8").split(/\r?\n/).filter((l) => l.startsWith(what)).map((l) => Number(l.slice(what.length)));
  const bad = got.findIndex((x, i) => x !== i);
  assert(got.length === n && bad < 0, `${what.trim()}: ${got.length} of ${n} lines${bad < 0 ? "" : `, line ${bad} is ${got[bad]}`}`);
}
const tail = async (id) => (await log(id)).split("\n").slice(-6).join(" / ");

const LF = `import json, sys, time\ndef lf(**k): print("::lf::", json.dumps(k), flush=True)\n`;
writeFileSync(join(root, "restart.py"), `${LF}for s in range(500, 901, 100): lf(step=s, loss=1-s/1000)\nfor s in range(0, 401, 100): lf(step=s, loss=2-s/1000)\n`);
writeFileSync(join(root, "nan.py"), `${LF}for s in range(0, 1001, 100): lf(step=s, loss=float("nan") if s == 400 else 1-s/2000)\n`);
writeFileSync(join(root, "saves.py"), `${LF}import signal\ndef save(*a):\n    time.sleep(2)\n    open("saved.txt", "w").write("ok")\n    print("saved", flush=True)\n    sys.exit(0)\nfor n in ("SIGINT", "SIGBREAK", "SIGTERM"): signal.signal(getattr(signal, n), save)\ni = 0\nwhile True:\n    i += 1; lf(step=i, loss=1/i); time.sleep(0.3)\n`);
writeFileSync(join(root, "stubborn.py"), `${LF}import signal\nfor n in ("SIGINT", "SIGBREAK"): signal.signal(getattr(signal, n), lambda *a: None)\ni = 0\nwhile True:\n    i += 1; lf(step=i, loss=1/i); time.sleep(0.3)\n`);
writeFileSync(join(root, "long.py"), `${LF}for i in range(1, 61):\n    lf(step=i, loss=1/i); time.sleep(0.5)\nprint("all done", flush=True)\n`);
// Saves with the step in the name when it is asked to stop, and goes on from what Labmoss passes to it.
writeFileSync(join(root, "ckpt.py"), `${LF}import os, signal
start, out, stop = int(os.environ.get("LF_START_STEP", 0)), os.environ["LF_OUT"], []
old = os.environ.get("LF_RESUME_FROM")
if old: print("loaded", open(old).read(), flush=True)
def save(s):
    with open(os.path.join(out, f"step_{s}.pt"), "w") as f: f.write(f"weights of step {s:06d}")
for n in ("SIGINT", "SIGBREAK"): signal.signal(getattr(signal, n), lambda *a: stop.append(1))
for s in range(start + 1, 61):
    lf(step=s, loss=1/s)
    if stop: save(s); sys.exit(0)
    if s % 5 == 0: save(s)
    time.sleep(0.25)
print("all done", flush=True)
`);
// Much output on both streams with metric lines in between, at full speed and in bursts.
writeFileSync(join(root, "flood.py"), `${LF}bursts, size, pause = int(sys.argv[1]), int(sys.argv[2]), float(sys.argv[3])
n = 0
for b in range(bursts):
    for i in range(size):
        print(f"out {n}")
        if n % 100 == 0: print("::lf::", json.dumps({"step": n // 100, "loss": 1 / (1 + n)}))
        n += 1
    sys.stdout.flush()
    print(f"err {b}", file=sys.stderr, flush=True)
    time.sleep(pause)
print("all done", flush=True)
`);
// Children of every kind: plain, one that a child started, in a group of its own, and without a console.
writeFileSync(join(root, "child.py"), `import signal, subprocess, sys, time
for n in ("SIGINT", "SIGBREAK"): signal.signal(getattr(signal, n), signal.SIG_IGN)
if len(sys.argv) > 1: print("pid", subprocess.Popen([sys.executable, "child.py"]).pid, flush=True)
time.sleep(600)
`);
writeFileSync(join(root, "parent.py"), `${LF}import os, subprocess
print("pid", os.getpid(), flush=True)
for a, flags in (([], 0), (["more"], 0), ([], subprocess.CREATE_NEW_PROCESS_GROUP), ([], subprocess.DETACHED_PROCESS)):
    print("pid", subprocess.Popen([sys.executable, "child.py", *a], creationflags=flags).pid, flush=True)
i = 0
while True:
    i += 1; lf(step=i, loss=1/i); time.sleep(0.3)
`);

try {
  await open();
  const p = await invoke("save_project", { input: { name: "Background runs", path: root.replace(/\\/g, "/"), runCommand: "python long.py", defaultBackend: "local" } });
  const start = async (input) => {
    const { id } = await invoke("launch_run", { input: { projectId: p.id, ...input } });
    started.push(id);
    return id;
  };
  const launch = (script) => start({ backend: "local", command: `python ${script}`, gpu: false });
  const live = (id, n = 3) => until("some steps", async () => { const r = await run(id); if (over(r)) throw new Error(`ended early: ${r.status} ${await tail(id)}`); return r.metrics.step >= n && r; });

  await check("a run that logs 500 to 900 and then 0 to 400 is reported as restarted", async () => {
    const r = await ended(await launch("restart.py"));
    const f = r.facts;
    assert(r.status === "succeeded", `${r.status} ${await tail(r.id)}`);
    assert(f?.resets?.length === 1 && f.resets[0].from === 900 && f.resets[0].to === 0, JSON.stringify(f));
    assert(f.firstStep === 500 && f.lastStep === 400 && f.maxStep === 900, JSON.stringify(f));
    assert(Math.abs(r.metrics.loss - 1.6) < 1e-9, `the last value is kept: ${r.metrics.loss}`);
    const m = (await invoke("get_run_metrics", { id: r.id })).filter((x) => x.key === "loss").map((x) => x.step);
    assert(m.join() === "500,600,700,800,900,0,100,200,300,400", m.join());
    return f.health.text;
  });
  await check("one invalid value shows where it was and that it recovered", async () => {
    const r = await ended(await launch("nan.py"));
    const v = r.facts?.invalid?.[0];
    assert(r.status === "succeeded" && v?.step === 400 && v.recoveredAt === 500, `${r.status} ${JSON.stringify(r.facts)}`);
    return r.facts.health.text;
  });
  await check("Stop lets the script save its file", async () => {
    const id = await launch("saves.py");
    await live(id);
    const r = await invoke("cancel_run", { id });
    assert(r.status === "running" && typeof r.handle.stoppingAt === "number", `${r.status} ${JSON.stringify(r.handle)}`);
    const e = await ended(id, 30);
    assert(e.status === "cancelled" && existsSync(join(root, "saved.txt")), `${e.status} ${await tail(id)}`);
    return e.note;
  });
  await check("a second Stop ends it at once", async () => {
    const id = await launch("stubborn.py");
    await live(id);
    await invoke("cancel_run", { id });
    await sleep(2000);
    assert(!over(await run(id)), "it should still have its time to save");
    const t0 = Date.now();
    const r = await invoke("cancel_run", { id });
    assert(r.status === "cancelled" && Date.now() - t0 < 10_000, `${r.status} after ${Date.now() - t0} ms`);
  });
  await check("Stop on a run that has just ended changes nothing", async () => {
    const id = await launch("restart.py");
    // As fast as the app allows, so that some requests meet the end itself.
    let r;
    for (;;) {
      r = await run(id);
      if (over(r)) break;
      if (r.metrics.step === 400) r = await invoke("cancel_run", { id });
    }
    r = await invoke("cancel_run", { id });
    assert(r.status === "succeeded" || r.status === "cancelled", r.status);
    const again = await launch("restart.py");
    await ended(again);
    r = await invoke("cancel_run", { id: again });
    assert(r.status === "succeeded" && r.handle.stoppingAt === undefined && !/Saving/.test(r.note ?? ""), `${r.status} ${r.note} ${JSON.stringify(r.handle)}`);
    assert(!existsSync(join(DATA_DIR, "runs", again, "cancel.request")), "it was asked to stop");
  });
  await check("Continue goes on from the checkpoint, as one line in the numbers", async () => {
    const id = await launch("ckpt.py");
    await live(id, 12);
    await invoke("cancel_run", { id });
    const a = await ended(id, 30);
    const at = a.facts.lastStep;
    assert(a.status === "cancelled" && at >= 12, `${a.status} at ${at}`);
    const info = await invoke("continue_info", { id });
    assert(info?.how === "checkpoint" && info.step === at, JSON.stringify(info));
    const next = await start({ continueFrom: id });
    const b = await ended(next, 60);
    assert(b.status === "succeeded" && b.command === a.command && b.handle.continues.from === id, `${b.status} ${await tail(next)}`);
    assert((await log(next)).includes(`loaded weights of step ${String(at).padStart(6, "0")}`), "it did not load the checkpoint");
    const all = [...(await steps(id)), ...(await steps(next))];
    assert(all.join() === range(1, 60).join(), `steps ${all.join()}`);
    assert(!b.facts.startedOver && !b.facts.resets.length && b.facts.firstStep === at + 1, JSON.stringify(b.facts));
    return `stopped at ${at}, went on at ${b.facts.firstStep}`;
  });
  await check("Continue of a script that begins again says so at its first step", async () => {
    const id = await launch("long.py");
    await live(id, 14);
    await invoke("cancel_run", { id });
    await ended(id, 30);
    const next = await start({ continueFrom: id });
    const b = await live(next, 1);
    assert(b.facts.startedOver && b.facts.firstStep === 1, JSON.stringify(b.facts));
    assert(/warning: This run was meant to go on from step/.test(await log(next)), await tail(next));
    await invoke("cancel_run", { id: next });
    await ended(next, 30);
    return b.facts.health.text;
  });
  await check("of two live runs only the one that is stopped ends", async () => {
    const [a, b] = [await launch("saves.py"), await launch("long.py")];
    await Promise.all([live(a), live(b)]);
    await invoke("cancel_run", { id: a });
    const e = await ended(a, 30);
    assert(e.status === "cancelled", e.status);
    const at = (await run(b)).metrics.step;
    await live(b, at + 4);
    const d = await ended(b, 60);
    assert(d.status === "succeeded" && (await steps(b)).join() === range(1, 60).join(), `${d.status} ${await tail(b)}`);
    assert(!(await log(b)).includes("asked the command to stop"), "the other run was asked too");
  });
  await check("150,000 lines at full speed arrive once each", async () => {
    const id = await launch("flood.py 1 150000 0");
    const e = await ended(id, 180);
    assert(e.status === "succeeded", `${e.status} ${await tail(id)}`);
    whole(id, 150000, "out ");
    whole(id, 1, "err ");
    const s = await steps(id);
    assert(s.length === 1500 && s.every((x, i) => x === i) && e.facts.points === 1500 && !e.facts.resets.length, `${s.length} points, facts ${JSON.stringify(e.facts)}`);
    return `${Math.round((e.endedAt - e.startedAt) / 1000)} s`;
  });
  await check("a crash in the middle of much output loses and doubles nothing", async () => {
    const id = await launch("flood.py 200 1000 0.1");
    for (const at of [200, 700, 1200]) {
      await live(id, at);
      await crash();
      await open();
    }
    const e = await ended(id, 180);
    assert(e.status === "succeeded", `${e.status} ${await tail(id)}`);
    whole(id, 200000, "out ");
    whole(id, 200, "err ");
    const s = await steps(id);
    assert(s.length === 2000 && s.every((x, i) => x === i) && e.facts.points === 2000 && !e.facts.resets.length, `${s.length} points, facts ${JSON.stringify(e.facts)}`);
  });
  await check("Stop ends every process the script started", async () => {
    await invoke("set_setting", { key: "compute.stopGrace", value: 5 });
    try {
      const id = await launch("parent.py");
      await live(id);
      const pids = await until("all children", async () => { const m = [...(await log(id)).matchAll(/^pid (\d+)/gm)].map((x) => Number(x[1])); return m.length === 6 && m; });
      assert(alive(pids).length === 6, `only ${alive(pids).length} of 6 are alive`);
      const t0 = Date.now();
      await invoke("cancel_run", { id });
      const e = await ended(id, 30);
      assert(e.status === "cancelled" && Date.now() - t0 < 15_000, `${e.status} after ${Date.now() - t0} ms`);
      const left = alive(pids);
      assert(!left.length, `still alive: ${left}`);
      return `${pids.length} processes in ${Math.round((Date.now() - t0) / 1000)} s`;
    } finally {
      await invoke("set_setting", { key: "compute.stopGrace", value: 60 });
    }
  });
  await check("a run stopped or deleted while it starts leaves no process", async () => {
    // Different moments of the start, from the first checks to the first line of the script.
    for (const wait of [0, 300, 900, 1500, 2200, 3000]) {
      const [a, b] = [await launch("stubborn.py"), await launch("stubborn.py")];
      await sleep(wait);
      await Promise.all([invoke("cancel_run", { id: a }), invoke("delete_run", { id: b })]);
      if (!over(await run(a))) await invoke("cancel_run", { id: a });
      const e = await ended(a, 30);
      assert(e.status === "cancelled", `${e.status} after ${wait} ms`);
      await until(`no process ${wait} ms after the launch`, () => !running("stubborn.py").length, 30);
      // The checks before a start, which may still be going on, write to its log.
      await until(`its folder to go (${wait} ms)`, () => !existsSync(join(DATA_DIR, "runs", b)), 45);
    }
  });
  await check("a live run can be deleted", async () => {
    const id = await launch("stubborn.py");
    await live(id);
    await invoke("delete_run", { id });
    assert(!existsSync(join(DATA_DIR, "runs", id)), "its folder is left behind");
  });
  await check("after a crash of the app the run is still live, with nothing missing", async () => {
    const id = await launch("long.py");
    await live(id, 5);
    await crash();
    await sleep(6000);
    await open();
    const r = await live(id, 15);
    assert(r.status === "running", r.status);
    const e = await ended(id, 60);
    assert(e.status === "succeeded" && (await log(id)).includes("all done"), `${e.status} ${await tail(id)}`);
    const pts = (await invoke("get_run_metrics", { id })).filter((x) => x.key === "loss");
    assert(pts.map((x) => x.step).join() === Array.from({ length: 60 }, (_, i) => i + 1).join(), `steps ${pts.map((x) => x.step).join()}`);
    const gaps = pts.slice(1).map((x, i) => x.t - pts[i].t);
    assert(Math.max(...gaps) < 3000, `a point has the time it was read, not printed: ${Math.max(...gaps)} ms`);
    assert(!e.facts?.resets?.length, "reconnecting is not a restart");
    return `${Math.round((e.endedAt - e.startedAt) / 1000)} s`;
  });
  await check("an unfinished YOLO turn and a run that ended do not start the agent at the next start", async () => {
    const chat = await invoke("save_chat", { input: { projectId: p.id, agent: "builtin", permissionMode: "yolo" } });
    const id = await start({ backend: "local", command: "python restart.py", gpu: false, chatId: chat.id });
    await crash();
    // As a crash in the middle of a turn leaves it.
    execFileSync("python", ["-c", "import sqlite3, sys; c = sqlite3.connect(sys.argv[1]); c.execute(\"INSERT INTO turn_log(id,chat_id,origin,status,started_at) VALUES('turn_' || ?1,?1,'user','running',1)\", (sys.argv[2],)); c.commit()", join(DATA_DIR, "labforge.db"), chat.id]);
    await open();
    await ended(id, 40);
    for (let i = 0; i < 20; i++) {
      const turns = await invoke("running_turns");
      assert(!turns.length, `a turn started by itself in ${turns}`);
      await sleep(500);
    }
    const s = (await invoke("chat_statuses")).find((c) => c.chatId === chat.id);
    const m = await invoke("get_messages", { chatId: chat.id });
    assert(s?.state === "paused" && !m.some((x) => x.role === "assistant"), `${JSON.stringify(s)}, ${m.length} messages`);
    return s.message;
  });
  await check("a run that ends while the app is closed keeps its own end time", async () => {
    const id = await launch("long.py");
    await live(id, 5);
    await close("Keep running and close");
    await sleep(32_000);
    await open();
    const e = await ended(id, 20);
    const s = (e.endedAt - e.startedAt) / 1000;
    assert(e.status === "succeeded" && s > 28 && s < 40, `${e.status}, ${s} s`);
    return `${Math.round(s)} s`;
  });
  await check("a run kept running through a close can be stopped after the next start", async () => {
    execFileSync("cmd", ["/c", "del", join(root, "saved.txt")], { stdio: "ignore" });
    const id = await launch("saves.py");
    await live(id, 5);
    await close("Keep running and close");
    await sleep(4000);
    assert(running("saves.py").length > 0, "it ended with the app");
    await open();
    const at = (await live(id, 15)).metrics.step;
    await live(id, at + 5);
    await invoke("cancel_run", { id });
    const e = await ended(id, 30);
    assert(e.status === "cancelled" && existsSync(join(root, "saved.txt")), `${e.status} ${await tail(id)}`);
    const s = await steps(id);
    assert(s.join() === range(1, s.length).join(), `steps ${s.join()}`);
    assert(!running("saves.py").length, "its process is left");
    return e.note;
  });
  await check("a crash while a run starts leaves nothing unseen", async () => {
    for (const wait of [400, 1200, 2000, 2800]) {
      const id = await launch("stubborn.py");
      await sleep(wait);
      const before = await run(id);
      await crash();
      await sleep(3000);
      await open();
      const r = await until("the run to settle", async () => { const r = await run(id); return (over(r) || (r.status === "running" && r.metrics.step > 3)) && r; }, 40);
      if (over(r)) {
        await until(`no process (crash after ${wait} ms, ${before.status})`, () => !running("stubborn.py").length, 30);
      } else {
        await invoke("cancel_run", { id });
        await invoke("cancel_run", { id });
        await ended(id, 30);
        assert(!running("stubborn.py").length, "its process is left");
      }
    }
  });
  await check("when everything dies, the run ends at its last sign of life", async () => {
    const id = await launch("long.py");
    const r = await live(id, 5);
    const died = Date.now();
    await crash();
    execFileSync("taskkill", ["/F", "/T", "/PID", String(r.handle.hostPid)], { stdio: "ignore" });
    await sleep(15_000);
    await open();
    const e = await ended(id, 20);
    assert(e.status === "cancelled", e.status);
    assert(Math.abs(e.endedAt - died) < 7000, `${Math.round((e.endedAt - died) / 1000)} s off`);
    return e.note;
  });
  await check("Stop and quit lets the run save, and the next start says how it ended", async () => {
    execFileSync("cmd", ["/c", "del", join(root, "saved.txt")], { stdio: "ignore" });
    const id = await launch("saves.py");
    await live(id);
    await close("Stop and quit");
    await sleep(5000);
    assert(existsSync(join(root, "saved.txt")), "the script did not save");
    await open();
    const e = await ended(id, 20);
    assert(e.status === "cancelled" && /closed Labmoss/.test(e.note ?? ""), `${e.status} ${e.note}`);
    return e.note;
  });
} finally {
  for (const id of started) {
    const dir = join(DATA_DIR, "runs", id);
    if (existsSync(dir)) writeFileSync(join(dir, "kill.request"), "{}");
  }
  if (app && app.exitCode === null) execFileSync("taskkill", ["/F", "/PID", String(app.pid)], { stdio: "ignore" });
}
if (!failed) {
  await sleep(2000);
  try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }); } catch { /* the browser part of the app may still hold a file */ }
}
console.log(failed ? `\n${failed} failed. Project folder: ${root}` : "\nAll passed.");
process.exit(failed ? 1 : 0);
