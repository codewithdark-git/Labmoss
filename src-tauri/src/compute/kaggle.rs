//! kaggle compute backend. See compute/mod.rs for the backend contract.
//!
//! A run becomes a private Kaggle script kernel `<user>/lf-<run id>`: the shared
//! runner (assets/lf_runner.py) plus an entry point that unpacks the project
//! snapshot, which is embedded in the script as base64. The watcher polls
//! `kernels status`; while the notebook is running it also streams the session log
//! with `kernels logs <ref> --follow` (live log, `::lf::` metrics and `::lf-res::`
//! resource samples), and downloads `kernels output` once the notebook finishes.
//!
//! GPU runs set `enable_gpu` and the accelerator (run.handle["accelerator"], chosen by
//! compute::effective_accelerator at launch): `--accelerator <id>` on push, plus
//! `machine_shape` in kernel-metadata.json for CLIs without the flag.
//!
//! Live log dedupe: the stream replays from the start on every reconnect, so the number
//! of stdout lines already handled is kept in `kaggle/live.json` (survives restarts)
//! and that many lines are skipped on each new `--follow` process.
//!
//! Files: `<run_dir>/kaggle/{snapshot.zip, push/, cfg/, output/, live.json}`. The CLI always
//! gets credentials through the environment with `KAGGLE_CONFIG_DIR` pointing at
//! `kaggle/cfg`, so the user's `~/.kaggle` is never touched.
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{anyhow, bail, Context};
use base64::Engine;
use tauri::AppHandle;
use tokio::io::{AsyncBufReadExt, AsyncReadExt};
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

use crate::compute::resources::{self, ResourceSample};
use crate::compute::{self, Run, RunPatch};
use crate::db::Project;
use crate::kaggle_auth;
use crate::proc;
use crate::state::SharedState;

/// Largest compressed snapshot a Kaggle run takes (it goes up as a private dataset within
/// PUSH_TIMEOUT).
const MAX_SNAPSHOT: u64 = 100 * 1024 * 1024;
/// Kaggle rejects a kernel whose source is 1 MB or more ("The kernel source must be less
/// than 1 megabytes in size", HTTP 400 from SaveKernel).
const MAX_KERNEL_SOURCE: usize = 1_000_000;
/// The snapshot is embedded in the script only while the script stays below this size;
/// larger projects upload the snapshot as a private dataset (see upload_snapshot).
const EMBED_LIMIT: usize = 900_000;
/// Waiting for Kaggle to finish processing an uploaded dataset version.
const DATASET_READY_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const DATASET_POLL_EVERY: Duration = Duration::from_secs(5);
const POLL_EVERY: Duration = Duration::from_secs(45);
const MAX_BACKOFF: Duration = Duration::from_secs(10 * 60);
const PUSH_TIMEOUT: Duration = Duration::from_secs(15 * 60);
const STATUS_TIMEOUT: Duration = Duration::from_secs(90);
const OUTPUT_TIMEOUT: Duration = Duration::from_secs(15 * 60);
const QUEUED_NOTE: &str = "Queued on Kaggle — waiting for a machine";
/// Same, once the queue has been longer than LONG_QUEUE.
const LONG_QUEUE_NOTE: &str = "Still queued on Kaggle — this GPU may be short of machines";
/// Kaggle's own queue is counted as stuck after this: the chat is told, and later runs stop
/// waiting behind this one.
const LONG_QUEUE: Duration = Duration::from_secs(30 * 60);
/// Every session of the account is taken: try the push again after this long.
const SESSIONS_RETRY: Duration = Duration::from_secs(2 * 60);
const SESSIONS_NOTE: &str = "Waiting for Kaggle: all of your sessions are in use";
const RUNNING_NOTE: &str = "Running on Kaggle";
/// Notes written by earlier versions; still ours to replace.
const LEGACY_NOTES: &[&str] = &[
    "Queued on Kaggle — logs arrive when the notebook finishes",
    "Running on Kaggle — logs arrive when the notebook finishes",
];
const STATUS_FAIL_NOTE: &str = "Kaggle status check is failing";
/// Live log: consecutive `--follow` attempts without new lines before giving up.
const LIVE_MAX_FAILURES: u32 = 3;
/// Live log: retry interval while Kaggle still reports the run as queued. Such attempts
/// never count toward LIVE_MAX_FAILURES, so a long queue cannot disable the live log.
const LIVE_QUEUED_RETRY: Duration = Duration::from_secs(30);
/// Live log: notebook lines remembered to line the final download up with the live view.
const LIVE_TAIL_MAX: usize = 40;
/// Live log: pending lines are written at least this often.
const LIVE_FLUSH_EVERY: Duration = Duration::from_millis(700);
/// Prefix of the runner's resource lines (see assets/lf_runner.py).
const RES_MARKER: &str = "::lf-res::";

pub async fn launch(app: AppHandle, st: SharedState, run: Run, project: Project) -> anyhow::Result<()> {
    if !compute::valid_run_id(&run.id) {
        bail!("invalid run id {}", run.id);
    }
    if kaggle_auth::credentials(&st).is_none() {
        bail!("Add your Kaggle API token in Settings → Compute");
    }
    if kaggle_auth::kaggle_cli_async(&st).await.is_none() {
        bail!("Install the Kaggle CLI in Settings → Compute");
    }

    let kdir = compute::run_dir(&st, &run.id).join("kaggle");
    std::fs::create_dir_all(&kdir).with_context(|| format!("could not create {}", kdir.display()))?;
    let snap = kdir.join("snapshot.zip");

    compute::append_log(&app, &st, &run.id, &format!("[labmoss] packing {} for Kaggle\n", project.path));
    let (proj_dir, snap2) = (PathBuf::from(&project.path), snap.clone());
    let (files, _, left_out) = tokio::task::spawn_blocking(move || compute::make_snapshot_noting(&proj_dir, &snap2))
        .await
        .map_err(|e| anyhow!("snapshot task failed: {e}"))??;
    if !left_out.is_empty() {
        let more = if left_out.len() > 8 { format!(" and {} more", left_out.len() - 8) } else { String::new() };
        compute::append_log(
            &app,
            &st,
            &run.id,
            &format!(
                "[labmoss] not sent to Kaggle, too large: {}{more}. If the run needs them, attach them as a Kaggle dataset.\n",
                left_out.iter().take(8).cloned().collect::<Vec<_>>().join(", ")
            ),
        );
    }
    let zipped = std::fs::metadata(&snap).map(|m| m.len()).unwrap_or(0);
    if zipped > MAX_SNAPSHOT {
        bail!(
            "the project snapshot is {:.1} MB compressed; Kaggle runs take at most {} MB. \
             Move datasets and checkpoints out of the project folder and attach data as a Kaggle dataset instead",
            zipped as f64 / 1_048_576.0,
            MAX_SNAPSHOT / 1024 / 1024
        );
    }
    compute::append_log(
        &app,
        &st,
        &run.id,
        &format!("[labmoss] snapshot: {files} files, {:.1} MB compressed\n", zipped as f64 / 1_048_576.0),
    );
    // The code is packed as it is now, so waiting does not change what runs.
    let full = match queued_ahead(&st, &run) {
        Some(_) => false,
        None => match push(&app, &st, &run, &project, &snap, zipped).await {
            Err(e) if e.is::<SessionsFull>() => true,
            r => return r,
        },
    };
    let tok = compute::watcher_token(&st, &run.id);
    tauri::async_runtime::spawn(wait_and_push(app, st, run, project, snap, zipped, full, tok));
    Ok(())
}

/// Kaggle refused the push because the account's sessions are all in use.
#[derive(Debug)]
struct SessionsFull;

impl std::fmt::Display for SessionsFull {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(SESSIONS_NOTE)
    }
}

impl std::error::Error for SessionsFull {}

fn sessions_full(text: &str) -> bool {
    let l = text.to_lowercase();
    l.contains("maximum") && l.contains("session count") && l.contains("reached")
}

/// The earlier Kaggle run that is still on its way to a machine, if `run` should wait for it.
/// One run at a time goes into Kaggle's queue, so a batch of runs does not pile up there
/// (GPU and CPU machines have separate queues).
fn queued_ahead(st: &SharedState, run: &Run) -> Option<String> {
    let active = compute::list_active_runs(st).unwrap_or_default();
    first_queued(&active, run, crate::db::now_ms()).map(|r| compute::run_label(r).unwrap_or_else(|| r.id.clone()))
}

fn first_queued<'a>(active: &'a [Run], run: &Run, now: i64) -> Option<&'a Run> {
    active
        .iter()
        .filter(|r| {
            r.backend == "kaggle"
                && r.gpu == run.gpu
                && r.id != run.id
                && matches!(r.status.as_str(), "submitting" | "queued")
                && (r.created_at, &r.id) < (run.created_at, &run.id)
                && !long_queued(r, now)
        })
        .min_by_key(|r| (r.created_at, r.id.clone()))
}

/// Queued on Kaggle itself (not inside Labmoss) for longer than LONG_QUEUE.
fn long_queued(run: &Run, now: i64) -> bool {
    run.status == "queued"
        && run.handle.get("timing").and_then(|t| t.get("pushedAt")).and_then(|v| v.as_i64())
            .is_some_and(|p| now - p >= LONG_QUEUE.as_millis() as i64)
}

/// Sent to Kaggle: it keeps going there when Labmoss closes.
pub fn sent(run: &Run) -> bool {
    handle_ref(run).is_some()
}

/// Waiting inside Labmoss: nothing of this run is on Kaggle yet.
fn is_waiting(run: &Run) -> bool {
    run.handle.get("waiting").and_then(|v| v.as_bool()) == Some(true)
}

fn set_waiting(app: &AppHandle, st: &SharedState, id: &str, waiting: bool, note: &str) -> anyhow::Result<Run> {
    let run = compute::get_run(st, id)?;
    compute::update_run(app, st, id, RunPatch {
        status: Some(if waiting { "queued" } else { "submitting" }.into()),
        note: Some(note.into()),
        handle: Some(merge_handle(&run.handle, serde_json::json!({ "waiting": waiting }))),
        ..Default::default()
    })
}

/// Wait for the run's turn without holding up the caller, then push it.
#[allow(clippy::too_many_arguments)]
async fn wait_and_push(app: AppHandle, st: SharedState, run: Run, project: Project, snap: PathBuf, zipped: u64, full: bool, tok: CancellationToken) {
    let id = run.id.clone();
    let mut retry_at = full.then(|| tokio::time::Instant::now() + SESSIONS_RETRY);
    let mut shown = String::new();
    loop {
        if tok.is_cancelled() || crate::lifecycle::quitting() || !compute::get_run(&st, &id).is_ok_and(|r| !r.is_terminal()) {
            return;
        }
        let why = match queued_ahead(&st, &run) {
            Some(name) => Some(format!("Waiting for its turn: {name} is still in Kaggle's queue")),
            None if retry_at.is_some_and(|t| tokio::time::Instant::now() < t) => Some(SESSIONS_NOTE.to_string()),
            None => None,
        };
        if let Some(why) = why {
            if why != shown {
                compute::append_log(&app, &st, &id, &format!("[labmoss] {why}\n"));
                let _ = set_waiting(&app, &st, &id, true, &why);
                shown = why;
            }
            tokio::select! {
                _ = tok.cancelled() => return,
                _ = tokio::time::sleep(Duration::from_secs(5)) => {}
            }
            continue;
        }
        let Ok(now) = set_waiting(&app, &st, &id, false, "Sending it to Kaggle") else { return };
        match push(&app, &st, &now, &project, &snap, zipped).await {
            Ok(()) => return,
            Err(e) if e.is::<SessionsFull>() => {
                retry_at = Some(tokio::time::Instant::now() + SESSIONS_RETRY);
                // Waiting again without a new log line each time.
                if shown == SESSIONS_NOTE {
                    let _ = set_waiting(&app, &st, &id, true, SESSIONS_NOTE);
                }
            }
            Err(e) => {
                compute::append_log(&app, &st, &id, &format!("\n[labmoss] launch failed: {e:#}\n"));
                let _ = compute::update_run(&app, &st, &id, RunPatch {
                    status: Some("failed".into()),
                    note: Some(format!("launch failed: {e}")),
                    ..Default::default()
                });
                return;
            }
        }
    }
}

