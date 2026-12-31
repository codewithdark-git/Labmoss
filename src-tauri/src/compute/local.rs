//! local compute backend. See compute/mod.rs for the backend contract.
//!
//! The command runs in the project folder through `shell` (cmd.exe or PowerShell, the same
//! Python and environment as the agent's own commands). Runs that may use the GPU start one
//! at a time; later ones wait as "queued". stdout and stderr are read
//! concurrently and appended to the run log in ~200 ms batches (whole lines, so
//! `::lf::` metric lines are never split). Receipts in the run dir follow the
//! runner protocol: `started`, then `exit.json` written atomically.
//!
//! A run belongs to its own background process (`run_host`), so it goes on when Labmoss closes and
//! `watch` connects to it again. Only when that process cannot be started does the run live inside
//! Labmoss, like the commands `run_shell` moved to the background, and end with it.
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{bail, Context};
use once_cell::sync::Lazy;
use tauri::AppHandle;
use tokio::io::AsyncReadExt;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::compute::{self, resources, Run, RunPatch};
use crate::db::{self, Project};
use crate::proc;
use crate::run_host::{self, write_atomic, Exit};
use crate::state::SharedState;
use crate::shell;

/// Runs whose cancel was requested by the user (consumed by the waiter).
static CANCEL_REQUESTED: Lazy<Mutex<HashSet<String>>> = Lazy::new(|| Mutex::new(HashSet::new()));

const FLUSH_EVERY: Duration = Duration::from_millis(200);
/// A partial line (no trailing newline yet) is flushed after this long, e.g. progress bars.
const PARTIAL_LINE_AFTER: Duration = Duration::from_secs(1);
/// After the main process exits, wait this long for pipes held by grandchildren.
const DRAIN_GRACE: Duration = Duration::from_secs(5);
/// Resource sampling interval for the run's process tree.
const SAMPLE_EVERY: Duration = Duration::from_secs(2);

pub async fn launch(app: AppHandle, st: SharedState, run: Run, project: Project) -> anyhow::Result<()> {
    let cwd = PathBuf::from(&project.path);
    if !cwd.is_dir() {
        bail!(
            "the project folder '{}' does not exist. Fix the folder in the project settings and launch again",
            project.path
        );
    }

    // The run works in the project folder itself: no copy of the code is made.
    let Some(ahead) = gpu_run_ahead(&st, &run) else {
        return start(app, st, run, project).await;
    };
    // The GPU is taken: wait for it without holding up the caller.
    let note = |id: &str| format!("Waiting for the GPU: {id} is using it");
    compute::append_log(&app, &st, &run.id, &format!("[labmoss] {} (one GPU run at a time on this PC)\n", note(&ahead)));
    compute::update_run(&app, &st, &run.id, RunPatch { status: Some("queued".into()), note: Some(note(&ahead)), ..Default::default() })?;
    let token = compute::watcher_token(&st, &run.id);
    tauri::async_runtime::spawn(async move {
        let mut shown = ahead;
        loop {
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_secs(2)) => {}
                _ = token.cancelled() => return,
            }
            // Cancelled, deleted or quitting while it waited.
            if crate::lifecycle::quitting() || !compute::get_run(&st, &run.id).is_ok_and(|r| !r.is_terminal()) {
                CANCEL_REQUESTED.lock().unwrap().remove(&run.id);
                st.run_watchers.lock().unwrap().remove(&run.id);
                return;
            }
            match gpu_run_ahead(&st, &run) {
                Some(id) if id == shown => {}
                Some(id) => {
                    let _ = compute::update_run(&app, &st, &run.id, RunPatch { note: Some(note(&id)), ..Default::default() });
                    shown = id;
                }
                None => break,
            }
        }
        let _ = compute::update_run(&app, &st, &run.id, RunPatch {
            note: Some(compute::run_label(&run).unwrap_or_default()),
            ..Default::default()
        });
        if let Err(e) = start(app.clone(), st.clone(), run.clone(), project).await {
            compute::append_log(&app, &st, &run.id, &format!("\n[labmoss] launch failed: {e:#}\n"));
            let _ = compute::update_run(&app, &st, &run.id, RunPatch {
                status: Some("failed".into()),
                note: Some(format!("launch failed: {e}")),
                ..Default::default()
            });
        }
    });
    Ok(())
}

/// The earlier local run that has the GPU, if `run` needs it too. Background commands do not
/// count (a server left running would block every run), nor does a PC without an NVIDIA GPU.
fn gpu_run_ahead(st: &SharedState, run: &Run) -> Option<String> {
    if !run.gpu || !compute::telemetry::has_gpu() {
        return None;
    }
    let active = compute::list_active_runs(st).unwrap_or_default();
    first_ahead(&active, run).map(|r| compute::run_label(r).unwrap_or_else(|| r.id.clone()))
}

fn first_ahead<'a>(active: &'a [Run], run: &Run) -> Option<&'a Run> {
    active
        .iter()
        .filter(|r| {
            r.backend == "local"
                && r.gpu
                && r.id != run.id
                && r.handle.get("background").and_then(|b| b.as_bool()) != Some(true)
                && (r.created_at, &r.id) < (run.created_at, &run.id)
        })
        .min_by_key(|r| (r.created_at, r.id.clone()))
}

const CHECK_PY: &str = include_str!("../../assets/lf_check.py");
/// The checks before a run never hold it up longer than this.
const PREFLIGHT_SECS: u64 = 30;

/// Problems worth knowing before a local run starts (missing packages, a CPU-only PyTorch,
/// little free GPU memory or disk). Only reported: the run starts anyway.
async fn preflight(st: &SharedState, run: &Run, cwd: &Path, dir: &Path) -> Vec<String> {
    let mut out = Vec::new();
    let (s, c) = (st.clone(), cwd.to_path_buf());
    let py = tokio::task::spawn_blocking(move || shell::project_python(&s, &c)).await.ok().flatten();
    let script = python_script(&run.command);
    match py {
        None if run.command.contains("python") => out.push("no Python was found on this PC; set one in Settings".to_string()),
        Some(py) => {
            let check = dir.join("lf_check.py");
            if std::fs::write(&check, CHECK_PY).is_ok() {
                let mut c = proc::command(&py);
                c.arg(&check)
                    .arg(script.unwrap_or_default())
                    .args([if run.gpu { "1" } else { "0" }, if compute::telemetry::has_gpu() { "1" } else { "0" }])
                    .current_dir(cwd)
                    .env("PYTHONIOENCODING", "utf-8")
                    .env("PYTHONDONTWRITEBYTECODE", "1")
                    .stdin(Stdio::null())
                    .kill_on_drop(true);
                if let Ok(Ok(o)) = tokio::time::timeout(Duration::from_secs(15), c.output()).await {
                    out.extend(String::from_utf8_lossy(&o.stdout).lines().map(str::trim).filter(|l| !l.is_empty()).map(str::to_string));
                }
                let _ = std::fs::remove_file(&check);
            }
        }
        None => {}
    }
    if run.gpu {
        if let Some((free, total)) = compute::telemetry::gpu_free_mb() {
            if total > 0.0 && free < total * 0.5 {
                out.push(format!("only {:.1} of {:.1} GB GPU memory is free; another program is using the GPU", free / 1024.0, total / 1024.0));
            }
        }
    }
    if let Some(free) = free_disk_async(cwd).await.filter(|f| *f < 5 * 1024 * 1024 * 1024) {
        out.push(format!("only {:.1} GB free on the project's disk", free as f64 / 1_073_741_824.0));
    }
    out
}

/// The script of a plain `python [flags] script.py …` command. None when other commands run
/// before it (they may install what it needs).
fn python_script(command: &str) -> Option<String> {
    let c = command.trim();
    if c.contains(['&', '|', ';', '\n', '"', '\'']) {
        return None;
    }
    let mut words = c.split_whitespace();
    let prog = words.next()?.to_ascii_lowercase();
    if !matches!(prog.trim_end_matches(".exe"), "python" | "python3" | "py") {
        return None;
    }
    words.find(|w| !w.starts_with('-')).filter(|w| w.ends_with(".py")).map(str::to_string)
}

/// Free bytes on the disk that holds `path`. Asks about that one disk only: listing every drive
/// can hang for minutes on a sleeping or disconnected drive.
#[cfg(windows)]
pub fn free_disk(path: &Path) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt;
    // The nearest folder that exists (a datasets folder may not be made yet).
    let dir = path.ancestors().find(|p| p.is_dir())?;
    let wide: Vec<u16> = dir.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    let mut free: u64 = 0;
    let ok = unsafe {
        windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW(wide.as_ptr(), &mut free, std::ptr::null_mut(), std::ptr::null_mut())
    };
    (ok != 0).then_some(free)
}

#[cfg(not(windows))]
pub fn free_disk(path: &Path) -> Option<u64> {
    let p = path.to_string_lossy().to_ascii_lowercase();
    sysinfo::Disks::new_with_refreshed_list()
        .iter()
        .filter(|d| p.starts_with(&d.mount_point().to_string_lossy().to_ascii_lowercase()))
        .max_by_key(|d| d.mount_point().as_os_str().len())
        .map(|d| d.available_space())
}

