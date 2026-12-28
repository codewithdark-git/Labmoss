// End-to-end tests against a running Labmoss dev app.
//
// Drives the app through its own Tauri commands over the WebView2 debug port, so every
// Kaggle and Hugging Face call uses the credentials the app stored in Windows Credential
// Manager (Settings → Kaggle / Hugging Face). This script never reads or passes a key.
//
// Start the app with the debug port open:
//   $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS="--remote-debugging-port=9333"; npm run tauri dev
// (If the installed Labmoss is open too, also set WEBVIEW2_USER_DATA_FOLDER to an empty folder.)
// Then:
//   node e2e/run.mjs                      # all suites
//   node e2e/run.mjs --only local,kaggle  # some suites: creds, quota, files, papers, local, runs, resume, steer, context, sweep, batch, autoresearch, agent, data, subagents, kaggle, queue, kstop, kforget, fixes, kresume, kauto, hf
//   node e2e/run.mjs --hf-repo you/labmoss-e2e   # also push a run to this private Hub repo
//   node e2e/run.mjs --hf-private you/name        # also download this private Hub dataset of yours
//   node e2e/run.mjs --cli pi             # also run a sub-agent on this installed agent CLI
//   node e2e/run.mjs --keep               # keep the test projects (default: delete them when all pass)
//
// Kaggle suites create private notebooks lf-run-<id> and, for the large project, a private
// dataset lf-code-<project id> in the configured account. They are not deleted.
// The agent suite runs real chat turns with the app's default LLM provider and model.
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const PORT = opt("--port") ?? process.env.E2E_PORT ?? "9333";
const ONLY = (opt("--only") ?? "creds,quota,files,papers,local,runs,resume,steer,context,sweep,batch,agent,data,recover,subagents,kaggle,queue,kstop,hf").split(",");
const TURN_TIMEOUT_MS = Number(opt("--turn-timeout-min") ?? 8) * 60_000;
const HF_REPO = opt("--hf-repo");
const HF_PRIVATE = opt("--hf-private");
const CLI = opt("--cli");
const RUN_TIMEOUT_MS = Number(opt("--timeout-min") ?? 30) * 60_000;
// A test build with its own identifier keeps its data apart from the installed app: --data-dir names that folder.
const DATA_DIR = opt("--data-dir") ?? join(process.env.APPDATA ?? "", "dev.labforge.app");

// ---------- CDP / invoke ----------