/// Send the packed run to Kaggle and start following it.
async fn push(app: &AppHandle, st: &SharedState, run: &Run, project: &Project, snap: &Path, zipped: u64) -> anyhow::Result<()> {
    let (app, st, run, snap) = (app.clone(), st.clone(), run.clone(), snap.to_path_buf());
    let (user, key) = kaggle_auth::credentials(&st).ok_or_else(|| anyhow!("Add your Kaggle API token in Settings → Compute"))?;
    let cli = kaggle_auth::kaggle_cli_async(&st)
        .await
        .ok_or_else(|| anyhow!("Install the Kaggle CLI in Settings → Compute"))?;
    let kdir = compute::run_dir(&st, &run.id).join("kaggle");

    let slug = slug_for(&run.id);
    let push_dir = kdir.join("push");
    let _ = std::fs::remove_dir_all(&push_dir);
    std::fs::create_dir_all(&push_dir)?;
    let code_file = format!("{slug}.py");
    let env = cli_env(&st, &run.id, &user, &key)?;
    // Decide from the zip size first, so a large snapshot is never read and encoded for nothing.
    let mut script = if inline_script_estimate(zipped) < EMBED_LIMIT {
        let snapshot_bytes = std::fs::read(&snap).context("could not read the snapshot")?;
        build_script(Code::Inline(&snapshot_bytes), &run.command, &run.id)
    } else {
        String::new()
    };
    // Held until the kernel is pushed, so another run of this project cannot replace the
    // dataset version in between (see upload_snapshot).
    let mut _dataset_lock = None;
    let inputs = crate::datasets::for_kaggle(&app, &st, &run).await?;
    let mut dataset_sources = inputs.datasets;
    if script.is_empty() || script.len() >= EMBED_LIMIT {
        _dataset_lock = Some(project_lock(&project.id).lock_owned().await);
        let file = snapshot_file_name(&run.id);
        let dataset = upload_snapshot(&app, &st, &run.id, &project.id, &cli, &env, &user, &snap, &file).await?;
        script = build_script(Code::Dataset { file: &file }, &run.command, &run.id);
        dataset_sources.push(dataset);
    }
    if script.len() >= MAX_KERNEL_SOURCE {
        bail!(
            "the Kaggle script is {:.2} MB; Kaggle accepts kernel sources under 1 MB",
            script.len() as f64 / 1_000_000.0
        );
    }
    std::fs::write(push_dir.join(&code_file), script).context("could not write the Kaggle script")?;
    // compute::launch_run stored the accelerator (effective_accelerator) in the handle.
    let accelerator = run
        .gpu
        .then(|| compute::run_accelerator(&run).unwrap_or_else(|| compute::DEFAULT_KAGGLE_ACCELERATOR.to_string()));
    let mut meta = serde_json::json!({
        "id": format!("{user}/{slug}"),
        "title": slug,
        "code_file": code_file,
        "language": "python",
        "kernel_type": "script",
        "is_private": true,
        "enable_gpu": accelerator.is_some(),
        "enable_tpu": false,
        "enable_internet": true,
        "dataset_sources": dataset_sources,
        "competition_sources": inputs.competitions,
        "kernel_sources": [],
    });
    if let Some(a) = &accelerator {
        meta["machine_shape"] = serde_json::json!(a);
    }
    std::fs::write(push_dir.join("kernel-metadata.json"), serde_json::to_string_pretty(&meta)?)?;

    compute::append_log(
        &app,
        &st,
        &run.id,
        &format!(
            "[labmoss] pushing {user}/{slug} to Kaggle ({})\n",
            match &accelerator {
                Some(a) => format!("GPU {a}"),
                None => "CPU only".to_string(),
            }
        ),
    );
    // Stopped, given up on or deleted while it was being packed or uploaded: send nothing.
    if !compute::is_live(&st, &run.id) {
        let _ = std::fs::remove_dir_all(&push_dir);
        return Ok(());
    }
    let push_arg = push_dir.display().to_string();
    let mut args = vec!["kernels", "push", "-p", push_arg.as_str()];
    if let Some(a) = &accelerator {
        args.extend(["--accelerator", a.as_str()]);
    }
    let mut out = run_cli(&cli, &args, &env, PUSH_TIMEOUT).await?;
    if accelerator.is_some() && !out.ok && rejects_flag(&out.text, "--accelerator") {
        // Older CLI: nothing was pushed; machine_shape in the metadata carries the choice.
        compute::append_log(&app, &st, &run.id, "[labmoss] this Kaggle CLI has no --accelerator flag; using machine_shape\n");
        out = run_cli(&cli, &["kernels", "push", "-p", &push_arg], &env, PUSH_TIMEOUT).await?;
    }
    let text = out.text.trim().to_string();
    // Not logged: the waiting note says it, and the text would be read as a used-up quota later.
    if sessions_full(&text) {
        return Err(SessionsFull.into());
    }
    if !text.is_empty() {
        compute::append_log(&app, &st, &run.id, &format!("{text}\n"));
    }
    let lower = text.to_lowercase();
    if !out.ok || (lower.contains("error") && !lower.contains("successfully")) {
        if lower.contains("401") || lower.contains("403") || lower.contains("unauthorized") {
            bail!("Kaggle rejected the stored credentials — create a new API token at kaggle.com/settings and save it in Settings → Compute.\n{text}");
        }
        // The CLI prints only the status line of an HTTP error, not Kaggle's reason.
        let hint = if lower.contains("400") && lower.contains("savekernel") {
            "\nKaggle rejected the notebook itself (HTTP 400) without saying why in the CLI output. \
             Common reasons: the notebook source is 1 MB or more, or the accelerator is not available to this account."
        } else {
            ""
        };
        bail!("Kaggle push failed:\n{}{hint}", if text.is_empty() { "(no output from the Kaggle CLI)" } else { &text });
    }
    // The script is a large duplicate of snapshot.zip; it is no longer needed.
    let _ = std::fs::remove_file(push_dir.join(&code_file));

    let handle = merge_handle(&run.handle, serde_json::json!({
        "user": user, "slug": slug, "accelerator": accelerator,
        "timing": { "pushedAt": crate::db::now_ms() },
    }));
    let updated = compute::update_run(&app, &st, &run.id, RunPatch {
        status: Some("queued".into()),
        external_url: Some(format!("https://www.kaggle.com/code/{user}/{slug}")),
        handle: Some(handle.clone()),
        note: Some(QUEUED_NOTE.into()),
        ..Default::default()
    });
    let updated = match updated {
        Ok(r) => r,
        Err(e) => {
            // Deleted while it was being sent: end the notebook too, and leave nothing here.
            if compute::get_run(&st, &run.id).is_err() {
                let gone = Run { handle, ..run.clone() };
                let _ = cancel(app.clone(), st.clone(), gone).await;
                let _ = std::fs::remove_dir_all(st.run_dir(&run.id));
                return Ok(());
            }
            return Err(e);
        }
    };
    if updated.is_terminal() {
        // Stopped or given up on while it was being sent: end it on Kaggle too.
        return cancel(app, st, updated).await;
    }
    spawn_watcher(app, st, updated, POLL_EVERY);
    Ok(())
}

/// Stop a Kaggle run. Kaggle's public API has no "stop session" call, but a notebook runs
/// one version at a time: pushing a new version replaces the queued or running one, whose
/// session ends without output. So Labmoss pushes a tiny CPU-only stub over the run's notebook.
pub async fn cancel(app: AppHandle, st: SharedState, run: Run) -> anyhow::Result<()> {
    if is_waiting(&run) {
        if let Some(tok) = st.run_watchers.lock().unwrap().remove(&run.id) {
            tok.cancel();
        }
        compute::update_run(&app, &st, &run.id, RunPatch {
            status: Some("cancelled".into()),
            note: Some("stopped before it was sent to Kaggle".into()),
            ..Default::default()
        })?;
        return Ok(());
    }
    let Some((user, slug)) = handle_ref(&run) else {
        // Still being packed or sent: the push checks the run before and after, and ends it there.
        compute::update_run(&app, &st, &run.id, RunPatch {
            status: Some("cancelled".into()),
            note: Some("stopped while it was being sent to Kaggle".into()),
            ..Default::default()
        })?;
        return Ok(());
    };
    let (_, key) = kaggle_auth::credentials(&st).ok_or_else(|| anyhow!("Add your Kaggle API token in Settings → Compute"))?;
    let cli = kaggle_auth::kaggle_cli_async(&st)
        .await
        .ok_or_else(|| anyhow!("Install the Kaggle CLI in Settings → Compute"))?;
    // Stop polling first, so the watcher does not report the replaced version as failed.
    if let Some(tok) = st.run_watchers.lock().unwrap().remove(&run.id) {
        tok.cancel();
    }
    compute::append_log(&app, &st, &run.id, &format!("\n[labmoss] stopping {user}/{slug} on Kaggle\n"));
    let dir = compute::run_dir(&st, &run.id).join("kaggle").join("stop");
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).with_context(|| format!("could not create {}", dir.display()))?;
    let code_file = format!("{slug}.py");
    std::fs::write(dir.join(&code_file), stop_stub(&run.id))?;
    let meta = stop_metadata(&user, &slug, &code_file);
    std::fs::write(dir.join("kernel-metadata.json"), serde_json::to_string_pretty(&meta)?)?;
    let env = cli_env(&st, &run.id, &user, &key)?;
    let dir_arg = dir.display().to_string();
    let out = run_cli(&cli, &["kernels", "push", "-p", &dir_arg], &env, PUSH_TIMEOUT).await;
    let failed = match &out {
        Ok(o) => !o.ok || (o.text.to_lowercase().contains("error") && !o.text.to_lowercase().contains("successfully")),
        Err(_) => true,
    };
    if failed {
        // Keep watching: the run is still live on Kaggle.
        spawn_watcher(app.clone(), st.clone(), run.clone(), POLL_EVERY);
        let text = match out {
            Ok(o) => o.text.trim().to_string(),
            Err(e) => format!("{e:#}"),
        };
        compute::append_log(&app, &st, &run.id, &format!("[labmoss] stop failed: {text}\n"));
        bail!(
            "Kaggle did not accept the stop request. Stop it from the notebook page instead: https://www.kaggle.com/code/{user}/{slug}\n{text}"
        );
    }
    compute::append_log(&app, &st, &run.id, "[labmoss] stopped: Kaggle replaced the notebook version, so the run ends without output\n");
    compute::update_run(&app, &st, &run.id, RunPatch {
        status: Some("cancelled".into()),
        note: Some("stopped from Labmoss".into()),
        ..Default::default()
    })?;
    Ok(())
}

/// The script pushed over a run's notebook to stop it.
fn stop_stub(run_id: &str) -> String {
    format!("print(\"Labmoss stopped run {run_id}; this version replaces it.\")\n")
}

/// Metadata for the stop stub: same notebook, CPU only, no inputs, no internet.
fn stop_metadata(user: &str, slug: &str, code_file: &str) -> serde_json::Value {
    serde_json::json!({
        "id": format!("{user}/{slug}"),
        "title": slug,
        "code_file": code_file,
        "language": "python",
        "kernel_type": "script",
        "is_private": true,
        "enable_gpu": false,
        "enable_tpu": false,
        "enable_internet": false,
        "dataset_sources": [],
        "competition_sources": [],
        "kernel_sources": [],
    })
}

pub fn watch(app: AppHandle, st: SharedState, run: Run) {
    if run.is_terminal() {
        return;
    }
    if is_waiting(&run) {
        // Reopening the app never starts anything by itself.
        let _ = compute::update_run(&app, &st, &run.id, RunPatch {
            status: Some("cancelled".into()),
            note: Some("It was waiting for its turn when Labmoss closed, so it was never sent to Kaggle. Launch it again to run it.".into()),
            ..Default::default()
        });
        return;
    }
    if handle_ref(&run).is_none() {
        // Closed before the push finished: we never learned whether Kaggle got it.
        let _ = compute::update_run(&app, &st, &run.id, RunPatch {
            status: Some("lost".into()),
            note: Some(format!(
                "Labmoss was closed while this run was being pushed to Kaggle. Check kaggle.com/code for a notebook named {}.",
                slug_for(&run.id)
            )),
            ..Default::default()
        });
        return;
    }
    spawn_watcher(app, st, run, Duration::ZERO);
}

// ---------- watcher ----------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum KState {
    Queued,
    Running,
    Complete,
    Error,
    Cancelled,
}

impl KState {
    fn is_terminal(self) -> bool {
        matches!(self, KState::Complete | KState::Error | KState::Cancelled)
    }
}

fn spawn_watcher(app: AppHandle, st: SharedState, run: Run, first_delay: Duration) {
    let tok = compute::watcher_token(&st, &run.id);
    tauri::async_runtime::spawn(async move {
        poll_loop(&app, &st, &run.id, first_delay, &tok).await;
        if !tok.is_cancelled() {
            st.run_watchers.lock().unwrap().remove(&run.id);
        }
    });
}

async fn poll_loop(app: &AppHandle, st: &SharedState, run_id: &str, first_delay: Duration, tok: &CancellationToken) {
    let mut delay = first_delay;
    let mut failures: u32 = 0;
    // The live-log follower wakes this loop when its stream ends (often: notebook done).
    let wake = Arc::new(Notify::new());
    let mut live: Option<LiveFollower> = None;
    loop {
        tokio::select! {
            _ = tok.cancelled() => {
                if let Some(l) = live.take() { l.stop().await; }
                return;
            }
            _ = tokio::time::sleep(delay) => {}
            _ = wake.notified() => {}
        }
        let run = match compute::get_run(st, run_id) {
            Ok(r) if !r.is_terminal() => r,
            _ => {
                if let Some(l) = live.take() {
                    l.stop().await;
                }
                return;
            }
        };
        match poll_once(app, st, &run).await {
            Ok((state, failure)) if state.is_terminal() => {
                record_timing(app, st, &run.id, TimingEvent::Poll(state));
                report_recovered(app, st, &run, failures);
                // Stop (and flush) the live stream before the final import reads its count.
                if let Some(l) = live.take() {
                    l.stop().await;
                }
                finalize(app, st, &run, state, failure, tok).await;
                if !tok.is_cancelled() {
                    super::quota::refresh_in_background(st);
                }
                return;
            }
            Ok((state, _)) => {
                record_timing(app, st, &run.id, TimingEvent::Poll(state));
                report_recovered(app, st, &run, failures);
                failures = 0;
                delay = POLL_EVERY;
                if state == KState::Queued {
                    report_long_queue(app, st, &run.id);
                }
                // Start as soon as Kaggle knows the run: it may never report "running"
                // (queued -> complete), and a short run can end within one poll interval.
                if matches!(state, KState::Queued | KState::Running) && live.is_none() && live_allowed(st, &run.id) {
                    if let Some((user, slug)) = handle_ref(&run) {
                        live = Some(LiveFollower::start(app, st, &run.id, format!("{user}/{slug}"), wake.clone(), tok));
                    }
                }
            }
            Err(e) => {
                record_timing(app, st, &run.id, TimingEvent::PollFailed(redact_secrets(st, &format!("{e:#}"))));
                failures += 1;
                delay = (POLL_EVERY * 2u32.saturating_pow(failures.min(5))).min(MAX_BACKOFF);
                if failures == ATTENTION_AFTER {
                    report_attention(app, st, &run, &redact_secrets(st, &format!("{e:#}")), failures);
                }
            }
        }
    }
}