/// `free_disk` off the async threads, given up after a few seconds.
pub async fn free_disk_async(path: &Path) -> Option<u64> {
    let p = path.to_path_buf();
    tokio::time::timeout(Duration::from_secs(3), tokio::task::spawn_blocking(move || free_disk(&p))).await.ok()?.ok()?
}

/// A run deleted while it was starting: the checks and their log lines made its folder again.
fn clear_deleted(st: &SharedState, id: &str) {
    if compute::valid_run_id(id) && compute::is_deleted(st, id) {
        let _ = std::fs::remove_dir_all(st.run_dir(id));
    }
}

/// Start the process and hand it to the supervisor.
async fn start(app: AppHandle, st: SharedState, run: Run, project: Project) -> anyhow::Result<()> {
    let cwd = PathBuf::from(&project.path);
    let dir = compute::run_dir(&st, &run.id);
    compute::append_log(&app, &st, &run.id, "[labmoss] checking this PC (Python, packages, GPU, free disk)\n");
    match tokio::time::timeout(Duration::from_secs(PREFLIGHT_SECS), preflight(&st, &run, &cwd, &dir)).await {
        Ok(warnings) => {
            for w in warnings {
                compute::append_log(&app, &st, &run.id, &format!("[labmoss] check: {w}\n"));
            }
        }
        Err(_) => compute::append_log(
            &app,
            &st,
            &run.id,
            &format!("[labmoss] the checks took over {PREFLIGHT_SECS} s, so they were skipped; starting the run anyway\n"),
        ),
    }
    let plan = shell::plan(&run.command, run.handle.get("shell").and_then(|s| s.as_str())).map_err(|e| anyhow::anyhow!(e))?;
    let no_tokens = run.handle.get("noTokens").and_then(|v| v.as_bool()) == Some(true);
    if no_tokens {
        compute::append_log(&app, &st, &run.id, "[labmoss] the agent started this run without asking, so it does not get your Hugging Face or Kaggle tokens\n");
    }
    if let Some((path, step)) = crate::resume::of(&run) {
        compute::append_log(&app, &st, &run.id, &format!("[labmoss] continuing from step {step}: {path}\n"));
    }
    compute::append_log(
        &app,
        &st,
        &run.id,
        &format!(
            "[labmoss] run {} starting: {}\n[labmoss] shell: {}, folder: {}{}\n",
            run.id,
            run.command,
            plan.shell.label(),
            cwd.display(),
            if run.gpu { "" } else { "  (GPU hidden: CUDA_VISIBLE_DEVICES=-1)" }
        ),
    );

    // Stopped, given up on or deleted during the snapshot or the checks: start nothing.
    if !compute::is_live(&st, &run.id) {
        CANCEL_REQUESTED.lock().unwrap().remove(&run.id);
        clear_deleted(&st, &run.id);
        return Ok(());
    }
    let host = start_host(&app, &st, &run, &cwd, &dir, &plan).await;
    // Stopped while its own process was starting.
    if matches!(host, Err(HostError::NoHost(_))) && (crate::lifecycle::quitting() || !compute::is_live(&st, &run.id)) {
        CANCEL_REQUESTED.lock().unwrap().remove(&run.id);
        clear_deleted(&st, &run.id);
        return Ok(());
    }
    match host {
        Ok(()) => return Ok(()),
        Err(HostError::Command(e)) => bail!(e),
        Err(HostError::NoHost(e)) => compute::append_log(
            &app,
            &st,
            &run.id,
            &format!("[labmoss] this run could not get its own background process ({e:#}), so it ends when Labmoss closes\n"),
        ),
    }
    // It lives in Labmoss from here on, so the next start must not look for its own process.
    let _ = std::fs::remove_file(dir.join("host.json"));
    let mut cmd = shell::command(&plan, &dir.join("command.ps1")).map_err(|e| anyhow::anyhow!(e))?;
    set_run_env(&mut cmd, &st, &run, &cwd, &dir).await;
    cmd.current_dir(&cwd).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(false);
    let mut child = shell::spawn(&mut cmd, plan.shell).await.map_err(|e| anyhow::anyhow!(e))?;
    let pid = child.id().unwrap_or(0);
    proc::tie_to_app(Some(pid));
    shell::track(Some(pid));
    let started_at = db::now_ms();
    let token = compute::watcher_token(&st, &run.id);
    // The process is live from here on: problems below are logged, never returned,
    // so the waiter always finalizes the run.
    if let Err(e) = write_atomic(
        &dir.join("started"),
        &serde_json::json!({ "started_at": started_at as f64 / 1000.0, "run_id": run.id, "pid": pid }).to_string(),
    ) {
        compute::append_log(&app, &st, &run.id, &format!("[labmoss] could not write the started receipt: {e:#}\n"));
    }
    match compute::update_run(&app, &st, &run.id, RunPatch {
        status: Some("running".into()),
        handle: Some({
            let mut h = run.handle.clone();
            h["pid"] = serde_json::json!(pid);
            h
        }),
        started_at: Some(started_at),
        ..Default::default()
    }) {
        // Stopped in the instant between the check and the start: the supervisor ends the tree.
        Ok(r) if r.is_terminal() => token.cancel(),
        Ok(_) => {}
        Err(_) if compute::is_deleted(&st, &run.id) => token.cancel(),
        Err(e) => compute::append_log(&app, &st, &run.id, &format!("[labmoss] could not record the run as running: {e:#}\n")),
    }

    // Readers → batcher → append_log.
    let (tx, rx) = mpsc::unbounded_channel::<(usize, Vec<u8>)>();
    let mut readers = Vec::new();
    if let Some(out) = child.stdout.take() {
        readers.push(tauri::async_runtime::spawn(pump(out, 0, tx.clone())));
    }
    if let Some(err) = child.stderr.take() {
        readers.push(tauri::async_runtime::spawn(pump(err, 1, tx.clone())));
    }
    drop(tx);
    supervise(app, st, run.id.clone(), child, pid, token, rx, readers);
    Ok(())
}

/// What a run's command finds in its environment, tokens included.
async fn set_run_env(cmd: &mut tokio::process::Command, st: &SharedState, run: &Run, cwd: &Path, dir: &Path) {
    shell::set_env(cmd, st, cwd).await;
    if run.handle.get("noTokens").and_then(|v| v.as_bool()) != Some(true) {
        cmd.envs(shell::account_env(st));
    }
    cmd.env("LF_RUN_ID", &run.id).env("LF_OUT", dir);
    if let Some((path, step)) = crate::resume::of(run) {
        cmd.env("LF_RESUME_FROM", path).env("LF_START_STEP", step.to_string());
    }
    if !run.gpu {
        cmd.env("CUDA_VISIBLE_DEVICES", "-1");
    }
}

// ---------- runs in their own background process ----------

enum HostError {
    /// The background process did not start and nothing ran.
    NoHost(anyhow::Error),
    /// It started, but the command itself could not.
    Command(String),
}

/// How long a new background process may take to start its command (a first start is scanned by antivirus).
const HOST_START: Duration = Duration::from_secs(60);

/// How long one that is still starting may take to end itself.
const HOST_STOP: Duration = Duration::from_secs(10);

/// Whether the run goes on when Labmoss closes.
pub fn is_hosted(run: &Run) -> bool {
    run.handle.get("hosted").and_then(|v| v.as_bool()) == Some(true)
}

fn merged(handle: &serde_json::Value, add: serde_json::Value) -> serde_json::Value {
    let mut h = if handle.is_object() { handle.clone() } else { serde_json::json!({}) };
    for (k, v) in add.as_object().into_iter().flatten() {
        h[k] = v.clone();
    }
    h
}

async fn start_host(app: &AppHandle, st: &SharedState, run: &Run, cwd: &Path, dir: &Path, plan: &shell::Plan) -> Result<(), HostError> {
    let (data, d) = (st.data_dir.clone(), dir.to_path_buf());
    // Copies the program the first time, which can take a moment.
    let cmd = tokio::task::spawn_blocking(move || run_host::command(&data, &d)).await;
    let mut cmd = cmd.map_err(|e| HostError::NoHost(e.into()))?.map_err(HostError::NoHost)?;
    set_run_env(&mut cmd, st, run, cwd, dir).await;
    // Copying the program and reading the environment took a moment.
    if crate::lifecycle::quitting() || !compute::is_live(st, &run.id) {
        return Err(HostError::NoHost(anyhow::anyhow!("the run was stopped")));
    }
    let mut host = run_host::spawn(&mut cmd, dir, &run_host::Spec::new(&run.id, plan, cwd)).map_err(HostError::NoHost)?;
    wait_started(&mut host, dir, || compute::is_live(st, &run.id), HOST_STOP).await?;
    // Deleted in that time, and with it maybe the files that say which process it is: only here it is still known.
    if compute::is_deleted(st, &run.id) {
        end_host(&mut host, dir, HOST_STOP).await;
        let _ = std::fs::remove_dir_all(dir);
        return Ok(());
    }
    let token = compute::watcher_token(st, &run.id);
    connect(app.clone(), st.clone(), run.id.clone(), token);
    Ok(())
}

