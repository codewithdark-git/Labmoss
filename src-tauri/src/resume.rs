//! Continuing a stopped training run from the step it reached.
//!
//! Loading a checkpoint is only half of it: a loop that counts from 0 again trains the full
//! number of steps on top. So a resumed run is told the checkpoint AND its step, a script that
//! does not read them is refused before it uses the GPU, and a resumed run whose first logged
//! step is far below the checkpoint raises a warning.
//!
//! The contract with the script (also in the agents' playbook):
//!   LF_RESUME_FROM  the checkpoint file or folder
//!   LF_START_STEP   steps already done; the loop goes from here to the same total
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};

use regex::Regex;
use serde::Serialize;
use tauri::{AppHandle, State};

use crate::compute::{self, MetricPoint, Run};
use crate::db;
use crate::state::SharedState;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Checkpoint {
    pub run_id: String,
    pub path: PathBuf,
    /// Steps done when it was saved.
    pub step: Option<u64>,
    /// It lies in a run's own output folder. Anything else in the project folder may have come from
    /// somewhere else while the run was going, so the user confirms it: loading one can run code.
    pub own: bool,
}

const EXT: &[&str] = &["pt", "pth", "ckpt", "safetensors", "bin", "pkl", "h5", "keras", "npz", "msgpack"];
/// Parts of a checkpoint that cannot be loaded as one.
const NOT_A_CHECKPOINT: &[&str] = &["optimizer", "scheduler", "rng_state", "training_args", "scaler", "tokenizer", "vocab"];
const SKIP_DIRS: &[&str] =
    &[".git", ".venv", "venv", "env", "node_modules", "__pycache__", "data", "datasets", "dataset", "wandb", ".cache", "hf", "remote"];
const MAX_ENTRIES: usize = 20_000;
/// Steps below this are a smoke test, not training worth continuing.
const WORTH_IT: u64 = 10;

static STEP_IN_NAME: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)(?:global_step|step|checkpoint|ckpt|iter(?:ation)?)[-_=]?(\d+)").unwrap());
static STEP_DIR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^(?:global_step|step|checkpoint|ckpt|iter)[-_]?\d+$").unwrap());
static PY_FILE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"[^\s"']+\.py\b"#).unwrap());

struct Found {
    path: PathBuf,
    size: u64,
    modified: i64,
}

fn modified_ms(m: &std::fs::Metadata) -> i64 {
    m.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// Checkpoint files and `checkpoint-1000` folders under `root`, saved in `window` (ms) if given.
fn scan(root: &Path, window: Option<(i64, i64)>) -> Vec<Found> {
    let mut out = Vec::new();
    let mut it = walkdir::WalkDir::new(root).max_depth(5).into_iter().filter_entry(|e| {
        e.depth() == 0 || !e.file_type().is_dir() || !SKIP_DIRS.contains(&e.file_name().to_string_lossy().to_ascii_lowercase().as_str())
    });
    let mut seen = 0;
    while let Some(e) = it.next() {
        seen += 1;
        if seen > MAX_ENTRIES {
            break;
        }
        let Ok(e) = e else { continue };
        let name = e.file_name().to_string_lossy().to_ascii_lowercase();
        let (size, modified) = if e.file_type().is_dir() {
            if e.depth() == 0 || !STEP_DIR.is_match(&name) {
                continue;
            }
            it.skip_current_dir();
            let files: Vec<std::fs::Metadata> =
                walkdir::WalkDir::new(e.path()).into_iter().flatten().filter(|f| f.file_type().is_file()).filter_map(|f| f.metadata().ok()).collect();
            (files.iter().map(|m| m.len()).sum(), files.iter().map(modified_ms).max().unwrap_or(0))
        } else {
            let ext = Path::new(&name).extension().map(|x| x.to_string_lossy().to_string()).unwrap_or_default();
            if !EXT.contains(&ext.as_str()) || NOT_A_CHECKPOINT.iter().any(|n| name.starts_with(n)) {
                continue;
            }
            let Ok(m) = e.metadata() else { continue };
            (m.len(), modified_ms(&m))
        };
        if size > 0 && window.is_none_or(|(a, b)| (a..=b).contains(&modified)) {
            out.push(Found { path: e.into_path(), size, modified });
        }
    }
    out
}

/// The step in a checkpoint's own name or trainer_state.json.
fn named_step(path: &Path) -> Option<u64> {
    let state = path.join("trainer_state.json");
    if let Some(s) = std::fs::read_to_string(state).ok().and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok()) {
        if let Some(n) = s.get("global_step").and_then(|v| v.as_u64()) {
            return Some(n);
        }
    }
    let name = path.file_name()?.to_string_lossy().to_string();
    STEP_IN_NAME.captures_iter(&name).last().and_then(|c| c[1].parse().ok())
}