/// Consecutive failed status checks before the chat is told (one notice per outage).
const ATTENTION_AFTER: u32 = 3;

/// Outage bookkeeping lives in the run handle so it survives an app restart:
/// `outages` counts outages reported so far, `attentionOpen` is set until recovery.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
struct OutageState {
    outages: u64,
    open: bool,
}

fn outage_state(run: &Run) -> OutageState {
    OutageState {
        outages: run.handle.get("outages").and_then(|v| v.as_u64()).unwrap_or(0),
        open: run.handle.get("attentionOpen").and_then(|v| v.as_bool()).unwrap_or(false),
    }
}

fn with_outage(handle: &serde_json::Value, o: OutageState) -> serde_json::Value {
    let mut h = handle.as_object().cloned().unwrap_or_default();
    h.insert("outages".into(), serde_json::json!(o.outages));
    h.insert("attentionOpen".into(), serde_json::json!(o.open));
    serde_json::Value::Object(h)
}

fn outage_payload(run: &Run, kind: &str, outage_n: u64, error: Option<&str>, failures: u32) -> serde_json::Value {
    let message = if kind == "attention" {
        format!(
            "Labmoss has failed to check this Kaggle run {failures} times in a row and keeps retrying with backoff (up to every {} min). \
             The notebook itself may still be running on Kaggle.",
            MAX_BACKOFF.as_secs() / 60
        )
    } else {
        "Labmoss can check this Kaggle run again; tracking continues normally.".to_string()
    };
    serde_json::json!({
        "runId": run.id,
        "backend": run.backend,
        "command": run.command,
        "status": run.status,
        "externalUrl": run.external_url,
        "outage": outage_n,
        "consecutiveFailures": failures,
        "error": error,
        "message": message,
    })
}

fn report_attention(app: &AppHandle, st: &SharedState, run: &Run, error: &str, failures: u32) {
    // Re-read: the failed check and the live log changed the handle since `run` was loaded.
    let run = &compute::get_run(st, &run.id).unwrap_or_else(|_| run.clone());
    let prev = outage_state(run);
    // After a restart mid-outage the open outage is reused rather than counted again.
    let o = if prev.open { prev } else { OutageState { outages: prev.outages + 1, open: true } };
    let _ = compute::update_run(app, st, &run.id, RunPatch {
        note: Some(format!("{STATUS_FAIL_NOTE} ({error}); retrying every few minutes")),
        handle: Some(with_outage(&run.handle, o)),
        ..Default::default()
    });
    if let Some(chat_id) = &run.chat_id {
        let payload = outage_payload(run, "attention", o.outages, Some(error), failures);
        let _ = compute::add_notice(app, st, chat_id, Some(&run.id), "attention", payload, &format!("attention:{}:{}", run.id, o.outages));
    }
}

/// Tell the chat once that a run has been in Kaggle's queue for a long time, with ways out.
fn report_long_queue(app: &AppHandle, st: &SharedState, run_id: &str) {
    let Ok(run) = compute::get_run(st, run_id) else { return };
    if !long_queued(&run, crate::db::now_ms()) || run.handle.get("longQueue").is_some() {
        return;
    }
    let _ = compute::update_run(app, st, run_id, RunPatch {
        handle: Some(merge_handle(&run.handle, serde_json::json!({ "longQueue": true }))),
        note: note_is_ours(run.note.as_deref()).then(|| LONG_QUEUE_NOTE.to_string()),
        ..Default::default()
    });
    let Some(chat_id) = &run.chat_id else { return };
    let gpu = compute::run_accelerator(&run);
    let payload = serde_json::json!({
        "runId": run.id,
        "backend": run.backend,
        "command": run.command,
        "note": compute::run_label(&run),
        "status": run.status,
        "externalUrl": run.external_url,
        "accelerator": gpu,
        "message": format!(
            "This run has waited {} minutes in Kaggle's queue{} and has not started. It may still start by itself. \
             Other ways: stop it and launch it on another accelerator ({}), on a Kaggle CPU if the job is small, or on this PC. \
             The weekly GPU hours are not used while it waits.",
            LONG_QUEUE.as_secs() / 60,
            gpu.as_deref().map(|g| format!(" for {g}")).unwrap_or_default(),
            compute::KAGGLE_ACCELERATORS.iter().filter(|a| Some(**a) != gpu.as_deref()).copied().collect::<Vec<_>>().join(", "),
        ),
    });
    let _ = compute::add_notice(app, st, chat_id, Some(&run.id), "attention", payload, &format!("queue:{}", run.id));
}

/// Called after a successful status check; reports the end of an open outage once.
fn report_recovered(app: &AppHandle, st: &SharedState, run: &Run, failures: u32) {
    // Re-read: report_attention may have changed the handle since `run` was loaded.
    let run = compute::get_run(st, &run.id).unwrap_or_else(|_| run.clone());
    let o = outage_state(&run);
    if !o.open {
        return;
    }
    let _ = compute::update_run(app, st, &run.id, RunPatch {
        handle: Some(with_outage(&run.handle, OutageState { open: false, ..o })),
        ..Default::default()
    });
    if let Some(chat_id) = &run.chat_id {
        let payload = outage_payload(&run, "recovered", o.outages, None, failures);
        let _ = compute::add_notice(app, st, chat_id, Some(&run.id), "recovered", payload, &format!("recovered:{}:{}", run.id, o.outages));
    }
}

/// Strip the stored Kaggle key and any access token from text shown to the agent.
fn redact_secrets(st: &SharedState, text: &str) -> String {
    let mut s = text.to_string();
    if let Some((_, key)) = kaggle_auth::credentials(st) {
        if key.len() >= 4 {
            s = s.replace(&key, "***");
        }
    }
    if let Ok(re) = regex::Regex::new(r"KGAT_[A-Za-z0-9_\-]+") {
        s = re.replace_all(&s, "KGAT_***").into_owned();
    }
    s.chars().take(600).collect()
}

/// One status check: Kaggle's state (and failure message). Non-terminal states are
/// recorded on the run here ("queued" / "running").
async fn poll_once(app: &AppHandle, st: &SharedState, run: &Run) -> anyhow::Result<(KState, Option<String>)> {
    let (user, slug) = handle_ref(run).ok_or_else(|| anyhow!("run has no Kaggle handle"))?;
    let (cred_user, key) = kaggle_auth::credentials(st)
        .ok_or_else(|| anyhow!("Kaggle credentials are missing; add them in Settings → Compute to keep tracking this run"))?;
    let cli = kaggle_auth::kaggle_cli_async(st)
        .await
        .ok_or_else(|| anyhow!("the Kaggle CLI is not installed; install it in Settings → Compute"))?;
    let env = cli_env(st, &run.id, &cred_user, &key)?;
    let kref = format!("{user}/{slug}");
    let out = run_cli(&cli, &["kernels", "status", &kref], &env, STATUS_TIMEOUT).await?;
    if !out.ok {
        bail!("{}", last_line(&out.text));
    }
    let state = parse_status(&out.text, &kref).ok_or_else(|| anyhow!("unrecognized Kaggle status: {}", last_line(&out.text)))?;
    if state.is_terminal() {
        return Ok((state, failure_message(&out.text)));
    }
    // Re-read: the live follower may already have marked the run running.
    let run = compute::get_run(st, &run.id).unwrap_or_else(|_| run.clone());
    // Never step back from running to queued (Kaggle's status can lag the live log).
    let running = state == KState::Running || run.status == "running";
    set_live_status(app, st, &run, running)?;
    Ok((state, None))
}

fn note_is_ours(note: Option<&str>) -> bool {
    let n = note.unwrap_or("");
    n.is_empty() || n == QUEUED_NOTE || n == RUNNING_NOTE || n == LONG_QUEUE_NOTE || n == crate::progress::FETCHING_NOTE || LEGACY_NOTES.contains(&n) || n.starts_with(STATUS_FAIL_NOTE)
}

/// Set "queued"/"running" (and our note) when it differs from what is stored.
fn set_live_status(app: &AppHandle, st: &SharedState, run: &Run, running: bool) -> anyhow::Result<()> {
    let long = run.handle.get("longQueue").is_some();
    let (status, note) = if running { ("running", RUNNING_NOTE) } else { ("queued", if long { LONG_QUEUE_NOTE } else { QUEUED_NOTE }) };
    let ours = note_is_ours(run.note.as_deref());
    if run.status != status || (ours && run.note.as_deref() != Some(note)) {
        compute::update_run(app, st, &run.id, RunPatch {
            status: Some(status.into()),
            note: ours.then(|| note.to_string()),
            ..Default::default()
        })?;
    }
    Ok(())
}

// ---------- live log (`kernels logs --follow`) ----------

/// Persisted live-stream progress (`kaggle/live.json`).
#[derive(Debug, Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct LiveProgress {
    /// stdout lines of the follow stream handled so far (the replay skip count).
    seen: u64,
    /// Of those, lines that belong to the notebook log (not CLI noise).
    kernel_lines: u64,
    /// The last notebook lines shown live (no sampler or blank lines, trailing space
    /// trimmed); the final import finds them in the downloaded log and appends the rest.
    tail: Vec<String>,
    /// Set when streaming stopped for good (unsupported CLI or repeated failures).
    stopped: bool,
    /// A note about the live log was written to the run log.
    noted: bool,
}

fn live_path(st: &SharedState, run_id: &str) -> PathBuf {
    compute::run_dir(st, run_id).join("kaggle").join("live.json")
}

fn load_live(st: &SharedState, run_id: &str) -> LiveProgress {
    std::fs::read_to_string(live_path(st, run_id)).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
}

fn save_live(st: &SharedState, run_id: &str, p: &LiveProgress) {
    let path = live_path(st, run_id);
    if let Some(d) = path.parent() {
        let _ = std::fs::create_dir_all(d);
    }
    let tmp = path.with_extension("json.tmp");
    if std::fs::write(&tmp, serde_json::to_string(p).unwrap_or_default()).is_ok() {
        let _ = std::fs::rename(&tmp, &path);
    }
}

impl LiveProgress {
    fn note_kernel_line(&mut self, line: &str) {
        self.kernel_lines += 1;
        if let Some(l) = tail_key(line) {
            if self.tail.len() >= LIVE_TAIL_MAX {
                self.tail.remove(0);
            }
            self.tail.push(l);
        }
    }
}

/// How a notebook line is compared between the live stream and the downloaded log.
fn tail_key(line: &str) -> Option<String> {
    let l = line.trim_end();
    (!l.trim().is_empty() && !l.contains(RES_MARKER)).then(|| l.to_string())
}

fn live_allowed(st: &SharedState, run_id: &str) -> bool {
    !load_live(st, run_id).stopped
}

struct LiveFollower {
    tok: CancellationToken,
    join: tauri::async_runtime::JoinHandle<()>,
}

impl LiveFollower {
    fn start(app: &AppHandle, st: &SharedState, run_id: &str, kref: String, wake: Arc<Notify>, parent: &CancellationToken) -> Self {
        let tok = parent.child_token();
        let (app, st, run_id, t) = (app.clone(), st.clone(), run_id.to_string(), tok.clone());
        let join = tauri::async_runtime::spawn(async move {
            follow_logs(&app, &st, &run_id, &kref, &wake, &t).await;
        });
        LiveFollower { tok, join }
    }

    /// Stop the stream; returns once pending lines are written.
    async fn stop(self) {
        self.tok.cancel();
        let _ = tokio::time::timeout(Duration::from_secs(20), self.join).await;
    }
}

enum FollowEnd {
    Cancelled,
    /// The CLI cannot stream logs (no `logs` command or no `--follow`).
    Unsupported(String),
    Exited { new_lines: u64, ok: bool, error: String },
}

async fn follow_logs(app: &AppHandle, st: &SharedState, run_id: &str, kref: &str, wake: &Notify, tok: &CancellationToken) {
    let mut failures: u32 = 0;
    let mut last_error = String::new();
    let mut queued_wait = false;
    loop {
        if tok.is_cancelled() || compute::get_run(st, run_id).map(|r| r.is_terminal()).unwrap_or(true) {
            return;
        }
        let end = match follow_once(app, st, run_id, kref, tok).await {
            Ok(e) => e,
            Err(e) => FollowEnd::Exited { new_lines: 0, ok: false, error: format!("{e:#}") },
        };
        // The stream ending usually means the notebook finished: check now.
        wake.notify_one();
        match end {
            FollowEnd::Cancelled => return,
            FollowEnd::Unsupported(why) => {
                stop_live(app, st, run_id, &format!("this Kaggle CLI cannot stream logs ({why}); update it with `pip install -U kaggle`"));
                return;
            }
            FollowEnd::Exited { new_lines, ok, error } => {
                // Live output marks the run "running", so "queued" here means Kaggle has
                // not started the session yet: an empty stream is expected, not a failure.
                let queued = compute::get_run(st, run_id).map(|r| r.status == "queued").unwrap_or(false);
                if new_lines > 0 {
                    failures = 0;
                } else if queued {
                    queued_wait = true;
                } else {
                    failures += 1;
                    if !ok && !error.is_empty() {
                        last_error = error;
                    }
                }
            }
        }
        if failures >= LIVE_MAX_FAILURES {
            let why = if last_error.is_empty() { "no new output".to_string() } else { last_error.clone() };
            stop_live(app, st, run_id, &format!("live log stopped after {LIVE_MAX_FAILURES} attempts ({why})"));
            return;
        }
        let backoff = if std::mem::take(&mut queued_wait) { LIVE_QUEUED_RETRY } else { Duration::from_secs(5 * 3u64.pow(failures)) };
        tokio::select! {
            _ = tok.cancelled() => return,
            _ = tokio::time::sleep(backoff) => {}
        }
    }
}