/// End a background process that this app started, and with it everything it runs.
async fn end_host(host: &mut tokio::process::Child, dir: &Path, wait: Duration) {
    let _ = run_host::kill_now(dir);
    if tokio::time::timeout(wait, host.wait()).await.is_err() {
        let _ = host.kill().await;
    }
}

/// Its own process was started just before Labmoss closed, and is not known as such: it must not go on unseen.
fn end_unknown_host(dir: &Path) {
    if dir.join("host.json").exists() {
        let _ = run_host::kill_now(dir);
    }
}

/// Wait until the background process has started its command, or has ended. `live`: the run is still wanted.
async fn wait_started(host: &mut tokio::process::Child, dir: &Path, live: impl Fn() -> bool, stop_wait: Duration) -> Result<(), HostError> {
    let since = Instant::now();
    let mut stopped: Option<Instant> = None;
    while !dir.join("started").exists() && !dir.join("exit.json").exists() {
        // Stopped or deleted meanwhile: the process ends itself, or is ended when it does not answer.
        if stopped.is_none() && !live() {
            stopped = Some(Instant::now());
        }
        // Again when it is gone: deleting a run also removes files from this folder.
        if stopped.is_some() && !dir.join("kill.request").exists() {
            let _ = run_host::kill_now(dir);
        }
        if stopped.is_some_and(|t| t.elapsed() > stop_wait) {
            let _ = host.kill().await;
            return Err(HostError::NoHost(anyhow::anyhow!("the run was stopped")));
        }
        let dead = matches!(host.try_wait(), Ok(Some(_)));
        if dead && !dir.join("started").exists() && !dir.join("exit.json").exists() {
            return Err(HostError::NoHost(anyhow::anyhow!("it ended at once")));
        }
        if since.elapsed() > HOST_START {
            let _ = host.kill().await;
            return Err(HostError::NoHost(anyhow::anyhow!("it did not answer within {} s", HOST_START.as_secs())));
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    if let Some(e) = run_host::read_json::<run_host::Exit>(&dir.join("exit.json")).and_then(|x| x.error) {
        return Err(HostError::Command(e));
    }
    Ok(())
}

/// Written before a batch of output goes into the log: where the batch ends, and how long the files were.
#[derive(serde::Serialize, serde::Deserialize)]
struct Batch {
    next: u64,
    log: u64,
    metrics: u64,
}

fn file_len(p: &Path) -> u64 {
    std::fs::metadata(p).map(|m| m.len()).unwrap_or(0)
}

fn begin_batch(dir: &Path, next: u64) {
    let b = Batch { next, log: file_len(&dir.join("run.log")), metrics: file_len(&dir.join("metrics.jsonl")) };
    let _ = write_atomic(&dir.join("output.batch"), &serde_json::to_string(&b).unwrap_or_default());
}

/// Labmoss ended between writing a batch and noting that it was done: take it out again, since it is read once
/// more from `offset`. Returns whether something was cut.
fn undo_half_batch(dir: &Path, offset: u64) -> bool {
    let Some(b) = run_host::read_json::<Batch>(&dir.join("output.batch")).filter(|b| b.next > offset) else { return false };
    let mut cut = false;
    for (name, len) in [("run.log", b.log), ("metrics.jsonl", b.metrics)] {
        let p = dir.join(name);
        // Never longer than it is: that would fill it with zeros.
        if file_len(&p) > len {
            cut |= std::fs::OpenOptions::new().write(true).open(&p).and_then(|f| f.set_len(len)).is_ok();
        }
    }
    let _ = std::fs::remove_file(dir.join("output.batch"));
    cut
}

/// Follow a run that lives in its own process: record it as running, bring its output into the log (also
/// what it printed while Labmoss was closed, with the times it was printed) and settle it when it ends.
fn connect(app: AppHandle, st: SharedState, run_id: String, token: CancellationToken) {
    let dir = compute::run_dir(&st, &run_id);
    let at = dir.join("output.offset");
    let mut offset: u64 = std::fs::read_to_string(&at).ok().and_then(|s| s.trim().parse().ok()).unwrap_or(0);
    // Before anything is added to the log.
    if undo_half_batch(&dir, offset) {
        // Points and facts are worked out again from the shorter file.
        compute::forget_metrics(&run_id);
    }
    let started: Option<run_host::Started> = run_host::read_json(&dir.join("started"));
    let (pid, host_pid) = started.as_ref().map(|s| (s.pid, s.host_pid)).unwrap_or((0, 0));
    if let (Some(s), Ok(now)) = (&started, compute::get_run(&st, &run_id)) {
        let at = (s.started_at * 1000.0) as i64;
        match compute::update_run(&app, &st, &run_id, RunPatch {
            status: Some("running".into()),
            handle: Some(merged(&now.handle, serde_json::json!({ "hosted": true, "pid": pid, "hostPid": host_pid }))),
            started_at: now.started_at.is_none().then_some(at),
            ..Default::default()
        }) {
            // Stopped in the instant between the check and the start.
            Ok(r) if r.is_terminal() => token.cancel(),
            Err(_) if compute::is_deleted(&st, &run_id) => token.cancel(),
            Err(e) => compute::append_log(&app, &st, &run_id, &format!("[labmoss] could not record the run as running: {e:#}\n")),
            _ => {}
        }
    } else if compute::is_deleted(&st, &run_id) {
        // Deleted while its process was starting: that must not train on with nobody watching.
        token.cancel();
    }
    let host_started = started.as_ref().map(|s| s.host_started_at).unwrap_or(0);
    let stop_sampler = spawn_resource_sampler(app.clone(), st.clone(), run_id.clone(), started.as_ref().map(sampled_pid).unwrap_or(0));
    tauri::async_runtime::spawn(async move {
        let mut looked = Instant::now();
        let mut killed: Option<Instant> = None;
        let exit = loop {
            if crate::lifecycle::quitting() {
                stop_sampler.store(true, Ordering::SeqCst);
                return; // the next start goes on from the saved offset
            }
            // Asked before the output is read: what was printed before the end is then all there.
            let exit: Option<run_host::Exit> = run_host::read_json(&dir.join("exit.json"));
            let gone = exit.is_none() && looked.elapsed() > Duration::from_secs(3) && {
                looked = Instant::now();
                // Deleted without a word to this watcher (in the moment it took over from the start).
                if compute::is_deleted(&st, &run_id) {
                    token.cancel();
                }
                !tokio::task::spawn_blocking(move || host_alive(host_pid, host_started)).await.unwrap_or(true) && !dir.join("exit.json").exists()
            };
            loop {
                let (chunks, next) = run_host::read_output(&dir, offset);
                if next == offset {
                    break;
                }
                if compute::get_run(&st, &run_id).is_ok() {
                    begin_batch(&dir, next);
                    compute::append_log_timed(&app, &st, &run_id, &chunks);
                    let _ = write_atomic(&at, &next.to_string());
                } else if !compute::is_deleted(&st, &run_id) {
                    // Not readable right now: this output is read again, or by the next start.
                    if crate::lifecycle::quitting() {
                        stop_sampler.store(true, Ordering::SeqCst);
                        return;
                    }
                    tokio::time::sleep(Duration::from_secs(1)).await;
                    continue;
                }
                offset = next;
                tokio::task::yield_now().await;
            }
            if exit.is_some() || gone {
                break exit;
            }
            if token.is_cancelled() {
                let since = *killed.get_or_insert_with(Instant::now);
                // Again when it is gone: deleting a run also removes files from this folder.
                if !dir.join("kill.request").exists() {
                    let _ = run_host::kill_now(&dir);
                }
                if since.elapsed() > HOST_STOP {
                    killed = Some(Instant::now());
                    let _ = tokio::task::spawn_blocking(move || {
                        if host_alive(host_pid, host_started) {
                            proc::kill_tree(host_pid);
                        }
                    })
                    .await;
                }
            }
            tokio::time::sleep(FLUSH_EVERY).await;
        };
        stop_sampler.store(true, Ordering::SeqCst);
        // Deleted while running: leave nothing behind.
        let run = loop {
            match compute::get_run(&st, &run_id) {
                Ok(r) => break r,
                Err(_) if compute::is_deleted(&st, &run_id) => {
                    st.run_watchers.lock().unwrap().remove(&run_id);
                    let _ = std::fs::remove_dir_all(st.run_dir(&run_id));
                    return;
                }
                // Not readable right now: its files stay, and it is asked again, if need be by the next start.
                Err(_) if crate::lifecycle::quitting() => return,
                Err(_) => tokio::time::sleep(Duration::from_secs(1)).await,
            }
        };
        settle(&app, &st, &run, &dir, exit);
        st.run_watchers.lock().unwrap().remove(&run_id);
    });
}

/// Record how a run in its own process ended. `exit` is None when that process is gone without a word:
/// the PC went down, or something ended it.
fn settle(app: &AppHandle, st: &SharedState, run: &Run, dir: &Path, exit: Option<run_host::Exit>) {
    let ended = run.is_terminal();
    // Before anything is logged below: a log line is not a sign of life.
    let last = run_host::last_sign(dir).or(run.started_at).unwrap_or(run.created_at);
    let why = run.handle.get("stopReason").and_then(|v| v.as_str());
    let (status, code, ended_at, note, line) = match &exit {
        Some(Exit { cancelled: true, exit_code, ended_at, .. }) => {
            let code = exit_code.unwrap_or(-1);
            ("cancelled", *exit_code, (*ended_at * 1000.0) as i64, Some(why.unwrap_or("cancelled by user")), format!("cancelled (exit code {code})"))
        }
        Some(x) => {
            let code = x.exit_code.unwrap_or(-1);
            (final_status(code, false), Some(code), (x.ended_at * 1000.0) as i64, x.error.as_deref(), format!("exited with code {code}"))
        }
        None => ("cancelled", None, last, Some(why.unwrap_or(STOPPED_BY_CLOSE)), STOPPED_BY_CLOSE.to_string()),
    };
    compute::append_log(app, st, &run.id, &format!("\n[labmoss] {line}\n"));
    let _ = compute::update_run(app, st, &run.id, RunPatch {
        // Given up on or stopped by other means first: that status stays.
        status: (!ended).then(|| status.into()),
        exit_code: code,
        note: note.filter(|_| !ended).map(str::to_string),
        ended_at: (!ended).then_some(ended_at),
        ..Default::default()
    });
    // Its lines are in the run's log now.
    let _ = std::fs::remove_file(dir.join("output.jsonl"));
}

/// Whether the background process that wrote `started_ms` when it began still runs (a slow PC may take a
/// while between starting a process and its first line).
fn host_alive(pid: u32, started_ms: i64) -> bool {
    process_start(pid).is_some_and(|s| (-5..=90).contains(&(started_ms / 1000 - s as i64)))
}

/// The process whose tree is measured: the run's command while it lives, else 0. When it ended while Labmoss was
/// closed, its pid may belong to another program by now.
fn sampled_pid(s: &run_host::Started) -> u32 {
    if host_alive(s.pid, (s.started_at * 1000.0) as i64) { s.pid } else { 0 }
}

/// Seconds a stopped run gets to save before it is ended.
fn stop_grace(st: &SharedState) -> u64 {
    db::get_setting::<u64>(st, "compute.stopGrace").unwrap_or(60).min(3600)
}

/// Whether to press Ctrl+C rather than Ctrl+Break. Ctrl+C is what Python turns into KeyboardInterrupt and
/// what training libraries listen for; Ctrl+Break is only right for a script that names it.
fn prefers_ctrl_c(command: &str, cwd: &Path) -> bool {
    let names_break = |p: PathBuf| std::fs::read_to_string(p).is_ok_and(|s| s.contains("SIGBREAK"));
    !command.split_whitespace().map(|w| w.trim_matches(['"', '\''])).filter(|w| w.to_ascii_lowercase().ends_with(".py")).any(|w| names_break(cwd.join(w)))
}

/// Ask a run in its own process to end; it stays "running" until it has saved and ended.
fn ask_to_stop(app: &AppHandle, st: &SharedState, run: &Run, reason: &str) -> anyhow::Result<()> {
    if let Some(patch) = stop_request(st, run, reason)? {
        compute::update_run(app, st, &run.id, patch)?;
    }
    Ok(())
}

/// Leave the request where the run's process finds it. Returns what to note about the run; None when it has ended
/// meanwhile and nothing is left to stop.
fn stop_request(st: &SharedState, run: &Run, reason: &str) -> anyhow::Result<Option<RunPatch>> {
    if compute::get_run(st, &run.id)?.is_terminal() {
        return Ok(None);
    }
    let grace = stop_grace(st);
    let ctrl_c = db::get_project(st, &run.project_id).map(|p| prefers_ctrl_c(&run.command, Path::new(&p.path))).unwrap_or(true);
    run_host::ask_to_stop(&st.run_dir(&run.id), grace, ctrl_c)?;
    let now = compute::get_run(st, &run.id)?;
    Ok(Some(RunPatch {
        handle: Some(merged(&now.handle, serde_json::json!({ "stoppingAt": db::now_ms(), "stopGrace": grace, "stopReason": reason }))),
        note: Some(compute::SAVING_NOTE.into()),
        ..Default::default()
    }))
}

/// End a run at once and wait until it is gone. An error means it is still running.
pub async fn cancel_now(app: AppHandle, st: SharedState, run: Run) -> anyhow::Result<()> {
    if run.is_terminal() {
        return Ok(());
    }
    if !is_hosted(&run) {
        return stop_in_app(app, st, run).await;
    }
    let dir = st.run_dir(&run.id);
    run_host::kill_now(&dir)?;
    let started: Option<run_host::Started> = run_host::read_json(&dir.join("started"));
    let since = Instant::now();
    while since.elapsed() < Duration::from_secs(20) {
        if compute::get_run(&st, &run.id).map(|r| r.is_terminal()).unwrap_or(true) {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    // The background process does not answer: ending it ends everything it started.
    if let Some(s) = started {
        let alive = move || host_alive(s.host_pid, s.host_started_at);
        let still = tokio::task::spawn_blocking(move || {
            if alive() {
                proc::kill_tree(s.host_pid);
                std::thread::sleep(Duration::from_secs(1));
            }
            alive()
        });
        if still.await.unwrap_or(true) {
            bail!("the run's process (pid {}) did not end", s.pid);
        }
    }
    compute::update_run(&app, &st, &run.id, RunPatch { status: Some("cancelled".into()), note: Some("cancelled by user".into()), ..Default::default() })?;
    Ok(())
}

/// Ended runs whose end time is when Labmoss was opened again, not when they ended (0.6.1 and before):
/// put it back to their last sign of life.
pub fn correct_end_times(st: &SharedState) {
    for r in compute::list_runs(st, None).unwrap_or_default() {
        let (Some(end), true) = (r.ended_at, r.backend == "local" && r.note.as_deref() == Some(STOPPED_BY_CLOSE)) else { continue };
        let Some(last) = run_host::last_sign(&st.run_dir(&r.id)).map(|t| t.max(r.started_at.unwrap_or(t))) else { continue };
        if last + 60_000 < end {
            let _ = st.db.lock().unwrap().execute("UPDATE runs SET ended_at=?2 WHERE id=?1 AND ended_at=?3", rusqlite::params![r.id, last, end]);
        }
    }
}

/// Output chunks from a child: (stream index 0 = stdout / 1 = stderr, bytes).
pub type OutputRx = mpsc::UnboundedReceiver<(usize, Vec<u8>)>;

/// Take over a command that `run_shell` started and that outlived its timeout: register
/// it as a LOCAL run of `chat_id` (status running, handle {pid}), log what it printed so
/// far, then stream the rest of its output into the run log and finalize it like any
/// local run (receipts + `update_run`, so the chat gets a terminal notice).
///
/// `rx` must carry the child's remaining output (fed by [`pump`] tasks, whose handles
/// are `readers`). On failure the process tree is stopped and an error is returned.
#[allow(clippy::too_many_arguments)]
pub fn adopt_background(
    app: &AppHandle,
    st: &SharedState,
    project: &Project,
    chat_id: &str,
    command: &str,
    child: tokio::process::Child,
    rx: OutputRx,
    readers: Vec<tauri::async_runtime::JoinHandle<()>>,
    started_at: i64,
    output_so_far: &str,
) -> anyhow::Result<Run> {
    let pid = child.id().unwrap_or(0);
    let run = Run {
        id: db::new_id("run"),
        project_id: project.id.clone(),
        chat_id: Some(chat_id.to_string()),
        backend: "local".into(),
        command: command.to_string(),
        status: "submitting".into(),
        exit_code: None,
        external_url: None,
        handle: serde_json::json!({ "pid": pid, "background": true }),
        metrics: Default::default(),
        note: Some(background_note(command)),
        gpu: true,
        created_at: started_at,
        started_at: None,
        ended_at: None,
        facts: None,
    };
    if let Err(e) = compute::insert_run(st, &run) {
        for r in &readers {
            r.abort();
        }
        if pid != 0 {
            proc::kill_tree(pid);
        }
        return Err(e).context("could not register the command as a background run, so it was stopped");
    }
    let _ = tauri::Emitter::emit(app, "run://update", &run);
    let token = compute::watcher_token(st, &run.id);
    let dir = compute::run_dir(st, &run.id);
    let mut header = format!(
        "[labmoss] background command from chat {chat_id} (moved out of run_shell after its timeout): {command}\n[labmoss] cwd: {}\n",
        project.path
    );
    if !output_so_far.is_empty() {
        header.push_str("[labmoss] --- output before it moved to the background ---\n");
        header.push_str(output_so_far);
        if !output_so_far.ends_with('\n') {
            header.push('\n');
        }
        header.push_str("[labmoss] --- background output ---\n");
    }
    compute::append_log(app, st, &run.id, &header);
    if let Err(e) = write_atomic(
        &dir.join("started"),
        &serde_json::json!({ "started_at": started_at as f64 / 1000.0, "run_id": run.id, "pid": pid }).to_string(),
    ) {
        compute::append_log(app, st, &run.id, &format!("[labmoss] could not write the started receipt: {e:#}\n"));
    }
    if let Err(e) = compute::update_run(app, st, &run.id, RunPatch {
        status: Some("running".into()),
        started_at: Some(started_at),
        ..Default::default()
    }) {
        compute::append_log(app, st, &run.id, &format!("[labmoss] could not record the run as running: {e:#}\n"));
    }
    supervise(app.clone(), st.clone(), run.id.clone(), child, pid, token, rx, readers);
    Ok(compute::get_run(st, &run.id).unwrap_or(run))
}

/// Note for a background run: "background: <command>" (command shortened).
fn background_note(command: &str) -> String {
    let one_line = command.split_whitespace().collect::<Vec<_>>().join(" ");
    let short: String = if one_line.chars().count() > 80 {
        format!("{}…", one_line.chars().take(80).collect::<String>())
    } else {
        one_line
    };
    format!("background: {short}")
}

/// Batch the child's output into the run log, wait for it to exit (or stop its tree when
/// the run is abandoned/deleted via `token`), then write `exit.json` and finalize the run.
#[allow(clippy::too_many_arguments)]
fn supervise(
    app: AppHandle,
    st: SharedState,
    run_id: String,
    mut child: tokio::process::Child,
    pid: u32,
    token: CancellationToken,
    rx: OutputRx,
    readers: Vec<tauri::async_runtime::JoinHandle<()>>,
) {
    let stop_sampler = spawn_resource_sampler(app.clone(), st.clone(), run_id.clone(), pid);
    let stop_batcher = CancellationToken::new();
    let batcher = tauri::async_runtime::spawn(batch_logs(app.clone(), st.clone(), run_id.clone(), rx, stop_batcher.clone()));
    tauri::async_runtime::spawn(async move {
        // Wait for exit, or for abandon/delete (token) → stop the process tree.
        let status = tokio::select! {
            s = child.wait() => s.ok(),
            _ = token.cancelled() => {
                end_tree(&app, &st, &run_id, pid).await;
                child.wait().await.ok()
            }
        };
        let _ = tokio::task::spawn_blocking(move || shell::untrack(Some(pid))).await;
        stop_sampler.store(true, Ordering::SeqCst);
        let mut batcher = batcher;
        if tokio::time::timeout(DRAIN_GRACE, &mut batcher).await.is_err() {
            // A background grandchild still holds the pipes; stop reading.
            for r in &readers {
                r.abort();
            }
            stop_batcher.cancel();
            let _ = batcher.await;
        }

        let cancelled = CANCEL_REQUESTED.lock().unwrap().remove(&run_id);
        // Deleted while running: leave nothing behind.
        if compute::is_deleted(&st, &run_id) {
            let _ = std::fs::remove_dir_all(st.run_dir(&run_id));
            return;
        }
        let code: i64 = status.and_then(|s| s.code()).map(i64::from).unwrap_or(-1);
        let ended_at = db::now_ms();
        let dir = compute::run_dir(&st, &run_id);
        let receipt = serde_json::json!({
            "exit_code": code,
            "ended_at": ended_at as f64 / 1000.0,
            "cancelled": cancelled,
        });
        if let Err(e) = write_atomic(&dir.join("exit.json"), &receipt.to_string()) {
            compute::append_log(&app, &st, &run_id, &format!("[labmoss] could not write exit.json: {e:#}\n"));
        }
        let msg = if cancelled {
            format!("\n[labmoss] cancelled (exit code {code})\n")
        } else {
            format!("\n[labmoss] exited with code {code}\n")
        };
        compute::append_log(&app, &st, &run_id, &msg);
        // Given up on or stopped by other means first: that status stays.
        let ended = compute::get_run(&st, &run_id).is_ok_and(|r| r.is_terminal());
        let _ = compute::update_run(&app, &st, &run_id, RunPatch {
            status: (!ended).then(|| final_status(code, cancelled).into()),
            exit_code: Some(code),
            ended_at: (!ended).then_some(ended_at),
            ..Default::default()
        });
        st.run_watchers.lock().unwrap().remove(&run_id);
    });
}

// ---------- resource sampling (this run's process tree only) ----------

/// Sample CPU and RAM of `root_pid` and its descendants every SAMPLE_EVERY on a
/// dedicated thread, appending to the run's resources.jsonl, until the returned flag is
/// set. CPU is a percent of the whole machine; RAM is the tree's resident memory. GPUs
/// are not sampled for local runs (Windows does not attribute GPU load to processes
/// reliably), so a local run reports only what it is known to use: CPU and RAM.
fn spawn_resource_sampler(app: AppHandle, st: SharedState, run_id: String, root_pid: u32) -> Arc<AtomicBool> {
    let stop = Arc::new(AtomicBool::new(false));
    if root_pid == 0 {
        return stop;
    }
    let flag = stop.clone();
    let spawned = std::thread::Builder::new().name(format!("lf-res-{run_id}")).spawn(move || {
        use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};
        let kind = ProcessRefreshKind::new().with_cpu().with_memory();
        let mut sys = System::new();
        let ncpu = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1).max(1) as f64;
        // A run that may use the GPU also records it (the whole GPU: Windows cannot split it by process).
        let gpu_run = compute::get_run(&st, &run_id).map(|r| r.gpu).unwrap_or(false);
        // CPU use is measured between two looks, so the first one gives memory only. One look can take
        // seconds on a busy PC: a short run may never get a second.
        let mut first = true;
        let mut wait = Duration::ZERO;
        loop {
            // Sleep in short steps so the thread ends promptly with the run.
            let until = Instant::now() + std::mem::replace(&mut wait, if first { Duration::from_millis(500) } else { SAMPLE_EVERY });
            while Instant::now() < until {
                if flag.load(Ordering::SeqCst) {
                    return;
                }
                std::thread::sleep(Duration::from_millis(250));
            }
            sys.refresh_processes_specifics(ProcessesToUpdate::All, true, kind);
            let procs: Vec<ProcInfo> = sys
                .processes()
                .iter()
                .map(|(pid, p)| ProcInfo {
                    pid: pid.as_u32(),
                    parent: p.parent().map(Pid::as_u32),
                    start: p.start_time(),
                    cpu: p.cpu_usage() as f64,
                    mem: p.memory(),
                })
                .collect();
            let tree = process_tree(&procs, root_pid);
            if tree.is_empty() {
                continue; // root gone; the waiter stops us shortly
            }
            let (cpu, mem) = tree.iter().fold((0.0, 0u64), |(c, m), p| (c + p.cpu, m + p.mem));
            let mut sample = resources::ResourceSample {
                t: db::now_ms(),
                source: "local".into(),
                cpu_pct: (!std::mem::replace(&mut first, false)).then(|| round1((cpu / ncpu).clamp(0.0, 100.0))),
                ram_mb: Some(round1(mem as f64 / 1_048_576.0)),
                ..Default::default()
            };
            if let Some(g) = gpu_run.then(compute::telemetry::latest_gpu).flatten() {
                sample.gpu_index = Some(0);
                sample.gpu_name = Some(g.name);
                sample.gpu_util = g.util_pct;
                sample.gpu_mem_mb = g.mem_used_mb;
                sample.gpu_mem_total_mb = g.mem_total_mb;
                sample.power_w = g.power_w;
                sample.temp_c = g.temp_c;
            }
            resources::append_samples(&app, &st, &run_id, &[sample]);
        }
    });
    if spawned.is_err() {
        stop.store(true, Ordering::SeqCst);
    }
    stop
}

/// Watches a process tree from a blocking thread: every `every`, the CPU it used since the
/// previous look (percent of one core, summed over the tree) and the names in it. Ends when the
/// receiver is dropped or the tree is gone.
pub fn watch_tree(root_pid: u32, every: Duration) -> mpsc::UnboundedReceiver<(f64, Vec<String>)> {
    let (tx, rx) = mpsc::unbounded_channel();
    if root_pid == 0 {
        return rx;
    }
    let _ = std::thread::Builder::new().name(format!("lf-watch-{root_pid}")).spawn(move || {
        use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};
        let kind = ProcessRefreshKind::new().with_cpu();
        let mut sys = System::new();
        sys.refresh_processes_specifics(ProcessesToUpdate::All, true, kind);
        loop {
            let until = Instant::now() + every;
            while Instant::now() < until {
                if tx.is_closed() {
                    return;
                }
                std::thread::sleep(Duration::from_millis(250));
            }
            sys.refresh_processes_specifics(ProcessesToUpdate::All, true, kind);
            let procs: Vec<ProcInfo> = sys
                .processes()
                .iter()
                .map(|(pid, p)| ProcInfo {
                    pid: pid.as_u32(),
                    parent: p.parent().map(Pid::as_u32),
                    start: p.start_time(),
                    cpu: p.cpu_usage() as f64,
                    mem: 0,
                })
                .collect();
            let tree = process_tree(&procs, root_pid);
            if tree.is_empty() {
                return;
            }
            let cpu = tree.iter().map(|p| p.cpu).sum::<f64>();
            let names = tree
                .iter()
                .filter_map(|p| sys.process(Pid::from_u32(p.pid)).map(|x| x.name().to_string_lossy().into_owned()))
                .filter(|n| !n.eq_ignore_ascii_case("conhost.exe"))
                .collect();
            if tx.send((cpu, names)).is_err() {
                return;
            }
        }
    });
    rx
}

#[derive(Debug, Clone)]
struct ProcInfo {
    pid: u32,
    parent: Option<u32>,
    /// Start time, seconds since the epoch (guards against reused parent pids).
    start: u64,
    cpu: f64,
    mem: u64,
}

/// `root` and all its descendants. A child that started before its parent is not
/// counted (its parent pid was reused).
fn process_tree(procs: &[ProcInfo], root: u32) -> Vec<&ProcInfo> {
    let by_pid: HashMap<u32, &ProcInfo> = procs.iter().map(|p| (p.pid, p)).collect();
    let Some(r) = by_pid.get(&root) else { return Vec::new() };
    let mut children: HashMap<u32, Vec<&ProcInfo>> = HashMap::new();
    for p in procs {
        if let Some(pp) = p.parent {
            if pp != p.pid {
                children.entry(pp).or_default().push(p);
            }
        }
    }
    let mut out = vec![*r];
    let mut seen: HashSet<u32> = HashSet::from([root]);
    let mut i = 0;
    while i < out.len() {
        let cur = out[i];
        if let Some(kids) = children.get(&cur.pid) {
            for k in kids {
                if k.start + 1 >= cur.start && seen.insert(k.pid) {
                    out.push(k);
                }
            }
        }
        i += 1;
    }
    out
}

fn round1(v: f64) -> f64 {
    (v * 10.0).round() / 10.0
}

/// Stop a run. In its own process it is asked first and may save; asked again, it ends at once.
pub async fn cancel(app: AppHandle, st: SharedState, run: Run) -> anyhow::Result<()> {
    if is_hosted(&run) {
        let asked = run.handle.get("stoppingAt").is_some_and(|t| t.is_i64());
        if asked || stop_grace(&st) == 0 {
            return cancel_now(app, st, run).await;
        }
        return ask_to_stop(&app, &st, &run, "cancelled by user");
    }
    stop_in_app(app, st, run).await
}

/// Stop a run that waits or lives inside Labmoss.
/// End a run's processes and wait until they are gone; what stays is named in the log, never kept quiet.
async fn end_tree(app: &AppHandle, st: &SharedState, run_id: &str, pid: u32) {
    let left = tokio::task::spawn_blocking(move || shell::end_tree(pid)).await.unwrap_or_default();
    if !left.is_empty() {
        let pids = left.iter().map(|p| p.to_string()).collect::<Vec<_>>().join(", ");
        compute::append_log(app, st, run_id, &format!("[labmoss] still running after the stop: process {pids}. End it in Task Manager if it stays.\n"));
    }
}

async fn stop_in_app(app: AppHandle, st: SharedState, run: Run) -> anyhow::Result<()> {
    let pid = run.handle.get("pid").and_then(|p| p.as_u64()).map(|p| p as u32).filter(|p| *p != 0);
    let has_waiter = st.run_watchers.lock().unwrap().contains_key(&run.id);
    if has_waiter {
        CANCEL_REQUESTED.lock().unwrap().insert(run.id.clone());
    }
    compute::append_log(&app, &st, &run.id, "\n[labmoss] cancel requested; stopping the process tree\n");
    if let Some(pid) = pid {
        // Only kill a pid we are still waiting on: after a restart the pid may be reused.
        if has_waiter {
            end_tree(&app, &st, &run.id, pid).await;
        }
    }
    compute::update_run(&app, &st, &run.id, RunPatch {
        status: Some("cancelled".into()),
        // The name stays in the handle; the note says why it ended, not what it was waiting for.
        note: Some("cancelled by user".into()),
        ..Default::default()
    })?;
    Ok(())
}

pub fn watch(app: AppHandle, st: SharedState, run: Run) {
    if run.is_terminal() {
        return;
    }
    let dir = st.run_dir(&run.id);
    // It went on in its own process, or ended there while Labmoss was closed.
    if is_hosted(&run) || (dir.join("host.json").exists() && dir.join("started").exists()) {
        let token = compute::watcher_token(&st, &run.id);
        connect(app, st, run.id.clone(), token);
        return;
    }
    let receipt = std::fs::read_to_string(dir.join("exit.json"))
        .ok()
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok());
    match receipt {
        Some(r) => {
            let code = r.get("exit_code").and_then(|c| c.as_i64()).unwrap_or(-1);
            let cancelled = r.get("cancelled").and_then(|c| c.as_bool()).unwrap_or(false);
            let ended_at = r
                .get("ended_at")
                .and_then(|t| t.as_f64())
                .map(|t| if t < 1e11 { (t * 1000.0) as i64 } else { t as i64 });
            let _ = compute::update_run(&app, &st, &run.id, RunPatch {
                status: Some(final_status(code, cancelled).into()),
                exit_code: Some(code),
                ended_at,
                ..Default::default()
            });
        }
        None => {
            let pid = run.handle.get("pid").and_then(|p| p.as_u64()).map(|p| p as u32).unwrap_or(0);
            if let Some(start) = run.started_at.filter(|s| still_alive(pid, *s)) {
                follow_leftover(app, st, run, pid, start);
                return;
            }
            end_unknown_host(&dir);
            // The end is the last sign of life, not this moment: the PC may have been off for days.
            let last = run_host::last_sign(&dir).max(run.started_at).unwrap_or(run.created_at);
            compute::append_log(&app, &st, &run.id, &format!("\n[labmoss] {STOPPED_BY_CLOSE}\n"));
            let _ = compute::update_run(&app, &st, &run.id, RunPatch {
                status: Some("cancelled".into()),
                note: Some(STOPPED_BY_CLOSE.into()),
                ended_at: Some(last),
                ..Default::default()
            });
        }
    }
}

