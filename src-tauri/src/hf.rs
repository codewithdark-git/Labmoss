//! Hugging Face Hub: account (token in Credential Manager), Hub search for the agent, and
//! pushing a run (run card, metrics, log and outputs/checkpoints; never the code) to a repo.
//!
//! The token lives only in the credential store under "hf.token"; the username in setting
//! "hf.user". Uploads run `huggingface_hub` in the user's Python with HF_TOKEN in the
//! environment (it handles LFS/Xet for large checkpoints), so nothing is uploaded from Kaggle
//! and the token never leaves this PC except to huggingface.co.
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use anyhow::{anyhow, bail, Context};
use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, State};

use crate::commands::CmdResult;
use crate::compute::{self, Run, RunPatch};
use crate::db::{self, Project};
use crate::state::SharedState;
use crate::{proc, secrets, system};

const TOKEN_SECRET: &str = "hf.token";
const USER_SETTING: &str = "hf.user";
const HUB: &str = "https://huggingface.co";
const UPLOAD_TIMEOUT: Duration = Duration::from_secs(4 * 3600);
/// Outputs bigger than this are not pushed automatically (the agent or the user can still push).
pub const AUTO_PUSH_MAX_BYTES: u64 = 20 * 1024 * 1024 * 1024;

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct HfStatus {
    pub configured: bool,
    pub user: Option<String>,
    /// huggingface_hub importable in the configured Python.
    pub lib_installed: bool,
    pub lib_version: Option<String>,
}

pub fn token() -> Option<String> {
    secrets::get(TOKEN_SECRET).filter(|t| !t.trim().is_empty())
}

pub fn user(st: &SharedState) -> Option<String> {
    db::get_setting::<String>(st, USER_SETTING).filter(|u| !u.is_empty())
}

async fn lib_version(st: &SharedState) -> Option<String> {
    let st2 = st.clone();
    let py = tokio::task::spawn_blocking(move || system::python_path(&st2)).await.ok().flatten()?;
    let out = proc::command(&py)
        .args(["-c", "import huggingface_hub as h; print(h.__version__)"])
        .stdin(Stdio::null())
        .output();
    let out = tokio::time::timeout(Duration::from_secs(20), out).await.ok()?.ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).trim().to_string()).filter(|v| !v.is_empty())
}

async fn status(st: &SharedState) -> HfStatus {
    let v = lib_version(st).await;
    HfStatus { configured: token().is_some(), user: user(st), lib_installed: v.is_some(), lib_version: v }
}

#[tauri::command]
pub async fn hf_status(state: State<'_, SharedState>) -> CmdResult<HfStatus> {
    Ok(status(state.inner()).await)
}

/// whoami-v2: the account name for a token, or a readable error.
async fn whoami(st: &SharedState, token: &str) -> anyhow::Result<String> {
    let res = st
        .http
        .get(format!("{HUB}/api/whoami-v2"))
        .bearer_auth(token)
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .context("could not reach huggingface.co")?;
    let code = res.status();
    let body: Value = res.json().await.unwrap_or(Value::Null);
    if code.as_u16() == 401 {
        bail!("Hugging Face rejected this token. Create one at huggingface.co/settings/tokens (role: write).");
    }
    if !code.is_success() {
        bail!("Hugging Face answered {code}");
    }
    body["name"].as_str().map(str::to_string).ok_or_else(|| anyhow!("unexpected answer from whoami-v2"))
}

#[tauri::command]
pub async fn hf_save(state: State<'_, SharedState>, token: String) -> CmdResult<HfStatus> {
    let st = state.inner();
    let token = token.trim().trim_matches('"').to_string();
    if !token.starts_with("hf_") || token.len() < 20 {
        return Err("That does not look like a Hugging Face token (it starts with hf_). Create one at huggingface.co/settings/tokens.".into());
    }
    let name = whoami(st, &token).await.map_err(|e| format!("{e:#}"))?;
    secrets::set(TOKEN_SECRET, &token).map_err(|e| format!("Could not save the token to Windows Credential Manager: {e:#}"))?;
    db::set_setting(st, USER_SETTING, &name).map_err(|e| e.to_string())?;
    Ok(status(st).await)
}