/// Give up on live streaming for this run; note it in the run log once.
fn stop_live(app: &AppHandle, st: &SharedState, run_id: &str, why: &str) {
    let mut p = load_live(st, run_id);
    p.stopped = true;
    let note = !p.noted;
    p.noted = true;
    save_live(st, run_id, &p);
    if note {
        let why = redact_secrets(st, why);
        compute::append_log(app, st, run_id, &format!("[labmoss] {why}; the full log arrives when the notebook finishes\n"));
    }
}

/// One `kernels logs <ref> --follow` process, read line by line until it exits.
async fn follow_once(app: &AppHandle, st: &SharedState, run_id: &str, kref: &str, tok: &CancellationToken) -> anyhow::Result<FollowEnd> {
    let (cred_user, key) = kaggle_auth::credentials(st).ok_or_else(|| anyhow!("Kaggle credentials are missing"))?;
    let cli = kaggle_auth::kaggle_cli_async(st).await.ok_or_else(|| anyhow!("the Kaggle CLI is not installed"))?;
    let env = cli_env(st, run_id, &cred_user, &key)?;
    let mut c = proc::command_for(&cli);
    c.env_remove("KAGGLE_API_TOKEN");
    c.args(["kernels", "logs", kref, "--follow"])
        .envs(env.iter().map(|(k, v)| (k.as_str(), v.as_str())))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = c.spawn().context("could not start the Kaggle CLI")?;
    let pid = child.id();
    proc::tie_to_app(pid);
    let stdout = child.stdout.take().ok_or_else(|| anyhow!("no stdout from the Kaggle CLI"))?;
    let stderr = child.stderr.take();
    let err_task = tokio::spawn(async move {
        let mut buf = Vec::new();
        if let Some(mut e) = stderr {
            let _ = (&mut e).take(16 * 1024).read_to_end(&mut buf).await;
            // Keep draining so the CLI never blocks on a full pipe.
            let _ = tokio::io::copy(&mut e, &mut tokio::io::sink()).await;
        }
        String::from_utf8_lossy(&buf).into_owned()
    });

    let mut progress = load_live(st, run_id);
    let mut reader = tokio::io::BufReader::new(stdout);
    let mut raw: Vec<u8> = Vec::new();
    let mut idx: u64 = 0;
    let mut pending = LiveBatch::default();
    let mut new_lines: u64 = 0;
    let mut cancelled = false;
    loop {
        tokio::select! {
            _ = tok.cancelled() => {
                cancelled = true;
                break;
            }
            r = tokio::time::timeout(LIVE_FLUSH_EVERY, reader.read_until(b'\n', &mut raw)) => match r {
                // read_until keeps partial bytes in `raw`, so a timeout loses nothing.
                Err(_) => pending.flush(app, st, run_id, &progress),
                Ok(Ok(0)) => break,
                Ok(Ok(_)) => {
                    if raw.last() != Some(&b'\n') {
                        continue;
                    }
                    let line = take_line(&mut raw);
                    idx += 1;
                    if idx <= progress.seen {
                        continue; // replayed from an earlier connection
                    }
                    progress.seen = idx;
                    new_lines += 1;
                    if !is_cli_noise(&line) {
                        progress.note_kernel_line(&line);
                        pending.push(&line);
                    }
                    if pending.text.len() > 64 * 1024 {
                        pending.flush(app, st, run_id, &progress);
                    }
                }
                Ok(Err(_)) => break,
            }
        }
    }
    // A last line without a newline (stream cut mid-line) is handled like any other.
    if !cancelled && !raw.is_empty() {
        let line = take_line(&mut raw);
        idx += 1;
        if idx > progress.seen {
            progress.seen = idx;
            new_lines += 1;
            if !is_cli_noise(&line) {
                progress.note_kernel_line(&line);
                pending.push(&line);
            }
        }
    }
    pending.flush(app, st, run_id, &progress);
    if cancelled {
        if let Some(pid) = pid {
            let _ = tokio::task::spawn_blocking(move || proc::kill_tree(pid)).await;
        }
        let _ = child.kill().await;
        err_task.abort();
        return Ok(FollowEnd::Cancelled);
    }
    let ok = tokio::time::timeout(Duration::from_secs(10), child.wait()).await.ok().and_then(|r| r.ok()).map(|s| s.success()).unwrap_or(false);
    let err_text = tokio::time::timeout(Duration::from_secs(5), err_task).await.ok().and_then(|r| r.ok()).unwrap_or_default();
    if !ok && (rejects_flag(&err_text, "--follow") || (err_text.contains("invalid choice") && err_text.contains("'logs'"))) {
        return Ok(FollowEnd::Unsupported(last_line(&err_text)));
    }
    Ok(FollowEnd::Exited { new_lines, ok, error: if ok { String::new() } else { last_line(&err_text) } })
}

/// Bytes of one line (newline and trailing CR removed), lossily decoded; clears `raw`.
fn take_line(raw: &mut Vec<u8>) -> String {
    let mut end = raw.len();
    while end > 0 && (raw[end - 1] == b'\n' || raw[end - 1] == b'\r') {
        end -= 1;
    }
    let s = String::from_utf8_lossy(&raw[..end]).into_owned();
    raw.clear();
    s
}

/// Lines the Kaggle CLI itself prints on stdout (not part of the notebook log).
fn is_cli_noise(line: &str) -> bool {
    line.starts_with("Warning: Looks like you're using an outdated") || line.starts_with("Warning: Your Kaggle API key is readable")
}

/// Lines waiting to be written: log text and resource samples.
#[derive(Default)]
struct LiveBatch {
    text: String,
    samples: Vec<ResourceSample>,
    marked_running: bool,
}

impl LiveBatch {
    fn push(&mut self, line: &str) {
        match parse_res_line(line) {
            Some(mut s) => self.samples.append(&mut s),
            None if line.contains(RES_MARKER) => {} // malformed sampler line: not for the log
            None => {
                self.text.push_str(line);
                self.text.push('\n');
            }
        }
    }

    fn flush(&mut self, app: &AppHandle, st: &SharedState, run_id: &str, progress: &LiveProgress) {
        let had_output = !self.text.is_empty() || !self.samples.is_empty();
        if !self.text.is_empty() {
            compute::append_log(app, st, run_id, &std::mem::take(&mut self.text));
        }
        if !self.samples.is_empty() {
            resources::append_samples(app, st, run_id, &std::mem::take(&mut self.samples));
        }
        // Keep the stop flags another writer may have set.
        let stored = load_live(st, run_id);
        if stored.seen != progress.seen || stored.kernel_lines != progress.kernel_lines || stored.tail != progress.tail {
            save_live(st, run_id, &LiveProgress {
                seen: progress.seen,
                kernel_lines: progress.kernel_lines,
                tail: progress.tail.clone(),
                ..stored
            });
        }
        // Output from the session proves it is running, whatever the status poll says.
        if had_output && !self.marked_running {
            if let Ok(r) = compute::get_run(st, run_id) {
                if r.status == "queued" {
                    let _ = set_live_status(app, st, &r, true);
                }
                record_timing(app, st, run_id, TimingEvent::LiveOutput);
                self.marked_running = r.status == "queued" || r.status == "running";
            }
        }
    }
}

/// `::lf-res:: [ {..}, .. ]` (or a single object) -> samples; None if not such a line.
fn parse_res_line(line: &str) -> Option<Vec<ResourceSample>> {
    let i = line.find(RES_MARKER)?;
    let v: serde_json::Value = serde_json::from_str(line[i + RES_MARKER.len()..].trim()).ok()?;
    let items = match v {
        serde_json::Value::Array(a) => a,
        o @ serde_json::Value::Object(_) => vec![o],
        _ => return None,
    };
    Some(items.into_iter().filter_map(|x| serde_json::from_value::<ResourceSample>(x).ok()).map(with_source).collect())
}

/// Everything this backend imports ran on Kaggle; the contract's source is "local" | "kaggle".
fn with_source(mut s: ResourceSample) -> ResourceSample {
    s.source = "kaggle".into();
    s
}

/// The runner's `lf_out/resources.jsonl` (one sample per line; bad lines skipped).
fn parse_resource_file(text: &str) -> Vec<ResourceSample> {
    text.lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .filter_map(|l| serde_json::from_str::<ResourceSample>(l).ok())
        .filter(|s| s.t > 0)
        .map(with_source)
        .collect()
}

async fn finalize(app: &AppHandle, st: &SharedState, run: &Run, state: KState, failure: Option<String>, tok: &CancellationToken) {
    let Some((user, slug)) = handle_ref(run) else { return };
    let kdir = compute::run_dir(st, &run.id).join("kaggle");
    let out_dir = kdir.join("output");
    let _ = std::fs::create_dir_all(&out_dir);
    let _ = compute::update_run(app, st, &run.id, RunPatch { note: Some(crate::progress::FETCHING_NOTE.into()), ..Default::default() });

    let mut download_err: Option<String> = None;
    for attempt in 0..3u32 {
        if attempt > 0 {
            tokio::select! {
                _ = tok.cancelled() => return,
                _ = tokio::time::sleep(Duration::from_secs(20 * attempt as u64)) => {}
            }
        }
        match download_output(st, run, &user, &slug, &out_dir).await {
            Ok(()) => {
                download_err = None;
                break;
            }
            Err(e) => download_err = Some(format!("{e:#}")),
        }
    }
    if tok.is_cancelled() || compute::get_run(st, &run.id).map(|r| r.is_terminal()).unwrap_or(true) {
        return;
    }

    let lf_out = out_dir.join("lf_out");
    let receipt = std::fs::read_to_string(lf_out.join("exit.json"))
        .ok()
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok());
    import_logs(app, st, run, &out_dir, &slug, receipt.is_some(), &kdir);
    // The runner's full 5 s sample file supersedes the coarser live samples. Done before
    // the terminal update so the run's notice carries the resource summary.
    if let Ok(text) = std::fs::read_to_string(lf_out.join("resources.jsonl")) {
        let samples = parse_resource_file(&text);
        if !samples.is_empty() {
            resources::replace_samples(app, st, &run.id, &samples);
        }
    }

    let exit_code = receipt.as_ref().and_then(|r| r.get("exit_code")).and_then(|c| c.as_i64());
    let runner_cancelled = receipt.as_ref().and_then(|r| r.get("cancelled")).and_then(|c| c.as_bool()).unwrap_or(false);

    let (status, note) = if state == KState::Cancelled || runner_cancelled {
        ("cancelled", "Cancelled on Kaggle".to_string())
    } else if state == KState::Complete && exit_code == Some(0) {
        ("succeeded", "Finished on Kaggle".to_string())
    } else if let Some(e) = &download_err {
        ("failed", format!("Kaggle finished but its output could not be downloaded ({e}); see the notebook page for logs"))
    } else if state == KState::Error {
        match failure {
            Some(m) => ("failed", format!("Kaggle reported an error: {m}")),
            None => ("failed", "Kaggle reported an error; see the log or the notebook page".to_string()),
        }
    } else if let Some(c) = exit_code {
        ("failed", format!("The command exited with code {c} on Kaggle"))
    } else {
        ("failed", "The notebook finished without an exit receipt; the runner did not complete — see the log".to_string())
    };
    if let Some(e) = &download_err {
        compute::append_log(app, st, &run.id, &format!("\n[labmoss] could not download Kaggle output: {e}\n"));
    }
    // The runner's receipts give the real on-Kaggle start/end (status polling only sees
    // "running" to within a poll interval, if at all); queue time is excluded.
    let started_receipt = std::fs::read_to_string(lf_out.join("started"))
        .ok()
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok());
    let (started_at, ended_at) = receipt_times(started_receipt.as_ref(), receipt.as_ref());
    record_timing(app, st, &run.id, TimingEvent::Finished { started_on_kaggle: started_at });
    let _ = compute::update_run(app, st, &run.id, RunPatch {
        status: Some(status.into()),
        exit_code,
        note: Some(note),
        started_at,
        ended_at,
        ..Default::default()
    });
}

// ---------- queue-time instrumentation ----------
//
// `handle.timing` records how long a Kaggle run waited and how well tracking went:
// pushedAt, runningAt (+ runningSource "status" | "log"), startedOnKaggleAt (runner receipt),
// queueMs, polls, pollFailures, lastPollAt, lastPollError, lastState. It lives in the handle so it
// survives a restart, and is shown on the run page, in the Tasks panel and to the agent.