const STOPPED_BY_CLOSE: &str = "Stopped because Labmoss or the PC was closed while this run was active";

/// Whether `pid` is the process this run started: alive, and created when the run was
/// (a reused pid has another creation time).
fn still_alive(pid: u32, started_at_ms: i64) -> bool {
    process_start(pid).is_some_and(|s| same_start(s, started_at_ms))
}

/// When a live process started, in seconds since the epoch.
fn process_start(pid: u32) -> Option<u64> {
    use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};
    if pid == 0 {
        return None;
    }
    let mut sys = System::new();
    let target = Pid::from_u32(pid);
    sys.refresh_processes_specifics(ProcessesToUpdate::Some(&[target]), true, ProcessRefreshKind::new());
    sys.process(target).map(|p| p.start_time())
}

fn same_start(process_start_s: u64, started_at_ms: i64) -> bool {
    (process_start_s as i64 - started_at_ms / 1000).abs() <= 5
}

/// A process of an earlier Labmoss session that is still running (it was started before
/// Labmoss tied runs to itself). Its output is gone, so it is only watched: it can be
/// stopped from the app, and it ends as "lost" because its result is unknown.
fn follow_leftover(app: AppHandle, st: SharedState, run: Run, pid: u32, started_at: i64) {
    let token = compute::watcher_token(&st, &run.id);
    compute::append_log(&app, &st, &run.id, "\n[labmoss] still running from before Labmoss was reopened; its output is no longer captured\n");
    let _ = compute::update_run(&app, &st, &run.id, RunPatch {
        note: Some("Still running from before Labmoss was reopened. Its output is no longer captured; you can stop it.".into()),
        ..Default::default()
    });
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_secs(5)) => {}
                _ = token.cancelled() => {
                    end_tree(&app, &st, &run.id, pid).await;
                    return;
                }
            }
            if !tokio::task::spawn_blocking(move || still_alive(pid, started_at)).await.unwrap_or(false) {
                break;
            }
        }
        CANCEL_REQUESTED.lock().unwrap().remove(&run.id);
        st.run_watchers.lock().unwrap().remove(&run.id);
        // A user cancel has already recorded the run as cancelled.
        if compute::get_run(&st, &run.id).map(|r| !r.is_terminal()).unwrap_or(false) {
            let _ = compute::update_run(&app, &st, &run.id, RunPatch {
                status: Some("lost".into()),
                note: Some("Ended after Labmoss was reopened; its result was not captured".into()),
                ..Default::default()
            });
        }
    });
}