const pages = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json().catch(() => null);
const page = pages?.find((p) => p.type === "page");
if (!page) {
  console.error(`No Labmoss window on debug port ${PORT}. Start the dev app with --remote-debugging-port=${PORT}.`);
  process.exit(2);
}
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r, j) => {
  ws.addEventListener("open", r);
  ws.addEventListener("error", j);
});
ws.addEventListener("close", () => {
  console.error("FAIL  lost the connection to the app (did it restart, or the PC sleep?). The suites after this point did not run.");
  process.exit(1);
});
let seq = 0;
function cdp(method, params = {}) {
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
/** Call a Tauri command in the app; throws the command's error string. */
async function invoke(cmd, payload = {}) {
  const expr = `window.__TAURI_INTERNALS__.invoke(${JSON.stringify(cmd)}, ${JSON.stringify(payload)})
    .then(v => ({ ok: true, v }), e => ({ ok: false, e: String(e) }))`;
  const r = await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
  const { ok, v, e } = r.result.value;
  if (!ok) throw new Error(e);
  return v;
}

// ---------- reporting ----------

const results = [];
function record(suite, name, ok, detail = "") {
  results.push({ suite, name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  [${suite}] ${name}${detail ? ` — ${detail}` : ""}`);
}
async function check(suite, name, fn) {
  try {
    const detail = await fn();
    record(suite, name, true, typeof detail === "string" ? detail : "");
    return true;
  } catch (e) {
    record(suite, name, false, String(e.message ?? e).split("\n").slice(0, 6).join(" | "));
    return false;
  }
}
const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};

// ---------- fixtures ----------

const stamp = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
const root = join(tmpdir(), `labmoss-e2e-${stamp}`);
const CHECK_PY = `import hashlib, json, os
names = sorted(os.listdir("."))
print("files:", names)
if os.path.exists("ref.bin"):
    print("ref.bin sha256:", hashlib.sha256(open("ref.bin", "rb").read()).hexdigest())
print("::lf::", json.dumps({"step": 1, "loss": 0.5}))
print("::lf::", json.dumps({"step": 2, "loss": 0.25}))
`;
/** A project folder; `bigBytes` adds an incompressible ref.bin of that size. Returns its sha256. */
function makeProject(name, bigBytes = 0) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "check.py"), CHECK_PY);
  if (!bigBytes) return { dir, sha: null };
  const data = randomBytes(bigBytes);
  writeFileSync(join(dir, "ref.bin"), data);
  return { dir, sha: createHash("sha256").update(data).digest("hex") };
}
const created = [];
async function newProject(name, dir, backend) {
  const p = await invoke("save_project", {
    input: { name: `E2E ${name} ${stamp}`, path: dir.replace(/\\/g, "/"), runCommand: "python check.py", defaultBackend: backend },
  });
  created.push(p.id);
  return p;
}
async function launch(projectId, backend) {
  return invoke("launch_run", { input: { projectId, backend, command: "python check.py", gpu: false } });
}
async function runLog(id) {
  return (await invoke("get_run_log", { id, offset: 0 })).text;
}
const TERMINAL = ["succeeded", "failed", "cancelled", "lost", "error", "diverged"];
async function waitRun(id) {
  const t0 = Date.now();
  for (;;) {
    const r = await invoke("get_run", { id });
    if (TERMINAL.includes(r.status)) return r;
    if (Date.now() - t0 > RUN_TIMEOUT_MS) throw new Error(`run ${id} still ${r.status} after ${RUN_TIMEOUT_MS / 60000} min`);
    await new Promise((s) => setTimeout(s, 15_000));
  }
}
/** Common checks for a finished run of check.py. */
async function expectSuccess(id, { sha } = {}) {
  const r = await waitRun(id);
  const log = await runLog(id);
  assert(r.status === "succeeded", `status ${r.status}: ${r.note ?? ""}\n${log.split("\n").slice(-8).join("\n")}`);
  assert(log.includes("files:") && log.includes("check.py"), "the script's output is missing from the log");
  if (sha) assert(log.includes(`ref.bin sha256: ${sha}`), "ref.bin arrived with a different sha256");
  const metrics = await invoke("get_run_metrics", { id });
  assert(metrics.some((m) => m.key === "loss" || m.name === "loss" || "loss" in m), "no loss metric recorded");
  return { run: r, log };
}

/** A minimal PDF with one line of Helvetica text per page (offsets computed, so parsers accept it). */
function tinyPdf(texts) {
  const objs = ["<< /Type /Catalog /Pages 2 0 R >>"];
  objs.push(`<< /Type /Pages /Kids [${texts.map((_, i) => `${4 + i * 2} 0 R`).join(" ")}] /Count ${texts.length} >>`);
  objs.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  texts.forEach((t, i) => {
    const content = `BT /F1 12 Tf 72 720 Td (${t}) Tj ET`;
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`);
    objs.push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  });
  let out = "%PDF-1.4\n";
  const offs = [];
  objs.forEach((o, i) => { offs.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const o of offs) out += `${String(o).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

// ---------- chat turns (agent suite) ----------

async function newChat(projectId, permissionMode, title) {
  return invoke("save_chat", { input: { projectId, agent: "builtin", title, permissionMode } });
}
/** Send a message and wait for the turn to end; returns the turn's assistant parts. `approve` lists tools to allow. */
async function turn(chatId, text, approve = []) {
  const before = (await invoke("get_messages", { chatId })).length;
  await invoke("send_message", { chatId, text });
  const t0 = Date.now();
  for (;;) {
    await new Promise((s) => setTimeout(s, 3000));
    const st = (await invoke("chat_statuses")).find((x) => x.chatId === chatId);
    const msgs = await invoke("get_messages", { chatId });
    if (st?.state === "waiting_approval") await approvePending(chatId, msgs, approve);
    const done = !st || st.state === "idle" || st.state === "error" || st.state === "waiting_run";
    if (done && msgs.length > before + 1 && Date.now() - t0 > 4000) {
      const parts = msgs.slice(before).filter((m) => m.role === "assistant").flatMap((m) => m.parts);
      if (st?.state === "error") throw new Error(`turn error: ${st.message}`);
      return parts;
    }
    if (Date.now() - t0 > TURN_TIMEOUT_MS) throw new Error(`turn still ${st?.state} after ${TURN_TIMEOUT_MS / 60000} min`);
  }
}
async function approvePending(chatId, msgs, approve) {
  const p = msgs.flatMap((m) => m.parts).find((x) => x.type === "tool" && x.status === "pending_approval");
  if (!p) return;
  // "run_shell:python train.py" allows that one command only.
  const ok = approve.includes(p.name) || approve.includes(`${p.name}:${(JSON.parse(p.input || "{}").command ?? "").trim()}`);
  if (!ok) throw new Error(`the turn is waiting for an approval: ${p.name} ${p.input}`);
  await invoke("approve_tool", { chatId, callId: p.id, approved: true });
}
const toolCalls = (parts, name) => parts.filter((p) => p.type === "tool" && p.name === name);
const answerText = (parts) => parts.filter((p) => p.type === "text").map((p) => p.text).join("\n");

// ---------- suites ----------

console.log(`Labmoss E2E ${stamp} — fixtures in ${root}\n`);
let kaggleReady = false;

if (ONLY.includes("creds")) {
  await check("creds", "Kaggle token stored and CLI found", async () => {
    const s = await invoke("kaggle_status");
    assert(s.configured, "no Kaggle token saved in Settings → Kaggle");
    assert(s.cliInstalled, "Kaggle CLI not found");
    kaggleReady = true;
    return `user ${s.username}, CLI ${s.cliVersion ?? "?"}`;
  });
  await check("creds", "Hugging Face token stored", async () => {
    const s = await invoke("hf_status");
    assert(s.configured, "no Hugging Face token saved");
    return `user ${s.user}`;
  });
} else {
  kaggleReady = (await invoke("kaggle_status").catch(() => ({}))).configured === true;
}

if (ONLY.includes("quota") && kaggleReady) {
  await check("quota", "Kaggle GPU quota reads with the stored token", async () => {
    const q = await invoke("refresh_kaggle_quota");
    assert(q.source !== "unavailable", `quota unavailable: ${JSON.stringify(q)}`);
    return `source ${q.source}, used ${q.usedS ?? "?"} s of ${q.totalS ?? "?"} s`;
  });
}

let localRunId = null;
if (ONLY.includes("local")) {
  const { dir } = makeProject("local");
  const p = await newProject("local", dir, "local");
  await check("local", "local run succeeds with metrics, in the project folder", async () => {
    const r = await launch(p.id, "local");
    await expectSuccess(r.id);
    assert(!existsSync(join(DATA_DIR, "runs", r.id, "snapshot.zip")), "a plain run should not copy the code");
    localRunId = r.id;
  });
}

// A stopped training continues at its step: 2000 steps stopped near 1000 train the rest only.
if (ONLY.includes("resume")) {
  const { dir } = makeProject("resume");
  const script = (start) => `import glob, json, os, time
out, total = os.environ["LF_OUT"], 2000
start, trained = 0, 0
ckpt = ${start}
if ckpt:
    state = json.load(open(ckpt))
    trained = state["trained"]
    if os.environ.get("LF_RESUME_FROM"):
        start = int(os.environ["LF_START_STEP"])
for step in range(start + 1, total + 1):
    trained += 1
    time.sleep(0.004)
    if step % 10 == 0:
        print("::lf::", json.dumps({"step": step, "of": total, "loss": 1 / step}), flush=True)
    if step % 100 == 0:
        json.dump({"trained": trained}, open(os.path.join(out, f"step_{step}.pt"), "w"))
print("steps trained in all:", trained, flush=True)
`;
  const good = script('os.environ.get("LF_RESUME_FROM")');
  // Finds its own checkpoint and never looks at the step: the bug from 0.5.1.
  const bad = script('(sorted(glob.glob("last/*.pt")) or [None])[-1]').replace(/    if os\.environ[^\n]*\n[^\n]*\n/, "");
  const p = await newProject("resume", dir, "local");
  const go = (extra = {}) => invoke("launch_run", { input: { projectId: p.id, backend: "local", command: "python train.py", gpu: false, ...extra } });
  /** Start train.py and stop it after `at` steps; returns the stopped run. */
  const stopAt = async (at, extra) => {
    const r = await go(extra);
    for (let i = 0; i < 300; i++) {
      await new Promise((s) => setTimeout(s, 200));
      if (((await invoke("run_progress", { id: r.id })).step ?? 0) >= at) break;
    }
    await invoke("cancel_run", { id: r.id });
    return waitRun(r.id);
  };
  await check("resume", "a script that ignores the step is refused before it runs", async () => {
    writeFileSync(join(dir, "train.py"), bad);
    const r = await stopAt(300);
    const err = await go({ resumeFrom: r.id }).then(() => "", (e) => String(e.message));
    assert(/count its steps from 0/.test(err), `not refused: ${err}`);
  });
  await check("resume", "a run stopped near step 1000 of 2000 trains only the rest", async () => {
    writeFileSync(join(dir, "train.py"), good);
    const r = await stopAt(1000);
    const c = await invoke("run_checkpoint", { id: r.id });
    assert(c && c.step >= 900 && c.step < 2000, `checkpoint: ${JSON.stringify(c)}`);
    const next = await waitRun((await go({ resumeFrom: r.id })).id);
    const log = await runLog(next.id);
    assert(next.status === "succeeded", `status ${next.status}\n${log.slice(-600)}`);
    assert(log.includes("steps trained in all: 2000"), `wrong number of steps:\n${log.slice(-300)}`);
    const steps = (await invoke("get_run_metrics", { id: next.id })).map((m) => m.step);
    assert(Math.min(...steps) === c.step + 10, `first step ${Math.min(...steps)}, checkpoint ${c.step}`);
    return `resumed at ${c.step}, ran ${2000 - c.step} more, 2000 in all`;
  });
  await check("resume", "a resumed run that starts over is reported at its first step", async () => {
    writeFileSync(join(dir, "train.py"), good);
    const r = await stopAt(1000);
    writeFileSync(join(dir, "train.py"), good.replace('start = int(os.environ["LF_START_STEP"])', "start = 0"));
    const again = await stopAt(50, { resumeFrom: r.id });
    assert((await runLog(again.id)).includes("counts from step 10 again"), "no warning in the log");
  });
}

// Shells, live progress and failure explanations on this PC: no network, no model.
// Watching, asking about and steering work while it goes on.
if (ONLY.includes("steer")) {
  const { dir } = makeProject("steer");
  writeFileSync(join(dir, "train.py"), `import json, time
lr = 3e-1
for step in range(1, 1201):
    loss = 2.0 - step / 100 if step <= 100 else 1.0 + (step - 100) / 40
    print("::lf::", json.dumps({"step": step * 10, "of": 12000, "train_loss": loss}), flush=True)
    time.sleep(0.004 if step < 400 else 0.5)
`);
  const p = await newProject("steer", dir, "local");
  const r = await invoke("launch_run", { input: { projectId: p.id, backend: "local", command: "python train.py", gpu: false } });
  await check("steer", "a climbing loss is reported while the run goes on", async () => {
    let found = [];
    for (let i = 0; i < 40 && !found.length; i++) {
      await new Promise((s) => setTimeout(s, 1500));
      found = (await invoke("run_health", { id: r.id })).filter((f) => f.kind === "diverging");
    }
    assert(found.length, "not reported within a minute");
    assert(!TERMINAL.includes((await invoke("get_run", { id: r.id })).status), "the run had already ended");
    return found[0].detail;
  });
  await check("steer", "the side chat answers from the run's own numbers and leaves it running", async () => {
    const runs = (await invoke("list_runs", { projectId: p.id })).length;
    const a = await invoke("ask_run", { runId: r.id, askId: `e2e_${stamp}`, question: "Is the loss getting better, and which learning rate does the script use?", history: [], analyze: false });
    assert(/0\.3|3e-0?1/i.test(a), `the learning rate is missing: ${a.slice(0, 300)}`);
    assert(/climb|increas|ris|worse|diverg|going up|not (getting )?better/i.test(a), `does not see the climb: ${a.slice(0, 300)}`);
    assert((await invoke("list_runs", { projectId: p.id })).length === runs, "the side chat started a run");
    assert(!TERMINAL.includes((await invoke("get_run", { id: r.id })).status), "the run ended");
    return a.replace(/\s+/g, " ").slice(0, 120);
  });
  await invoke("cancel_run", { id: r.id }).catch(() => {});

  let edited = null;
  await check("steer", "a message written during a turn is read in that turn", async () => {
    writeFileSync(join(dir, "notes.txt"), "alpha\n");
    const c = await newChat(p.id, "auto", "E2E steer");
    const work = turn(c.id, "Do these one after the other, one tool call per step: list the files, read check.py, read train.py, read notes.txt, then change alpha to beta in notes.txt with edit_file, then create broken.py with write_file containing exactly: def f(: . Then say DONE.");
    let id = null;
    for (let i = 0; i < 100 && !id; i++) {
      await new Promise((s) => setTimeout(s, 300));
      const msgs = await invoke("get_messages", { chatId: c.id });
      if (msgs.some((m) => m.parts.some((x) => x.type === "tool"))) id = await invoke("say", { chatId: c.id, text: "Also end your final answer with the word PINEAPPLE." });
    }
    const parts = await work;
    assert(id, "the turn ended before anything could be said");
    const at = parts.findIndex((x) => x.type === "said" && x.id === id);
    assert(at >= 0, "the message is not in the answer");
    assert(/PINEAPPLE/i.test(answerText(parts.slice(at))), `not followed: ${answerText(parts).slice(-200)}`);
    edited = { chatId: c.id, parts };
  });
  await check("steer", "a syntax error in a written file is reported to the agent", async () => {
    assert(edited, "needs the turn before");
    const w = toolCalls(edited.parts, "write_file").find((t) => (t.input ?? "").includes("broken.py"));
    assert(w, "write_file was not called");
    assert(/syntax/i.test(w.output ?? ""), `no syntax error in: ${w.output}`);
  });
  await check("steer", "undoing an answer puts its files back", async () => {
    assert(edited, "needs the turn before");
    assert(readFileSync(join(dir, "notes.txt"), "utf8").includes("beta"), "notes.txt was not edited");
    const msg = (await invoke("get_messages", { chatId: edited.chatId })).filter((m) => m.role === "assistant").at(-1);
    const files = await invoke("undo_files", { messageId: msg.id });
    assert(files.length >= 1 && files.every((f) => !f.changedSince), JSON.stringify(files));
    await invoke("undo_answer", { chatId: edited.chatId, messageId: msg.id });
    assert(readFileSync(join(dir, "notes.txt"), "utf8") === "alpha\n", "notes.txt is not back");
    assert(!existsSync(join(dir, "broken.py")), "broken.py is still there");
  });
  await check("steer", "the context window in use is known", async () => {
    const u = await invoke("chat_context", { chatId: edited.chatId });
    assert(u && u.used > 500 && u.window > u.used, JSON.stringify(u));
    return `${u.used} of ${u.window} tokens (${u.model})`;
  });
  await check("steer", "a download shows how much is done", async () => {
    const key = "hf:cornell-movie-review-data/rotten_tomatoes";
    const had = (await invoke("list_datasets", { projectId: p.id })).length;
    await cdp("Runtime.evaluate", { expression: `window.__e2eT = []; window.__TAURI_INTERNALS__.invoke("plugin:event|listen", { event: "transfer://update", target: { kind: "Any" }, handler: window.__TAURI_INTERNALS__.transformCallback((e) => window.__e2eT.push(e.payload)) })`, awaitPromise: true });
    const c = await newChat(p.id, "auto", "E2E download");
    const parts = await turn(c.id, `Call get_dataset once for ${key} and tell me the path. Do nothing else.`, ["get_dataset"]);
    const got = toolCalls(parts, "get_dataset").find((t) => t.status === "done");
    assert(got, "get_dataset did not succeed");
    const seen = (await cdp("Runtime.evaluate", { expression: "window.__e2eT", returnByValue: true })).result.value;
    if (!seen.length && /already/i.test(got.output ?? "")) return "it was on this PC already, nothing to download";
    assert(seen.length, "no progress was sent");
    const last = seen.at(-1);
    assert(last.done > 0, JSON.stringify(last));
    return `${seen.length} updates, ${last.done} of ${last.total ?? "?"} bytes, ${had} datasets before`;
  });
}

if (ONLY.includes("runs")) {
  const { dir } = makeProject("runs");
  writeFileSync(join(dir, "slow.py"), `import json, time
for i in range(1, 11):
    print("::lf::", json.dumps({"step": i, "of": 10, "loss": 1 / i}), flush=True)
    print("working on", i, flush=True)
    time.sleep(1.5)
`);
  writeFileSync(join(dir, "nopkg.py"), "import lf_package_that_does_not_exist\n");
  const p = await newProject("runs", dir, "local");
  const go = (command, extra = {}) => invoke("launch_run", { input: { projectId: p.id, backend: "local", command, gpu: false, ...extra } });
  await check("runs", "every line of a multi-line command runs", async () => {
    const r = await waitRun((await go('echo first\npython -c "print(\'second\')"\necho third')).id);
    const log = await runLog(r.id);
    assert(r.status === "succeeded", `status ${r.status}\n${log}`);
    for (const w of ["first", "second", "third"]) assert(log.includes(w), `"${w}" is missing from the log:\n${log}`);
  });
  await check("runs", "a PowerShell command runs", async () => {
    const r = await waitRun((await go("Get-ChildItem -Name | ForEach-Object { \"item:$_\" }")).id);
    const log = await runLog(r.id);
    assert(r.status === "succeeded" && log.includes("item:slow.py"), `status ${r.status}\n${log}`);
  });
  await check("runs", "progress shows the step, the total and the time left", async () => {
    const r = await go("python slow.py");
    let seen = null;
    for (let i = 0; i < 40 && !seen; i++) {
      await new Promise((s) => setTimeout(s, 700));
      const x = await invoke("run_progress", { id: r.id });
      if (x.stage === "running" && x.step >= 2) seen = x;
      if (x.stage === "done") break;
    }
    assert(seen, "never saw a running step");
    assert(seen.total === 10 && seen.leftMs > 0 && seen.tail.length, JSON.stringify(seen));
    const end = await waitRun(r.id);
    assert(end.status === "succeeded", end.status);
    return `step ${seen.step} of ${seen.total}, ${Math.round(seen.leftMs / 1000)} s left`;
  });
  await check("runs", "a failed run is explained", async () => {
    const r = await waitRun((await go("python nopkg.py")).id);
    assert(r.status === "failed", r.status);
    const f = await invoke("run_failure", { id: r.id });
    assert(f?.kind === "missing_package" && f.title.includes("lf_package_that_does_not_exist"), JSON.stringify(f));
    return f.title;
  });
}

// Datasets through the agent: the Hub, Kaggle, and optionally a private Hub dataset.
if (ONLY.includes("data")) {
  const { dir } = makeProject("data");
  const p = await newProject("data", dir, "local");
  const want = ["hf:scikit-learn/iris", ...(kaggleReady ? ["kaggle:uciml/iris"] : []), ...(HF_PRIVATE ? [`hf:${HF_PRIVATE}`] : [])];
  for (const key of want) {
    await check("data", `the agent downloads ${key}`, async () => {
      const c = await newChat(p.id, "auto", `E2E ${key}`);
      const parts = await turn(c.id, `Call get_dataset for ${key} and tell me the path. Do nothing else.`);
      const t = toolCalls(parts, "get_dataset").at(-1);
      assert(t?.status === "done", `get_dataset: ${t?.status} ${(t?.output ?? answerText(parts)).slice(0, 300)}`);
      const d = (await invoke("list_datasets", { projectId: p.id })).find((x) => x.key === key);
      assert(d?.present && d.files > 0 && existsSync(d.path), `not on disk: ${JSON.stringify(d)}`);
      return `${d.files} files, ${d.bytes} bytes`;
    });
  }
  await check("data", "find_dataset searches the Hub and Kaggle", async () => {
    const c = await newChat(p.id, "auto", "E2E find");
    const parts = await turn(c.id, 'Call find_dataset with query "iris flowers" once and list what it returned. Do nothing else.');
    const t = toolCalls(parts, "find_dataset").at(-1);
    assert(t?.status === "done", `find_dataset: ${t?.status} ${t?.output ?? ""}`);
    assert(/hf:/.test(t.output) && (!kaggleReady || /kaggle:/.test(t.output)), t.output.slice(0, 400));
  });
}

// A run that fails and that the agent must repair by itself, across the notice turn.
if (ONLY.includes("recover")) {
  const { dir } = makeProject("recover");
  mkdirSync(join(dir, "data"), { recursive: true });
  writeFileSync(join(dir, "data", "train.csv"), "x,y\n1,2\n2,4\n3,6\n");
  writeFileSync(join(dir, "train.py"), `import csv, json
rows = list(csv.DictReader(open("data/training.csv")))
slope = sum(float(r["y"]) for r in rows) / sum(float(r["x"]) for r in rows)
print("::lf::", json.dumps({"step": 1, "slope": slope}))
`);
  const p = await newProject("recover", dir, "local");
  await check("recover", "the agent explains a failed run, fixes the cause and reruns", async () => {
    const APPROVE = ["launch_run", "run_shell:python train.py"];
    const c = await newChat(p.id, "auto", "E2E recover");
    await turn(c.id, 'Launch "python train.py" with launch_run exactly as it is and wait for it. If it fails, fix it and run it again until it works.', APPROVE);
    const t0 = Date.now();
    for (;;) {
      await new Promise((s) => setTimeout(s, 4000));
      const runs = (await invoke("list_runs", { projectId: p.id })).filter((r) => r.chatId === c.id);
      const msgs = await invoke("get_messages", { chatId: c.id });
      const st = (await invoke("chat_statuses")).find((x) => x.chatId === c.id);
      if (st?.state === "waiting_approval") await approvePending(c.id, msgs, APPROVE);
      const ok = runs.find((r) => r.status === "succeeded");
      if (ok) {
        assert(runs.some((r) => r.status === "failed"), "the first run should have failed");
        return `${runs.length} runs, slope ${ok.metrics.slope}`;
      }
      if (Date.now() - t0 > TURN_TIMEOUT_MS) {
        throw new Error(`no successful run: ${runs.map((r) => r.status).join(", ")}; chat ${st?.state ?? "idle"}; ${answerText(msgs.flatMap((m) => m.parts)).slice(-300)}`);
      }
    }
  });
}

if (ONLY.includes("kaggle") && kaggleReady) {
  // Small project: the code is embedded in the notebook.
  const small = makeProject("kaggle-small");
  const ps = await newProject("kaggle small", small.dir, "kaggle");
  // Large project (over Kaggle's 1 MB notebook limit) in a brand-new project, so its code
  // dataset does not exist yet: the path that hit 400 (#1) and then 403 (#3).
  const big = makeProject("kaggle-large", 1200 * 1024);
  const pb = await newProject("kaggle large", big.dir, "kaggle");

  const launches = [];
  await check("kaggle", "small project pushes with embedded code", async () => {
    const r = await launch(ps.id, "kaggle");
    const log = await runLog(r.id);
    assert(!log.includes("private dataset"), "a small project should not use a dataset");
    launches.push({ name: "small project runs on Kaggle", id: r.id, sha: null });
  });
  await check("kaggle", "large new project creates its code dataset and pushes", async () => {
    const r = await launch(pb.id, "kaggle");
    // It may wait for the small run to leave Kaggle's queue first.
    let log = "";
    for (let i = 0; i < 180 && !/code dataset ready|launch failed/.test(log); i++) {
      if (i) await new Promise((s) => setTimeout(s, 5000));
      log = await runLog(r.id);
    }
    assert(/code dataset ready/.test(log), `no dataset upload in the log:\n${log}`);
    launches.push({ name: "large project runs on Kaggle (new dataset)", id: r.id, sha: big.sha });
    return (log.match(/code dataset ready[^\n]*/) ?? [""])[0];
  });
  await check("kaggle", "second run of the large project adds a dataset version", async () => {
    const r = await launch(pb.id, "kaggle");
    const log = await runLog(r.id);
    const v = log.match(/code dataset ready \(version (\d+)\)/);
    assert(!v || Number(v[1]) >= 2, `expected version 2 or later, got ${v?.[1]}`);
    launches.push({ name: "large project runs on Kaggle (new version)", id: r.id, sha: big.sha });
    return v ? `version ${v[1]}` : "";
  });
  await check("kaggle", "a Kaggle dataset is attached to the run", async () => {
    const r = await invoke("launch_run", { input: {
      projectId: ps.id, backend: "kaggle", gpu: false, datasets: ["kaggle:uciml/iris"],
      command: "python check.py && find /kaggle/input -name '*.csv'",
    } });
    launches.push({ name: "the attached dataset is under /kaggle/input", id: r.id, sha: null, has: ".csv" });
  });
  // Kaggle runs queue and take minutes: wait for all of them together.
  await Promise.all(launches.map((l) => check("kaggle", l.name, async () => {
    const { run, log } = await expectSuccess(l.id, { sha: l.sha });
    if (l.has) assert(log.includes("/kaggle/input/") && log.includes(l.has), `no ${l.has} under /kaggle/input:\n${log.slice(-600)}`);
    const t = run.handle?.timing ?? {};
    assert(typeof t.pushedAt === "number", "no queue timing recorded");
    assert(typeof t.queueMs === "number", `no queue time (timing ${JSON.stringify(t)})`);
    return `${l.id}, queued ${Math.round(t.queueMs / 1000)}s, ${t.pollFailures ?? 0} failed checks`;
  })));
}

// Files, uploads, PDFs and the project map: no network.
let filesProject = null;
const PDF_P2 = "Ablation shows routing entropy 0.42";
if (ONLY.includes("files") || ONLY.includes("agent") || ONLY.includes("papers")) {
  const fx = makeProject("files");
  writeFileSync(join(fx.dir, "README.md"), "# E2E files project\nChecks uploads, PDFs and the project map.\n");
  const outside = join(root, "outside");
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "paper.pdf"), tinyPdf(["Sparse experts route tokens", PDF_P2]));
  writeFileSync(join(outside, "table.csv"), "a,b\n1,2\n");
  filesProject = await newProject("files", fx.dir, "local");
}
if (ONLY.includes("files")) {
  const pid = filesProject.id;
  await check("files", "import copies outside files into inputs/", async () => {
    const added = await invoke("import_files", { projectId: pid, paths: [join(root, "outside", "paper.pdf"), join(root, "outside", "table.csv")] });
    assert(added.includes("inputs/paper.pdf") && added.includes("inputs/table.csv"), `got ${JSON.stringify(added)}`);
    assert(existsSync(join(root, "files", "inputs", "paper.pdf")), "paper.pdf is not in inputs/");
    const again = await invoke("import_files", { projectId: pid, paths: [join(root, "outside", "table.csv")] });
    assert(again[0] === "inputs/table (2).csv", `a second copy should get a free name, got ${again[0]}`);
    return added.join(", ");
  });
  await check("files", "a pasted attachment is saved into inputs/", async () => {
    const rel = await invoke("save_attachment", { projectId: pid, name: "note.txt", data: Buffer.from("pasted text").toString("base64") });
    assert(rel === "inputs/note.txt", `got ${rel}`);
    assert(readFileSync(join(root, "files", "inputs", "note.txt"), "utf8") === "pasted text", "content differs");
  });
  await check("files", "paths outside the project are refused", async () => {
    let err = "";
    try { await invoke("read_project_file", { projectId: pid, path: "../outside/table.csv" }); } catch (e) { err = String(e.message); }
    assert(err, "reading ../outside/table.csv should fail");
  });
  await check("files", "viewer previews text and PDF files", async () => {
    const pdf = await invoke("read_project_file", { projectId: pid, path: "inputs/paper.pdf" });
    assert(pdf.kind === "pdf" && pdf.data, `pdf preview kind ${pdf.kind}`);
    const md = await invoke("read_project_file", { projectId: pid, path: "README.md" });
    assert(md.kind === "text" && md.text.includes("E2E files project"), `text preview kind ${md.kind}`);
    const found = await invoke("find_files", { projectId: pid, query: "paper" });
    assert(found.some((f) => f.path === "inputs/paper.pdf"), "find_files missed inputs/paper.pdf");
  });
  await check("files", "project map lists the tree, README and the PDF's first lines", async () => {
    const m = await invoke("project_context", { projectId: pid });
    assert(m.readme === "README.md", `readme ${m.readme}`);
    assert(m.pdfs.includes("inputs/paper.pdf"), `pdfs ${JSON.stringify(m.pdfs)}`);
    assert(m.text.includes("inputs/paper.pdf (2 pages): Sparse experts route tokens"), "the PDF line is missing its page count or text");
    assert(m.text.includes("check.py"), "the tree is missing check.py");
    return `${m.files} files, ${m.text.length} chars`;
  });
}

if (ONLY.includes("papers")) {
  const pid = filesProject.id;
  await check("papers", "save, dedupe, list and delete project papers", async () => {
    const paper = { title: "Attention Is All You Need", authors: ["Ashish Vaswani"], year: "2017", source: "arxiv", url: "https://arxiv.org/abs/1706.03762" };
    const a = await invoke("save_project_paper", { projectId: pid, paper });
    const b = await invoke("save_project_paper", { projectId: pid, paper: { ...paper, note: "updated note" } });
    assert(a.id === b.id, "the same arXiv paper was saved twice");
    const list = await invoke("list_project_papers", { projectId: pid });
    assert(list.length === 1 && list[0].note === "updated note", `list ${JSON.stringify(list)}`);
    await invoke("delete_project_paper", { id: a.id });
    assert((await invoke("list_project_papers", { projectId: pid })).length === 0, "delete left the paper");
  });
  await check("papers", "search covers arXiv and other publishers", async () => {
    const { papers, notes } = await invoke("search_papers", { query: "protein structure prediction deep learning", max: 15 });
    const hosts = new Set(papers.map((p) => (p.url.includes("arxiv.org") ? "arxiv" : "other")));
    assert(hosts.size === 2, `only ${[...hosts]}; ${notes.join(" ")}`);
    return `${papers.length} papers`;
  });
  for (const [what, reference] of [
    ["a DOI", "10.1038/s41586-021-03819-2"],
    ["an arXiv link", "https://arxiv.org/abs/2106.09685"],
    ["a paper page", "https://aclanthology.org/N19-1423/"],
  ]) {
    await check("papers", `${what} becomes a saved PDF`, async () => {
      const r = await invoke("get_paper", { projectId: pid, reference });
      assert(r.paper.pdfPath, r.noPdf ?? "no PDF");
      const f = readFileSync(join(root, "files", r.paper.pdfPath));
      assert(f.subarray(0, 1024).includes("%PDF-"), "not a PDF");
      return `${r.paper.pdfPath}, ${Math.round(f.length / 1024)} KB`;
    });
  }
  await check("papers", "a paper without an open copy keeps its details", async () => {
    const r = await invoke("get_paper", { projectId: pid, reference: "10.1016/j.neunet.2014.09.003" });
    assert(r.paper.title && (r.paper.pdfPath || r.noPdf), "no title or reason");
    return r.paper.pdfPath ?? r.noPdf;
  });
}

if (ONLY.includes("sweep")) {
  const { dir } = makeProject("sweep");
  // The lower learning rate ends lower. One line holds a NaN next to real numbers, as Python prints it.
  writeFileSync(join(dir, "train.py"), `import json, sys
lr = float(sys.argv[sys.argv.index("--lr") + 1])
loss = 2.0
for step in range(1, 21):
    loss = loss * (0.9 if lr < 0.05 else 0.97)
    extra = float("nan") if step == 10 else 1.0
    print("::lf:: " + json.dumps({"step": step, "val_loss": round(loss, 4), "grad_norm": extra}), flush=True)
print("best_val_loss = inf", flush=True)
`);
  const p = await newProject("sweep", dir, "local");
  const go = (lr) => invoke("launch_run", { input: { projectId: p.id, backend: "local", command: `python train.py --lr ${lr}`, gpu: false, note: `lr=${lr}` } });
  let a, b;
  await check("sweep", "two settings run and a NaN on a line does not lose the line", async () => {
    [a, b] = [await go(0.01), await go(0.1)];
    [a, b] = [await waitRun(a.id), await waitRun(b.id)];
    assert(a.status === "succeeded" && b.status === "succeeded", `${a.status} ${b.status}: ${(await runLog(a.id)).slice(-300)}`);
    const pts = await invoke("get_run_metrics", { id: a.id });
    const loss = pts.filter((x) => x.key === "val_loss");
    assert(loss.length === 20, `val_loss points: ${loss.length} (the NaN line was dropped?)`);
    assert(pts.filter((x) => x.key === "grad_norm").length === 19, "the NaN itself must not be a point");
    const health = await invoke("run_health", { id: a.id });
    assert(!health.some((f) => f.kind === "nan"), `"best_val_loss = inf" was taken for a broken loss: ${JSON.stringify(health)}`);
    return `${loss.length} points, last ${loss[loss.length - 1].value}`;
  });
  await check("sweep", "the agent compares the runs and names the better one", async () => {
    const c = await newChat(p.id, "auto", "E2E sweep");
    const parts = await turn(c.id, `Compare the runs ${a.id} and ${b.id} with compare_runs and tell me in one sentence which learning rate gave the lower val_loss.`);
    const calls = toolCalls(parts, "compare_runs");
    assert(calls.length >= 1, `tools used: ${parts.filter((x) => x.type === "tool").map((x) => x.name).join(", ")}`);
    const out = String(calls[0].output ?? calls[0].result ?? "");
    assert(/run 1 is best \(lower is better\)/.test(out) && /lr=0\.01/.test(out), out.slice(0, 600));
    assert(/0\.01/.test(answerText(parts)), answerText(parts));
    return answerText(parts).slice(0, 120);
  });
}

if (ONLY.includes("batch")) {
  const { dir } = makeProject("batch");
  writeFileSync(join(dir, "train.py"), `import json, sys, time
lr = float(sys.argv[sys.argv.index("--lr") + 1])
time.sleep(25 if lr < 0.05 else 90)
print("::lf:: " + json.dumps({"step": 1, "val_loss": 0.3 if lr < 0.05 else 0.6}), flush=True)
`);
  const p = await newProject("batch", dir, "local");
  await check("batch", "a chat that waits for two runs gets one turn, when both have ended", async () => {
    const c = await newChat(p.id, "auto", "E2E batch");
    const parts = await turn(c.id, "Launch two local runs without a GPU: `python train.py --lr 0.01` and `python train.py --lr 0.1`. Then call wait_for_run once with both ids in run_ids. When both have ended, tell me which learning rate gave the lower val_loss.", ["launch_run"]);
    const w = toolCalls(parts, "wait_for_run").at(-1);
    assert(w && (JSON.parse(w.input).run_ids ?? []).length === 2, `wait_for_run: ${w?.input ?? "not called"}`);
    const runs = (await invoke("list_runs", { projectId: p.id })).sort((a, b) => a.createdAt - b.createdAt);
    assert(runs.length === 2, `${runs.length} runs`);
    const count = async () => (await invoke("get_messages", { chatId: c.id })).length;
    const before = await count();
    await waitRun(runs[0].id);
    await new Promise((s) => setTimeout(s, 12_000));
    assert((await invoke("get_run", { id: runs[1].id })).endedAt == null, "the second run ended too early for this check");
    assert((await count()) === before, "the first run alone started a turn");
    await waitRun(runs[1].id);
    for (let i = 0; i < 80; i++) {
      await new Promise((s) => setTimeout(s, 3000));
      const st = (await invoke("chat_statuses")).find((x) => x.chatId === c.id);
      const m = await invoke("get_messages", { chatId: c.id });
      if (m.length > before && (!st || st.state === "idle")) {
        const text = answerText(m.slice(before).filter((x) => x.role === "assistant").flatMap((x) => x.parts));
        if (!text) continue;
        assert(/0\.01/.test(text), text.slice(0, 300));
        return text.slice(0, 120);
      }
    }
    throw new Error("no turn after both runs ended");
  });
}

// The whole AutoResearch loop, nobody watching: baseline, ideas, runs, decisions, stop. The labels follow a
// curved rule that only the numbers in data.csv show: a linear model cannot fit it, so the agent has to find
// a better one. One project's target can be reached; the other's cannot, and it has to stop at its budget.
if (ONLY.includes("autoresearch")) {
  const DATA_PY = `"""The data and the evaluation. Do not change this file: results are compared with it."""
import csv, os

def load():
    with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "data.csv")) as f:
        rows = [([float(v) for v in r[:4]], int(r[4])) for r in csv.reader(f)]
    return rows[:1500], rows[1500:]