#[derive(Debug, Clone)]
enum TimingEvent {
    Poll(KState),
    PollFailed(String),
    LiveOutput,
    Finished { started_on_kaggle: Option<i64> },
}

fn kstate_name(s: KState) -> &'static str {
    match s {
        KState::Queued => "queued",
        KState::Running => "running",
        KState::Complete => "complete",
        KState::Error => "error",
        KState::Cancelled => "cancelled",
    }
}

/// The handle with `timing` updated for one event at `now` (pure, for tests).
fn apply_timing(handle: &serde_json::Value, ev: &TimingEvent, now: i64) -> serde_json::Value {
    let mut h = handle.as_object().cloned().unwrap_or_default();
    let mut t = h.get("timing").and_then(|v| v.as_object()).cloned().unwrap_or_default();
    let num = |t: &serde_json::Map<String, serde_json::Value>, k: &str| t.get(k).and_then(|v| v.as_i64());
    let mark_running = |t: &mut serde_json::Map<String, serde_json::Value>, source: &str| {
        if num(t, "runningAt").is_none() {
            t.insert("runningAt".into(), now.into());
            t.insert("runningSource".into(), source.into());
        }
    };
    match ev {
        TimingEvent::Poll(state) => {
            t.insert("polls".into(), (num(&t, "polls").unwrap_or(0) + 1).into());
            t.insert("lastPollAt".into(), now.into());
            t.insert("lastState".into(), kstate_name(*state).into());
            if *state == KState::Running {
                mark_running(&mut t, "status");
            }
        }
        TimingEvent::PollFailed(e) => {
            t.insert("pollFailures".into(), (num(&t, "pollFailures").unwrap_or(0) + 1).into());
            t.insert("lastPollAt".into(), now.into());
            t.insert("lastPollError".into(), e.chars().take(240).collect::<String>().into());
        }
        TimingEvent::LiveOutput => mark_running(&mut t, "log"),
        TimingEvent::Finished { started_on_kaggle } => {
            if let Some(s) = started_on_kaggle {
                t.insert("startedOnKaggleAt".into(), (*s).into());
            }
            let start = started_on_kaggle.or_else(|| num(&t, "runningAt"));
            if let (Some(p), Some(s)) = (num(&t, "pushedAt"), start) {
                if s >= p {
                    t.insert("queueMs".into(), (s - p).into());
                }
            }
        }
    }
    h.insert("timing".into(), serde_json::Value::Object(t));
    serde_json::Value::Object(h)
}

/// Record one timing event on the run (re-read first: other writers update the handle too).
fn record_timing(app: &AppHandle, st: &SharedState, run_id: &str, ev: TimingEvent) {
    let Ok(run) = compute::get_run(st, run_id) else { return };
    if matches!(ev, TimingEvent::LiveOutput)
        && run.handle.get("timing").and_then(|t| t.get("runningAt")).is_some_and(|v| !v.is_null())
    {
        return;
    }
    let handle = apply_timing(&run.handle, &ev, crate::db::now_ms());
    let _ = compute::update_run(app, st, run_id, RunPatch { handle: Some(handle), ..Default::default() });
}

/// One line for the agent and the UI: how long the run waited in Kaggle's queue, tracking health.
pub fn timing_line(run: &Run, now: i64) -> Option<String> {
    let t = run.handle.get("timing")?.as_object()?;
    let num = |k: &str| t.get(k).and_then(|v| v.as_i64());
    let pushed = num("pushedAt")?;
    let mins = |ms: i64| {
        let s = (ms / 1000).max(0);
        if s < 60 { format!("{s}s") } else if s < 3600 { format!("{}m {}s", s / 60, s % 60) } else { format!("{}h {}m", s / 3600, (s % 3600) / 60) }
    };
    let mut parts = Vec::new();
    let start = num("startedOnKaggleAt").or(num("runningAt"));
    match (num("queueMs"), start) {
        (Some(q), _) => parts.push(format!("waited {} in Kaggle's queue", mins(q))),
        (None, Some(s)) => parts.push(format!("waited {} in Kaggle's queue", mins(s - pushed))),
        (None, None) if !run.is_terminal() => parts.push(format!("queued on Kaggle for {} so far", mins(now - pushed))),
        _ => {}
    }
    let polls = num("polls").unwrap_or(0);
    let fails = num("pollFailures").unwrap_or(0);
    if fails > 0 {
        let last = t.get("lastPollError").and_then(|v| v.as_str()).unwrap_or("");
        parts.push(format!("{fails} of {} status checks failed{}", polls + fails, if last.is_empty() { String::new() } else { format!(" (last: {last})") }));
    }
    (!parts.is_empty()).then(|| parts.join("; "))
}

/// Runner receipt times (epoch seconds, float) → epoch ms. Each is kept only if
/// plausible; an end before the start drops the end.
fn receipt_times(started: Option<&serde_json::Value>, exit: Option<&serde_json::Value>) -> (Option<i64>, Option<i64>) {
    let ms = |v: Option<&serde_json::Value>, k: &str| {
        v.and_then(|r| r.get(k)).and_then(|t| t.as_f64()).filter(|t| t.is_finite() && *t > 1.0e9).map(|t| (t * 1000.0).round() as i64)
    };
    let s = ms(started, "started_at");
    let e = ms(exit, "ended_at").filter(|e| s.map_or(true, |s| *e >= s));
    (s, e)
}

#[cfg(test)]
mod timing_tests {
    use super::*;
    use serde_json::json;

    fn run_with(handle: serde_json::Value, status: &str) -> Run {
        serde_json::from_value(json!({
            "id": "run_t", "projectId": "p", "backend": "kaggle", "command": "python t.py", "status": status,
            "handle": handle, "metrics": {}, "gpu": true, "createdAt": 0
        }))
        .unwrap()
    }

    #[test]
    fn queue_time_from_receipt_or_first_running() {
        let h = json!({"slug": "s", "timing": {"pushedAt": 1_000}});
        let h = apply_timing(&h, &TimingEvent::Poll(KState::Queued), 31_000);
        let h = apply_timing(&h, &TimingEvent::PollFailed("HTTP 503".into()), 76_000);
        let h = apply_timing(&h, &TimingEvent::LiveOutput, 200_000);
        let h = apply_timing(&h, &TimingEvent::Poll(KState::Running), 250_000);
        let t = &h["timing"];
        assert_eq!(t["polls"], 2);
        assert_eq!(t["pollFailures"], 1);
        assert_eq!(t["runningAt"], 200_000);
        assert_eq!(t["runningSource"], "log");
        assert_eq!(h["slug"], "s");
        // The runner's receipt is the real start and wins over the first sighting.
        let done = apply_timing(&h, &TimingEvent::Finished { started_on_kaggle: Some(181_000) }, 400_000);
        assert_eq!(done["timing"]["queueMs"], 180_000);
        let line = timing_line(&run_with(done, "succeeded"), 400_000).unwrap();
        assert!(line.contains("waited 3m 0s in Kaggle's queue"), "{line}");
        assert!(line.contains("1 of 3 status checks failed (last: HTTP 503)"), "{line}");
        // Without a receipt the first running sighting is used.
        let no_receipt = apply_timing(&h, &TimingEvent::Finished { started_on_kaggle: None }, 400_000);
        assert_eq!(no_receipt["timing"]["queueMs"], 199_000);
    }

    #[test]
    fn still_queued_shows_time_so_far() {
        let h = json!({"timing": {"pushedAt": 0}});
        let line = timing_line(&run_with(h, "queued"), 5 * 60_000 + 7_000).unwrap();
        assert_eq!(line, "queued on Kaggle for 5m 7s so far");
        assert!(timing_line(&run_with(json!({}), "queued"), 1).is_none());
    }
}

#[cfg(test)]
mod receipt_tests {
    use super::receipt_times;
    use serde_json::json;

    #[test]
    fn reads_real_kaggle_receipts() {
        let s = json!({"started_at": 1795238396.9914138, "run_id": "run_x"});
        let e = json!({"exit_code": 0, "ended_at": 1795238433.21464, "cancelled": false});
        let (a, b) = receipt_times(Some(&s), Some(&e));
        assert_eq!((b.unwrap() - a.unwrap()) / 1000, 36);
    }

    #[test]
    fn rejects_missing_or_backwards_times() {
        assert_eq!(receipt_times(None, None), (None, None));
        let s = json!({"started_at": 2000000000.0});
        let e = json!({"ended_at": 1900000000.0});
        assert_eq!(receipt_times(Some(&s), Some(&e)), (Some(2000000000000), None));
        assert_eq!(receipt_times(Some(&json!({"started_at": "x"})), None), (None, None));
    }
}

async fn download_output(st: &SharedState, run: &Run, user: &str, slug: &str, out_dir: &Path) -> anyhow::Result<()> {
    // Kaggle does not say how much there is, so only what has arrived is shown.
    let t = crate::transfers::Transfer::start("download", "Run results", "Kaggle", Some(&run.id), None);
    let fetch = fetch_output(st, run, user, slug, out_dir);
    tokio::pin!(fetch);
    let mut tick = tokio::time::interval(Duration::from_secs(1));
    loop {
        tokio::select! {
            r = &mut fetch => {
                if r.is_ok() {
                    t.finish();
                }
                return r;
            }
            _ = tick.tick() => {
                let dir = out_dir.to_path_buf();
                t.at(tokio::task::spawn_blocking(move || crate::hf::dir_size(&dir)).await.unwrap_or(0));
            }
        }
    }
}

async fn fetch_output(st: &SharedState, run: &Run, user: &str, slug: &str, out_dir: &Path) -> anyhow::Result<()> {
    let (cred_user, key) = kaggle_auth::credentials(st).ok_or_else(|| anyhow!("Kaggle credentials are missing"))?;
    let cli = kaggle_auth::kaggle_cli_async(st).await.ok_or_else(|| anyhow!("the Kaggle CLI is not installed"))?;
    let env = cli_env(st, &run.id, &cred_user, &key)?;
    let kref = format!("{user}/{slug}");
    let path = out_dir.display().to_string();
    let mut out = run_cli(&cli, &["kernels", "output", &kref, "-p", &path, "-o"], &env, OUTPUT_TIMEOUT).await?;
    if !out.ok && out.text.contains("unrecognized arguments") {
        out = run_cli(&cli, &["kernels", "output", &kref, "-p", &path], &env, OUTPUT_TIMEOUT).await?;
    }
    if !out.ok {
        bail!("{}", last_line(&out.text));
    }
    Ok(())
}

/// Append the remote log once (guarded by a marker file). When the live stream already
/// showed the notebook log, the last lines it showed are found in the downloaded log by
/// content and only what follows is added; if they cannot be found, the whole runner log
/// is added under a separator. Either way, where the full log was saved is noted.
fn import_logs(app: &AppHandle, st: &SharedState, run: &Run, out_dir: &Path, slug: &str, has_receipt: bool, kdir: &Path) {
    let marker = kdir.join("logs_imported");
    if marker.exists() {
        return;
    }
    let runner_log_path = out_dir.join("lf_out").join("run.log");
    let kernel_log_path = find_kernel_log(out_dir, slug);
    let live = load_live(st, &run.id);
    if !live.tail.is_empty() {
        let lines = kernel_log_path.as_ref().and_then(|p| std::fs::read_to_string(p).ok()).map(|t| kernel_log_lines(&t));
        match lines.as_ref().and_then(|l| resume_after(l, &live.tail, live.kernel_lines).map(|i| (l, i))) {
            Some((l, i)) => {
                let rest = lines_from(l, i);
                if !rest.is_empty() {
                    compute::append_log(app, st, &run.id, &rest);
                }
            }
            None => {
                let full = std::fs::read(&runner_log_path)
                    .ok()
                    .map(|b| String::from_utf8_lossy(&b).into_owned())
                    .or_else(|| lines.as_ref().map(|l| lines_from(l, 0)))
                    .filter(|t| !t.trim().is_empty());
                if let Some(text) = full {
                    compute::append_log(app, st, &run.id, "\n[labmoss] ---- full Kaggle run log (could not line it up with the live log above) ----\n");
                    compute::append_log_again(app, st, &run.id, &text);
                    if !text.ends_with('\n') {
                        compute::append_log(app, st, &run.id, "\n");
                    }
                }
            }
        }
        let full = if runner_log_path.is_file() { Some(runner_log_path) } else { kernel_log_path };
        if let Some(p) = full {
            compute::append_log(app, st, &run.id, &format!("[labmoss] full Kaggle log downloaded to {}\n", p.display()));
        }
        let _ = std::fs::write(marker, "");
        return;
    }
    let runner_log = std::fs::read(&runner_log_path).ok();
    let kernel_log = kernel_log_path.and_then(|p| std::fs::read_to_string(p).ok()).map(|t| strip_res_lines(&parse_kernel_log(&t)));
    if let Some(bytes) = &runner_log {
        compute::append_log(app, st, &run.id, "\n[labmoss] ---- Kaggle run log ----\n");
        compute::append_log_again(app, st, &run.id, &String::from_utf8_lossy(bytes));
    }
    // The notebook's own log shows failures that happened before/around the runner.
    if runner_log.is_none() || !has_receipt {
        if let Some(text) = kernel_log.filter(|t| !t.trim().is_empty()) {
            compute::append_log(app, st, &run.id, "\n[labmoss] ---- Kaggle notebook log ----\n");
            compute::append_log_again(app, st, &run.id, &text);
            if !text.ends_with('\n') {
                compute::append_log(app, st, &run.id, "\n");
            }
        }
    }
    let _ = std::fs::write(marker, "");
}