/// The user chose to stop the runs that would otherwise go on without Labmoss. They get their time to
/// save; the next start records how they ended.
pub fn ask_to_stop_for_quit(app: &AppHandle, st: &SharedState, run: &Run) {
    if run.handle.get("stoppingAt").is_some_and(|t| t.is_i64()) {
        return;
    }
    if let Err(e) = ask_to_stop(app, st, run, "Stopped because you closed Labmoss") {
        compute::append_log(app, st, &run.id, &format!("\n[labmoss] could not ask the run to stop: {e:#}\n"));
        let _ = run_host::kill_now(&st.run_dir(&run.id));
    }
}

/// Stop a run that lives inside Labmoss because the app is quitting (blocking).
pub fn stop_for_quit(app: &AppHandle, st: &SharedState, run: &Run) {
    CANCEL_REQUESTED.lock().unwrap().insert(run.id.clone());
    end_unknown_host(&st.run_dir(&run.id));
    compute::append_log(app, st, &run.id, "\n[labmoss] stopped: Labmoss was closed\n");
    let _ = compute::update_run(app, st, &run.id, RunPatch {
        status: Some("cancelled".into()),
        note: Some("Stopped because you closed Labmoss".into()),
        ..Default::default()
    });
    let pid = run.handle.get("pid").and_then(|p| p.as_u64()).map(|p| p as u32).filter(|p| *p != 0);
    let watched = st.run_watchers.lock().unwrap().contains_key(&run.id);
    if let Some(pid) = pid.filter(|_| watched) {
        proc::kill_tree(pid);
    }
}