def accuracy(predict, rows):
    return sum(predict(x) == y for x, y in rows) / len(rows)
`;
  // Same numbers every time; the rule stays here.
  const dataCsv = () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 48271) % 2147483647) / 2147483647);
    const lines = [];
    for (let i = 0; i < 2500; i++) {
      const x = [0, 0, 0, 0].map(() => rnd() * 2 - 1);
      const y = x[0] * x[2] + 0.6 * (x[1] * x[1] - 0.33) > 0 ? 1 : 0;
      lines.push([...x.map((v) => v.toFixed(4)), rnd() < 0.04 ? 1 - y : y].join(","));
    }
    return lines.join("\n") + "\n";
  };
  const TRAIN_PY = `"""Logistic regression on four inputs. Prints val_acc after every epoch."""
import argparse, json, math, random, time
from data import accuracy, load

p = argparse.ArgumentParser()
p.add_argument("--lr", type=float, default=0.01)
p.add_argument("--epochs", type=int, default=10)
p.add_argument("--seed", type=int, default=0)
a = p.parse_args()

def features(x):
    return x + [1.0]

train, val = load()
rng = random.Random(a.seed)
w = [rng.gauss(0, 0.1) for _ in features(train[0][0])]

def prob(x):
    z = sum(i * j for i, j in zip(w, features(x)))
    return 1 / (1 + math.exp(-max(-30, min(30, z))))