#[tauri::command]
pub async fn hf_clear(state: State<'_, SharedState>) -> CmdResult<HfStatus> {
    let st = state.inner();
    secrets::delete(TOKEN_SECRET);
    db::set_setting(st, USER_SETTING, &Value::Null).map_err(|e| e.to_string())?;
    Ok(status(st).await)
}

/// Repo a project pushes to: its setting, else `<user>/labmoss-<project-slug>`.
pub fn project_repo(st: &SharedState, project: &Project) -> Option<String> {
    if let Some(r) = project.settings.hf_repo.as_deref().map(str::trim).filter(|r| r.contains('/')) {
        return Some(r.to_string());
    }
    let user = user(st)?;
    Some(format!("{user}/labmoss-{}", slugify(&project.name)))
}

/// Projects that pushed to `<user>/labforge-…`, the default name before the rename, go on using
/// that repo: it is written into their settings.
pub fn keep_old_repos(st: &SharedState) {
    for mut p in db::list_projects(st).unwrap_or_default() {
        if p.settings.hf_repo.as_deref().is_some_and(|r| !r.trim().is_empty()) {
            continue;
        }
        let repo = compute::list_runs(st, Some(&p.id)).unwrap_or_default().iter()
            .find_map(|r| r.handle["hf"]["repo"].as_str().filter(|r| r.contains("/labforge-")).map(str::to_string));
        if let Some(r) = repo {
            p.settings.hf_repo = Some(r);
            let _ = db::upsert_project(st, &p);
        }
    }
}

pub fn slugify(s: &str) -> String {
    let mut out = String::new();
    for c in s.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_lowercase());
        } else if !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
    }
    let out = out.trim_matches('-').chars().take(60).collect::<String>();
    if out.is_empty() { "project".into() } else { out }
}

pub fn valid_repo_id(r: &str) -> bool {
    let mut parts = r.split('/');
    let ok = |p: Option<&str>| {
        p.is_some_and(|p| !p.is_empty() && p.len() <= 96 && p.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c)))
    };
    ok(parts.next()) && ok(parts.next()) && parts.next().is_none()
}

/// Where a run's outputs (files the script wrote to $LF_OUT) are on this PC.
pub(crate) fn outputs_dir(st: &SharedState, run: &Run) -> PathBuf {
    let dir = compute::run_dir(st, &run.id);
    match run.backend.as_str() {
        "kaggle" => dir.join("kaggle").join("output").join("lf_out"),
        _ => dir,
    }
}

/// Files Labmoss itself writes into the outputs folder: not pushed as outputs.
const OWN_FILES: &[&str] = &[
    "run.log", "metrics.jsonl", "snapshot.zip", "started", "exit.json", "heartbeat", "cancel.request", "resources.jsonl",
    "live.json", "kaggle", "remote", "hf", "pid", "resources.json",
    // Of a run in its own process: they name folders of this PC.
    "host.json", "output.jsonl", "output.offset", "output.batch", "kill.request", "command.ps1", "command.py", "command.sh", "lf_check.py",
];

fn is_own_file(name: &str) -> bool {
    OWN_FILES.contains(&name.strip_suffix(".tmp").unwrap_or(name))
}

fn human_size(b: u64) -> String {
    match b {
        b if b < 1024 => format!("{b} B"),
        b if b < 1_048_576 => format!("{:.1} KB", b as f64 / 1024.0),
        b if b < 1_073_741_824 => format!("{:.1} MB", b as f64 / 1_048_576.0),
        b => format!("{:.2} GB", b as f64 / 1_073_741_824.0),
    }
}

pub(crate) fn dir_size(p: &Path) -> u64 {
    walkdir::WalkDir::new(p).into_iter().filter_map(|e| e.ok()).filter_map(|e| e.metadata().ok()).filter(|m| m.is_file()).map(|m| m.len()).sum()
}