// ---------- internals ----------

fn final_status(code: i64, cancelled: bool) -> &'static str {
    if cancelled {
        "cancelled"
    } else if code == 0 {
        "succeeded"
    } else {
        "failed"
    }
}

/// Forward a child's output stream as (idx, bytes) chunks until EOF.
pub async fn pump<R: tokio::io::AsyncRead + Unpin>(mut r: R, idx: usize, tx: mpsc::UnboundedSender<(usize, Vec<u8>)>) {
    let mut buf = vec![0u8; 16 * 1024];
    loop {
        match r.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if tx.send((idx, buf[..n].to_vec())).is_err() {
                    break;
                }
            }
        }
    }
}

/// Per-stream line buffers: whole lines come out together, so that a line is never split between the two
/// streams. A line that stays open (a progress bar) comes out after a moment.
#[derive(Default)]
pub struct Lines {
    pending: [Vec<u8>; 2],
    partial_since: [Option<Instant>; 2],
    out: String,
}

impl Lines {
    pub fn push(&mut self, idx: usize, bytes: &[u8]) {
        let p = &mut self.pending[idx];
        p.extend_from_slice(bytes);
        if let Some(pos) = p.iter().rposition(|b| *b == b'\n') {
            let rest = p.split_off(pos + 1);
            let lines = std::mem::replace(p, rest);
            self.out.push_str(&String::from_utf8_lossy(&lines));
        }
        self.partial_since[idx] = if p.is_empty() { None } else { self.partial_since[idx].or(Some(Instant::now())) };
        // Very long partial lines (no newline) are flushed in pieces.
        if p.len() > 256 * 1024 {
            self.out.push_str(&take_utf8(p));
            self.partial_since[idx] = None;
        }
    }