fn find_kernel_log(out_dir: &Path, slug: &str) -> Option<PathBuf> {
    let direct = out_dir.join(format!("{slug}.log"));
    if direct.is_file() {
        return Some(direct);
    }
    std::fs::read_dir(out_dir)
        .ok()?
        .flatten()
        .map(|e| e.path())
        .find(|p| p.is_file() && p.extension().map(|e| e.eq_ignore_ascii_case("log")).unwrap_or(false))
}

/// Kaggle's `<slug>.log` is a JSON array of {stream_name, time, data}.
fn parse_kernel_log(text: &str) -> String {
    match serde_json::from_str::<Vec<serde_json::Value>>(text.trim()) {
        Ok(items) => items.iter().filter_map(|i| i.get("data").and_then(|d| d.as_str())).collect(),
        Err(_) => text.to_string(),
    }
}

/// The kernel log as `kernels logs --follow` prints it: each event's data, with a
/// newline added when it has none, split into lines (so counts match the stream).
fn kernel_log_lines(text: &str) -> Vec<String> {
    let joined = match serde_json::from_str::<Vec<serde_json::Value>>(text.trim()) {
        Ok(items) => {
            let mut s = String::new();
            for d in items.iter().filter_map(|i| i.get("data").and_then(|d| d.as_str())) {
                s.push_str(d);
                if !d.ends_with('\n') {
                    s.push('\n');
                }
            }
            s
        }
        Err(_) => text.to_string(),
    };
    joined.lines().map(str::to_string).collect()
}

/// Index in `lines` just after the live view's last shown line, found by content: the
/// longest remembered suffix (all of `tail`, else its last 3 lines) that occurs as
/// consecutive comparable lines. With several matches (repeated output), the one ending
/// nearest the live line count `hint` wins. None when the tail cannot be found.
fn resume_after(lines: &[String], tail: &[String], hint: u64) -> Option<usize> {
    let keyed: Vec<(usize, String)> = lines.iter().enumerate().filter_map(|(i, l)| tail_key(l).map(|k| (i, k))).collect();
    let mut sizes = vec![tail.len()];
    if tail.len() > 3 {
        sizes.push(3);
    }
    for k in sizes.into_iter().filter(|k| *k > 0) {
        let needle = &tail[tail.len() - k..];
        let best = keyed
            .windows(k)
            .filter(|w| w.iter().map(|(_, l)| l).eq(needle.iter()))
            .map(|w| w[k - 1].0 + 1)
            .min_by_key(|end| (*end as i64 - hint as i64).abs());
        if best.is_some() {
            return best;
        }
    }
    None
}

/// Lines from index `from` on, without sampler lines, newline-terminated.
fn lines_from(lines: &[String], from: usize) -> String {
    let mut out = String::new();
    for l in lines.iter().skip(from) {
        if !l.contains(RES_MARKER) {
            out.push_str(l);
            out.push('\n');
        }
    }
    out
}

fn strip_res_lines(text: &str) -> String {
    if !text.contains(RES_MARKER) {
        return text.to_string();
    }
    text.split_inclusive('\n').filter(|l| !l.contains(RES_MARKER)).collect()
}

// ---------- helpers ----------

/// `base` (an object) with `extra`'s non-null fields set on top.
fn merge_handle(base: &serde_json::Value, extra: serde_json::Value) -> serde_json::Value {
    let mut h = base.as_object().cloned().unwrap_or_default();
    if let serde_json::Value::Object(e) = extra {
        for (k, v) in e {
            if !v.is_null() {
                h.insert(k, v);
            }
        }
    }
    serde_json::Value::Object(h)
}

/// argparse's rejection of an unknown option.
fn rejects_flag(text: &str, flag: &str) -> bool {
    text.lines().any(|l| l.contains("unrecognized arguments") && l.contains(flag))
}

pub(crate) fn slug_for(run_id: &str) -> String {
    format!("lf-{}", run_id.to_lowercase().replace('_', "-"))
}

/// The private dataset that carries a project's code snapshots: `lf-code-<project id>`.
/// Kaggle dataset slugs are 6 to 50 characters of lowercase letters, digits and hyphens.
fn code_dataset_slug(project_id: &str) -> String {
    let clean: String = project_id
        .to_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let mut slug = format!("lf-code-{}", clean.trim_matches('-'));
    slug.truncate(50);
    slug.trim_end_matches('-').to_string()
}

/// A run's snapshot inside the code dataset. Not `.zip`: Kaggle unpacks uploaded zip files.
fn snapshot_file_name(run_id: &str) -> String {
    format!("{}.lfsnap", slug_for(run_id))
}

/// One lock per project around "upload a dataset version, push the kernel", so concurrent
/// launches of the same project cannot replace each other's code version before the push.
fn project_lock(project_id: &str) -> Arc<tokio::sync::Mutex<()>> {
    static LOCKS: std::sync::LazyLock<std::sync::Mutex<std::collections::HashMap<String, Arc<tokio::sync::Mutex<()>>>>> =
        std::sync::LazyLock::new(Default::default);
    LOCKS.lock().unwrap().entry(project_id.to_string()).or_default().clone()
}

/// What `kaggle datasets status` says about a dataset.
#[derive(Debug, Clone, PartialEq, Eq)]
struct DatasetStatus {
    /// "ready", "pending", "error", ... (lowercase)
    status: String,
    /// Only with CLIs that support `--format json`.
    version: Option<i64>,
}

/// Parse `datasets status --format json(...)` output or the plain status word.
fn parse_dataset_status(text: &str) -> Option<DatasetStatus> {
    if let (Some(start), Some(end)) = (text.find('{'), text.rfind('}')) {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(text.get(start..=end).unwrap_or("")) {
            let status = v.get("status").and_then(|s| s.as_str()).unwrap_or("").to_lowercase();
            let version = v
                .get("current_version_number")
                .or_else(|| v.get("currentVersionNumber"))
                .and_then(|n| n.as_i64().or_else(|| n.as_str().and_then(|s| s.parse().ok())));
            return (!status.is_empty()).then_some(DatasetStatus { status, version });
        }
    }
    let word = text.lines().map(str::trim).filter(|l| !l.is_empty()).last()?.to_lowercase();
    ["ready", "pending", "error", "failed", "processing"]
        .iter()
        .any(|w| word.contains(w))
        .then(|| DatasetStatus { status: word, version: None })
}

/// What `datasets status` output means for an existing-or-not dataset.
#[derive(Debug, Clone, PartialEq, Eq)]
enum StatusRead {
    Found(DatasetStatus),
    /// 404 or 403: the dataset does not exist yet. Kaggle answers 403 ("You don't have
    /// access to this resource") for a dataset that does not exist, so it cannot be told
    /// apart from one we may not read; `datasets create` settles it (the CLI itself treats
    /// any status error as "not found").
    Absent,
    /// 401: the credentials were refused.
    Unauthorized(String),
    /// Anything else (network, 5xx, rate limit, unexpected output).
    Unknown(String),
}

/// Classify `datasets status` output. Some CLI versions print HTTP errors and still exit 0.
fn read_dataset_status(ok: bool, text: &str) -> StatusRead {
    let lower = text.to_lowercase();
    let http_error = lower.contains("client error") || lower.contains("server error");
    if ok && !http_error {
        if let Some(s) = parse_dataset_status(text) {
            return StatusRead::Found(s);
        }
    }
    if lower.contains("401") || lower.contains("unauthorized") {
        StatusRead::Unauthorized(text.trim().to_string())
    } else if lower.contains("404") || lower.contains("not found") || lower.contains("403") || lower.contains("forbidden") {
        StatusRead::Absent
    } else {
        StatusRead::Unknown(text.trim().to_string())
    }
}

/// `datasets status <ref>`, with `--format json` for the version number where the CLI has it.
async fn dataset_status(cli: &proc::Launch, env: &[(String, String)], dref: &str) -> anyhow::Result<StatusRead> {
    let out = run_cli(cli, &["datasets", "status", dref, "--format", "json(status,current_version_number)"], env, STATUS_TIMEOUT).await?;
    let out = if !out.ok && rejects_flag(&out.text, "--format") {
        run_cli(cli, &["datasets", "status", dref], env, STATUS_TIMEOUT).await?
    } else {
        out
    };
    Ok(read_dataset_status(out.ok, &out.text))
}

/// Upload a run's snapshot as a new version of the project's private code dataset
/// (`<user>/lf-code-<project id>`, created on first use) and wait until Kaggle has
/// processed it. Returns the dataset ref for `dataset_sources`.
///
/// The caller holds project_lock until the kernel is pushed: a kernel uses the dataset
/// version that is current when it is pushed, and its script also checks that its own
/// snapshot file is there.
#[allow(clippy::too_many_arguments)]
async fn upload_snapshot(
    app: &AppHandle,
    st: &SharedState,
    run_id: &str,
    project_id: &str,
    cli: &proc::Launch,
    env: &[(String, String)],
    user: &str,
    snap: &Path,
    file: &str,
) -> anyhow::Result<String> {
    let slug = code_dataset_slug(project_id);
    let dref = format!("{user}/{slug}");
    let dir = compute::run_dir(st, run_id).join("kaggle").join("dataset");
    let staged = dir.join(file);
    let (snap2, staged2, dir2) = (snap.to_path_buf(), staged.clone(), dir.clone());
    tokio::task::spawn_blocking(move || -> anyhow::Result<()> {
        let _ = std::fs::remove_dir_all(&dir2);
        std::fs::create_dir_all(&dir2).with_context(|| format!("could not create {}", dir2.display()))?;
        std::fs::copy(&snap2, &staged2).context("could not stage the snapshot for upload")?;
        Ok(())
    })
    .await
    .map_err(|e| anyhow!("staging task failed: {e}"))??;
    let what = Upload {
        what: "code dataset",
        title: format!("Labmoss code {project_id}"),
        intro: format!("the project is too large to embed in a Kaggle notebook (1 MB limit); uploading the code to the private dataset {dref}"),
        folders: "skip",
        timeout: PUSH_TIMEOUT,
    };
    let result = upload_staged(app, st, run_id, &what, cli, env, &dref, &dir).await;
    // The staged file duplicates snapshot.zip; drop it whether or not the upload worked.
    let _ = std::fs::remove_file(&staged);
    result.map(|_| dref)
}

/// How one upload is named and sent.
struct Upload {
    what: &'static str,
    title: String,
    intro: String,
    /// The CLI's `-r` mode for subfolders: "skip" | "zip" (Kaggle unpacks them again).
    folders: &'static str,
    timeout: Duration,
}

/// Put the folder of a downloaded dataset on Kaggle as the private dataset `dref`.
pub(crate) async fn upload_data(
    app: &AppHandle,
    st: &SharedState,
    run_id: &str,
    dref: &str,
    title: &str,
    data: &Path,
    skip: &str,
) -> anyhow::Result<()> {
    let (user, key) = kaggle_auth::credentials(st).ok_or_else(|| anyhow!("Add your Kaggle API token in Settings → Kaggle"))?;
    let cli = kaggle_auth::kaggle_cli_async(st).await.ok_or_else(|| anyhow!("Install the Kaggle CLI in Settings → Kaggle"))?;
    let env = cli_env(st, run_id, &user, &key)?;
    // Staged next to the data, so the files are hard links and take no extra space.
    let stage = data.with_file_name(format!(".upload-{run_id}"));
    let (from, to, skip) = (data.to_path_buf(), stage.clone(), skip.to_string());
    tokio::task::spawn_blocking(move || -> anyhow::Result<()> {
        let _ = std::fs::remove_dir_all(&to);
        std::fs::create_dir_all(&to)?;
        // The data's own dataset-metadata.json stays out: ours is written under that name, and through
        // a hard link it would overwrite the downloaded file.
        let keep = |n: &str| n != skip && !n.eq_ignore_ascii_case("dataset-metadata.json");
        for e in std::fs::read_dir(&from)?.flatten().filter(|e| keep(&e.file_name().to_string_lossy())) {
            crate::hf::copy_tree(&e.path(), &to.join(e.file_name()))?;
        }
        Ok(())
    })
    .await??;
    let what = Upload {
        what: "dataset",
        title: title.to_string(),
        intro: format!("uploading to the private dataset {dref}"),
        folders: "zip",
        timeout: Duration::from_secs(4 * 3600),
    };
    let r = upload_staged(app, st, run_id, &what, &cli, &env, dref, &stage).await;
    let _ = std::fs::remove_dir_all(&stage);
    r
}