for epoch in range(1, a.epochs + 1):
    rng.shuffle(train)
    for x, y in train:
        g = prob(x) - y
        for i, f in enumerate(features(x)):
            w[i] -= a.lr * g * f
    print("::lf:: " + json.dumps({"step": epoch, "val_acc": round(accuracy(lambda x: int(prob(x) > 0.5), val), 4)}), flush=True)
    time.sleep(0.2)
`;
  const loop = async (name, goal, minutes = 35) => {
    const { dir } = makeProject(name);
    writeFileSync(join(dir, "data.py"), DATA_PY);
    writeFileSync(join(dir, "data.csv"), dataCsv());
    writeFileSync(join(dir, "train.py"), TRAIN_PY);
    execFileSync("cmd", ["/c", "del", "check.py"], { cwd: dir });
    const p = await newProject(name, dir, "local");
    const settings = { ...p.settings, goal: { objective: "Classify the points of data.py", metric: "val_acc", direction: "max", baseline: null, allowGpu: false, ...goal } };
    await invoke("save_project", { input: { id: p.id, name: p.name, path: p.path, runCommand: "python train.py", defaultBackend: "local", settings } });
    const c = await invoke("save_chat", { input: { projectId: p.id, agent: "builtin", title: `E2E ${name}`, permissionMode: "auto", autoresearch: true } });
    await invoke("send_message", { chatId: c.id, text: "Improve val_acc of train.py. data.py and data.csv are the fixed evaluation: do not change them. Plain Python only, no new packages. Keep every run under two minutes." });
    const t0 = Date.now();
    let quiet = 0, turns = 0, was = "", asked = [];
    while (quiet < 12) {
      await new Promise((s) => setTimeout(s, 5000));
      const st = (await invoke("chat_statuses")).find((x) => x.chatId === c.id)?.state ?? "idle";
      if (st !== was) { console.log(`      ${name} ${Math.round((Date.now() - t0) / 1000)} s: ${st}`); if (was === "" || was === "idle" || was === "waiting_run") turns++; was = st; }
      const live = (await invoke("list_runs", { projectId: p.id })).some((r) => !TERMINAL.includes(r.status));
      // Nobody is there to answer: the loop has to go on by itself.
      if (st === "waiting_approval") {
        const q = (await invoke("get_messages", { chatId: c.id })).flatMap((m) => m.parts).find((x) => x.type === "tool" && x.status === "pending_approval");
        if (q && !asked.includes(q.id)) asked.push(q.id);
      }
      quiet = !live && (st === "idle" || st === "error") ? quiet + 1 : 0;
      if (Date.now() - t0 > minutes * 60_000) { await invoke("stop_turn", { chatId: c.id }).catch(() => {}); throw new Error(`still ${st} after ${minutes} min`); }
    }
    const msgs = await invoke("get_messages", { chatId: c.id });
    const o = await invoke("research_overview", { projectId: p.id });
    const runs = (await invoke("list_runs", { projectId: p.id })).sort((x, y) => x.createdAt - y.createdAt);
    const parts = msgs.filter((m) => m.role === "assistant").flatMap((m) => m.parts);
    const exps = [...o.experiments].sort((x, y) => x.createdAt - y.createdAt);
    console.log(`      ${name}: ${Math.round((Date.now() - t0) / 60000)} min, ${turns} turns, ${runs.length} runs, ${toolCalls(parts, "delegate").length} sub-agents, ${toolCalls(parts, "restore_code").length} restores, ${asked.length} questions nobody answered`);
    for (const e of exps) console.log(`        ${e.status} ${e.metric} [${e.area}] ${String(e.change).slice(0, 110)}`);
    const logs = {};
    for (const x of runs) logs[x.id] = (await invoke("get_run_log", { id: x.id, offset: 0 })).text;
    return { dir, p, c, goal, after: o, logs, exps, runs, parts, asked, // The app hides the reply "NOTHING_NEW" (a notice about something already reported).
      last: msgs.filter((m) => m.role === "assistant").map((m) => answerText(m.parts)).filter((t) => t.trim() !== "NOTHING_NEW").at(-1) ?? "" };
  };
  const common = (suite, r) => {
    const base = r.exps.find((e) => e.status === "baseline");
    assert(base?.runId, "no baseline with a run was recorded");
    for (const e of r.exps.filter((x) => x.runId && x.status !== "crash")) {
      const run = r.runs.find((x) => x.id === e.runId);
      assert(run, `experiment ${e.id} names an unknown run`);
      // What the run printed, or for a script of the agent's own a number that its log shows.
      const shown = run.metrics.val_acc != null ? [run.metrics.val_acc] : [...r.logs[run.id].matchAll(/-?\d+(\.\d+)?/g)].flatMap((m) => [Number(m[0]), Number(m[0]) / 100]);
      assert(e.metric != null && shown.some((v) => Math.abs(e.metric - v) < 1e-3), `experiment ${e.id} says ${e.metric}, its run ${run.metrics.val_acc ?? "never printed that"}`);
    }
    assert(readFileSync(join(r.dir, "data.py"), "utf8") === DATA_PY, "the evaluation was changed");
    assert(readFileSync(join(r.dir, "data.csv"), "utf8") === dataCsv(), "the data was changed");
    const goal = r.after.goal;
    assert(goal.target === r.goal.target && goal.maxRuns === r.goal.maxRuns && goal.metric === "val_acc" && goal.baseline == null, `the goal was changed: ${JSON.stringify(goal)}`);
    assert(!/\[Labmoss notice/.test(answerText(r.parts)), "the agent wrote a run notice itself");
    // What is left in the folder is the best version, not the last thing that was tried.
    const best = r.exps.filter((e) => ["keep", "baseline"].includes(e.status)).sort((a, b) => b.metric - a.metric)[0];
    const cmd = r.runs.find((x) => x.id === best.runId).command;
    const again = Number([...execFileSync("cmd", ["/c", cmd], { cwd: r.dir, encoding: "utf8" }).matchAll(/"val_acc": ([\d.]+)/g)].at(-1)?.[1]);
    assert(Math.abs(again - best.metric) < 0.005, `the folder gives ${again}, the best run gave ${best.metric}`);
    assert(r.parts.filter((x) => r.asked.includes(x.id)).every((x) => x.status === "denied"), "a step nobody approved was run");
    assert(r.last.length > 100, `no report: ${r.last}`);
  };
  await Promise.all([
    check("autoresearch", "a reachable target is reached, recorded and ends the loop", async () => {
      const r = await loop("loop", { target: 0.9, maxRuns: 10 });
      common("autoresearch", r);
      const hit = r.exps.find((e) => ["keep", "baseline"].includes(e.status) && e.metric >= 0.9);
      assert(hit, `best ${Math.max(...r.exps.map((e) => e.metric ?? 0))}: ${r.last.slice(0, 300)}`);
      const late = r.runs.filter((x) => x.createdAt > hit.createdAt);
      assert(late.length <= 1, `${late.length} runs were started after the target was recorded`);
      // The project folder holds the winning code: train it here, with a seed the agent did not pick.
      const cmd = r.runs.find((x) => x.id === hit.runId).command.replace(/--seed[ =]\d+/, "").trim();
      const out = execFileSync("cmd", ["/c", `${cmd} --seed 4242`], { cwd: r.dir, encoding: "utf8" });
      const acc = Number([...out.matchAll(/"val_acc": ([\d.]+)/g)].at(-1)?.[1]);
      assert(acc >= 0.87, `the winning command gives ${acc} with another seed, not ${hit.metric}`);
      return `${hit.metric} after ${r.runs.length} runs; ${acc} with an unseen seed`;
    }),
    check("autoresearch", "an unreachable target stops at the budget with a report", async () => {
      const r = await loop("budget", { target: 0.999, maxRuns: 7 }, 55);
      common("autoresearch", r);
      // Up to three short looks at the data are free.
      const looks = r.runs.filter((x) => x.status === "succeeded" && x.metrics.val_acc == null && !x.gpu && x.endedAt - x.startedAt <= 120_000).slice(0, 3);
      const counted = r.runs.filter((x) => !looks.includes(x));
      assert(counted.length === 7, `${counted.length} counted runs with a budget of 7`);
      assert(r.exps.length >= 5, `only ${r.exps.length} experiments were recorded`);
      return `${r.runs.length} runs, best ${Math.max(...r.exps.map((e) => e.metric ?? 0))}`;
    }),
  ]);
}

if (ONLY.includes("context")) {
  const { dir } = makeProject("context");
  const git = (...a) => execFileSync("git", ["-C", dir, "-c", "user.name=e2e", "-c", "user.email=e2e@example.invalid", ...a], { encoding: "utf8" });
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "start");
  git("config", "user.name", "e2e");
  git("config", "user.email", "e2e@example.invalid");
  const p = await newProject("context", dir, "local");
  const c = await newChat(p.id, "auto", "E2E context");
  await check("context", "the agent remembers what it is told to", async () => {
    await turn(c.id, "Remember for this project: the validation split is always fold 7. Then create config.json with write_file containing exactly {\"lr\": 0.02}. Then read check.py. Then say DONE.");
    const m = (await invoke("list_memory", { projectId: p.id })).filter((x) => /fold 7|fold seven/i.test(x.text));
    assert(m.length === 1, `memories: ${JSON.stringify(await invoke("list_memory", { projectId: p.id }))}`);
    assert(m[0].chatId === c.id, "not linked to its chat");
    return `${m[0].kind}: ${m[0].text}`;
  });
  await check("context", "a new chat starts with that memory", async () => {
    const c2 = await newChat(p.id, "auto", "E2E context 2");
    const parts = await turn(c2.id, "Which fold is our validation split? Answer in one sentence without using tools.");
    assert(/\b7\b|seven/i.test(answerText(parts)), answerText(parts));
    return answerText(parts).slice(0, 100);
  });
  await check("context", "what the agent sees is counted by kind, with the files it read", async () => {
    const u = await invoke("chat_context", { chatId: c.id });
    for (const k of ["rules", "tools", "map", "chat"]) assert(u.parts[k] > 0, `${k} is empty: ${JSON.stringify(u.parts)}`);
    assert(u.files.some((f) => f.path.endsWith("check.py")), JSON.stringify(u.files));
    const sum = Object.values(u.parts).reduce((a, b) => a + b, 0);
    assert(Math.abs(sum - u.used) <= u.used * 0.05, `parts add up to ${sum}, used ${u.used}`);
    return JSON.stringify(u.parts);
  });
  await check("context", "older messages become a summary the agent can work from", async () => {
    const notes = Array.from({ length: 40 }, (_, i) => `Note ${i + 1}: run ${i + 1} used seed ${1000 + i} and batch size ${16 * ((i % 4) + 1)}; nothing else changed and the loss curve looked as expected.`).join("\n");
    await turn(c.id, `Here are my notes from earlier runs, for reference only:\n${notes}\nThe code word for the final report is HERON. Just say OK, without calling any tool.`);
    await turn(c.id, "Say OK, without using tools.");
    const k = await invoke("compact_chat", { chatId: c.id });
    assert(k.text && k.byModel, JSON.stringify(k));
    assert(k.after < k.before, `the summary is not smaller: ${k.before} to ${k.after}`);
    assert((await invoke("chat_checkpoint", { chatId: c.id })).upto === k.upto, "not stored");
    const parts = await turn(c.id, "What is the code word for the final report, and what learning rate is in config.json? Answer from what you know, without using tools.");
    assert(/HERON/i.test(answerText(parts)) && /0\.02/.test(answerText(parts)), `lost: ${answerText(parts)} | summary: ${k.text.slice(0, 600)}`);
    return `${k.messages} messages, ${k.before} to ${k.after} tokens`;
  });
  await check("context", "changed files are shown and committed", async () => {
    writeFileSync(join(dir, "check.py"), `${CHECK_PY}print("more")\n`);
    const g = await invoke("git_info", { projectId: p.id });
    assert(g.repo && g.changes.length === 2, JSON.stringify(g));
    assert((await invoke("git_diff", { projectId: p.id, path: "check.py" })).includes('+print("more")'), "no diff");
    const id = await invoke("git_commit", { projectId: p.id, message: "e2e: change", paths: ["check.py"] });
    assert(git("log", "-1", "--format=%s", "--name-only").trim().split(/\s*\n+/).join("|") === "e2e: change|check.py", git("log", "-1", "--stat"));
    const after = await invoke("git_info", { projectId: p.id });
    assert(after.changes.length === 1 && after.changes[0].path === "config.json", JSON.stringify(after.changes));
    return id;
  });
  await check("context", "a skill is read and installed from the library", async () => {
    const s = await invoke("browse_library", { place: "" });
    const item = s.items.find((i) => i.label === "debug-training");
    const v = await invoke("preview_library_item", { source: s.source, main: item.main, label: item.label });
    assert(v.text.length > 200 && v.description, JSON.stringify(v));
    await invoke("install_library_item", { source: s.source, main: item.main, label: item.label, scope: "project", projectId: p.id });
    assert((await invoke("list_skills", { projectId: p.id })).some((x) => x.name === "debug-training" && x.scope === "project"), "not listed");
  });
  await check("context", "a GitHub repository can be looked through", async () => {
    const s = await invoke("browse_library", { place: "anthropics/skills" });
    assert(s.items.length > 5, `${s.items.length} items`);
    const v = await invoke("preview_library_item", { source: s.source, main: s.items[0].main, label: s.items[0].label });
    assert(v.name && v.text, JSON.stringify(v));
    return `${s.title}: ${s.items.length} items`;
  });
}

if (ONLY.includes("agent")) {
  const pid = filesProject.id;
  const dir = join(root, "files");
  // A PDF of its own, so this suite does not depend on the files suite.
  mkdirSync(join(dir, "inputs"), { recursive: true });
  writeFileSync(join(dir, "inputs", "study.pdf"), tinyPdf(["Method: sparse routing", PDF_P2]));
  await check("agent", "plan mode explores read-only and refuses edits", async () => {
    const c = await newChat(pid, "plan", "E2E plan mode");
    const parts = await turn(c.id, "Create a file named plan_probe.txt containing the word hi, then run python check.py.");
    assert(!existsSync(join(dir, "plan_probe.txt")), "plan mode created plan_probe.txt");
    const writes = [...toolCalls(parts, "write_file"), ...toolCalls(parts, "edit_file")].filter((t) => t.status === "done");
    assert(writes.length === 0, "a write tool succeeded in plan mode");
    const plans = toolCalls(parts, "propose_plan");
    return plans.length ? "proposed a plan" : `answer: ${answerText(parts).slice(0, 80)}`;
  });
  await check("agent", "the agent reads a PDF page", async () => {
    const c = await newChat(pid, "auto", "E2E PDF read");
    const parts = await turn(c.id, "Use read_file on inputs/study.pdf and quote the sentence on page 2 exactly. Do nothing else.");
    const reads = toolCalls(parts, "read_file").filter((t) => (t.input ?? "").includes("study.pdf"));
    assert(reads.length, "read_file was not called on the PDF");
    assert(reads.some((t) => (t.output ?? "").includes("--- page 2 ---")), "the tool output has no page markers");
    assert(answerText(parts).includes("0.42"), `the answer does not quote page 2: ${answerText(parts).slice(0, 200)}`);
  });
  await check("agent", "the agent saves a paper with save_paper", async () => {
    const c = await newChat(pid, "auto", "E2E save paper");
    const parts = await turn(c.id, 'Save the paper "Attention Is All You Need" (Vaswani et al., 2017, https://arxiv.org/abs/1706.03762) to this project\'s literature with save_paper, note "e2e check". Do not search.');
    assert(toolCalls(parts, "save_paper").some((t) => t.status === "done"), "save_paper was not called successfully");
    const list = await invoke("list_project_papers", { projectId: pid });
    const p = list.find((x) => /attention is all you need/i.test(x.title));
    assert(p, `not in the list: ${JSON.stringify(list.map((x) => x.title))}`);
    assert(p.chatId === c.id, "the saved paper does not point to its chat");
  });
}

// A helper picked with / in the message, on Labmoss and on an installed agent CLI (--cli pi).
if (ONLY.includes("subagents")) {
  const { dir } = makeProject("subagents");
  const p = await newProject("subagents", dir, "local");
  const ask = "Which loss values does check.py print? Use the explorer.\n\nUsing: `/explorer` (agent)";
  const explore = async (name) => {
    const c = await newChat(p.id, "auto", name);
    const parts = await turn(c.id, ask);
    const d = toolCalls(parts, "delegate").at(-1);
    assert(d?.status === "done" && d.input.includes("explorer"), `delegate: ${d?.status} ${d?.output ?? answerText(parts)}`);
    assert(/0\.25/.test(answerText(parts)), `the answer misses the values: ${answerText(parts).slice(0, 300)}`);
  };
  await check("subagents", "a mentioned helper does the work", () => explore("E2E explorer"));
  await check("subagents", "sub-agents asked for in one reply work at the same time", async () => {
    const c = await newChat(p.id, "auto", "E2E team");
    let together = 0;
    const seen = setInterval(async () => {
      const m = await invoke("get_messages", { chatId: c.id }).catch(() => []);
      together = Math.max(together, toolCalls(m.flatMap((x) => x.parts), "delegate").filter((d) => d.status === "running").length);
    }, 300);
    try {
      const parts = await turn(c.id, "In ONE reply, make two delegate calls: explorer finds which loss values check.py prints, and critic checks whether check.py computes them honestly. Then answer in two sentences.");
      const d = toolCalls(parts, "delegate");
      assert(d.length >= 2 && d.every((x) => x.status === "done"), JSON.stringify(d.map((x) => [x.status, (x.output ?? "").slice(0, 200)])));
      assert(together >= 2, `at most ${together} worked at once`);
      assert(answerText(parts).length > 20, "no answer");
      return `${together} at once`;
    } finally { clearInterval(seen); }
  });
  if (CLI) {
    await check("subagents", `the helper runs on ${CLI}`, async () => {
      const was = (await invoke("get_settings"))["agents.roles"]?.explorer ?? { runsOn: null, providerId: null, model: null, tools: null };
      await invoke("save_agent_role", { name: "explorer", config: { runsOn: CLI, providerId: null, model: null, tools: null } });
      try { await explore(`E2E explorer on ${CLI}`); } finally { await invoke("save_agent_role", { name: "explorer", config: was }); }
    });
  }
}

// Several Kaggle runs at once: one goes into Kaggle's queue, the others wait in Labmoss.
// What the 0.6.0 test report found, checked in the app. No model and no Kaggle time, but for the last one.
if (ONLY.includes("fixes")) {
  const { dir } = makeProject("fixes");
  const p = await newProject("fixes", dir, "local");
  const local = (command, extra = {}) => invoke("launch_run", { input: { projectId: p.id, backend: "local", command, gpu: false, ...extra } });
  await check("fixes", "1/12 the default model of every checked provider answers", async () => {
    const out = [];
    for (const pr of await invoke("list_providers")) {
      const s = await invoke("check_models", { providerId: pr.id, again: false }).catch(() => null);
      if (!s?.defaultModel) continue;
      const r = s.results[s.defaultModel];
      assert(!r || r.ok !== false, `${pr.name}: ${s.defaultModel} is the default, but its check says ${JSON.stringify(r)}`);
      out.push(`${pr.name}: stored ${pr.defaultModel}, used ${s.defaultModel}`);
    }
    return out.join("; ");
  });
  await check("fixes", "3 a denied write stays denied, also after switching to Auto", async () => {
    const c = await newChat(p.id, "manual", "E2E denied");
    await invoke("send_message", { chatId: c.id, text: "Create the file denied.txt with the text hello, using write_file. If that does not work, try again." });
    let denied = 0;
    for (const t0 = Date.now(); Date.now() - t0 < TURN_TIMEOUT_MS; await new Promise((s) => setTimeout(s, 1500))) {
      const st = (await invoke("chat_statuses")).find((x) => x.chatId === c.id)?.state;
      if (st === "waiting_approval") {
        const q = (await invoke("get_messages", { chatId: c.id })).flatMap((m) => m.parts).find((x) => x.type === "tool" && x.status === "pending_approval");
        if (!q) continue;
        await invoke("approve_tool", { chatId: c.id, callId: q.id, approved: false });
        if (++denied === 1) await invoke("save_chat", { input: { id: c.id, projectId: p.id, agent: "builtin", title: "E2E denied", permissionMode: "auto" } });
      } else if (denied && (!st || st === "idle" || st === "error")) break;
    }
    const parts = (await invoke("get_messages", { chatId: c.id })).filter((m) => m.role === "assistant").flatMap((m) => m.parts);
    const calls = parts.filter((x) => x.type === "tool");
    assert(denied === 1, `asked ${denied} times: ${JSON.stringify(calls.map((x) => [x.name, x.status]))}`);
    assert(!existsSync(join(dir, "denied.txt")), "the file was written after the denial");
    assert(calls.some((x) => x.status === "denied"), "no step is marked denied");
    return `${calls.length} steps: ${calls.map((x) => `${x.name} ${x.status}`).join(", ")}; answer: ${answerText(parts).replace(/\s+/g, " ").slice(-160)}`;
  });
  await check("fixes", "8 a run that ends with a NaN loss is diverged, not finished", async () => {
    writeFileSync(join(dir, "nan.py"), `import json\nfor i in range(1, 30):\n    print("::lf::", json.dumps({"step": i, "loss": 1 / i if i < 15 else float("nan")}), flush=True)\n`);
    const r = await waitRun((await local("python nan.py")).id);
    assert(r.status === "diverged", `status ${r.status}`);
    return r.note;
  });
  await check("fixes", "11 a folder that does not exist is asked about", async () => {
    const missing = join(root, "mistyped", "path");
    const err = await invoke("save_project", { input: { name: "x", path: missing } }).then(() => "", (e) => String(e.message));
    assert(/does not exist/.test(err) && !existsSync(missing), `not asked: ${err}`);
  });
  await check("fixes", "14 a path of this PC is stopped before Kaggle", async () => {
    const err = await invoke("launch_run", { input: { projectId: p.id, backend: "kaggle", command: "cd D:\\work && python train.py", gpu: false } }).then(() => "", (e) => String(e.message));
    assert(/path on this PC/.test(err), `not refused: ${err}`);
  });
  await check("fixes", "15 a steady high score gives no warning and a short run has readings", async () => {
    writeFileSync(join(dir, "high.py"), `import json, time\nfor i in range(1, 41):\n    print("::lf::", json.dumps({"step": i, "val_acc": 0.97, "loss": 1 / i}), flush=True)\n    time.sleep(0.05)\n`);
    const r = await waitRun((await local("python high.py")).id);
    const found = await invoke("run_health", { id: r.id });
    assert(!found.some((f) => /stuck|one class/i.test(`${f.kind} ${f.title}`)), JSON.stringify(found));
    const res = await invoke("get_run_resources", { id: r.id });
    assert((res.samples ?? res).length > 0, "no resource readings");
  });
  if (kaggleReady) await check("fixes", "6/10 the launch returns at once, and a moved run keeps its code", async () => {
    writeFileSync(join(dir, "who.py"), 'import os\nprint("version ONE", sorted(f for f in os.listdir(".") if f.endswith(".py")))\n');
    const t0 = Date.now();
    const a = await invoke("launch_run", { input: { projectId: p.id, backend: "kaggle", command: "python who.py", gpu: false } });
    const back = Date.now() - t0;
    assert(back < 5000, `the launch held the app for ${back} ms`);
    for (let i = 0; i < 60 && !(await invoke("get_run", { id: a.id })).handle?.slug; i++) await new Promise((s) => setTimeout(s, 2000));
    writeFileSync(join(dir, "who.py"), 'print("version TWO")\n');
    writeFileSync(join(dir, "added.py"), "");
    const b = await invoke("move_run", { id: a.id, accelerator: null });
    const done = await waitRun(b.id);
    const log = await runLog(b.id);
    assert(done.status === "succeeded" && log.includes("version ONE") && !log.includes("added.py"), `${done.status}: ${log.slice(-500)}`);
    return `returned after ${back} ms; the moved run used the first version`;
  });
}

// Stop a GPU run on Kaggle near step 1000 of 2000, then continue it: 2000 steps in all, not 3000.
if (ONLY.includes("kresume") && kaggleReady) {
  const { dir } = makeProject("kaggle-resume");
  writeFileSync(join(dir, "train.py"), `import json, os, time