/// Model card (README.md) of one run folder.
fn run_card(run: &Run, project: &Project) -> String {
    let metrics = if run.metrics.is_empty() {
        "(none)".to_string()
    } else {
        run.metrics.iter().map(|(k, v)| format!("| {k} | {v} |")).collect::<Vec<_>>().join("\n")
    };
    let label = compute::run_label(run).unwrap_or_default();
    let acc = compute::run_accelerator(run).unwrap_or_else(|| if run.gpu { "GPU".into() } else { "CPU".into() });
    let dur = match (run.started_at, run.ended_at) {
        (Some(a), Some(b)) if b > a => format!("{:.1} min", (b - a) as f64 / 60000.0),
        _ => "-".into(),
    };
    let reproduce = format!("Run in the project folder:\n\n```bash\n{}\n```", run.command);
    format!(
        "# {project} · {id}\n\n{label}\n\n| | |\n|---|---|\n| Status | {status} |\n| Backend | {backend} ({acc}) |\n| Command | `{cmd}` |\n| Duration | {dur} |\n| Labmoss | v{ver} |\n\n## Metrics (last values)\n\n| metric | value |\n|---|---|\n{metrics}\n\n## Reproduce\n\n{reproduce}\n\n`metrics.jsonl` has every `::lf::` metric line, `run.log` the full log, and `outputs/` the files the run wrote to `$LF_OUT` (checkpoints).\n",
        project = project.name,
        id = run.id,
        status = run.status,
        backend = run.backend,
        cmd = run.command,
        ver = env!("CARGO_PKG_VERSION"),
    )
}

/// Builds `runs/<id>/` in a staging folder: README.md, run.json, metrics.jsonl, run.log, outputs/ (models and
/// checkpoints). The project's code is never uploaded.
fn stage(st: &SharedState, run: &Run, project: &Project, with_outputs: bool) -> anyhow::Result<PathBuf> {
    let dir = compute::run_dir(st, &run.id);
    let stage = dir.join("hf").join("stage");
    let _ = std::fs::remove_dir_all(&stage);
    std::fs::create_dir_all(&stage)?;
    std::fs::write(stage.join("README.md"), run_card(run, project))?;
    let meta = json!({
        "run_id": run.id, "project": project.name, "backend": run.backend, "command": run.command,
        "status": run.status, "exit_code": run.exit_code, "gpu": run.gpu, "accelerator": compute::run_accelerator(run),
        "label": compute::run_label(run), "metrics": run.metrics, "created_at": run.created_at,
        "started_at": run.started_at, "ended_at": run.ended_at, "labmoss": env!("CARGO_PKG_VERSION"),
    });
    std::fs::write(stage.join("run.json"), serde_json::to_string_pretty(&meta)?)?;
    for (src, dst) in [("metrics.jsonl", "metrics.jsonl"), ("run.log", "run.log")] {
        let p = dir.join(src);
        if p.is_file() {
            std::fs::copy(&p, stage.join(dst)).with_context(|| format!("could not copy {src}"))?;
        }
    }
    if with_outputs {
        let out = outputs_dir(st, run);
        if out.is_dir() {
            let dest = stage.join("outputs");
            for e in std::fs::read_dir(&out)?.flatten() {
                let name = e.file_name().to_string_lossy().to_string();
                if is_own_file(&name) {
                    continue;
                }
                copy_tree(&e.path(), &dest.join(&name))?;
            }
        }
    }
    Ok(stage)
}

pub(crate) fn copy_tree(src: &Path, dst: &Path) -> anyhow::Result<()> {
    if src.is_dir() {
        std::fs::create_dir_all(dst)?;
        for e in std::fs::read_dir(src)?.flatten() {
            copy_tree(&e.path(), &dst.join(e.file_name()))?;
        }
    } else if src.is_file() {
        if let Some(p) = dst.parent() {
            std::fs::create_dir_all(p)?;
        }
        // Hard link first (instant, no extra disk for big checkpoints); copy if that fails.
        if std::fs::hard_link(src, dst).is_err() {
            std::fs::copy(src, dst)?;
        }
    }
    Ok(())
}

const UPLOAD_PY: &str = r#"
import os, sys
from huggingface_hub import HfApi
repo, folder, path_in_repo, private, msg = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4] == "1", sys.argv[5]
api = HfApi()
api.create_repo(repo, repo_type="model", private=private, exist_ok=True)
info = api.upload_folder(repo_id=repo, repo_type="model", folder_path=folder, path_in_repo=path_in_repo, commit_message=msg)
print("LF_HF_COMMIT", getattr(info, "oid", "") or "")
"#;