    /// What is ready now.
    pub fn tick(&mut self) -> String {
        for idx in 0..2 {
            if self.partial_since[idx].is_some_and(|t| t.elapsed() >= PARTIAL_LINE_AFTER) {
                self.out.push_str(&take_utf8(&mut self.pending[idx]));
                self.partial_since[idx] = None;
            }
        }
        std::mem::take(&mut self.out)
    }

    /// Everything that is left.
    pub fn finish(&mut self) -> String {
        for p in self.pending.iter_mut().filter(|p| !p.is_empty()) {
            self.out.push_str(&String::from_utf8_lossy(p));
            if !self.out.ends_with('\n') {
                self.out.push('\n');
            }
            p.clear();
        }
        std::mem::take(&mut self.out)
    }
}

/// Bring a child's output into the run log every FLUSH_EVERY.
async fn batch_logs(
    app: AppHandle,
    st: SharedState,
    run_id: String,
    mut rx: mpsc::UnboundedReceiver<(usize, Vec<u8>)>,
    stop: CancellationToken,
) {
    let mut lines = Lines::default();
    let mut tick = tokio::time::interval(FLUSH_EVERY);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            msg = rx.recv() => match msg {
                Some((idx, bytes)) => lines.push(idx, &bytes),
                None => break,
            },
            _ = tick.tick() => compute::append_log(&app, &st, &run_id, &lines.tick()),
            _ = stop.cancelled() => break,
        }
    }
    let out = lines.finish();
    if !out.is_empty() && compute::get_run(&st, &run_id).is_ok() {
        compute::append_log(&app, &st, &run_id, &out);
    }
}