#[allow(clippy::too_many_arguments)]
async fn upload_staged(
    app: &AppHandle,
    st: &SharedState,
    run_id: &str,
    up: &Upload,
    cli: &proc::Launch,
    env: &[(String, String)],
    dref: &str,
    dir: &Path,
) -> anyhow::Result<()> {
    let meta = serde_json::json!({
        "title": up.title,
        "id": dref,
        "licenses": [{ "name": "unknown" }],
    });
    std::fs::write(dir.join("dataset-metadata.json"), serde_json::to_string_pretty(&meta)?)?;

    // 404/403 mean "create"; a 401 or anything unexpected stops here with its reason.
    let before = match dataset_status(cli, env, dref).await? {
        StatusRead::Found(s) => Some(s),
        StatusRead::Absent => None,
        StatusRead::Unauthorized(text) => bail!(
            "Kaggle rejected the stored credentials while checking the {} {dref} — create a new API token at kaggle.com/settings and save it in Settings → Kaggle.\n{text}", up.what
        ),
        StatusRead::Unknown(text) => bail!(
            "could not check the Kaggle {} {dref}; launch the run again in a moment:\n{}",
            up.what,
            if text.is_empty() { "(no output from the Kaggle CLI)" } else { &text }
        ),
    };
    compute::append_log(
        app,
        st,
        run_id,
        &format!("[labmoss] {}\n", up.intro),
    );
    let dir_arg = dir.display().to_string();
    let message = format!("Labmoss run {run_id}");
    let sized = dir.to_path_buf();
    let size = tokio::task::spawn_blocking(move || crate::hf::dir_size(&sized)).await.unwrap_or(0);
    let what = if up.what == "code dataset" { "Project code" } else { up.title.as_str() };
    let t = crate::transfers::Transfer::start("upload", what, "Kaggle", Some(run_id), Some(size));
    let version_args = ["datasets", "version", "-p", dir_arg.as_str(), "-m", message.as_str(), "-r", up.folders];
    let mut out = if before.is_some() {
        run_cli_watched(cli, &version_args, env, up.timeout, Some(&t)).await?
    } else {
        run_cli_watched(cli, &["datasets", "create", "-p", &dir_arg, "-r", up.folders], env, up.timeout, Some(&t)).await?
    };
    if before.is_none() && upload_failed(&out) && out.text.to_lowercase().contains("already") {
        // Created in the meantime (or the status check missed it): add a version instead.
        out = run_cli_watched(cli, &version_args, env, up.timeout, Some(&t)).await?;
    }
    if upload_failed(&out) {
        let text = out.text.trim();
        let lower = text.to_lowercase();
        if lower.contains("401") || lower.contains("403") || lower.contains("unauthorized") || lower.contains("forbidden") {
            bail!(
                "Kaggle refused to {} the private dataset {dref} with the stored token. Check that the token in Settings → Compute \
                 belongs to this Kaggle account and can create datasets (create a new token at kaggle.com/settings if unsure).\n{text}",
                if before.is_some() { "add a version to" } else { "create" }
            );
        }
        bail!(
            "uploading to the Kaggle dataset {dref} failed:\n{}",
            if text.is_empty() { "(no output from the Kaggle CLI)" } else { text }
        );
    }

    t.at(size);
    t.note("Kaggle is processing the files");
    // Wait for the new version to be processed. With a version number, wait until it moves
    // past the one seen before the upload; without one, a fresh "ready" after the upload.
    let old_version = before.as_ref().and_then(|b| b.version);
    let started = std::time::Instant::now();
    let mut last = String::new();
    loop {
        tokio::time::sleep(DATASET_POLL_EVERY).await;
        // A failed poll is not fatal; the timeout below still applies.
        if let Ok(StatusRead::Found(s)) = dataset_status(cli, env, dref).await {
            let newer = match (old_version, s.version) {
                (Some(old), Some(now)) => now > old,
                // Plain status (old CLI): give Kaggle time to register the new version first.
                _ => started.elapsed() >= Duration::from_secs(20),
            };
            // An older version's status says nothing about this upload.
            if newer && (s.status.contains("error") || s.status.contains("failed")) {
                bail!("Kaggle could not process the {} {dref} (status: {})", up.what, s.status);
            }
            if newer && s.status.contains("ready") {
                compute::append_log(
                    app,
                    st,
                    run_id,
                    &match s.version {
                        Some(v) => format!("[labmoss] {} ready (version {v})\n", up.what),
                        None => format!("[labmoss] {} ready\n", up.what),
                    },
                );
                t.finish();
                return Ok(());
            }
            last = s.status;
        }
        if started.elapsed() >= DATASET_READY_TIMEOUT {
            bail!(
                "the {} {dref} was not ready after {} minutes (last status: {}); launch the run again",
                up.what,
                DATASET_READY_TIMEOUT.as_secs() / 60,
                if last.is_empty() { "unknown" } else { &last }
            );
        }
    }
}

/// A `datasets create/version` call that did not work.
fn upload_failed(out: &CliOutput) -> bool {
    // The progress lines name files, and a file may be called errors.csv.
    let says = |l: &str| !["Starting upload", "Upload successful", "Skipping"].iter().any(|p| l.trim_start().starts_with(p)) && l.to_lowercase().contains("error");
    !out.ok || out.text.lines().any(says)
}

fn handle_ref(run: &Run) -> Option<(String, String)> {
    let user = run.handle.get("user")?.as_str()?.to_string();
    let slug = run.handle.get("slug")?.as_str()?.to_string();
    (!user.is_empty() && !slug.is_empty()).then_some((user, slug))
}

fn cli_env(st: &SharedState, run_id: &str, user: &str, key: &str) -> anyhow::Result<Vec<(String, String)>> {
    let cfg = compute::run_dir(st, run_id).join("kaggle").join("cfg");
    std::fs::create_dir_all(&cfg).with_context(|| format!("could not create {}", cfg.display()))?;
    Ok(kaggle_auth::cli_env(user, key, &cfg))
}

/// The runner without its `__main__` block (which expects LF_* env vars).
fn runner_library() -> &'static str {
    let py = compute::RUNNER_PY;
    match py.find("\nif __name__ == \"__main__\":") {
        Some(i) => &py[..=i],
        None => py,
    }
}

/// Upper bound of the inline script size for a snapshot of `zipped` bytes: runner, base64
/// (4 chars per 3 bytes, a newline every 100 chars) and the entry point.
fn inline_script_estimate(zipped: u64) -> usize {
    let b64 = 4 * (zipped as usize).div_ceil(3);
    runner_library().len() + b64 + b64 / 100 + 1 + 8 * 1024
}