/// Push one run to the project's repo under `runs/<run_id>/`. Records the result in the run's
/// handle ("hf": {repo, path, url, commit}) and the run log. Returns the folder URL.
pub async fn push_run(app: &AppHandle, st: &SharedState, run_id: &str, with_outputs: bool) -> anyhow::Result<String> {
    let token = token().ok_or_else(|| anyhow!("Connect Hugging Face in Settings → Hugging Face first."))?;
    let run = compute::get_run(st, run_id)?;
    let project = db::get_project(st, &run.project_id)?;
    let repo = project_repo(st, &project).ok_or_else(|| anyhow!("No Hugging Face repo: connect your account or set a repo in Project settings."))?;
    if !valid_repo_id(&repo) {
        bail!("\"{repo}\" is not a valid repo id (use owner/name).");
    }
    if !run.is_terminal() {
        bail!("Run {run_id} is still {}; push it when it has ended.", run.status);
    }
    let st2 = st.clone();
    let py = tokio::task::spawn_blocking(move || system::python_path(&st2))
        .await
        .ok()
        .flatten()
        .ok_or_else(|| anyhow!("Python was not found; Hub uploads use huggingface_hub in your Python."))?;
    let (st3, run3, proj3) = (st.clone(), run.clone(), project.clone());
    // Staging and sizing walk the run folder: both stay off the async runtime.
    let (staged, size) = tokio::task::spawn_blocking(move || {
        stage(&st3, &run3, &proj3, with_outputs).map(|staged| {
            let size = dir_size(&staged);
            (staged, size)
        })
    })
    .await??;
    let path_in_repo = format!("runs/{}", run.id);
    compute::append_log(app, st, &run.id, &format!("[labmoss] pushing to huggingface.co/{repo}/{path_in_repo} ({})\n", human_size(size)));
    let private = db::get_setting::<bool>(st, "hf.private").unwrap_or(true);
    let msg = format!("Labmoss run {} ({})", run.id, compute::run_label(&run).unwrap_or_else(|| run.status.clone()));
    let mut c = proc::command(&py);
    c.args(["-c", UPLOAD_PY, &repo, &staged.display().to_string(), &path_in_repo, if private { "1" } else { "0" }, &msg])
        .env("HF_TOKEN", &token)
        // Bars are off without a terminal unless this is set; they are read for the panel.
        .env_remove("HF_HUB_DISABLE_PROGRESS_BARS")
        .env("TQDM_POSITION", "-1")
        .env("PYTHONIOENCODING", "utf-8")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let t = crate::transfers::Transfer::start("upload", "Run results", "Hugging Face", Some(&run.id), Some(size));
    let child = c.spawn().context("could not start Python")?;
    let (status, stdout, stderr) = tokio::time::timeout(UPLOAD_TIMEOUT, crate::transfers::output(child, Some(&t)))
        .await
        .map_err(|_| anyhow!("the upload did not finish within 4 hours"))?
        .context("the upload program failed")?;
    let _ = std::fs::remove_dir_all(&staged);
    let text = format!("{stdout}{stderr}").replace(&token, "hf_***");
    if status.success() {
        t.finish();
    } else {
        let tail: String = text.lines().rev().take(15).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join("\n");
        compute::append_log(app, st, &run.id, &format!("[labmoss] Hub upload failed:\n{tail}\n"));
        if text.contains("No module named 'huggingface_hub'") {
            bail!("huggingface_hub is not installed in your Python. Install it in Settings → Hugging Face.");
        }
        bail!("Hub upload failed:\n{tail}");
    }
    let commit = text.lines().find_map(|l| l.strip_prefix("LF_HF_COMMIT ")).unwrap_or("").trim().to_string();
    let url = format!("{HUB}/{repo}/tree/main/{path_in_repo}");
    let mut handle = run.handle.clone();
    if !handle.is_object() {
        handle = json!({});
    }
    handle["hf"] = json!({ "repo": repo, "path": path_in_repo, "url": url, "commit": commit, "pushedAt": db::now_ms(), "bytes": size });
    compute::update_run(app, st, &run.id, RunPatch { handle: Some(handle), ..Default::default() })?;
    compute::append_log(app, st, &run.id, &format!("[labmoss] pushed to {url}\n"));
    Ok(url)
}

