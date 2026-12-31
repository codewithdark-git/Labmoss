//! The background process that owns one run on this PC, so training goes on when the Labmoss window
//! closes or crashes.
//!
//! It is Labmoss's own program, started as `labmoss-runner --run-host <run dir>` from a copy in the data
//! folder (an update can then replace the app while a run goes on). It opens no window and no database.
//! Everything passes through files in the run folder:
//!   host.json        what to run (written by the app; no tokens: those are in the environment)
//!   started          {"started_at", "run_id", "pid", "host_pid", "host_started_at"}
//!   output.jsonl     {"t": ms, "s": "whole lines"} per batch, so times stay right when read later
//!   heartbeat        unix ms, every few seconds: the last sign of life if the PC goes down
//!   cancel.request   {"grace_s", "ctrl_c"}: ask the command to end (Ctrl+C or Ctrl+Break), wait, then end it
//!   kill.request     end it now
//!   exit.json        {"exit_code", "ended_at", "cancelled", "error"?}, written last
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};

use anyhow::Context;
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;

use crate::compute::local::{pump, Lines};
use crate::db::now_ms;
use crate::proc::{self, Job};
use crate::shell::{self, Plan, Shell};

const FLAG: &str = "--run-host";
const FLUSH_EVERY: Duration = Duration::from_millis(200);
const HEARTBEAT_EVERY: Duration = Duration::from_secs(4);
/// After the command exits, wait this long for output held by processes it left behind.
const DRAIN_GRACE: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Spec {
    pub run_id: String,
    /// `Shell::label` of the plan.
    pub shell: String,
    pub text: String,
    pub program: String,
    pub cwd: PathBuf,
}

impl Spec {
    pub fn new(run_id: &str, plan: &Plan, cwd: &Path) -> Self {
        Spec { run_id: run_id.into(), shell: plan.shell.label().into(), text: plan.text.clone(), program: plan.program.clone(), cwd: cwd.into() }
    }