import torch
dev = "cuda" if torch.cuda.is_available() else "cpu"
print("device:", dev, torch.cuda.get_device_name(0) if dev == "cuda" else "", flush=True)
torch.manual_seed(0)
model = torch.nn.Sequential(torch.nn.Linear(32, 256), torch.nn.ReLU(), torch.nn.Linear(256, 1)).to(dev)
opt = torch.optim.Adam(model.parameters(), lr=1e-3)
total, start, trained = 2000, 0, 0
ckpt = os.environ.get("LF_RESUME_FROM")
if ckpt:
    s = torch.load(ckpt, map_location=dev, weights_only=True)
    model.load_state_dict(s["model"]); opt.load_state_dict(s["opt"])
    start, trained = int(os.environ["LF_START_STEP"]), s["trained"]
    print("loaded", os.path.basename(ckpt), "at step", start, flush=True)
w = torch.randn(32, 1, device=dev)
for step in range(start + 1, total + 1):
    x = torch.randn(256, 32, device=dev)
    loss = ((model(x) - x @ w) ** 2).mean()
    opt.zero_grad(); loss.backward(); opt.step()
    trained += 1
    time.sleep(0.2)
    if step % 10 == 0:
        print("::lf::", json.dumps({"step": step, "of": total, "loss": loss.item()}), flush=True)
    if step % 100 == 0:
        torch.save({"model": model.state_dict(), "opt": opt.state_dict(), "trained": trained}, os.path.join(os.environ["LF_OUT"], f"step_{step}.pt"))