/// Called when a run ends: pushes it if the project has auto-push on and the run succeeded.
pub fn maybe_auto_push(app: &AppHandle, st: &SharedState, run: &Run) {
    if run.status != "succeeded" || token().is_none() {
        return;
    }
    let Ok(project) = db::get_project(st, &run.project_id) else { return };
    if !project.settings.hf_auto_push {
        return;
    }
    let (app, st, id) = (app.clone(), st.clone(), run.id.clone());
    tauri::async_runtime::spawn(async move {
        // Remote backends download outputs right before they mark the run ended; give them a moment.
        tokio::time::sleep(Duration::from_secs(3)).await;
        let (st2, id2) = (st.clone(), id.clone());
        let big = tokio::task::spawn_blocking(move || {
            compute::get_run(&st2, &id2).map(|r| dir_size(&outputs_dir(&st2, &r)) > AUTO_PUSH_MAX_BYTES).unwrap_or(false)
        })
        .await
        .unwrap_or(false);
        if let Err(e) = push_run(&app, &st, &id, !big).await {
            compute::append_log(&app, &st, &id, &format!("[labmoss] automatic Hub push failed: {e:#}\n"));
        }
    });
}

#[tauri::command]
pub async fn hf_push_run(app: AppHandle, state: State<'_, SharedState>, run_id: String, with_outputs: Option<bool>) -> CmdResult<String> {
    push_run(&app, state.inner(), &run_id, with_outputs.unwrap_or(true)).await.map_err(|e| format!("{e:#}"))
}

// ---------------------------------------------------------------------------
// Hub search for the agent (public API; the token is sent when present so private/gated
// repos of the user show up).
// ---------------------------------------------------------------------------

async fn get_json(st: &SharedState, url: &str) -> anyhow::Result<Value> {
    let mut req = st.http.get(url).timeout(Duration::from_secs(25));
    // The dataset viewer is a second Hugging Face host; private and gated data needs the token there too.
    if url.starts_with("https://huggingface.co/") || url.starts_with("https://datasets-server.huggingface.co/") {
        if let Some(t) = token() {
            req = req.bearer_auth(t);
        }
    }
    let res = req.send().await.context("could not reach Hugging Face")?;
    let code = res.status();
    let text = res.text().await.unwrap_or_default();
    if !code.is_success() {
        bail!("{code}: {}", text.chars().take(300).collect::<String>());
    }
    serde_json::from_str(&text).context("unexpected answer")
}

fn enc(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes()).collect()
}

/// Hub task tags the search recognizes in plain-English queries ("text classification models").
const TASKS: &[&str] = &[
    "text-classification", "token-classification", "question-answering", "text-generation", "text2text-generation",
    "summarization", "translation", "fill-mask", "sentence-similarity", "feature-extraction", "zero-shot-classification",
    "image-classification", "object-detection", "image-segmentation", "image-to-text", "text-to-image",
    "automatic-speech-recognition", "text-to-speech", "audio-classification", "image-text-to-text", "depth-estimation",
    "tabular-classification", "tabular-regression", "time-series-forecasting", "reinforcement-learning",
];

/// Words that carry no search meaning on the Hub (repo-id substring search).
const FILLER: &[&str] = &[
    "a", "an", "the", "for", "of", "on", "in", "with", "and", "or", "to", "small", "tiny", "little", "large", "big",
    "best", "good", "popular", "top", "fast", "model", "models", "dataset", "datasets", "space", "spaces", "pretrained",
    "finetuned", "fine-tuned", "base", "some", "few",
];

/// Split a free-text query into a Hub task tag (if one is named) and the remaining keywords.
fn parse_query(query: &str, task: Option<&str>) -> (Option<String>, Vec<String>) {
    let mut q = format!(" {} ", query.trim().to_lowercase().replace(['_', ','], " "));
    let mut found = task.map(|t| t.trim().to_lowercase().replace(' ', "-")).filter(|t| !t.is_empty());
    for t in TASKS {
        for form in [t.to_string(), t.replace('-', " ")] {
            let pat = format!(" {form} ");
            if q.contains(&pat) {
                q = q.replace(&pat, " ");
                found.get_or_insert_with(|| t.to_string());
            }
        }
    }
    let words = q.split_whitespace().filter(|w| !FILLER.contains(w)).map(str::to_string).collect();
    (found, words)
}