    fn plan(&self) -> Option<Plan> {
        let shell = [Shell::Cmd, Shell::PowerShell, Shell::Bash, Shell::Python, Shell::Program].into_iter().find(|s| s.label() == self.shell)?;
        Some(Plan { shell, text: self.text.clone(), program: self.program.clone() })
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct Started {
    /// Seconds, like the remote runner.
    pub started_at: f64,
    pub pid: u32,
    #[serde(default)]
    pub host_pid: u32,
    /// ms
    #[serde(default)]
    pub host_started_at: i64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Exit {
    #[serde(default)]
    pub exit_code: Option<i64>,
    pub ended_at: f64,
    #[serde(default)]
    pub cancelled: bool,
    /// The command could not be started at all.
    #[serde(default)]
    pub error: Option<String>,
}

pub fn read_json<T: serde::de::DeserializeOwned>(path: &Path) -> Option<T> {
    serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()
}

/// Write a file atomically (tmp + rename).
pub fn write_atomic(path: &Path, text: &str) -> anyhow::Result<()> {
    // The whole name plus .tmp: "cancel.request" and "cancel.x" must not share one.
    let tmp = path.with_file_name(format!("{}.tmp", path.file_name().unwrap_or_default().to_string_lossy()));
    std::fs::write(&tmp, text).with_context(|| format!("could not write {}", tmp.display()))?;
    std::fs::rename(&tmp, path).with_context(|| format!("could not write {}", path.display()))?;
    Ok(())
}

// ---------- the app's side ----------

/// The copy of this program that hosts runs. Its name differs from the app's, so an installer that
/// closes "labmoss.exe" leaves training alone, and its file is never the one being replaced.
fn runner_exe(data_dir: &Path) -> anyhow::Result<PathBuf> {
    let exe = std::env::current_exe()?;
    let m = std::fs::metadata(&exe)?;
    let built = m.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_secs()).unwrap_or(0);
    let bin = data_dir.join("bin");
    let name = format!("labmoss-runner-{}-{built:x}.exe", env!("CARGO_PKG_VERSION"));
    let to = bin.join(&name);
    // Two runs started together: the second waits for the copy that the first one makes.
    static COPY: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _one = COPY.lock().unwrap_or_else(|e| e.into_inner());
    if std::fs::metadata(&to).is_ok_and(|c| c.len() == m.len()) {
        return Ok(to);
    }
    std::fs::create_dir_all(&bin)?;
    remove_old_runners(&bin, &[&to, &exe]);
    let tmp = bin.join(format!("{name}.{}.tmp", std::process::id()));
    std::fs::copy(&exe, &tmp)?;
    std::fs::rename(&tmp, &to)?;
    Ok(to)
}

/// Remove the copies of earlier versions; one that still hosts a run cannot be removed, which is right. Not the
/// ones in `keep`, nor a copy (.tmp) that may be under way.
fn remove_old_runners(bin: &Path, keep: &[&Path]) {
    for e in std::fs::read_dir(bin).into_iter().flatten().flatten() {
        let (name, path) = (e.file_name().to_string_lossy().to_lowercase(), e.path());
        if name.starts_with("labmoss-runner-") && !name.ends_with(".tmp") && !keep.contains(&path.as_path()) {
            let _ = std::fs::remove_file(path);
        }
    }
}

/// The command that starts a host for `dir`; the caller adds the run's environment and then calls `spawn`.
pub fn command(data_dir: &Path, dir: &Path) -> anyhow::Result<tokio::process::Command> {
    let mut c = tokio::process::Command::new(runner_exe(data_dir)?);
    c.arg(FLAG).arg(dir).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).kill_on_drop(false);
    Ok(c)
}

/// Write the spec and start the host. Nothing runs when this fails.
pub fn spawn(cmd: &mut tokio::process::Command, dir: &Path, spec: &Spec) -> anyhow::Result<tokio::process::Child> {
    for f in ["started", "exit.json", "output.jsonl", "output.offset", "output.batch", "heartbeat", "cancel.request", "kill.request"] {
        let _ = std::fs::remove_file(dir.join(f));
    }
    write_atomic(&dir.join("host.json"), &serde_json::to_string(spec)?)?;
    // Closing asks the runs that have a host.json to end. One that closing missed must not start.
    if crate::lifecycle::quitting() {
        anyhow::bail!("Labmoss is closing");
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::Threading::{CREATE_BREAKAWAY_FROM_JOB, CREATE_NO_WINDOW};
        // Out of any job Labmoss itself is in: such a job could end the run with the app. Not every job
        // allows that; the run then still survives a normal close.
        cmd.creation_flags(CREATE_NO_WINDOW | CREATE_BREAKAWAY_FROM_JOB);
        if let Ok(c) = cmd.spawn() {
            return Ok(c);
        }
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd.spawn().context("the background process for this run did not start")
}

pub fn ask_to_stop(dir: &Path, grace_s: u64, ctrl_c: bool) -> anyhow::Result<()> {
    write_atomic(&dir.join("cancel.request"), &serde_json::json!({ "grace_s": grace_s, "ctrl_c": ctrl_c }).to_string())
}

/// Also when the run was deleted and its folder with it: the process still looks there.
pub fn kill_now(dir: &Path) -> anyhow::Result<()> {
    std::fs::create_dir_all(dir)?;
    write_atomic(&dir.join("kill.request"), "{}")
}

#[derive(Serialize, Deserialize)]
struct Chunk {
    t: i64,
    s: String,
}

/// Longest text of one line in output.jsonl, in bytes as written.
const MAX_LINE: usize = 512 * 1024;

/// `text` in pieces that take at most `max` bytes in JSON, cut after a line where one ends (a metric line must
/// stay whole), else between two characters.
fn pieces(text: &str, max: usize) -> Vec<&str> {
    let mut out = Vec::new();
    let (mut from, mut size, mut line_end) = (0, 0, 0);
    let cost = |c: char| match c {
        '"' | '\\' | '\n' | '\r' | '\t' => 2,
        c if (c as u32) < 0x20 => 6,
        c => c.len_utf8(),
    };
    for (i, c) in text.char_indices() {
        if size + cost(c) > max && i > from {
            let cut = if line_end > from { line_end } else { i };
            out.push(&text[from..cut]);
            size = text[cut..i].chars().map(cost).sum();
            from = cut;
        }
        size += cost(c);
        if c == '\n' {
            line_end = i + 1;
        }
    }
    if from < text.len() {
        out.push(&text[from..]);
    }
    out
}

/// New output since `offset`, as (time, text), and the offset after it. Batches that belong to one
/// stretch of time are kept apart: a metric's time is the time it was printed.
pub fn read_output(dir: &Path, offset: u64) -> (Vec<(i64, String)>, u64) {
    use std::io::{Read, Seek, SeekFrom};
    const MAX: u64 = 4 * 1024 * 1024;
    let Ok(mut f) = std::fs::File::open(dir.join("output.jsonl")) else { return (Vec::new(), offset) };
    let mut buf = Vec::new();
    if f.seek(SeekFrom::Start(offset)).is_err() {
        return (Vec::new(), offset);
    }
    // One line can be longer than MAX (written by an earlier version): read on until it ends, or it would hold
    // up everything after it.
    let end = loop {
        let before = buf.len();
        if (&f).take(MAX).read_to_end(&mut buf).is_err() || buf.len() == before {
            return (Vec::new(), offset);
        }
        if let Some(i) = buf[before..].iter().rposition(|b| *b == b'\n') {
            break before + i + 1;
        }
    };
    let out = buf[..end].split(|b| *b == b'\n').filter_map(|l| serde_json::from_slice::<Chunk>(l).ok()).map(|c| (c.t, c.s)).collect();
    (out, offset + end as u64)
}

/// The last time a run gave a sign of life (ms), from what it left in its folder.
pub fn last_sign(dir: &Path) -> Option<i64> {
    let last_t = |name: &str| -> Option<i64> {
        use std::io::{Read, Seek, SeekFrom};
        let mut f = std::fs::File::open(dir.join(name)).ok()?;
        let len = f.metadata().ok()?.len();
        f.seek(SeekFrom::Start(len.saturating_sub(64 * 1024))).ok()?;
        let mut buf = Vec::new();
        f.read_to_end(&mut buf).ok()?;
        let text = String::from_utf8_lossy(&buf);
        text.lines().rev().find_map(|l| serde_json::from_str::<serde_json::Value>(l).ok()?.get("t")?.as_i64())
    };
    let beat = std::fs::read_to_string(dir.join("heartbeat")).ok().and_then(|s| s.trim().parse().ok());
    [last_t("metrics.jsonl"), last_t("resources.jsonl"), last_t("output.jsonl"), beat].into_iter().flatten().max()
}

// ---------- the host's side ----------

/// Host a run if this process was started for that. Call before anything else in `main`.
pub fn run_if_asked() -> bool {
    let mut args = std::env::args_os().skip(1);
    if args.next().is_none_or(|a| a != FLAG) {
        return false;
    }
    if let Some(dir) = args.next().map(PathBuf::from) {
        host_blocking(&dir);
    }
    true
}

pub fn host_blocking(dir: &Path) {
    let Ok(rt) = tokio::runtime::Builder::new_current_thread().enable_all().build() else { return };
    let end = rt.block_on(host(dir));
    let receipt = match end {
        Ok((code, cancelled)) => serde_json::json!({ "exit_code": code, "ended_at": now_ms() as f64 / 1000.0, "cancelled": cancelled }),
        Err(e) => serde_json::json!({ "exit_code": null, "ended_at": now_ms() as f64 / 1000.0, "cancelled": false, "error": format!("{e:#}") }),
    };
    // The one thing the app waits for: worth a few tries on a full or busy disk.
    for _ in 0..20 {
        if write_atomic(&dir.join("exit.json"), &receipt.to_string()).is_ok() {
            break;
        }
        std::thread::sleep(Duration::from_millis(500));
    }
    // Reads still blocked on a pipe that a leftover process holds must not keep this process alive.
    rt.shutdown_background();
}

struct Output {
    file: Option<std::fs::File>,
}

impl Output {
    fn write(&mut self, text: &str) {
        if text.is_empty() {
            return;
        }
        let (t, text) = (now_ms(), crate::secrets::mask(text));
        // Room for the time and the names around the text.
        for s in pieces(&text, MAX_LINE - 64) {
            if let (Some(f), Ok(mut line)) = (self.file.as_mut(), serde_json::to_string(&Chunk { t, s: s.into() })) {
                line.push('\n');
                let _ = f.write_all(line.as_bytes());
            }
        }
    }
}

async fn host(dir: &Path) -> anyhow::Result<(i64, bool)> {
    let host_started_at = now_ms();
    let spec: Spec = read_json(&dir.join("host.json")).context("host.json is missing or damaged")?;
    let plan = spec.plan().context("unknown shell")?;
    for k in ["HF_TOKEN", "KAGGLE_KEY", "KAGGLE_API_TOKEN"] {
        if let Ok(v) = std::env::var(k) {
            crate::secrets::hide(&v);
        }
    }
    let mut out = Output { file: std::fs::OpenOptions::new().create(true).append(true).open(dir.join("output.jsonl")).ok() };
    // Stopped before the command began (Labmoss was closing, or this process was slow to start).
    if dir.join("kill.request").exists() {
        out.write("[labmoss] stopped before the command started\n");
        return Ok((-1, true));
    }
    proc::allow_ctrl_c();
    let job = Job::new();
    let mut cmd = shell::command(&plan, &dir.join("command.ps1")).map_err(|e| anyhow::anyhow!(e))?;
    cmd.current_dir(&spec.cwd).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(false);
    let mut child = shell::spawn(&mut cmd, plan.shell).await.map_err(|e| anyhow::anyhow!(e))?;
    let pid = child.id().unwrap_or(0);
    job.assign(pid);
    let started = serde_json::json!({
        "started_at": now_ms() as f64 / 1000.0, "run_id": spec.run_id, "pid": pid,
        "host_pid": std::process::id(), "host_started_at": host_started_at,
    });
    let _ = write_atomic(&dir.join("started"), &started.to_string());

    let (tx, mut rx) = mpsc::unbounded_channel::<(usize, Vec<u8>)>();
    if let Some(o) = child.stdout.take() {
        tokio::spawn(pump(o, 0, tx.clone()));
    }
    if let Some(e) = child.stderr.take() {
        tokio::spawn(pump(e, 1, tx.clone()));
    }
    drop(tx);

    let mut lines = Lines::default();
    let mut tick = tokio::time::interval(FLUSH_EVERY);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut beat: Option<Instant> = None;
    let mut code: Option<i64> = None;
    let mut exited: Option<Instant> = None;
    let mut open = true;
    // When the command was asked to stop, and until when it may save.
    let mut stop: Option<(Instant, Instant)> = None;
    let mut killed = false;
    loop {
        tokio::select! {
            m = rx.recv(), if open => match m {
                Some((i, b)) => lines.push(i, &b),
                None => open = false,
            },
            s = child.wait(), if code.is_none() => {
                code = Some(s.ok().and_then(|s| s.code()).map(i64::from).unwrap_or(-1));
                exited = Some(Instant::now());
            }
            _ = tick.tick() => {
                out.write(&lines.tick());
                if beat.is_none_or(|b| b.elapsed() >= HEARTBEAT_EVERY) {
                    beat = Some(Instant::now());
                    let _ = write_atomic(&dir.join("heartbeat"), &now_ms().to_string());
                }
                if !killed && dir.join("kill.request").exists() {
                    stop.get_or_insert((Instant::now(), Instant::now()));
                    killed = true;
                    out.write("\n[labmoss] ended at once\n");
                    job.terminate();
                }
                if stop.is_none() && code.is_none() && dir.join("cancel.request").exists() {
                    let ask: serde_json::Value = read_json(&dir.join("cancel.request")).unwrap_or_default();
                    let grace = ask.get("grace_s").and_then(|v| v.as_u64()).unwrap_or(60);
                    let ctrl_c = ask.get("ctrl_c").and_then(|v| v.as_bool()).unwrap_or(false);
                    stop = Some((Instant::now(), Instant::now() + Duration::from_secs(grace)));
                    let mut pids = vec![pid];
                    pids.extend(job.pids());
                    if grace > 0 && proc::press_ctrl(&pids, ctrl_c) {
                        out.write(&format!("\n[labmoss] asked the command to stop ({}); it has up to {grace} s to save\n", if ctrl_c { "Ctrl+C" } else { "Ctrl+Break" }));
                    } else {
                        killed = true;
                        job.terminate();
                    }
                }
                if let Some((_, until)) = stop.filter(|_| !killed) {
                    if Instant::now() >= until {
                        killed = true;
                        out.write("\n[labmoss] it did not end by itself in time, so it was ended\n");
                        job.terminate();
                    }
                }
            }
        }
        let Some(at) = exited else { continue };
        // A shell in front of the script ends at once, while the script may still be saving.
        let saving = stop.is_some() && !killed && job.active() > 0;
        if !saving && (!open || at.elapsed() >= DRAIN_GRACE) {
            break;
        }
    }
    out.write(&lines.finish());
    Ok((code.unwrap_or(-1), stop.is_some()))
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    fn dir() -> PathBuf {
        let d = std::env::temp_dir().join(crate::db::new_id("host"));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    /// The tests' own program as the host: pressing Ctrl+Break changes the console of the process that does it.
    #[test]
    fn host_entry() {
        if let Some(d) = std::env::var_os("LF_TEST_HOST_DIR") {
            host_blocking(Path::new(&d));
        }
    }

    fn start(d: &Path, script: &str) -> std::process::Child {
        std::fs::write(d.join("t.py"), script).unwrap();
        let plan = shell::plan_with("python -u t.py", None, false).unwrap();
        write_atomic(&d.join("host.json"), &serde_json::to_string(&Spec::new("run_t", &plan, d)).unwrap()).unwrap();
        proc::std_command(std::env::current_exe().unwrap())
            .args(["--exact", "run_host::tests::host_entry", "--nocapture"])
            .env("LF_TEST_HOST_DIR", d)
            .env("HF_TOKEN", "hf_secret_0123456789")
            .env("PYTHONUTF8", "1")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap()
    }

    fn until(what: &str, secs: u64, f: impl Fn() -> bool) {
        let t = Instant::now();
        while !f() {
            assert!(t.elapsed().as_secs() < secs, "timed out: {what}");
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    fn text(d: &Path) -> String {
        read_output(d, 0).0.into_iter().map(|c| c.1).collect()
    }

    #[test]
    fn output_exit_code_and_times_are_kept() {
        let d = dir();
        let mut h = start(&d, "import os,sys,time\nprint('é one', os.environ['HF_TOKEN'])\ntime.sleep(0.7)\nprint('two', file=sys.stderr)\nsys.exit(3)\n");
        until("exit", 30, || d.join("exit.json").exists());
        h.wait().unwrap();
        let (chunks, end) = read_output(&d, 0);
        let all: String = chunks.iter().map(|c| c.1.as_str()).collect();
        assert!(all.contains("é one [hidden token]") && all.contains("two"), "{all}");
        assert!(chunks.last().unwrap().0 - chunks[0].0 >= 400, "each batch has its own time");
        assert_eq!(read_output(&d, end), (vec![], end));
        let e: Exit = read_json(&d.join("exit.json")).unwrap();
        assert_eq!((e.exit_code, e.cancelled), (Some(3), false));
        assert!((last_sign(&d).unwrap() - now_ms()).abs() < 30_000);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_script_that_catches_the_signal_saves_its_file() {
        let d = dir();
        let mut h = start(&d, "import signal,time\ndef save(*a):\n    time.sleep(1)\n    open('saved.txt','w').write('ok')\n    raise SystemExit(0)\nsignal.signal(signal.SIGBREAK, save)\nprint('ready')\nwhile True: time.sleep(0.05)\n");
        until("ready", 30, || text(&d).contains("ready"));
        ask_to_stop(&d, 30, false).unwrap();
        until("exit", 30, || d.join("exit.json").exists());
        h.wait().unwrap();
        assert_eq!(std::fs::read_to_string(d.join("saved.txt")).unwrap(), "ok");
        let e: Exit = read_json(&d.join("exit.json")).unwrap();
        assert!(e.cancelled);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn ctrl_c_reaches_a_script_as_a_keyboard_interrupt() {
        let d = dir();
        let mut h = start(&d, "import time\nprint('ready')\ntry:\n    while True: time.sleep(0.05)\nexcept KeyboardInterrupt:\n    open('saved.txt','w').write('ok')\n");
        until("ready", 30, || text(&d).contains("ready"));
        ask_to_stop(&d, 30, true).unwrap();
        until("exit", 30, || d.join("exit.json").exists());
        h.wait().unwrap();
        assert_eq!(std::fs::read_to_string(d.join("saved.txt")).unwrap(), "ok");
        assert!(read_json::<Exit>(&d.join("exit.json")).unwrap().cancelled);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_script_that_ignores_the_signal_is_ended() {
        let d = dir();
        let mut h = start(&d, "import signal,subprocess,sys,time\nsignal.signal(signal.SIGBREAK, lambda *a: None)\np=subprocess.Popen([sys.executable,'-c','import signal,time;signal.signal(signal.SIGBREAK,lambda *a:None);time.sleep(120)'])\nprint('child', p.pid, flush=True)\nwhile True: time.sleep(0.05)\n");
        until("ready", 30, || text(&d).contains("child "));
        std::thread::sleep(Duration::from_millis(500));
        let t = Instant::now();
        ask_to_stop(&d, 2, false).unwrap();
        until("exit", 30, || d.join("exit.json").exists());
        h.wait().unwrap();
        assert!(t.elapsed() >= Duration::from_secs(2));
        let child: u32 = text(&d).split("child ").nth(1).unwrap().split_whitespace().next().unwrap().parse().unwrap();
        use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};
        let mut sys = System::new();
        sys.refresh_processes_specifics(ProcessesToUpdate::Some(&[Pid::from_u32(child)]), true, ProcessRefreshKind::new());
        assert!(sys.process(Pid::from_u32(child)).is_none(), "its child process ended too");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_huge_batch_does_not_hold_up_what_comes_after() {
        let d = dir();
        let mut out = Output { file: std::fs::OpenOptions::new().create(true).append(true).open(d.join("output.jsonl")).ok() };
        let long = "é\u{1}".repeat(900_000);
        let lines = "::lf:: {\"step\": 1, \"loss\": 0.5}\n".repeat(150_000);
        out.write(&long);
        out.write(&lines);
        out.write("after\n");
        let raw = std::fs::read(d.join("output.jsonl")).unwrap();
        assert!(raw.split(|b| *b == b'\n').all(|l| l.len() < MAX_LINE), "every line stays short");
        let (mut all, mut at) = (Vec::new(), 0);
        loop {
            let (c, next) = read_output(&d, at);
            if next == at {
                break;
            }
            all.extend(c);
            at = next;
        }
        assert_eq!(at, raw.len() as u64);
        assert!(all.iter().filter(|c| c.1.starts_with("::lf::")).all(|c| c.1.ends_with("}\n")), "metric lines stay whole");
        assert!(all.into_iter().map(|c| c.1).collect::<String>() == format!("{long}{lines}after\n"));
        // One line over the size of a read, and one that is not finished yet.
        let big = "x".repeat(9 * 1024 * 1024);
        std::fs::write(d.join("output.jsonl"), format!("{{\"t\":1,\"s\":\"{big}\"}}\n{{\"t\":2,\"s\":\"y")).unwrap();
        let (c, next) = read_output(&d, 0);
        assert!(c.len() == 1 && c[0].1.len() == big.len());
        assert_eq!(read_output(&d, next), (vec![], next));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn old_runners_go_but_not_the_one_in_use_or_a_copy_under_way() {
        let d = dir();
        for n in ["labmoss-runner-0.6.1-a.exe", "labmoss-runner-0.6.2-b.exe", "labmoss-runner-0.6.2-c.exe.7.tmp", "other.exe"] {
            std::fs::write(d.join(n), "").unwrap();
        }
        remove_old_runners(&d, &[&d.join("labmoss-runner-0.6.2-b.exe")]);
        let mut left: Vec<_> = std::fs::read_dir(&d).unwrap().flatten().map(|e| e.file_name().into_string().unwrap()).collect();
        left.sort();
        assert_eq!(left, ["labmoss-runner-0.6.2-b.exe", "labmoss-runner-0.6.2-c.exe.7.tmp", "other.exe"]);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_run_stopped_before_its_command_began_never_starts() {
        let d = dir();
        let plan = shell::plan_with("python -c \"open('ran.txt','w')\"", None, false).unwrap();
        write_atomic(&d.join("host.json"), &serde_json::to_string(&Spec::new("run_t", &plan, &d)).unwrap()).unwrap();
        kill_now(&d).unwrap();
        host_blocking(&d);
        assert!(read_json::<Exit>(&d.join("exit.json")).unwrap().cancelled);
        assert!(!d.join("started").exists() && !d.join("ran.txt").exists());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_command_that_cannot_start_says_so() {
        let d = dir();
        let plan = Plan { shell: Shell::Program, text: String::new(), program: "no-such-program-lf".into() };
        write_atomic(&d.join("host.json"), &serde_json::to_string(&Spec::new("run_t", &plan, &d)).unwrap()).unwrap();
        host_blocking(&d);
        let e: Exit = read_json(&d.join("exit.json")).unwrap();
        assert!(e.error.unwrap().contains("not found") && e.exit_code.is_none());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn the_last_sign_of_life_is_the_newest_time_written() {
        let d = dir();
        assert_eq!(last_sign(&d), None);
        std::fs::write(d.join("metrics.jsonl"), "{\"step\":1,\"key\":\"loss\",\"value\":1.0,\"t\":1000}\n{\"step\":2,\"key\":\"loss\",\"value\":null,\"t\":5000}\n").unwrap();
        std::fs::write(d.join("resources.jsonl"), "{\"t\":7000,\"source\":\"local\"}\n{\"t\":90").unwrap();
        assert_eq!(last_sign(&d), Some(7000));
        std::fs::write(d.join("heartbeat"), "9000").unwrap();
        assert_eq!(last_sign(&d), Some(9000));
        let _ = std::fs::remove_dir_all(&d);
    }
}