/// Take the longest decodable prefix of `buf`, keeping an incomplete trailing
/// UTF-8 sequence for the next read; invalid bytes become U+FFFD.
fn take_utf8(buf: &mut Vec<u8>) -> String {
    let mut text = String::new();
    let mut i = 0;
    while i < buf.len() {
        match std::str::from_utf8(&buf[i..]) {
            Ok(t) => {
                text.push_str(t);
                i = buf.len();
            }
            Err(e) => {
                let valid = e.valid_up_to();
                text.push_str(std::str::from_utf8(&buf[i..i + valid]).unwrap_or_default());
                i += valid;
                match e.error_len() {
                    Some(n) => {
                        text.push(char::REPLACEMENT_CHARACTER);
                        i += n;
                    }
                    None => break,
                }
            }
        }
    }
    buf.drain(..i);
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gpu_runs_wait_their_turn() {
        let run = |id: &str, t: i64, backend: &str, gpu: bool, handle: serde_json::Value| Run {
            id: id.into(),
            project_id: "p".into(),
            chat_id: None,
            backend: backend.into(),
            command: "python a.py".into(),
            status: "running".into(),
            exit_code: None,
            external_url: None,
            handle,
            metrics: Default::default(),
            note: None,
            gpu,
            created_at: t,
            started_at: None,
            ended_at: None,
            facts: None,
        };
        let none = serde_json::json!({});
        let active = vec![
            run("run_bg", 1, "local", true, serde_json::json!({"background": true})),
            run("run_cpu", 2, "local", false, none.clone()),
            run("run_kaggle", 3, "kaggle", true, none.clone()),
            run("run_b", 5, "local", true, none.clone()),
            run("run_a", 4, "local", true, none.clone()),
            run("run_me", 6, "local", true, none.clone()),
            run("run_later", 7, "local", true, none),
        ];
        assert_eq!(first_ahead(&active, &active[5]).unwrap().id, "run_a");
        assert!(first_ahead(&active, &active[4]).is_none(), "the first one starts");
    }

    #[test]
    fn script_of_a_plain_python_command() {
        assert_eq!(python_script("python -u src/train.py --lr 1").as_deref(), Some("src/train.py"));
        assert_eq!(python_script("python -m pip install x"), None);
        assert_eq!(python_script("pip install x && python a.py"), None);
        assert!(free_disk(&std::env::temp_dir()).unwrap() > 0);
    }

    #[test]
    fn a_reused_pid_is_not_the_run() {
        assert!(same_start(1_700_000_000, 1_700_000_002_500));
        assert!(!same_start(1_700_000_100, 1_700_000_002_500));
        assert!(!still_alive(0, 0));
        assert!(!still_alive(std::process::id(), 1_000), "alive, but not started then");
    }

    #[test]
    fn utf8_split_is_kept() {
        let mut b = "héllo".as_bytes().to_vec();
        let full = b.clone();
        b.truncate(2); // "h" + first byte of "é"
        assert_eq!(take_utf8(&mut b), "h");
        assert_eq!(b, vec![full[1]]);
    }

    fn pi(pid: u32, parent: Option<u32>, start: u64, cpu: f64) -> ProcInfo {
        ProcInfo { pid, parent, start, cpu, mem: 100 }
    }

    #[test]
    fn tree_includes_descendants_only() {
        let procs = vec![
            pi(1, None, 0, 1.0),
            pi(10, Some(1), 100, 5.0),   // root (cmd.exe)
            pi(11, Some(10), 101, 50.0), // python
            pi(12, Some(11), 102, 25.0), // dataloader worker
            pi(13, Some(1), 103, 99.0),  // unrelated
            pi(14, Some(11), 50, 7.0),   // older than its "parent": pid reuse
        ];
        let mut got: Vec<u32> = process_tree(&procs, 10).iter().map(|p| p.pid).collect();
        got.sort();
        assert_eq!(got, vec![10, 11, 12]);
        assert!(process_tree(&procs, 99).is_empty());
        // Self-parented / cyclic entries do not loop.
        let cyc = vec![pi(5, Some(6), 0, 0.0), pi(6, Some(5), 0, 0.0)];
        assert_eq!(process_tree(&cyc, 5).len(), 2);
    }

    #[test]
    fn lines_stay_whole_and_an_open_one_waits() {
        let mut l = Lines::default();
        l.push(0, b"a\nb");
        l.push(1, b"err\n");
        assert_eq!(l.tick(), "a\nerr\n");
        l.push(0, b"c\n");
        assert_eq!(l.tick(), "bc\n");
        l.push(0, b"open");
        assert_eq!(l.tick(), "");
        assert_eq!(l.finish(), "open\n");
    }

    #[test]
    fn only_a_script_that_names_ctrl_break_gets_it() {
        let d = std::env::temp_dir().join(db::new_id("sig"));
        std::fs::create_dir_all(&d).unwrap();
        std::fs::write(d.join("a.py"), "signal.signal(signal.SIGBREAK, save)").unwrap();
        std::fs::write(d.join("b.py"), "except KeyboardInterrupt: save()").unwrap();
        assert!(!prefers_ctrl_c("python \"a.py\" --x 1", &d));
        assert!(prefers_ctrl_c("python b.py", &d) && prefers_ctrl_c("python -m train", &d));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_background_process_is_known_by_its_start() {
        let me = process_start(std::process::id()).unwrap() as i64 * 1000;
        assert!(host_alive(std::process::id(), me + 20_000), "slow to say its first word");
        assert!(!host_alive(std::process::id(), me + 600_000) && !host_alive(std::process::id(), me - 60_000));
        assert!(!host_alive(0, 0));
    }

    fn folder(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(db::new_id(name));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn only_the_runs_own_live_process_is_measured() {
        let me = process_start(std::process::id()).unwrap() as f64;
        let s = |pid: u32, started_at: f64| run_host::Started { started_at, pid, host_pid: 0, host_started_at: 0 };
        assert_eq!(sampled_pid(&s(std::process::id(), me + 1.0)), std::process::id());
        assert_eq!(sampled_pid(&s(std::process::id(), me - 86_400.0)), 0, "its pid belongs to another program by now");
        let mut c = proc::std_command("cmd.exe").args(["/d", "/c", "exit"]).spawn().unwrap();
        let (pid, now) = (c.id(), db::now_ms() as f64 / 1000.0);
        c.wait().unwrap();
        drop(c);
        assert_eq!(sampled_pid(&s(pid, now)), 0, "it has ended");
        assert_eq!(sampled_pid(&s(0, 0.0)), 0);
    }

    /// The tests' own program as the run's background process, as `run_host` starts it.
    #[cfg(windows)]
    fn host(d: &Path, script: &str) -> tokio::process::Child {
        std::fs::write(d.join("t.py"), script).unwrap();
        let plan = shell::plan_with("python -u t.py", None, false).unwrap();
        write_atomic(&d.join("host.json"), &serde_json::to_string(&run_host::Spec::new("run_t", &plan, d)).unwrap()).unwrap();
        proc::command(std::env::current_exe().unwrap())
            .args(["--exact", "run_host::tests::host_entry", "--nocapture"])
            .env("LF_TEST_HOST_DIR", d)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .unwrap()
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn a_run_stopped_while_it_starts_does_not_run() {
        const WAIT: Duration = Duration::from_secs(20);
        // Stopped or deleted before the process began its command: it reads the request and starts nothing.
        let d = folder("early");
        let mut h = host(&d, "open('ran.txt', 'w')\nimport time; time.sleep(60)\n");
        assert!(wait_started(&mut h, &d, || false, WAIT).await.is_ok());
        h.wait().await.unwrap();
        assert!(run_host::read_json::<Exit>(&d.join("exit.json")).unwrap().cancelled);
        assert!(!d.join("started").exists() && !d.join("ran.txt").exists());
        let _ = std::fs::remove_dir_all(&d);

        // Deleted once it runs: the request ends the command, also when the folder went with the run.
        let d = folder("late");
        let mut h = host(&d, "import time; time.sleep(60)\n");
        assert!(wait_started(&mut h, &d, || true, WAIT).await.is_ok());
        let s: run_host::Started = run_host::read_json(&d.join("started")).unwrap();
        assert_ne!(sampled_pid(&s), 0);
        let t = Instant::now();
        end_host(&mut h, &d, WAIT).await;
        assert!(h.try_wait().unwrap().is_some() && t.elapsed() < WAIT);
        assert!(process_start(s.pid).is_none());
        let _ = std::fs::remove_dir_all(&d);

        // A process that never answers is ended, and the caller learns that nothing runs.
        let d = folder("mute");
        let mut c = proc::command("ping").args(["-n", "60", "127.0.0.1"]).stdout(Stdio::null()).spawn().unwrap();
        let r = wait_started(&mut c, &d, || false, Duration::from_millis(300)).await;
        assert!(matches!(r, Err(HostError::NoHost(_))) && c.try_wait().unwrap().is_some() && d.join("kill.request").exists());
        // One that ends without a word, too.
        let mut c = proc::command("cmd.exe").args(["/d", "/c", "exit"]).spawn().unwrap();
        assert!(matches!(wait_started(&mut c, &d, || true, WAIT).await, Err(HostError::NoHost(_))));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn only_a_process_nobody_knows_is_ended_unseen() {
        let d = folder("unknown");
        end_unknown_host(&d);
        assert!(!d.join("kill.request").exists(), "this run has no process of its own");
        std::fs::write(d.join("host.json"), "{}").unwrap();
        end_unknown_host(&d);
        assert!(d.join("kill.request").exists());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_folder_stays_until_its_run_is_deleted() {
        let st = crate::llm::tests::test_state();
        st.db.lock().unwrap().execute("INSERT INTO projects(id,name,path) VALUES('p','p','.')", []).unwrap();
        let run: Run = serde_json::from_value(serde_json::json!({
            "id": "run_d", "projectId": "p", "backend": "local", "command": "x", "status": "cancelled", "handle": {}, "metrics": {}, "gpu": false, "createdAt": 1
        }))
        .unwrap();
        compute::insert_run(&st, &run).unwrap();
        let dir = compute::run_dir(&st, "run_d");
        clear_deleted(&st, "run_d");
        assert!(dir.exists());
        st.db.lock().unwrap().execute("DELETE FROM runs", []).unwrap();
        clear_deleted(&st, "run_d");
        assert!(!dir.exists());
        let _ = std::fs::remove_dir_all(&st.data_dir);
    }

    #[test]
    fn a_run_that_just_ended_is_not_asked_to_stop() {
        let st = crate::llm::tests::test_state();
        st.db.lock().unwrap().execute("INSERT INTO projects(id,name,path) VALUES('p','p','.')", []).unwrap();
        // What the caller read a moment ago: still running.
        let run: Run = serde_json::from_value(serde_json::json!({
            "id": "run_s", "projectId": "p", "backend": "local", "command": "python t.py", "status": "running", "handle": {"hosted": true}, "metrics": {}, "gpu": false, "createdAt": 1
        }))
        .unwrap();
        compute::insert_run(&st, &run).unwrap();
        let dir = compute::run_dir(&st, &run.id);
        let p = stop_request(&st, &run, "why").unwrap().unwrap();
        let h = p.handle.unwrap();
        assert!(h["stoppingAt"].is_i64() && h["hosted"] == true && h["stopReason"] == "why" && dir.join("cancel.request").exists());
        std::fs::remove_file(dir.join("cancel.request")).unwrap();
        st.db.lock().unwrap().execute("UPDATE runs SET status='succeeded'", []).unwrap();
        assert!(stop_request(&st, &run, "why").unwrap().is_none());
        assert!(!dir.join("cancel.request").exists());
        assert!(stop_request(&st, &Run { id: "run_gone".into(), ..run }, "why").is_err());
        let _ = std::fs::remove_dir_all(&st.data_dir);
    }

    #[test]
    fn a_batch_cut_short_is_not_in_the_log_twice() {
        let d = std::env::temp_dir().join(db::new_id("batch"));
        std::fs::create_dir_all(&d).unwrap();
        let read = |n: &str| std::fs::read_to_string(d.join(n)).unwrap_or_default();
        std::fs::write(d.join("run.log"), "one\n").unwrap();
        begin_batch(&d, 20);
        std::fs::write(d.join("run.log"), "one\ntwo\n").unwrap();
        std::fs::write(d.join("metrics.jsonl"), "{}\n").unwrap();
        // It was noted as done: everything stays.
        assert!(!undo_half_batch(&d, 20));
        assert_eq!((read("run.log").as_str(), read("metrics.jsonl").as_str()), ("one\ntwo\n", "{}\n"));
        // It was not: both files are as before the batch, once.
        assert!(undo_half_batch(&d, 10));
        assert_eq!((read("run.log").as_str(), read("metrics.jsonl").as_str()), ("one\n", ""));
        assert!(!undo_half_batch(&d, 10));
        // Nothing of the batch had been written.
        begin_batch(&d, 20);
        std::fs::write(d.join("run.log"), "").unwrap();
        assert!(!undo_half_batch(&d, 10));
        assert_eq!(read("run.log"), "");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn statuses() {
        assert_eq!(final_status(0, false), "succeeded");
        assert_eq!(final_status(2, false), "failed");
        assert_eq!(final_status(0, true), "cancelled");
    }

    #[test]
    fn background_note_is_short_and_single_line() {
        assert_eq!(background_note("python  train.py\n--x 1"), "background: python train.py --x 1");
        let long = "a".repeat(200);
        let n = background_note(&long);
        assert!(n.starts_with("background: "));
        assert!(n.chars().count() <= "background: ".len() + 81);
    }
}