/// Where a Kaggle script gets the project snapshot from.
enum Code<'a> {
    /// Embedded as base64 (small projects).
    Inline(&'a [u8]),
    /// A file of a dataset attached through `dataset_sources` (mounted under /kaggle/input).
    Dataset { file: &'a str },
}

fn build_script(code: Code<'_>, command: &str, run_id: &str) -> String {
    let b64 = match code {
        Code::Inline(bytes) => base64::engine::general_purpose::STANDARD.encode(bytes),
        Code::Dataset { .. } => String::new(),
    };
    let mut s = String::with_capacity(b64.len() + b64.len() / 100 + 8 * 1024);
    s.push_str(runner_library());
    s.push_str("\n\n# ---------------- Labmoss Kaggle entry point ----------------\n");
    s.push_str("import base64 as _lf_b64\nimport shutil as _lf_shutil\nimport tempfile as _lf_tempfile\n\n");
    let fetch = match code {
        Code::Inline(_) => {
            s.push_str("_LF_SNAPSHOT_B64 = \"\"\"\n");
            for chunk in b64.as_bytes().chunks(100) {
                // base64 output is ASCII, so every chunk is valid UTF-8.
                s.push_str(std::str::from_utf8(chunk).unwrap_or_default());
                s.push('\n');
            }
            s.push_str("\"\"\"\n\n");
            "    with open(snap, \"wb\") as f:\n        f.write(_lf_b64.b64decode(_LF_SNAPSHOT_B64))\n".to_string()
        }
        Code::Dataset { file } => {
            let file_json = serde_json::to_string(file).unwrap_or_else(|_| "\"\"".into());
            s.push_str(&format!(
                r#"_LF_SNAPSHOT_FILE = {file_json}


def _lf_find_snapshot():
    for root, _dirs, files in os.walk("/kaggle/input"):
        if _LF_SNAPSHOT_FILE in files:
            return os.path.join(root, _LF_SNAPSHOT_FILE)
    return None

"#
            ));
            "    src = _lf_find_snapshot()\n    if src is None:\n        \
             raise SystemExit(\"[labmoss] the code snapshot \" + _LF_SNAPSHOT_FILE + \" is not under /kaggle/input; \
             the dataset version with this run's code was not attached. Launch the run again.\")\n    \
             _lf_shutil.copyfile(src, snap)\n"
                .to_string()
        }
    };
    let command_json = serde_json::to_string(command).unwrap_or_else(|_| "\"\"".into());
    s.push_str(&format!(
        r#"
def _lf_main():
    os.makedirs("/kaggle/working", exist_ok=True)
    snap = "/kaggle/working/snapshot.zip"
{fetch}    workdir = "/kaggle/tmp/lf"
    try:
        os.makedirs(workdir, exist_ok=True)
    except OSError:
        workdir = os.path.join(_lf_tempfile.gettempdir(), "lf")
    try:
        lf_run(snap, "/kaggle/working/lf_out", {command_json}, '{run_id}', workdir)
    finally:
        try:
            os.remove(snap)
        except OSError:
            pass


_lf_main()
"#
    ));
    s
}

fn parse_status(text: &str, kref: &str) -> Option<KState> {
    // `<user>/<slug> has status "KernelWorkerStatus.COMPLETE"`; ignore the ref itself.
    let line = text.lines().find(|l| l.contains("has status")).unwrap_or(text);
    let s = match line.find("has status") {
        Some(i) => line[i + "has status".len()..].to_lowercase(),
        None => line.replace(kref, "").to_lowercase(),
    };
    if s.contains("cancel") {
        Some(KState::Cancelled)
    } else if s.contains("error") || s.contains("fail") {
        Some(KState::Error)
    } else if s.contains("complete") {
        Some(KState::Complete)
    } else if s.contains("running") {
        Some(KState::Running)
    } else if s.contains("queued") || s.contains("pending") || s.contains("new") {
        Some(KState::Queued)
    } else {
        None
    }
}

fn failure_message(text: &str) -> Option<String> {
    let line = text.lines().find(|l| l.trim_start().starts_with("Failure message:"))?;
    let m = line.trim_start()["Failure message:".len()..].trim().trim_matches('"').trim().to_string();
    (!m.is_empty()).then_some(m)
}

fn last_line(text: &str) -> String {
    let l = text.lines().map(str::trim).filter(|l| !l.is_empty()).last().unwrap_or("no output from the Kaggle CLI");
    l.chars().take(400).collect()
}

pub(crate) struct CliOutput {
    pub ok: bool,
    pub text: String,
}

/// Run the Kaggle CLI with a timeout; the whole process tree is killed on timeout.
pub(crate) async fn run_cli(cli: &proc::Launch, args: &[&str], env: &[(String, String)], timeout: Duration) -> anyhow::Result<CliOutput> {
    run_cli_watched(cli, args, env, timeout, None).await
}

/// [`run_cli`] whose progress bars feed a transfer.
async fn run_cli_watched(
    cli: &proc::Launch,
    args: &[&str],
    env: &[(String, String)],
    timeout: Duration,
    t: Option<&crate::transfers::Transfer>,
) -> anyhow::Result<CliOutput> {
    let mut c = proc::command_for(cli);
    // Credentials come only from `env`; an inherited token would override them.
    c.env_remove("KAGGLE_API_TOKEN");
    c.args(args)
        .envs(env.iter().map(|(k, v)| (k.as_str(), v.as_str())))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let child = c.spawn().context("could not start the Kaggle CLI")?;
    let pid = child.id();
    proc::tie_to_app(pid);
    match tokio::time::timeout(timeout, crate::transfers::output(child, t)).await {
        Ok(res) => {
            let (status, stdout, stderr) = res.context("the Kaggle CLI failed")?;
            let text = if stderr.trim().is_empty() {
                stdout
            } else {
                format!("{}\n{}", stdout.trim_end(), stderr.trim_end())
            };
            Ok(CliOutput { ok: status.success(), text })
        }
        Err(_) => {
            if let Some(pid) = pid {
                let _ = tokio::task::spawn_blocking(move || proc::kill_tree(pid)).await;
            }
            bail!("the Kaggle CLI did not finish within {} s (kaggle {})", timeout.as_secs(), args.join(" "))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stop_stub_replaces_the_same_notebook_on_cpu() {
        let m = stop_metadata("me", "lf-run-abc", "lf-run-abc.py");
        assert_eq!(m["id"], "me/lf-run-abc");
        assert_eq!(m["enable_gpu"], false);
        assert_eq!(m["enable_internet"], false);
        assert!(m["dataset_sources"].as_array().unwrap().is_empty());
        assert!(m.get("machine_shape").is_none());
        assert!(stop_stub("run_x").contains("run_x"));
    }

    #[test]
    fn slug() {
        assert_eq!(slug_for("run_AbC123def456"), "lf-run-abc123def456");
    }

    #[test]
    fn statuses() {
        let k = "someuser/lf-run-abc";
        assert_eq!(parse_status("someuser/lf-run-abc has status \"KernelWorkerStatus.COMPLETE\"", k), Some(KState::Complete));
        assert_eq!(parse_status("x has status \"running\"", k), Some(KState::Running));
        assert_eq!(parse_status("x has status \"KernelWorkerStatus.QUEUED\"", k), Some(KState::Queued));
        assert_eq!(parse_status("x has status \"KernelWorkerStatus.CANCEL_ACKNOWLEDGED\"", k), Some(KState::Cancelled));
        let t = "x has status \"KernelWorkerStatus.ERROR\"\nFailure message: \"boom\"";
        assert_eq!(parse_status(t, k), Some(KState::Error));
        assert_eq!(failure_message(t).as_deref(), Some("boom"));
    }

    #[test]
    fn script_strips_main_block() {
        let s = build_script(Code::Inline(b"PK"), "python train.py && echo \"ok\"", "run_abc");
        assert!(!s.contains("os.environ[\"LF_SNAPSHOT\"]"));
        assert!(s.contains("lf_run(snap, \"/kaggle/working/lf_out\", \"python train.py && echo \\\"ok\\\"\", 'run_abc', workdir)"));
        assert!(s.contains("_LF_SNAPSHOT_B64 = \"\"\"\nUEs=\n\"\"\""));
        assert!(s.contains("        f.write(_lf_b64.b64decode(_LF_SNAPSHOT_B64))\n    workdir = "));
    }

    #[test]
    fn dataset_script_reads_snapshot_from_input() {
        let s = build_script(Code::Dataset { file: "lf-run-abc.lfsnap" }, "python train.py", "run_abc");
        assert!(!s.contains("_LF_SNAPSHOT_B64"));
        assert!(s.contains("_LF_SNAPSHOT_FILE = \"lf-run-abc.lfsnap\""));
        assert!(s.contains("os.walk(\"/kaggle/input\")"));
        assert!(s.contains(
            "    src = _lf_find_snapshot()\n    if src is None:\n        raise SystemExit(\"[labmoss] the code snapshot \" + _LF_SNAPSHOT_FILE + \" is not under /kaggle/input; the dataset version"
        ));
        assert!(s.contains("    _lf_shutil.copyfile(src, snap)\n    workdir = "));
        assert!(s.len() < 50_000);
    }

    #[test]
    fn script_size_decides_embedding() {
        // The reported case: a 0.8 MB snapshot became a 1.16 MB script, which Kaggle rejects.
        let big = vec![7u8; 800 * 1024];
        assert!(build_script(Code::Inline(&big), "echo hello", "run_abc").len() >= MAX_KERNEL_SOURCE);
        let small = vec![7u8; 100 * 1024];
        assert!(build_script(Code::Inline(&small), "echo hello", "run_abc").len() < EMBED_LIMIT);
        assert!(EMBED_LIMIT < MAX_KERNEL_SOURCE);
    }

    #[test]
    fn code_dataset_names() {
        assert_eq!(code_dataset_slug("prj_AbC123def456"), "lf-code-prj-abc123def456");
        let long = code_dataset_slug(&"x".repeat(80));
        assert!(long.len() <= 50 && long.starts_with("lf-code-"));
        assert!(code_dataset_slug("p").len() >= 6);
        assert_eq!(snapshot_file_name("run_AbC"), "lf-run-abc.lfsnap");
        assert!(!snapshot_file_name("run_x").ends_with(".zip"));
    }

    #[test]
    fn dataset_statuses() {
        assert_eq!(
            parse_dataset_status(r#"{"status": "ready", "current_version_number": 3}"#),
            Some(DatasetStatus { status: "ready".into(), version: Some(3) })
        );
        assert_eq!(
            parse_dataset_status("Warning: newer CLI\n{\"status\": \"PENDING\", \"current_version_number\": \"4\"}"),
            Some(DatasetStatus { status: "pending".into(), version: Some(4) })
        );
        assert_eq!(parse_dataset_status("ready\n"), Some(DatasetStatus { status: "ready".into(), version: None }));
        assert_eq!(parse_dataset_status(""), None);
        assert_eq!(parse_dataset_status("something else"), None);
        // A warning after the JSON does not hide it.
        assert_eq!(
            parse_dataset_status("{\"status\": \"ready\", \"current_version_number\": 2}\nWarning: upgrade"),
            Some(DatasetStatus { status: "ready".into(), version: Some(2) })
        );
    }

    #[test]
    fn dataset_status_reads() {
        let found = read_dataset_status(true, r#"{"status": "ready", "current_version_number": 404}"#);
        assert_eq!(found, StatusRead::Found(DatasetStatus { status: "ready".into(), version: Some(404) }));
        assert_eq!(read_dataset_status(false, "404 Client Error: Not Found for url: https://api.kaggle.com/..."), StatusRead::Absent);
        // What Kaggle really answers for a dataset that does not exist yet (issue #3).
        let missing = "403 Client Error: Forbidden for url: https://api.kaggle.com/v1/datasets.DatasetApiService/GetDatasetStatus

                       You don't have access to this resource.";
        assert_eq!(read_dataset_status(false, missing), StatusRead::Absent);
        // Exit code 0 with an HTTP error printed.
        assert_eq!(read_dataset_status(true, "404 Client Error: Not Found"), StatusRead::Absent);
        assert!(matches!(read_dataset_status(false, "401 Client Error: Unauthorized"), StatusRead::Unauthorized(_)));
        assert!(matches!(read_dataset_status(false, "503 Server Error: Service Unavailable"), StatusRead::Unknown(_)));
        assert!(matches!(read_dataset_status(true, "500 Server Error: ready soon"), StatusRead::Unknown(_)));
        assert!(matches!(read_dataset_status(false, ""), StatusRead::Unknown(_)));
    }

    #[test]
    fn inline_estimate_is_an_upper_bound() {
        for n in [0usize, 1, 2, 3, 99, 1000, 300_000, 640_000, 700_000] {
            let bytes = vec![1u8; n];
            let real = build_script(Code::Inline(&bytes), "python train.py --epochs 3", "run_abc123def456").len();
            assert!(inline_script_estimate(n as u64) >= real, "n={n}: estimate below {real}");
            assert!(inline_script_estimate(n as u64) - real < 10 * 1024, "n={n}: estimate too loose");
        }
        // The reported 0.8 MB snapshot goes to the dataset path without being encoded.
        assert!(inline_script_estimate(853_955) >= EMBED_LIMIT);
    }

    #[test]
    fn running_status_is_recognized() {
        let k = "someuser/lf-run-abc";
        assert_eq!(parse_status("someuser/lf-run-abc has status \"KernelWorkerStatus.RUNNING\"", k), Some(KState::Running));
        assert_eq!(parse_status("someuser/lf-run-abc has status \"KernelWorkerStatus.NEW_SCRIPT\"", k), Some(KState::Queued));
        assert!(note_is_ours(Some("Running on Kaggle — logs arrive when the notebook finishes")));
        assert!(note_is_ours(None));
        assert!(!note_is_ours(Some("my own note")));
    }

    #[test]
    fn res_lines() {
        let l = r#"::lf-res:: [{"t":1795241686759,"source":"kaggle","gpuIndex":0,"gpuName":"Tesla T4","gpuUtil":87.0,"gpuMemMb":9123.0,"gpuMemTotalMb":15360.0,"powerW":61.5,"tempC":70.0},{"t":1795241686759,"gpuIndex":1,"gpuUtil":null}]"#;
        let v = parse_res_line(l).unwrap();
        assert_eq!(v.len(), 2);
        assert_eq!(v[0].gpu_util, Some(87.0));
        assert_eq!(v[1].source, "kaggle");
        assert_eq!(v[1].gpu_index, Some(1));
        assert_eq!(parse_res_line("plain output"), None);
        assert_eq!(parse_res_line(r#"::lf-res:: {"t":5,"cpuPct":12.5,"ramMb":800}"#).unwrap()[0].cpu_pct, Some(12.5));
        // Malformed sampler lines never reach the run log.
        let mut b = LiveBatch::default();
        b.push("::lf-res:: [broken");
        b.push(l);
        b.push("epoch 1");
        assert_eq!(b.text, "epoch 1\n");
        assert_eq!(b.samples.len(), 2);
    }

    #[test]
    fn resource_file() {
        let t = "{\"t\":10,\"source\":\"kaggle\",\"cpuPct\":5}\nnot json\n{\"t\":0,\"cpuPct\":1}\n{\"t\":20,\"gpuIndex\":0,\"gpuUtil\":3}\n";
        let v = parse_resource_file(t);
        assert_eq!(v.len(), 2);
        assert_eq!(v[1].source, "kaggle");
        let v = parse_resource_file("{\"t\":5,\"source\":\"colab\",\"cpuPct\":1}\n");
        assert_eq!(v[0].source, "kaggle");
    }

    #[test]
    fn live_import_skips_seen_lines() {
        // Events without a trailing newline get one, as the CLI prints them.
        let t = r#"[{"stream_name":"stdout","time":1.0,"data":"a\n"},{"stream_name":"stdout","time":2.0,"data":"b"},{"stream_name":"stdout","time":3.0,"data":"::lf-res:: []\nc\nd\n"}]"#;
        let lines = kernel_log_lines(t);
        assert_eq!(lines, vec!["a", "b", "::lf-res:: []", "c", "d"]);
        let tail = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        // Counts may disagree (CLI banner lines, split events); content still lines up.
        assert_eq!(resume_after(&lines, &tail(&["a", "b"]), 9).map(|i| lines_from(&lines, i)).as_deref(), Some("c\nd\n"));
        assert_eq!(resume_after(&lines, &tail(&["c", "d"]), 0).map(|i| lines_from(&lines, i)).as_deref(), Some(""));
        assert_eq!(resume_after(&lines, &tail(&["zz"]), 2), None);
        assert_eq!(strip_res_lines("x\n::lf-res:: []\ny\n"), "x\ny\n");
    }

    #[test]
    fn live_import_repeated_and_partial_tail() {
        let lines: Vec<String> = ["step", "step", "step", "done", "exit 0"].iter().map(|s| s.to_string()).collect();
        let t = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        // Repeated output: the match nearest the live line count wins.
        assert_eq!(resume_after(&lines, &t(&["step"]), 1), Some(1));
        assert_eq!(resume_after(&lines, &t(&["step"]), 3), Some(3));
        // A first tail line that the download split differently still matches on the last 3.
        assert_eq!(resume_after(&lines, &t(&["st", "step", "step", "step"]), 0), Some(3));
        let mut p = LiveProgress::default();
        for l in ["a ", "", "::lf-res:: []", "b"] {
            p.note_kernel_line(l);
        }
        assert_eq!((p.kernel_lines, p.tail), (4, t(&["a", "b"])));
    }

    #[test]
    fn line_splitting_and_noise() {
        let mut raw = b"epoch 1\r\n".to_vec();
        assert_eq!(take_line(&mut raw), "epoch 1");
        assert!(raw.is_empty());
        let mut raw = vec![0xff, b'x', b'\n'];
        assert_eq!(take_line(&mut raw), "\u{fffd}x");
        assert!(is_cli_noise("Warning: Looks like you're using an outdated API Version, please consider updating"));
        assert!(!is_cli_noise("loss 1.2"));
    }

    #[test]
    fn one_run_at_a_time_in_the_queue() {
        let run = |id: &str, gpu: bool, status: &str, at: i64, handle: serde_json::Value| Run {
            id: id.into(), project_id: "p".into(), chat_id: None, backend: "kaggle".into(), command: "c".into(), status: status.into(),
            exit_code: None, external_url: None, handle, metrics: Default::default(), note: None, gpu, created_at: at, started_at: None, ended_at: None,
        };
        let none = || serde_json::json!({});
        let me = run("me", true, "submitting", 100, none());
        let ahead = |r: Run, now: i64| first_queued(&[r], &me, now).map(|r| r.id.clone());
        assert_eq!(ahead(run("a", true, "queued", 1, none()), 0).as_deref(), Some("a"));
        assert_eq!(ahead(run("a", true, "submitting", 1, none()), 0).as_deref(), Some("a"));
        // Running, later, or on the other kind of machine: not in the way.
        assert_eq!(ahead(run("a", true, "running", 1, none()), 0), None);
        assert_eq!(ahead(run("a", true, "queued", 200, none()), 0), None);
        assert_eq!(ahead(run("a", false, "queued", 1, none()), 0), None);
        // Stuck in Kaggle's queue: it stops holding the others up.
        let pushed = serde_json::json!({"timing": {"pushedAt": 0}});
        let long = LONG_QUEUE.as_millis() as i64;
        assert_eq!(ahead(run("a", true, "queued", 1, pushed.clone()), long - 1).as_deref(), Some("a"));
        assert_eq!(ahead(run("a", true, "queued", 1, pushed), long), None);
        assert!(sessions_full("Kernel push error: Maximum batch GPU session count of 2 reached."));
        assert!(!sessions_full("Kernel push error: Maximum weekly GPU quota of 30.00 hours reached."));
    }

    #[test]
    fn handle_and_flags() {
        let h = merge_handle(&serde_json::json!({"accelerator": "NvidiaL4", "outages": 1}), serde_json::json!({"user": "u", "slug": "s", "accelerator": null}));
        assert_eq!(h, serde_json::json!({"accelerator": "NvidiaL4", "outages": 1, "user": "u", "slug": "s"}));
        let h = merge_handle(&serde_json::json!(null), serde_json::json!({"accelerator": "NvidiaTeslaT4"}));
        assert_eq!(h["accelerator"], "NvidiaTeslaT4");
        assert!(rejects_flag("usage: kaggle ...\nkaggle: error: unrecognized arguments: --accelerator NvidiaL4", "--accelerator"));
        assert!(!rejects_flag("kaggle: error: unrecognized arguments: -o", "--accelerator"));
        let p = LiveProgress { seen: 3, kernel_lines: 2, tail: vec!["x".into()], stopped: true, noted: false };
        let back: LiveProgress = serde_json::from_str(&serde_json::to_string(&p).unwrap()).unwrap();
        assert_eq!(back, p);
        assert_eq!(serde_json::from_str::<LiveProgress>("{}").unwrap(), LiveProgress::default());
    }

    #[test]
    fn kernel_log() {
        let t = r#"[{"stream_name":"stdout","time":1.0,"data":"a\n"},{"stream_name":"stderr","time":2.0,"data":"b\n"}]"#;
        assert_eq!(parse_kernel_log(t), "a\nb\n");
    }
}