/// The last step the run had logged when the file was saved.
fn step_at(metrics: &[MetricPoint], saved: i64) -> Option<u64> {
    metrics.iter().filter(|p| p.step.is_finite() && p.step >= 0.0 && p.t <= saved + 1000).map(|p| p.step as u64).max()
}

/// The checkpoint that is furthest along. A file much smaller than its largest sibling is a
/// save that was cut off (or weights without the optimizer), so it is left out.
fn pick(found: Vec<Found>, metrics: Option<&[MetricPoint]>) -> Option<(PathBuf, Option<u64>)> {
    let largest = found.iter().map(|f| f.size).max()?;
    found
        .into_iter()
        .filter(|f| f.size * 2 >= largest)
        .map(|f| {
            let step = named_step(&f.path).or_else(|| step_at(metrics?, f.modified));
            let best = f.path.file_name().is_some_and(|n| n.to_string_lossy().to_ascii_lowercase().contains("best"));
            (step, !best, f.modified, f.path)
        })
        .max_by(|a, b| (a.0, a.1, a.2).cmp(&(b.0, b.1, b.2)))
        .map(|(step, _, _, path)| (path, step))
}

/// The newest usable checkpoint of a run: from its output folder, else one it saved in the
/// project folder while it ran.
pub fn find(st: &SharedState, run: &Run) -> Option<Checkpoint> {
    // Files downloaded from Kaggle carry the download's time, which says nothing about the step.
    let metrics = (run.backend == "local").then(|| compute::read_metrics(st, &run.id));
    let out = crate::hf::outputs_dir(st, run);
    let mut found = scan(&out, None);
    if found.is_empty() && run.backend == "local" {
        let project = db::get_project(st, &run.project_id).ok()?;
        let window = (run.started_at?, run.ended_at.unwrap_or_else(db::now_ms) + 60_000);
        found = scan(Path::new(&project.path), Some(window));
    }
    // The files that did arrive can be older than the last one there.
    if let Some(c) = on_kaggle(run, &out).filter(|_| run.backend == "kaggle") {
        return Some(c);
    }
    match pick(found, metrics.as_deref()) {
        Some((path, step)) => Some(Checkpoint { run_id: run.id.clone(), own: path.starts_with(&out), path, step }),
        // Stopped again before it saved anything: the checkpoint it started from still counts.
        None => of(run)
            .map(|(path, step)| {
                let path = PathBuf::from(path);
                let own = out.parent().is_some_and(|runs| path.starts_with(runs));
                Checkpoint { run_id: run.id.clone(), path, step: Some(step), own }
            })
            .filter(|c| c.path.exists() || run.backend == "kaggle"),
    }
}