fn list_repos(v: &Value, out: &mut String) {
    for m in v.as_array().cloned().unwrap_or_default() {
        let id = m["id"].as_str().unwrap_or("");
        let dl = m["downloads"].as_i64().unwrap_or(0);
        let likes = m["likes"].as_i64().unwrap_or(0);
        let task = m["pipeline_tag"].as_str().unwrap_or("");
        let gated = m["gated"].as_bool().unwrap_or(false) || m["gated"].is_string();
        out.push_str(&format!(
            "- {id}{}{} · {dl} downloads · {likes} likes{}\n",
            if task.is_empty() { String::new() } else { format!(" [{task}]") },
            if m["private"].as_bool() == Some(true) { " (private)" } else { "" },
            if gated { " · gated" } else { "" }
        ));
    }
}

/// hf_search tool: models | datasets | papers | spaces. For repos the Hub matches the query as a
/// substring of the repo id, so a plain-English query is split into a task filter plus keywords,
/// and when the full keyword string finds nothing each keyword is tried alone.
pub async fn search(st: &SharedState, kind: &str, query: &str, task: Option<&str>, limit: usize) -> anyhow::Result<String> {
    let limit = limit.clamp(1, 20);
    let q = enc(query.trim());
    let mut out = String::new();
    match kind {
        "papers" => {
            let v = get_json(st, &format!("{HUB}/api/papers/search?q={q}")).await?;
            for p in v.as_array().cloned().unwrap_or_default().into_iter().take(limit) {
                let paper = &p["paper"];
                let id = paper["id"].as_str().unwrap_or("");
                let title = paper["title"].as_str().or(p["title"].as_str()).unwrap_or("").replace('\n', " ");
                let up = paper["upvotes"].as_i64().unwrap_or(0);
                let summary: String = paper["summary"].as_str().unwrap_or("").replace('\n', " ").chars().take(220).collect();
                out.push_str(&format!("- arXiv {id} · {title} (▲{up})\n  {summary}\n"));
            }
        }
        "datasets" | "models" | "spaces" => {
            let sort = if kind == "spaces" { "likes" } else { "downloads" };
            let (task, words) = parse_query(query, task);
            let filter = match (&task, kind) {
                (Some(t), "models") => format!("&pipeline_tag={}", enc(t)),
                (Some(t), "datasets") => format!("&filter={}", enc(&format!("task_categories:{t}"))),
                _ => String::new(),
            };
            // Full keyword string first, then each keyword alone (longest first), then the task alone.
            let mut tries: Vec<String> = vec![words.join(" ")];
            let mut single = words.clone();
            single.sort_by_key(|w| std::cmp::Reverse(w.len()));
            if words.len() > 1 {
                tries.extend(single);
            }
            tries.retain(|t| !t.is_empty());
            if !filter.is_empty() {
                tries.push(String::new());
            }
            for (i, t) in tries.iter().enumerate() {
                let search = if t.is_empty() { String::new() } else { format!("&search={}", enc(t)) };
                let v = get_json(st, &format!("{HUB}/api/{kind}?sort={sort}&direction=-1&limit={limit}{search}{filter}")).await?;
                list_repos(&v, &mut out);
                if !out.is_empty() {
                    if i > 0 || task.is_some() {
                        let what = if t.is_empty() { "no keyword".to_string() } else { format!("\"{t}\"") };
                        let tag = task.as_deref().map(|t| format!(", task {t}")).unwrap_or_default();
                        out = format!("Matched {what}{tag} (the Hub searches repo ids, so use short keywords), most downloaded first:\n{out}");
                    }
                    break;
                }
            }
        }
        other => bail!("unknown kind \"{other}\" (use models, datasets, papers or spaces)"),
    }
    if out.is_empty() {
        out = "No results.".into();
    }
    Ok(out)
}