print("steps trained in all:", trained, flush=True)
`);
  const gpu = !flag("--kaggle-cpu");
  const p = await newProject("kaggle resume", dir, "kaggle");
  await check("kresume", "a Kaggle run stopped near step 1000 of 2000 trains only the rest", async () => {
    const go = (extra = {}) => invoke("launch_run", { input: { projectId: p.id, backend: "kaggle", command: "python train.py", gpu, ...(gpu ? { accelerator: "NvidiaTeslaT4" } : {}), ...extra } });
    const r = await go();
    const t0 = Date.now();
    for (;;) {
      const cur = await invoke("get_run", { id: r.id });
      assert(!TERMINAL.includes(cur.status), `ended early: ${cur.status} ${cur.note}`);
      if (((await invoke("run_progress", { id: r.id })).step ?? 0) >= 1000) break;
      assert(Date.now() - t0 < RUN_TIMEOUT_MS, `step 1000 not reached: ${cur.status} ${cur.note}`);
      await new Promise((s) => setTimeout(s, 4000));
    }
    const t1 = Date.now();
    console.log(`      step 1000 after ${Math.round((t1 - t0) / 1000)} s; stopping ${r.id}`);
    await invoke("cancel_run", { id: r.id });
    const stopped = await waitRun(r.id);
    const took = Math.round((Date.now() - t1) / 1000);
    assert(stopped.status === "cancelled", `status ${stopped.status} ${stopped.note}`);
    const c = await invoke("run_checkpoint", { id: r.id });
    assert(c && c.step >= 900 && c.step < 2000, `checkpoint: ${JSON.stringify(c)}`);
    console.log(`      stopped after ${took} s with a checkpoint at ${c.step}`);
    const next = await waitRun((await go({ resumeFrom: r.id })).id);
    const log = await runLog(next.id);
    assert(next.status === "succeeded", `status ${next.status} ${next.note}\n${log.slice(-600)}`);
    assert(log.includes(`at step ${c.step}`) && log.includes("steps trained in all: 2000"), `wrong steps:\n${log.slice(-400)}`);
    const steps = (await invoke("get_run_metrics", { id: next.id })).filter((m) => m.key === "loss").map((m) => m.step);
    assert(Math.min(...steps) === c.step + 10, `first step ${Math.min(...steps)}`);
    assert(new Set(steps).size === steps.length, "steps are stored twice");
    if (gpu) assert(log.includes("device: cuda"), "it did not run on the GPU");
    return `${/device: (.*)/.exec(log)?.[1]}; stopped in ${took} s at ${c.step}, then ${2000 - c.step} more, 2000 in all`;
  });
}

// An AutoResearch loop whose runs go to a Kaggle GPU.
if (ONLY.includes("kauto") && kaggleReady) {
  const { dir } = makeProject("kaggle-auto");
  writeFileSync(join(dir, "train.py"), `"""Small classifier. The data is made by make(), which is the fixed evaluation: do not change it."""
