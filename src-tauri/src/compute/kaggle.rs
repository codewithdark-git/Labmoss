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
const POLL_EVERY: Duration = Duration::from_secs(20);
/// Status checks of a run that has waited LONG_QUEUE in Kaggle's queue.
const QUEUED_POLL_EVERY: Duration = Duration::from_secs(60);
/// Waits before a push whose connection dropped is tried again.
const PUSH_AGAIN: [Duration; 3] = [Duration::from_secs(3), Duration::from_secs(10), Duration::from_secs(30)];
const MAX_BACKOFF: Duration = Duration::from_secs(10 * 60);
/// A Kaggle session ends after 12 hours, without keeping files. The runner stops the command before that.
const RUNNER_LIMIT_S: u64 = 11 * 3600 + 35 * 60;
/// The runner looks for the stop signal every 30 s and gives the command 20 s. After this long its session is ended.
const SOFT_STOP_MAX: Duration = Duration::from_secs(6 * 60);
const STOPPING_NOTE: &str = "Stopping on Kaggle and keeping the files saved so far. This takes a minute or two.";
const PUSH_TIMEOUT: Duration = Duration::from_secs(15 * 60);
const STATUS_TIMEOUT: Duration = Duration::from_secs(90);
const OUTPUT_TIMEOUT: Duration = Duration::from_secs(15 * 60);
const QUEUED_NOTE: &str = "Waiting in Kaggle's queue for a machine (kaggle.com does not list waiting notebooks)";
/// Same, once the queue has been longer than LONG_QUEUE.
const LONG_QUEUE_NOTE: &str = "Still waiting in Kaggle's GPU queue: Kaggle's free GPUs are oversubscribed and waits of hours are common now. GPU hours are not used while it waits.";
const CPU_LONG_QUEUE_NOTE: &str = "Still waiting in Kaggle's queue: CPU runs usually start at once, so Kaggle may have a problem right now";
/// The note for a run this long in Kaggle's queue.
fn long_queue_note(run: &Run) -> &'static str {
    if run.gpu { LONG_QUEUE_NOTE } else { CPU_LONG_QUEUE_NOTE }
}
/// Kaggle staff about the GPU queue (December 2026): demand doubled and outgrew their machines.
const QUEUE_POST: &str = "https://www.kaggle.com/discussions/product-feedback/766456";
/// After this long in Kaggle's queue the chat is told, with the other places the run could go. A later CPU run
/// stops waiting behind a CPU run this long queued (a GPU run keeps its GPU session however long it waits).
const LONG_QUEUE: Duration = Duration::from_secs(10 * 60);
/// "Maximum batch GPU session count of 2 reached" is Kaggle's answer to a third one.
const GPU_SESSIONS: usize = 2;
/// Every session of the account is taken: try the push again after this long.
const SESSIONS_RETRY: Duration = Duration::from_secs(2 * 60);
const SESSIONS_NOTE: &str = "Waiting for Kaggle: all of your sessions are in use";
const RUNNING_NOTE: &str = "Running on Kaggle";
const ENDING_NOTE: &str = "Stopping on Kaggle…";
const STOP_RETRY_NOTE: &str = "Stopping: Kaggle has not confirmed it yet, Labmoss keeps trying";
/// Pause between tries of a stop that Kaggle did not confirm.
const STOP_RETRY_EVERY: Duration = Duration::from_secs(60);
/// Notes written by earlier versions; still ours to replace.
const LEGACY_NOTES: &[&str] = &[
    "Still queued on Kaggle — this GPU may be short of machines",
    "Queued on Kaggle — waiting for a machine",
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
        bail!("Add your Kaggle API token in Settings → Kaggle");
    }
    if kaggle_auth::kaggle_cli_async(&st).await.is_none() {
        bail!("Install the Kaggle CLI in Settings → Kaggle");
    }

    let kdir = compute::run_dir(&st, &run.id).join("kaggle");
    std::fs::create_dir_all(&kdir).with_context(|| format!("could not create {}", kdir.display()))?;
    let snap = kdir.join("snapshot.zip");

    let moved = run.handle.get("movedFrom").and_then(|v| v.as_str()).map(str::to_string);
    let (files, _, left_out) = if let Some(old) = moved {
        let from = compute::snapshot_path(&st, &old).ok_or_else(|| anyhow!("the code that run {old} started from is not there any more"))?;
        compute::append_log(&app, &st, &run.id, &format!("[labmoss] using the code that {old} started from\n"));
        let to = snap.clone();
        let n = tokio::task::spawn_blocking(move || -> anyhow::Result<usize> {
            std::fs::copy(&from, &to)?;
            Ok(zip::ZipArchive::new(std::fs::File::open(&to)?)?.len())
        })
        .await
        .map_err(|e| anyhow!("snapshot task failed: {e}"))??;
        (n, 0, Vec::new())
    } else {
        compute::append_log(&app, &st, &run.id, &format!("[labmoss] packing {} for Kaggle\n", project.path));
        let (proj_dir, snap2) = (PathBuf::from(&project.path), snap.clone());
        tokio::task::spawn_blocking(move || compute::make_snapshot_noting(&proj_dir, &snap2))
            .await
            .map_err(|e| anyhow!("snapshot task failed: {e}"))??
    };
    if !left_out.is_empty() {
        let more = if left_out.len() > 8 { format!(" and {} more", left_out.len() - 8) } else { String::new() };
        compute::append_log(
            &app,
            &st,
            &run.id,
            &format!(
                "[labmoss] not sent to Kaggle: {}{more}. Secrets files never leave this PC; attach large files as a Kaggle dataset if the run needs them.\n",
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

/// Why `run` waits for an earlier Kaggle run, if it should.
/// Kaggle takes two GPU runs of an account at once, queued or running, so two may queue there: the second does not
/// wait the whole queue again after the first, and a third waits here, not at Kaggle (where it would only be
/// refused). CPU runs start at once and go one by one. The two have separate queues.
fn queued_ahead(st: &SharedState, run: &Run) -> Option<String> {
    let active = compute::list_active_runs(st).unwrap_or_default();
    first_queued(&active, run, crate::db::now_ms()).map(|r| {
        let name = compute::run_label(r).unwrap_or_else(|| r.id.clone());
        let on_kaggle = sent(r) && !is_waiting(r);
        match (run.gpu, r.status.as_str(), on_kaggle) {
            (true, _, false) => format!("Waiting for a GPU session: {name}, launched earlier, is waiting for one too and goes first"),
            (true, "running", true) => format!("Waiting for a GPU session: Kaggle gives an account two at once, and {name} is running"),
            (true, _, true) => format!("Waiting for a GPU session: Kaggle gives an account two at once, and {name} is still in Kaggle's queue"),
            (false, _, false) => format!("Waiting for its turn: {name}, launched earlier, goes first"),
            (false, _, true) => format!("Waiting for its turn: {name} is still in Kaggle's queue"),
        }
    })
}

/// Ended on Kaggle, only its files are still downloading: it holds no session there.
fn ended_on_kaggle(run: &Run) -> bool {
    run.handle.get("endedOnKaggle").and_then(|v| v.as_bool()) == Some(true)
}

/// Waiting in Labmoss after Kaggle said all sessions were in use: later runs wait behind it, so the first one
/// gets the next free session.
fn refused_full(run: &Run) -> bool {
    run.handle.get("sessionsFull").and_then(|v| v.as_bool()) == Some(true)
}

fn first_queued<'a>(active: &'a [Run], run: &Run, now: i64) -> Option<&'a Run> {
    let mut ahead: Vec<&Run> = active
        .iter()
        .filter(|r| {
            r.backend == "kaggle"
                && r.gpu == run.gpu
                && r.id != run.id
                && !ended_on_kaggle(r)
                // A GPU run holds its session as long as it is queued or running at Kaggle, however long it waits.
                && (matches!(r.status.as_str(), "submitting" | "queued") || (run.gpu && r.status == "running"))
                && (r.created_at, &r.id) < (run.created_at, &run.id)
                && (run.gpu || !long_queued(r, now))
        })
        .collect();
    ahead.sort_by_key(|r| (r.created_at, r.id.clone()));
    let at_once = if run.gpu { GPU_SESSIONS } else { 1 };
    if ahead.len() >= at_once {
        return ahead.first().copied();
    }
    // A free slot as Labmoss counts, but an earlier run was refused for full sessions: first come, first served.
    ahead.into_iter().find(|r| refused_full(r))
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

/// What to tell the user when Kaggle refused a push because the account's sessions are all taken: which Labmoss
/// runs hold them, or that none does (then something outside Labmoss holds them, which it cannot see or end).
/// The Labmoss runs that hold Kaggle sessions of the kind `run` needs.
fn session_holders(st: &SharedState, run: &Run) -> Vec<Run> {
    compute::list_active_runs(st)
        .unwrap_or_default()
        .into_iter()
        .filter(|r| {
            r.backend == "kaggle" && r.gpu == run.gpu && r.id != run.id && sent(r) && !is_waiting(r) && !ended_on_kaggle(r)
                && matches!(r.status.as_str(), "queued" | "running")
        })
        .collect()
}

fn sessions_note(run: &Run, holders: &[Run]) -> String {
    if !run.gpu {
        return SESSIONS_NOTE.to_string();
    }
    let holders: Vec<String> = holders.iter().map(|r| format!("{} ({})", compute::run_label(r).unwrap_or_else(|| r.id.clone()), r.status)).collect();
    if holders.is_empty() {
        "Waiting for a GPU session: Kaggle says both of your GPU sessions are in use, but no Labmoss run holds one. \
         A notebook running or saving on kaggle.com, or one left over from an older Labmoss, holds them (see Active Events on kaggle.com). \
         Labmoss tries again every few minutes."
            .to_string()
    } else {
        format!("Waiting for a GPU session: Kaggle says both of your GPU sessions are in use, by {}", holders.join(", "))
    }
}

/// Pause before pushing again after Kaggle said all sessions are taken: 2, 4, 8, then every 10 minutes.
fn sessions_retry(refusals: u32) -> Duration {
    (SESSIONS_RETRY * 2u32.saturating_pow(refusals.saturating_sub(1).min(4))).min(Duration::from_secs(10 * 60))
}

fn set_refused_full(app: &AppHandle, st: &SharedState, id: &str, on: bool) -> anyhow::Result<Run> {
    let run = compute::get_run(st, id)?;
    if refused_full(&run) == on {
        return Ok(run);
    }
    compute::update_run(app, st, id, RunPatch {
        handle: Some(merge_handle(&run.handle, serde_json::json!({ "sessionsFull": on }))),
        ..Default::default()
    })
}

/// Wait for the run's turn without holding up the caller, then push it.
#[allow(clippy::too_many_arguments)]
async fn wait_and_push(app: AppHandle, st: SharedState, run: Run, project: Project, snap: PathBuf, zipped: u64, full: bool, tok: CancellationToken) {
    let id = run.id.clone();
    let mut refusals: u32 = full.into();
    let mut retry_at = full.then(|| tokio::time::Instant::now() + sessions_retry(refusals));
    let mut holders: Vec<String> = Vec::new();
    let mut full_note = String::new();
    if full {
        let h = session_holders(&st, &run);
        full_note = sessions_note(&run, &h);
        holders = h.into_iter().map(|r| r.id).collect();
        let _ = set_refused_full(&app, &st, &id, true);
    }
    let mut shown = String::new();
    loop {
        if tok.is_cancelled() || crate::lifecycle::quitting() || !compute::get_run(&st, &id).is_ok_and(|r| !r.is_terminal()) {
            return;
        }
        // A Labmoss run that held a session has ended: try at once instead of waiting out the back-off.
        if retry_at.is_some() && holders.iter().any(|h| compute::get_run(&st, h).map_or(true, |r| r.is_terminal() || ended_on_kaggle(&r))) {
            retry_at = None;
            holders.clear();
        }
        let why = match queued_ahead(&st, &run) {
            Some(why) => Some(why),
            None if retry_at.is_some_and(|t| tokio::time::Instant::now() < t) => Some(full_note.clone()),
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
            Ok(()) => {
                let _ = set_refused_full(&app, &st, &id, false);
                return;
            }
            Err(e) if e.is::<SessionsFull>() => {
                refusals += 1;
                retry_at = Some(tokio::time::Instant::now() + sessions_retry(refusals));
                let h = session_holders(&st, &run);
                full_note = sessions_note(&run, &h);
                holders = h.into_iter().map(|r| r.id).collect();
                let _ = set_refused_full(&app, &st, &id, true);
                // Waiting again without a new log line each time.
                if shown == full_note {
                    let _ = set_waiting(&app, &st, &id, true, &full_note);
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
    let (user, key) = kaggle_auth::credentials(&st).ok_or_else(|| anyhow!("Add your Kaggle API token in Settings → Kaggle"))?;
    let cli = kaggle_auth::kaggle_cli_async(&st)
        .await
        .ok_or_else(|| anyhow!("Install the Kaggle CLI in Settings → Kaggle"))?;
    let kdir = compute::run_dir(&st, &run.id).join("kaggle");

    let slug = slug_for(&run.id);
    let push_dir = kdir.join("push");
    let _ = std::fs::remove_dir_all(&push_dir);
    std::fs::create_dir_all(&push_dir)?;
    let code_file = format!("{slug}.py");
    let env = cli_env(&st, &run.id, &user, &key)?;
    let extra = RunnerExtra { stop_ref: Some(format!("{user}/{}", stop_slug(&run.id))), resume: attached_checkpoint(&run).map(|(_, file, step)| (file, step)) };
    // Decide from the zip size first, so a large snapshot is never read and encoded for nothing.
    let mut script = if inline_script_estimate(zipped) < EMBED_LIMIT {
        let snapshot_bytes = std::fs::read(&snap).context("could not read the snapshot")?;
        build_script(Code::Inline(&snapshot_bytes), &run.command, &run.id, &extra)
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
        script = build_script(Code::Dataset { file: &file }, &run.command, &run.id, &extra);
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
        // The notebook whose checkpoint this run continues from: Kaggle mounts its files.
        "kernel_sources": attached_checkpoint(&run).map(|(kernel, ..)| kernel).into_iter().collect::<Vec<_>>(),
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
    if accelerator.as_deref().is_some_and(|a| a.starts_with("NvidiaL4")) {
        compute::append_log(&app, &st, &run.id, "[labmoss] note: Kaggle gives L4 GPUs only to some competitions; if this run does not start, launch it on NvidiaTeslaT4 (2x T4)\n");
    }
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
    let mut out = push_cli(&app, &st, &run.id, &cli, &args, &env, (&user, &slug, &key)).await?;
    if accelerator.is_some() && !out.ok && rejects_flag(&out.text, "--accelerator") {
        // Older CLI: nothing was pushed; machine_shape in the metadata carries the choice.
        compute::append_log(&app, &st, &run.id, "[labmoss] this Kaggle CLI has no --accelerator flag; using machine_shape\n");
        out = push_cli(&app, &st, &run.id, &cli, &["kernels", "push", "-p", &push_arg], &env, (&user, &slug, &key)).await?;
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
            bail!("Kaggle rejected the stored credentials — create a new API token at kaggle.com/settings and save it in Settings → Kaggle.\n{text}");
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
        "user": user, "slug": slug, "accelerator": accelerator, "softStop": true,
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
                let _ = cancel_now(app.clone(), st.clone(), gone).await;
                let _ = std::fs::remove_dir_all(st.run_dir(&run.id));
                return Ok(());
            }
            return Err(e);
        }
    };
    if updated.is_terminal() {
        // Stopped or given up on while it was being sent: end it on Kaggle too.
        return cancel_now(app, st, updated).await;
    }
    spawn_watcher(app, st, updated, POLL_EVERY);
    Ok(())
}

/// The connection failed, not the request: the same call can work a moment later.
fn dropped(text: &str) -> bool {
    let l = text.to_lowercase();
    [
        "connectionreset", "connection reset", "connectionerror", "connection aborted", "remotedisconnected", "remote end closed", "max retries exceeded",
        "connecttimeout", "readtimeout", "read timed out", "failed to establish a new connection", "getaddrinfo", "nameresolutionerror", "protocolerror",
        "incompleteread", "winerror 10054", "winerror 10060", "sslerror", "ssleoferror", "502 server error", "503 server error", "504 server error",
    ]
    .iter()
    .any(|w| l.contains(w))
}

/// `kernels push`, tried again when the connection drops. The answer can get lost after Kaggle took the
/// notebook, so Kaggle is asked for it first: a run is never sent twice.
async fn push_cli(
    app: &AppHandle,
    st: &SharedState,
    run_id: &str,
    cli: &proc::Launch,
    args: &[&str],
    env: &[(String, String)],
    (user, slug, key): (&str, &str, &str),
) -> anyhow::Result<CliOutput> {
    let mut tries = 0;
    loop {
        let out = match run_cli(cli, args, env, PUSH_TIMEOUT).await {
            Ok(o) if o.ok || !dropped(&o.text) => return Ok(o),
            Ok(o) => o.text,
            Err(e) => format!("{e:#}"),
        };
        eprintln!("[kaggle] push of {run_id}: {}", last_line(&out));
        let wait = PUSH_AGAIN.get(tries).copied();
        tokio::time::sleep(wait.unwrap_or(PUSH_AGAIN[0])).await;
        if let Ok(ApiStatus::Known(..)) = api_status(st, user, slug, (user, key)).await {
            compute::append_log(app, st, run_id, "[labmoss] the connection dropped, but Kaggle has the notebook\n");
            return Ok(CliOutput { ok: true, text: String::new() });
        }
        if wait.is_none() {
            bail!("The connection to Kaggle dropped {} times while the run was being sent, so it did not start. Check the internet connection and launch it again.", tries + 1);
        }
        tries += 1;
        if !compute::is_live(st, run_id) {
            bail!("stopped while it was being sent to Kaggle");
        }
        compute::append_log(app, st, run_id, &format!("[labmoss] the connection to Kaggle dropped; trying again ({tries} of {})\n", PUSH_AGAIN.len()));
    }
}

enum ApiStatus {
    Known(KState, Option<String>),
    /// Kaggle answered, but not with a status this version knows.
    Unclear,
    /// Kaggle answered 404: it has no such notebook (deleted on kaggle.com, or never made).
    Gone,
}

/// The run's state straight from Kaggle's API. Starting the Python CLI for each check takes seconds and
/// fails on a busy PC. An error means Kaggle could not be reached.
async fn api_status(st: &SharedState, user: &str, slug: &str, (cred_user, key): (&str, &str)) -> anyhow::Result<ApiStatus> {
    let req = st
        .http
        .post("https://api.kaggle.com/v1/kernels.KernelsApiService/GetKernelSessionStatus")
        .json(&serde_json::json!({ "userName": user, "kernelSlug": slug }))
        .timeout(Duration::from_secs(30));
    let req = if key.starts_with("KGAT_") { req.bearer_auth(key) } else { req.basic_auth(cred_user, Some(key)) };
    let resp = req.send().await.map_err(|e| anyhow!(if e.is_timeout() { "Kaggle did not answer within 30 s" } else { "Kaggle could not be reached" }))?;
    if resp.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(ApiStatus::Gone);
    }
    if !resp.status().is_success() {
        return Ok(ApiStatus::Unclear);
    }
    let v: serde_json::Value = resp.json().await.unwrap_or_default();
    Ok(parse_api_status(&v))
}

fn parse_api_status(v: &serde_json::Value) -> ApiStatus {
    let state = v.get("status").and_then(|s| s.as_str()).and_then(|s| parse_status(&format!("has status \"{s}\""), ""));
    let failure = v.get("failureMessage").or_else(|| v.get("failure_message")).and_then(|m| m.as_str()).map(str::trim).filter(|m| !m.is_empty());
    match state {
        Some(s) => ApiStatus::Known(s, failure.map(str::to_string)),
        // QUEUED is 0 in Kaggle's KernelWorkerStatus, and its JSON leaves out a field at its default value:
        // a queued run answers without a status (the official SDK fills the 0 back in).
        None if v.get("status").is_none() && v.as_object().is_some_and(|o| !["code", "message", "errorMessage", "error"].iter().any(|k| o.contains_key(*k))) => {
            ApiStatus::Known(KState::Queued, None)
        }
        None => ApiStatus::Unclear,
    }
}

/// Watchers that can be asked to check at once.
static WAKE: std::sync::LazyLock<std::sync::Mutex<std::collections::HashMap<String, Arc<Notify>>>> = std::sync::LazyLock::new(Default::default);

/// Check this run now. False when nothing watches it (it ended, or it is not on Kaggle yet).
pub fn check_now(run_id: &str) -> bool {
    let w = WAKE.lock().unwrap_or_else(|e| e.into_inner()).get(run_id).cloned();
    w.map(|w| w.notify_one()).is_some()
}

/// When the run was asked to stop, if it still is stopping.
fn stopping_since(run: &Run) -> Option<i64> {
    run.handle.get("stoppingAt").and_then(|v| v.as_i64())
}

/// Stop a Kaggle run. One that is working is asked to stop by itself, because only then Kaggle keeps its
/// files, the checkpoints among them. It stays "running" until it has ended. A second Stop ends it at once.
pub async fn cancel(app: AppHandle, st: SharedState, run: Run) -> anyhow::Result<()> {
    let listens = run.handle.get("softStop").and_then(|v| v.as_bool()) == Some(true);
    if run.status != "running" || !listens || stopping_since(&run).is_some() {
        let zip = compute::run_dir(&st, &run.id).join("kaggle").join("snapshot.zip");
        cancel_now(app, st, run).await?;
        // The packed code is only needed to move a run.
        let _ = std::fs::remove_file(zip);
        return Ok(());
    }
    let (user, _) = handle_ref(&run).ok_or_else(|| anyhow!("the run is not on Kaggle yet"))?;
    let marked = |note: &str, at: Option<i64>| {
        let now = compute::get_run(&st, &run.id).unwrap_or_else(|_| run.clone());
        compute::update_run(&app, &st, &run.id, RunPatch {
            note: Some(note.into()),
            handle: Some(merge_handle(&now.handle, serde_json::json!({ "stoppingAt": at }))),
            ..Default::default()
        })
    };
    marked(STOPPING_NOTE, Some(crate::db::now_ms()))?;
    compute::append_log(&app, &st, &run.id, "\n[labmoss] asking the run on Kaggle to stop and keep its files\n");
    if let Err(e) = signal_stop(&st, &run.id, &user).await {
        let why = redact_secrets(&st, &format!("{e:#}"));
        compute::append_log(&app, &st, &run.id, &format!("[labmoss] the stop request did not arrive ({why}), so the session is ended instead; files it saved since its last download may be lost\n"));
        // Ending the session needs no dataset. Run is re-read: it now carries stoppingAt.
        let now = compute::get_run(&st, &run.id).unwrap_or(run);
        return cancel_now(app, st, now).await;
    }
    Ok(())
}

/// Make the private dataset that the runner on Kaggle looks for.
async fn signal_stop(st: &SharedState, run_id: &str, user: &str) -> anyhow::Result<()> {
    let (cred_user, key) = kaggle_auth::credentials(st).ok_or_else(|| anyhow!("Add your Kaggle API token in Settings → Kaggle"))?;
    let cli = kaggle_auth::kaggle_cli_async(st).await.ok_or_else(|| anyhow!("Install the Kaggle CLI in Settings → Kaggle"))?;
    let env = cli_env(st, run_id, &cred_user, &key)?;
    let slug = stop_slug(run_id);
    let dref = format!("{user}/{slug}");
    let dir = compute::run_dir(st, run_id).join("kaggle").join("stop");
    std::fs::create_dir_all(&dir).with_context(|| format!("could not create {}", dir.display()))?;
    std::fs::write(dir.join("stop.txt"), format!("Labmoss asks run {run_id} to stop. It deletes this dataset when the run has ended.\n"))?;
    let meta = serde_json::json!({ "title": slug, "id": dref, "licenses": [{ "name": "unknown" }] });
    std::fs::write(dir.join("dataset-metadata.json"), serde_json::to_string_pretty(&meta)?)?;
    let arg = dir.display().to_string();
    let mut last = String::new();
    for wait in [0, 3, 8, 15, 30] {
        tokio::time::sleep(Duration::from_secs(wait)).await;
        match run_cli(&cli, &["datasets", "create", "-p", &arg], &env, STATUS_TIMEOUT).await {
            Ok(o) if !upload_failed(&o) => return Ok(()),
            Ok(o) => last = last_line(&o.text),
            Err(e) => last = format!("{e:#}"),
        }
        // The answer may have been lost after Kaggle made it.
        if matches!(dataset_status(&cli, &env, &dref).await, Ok(StatusRead::Found(_))) {
            return Ok(());
        }
    }
    bail!("{last}")
}

/// Take the stop signal of an ended run away again.
fn clear_stop(st: &SharedState, run: &Run) {
    let Some((user, _)) = handle_ref(run).filter(|_| stopping_since(run).is_some()) else { return };
    let (st, id) = (st.clone(), run.id.clone());
    tauri::async_runtime::spawn(async move {
        let Some((cred_user, key)) = kaggle_auth::credentials(&st) else { return };
        let Some(cli) = kaggle_auth::kaggle_cli_async(&st).await else { return };
        // A run that was deleted meanwhile has no folder any more: the CLI gets a passing one, not a new run folder.
        let deleted = compute::get_run(&st, &id).is_err();
        let tmp = std::env::temp_dir().join(format!("labmoss-kcfg-{id}"));
        let env = if deleted {
            if std::fs::create_dir_all(&tmp).is_err() {
                return;
            }
            kaggle_auth::cli_env(&cred_user, &key, &tmp)
        } else {
            let Ok(env) = cli_env(&st, &id, &cred_user, &key) else { return };
            env
        };
        let dref = format!("{user}/{}", stop_slug(&id));
        for wait in [1, 10, 60] {
            tokio::time::sleep(Duration::from_secs(wait)).await;
            if run_cli(&cli, &["datasets", "delete", &dref, "-y"], &env, STATUS_TIMEOUT).await.is_ok_and(|o| o.ok) {
                break;
            }
        }
        if deleted {
            let _ = std::fs::remove_dir_all(&tmp);
        }
    });
}

/// End a Kaggle run at once, without its files.
pub async fn cancel_now(app: AppHandle, st: SharedState, run: Run) -> anyhow::Result<()> {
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
    let (cred_user, key) = kaggle_auth::credentials(&st).ok_or_else(|| anyhow!("Add your Kaggle API token in Settings → Kaggle"))?;
    // Stop polling first, so the watcher does not report the cancelled session as failed.
    if let Some(tok) = st.run_watchers.lock().unwrap().remove(&run.id) {
        tok.cancel();
    }
    compute::append_log(&app, &st, &run.id, &format!("\n[labmoss] stopping {user}/{slug} on Kaggle\n"));
    let now = compute::get_run(&st, &run.id).unwrap_or_else(|_| run.clone());
    let _ = compute::update_run(&app, &st, &run.id, RunPatch {
        note: Some(ENDING_NOTE.into()),
        handle: Some(merge_handle(&now.handle, serde_json::json!({ "stoppingAt": stopping_since(&now).unwrap_or_else(crate::db::now_ms) }))),
        ..Default::default()
    });
    let ended = end_on_kaggle(&st, &run.id, &user, &slug, (&cred_user, &key)).await;
    if let Err(e) = &ended {
        let why = redact_secrets(&st, &format!("{e:#}"));
        compute::append_log(&app, &st, &run.id, &format!("[labmoss] stop failed: {why}; Labmoss keeps trying\n"));
        // It stays "stopping", never "running" again. The watcher checks it and, since the stop is overdue,
        // tries again on each check until Kaggle ends it (or it ends by itself, or its notebook is deleted).
        let now = compute::get_run(&st, &run.id).unwrap_or_else(|_| run.clone());
        let overdue = crate::db::now_ms() - SOFT_STOP_MAX.as_millis() as i64 - 1;
        let _ = compute::update_run(&app, &st, &run.id, RunPatch {
            note: Some(format!("{STOP_RETRY_NOTE} ({why})")),
            handle: Some(merge_handle(&now.handle, serde_json::json!({ "stoppingAt": overdue }))),
            ..Default::default()
        });
        spawn_watcher(app.clone(), st.clone(), run.clone(), STOP_RETRY_EVERY);
        bail!("Kaggle did not confirm the stop yet: {why}. Labmoss keeps trying. You can also stop it on its notebook page: https://www.kaggle.com/code/{user}/{slug}");
    }
    let removed = matches!(ended, Ok(Ended::Notebook));
    let (line, note) = if removed {
        ("[labmoss] stopped before it started: its notebook was taken out of Kaggle's queue and deleted\n", "stopped before it started; its notebook was removed from Kaggle")
    } else {
        ("[labmoss] stopped: Kaggle ended the session\n", "stopped from Labmoss")
    };
    compute::append_log(&app, &st, &run.id, line);
    compute::update_run(&app, &st, &run.id, RunPatch {
        status: Some("cancelled".into()),
        note: Some(note.into()),
        external_url: removed.then(String::new),
        ..Default::default()
    })?;
    clear_stop(&st, &run);
    Ok(())
}

/// How a run on Kaggle was ended.
enum Ended {
    /// Its session was cancelled, or was over already.
    Session,
    /// It had not started, so its notebook was taken out of Kaggle's queue.
    Notebook,
}

/// End a run on Kaggle and wait until Kaggle says so. A running notebook prints its session id, which the cancel
/// call needs. A queued one has no id that Kaggle tells anyone; only deleting it gives its GPU slot back. That
/// loses nothing: it never ran, and it holds just the packed code. Pushing another version over it does not help,
/// the old one would keep its place in the queue.
async fn end_on_kaggle(st: &SharedState, run_id: &str, user: &str, slug: &str, cred: (&str, &str)) -> anyhow::Result<Ended> {
    let mut last = String::from("Kaggle does not know the notebook yet");
    let mut deleted = false;
    let mut gone = 0;
    // A notebook Kaggle calls running can still be booting for a minute or two before the runner prints its id.
    for wait in [0, 3, 8, 15, 30, 30, 30, 30] {
        tokio::time::sleep(Duration::from_secs(wait)).await;
        let state = match api_status(st, user, slug, cred).await {
            Ok(ApiStatus::Known(s, _)) => s,
            // Deleted on kaggle.com (or by an earlier stop): nothing runs, and nothing holds a GPU slot.
            // Asked twice, so a notebook Kaggle is still making is not taken for a deleted one.
            Ok(ApiStatus::Gone) if deleted || gone >= 1 => return Ok(Ended::Notebook),
            Ok(ApiStatus::Gone) => {
                gone += 1;
                last = "Kaggle has no such notebook".into();
                continue;
            }
            Ok(ApiStatus::Unclear) if deleted => return Ok(Ended::Notebook),
            Ok(ApiStatus::Unclear) => {
                last = "Kaggle's answer about the notebook could not be read".into();
                continue;
            }
            Err(e) => {
                last = format!("{e:#}");
                continue;
            }
        };
        if state.is_terminal() {
            return Ok(Ended::Session);
        }
        let mut session = session_in_log(&compute::read_log(st, run_id, 0, 4 << 20).0);
        let started = session.is_some() || state != KState::Queued || compute::get_run(st, run_id).is_ok_and(|r| r.started_at.is_some());
        if session.is_none() && started {
            // The live log follower stops with the watcher, so the id is read from Kaggle's log stream here.
            session = session_from_stream(st, run_id, &format!("{user}/{slug}"), SESSION_READ).await;
        }
        let (method, body) = match session {
            Some(id) => ("kernels.KernelsApiService/CancelKernelSession", serde_json::json!({ "kernelSessionId": id })),
            None if started => {
                last = "the run has started, but it has not told its session id yet".into();
                continue;
            }
            None => ("kernels.KernelsApiService/DeleteKernel", serde_json::json!({ "userName": user, "kernelSlug": slug })),
        };
        if let Err(e) = kaggle_api(st, method, body, cred).await {
            last = format!("{e:#}");
            continue;
        }
        if !started {
            deleted = true;
            last = "Kaggle took the request, but the notebook is still queued".into();
            continue;
        }
        for _ in 0..5 {
            tokio::time::sleep(Duration::from_secs(3)).await;
            if matches!(api_status(st, user, slug, cred).await, Ok(ApiStatus::Known(s, _)) if s.is_terminal()) {
                return Ok(Ended::Session);
            }
        }
        last = "Kaggle took the request, but the session has not ended".into();
    }
    bail!("{last}")
}

/// How long Stop reads a notebook's log stream for its session id in one try.
const SESSION_READ: Duration = Duration::from_secs(30);

/// The session id, from Kaggle's own log stream of the notebook (`kernels logs --follow`). None when it has not
/// been printed within `wait`. The CLI is ended when this returns.
async fn session_from_stream(st: &SharedState, run_id: &str, kref: &str, wait: Duration) -> Option<i64> {
    let (cred_user, key) = kaggle_auth::credentials(st)?;
    let cli = kaggle_auth::kaggle_cli_async(st).await?;
    let env = cli_env(st, run_id, &cred_user, &key).ok()?;
    let mut c = proc::command_for(&cli);
    c.env_remove("KAGGLE_API_TOKEN");
    c.args(["kernels", "logs", kref, "--follow"])
        .envs(env.iter().map(|(k, v)| (k.as_str(), v.as_str())))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let mut child = c.spawn().ok()?;
    let pid = child.id();
    proc::tie_to_app(pid);
    let stdout = child.stdout.take()?;
    let mut lines = tokio::io::BufReader::new(stdout).lines();
    let found = tokio::time::timeout(wait, async {
        while let Ok(Some(line)) = lines.next_line().await {
            if let Some(id) = session_in_log(&line) {
                return Some(id);
            }
        }
        None
    })
    .await
    .ok()
    .flatten();
    if let Some(pid) = pid {
        let _ = tokio::task::spawn_blocking(move || proc::kill_tree(pid)).await;
    }
    found
}

/// The session id that lf_runner.py prints before it starts the command.
fn session_in_log(log: &str) -> Option<i64> {
    const MARK: &str = "[labmoss] Kaggle session ";
    log.lines().find_map(|l| {
        let rest = &l[l.find(MARK)? + MARK.len()..];
        let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
        digits.parse().ok()
    })
}

/// One call of Kaggle's API, with the account's own token.
async fn kaggle_api(st: &SharedState, method: &str, body: serde_json::Value, (user, key): (&str, &str)) -> anyhow::Result<serde_json::Value> {
    let req = st.http.post(format!("https://api.kaggle.com/v1/{method}")).json(&body).timeout(Duration::from_secs(30));
    let req = if key.starts_with("KGAT_") { req.bearer_auth(key) } else { req.basic_auth(user, Some(key)) };
    let resp = req.send().await.map_err(|e| anyhow!(if e.is_timeout() { "Kaggle did not answer within 30 s" } else { "Kaggle could not be reached" }))?;
    let status = resp.status();
    let v: serde_json::Value = resp.json().await.unwrap_or_default();
    let said = ["errorMessage", "message"].iter().find_map(|k| v.get(*k).and_then(|m| m.as_str())).filter(|m| !m.is_empty());
    match said {
        Some(m) => bail!("{m}"),
        None if !status.is_success() => bail!("Kaggle answered {status}"),
        None => Ok(v),
    }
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
        // Closed while it was being sent: Kaggle may have it, queued or running, holding a GPU session.
        tauri::async_runtime::spawn(adopt_or_lose(app, st, run));
        return;
    }
    spawn_watcher(app, st, run, Duration::ZERO);
}

/// A run whose push was cut off by closing Labmoss. Its notebook name is known, so Kaggle is asked for it: when
/// Kaggle has it, the run is followed (and can be stopped) like any other; otherwise it is marked lost.
async fn adopt_or_lose(app: AppHandle, st: SharedState, run: Run) {
    let slug = slug_for(&run.id);
    let found = match kaggle_auth::credentials(&st) {
        Some((user, key)) => match api_status(&st, &user, &slug, (&user, &key)).await {
            Ok(ApiStatus::Known(state, _)) => Some((user, state)),
            Ok(ApiStatus::Gone) => {
                // Not when it was stopped meanwhile: that note stays.
                if !compute::is_live(&st, &run.id) {
                    return;
                }
                let _ = compute::update_run(&app, &st, &run.id, RunPatch {
                    status: Some("lost".into()),
                    note: Some("Labmoss was closed while this run was being sent to Kaggle, and it never got there. Launch it again to run it.".into()),
                    ..Default::default()
                });
                return;
            }
            _ => None,
        },
        None => None,
    };
    let Some((user, state)) = found else {
        if !compute::is_live(&st, &run.id) {
            return;
        }
        let _ = compute::update_run(&app, &st, &run.id, RunPatch {
            status: Some("lost".into()),
            note: Some(format!(
                "Labmoss was closed while this run was being sent to Kaggle, and Kaggle could not be asked whether it got it. Check kaggle.com/code for a notebook named {slug}."
            )),
            ..Default::default()
        });
        return;
    };
    let mut timing = run.handle.get("timing").and_then(|t| t.as_object()).cloned().unwrap_or_default();
    // When it was sent is not known; it was at most this long ago.
    timing.entry("pushedAt").or_insert(run.created_at.into());
    let handle = merge_handle(&run.handle, serde_json::json!({ "user": user, "slug": slug, "softStop": true, "timing": timing }));
    // Stopped, given up on or deleted while Kaggle was being asked: end the notebook Kaggle has, follow nothing.
    let live = compute::get_run(&st, &run.id).ok().filter(|r| !r.is_terminal());
    let Some(live) = live else {
        if !state.is_terminal() {
            if let Some((cu, key)) = kaggle_auth::credentials(&st) {
                let _ = end_on_kaggle(&st, &run.id, &user, &slug, (&cu, &key)).await;
            }
        }
        return;
    };
    let run = live;
    compute::append_log(&app, &st, &run.id, &format!("\n[labmoss] Labmoss was closed while sending this run, but Kaggle has it ({}); following it again\n", kstate_name(state)));
    let handle = merge_handle(&run.handle, serde_json::json!({ "user": user, "slug": slug, "softStop": true, "timing": handle["timing"].clone() }));
    let Ok(now) = compute::update_run(&app, &st, &run.id, RunPatch {
        status: Some(if state == KState::Running { "running" } else { "queued" }.into()),
        external_url: Some(format!("https://www.kaggle.com/code/{user}/{slug}")),
        handle: Some(handle),
        note: Some(if state == KState::Running { RUNNING_NOTE } else { QUEUED_NOTE }.into()),
        ..Default::default()
    }) else {
        return;
    };
    spawn_watcher(app, st, now, Duration::ZERO);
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
        let wake = Arc::new(Notify::new());
        WAKE.lock().unwrap_or_else(|e| e.into_inner()).insert(run.id.clone(), wake.clone());
        poll_loop(&app, &st, &run.id, first_delay, &tok, wake.clone()).await;
        {
            // A newer watcher of the same run may have put its own there.
            let mut all = WAKE.lock().unwrap_or_else(|e| e.into_inner());
            if all.get(&run.id).is_some_and(|w| Arc::ptr_eq(w, &wake)) {
                all.remove(&run.id);
            }
        }
        if !tok.is_cancelled() {
            st.run_watchers.lock().unwrap().remove(&run.id);
        }
    });
}

async fn poll_loop(app: &AppHandle, st: &SharedState, run_id: &str, first_delay: Duration, tok: &CancellationToken, wake: Arc<Notify>) {
    let mut delay = first_delay;
    let mut failures: u32 = 0;
    let mut gone: u32 = 0;
    // The live-log follower wakes this loop when its stream ends (often: notebook done).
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
        let polled = poll_once(app, st, &run).await;
        if !matches!(polled, Ok(None)) {
            gone = 0;
        }
        match polled {
            Ok(None) => {
                gone += 1;
                failures = 0;
                delay = POLL_EVERY;
                if gone < GONE_AFTER {
                    continue;
                }
                if let Some(l) = live.take() {
                    l.stop().await;
                }
                end_gone(app, st, &run);
                return;
            }
            Ok(Some((state, failure))) if state.is_terminal() => {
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
            Ok(Some((state, _))) => {
                record_timing(app, st, &run.id, TimingEvent::Poll(state));
                report_recovered(app, st, &run, failures);
                failures = 0;
                // A long wait in Kaggle's queue changes slowly: ask a third as often (Check now still asks at once).
                delay = if state == KState::Queued && long_queued(&run, crate::db::now_ms()) && stopping_since(&run).is_none() { QUEUED_POLL_EVERY } else { POLL_EVERY };
                if stopping_since(&run).is_some_and(|t| crate::db::now_ms() - t > SOFT_STOP_MAX.as_millis() as i64) {
                    let again = run.note.as_deref().is_some_and(|n| n.starts_with(STOP_RETRY_NOTE) || n == ENDING_NOTE);
                    compute::append_log(app, st, &run.id, if again {
                        "[labmoss] trying the stop again\n"
                    } else {
                        "\n[labmoss] the run did not stop by itself, so its session on Kaggle is ended; files it saved may be lost\n"
                    });
                    if let Some(l) = live.take() {
                        l.stop().await;
                    }
                    // Its own task: ending the run also ends this watcher.
                    tauri::async_runtime::spawn(cancel_now(app.clone(), st.clone(), run.clone()));
                    return;
                }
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

/// Answers of "no such notebook" in a row before a run is taken as deleted on Kaggle (one minute apart from
/// each other at the usual pace), so a short hiccup of Kaggle's does not end a run that is working.
const GONE_AFTER: u32 = 3;

/// Its notebook was deleted on Kaggle: nothing runs there any more, so the run must not stay "running".
fn end_gone(app: &AppHandle, st: &SharedState, run: &Run) {
    let stopping = stopping_since(run).is_some();
    compute::append_log(app, st, &run.id, "\n[labmoss] Kaggle has no notebook for this run any more (it was deleted there), so nothing is running\n");
    let (status, note) = if stopping {
        ("cancelled", "stopped; its notebook is no longer on Kaggle")
    } else {
        ("lost", "Its notebook was deleted on Kaggle, so nothing is running. Launch it again to run it.")
    };
    let _ = compute::update_run(app, st, &run.id, RunPatch { status: Some(status.into()), note: Some(note.into()), ..Default::default() });
    clear_stop(st, run);
    let _ = std::fs::remove_file(compute::run_dir(st, &run.id).join("kaggle").join("snapshot.zip"));
    super::quota::refresh_in_background(st);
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
        note: note_is_ours(run.note.as_deref()).then(|| long_queue_note(&run).to_string()),
        ..Default::default()
    });
    let Some(chat_id) = &run.chat_id else { return };
    let gpu = compute::run_accelerator(&run);
    let message = if !run.gpu {
        format!(
            "This run has waited {} minutes in Kaggle's queue and has not started. CPU runs usually start within seconds, so Kaggle may \
             have a problem right now. It may still start by itself; otherwise stop it and run it on this PC.",
            LONG_QUEUE.as_secs() / 60
        )
    } else {
        format!(
            "This run has waited {} minutes in Kaggle's queue{} and has not started. Kaggle's free GPUs are oversubscribed: demand doubled \
             and outgrew their machines ({QUEUE_POST}), so batch runs often wait hours, and Kaggle shows no place in the queue. It may still \
             start by itself, and the weekly GPU hours are not used while it waits. {}Other ways: stop it and launch it on a Kaggle CPU if \
             the job is small, or on this PC.",
            LONG_QUEUE.as_secs() / 60,
            gpu.as_deref().map(|g| format!(" for {g}")).unwrap_or_default(),
            if gpu.as_deref().is_some_and(|g| g.starts_with("NvidiaL4")) {
                "Kaggle gives L4 GPUs only to some competitions, so this one may never start: launch it on the T4 x2 (NvidiaTeslaT4) instead. "
            } else {
                ""
            },
        )
    };
    let payload = serde_json::json!({
        "runId": run.id,
        "backend": run.backend,
        "command": run.command,
        "note": compute::run_label(&run),
        "status": run.status,
        "externalUrl": run.external_url,
        "accelerator": gpu,
        "message": message,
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
    let mut s = crate::secrets::hide_queries(text);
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
/// `None`: Kaggle has no such notebook any more.
async fn poll_once(app: &AppHandle, st: &SharedState, run: &Run) -> anyhow::Result<Option<(KState, Option<String>)>> {
    let (user, slug) = handle_ref(run).ok_or_else(|| anyhow!("run has no Kaggle handle"))?;
    let (cred_user, key) = kaggle_auth::credentials(st)
        .ok_or_else(|| anyhow!("Kaggle credentials are missing; add them in Settings → Kaggle to keep tracking this run"))?;
    let (state, failure) = match api_status(st, &user, &slug, (&cred_user, &key)).await? {
        ApiStatus::Known(s, f) => (s, f),
        ApiStatus::Gone => return Ok(None),
        ApiStatus::Unclear => {
            let cli = kaggle_auth::kaggle_cli_async(st)
                .await
                .ok_or_else(|| anyhow!("the Kaggle CLI is not installed; install it in Settings → Kaggle"))?;
            let env = cli_env(st, &run.id, &cred_user, &key)?;
            let kref = format!("{user}/{slug}");
            let out = run_cli(&cli, &["kernels", "status", &kref], &env, STATUS_TIMEOUT).await?;
            if !out.ok {
                bail!("{}", last_line(&out.text));
            }
            let s = parse_status(&out.text, &kref).ok_or_else(|| anyhow!("unrecognized Kaggle status: {}", last_line(&out.text)))?;
            (s, failure_message(&out.text))
        }
    };
    if state.is_terminal() {
        return Ok(Some((state, failure)));
    }
    // Re-read: the live follower may already have marked the run running.
    let run = compute::get_run(st, &run.id).unwrap_or_else(|_| run.clone());
    // Never step back from running to queued (Kaggle's status can lag the live log).
    let running = state == KState::Running || run.status == "running";
    set_live_status(app, st, &run, running)?;
    Ok(Some((state, None)))
}

fn note_is_ours(note: Option<&str>) -> bool {
    let n = note.unwrap_or("");
    n.is_empty() || n == QUEUED_NOTE || n == RUNNING_NOTE || n == LONG_QUEUE_NOTE || n == CPU_LONG_QUEUE_NOTE || n == crate::progress::FETCHING_NOTE || LEGACY_NOTES.contains(&n) || n.starts_with(STATUS_FAIL_NOTE)
}

/// Set "queued"/"running" (and our note) when it differs from what is stored.
fn set_live_status(app: &AppHandle, st: &SharedState, run: &Run, running: bool) -> anyhow::Result<()> {
    let long = run.handle.get("longQueue").is_some();
    if stopping_since(run).is_some() {
        return Ok(());
    }
    let (status, note) = if running { ("running", RUNNING_NOTE) } else { ("queued", if long { long_queue_note(run) } else { QUEUED_NOTE }) };
    let ours = note_is_ours(run.note.as_deref());
    if run.status != status || (ours && run.note.as_deref() != Some(note)) {
        compute::update_run(app, st, &run.id, RunPatch {
            status: Some(status.into()),
            note: ours.then(|| note.to_string()),
            ..Default::default()
        })?;
        if running && run.status != "running" && long {
            report_started(app, st, run);
        }
    }
    Ok(())
}

/// Tell the chat once that a run it was told about for its long wait has started after all.
fn report_started(app: &AppHandle, st: &SharedState, run: &Run) {
    let Some(chat_id) = &run.chat_id else { return };
    let waited = run.handle.get("timing").and_then(|t| t.get("pushedAt")).and_then(|v| v.as_i64()).map(|p| (crate::db::now_ms() - p) / 60_000);
    let payload = serde_json::json!({
        "runId": run.id,
        "backend": run.backend,
        "command": run.command,
        "note": compute::run_label(run),
        "status": "running",
        "externalUrl": run.external_url,
        "accelerator": compute::run_accelerator(run),
        "message": match waited {
            Some(m) => format!("This run has started on Kaggle after {m} minutes in the queue."),
            None => "This run has started on Kaggle.".to_string(),
        },
    });
    let _ = compute::add_notice(app, st, chat_id, Some(&run.id), "started", payload, &format!("started:{}", run.id));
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
    let mut long_wait;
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
                let now = compute::get_run(st, run_id).ok();
                let queued = now.as_ref().is_some_and(|r| r.status == "queued");
                long_wait = now.as_ref().is_some_and(|r| long_queued(r, crate::db::now_ms()));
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
        // Each try starts the Python CLI: during a long wait in Kaggle's queue, try less often.
        let backoff = match (std::mem::take(&mut queued_wait), long_wait) {
            (true, true) => LIVE_QUEUED_RETRY * 4,
            (true, false) => LIVE_QUEUED_RETRY,
            _ => Duration::from_secs(5 * 3u64.pow(failures)),
        };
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
    // It has ended on Kaggle: from now on it holds no GPU session there, while its files download (which can take long).
    let ended = compute::get_run(st, &run.id).map(|r| merge_handle(&r.handle, serde_json::json!({ "endedOnKaggle": true }))).ok();
    let _ = compute::update_run(app, st, &run.id, RunPatch { note: Some(crate::progress::FETCHING_NOTE.into()), handle: ended, ..Default::default() });

    // A stopped run can be continued on Kaggle, which has its files. So it ends as soon as it is known how it
    // ended, and its checkpoints are fetched afterwards: on a poor connection that can take long.
    let mut later = false;
    if stopping_since(run).is_some() {
        let _ = fetch_small(st, run, &user, &slug, &out_dir).await;
        if out_dir.join("lf_out").join("exit.json").is_file() {
            let there = remote_files(st, &user, &slug).await;
            if let (false, Ok(r)) = (there.is_empty(), compute::get_run(st, &run.id)) {
                later = compute::update_run(app, st, &run.id, RunPatch {
                    handle: Some(merge_handle(&r.handle, serde_json::json!({ "filesOnKaggle": there }))),
                    ..Default::default()
                })
                .is_ok();
            }
        }
    }

    let mut download_err: Option<String> = None;
    // What already arrived is kept, so each try goes on where the last one was cut off.
    for wait in [0u64, 3, 10, 20, 40, 60].into_iter().filter(|_| !later) {
        tokio::select! {
            _ = tok.cancelled() => return,
            _ = tokio::time::sleep(Duration::from_secs(wait)) => {}
        }
        match download_output(st, run, &user, &slug, &out_dir).await {
            Ok(()) => {
                download_err = None;
                break;
            }
            Err(e) => download_err = Some(redact_secrets(st, &format!("{e:#}"))),
        }
    }
    if download_err.is_some() {
        // The files are still on Kaggle: a checkpoint among them can be continued from there.
        let there = remote_files(st, &user, &slug).await;
        if let Ok(r) = compute::get_run(st, &run.id) {
            let _ = compute::update_run(app, st, &run.id, RunPatch {
                handle: Some(merge_handle(&r.handle, serde_json::json!({ "filesOnKaggle": there }))),
                ..Default::default()
            });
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

    let limit = receipt.as_ref().and_then(|r| r.get("limit")).and_then(|c| c.as_bool()).unwrap_or(false);
    // The runner writes "started" first thing on the machine. Without it, with its files downloaded, nothing left on
    // Kaggle and nothing seen running, the run never got a machine.
    let now = compute::get_run(st, &run.id).unwrap_or_else(|_| run.clone());
    let left_files = now.handle.get("filesOnKaggle").and_then(|f| f.as_array()).is_some_and(|a| !a.is_empty());
    let seen_running = now.handle.get("timing").and_then(|t| t.get("runningAt")).is_some_and(|v| !v.is_null());
    let never_started = download_err.is_none()
        && !left_files
        && !seen_running
        && !lf_out.join("started").is_file()
        && receipt.is_none()
        && now.started_at.is_none()
        && run.status != "running";

    let (status, note) = if limit {
        ("cancelled", "Stopped shortly before Kaggle's 12 hour limit, so its files were kept. Resume it to go on.".to_string())
    } else if runner_cancelled && stopping_since(run).is_some() {
        ("cancelled", "Stopped from Labmoss; its files were kept".to_string())
    } else if state == KState::Cancelled && never_started && stopping_since(run).is_none() {
        (
            "cancelled",
            "Kaggle took this run out of its queue before it started, so your code did not run. Launch it again, or run it on a Kaggle CPU or this PC.".to_string(),
        )
    } else if state == KState::Cancelled || runner_cancelled {
        ("cancelled", "Cancelled on Kaggle".to_string())
    } else if state == KState::Complete && exit_code == Some(0) {
        ("succeeded", "Finished on Kaggle".to_string())
    } else if let Some(e) = &download_err {
        // Not "failed": how it ended is only written in those files.
        ("lost", format!("It finished on Kaggle, but its files could not be downloaded ({e}). They are still on Kaggle: use Get results."))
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
    clear_stop(st, run);
    if let (true, Ok(r)) = (later, compute::get_run(st, &run.id)) {
        fetch_again(app.clone(), st.clone(), r);
    }
    // The packed code is only needed to move a run that has not ended.
    let _ = std::fs::remove_file(kdir.join("snapshot.zip"));
}

/// Whether the files of this ended run are still only on Kaggle.
fn files_missing(run: &Run) -> bool {
    run.is_terminal() && run.handle.get("filesOnKaggle").is_some_and(|f| !f.is_null())
}

/// Download the files of an ended run again, after its first download failed. False when nothing is missing.
pub fn fetch_again(app: AppHandle, st: SharedState, run: Run) -> bool {
    static BUSY: std::sync::LazyLock<std::sync::Mutex<std::collections::HashSet<String>>> = std::sync::LazyLock::new(Default::default);
    let Some((user, slug)) = handle_ref(&run).filter(|_| files_missing(&run)) else { return false };
    if !BUSY.lock().unwrap_or_else(|e| e.into_inner()).insert(run.id.clone()) {
        return true;
    }
    tauri::async_runtime::spawn(async move {
        let kdir = compute::run_dir(&st, &run.id).join("kaggle");
        let out_dir = kdir.join("output");
        let _ = std::fs::create_dir_all(&out_dir);
        let mut last = String::new();
        let mut got = false;
        for wait in [0u64, 3, 10, 20] {
            tokio::time::sleep(Duration::from_secs(wait)).await;
            match download_output(&st, &run, &user, &slug, &out_dir).await {
                Ok(()) => {
                    got = true;
                    break;
                }
                Err(e) => last = redact_secrets(&st, &format!("{e:#}")),
            }
        }
        if got {
            let receipt = std::fs::read_to_string(out_dir.join("lf_out").join("exit.json")).ok().and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok());
            let lost = run.status == "lost";
            if lost {
                let _ = std::fs::remove_file(kdir.join("logs_imported"));
                import_logs(&app, &st, &run, &out_dir, &slug, receipt.is_some(), &kdir);
            }
            let code = receipt.as_ref().and_then(|r| r.get("exit_code")).and_then(|c| c.as_i64());
            let stopped = receipt.as_ref().and_then(|r| r.get("cancelled")).and_then(|c| c.as_bool()).unwrap_or(false);
            let status = match (stopped, code) {
                (true, _) => "cancelled",
                (_, Some(0)) => "succeeded",
                _ => "failed",
            };
            if let Ok(now) = compute::get_run(&st, &run.id) {
                let _ = compute::update_run(&app, &st, &run.id, RunPatch {
                    status: Some(status.into()),
                    exit_code: code,
                    note: lost.then(|| "The files arrived from Kaggle".to_string()),
                    handle: Some(merge_handle(&now.handle, serde_json::json!({ "filesOnKaggle": null }))),
                    ..Default::default()
                });
            }
        } else {
            compute::append_log(&app, &st, &run.id, &format!("[labmoss] could not download the files from Kaggle: {last}\n"));
        }
        BUSY.lock().unwrap_or_else(|e| e.into_inner()).remove(&run.id);
    });
    true
}

/// Names of the files a finished notebook left on Kaggle.
async fn remote_files(st: &SharedState, user: &str, slug: &str) -> Vec<String> {
    let Some((cred_user, key)) = kaggle_auth::credentials(st) else { return Vec::new() };
    let mut out = Vec::new();
    let mut page = String::new();
    for _ in 0..20 {
        let req = st
            .http
            .post("https://api.kaggle.com/v1/kernels.KernelsApiService/ListKernelSessionOutput")
            .json(&serde_json::json!({ "userName": user, "kernelSlug": slug, "pageSize": 100, "pageToken": page }))
            .timeout(Duration::from_secs(30));
        let req = if key.starts_with("KGAT_") { req.bearer_auth(&key) } else { req.basic_auth(&cred_user, Some(&key)) };
        let Ok(resp) = req.send().await else { break };
        let v: serde_json::Value = resp.json().await.unwrap_or_default();
        out.extend(v["files"].as_array().into_iter().flatten().filter_map(|f| f["fileName"].as_str().map(str::to_string)));
        page = v["nextPageToken"].as_str().unwrap_or("").to_string();
        if page.is_empty() {
            break;
        }
    }
    out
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
    // Only while it matters: once the run ended, its checks are history.
    if fails > 0 && !run.is_terminal() {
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
        // Failed checks matter only while the run goes on.
        assert!(!line.contains("status checks failed"), "{line}");
        let line = timing_line(&run_with(h.clone(), "running"), 400_000).unwrap();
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

/// Only the small files that say how the run ended, and the log.
async fn fetch_small(st: &SharedState, run: &Run, user: &str, slug: &str, out_dir: &Path) -> anyhow::Result<()> {
    let (cred_user, key) = kaggle_auth::credentials(st).ok_or_else(|| anyhow!("Kaggle credentials are missing"))?;
    let cli = kaggle_auth::kaggle_cli_async(st).await.ok_or_else(|| anyhow!("the Kaggle CLI is not installed"))?;
    let env = cli_env(st, &run.id, &cred_user, &key)?;
    let (kref, path) = (format!("{user}/{slug}"), out_dir.display().to_string());
    let small = r"(^|/)(exit\.json|started|run\.log|resources\.jsonl)$";
    let mut last = String::new();
    for wait in [0, 3, 10] {
        tokio::time::sleep(Duration::from_secs(wait)).await;
        match run_cli(&cli, &["kernels", "output", &kref, "-p", &path, "--file-pattern", small], &env, OUTPUT_TIMEOUT).await {
            Ok(o) if o.ok => return Ok(()),
            Ok(o) => last = last_line(&o.text),
            Err(e) => last = format!("{e:#}"),
        }
    }
    bail!("{last}")
}

async fn fetch_output(st: &SharedState, run: &Run, user: &str, slug: &str, out_dir: &Path) -> anyhow::Result<()> {
    let (cred_user, key) = kaggle_auth::credentials(st).ok_or_else(|| anyhow!("Kaggle credentials are missing"))?;
    let cli = kaggle_auth::kaggle_cli_async(st).await.ok_or_else(|| anyhow!("the Kaggle CLI is not installed"))?;
    let env = cli_env(st, &run.id, &cred_user, &key)?;
    let kref = format!("{user}/{slug}");
    let path = out_dir.display().to_string();
    // Large checkpoints must not hold up the files that say how the run ended.
    if !out_dir.join("lf_out").join("exit.json").is_file() {
        let _ = fetch_small(st, run, user, slug, out_dir).await;
    }
    // Without -o: a file that is complete is not fetched again.
    let out = run_cli(&cli, &["kernels", "output", &kref, "-p", &path], &env, OUTPUT_TIMEOUT).await?;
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
                if let Some(mut text) = full {
                    if !text.ends_with('\n') {
                        text.push('\n');
                    }
                    compute::replace_log(app, st, &run.id, &strip_res_lines(&text));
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
    // One of the two: the notebook's log has the runner's lines in it, and also shows failures that
    // happened before or around the runner.
    let runner_log = runner_log.map(|b| String::from_utf8_lossy(&b).into_owned());
    let kernel_log = kernel_log.filter(|t| !t.trim().is_empty());
    let pick = if has_receipt { runner_log.or(kernel_log) } else { kernel_log.or(runner_log) };
    if let Some(mut text) = pick {
        if !text.ends_with('\n') {
            text.push('\n');
        }
        compute::append_log(app, st, &run.id, "\n[labmoss] ---- Kaggle log ----\n");
        compute::append_log(app, st, &run.id, &text);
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
    for wait in PUSH_AGAIN {
        if !(upload_failed(&out) && dropped(&out.text)) {
            break;
        }
        compute::append_log(app, st, run_id, "[labmoss] the connection to Kaggle dropped during the upload; trying again\n");
        tokio::time::sleep(wait).await;
        // The first try may have arrived after all, so a new dataset is added to instead of made again.
        let there = before.is_some() || matches!(dataset_status(cli, env, dref).await, Ok(StatusRead::Found(_)));
        out = if there {
            run_cli_watched(cli, &version_args, env, up.timeout, Some(&t)).await?
        } else {
            run_cli_watched(cli, &["datasets", "create", "-p", &dir_arg, "-r", up.folders], env, up.timeout, Some(&t)).await?
        };
    }
    if upload_failed(&out) && dropped(&out.text) {
        bail!("The connection to Kaggle dropped several times during the upload, so the run did not start. Check the internet connection and launch it again.");
    }
    if upload_failed(&out) {
        let text = out.text.trim();
        let lower = text.to_lowercase();
        if lower.contains("401") || lower.contains("403") || lower.contains("unauthorized") || lower.contains("forbidden") {
            bail!(
                "Kaggle refused to {} the private dataset {dref} with the stored token. Check that the token in Settings → Kaggle \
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

/// What the runner needs besides the command.
#[derive(Default)]
struct RunnerExtra {
    stop_ref: Option<String>,
    /// The checkpoint inside the attached notebook's output, and its step.
    resume: Option<(String, u64)>,
}

impl RunnerExtra {
    /// Keyword arguments of `lf_run` as a Python dict. JSON strings and numbers are valid Python.
    fn python(&self) -> String {
        let mut o = serde_json::json!({ "limit_s": RUNNER_LIMIT_S });
        if let Some(r) = &self.stop_ref {
            o["stop_ref"] = serde_json::json!(r);
        }
        if let Some((file, step)) = &self.resume {
            o["resume"] = serde_json::json!({ "file": file, "step": step });
        }
        o.to_string()
    }
}

fn stop_slug(run_id: &str) -> String {
    format!("lf-stop-{}", run_id.trim_start_matches("run_").replace('_', "-"))
}

/// The checkpoint a resumed Kaggle run starts from: (notebook, file in its output, step).
fn attached_checkpoint(run: &Run) -> Option<(String, String, u64)> {
    let r = run.handle.get("resume")?;
    Some((r.get("kernel")?.as_str()?.to_string(), r.get("file")?.as_str()?.to_string(), r.get("step")?.as_u64()?))
}

/// Where a Kaggle script gets the project snapshot from.
enum Code<'a> {
    /// Embedded as base64 (small projects).
    Inline(&'a [u8]),
    /// A file of a dataset attached through `dataset_sources` (mounted under /kaggle/input).
    Dataset { file: &'a str },
}

fn build_script(code: Code<'_>, command: &str, run_id: &str, extra: &RunnerExtra) -> String {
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
    let extra_py = extra.python();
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
        lf_run(snap, "/kaggle/working/lf_out", {command_json}, '{run_id}', workdir, **{extra_py})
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
            // Errors quote the address that failed, and download addresses are signed.
            let text = if status.success() { text } else { crate::secrets::hide_queries(&text) };
            // Never the account's key, wherever this text ends up (log, error, the agent's view).
            let text = crate::secrets::mask(&text).into_owned();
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
    fn the_session_id_is_read_from_the_log() {
        let log = "[labmoss] pushing me/lf-run-abc\n[labmoss] Kaggle session 388906142\n[labmoss] run run_x starting: python t.py\n[labmoss] Kaggle session 5\n";
        assert_eq!(session_in_log(log), Some(388906142));
        assert_eq!(session_in_log("[labmoss] pushing me/lf-run-abc\n"), None);
        // As Kaggle's log stream may give it: inside a record, with the newline still on.
        assert_eq!(session_in_log(r#"{"stream_name":"stdout","data":"[labmoss] Kaggle session 388945000\n"}"#), Some(388945000));
        assert_eq!(session_in_log("[labmoss] Kaggle session \n"), None);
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
        let s = build_script(Code::Inline(b"PK"), "python train.py && echo \"ok\"", "run_abc", &RunnerExtra::default());
        assert!(!s.contains("os.environ[\"LF_SNAPSHOT\"]"));
        assert!(s.contains("lf_run(snap, \"/kaggle/working/lf_out\", \"python train.py && echo \\\"ok\\\"\", 'run_abc', workdir, **{\"limit_s\":41700})"));
        let extra = RunnerExtra { stop_ref: Some("me/lf-stop-abc".into()), resume: Some(("lf_out/step_1000.pt".into(), 1000)) };
        let s = build_script(Code::Inline(b"PK"), "python train.py", "run_abc", &extra);
        assert!(s.contains(r#""stop_ref":"me/lf-stop-abc""#) && s.contains(r#""resume":{"file":"lf_out/step_1000.pt","step":1000}"#), "{}", s.lines().rev().take(25).collect::<Vec<_>>().join("\n"));
        assert!(s.contains("_LF_SNAPSHOT_B64 = \"\"\"\nUEs=\n\"\"\""));
        assert!(s.contains("        f.write(_lf_b64.b64decode(_LF_SNAPSHOT_B64))\n    workdir = "));
    }

    #[test]
    fn dataset_script_reads_snapshot_from_input() {
        let s = build_script(Code::Dataset { file: "lf-run-abc.lfsnap" }, "python train.py", "run_abc", &RunnerExtra::default());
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
        assert!(build_script(Code::Inline(&big), "echo hello", "run_abc", &RunnerExtra::default()).len() >= MAX_KERNEL_SOURCE);
        let small = vec![7u8; 100 * 1024];
        assert!(build_script(Code::Inline(&small), "echo hello", "run_abc", &RunnerExtra::default()).len() < EMBED_LIMIT);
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
            let real = build_script(Code::Inline(&bytes), "python train.py --epochs 3", "run_abc123def456", &RunnerExtra::default()).len();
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
            exit_code: None, external_url: None, handle, metrics: Default::default(), note: None, gpu, created_at: at, started_at: None, ended_at: None, facts: None,
        };
        let none = || serde_json::json!({});
        let me = run("me", true, "submitting", 100, none());
        // Another one is always waiting behind the run in question, so that one decides.
        let ahead = |r: Run, now: i64| first_queued(&[r, run("b", true, "queued", 50, none())], &me, now).map(|r| r.id.clone());
        assert_eq!(ahead(run("a", true, "queued", 1, none()), 0).as_deref(), Some("a"));
        assert_eq!(ahead(run("a", true, "submitting", 1, none()), 0).as_deref(), Some("a"));
        // A running GPU run holds a GPU session too.
        assert_eq!(ahead(run("a", true, "running", 1, none()), 0).as_deref(), Some("a"));
        // Later, or on the other kind of machine: not in the way.
        assert_eq!(ahead(run("a", true, "queued", 200, none()), 0), None);
        assert_eq!(ahead(run("a", false, "queued", 1, none()), 0), None);
        // However long a GPU run waits in Kaggle's queue, it keeps its session: a third push would only be refused.
        let pushed = serde_json::json!({"timing": {"pushedAt": 0}});
        let long = LONG_QUEUE.as_millis() as i64;
        assert_eq!(ahead(run("a", true, "queued", 1, pushed.clone()), long * 20).as_deref(), Some("a"));
        // A CPU run stuck in Kaggle's queue stops holding the next CPU run up; a running one never did.
        let cpu = run("me", false, "submitting", 100, none());
        assert!(first_queued(&[run("a", false, "queued", 1, pushed.clone())], &cpu, long - 1).is_some());
        assert!(first_queued(&[run("a", false, "queued", 1, pushed)], &cpu, long).is_none());
        assert!(first_queued(&[run("a", false, "running", 1, none())], &cpu, 0).is_none());
        // Two GPU runs may queue at once, CPU runs go one by one.
        assert!(first_queued(&[run("a", true, "queued", 1, none())], &me, 0).is_none());
        assert!(first_queued(&[run("a", false, "queued", 1, none())], &run("me", false, "submitting", 100, none()), 0).is_some());
        assert!(sessions_full("Kernel push error: Maximum batch GPU session count of 2 reached."));
        assert_eq!(sessions_retry(1), SESSIONS_RETRY);
        assert_eq!(sessions_retry(2), SESSIONS_RETRY * 2);
        assert_eq!(sessions_retry(9), Duration::from_secs(600));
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

#[cfg(test)]
mod connection_tests {
    use super::*;

    #[test]
    fn a_dropped_connection_is_told_from_a_refusal() {
        assert!(dropped("requests.exceptions.ConnectionError: ('Connection aborted.', ConnectionResetError(10054, 'x'))"));
        assert!(dropped("HTTPSConnectionPool(host='api.kaggle.com', port=443): Max retries exceeded with url: /v1"));
        assert!(!dropped("400 Client Error: Bad Request for url") && !dropped("Maximum batch GPU session count of 2 reached."));
    }

    #[test]
    fn the_api_status_is_read_or_left_to_the_cli() {
        let read = |v: serde_json::Value| match parse_api_status(&v) {
            ApiStatus::Known(s, f) => Some((s, f)),
            ApiStatus::Unclear | ApiStatus::Gone => None,
        };
        assert_eq!(read(serde_json::json!({"status": "COMPLETE"})), Some((KState::Complete, None)));
        assert_eq!(read(serde_json::json!({"status": "RUNNING", "failureMessage": ""})), Some((KState::Running, None)));
        assert_eq!(read(serde_json::json!({"status": "ERROR", "failureMessage": "boom"})), Some((KState::Error, Some("boom".into()))));
        // Queued is Kaggle's default status, so it is left out of the answer.
        assert_eq!(read(serde_json::json!({})), Some((KState::Queued, None)));
        assert_eq!(read(serde_json::json!({"failureMessage": ""})), Some((KState::Queued, None)));
        assert_eq!(read(serde_json::json!({"status": "QUEUED"})), Some((KState::Queued, None)));
        assert_eq!(read(serde_json::json!({"status": "MYSTERY"})), None);
        assert_eq!(read(serde_json::json!(null)), None);
        assert_eq!(read(serde_json::json!({"code": 404, "message": "not found"})), None);
    }

    #[test]
    fn a_deleted_notebook_is_ended_after_a_few_answers_not_at_the_first() {
        // One "no such notebook" must not end a run that works; a minute of them must.
        assert!(GONE_AFTER >= 2 && POLL_EVERY * GONE_AFTER <= Duration::from_secs(90));
    }
}