/// A checkpoint whose download failed, but which is still among the run's files on Kaggle.
fn on_kaggle(run: &Run, out: &Path) -> Option<Checkpoint> {
    let names = run.handle.get("filesOnKaggle")?.as_array()?;
    let mut best: Option<(u64, PathBuf)> = None;
    for n in names.iter().filter_map(|n| n.as_str()).filter_map(|n| n.strip_prefix("lf_out/")) {
        let p = Path::new(n);
        // A folder like checkpoint-1000 is one checkpoint.
        let folder = p.ancestors().skip(1).find(|a| a.file_name().is_some_and(|x| STEP_DIR.is_match(&x.to_string_lossy())));
        let name = p.file_name()?.to_string_lossy().to_ascii_lowercase();
        let ext = p.extension().map(|x| x.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
        if folder.is_none() && (!EXT.contains(&ext.as_str()) || NOT_A_CHECKPOINT.iter().any(|x| name.starts_with(x))) {
            continue;
        }
        let c = folder.unwrap_or(p);
        if let Some(step) = named_step(c).filter(|s| best.as_ref().is_none_or(|b| *s > b.0)) {
            best = Some((step, out.join(c)));
        }
    }
    best.map(|(step, path)| Checkpoint { run_id: run.id.clone(), path, step: Some(step), own: true })
}

/// Where Kaggle finds the checkpoint again: the notebook that saved it, and the file in its output.
fn kaggle_source(st: &SharedState, c: &Checkpoint) -> Option<(String, String)> {
    // Stopped twice in a row: the file can belong to an earlier run than the one resumed.
    let id = c.path.components().map(|x| x.as_os_str().to_string_lossy().into_owned()).find(|x| x.starts_with("run_")).unwrap_or(c.run_id.clone());
    let owner = compute::get_run(st, &id).ok()?;
    let rel = c.path.strip_prefix(crate::hf::outputs_dir(st, &owner)).ok()?.to_string_lossy().replace('\\', "/");
    let (user, slug) = (owner.handle.get("user")?.as_str()?, owner.handle.get("slug")?.as_str()?);
    Some((format!("{user}/{slug}"), format!("lf_out/{rel}")))
}

/// Whether the project's code (or the command) reads the resume contract.
fn supports(dir: &Path, command: &str) -> bool {
    let reads = |t: &str| t.contains("LF_RESUME_FROM");
    if reads(command) {
        return true;
    }
    walkdir::WalkDir::new(dir)
        .into_iter()
        .filter_entry(|e| !compute::is_data_or_skipped_dir(e))
        .flatten()
        .take(MAX_ENTRIES)
        .filter(|e| e.file_type().is_file() && e.path().extension().is_some_and(|x| x == "py"))
        .filter(|e| e.metadata().is_ok_and(|m| m.len() <= 1_000_000))
        .any(|e| std::fs::read(e.path()).is_ok_and(|b| reads(&String::from_utf8_lossy(&b))))
}

/// What a script has to do, for the agent that will fix it.
pub const HOW: &str = "The script must read LF_RESUME_FROM (checkpoint path) and LF_START_STEP (steps already done), load model, \
optimizer and scheduler from it (torch.load with weights_only=True), and run the loop from that step to the SAME total: `for step in range(start + 1, total + 1)`. \
With the Hugging Face Trainer: `trainer.train(resume_from_checkpoint=os.environ.get(\"LF_RESUME_FROM\"))`.";

/// Check a resume before launch and return what the run's handle records.
pub fn prepare(st: &SharedState, project: &db::Project, from: &str, backend: &str, command: &str, ok: Option<&str>) -> anyhow::Result<serde_json::Value> {
    let run = compute::get_run(st, from).map_err(|_| anyhow::anyhow!("run {from} was not found, so there is nothing to resume"))?;
    if run.project_id != project.id {
        anyhow::bail!("run {from} belongs to another project");
    }
    if !run.is_terminal() {
        anyhow::bail!("run {from} is still running; stop it before resuming from it");
    }
    if backend == "kaggle" && run.backend != "kaggle" {
        anyhow::bail!("the checkpoint of run {from} is on this PC, and it is not sent to Kaggle: resume it with backend local");
    }
    let c = find(st, &run).ok_or_else(|| anyhow::anyhow!("run {from} left no checkpoint, so there is nothing to resume from"))?;
    if !c.own && ok.map(Path::new) != Some(c.path.as_path()) {
        anyhow::bail!("{} is not in the run's own output folder, so the user has to confirm it before it is loaded", c.path.display());
    }
    let Some(step) = c.step else {
        anyhow::bail!("found {} but not the step it was saved at. Save checkpoints with the step in their name, e.g. step_1000.pt", c.path.display());
    };
    if !supports(Path::new(&project.path), command) {
        anyhow::bail!("not started: this script would load the checkpoint but count its steps from 0 again. {HOW}");
    }
    if backend == "kaggle" {
        let (kernel, file) = kaggle_source(st, &c).ok_or_else(|| anyhow::anyhow!("the notebook that saved {} is not known any more", c.path.display()))?;
        return Ok(serde_json::json!({ "from": from, "path": c.path, "step": step, "kernel": kernel, "file": file }));
    }
    if !c.path.exists() {
        anyhow::bail!("the checkpoint of run {from} is on Kaggle, but its download failed: resume it with backend kaggle");
    }
    Ok(serde_json::json!({ "from": from, "path": c.path, "step": step }))
}

/// The file resuming from this run would load, when no run wrote it to its own output folder.
pub fn foreign(st: &SharedState, from: &str) -> Option<PathBuf> {
    compute::get_run(st, from).ok().and_then(|r| find(st, &r)).filter(|c| !c.own).map(|c| c.path)
}

tokio::task_local! {
    /// The file the user confirmed for the tool call that is running. It ends with the call,
    /// whatever the outcome, so it cannot be used by a later launch.
    pub static CONFIRMED: Option<PathBuf>;
}

pub fn confirmed() -> Option<String> {
    CONFIRMED.try_with(|p| p.as_ref().map(|p| p.display().to_string())).ok().flatten()
}

/// Exactly what a launch with `resume_from` would load, for the approval card.
#[tauri::command]
pub async fn resume_source(state: State<'_, SharedState>, id: String) -> Result<Option<Checkpoint>, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || compute::get_run(&st, &id).map(|r| find(&st, &r)).map_err(|e| format!("{e:#}")))
        .await
        .map_err(|e| e.to_string())?
}

/// (checkpoint path, step) recorded for a resumed run.
pub fn of(run: &Run) -> Option<(String, u64)> {
    let r = run.handle.get("resume")?;
    Some((r.get("path")?.as_str()?.to_string(), r.get("step")?.as_u64()?))
}

pub fn script(command: &str) -> Option<String> {
    PY_FILE.find(command).map(|m| m.as_str().replace('\\', "/").trim_start_matches("./").to_ascii_lowercase())
}

/// A launch that would throw away a stopped run's progress, explained for the agent.
pub fn forgotten(st: &SharedState, project_id: &str, command: &str, backend: &str) -> Option<String> {
    let name = script(command)?;
    let runs = compute::list_runs(st, Some(project_id)).ok()?;
    let last = runs.iter().find(|r| r.is_terminal() && script(&r.command).as_deref() == Some(&name))?;
    if last.backend != backend || matches!(last.status.as_str(), "succeeded" | "diverged") {
        return None;
    }
    let c = find(st, last)?;
    let step = c.step.filter(|s| *s >= WORTH_IT)?;
    Some(format!(
        "Not launched: run {} of {name} stopped with a checkpoint at step {step} ({}). To continue it, launch with resume_from \"{}\". {HOW} \
         To train from the beginning on purpose, launch with fresh true.",
        last.id,
        c.path.display(),
        last.id
    ))
}

/// Runs whose first step was already compared.
static CHECKED: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(Default::default);

fn started_over(first: f64, resumed_at: u64) -> bool {
    first < resumed_at as f64 * 0.9 && first + 1.0 < resumed_at as f64
}

/// Called with new metric lines: a resumed run that counts from the start again is reported at
/// its first step, while stopping it still saves the time.
pub fn watch(app: &AppHandle, st: &SharedState, run: &Run, points: &[MetricPoint]) {
    let Some((_, at)) = of(run) else { return };
    let Some(first) = points.iter().map(|p| p.step).find(|s| s.is_finite() && *s > 0.0) else { return };
    if !CHECKED.lock().unwrap_or_else(|e| e.into_inner()).insert(run.id.clone()) || !started_over(first, at) {
        return;
    }
    let message = format!(
        "This run was resumed from step {at}, but its script counts from step {first} again, so it would repeat training that is already done. \
         Stop it, fix the loop, and resume again. {HOW}"
    );
    compute::append_log(app, st, &run.id, &format!("\n[labmoss] warning: {message}\n"));
    if let Some(chat) = &run.chat_id {
        let payload = serde_json::json!({
            "runId": run.id, "backend": run.backend, "title": "Resumed run started over", "message": message,
        });
        let _ = compute::add_notice(app, st, chat, Some(&run.id), "attention", payload, &format!("resume:{}", run.id));
    }
}

/// The checkpoint a stopped run can continue from, for the run page.
#[tauri::command]
pub async fn run_checkpoint(state: State<'_, SharedState>, id: String) -> Result<Option<Checkpoint>, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        let run = compute::get_run(&st, &id).map_err(|e| format!("{e:#}"))?;
        let stopped = matches!(run.backend.as_str(), "local" | "kaggle") && run.is_terminal() && !matches!(run.status.as_str(), "succeeded" | "diverged");
        Ok(if stopped { find(&st, &run).filter(|c| c.step.is_some_and(|s| s > 0)) } else { None })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dir() -> PathBuf {
        let d = std::env::temp_dir().join(format!("lf-resume-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }
    fn put(d: &Path, name: &str, size: usize) {
        let p = d.join(name);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, vec![1u8; size]).unwrap();
    }
    fn point(step: f64, t: i64) -> MetricPoint {
        MetricPoint { step, key: "loss".into(), value: 1.0, t }
    }

    #[tokio::test]
    async fn a_confirmed_file_counts_only_inside_its_call() {
        assert_eq!(confirmed(), None);
        CONFIRMED.scope(Some("x/a.pt".into()), async { assert_eq!(confirmed().as_deref(), Some("x/a.pt")) }).await;
        assert_eq!(confirmed(), None);
    }

    #[test]
    fn a_checkpoint_still_on_kaggle_is_found_by_its_name() {
        let run: Run = serde_json::from_value(serde_json::json!({
            "id": "run_t", "projectId": "p", "backend": "kaggle", "command": "python t.py", "status": "cancelled", "metrics": {}, "gpu": true, "createdAt": 0,
            "handle": {"filesOnKaggle": ["lf_out/run.log", "lf_out/step_500.pt", "lf_out/checkpoint-1000/model.safetensors", "lf_out/checkpoint-1000/optimizer.pt", "other/step_9000.pt"]}
        }))
        .unwrap();
        let c = on_kaggle(&run, Path::new("out")).unwrap();
        assert_eq!((c.path, c.step), (Path::new("out").join("checkpoint-1000"), Some(1000)));
    }

    #[test]
    fn the_furthest_checkpoint_wins() {
        let d = dir();
        put(&d, "step_500.pt", 1000);
        put(&d, "ckpt/step_1000.pt", 1000);
        put(&d, "ckpt/step_1200.pt", 100); // cut off while saving
        put(&d, "optimizer.pt", 5000);
        put(&d, "run.log", 9000);
        let (p, step) = pick(scan(&d, None), None).unwrap();
        assert!(p.ends_with("ckpt/step_1000.pt"), "{}", p.display());
        assert_eq!(step, Some(1000));
        let _ = std::fs::remove_dir_all(d);
    }

    #[test]
    fn trainer_folders_count_as_one_checkpoint() {
        let d = dir();
        for n in [900, 1000] {
            put(&d, &format!("out/checkpoint-{n}/model.safetensors"), 1000);
            put(&d, &format!("out/checkpoint-{n}/optimizer.pt"), 2000);
            std::fs::write(d.join(format!("out/checkpoint-{n}/trainer_state.json")), format!("{{\"global_step\": {n}}}")).unwrap();
        }
        let (p, step) = pick(scan(&d, None), None).unwrap();
        assert!(p.ends_with("out/checkpoint-1000"));
        assert_eq!(step, Some(1000));
        let _ = std::fs::remove_dir_all(d);
    }

    /// "latest.pt" says nothing about its step: the log does.
    #[test]
    fn step_comes_from_the_log_when_the_name_has_none() {
        let d = dir();
        put(&d, "latest.pt", 1000);
        put(&d, "best.pt", 1000);
        let now = db::now_ms();
        let metrics = [point(990.0, now - 9000), point(1000.0, now - 5000), point(1010.0, now + 60_000)];
        let (p, step) = pick(scan(&d, None), Some(&metrics)).unwrap();
        assert!(p.ends_with("latest.pt"));
        assert_eq!(step, Some(1000));
        // Saved outside the run's time: someone else's file.
        assert!(scan(&d, Some((now - 100_000, now - 50_000))).is_empty());
        let _ = std::fs::remove_dir_all(d);
    }

    #[test]
    fn a_script_that_ignores_the_step_is_noticed() {
        let d = dir();
        std::fs::write(d.join("train.py"), "model.load_state_dict(torch.load('latest.pt'))\nfor step in range(2000): pass\n").unwrap();
        assert!(!supports(&d, "python train.py"));
        std::fs::write(d.join("train.py"), "ckpt = os.environ.get('LF_RESUME_FROM')\n").unwrap();
        assert!(supports(&d, "python train.py"));
        assert!(started_over(1.0, 1000) && started_over(10.0, 1000));
        assert!(!started_over(1001.0, 1000) && !started_over(1000.0, 1000) && !started_over(950.0, 1000));
        assert_eq!(script("python .\\Train.py --steps 2000"), script("py train.py"));
        let _ = std::fs::remove_dir_all(d);
    }
}