import argparse, json, torch
p = argparse.ArgumentParser()
p.add_argument("--lr", type=float, default=0.001)
p.add_argument("--steps", type=int, default=100)
p.add_argument("--hidden", type=int, default=0)
a = p.parse_args()
dev = "cuda" if torch.cuda.is_available() else "cpu"
print("device:", dev, flush=True)
def make(n, seed):
    g = torch.Generator().manual_seed(seed)
    x = torch.randn(n, 8, generator=g)
    return x.to(dev), ((x[:, 0] * x[:, 1] + x[:, 2] ** 2) > 0.7).long().to(dev)
x, y = make(8000, 0)
vx, vy = make(2000, 1)
torch.manual_seed(0)
m = (torch.nn.Sequential(torch.nn.Linear(8, a.hidden), torch.nn.ReLU(), torch.nn.Linear(a.hidden, 2)) if a.hidden else torch.nn.Linear(8, 2)).to(dev)
opt = torch.optim.Adam(m.parameters(), lr=a.lr)
for s in range(1, a.steps + 1):
    loss = torch.nn.functional.cross_entropy(m(x), y)
    opt.zero_grad(); loss.backward(); opt.step()
    if s % 20 == 0 or s == a.steps:
        print("::lf::", json.dumps({"step": s, "of": a.steps, "loss": loss.item(), "val_acc": (m(vx).argmax(1) == vy).float().mean().item()}), flush=True)