/// Part of inspect_dataset: splits, features and a few rows from the dataset viewer.
pub async fn dataset_info(st: &SharedState, dataset: &str, config: Option<&str>, split: Option<&str>) -> anyhow::Result<String> {
    let d = enc(dataset.trim());
    let base = "https://datasets-server.huggingface.co";
    let splits = get_json(st, &format!("{base}/splits?dataset={d}")).await?;
    let list = splits["splits"].as_array().cloned().unwrap_or_default();
    if list.is_empty() {
        bail!("no splits found (the dataset may be gated, script-based or not supported by the viewer)");
    }
    let mut out = String::from("Splits:\n");
    for s in list.iter().take(30) {
        out.push_str(&format!("- config={} split={}\n", s["config"].as_str().unwrap_or(""), s["split"].as_str().unwrap_or("")));
    }
    let cfg = config.map(str::to_string).or_else(|| list[0]["config"].as_str().map(str::to_string)).unwrap_or_default();
    let sp = split.map(str::to_string).or_else(|| list[0]["split"].as_str().map(str::to_string)).unwrap_or_default();
    if let Ok(size) = get_json(st, &format!("{base}/size?dataset={d}")).await {
        if let Some(n) = size["size"]["dataset"]["num_rows"].as_i64() {
            out.push_str(&format!("Rows (all splits): {n}\n"));
        }
        let per: Vec<String> = size["size"]["splits"]
            .as_array()
            .cloned()
            .unwrap_or_default()
            .iter()
            .take(30)
            .filter_map(|s| Some(format!("{}/{}: {}", s["config"].as_str()?, s["split"].as_str()?, s["num_rows"].as_i64()?)))
            .collect();
        if !per.is_empty() {
            out.push_str(&format!("Rows per split: {}\n", per.join(", ")));
        }
    }
    let rows = get_json(st, &format!("{base}/first-rows?dataset={d}&config={}&split={}", enc(&cfg), enc(&sp))).await?;
    out.push_str(&format!("\nFeatures of {cfg}/{sp}:\n"));
    for f in rows["features"].as_array().cloned().unwrap_or_default().iter().take(40) {
        out.push_str(&format!("- {}: {}\n", f["name"].as_str().unwrap_or(""), compact(&f["type"], 160)));
    }
    out.push_str("\nFirst rows:\n");
    for r in rows["rows"].as_array().cloned().unwrap_or_default().iter().take(3) {
        out.push_str(&format!("{}\n", compact(&r["row"], 700)));
    }
    Ok(out)
}

fn compact(v: &Value, max: usize) -> String {
    let s = v.to_string();
    if s.chars().count() > max { format!("{}…", s.chars().take(max).collect::<String>()) } else { s }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_labmoss_writes_is_not_pushed() {
        for f in ["host.json", "output.jsonl", "command.ps1", "exit.json", "heartbeat.tmp", "run.log"] {
            assert!(is_own_file(f), "{f}");
        }
        assert!(!is_own_file("step_100.pt") && !is_own_file("results.json"));
    }

    #[test]
    fn slug_and_repo_ids() {
        assert_eq!(slugify("My CIFAR Project!"), "my-cifar-project");
        assert_eq!(slugify("***"), "project");
        assert!(valid_repo_id("user/labmoss-x"));
        assert!(!valid_repo_id("user"));
        assert!(!valid_repo_id("a/b/c"));
        assert!(!valid_repo_id("u/has space"));
    }
}

#[cfg(test)]
mod search_tests {
    use super::*;

    #[test]
    fn query_splits_into_task_and_keywords() {
        let (t, w) = parse_query("small text classification models", None);
        assert_eq!(t.as_deref(), Some("text-classification"));
        assert!(w.is_empty());
        let (t, w) = parse_query("distilbert text-classification", None);
        assert_eq!(t.as_deref(), Some("text-classification"));
        assert_eq!(w, vec!["distilbert"]);
        let (t, w) = parse_query("imdb sentiment", Some("Text Classification"));
        assert_eq!(t.as_deref(), Some("text-classification"));
        assert_eq!(w, vec!["imdb", "sentiment"]);
        let (t, w) = parse_query("llama", None);
        assert!(t.is_none());
        assert_eq!(w, vec!["llama"]);
    }
}