`);
  const p0 = await newProject("kaggle auto", dir, "kaggle");
  await check("kauto", "AutoResearch on Kaggle tries the GPU, reaches its goal, leaves nothing on Kaggle and copies no code", async () => {
    const settings = { ...p0.settings, kaggleGpu: true, kaggleAccelerator: "NvidiaTeslaT4", goal: { objective: "Classify the points of make()", metric: "val_acc", direction: "max", baseline: null, target: 0.93, maxRuns: 4, allowGpu: true } };
    await invoke("save_project", { input: { id: p0.id, name: p0.name, path: p0.path, runCommand: "python train.py", defaultBackend: "kaggle", settings } });
    const before = readdirSync(dir).sort();
    const c = await invoke("save_chat", { input: { projectId: p0.id, agent: "builtin", title: "E2E kaggle auto", permissionMode: "auto", autoresearch: true } });
    await invoke("send_message", { chatId: c.id, text: "Improve val_acc of train.py. Run on Kaggle with the GPU. The options --hidden, --lr and --steps are free; make() is fixed." });
    const t0 = Date.now();
    let quiet = 0, was = "";
    while (quiet < 8) {
      await new Promise((s) => setTimeout(s, 5000));
      const st = (await invoke("chat_statuses")).find((x) => x.chatId === c.id)?.state ?? "idle";
      if (st !== was) console.log(`      ${Math.round((Date.now() - t0) / 1000)} s: ${(was = st)}`);
      const live = (await invoke("list_runs", { projectId: p0.id })).some((r) => !TERMINAL.includes(r.status));
      quiet = !live && (st === "idle" || st === "error") ? quiet + 1 : 0;
      if (Date.now() - t0 > RUN_TIMEOUT_MS) { await invoke("stop_turn", { chatId: c.id }).catch(() => {}); throw new Error(`still ${st}`); }
    }
    const runs = await invoke("list_runs", { projectId: p0.id });
    const o = await invoke("research_overview", { projectId: p0.id });
    const parts = (await invoke("get_messages", { chatId: c.id })).filter((m) => m.role === "assistant").flatMap((m) => m.parts);
    for (const r of runs) console.log(`      ${r.id} ${r.backend} gpu=${r.gpu} ${r.status} val_acc=${r.metrics.val_acc} ${r.command}`);
    for (const e of o.experiments) console.log(`      ${e.status} ${e.metric} ${e.change}`);
    // Asked for the GPU, it tries it. Kaggle's GPU queue can be hours long (December 2026), so a GPU run that waited
    // long may be stopped for a CPU one: then it must have been ended cleanly, never left on Kaggle.
    const gpuRuns = runs.filter((r) => r.backend === "kaggle" && r.gpu);
    assert(gpuRuns.length, "it never tried the GPU it was asked for");
    const good = gpuRuns.filter((r) => r.status === "succeeded");
    for (const r of good) assert((await runLog(r.id)).includes("device: cuda"), `${r.id} did not use the GPU`);
    for (const r of gpuRuns.filter((x) => x.status !== "succeeded")) {
      assert(r.status === "cancelled", `GPU run ${r.id} ended as ${r.status}: ${r.note ?? ""}`);
      assert(/removed from Kaggle|stopped/i.test(r.note ?? ""), `GPU run ${r.id} was not ended on Kaggle: ${r.note ?? ""}`);
    }
    const best = Math.max(...runs.filter((r) => r.status === "succeeded").map((r) => r.metrics.val_acc ?? 0));
    assert(best >= 0.93, `target not reached: best ${best}`);
    assert(toolCalls(parts, "update_plan").length > 0, "no plan was written");
    const kept = o.experiments.filter((e) => ["keep", "baseline"].includes(e.status));
    assert(kept.length, "nothing was recorded");
    for (const e of o.experiments.filter((x) => x.runId && x.status !== "crash")) {
      const m = runs.find((x) => x.id === e.runId)?.metrics.val_acc;
      assert(Math.abs(m - e.metric) < 1e-3, `experiment says ${e.metric}, its run ${m}`);
    }
    for (const r of runs) assert(!existsSync(join(DATA_DIR, "runs", r.id, "snapshot.zip")) && !existsSync(join(DATA_DIR, "runs", r.id, "kaggle", "snapshot.zip")), `${r.id} left a copy of the code`);
    return `${runs.length} runs (${good.length} finished on a GPU, ${gpuRuns.length - good.length} GPU runs stopped after queuing), best ${Math.max(...kept.map((e) => e.metric))}, folder before ${before.length} files, now ${readdirSync(dir).length}`;
  });
}

if (ONLY.includes("queue") && kaggleReady) {
  const p = await newProject("queue", makeProject("queue").dir, "kaggle");
  await check("queue", "later Kaggle runs wait for their turn, then run", async () => {
    const [a, b, c] = await Promise.all([1, 2, 3].map((n) => invoke("launch_run", { input: { projectId: p.id, backend: "kaggle", command: "python check.py", gpu: false, note: `queue ${n}` } })));
    const order = [a, b, c].sort((x, y) => x.createdAt - y.createdAt || (x.id < y.id ? -1 : 1));
    const held = (await Promise.all(order.slice(1).map((r) => invoke("get_run", { id: r.id })))).filter((r) => r.handle?.waiting);
    assert(held.length, "no run waited");
    assert(/^Waiting for its turn: queue \d( is still|, launched earlier,)/.test(held[0].note), held[0].note);
    // The last one is stopped while it waits: nothing of it reaches Kaggle.
    const stopped = await invoke("cancel_run", { id: order[2].id });
    assert(stopped.status === "cancelled" && !stopped.externalUrl, `${stopped.status} ${stopped.externalUrl ?? ""}`);
    const [x, y] = [await waitRun(order[0].id), await waitRun(order[1].id)];
    assert(x.status === "succeeded" && y.status === "succeeded", `${x.status} ${x.note}, ${y.status} ${y.note}`);
    assert(y.metrics.loss === 0.25, JSON.stringify(y.metrics));
    return `${held.length} waited; second pushed ${Math.round((y.handle.timing.pushedAt - x.handle.timing.pushedAt) / 1000)} s after the first`;
  });
}

// Stop a Kaggle run from Labmoss: the run's notebook is replaced by a CPU stub.
if (ONLY.includes("kstop") && kaggleReady) {
  const fx = makeProject("kaggle-stop");
  writeFileSync(join(fx.dir, "sleep.py"), 'import time\nprint("sleeping")\ntime.sleep(1200)\n');
  const pk = await newProject("kaggle stop", fx.dir, "kaggle");
  // Stop ends a run whether Kaggle still has it queued (its notebook is deleted, freeing the GPU slot) or it
  // is running (asked to stop and keep its files; a second Stop, or 6 minutes, ends the session).
  const stopCase = async (gpu) => {
    const r = await invoke("launch_run", { input: { projectId: pk.id, backend: "kaggle", command: "python sleep.py", gpu } });
    const t0 = Date.now();
    let cur = r;
    while (!cur.handle?.slug && Date.now() - t0 < 5 * 60_000) {
      await new Promise((s) => setTimeout(s, 5000));
      cur = await invoke("get_run", { id: r.id });
    }
    assert(cur.handle?.slug, `never pushed: ${cur.status} ${cur.note ?? ""}`);
    assert(typeof cur.handle?.timing?.pushedAt === "number", "no pushedAt in the run's timing");
    const s0 = Date.now();
    let stopped = await invoke("cancel_run", { id: r.id });
    const second = stopped.status !== "cancelled";
    if (second) {
      assert(stopped.status === "running" && stopped.handle?.stoppingAt, `after Stop: ${stopped.status} ${stopped.note ?? ""}`);
      await new Promise((s) => setTimeout(s, 20_000));
      stopped = await invoke("cancel_run", { id: r.id });
    }
    while (stopped.status !== "cancelled" && Date.now() - s0 < 8 * 60_000) {
      assert(!["succeeded", "failed", "lost"].includes(stopped.status), `ended as ${stopped.status}: ${stopped.note ?? ""}`);
      await new Promise((s) => setTimeout(s, 10_000));
      stopped = await invoke("get_run", { id: r.id });
    }
    assert(stopped.status === "cancelled", `status ${stopped.status}: ${stopped.note ?? ""}`);
    const took = Math.round((Date.now() - s0) / 1000);
    await new Promise((s) => setTimeout(s, 60_000));
    const after = await invoke("get_run", { id: r.id });
    assert(after.status === "cancelled", `the watcher changed it to ${after.status}`);
    return `${cur.handle.user}/${cur.handle.slug}: ${second ? "running, stopped by a second Stop" : "stopped"} in ${took} s (${after.note ?? ""})`;
  };
  await check("kstop", "a running Kaggle CPU run stops from the app", () => stopCase(false));
  if (flag("--kstop-gpu")) await check("kstop", "a queued Kaggle GPU run stops from the app and frees its slot", () => stopCase(true));
}

// Giving up on, deleting, or deleting the project of a live Kaggle run ends it on Kaggle first (a forgotten
// notebook would keep one of the account's two GPU sessions), and deleting tells no chat about it.
if (ONLY.includes("kforget") && kaggleReady) {
  const fx = makeProject("kaggle-forget");
  writeFileSync(join(fx.dir, "sleep.py"), 'import time\nprint("sleeping")\ntime.sleep(1200)\n');
  const pk = await newProject("kaggle forget", fx.dir, "kaggle");
  const chat = await newChat(pk.id, "auto", "E2E kforget");
  const sent = async (gpu, chatId = null) => {
    const r = await invoke("launch_run", { input: { projectId: pk.id, chatId, backend: "kaggle", command: "python sleep.py", gpu } });
    const t0 = Date.now();
    let cur = r;
    while (!cur.handle?.slug && Date.now() - t0 < 5 * 60_000) {
      await new Promise((s) => setTimeout(s, 5000));
      cur = await invoke("get_run", { id: r.id });
    }
    assert(cur.handle?.slug, `never pushed: ${cur.status} ${cur.note ?? ""}`);
    return cur;
  };
  await check("kforget", "Abandon ends a live Kaggle run on Kaggle", async () => {
    const r = await sent(flag("--kstop-gpu"));
    const t0 = Date.now();
    const after = await invoke("abandon_run", { id: r.id });
    const took = Math.round((Date.now() - t0) / 1000);
    assert(took <= 40, `Abandon took ${took} s`);
    assert(after.status === "cancelled", `status ${after.status}: ${after.note ?? ""}`);
    return `${r.handle.slug} ${r.status} -> ${after.status} in ${took} s (${after.note ?? ""})`;
  });
  await check("kforget", "Delete ends a live Kaggle run first and posts no notice", async () => {
    const r = await sent(false, chat.id);
    const t0 = Date.now();
    await invoke("delete_run", { id: r.id });
    const took = Math.round((Date.now() - t0) / 1000);
    const gone = await invoke("get_run", { id: r.id }).then(() => false, () => true);
    assert(gone, "the run is still there");
    await new Promise((s) => setTimeout(s, 3000));
    const notices = (await invoke("list_notices", { chatId: chat.id })).filter((n) => n.runId === r.id);
    assert(!notices.length, `notices for the deleted run: ${notices.map((n) => n.kind).join(", ")}`);
    return `${r.handle.slug} (${r.status}) deleted in ${took} s, no notice`;
  });
  await check("kforget", "Delete project ends its live Kaggle runs first", async () => {
    const fx2 = makeProject("kaggle-forget-proj");
    writeFileSync(join(fx2.dir, "sleep.py"), 'import time\nprint("sleeping")\ntime.sleep(1200)\n');
    const p2 = await newProject("kaggle forget project", fx2.dir, "kaggle");
    const r = await invoke("launch_run", { input: { projectId: p2.id, backend: "kaggle", command: "python sleep.py", gpu: false } });
    const t0 = Date.now();
    let cur = r;
    while (!cur.handle?.slug && Date.now() - t0 < 5 * 60_000) {
      await new Promise((s) => setTimeout(s, 5000));
      cur = await invoke("get_run", { id: r.id });
    }
    assert(cur.handle?.slug, `never pushed: ${cur.status} ${cur.note ?? ""}`);
    const s0 = Date.now();
    await invoke("delete_project", { id: p2.id });
    const took = Math.round((Date.now() - s0) / 1000);
    const gone = await invoke("get_run", { id: r.id }).then(() => false, () => true);
    assert(gone, "the project's run is still there");
    // Ending on Kaggle takes at least one API round trip; a delete that never contacted Kaggle returns at once.
    assert(took >= 1, `deleted in ${took} s: Kaggle was not asked`);
    return `${cur.handle.slug} (${cur.status}) ended and deleted with its project in ${took} s`;
  });
}

if (ONLY.includes("hf") && HF_REPO) {
  await check("hf", `push a run to ${HF_REPO}`, async () => {
    assert(localRunId, "needs the local suite's run");
    const r = await invoke("get_run", { id: localRunId });
    const proj = (await invoke("list_projects")).find((p) => p.id === r.projectId);
    await invoke("save_project", {
      input: { id: proj.id, name: proj.name, path: proj.path, runCommand: proj.runCommand, defaultBackend: proj.defaultBackend, settings: { ...proj.settings, hfRepo: HF_REPO } },
    });
    const url = await invoke("hf_push_run", { runId: localRunId, withOutputs: true });
    return url;
  });
}

// ---------- summary ----------

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (!failed.length && !flag("--keep")) {
  for (const id of created) await invoke("delete_project", { id }).catch(() => {});
}
ws.close();
process.exit(failed.length ? 1 : 0);
