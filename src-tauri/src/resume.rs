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
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use regex::Regex;
use serde::Serialize;
use tauri::{AppHandle, State};

use crate::compute::{self, MetricPoint, Run};
use crate::db;
use crate::run_facts::{self, Expected};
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

/// The same for a run that is continued. Nothing when the command only runs again: then its script loads it.
pub fn foreign_continue(st: &SharedState, from: &str) -> Option<PathBuf> {
    let run = compute::get_run(st, from).ok()?;
    plan(st, &run).ok().filter(|p| p.how == "checkpoint").and_then(|p| p.checkpoint).filter(|c| !c.own).map(|c| c.path)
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

/// What the name of a run says about going on: None when it does not claim that, else the step it names, if any
/// ("Resume S3-S6 from step 32k", "resume from 32,143").
pub fn claimed_step(label: &str) -> Option<Option<f64>> {
    static CLAIM: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)(^|[^a-z])(resum(e|es|ed|ing)([^a-z]|$)|continu(e|es|ed|ing|ation)[ _-]+(of|from|at|run|the[ _-]+run|training|(the[ _-]+)?stopped)([^a-z]|$))").unwrap());
    static NUMBER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\b(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)[ ]?(k|m)?\b").unwrap());
    if !CLAIM.is_match(label) {
        return None;
    }
    let mut bare = None;
    for c in NUMBER.captures_iter(label) {
        let Ok(v) = c[1].replace(',', "").parse::<f64>() else { continue };
        let unit = c.get(2).map(|u| u.as_str().to_ascii_lowercase());
        let v = v * match unit.as_deref() { Some("k") => 1e3, Some("m") => 1e6, _ => 1.0 };
        let before = label[..c.get(0).unwrap().start()].to_ascii_lowercase();
        let mut words = before.split(|c: char| !c.is_ascii_alphanumeric()).filter(|w| !w.is_empty()).rev();
        let (last, second) = (words.next().unwrap_or(""), words.next().unwrap_or(""));
        let step = matches!(last, "step" | "steps" | "iter" | "iteration");
        let aim = |w: &str| matches!(w, "to" | "until" | "till" | "for" | "total" | "max");
        // "to step 50000" is where it should end, "seed 1234" is no step at all.
        if aim(last) || (step && aim(second)) {
            continue;
        }
        if step {
            return Some(Some(v));
        }
        // A bare number is a step only where the name says so: "from 32143", "@ 32143", "32k", not "resume v2 5000".
        let from = |w: &str| matches!(w, "from" | "at");
        let named = unit.is_some() || from(last) || (matches!(last, "ckpt" | "checkpoint") && from(second)) || before.trim_end().ends_with('@');
        if named && v >= 1000.0 && !matches!(last, "seed" | "lr" | "bs" | "batch" | "size" | "epoch" | "epochs" | "warmup" | "tokens" | "len" | "length") {
            bare = bare.or(Some(v));
        }
    }
    Some(bare)
}

/// The step this run was meant to go on from: what Labmoss passed to it, where the run it continues had got to, or
/// what its name claims. Scripts that find their own checkpoint go back to it, so only a start far below counts.
pub fn expected(st: &SharedState, run: &Run) -> Option<Expected> {
    if let Some((_, step)) = of(run) {
        return Some(Expected { step: step as f64, share: 0.9 });
    }
    let real = |step: f64| Some(Expected { step, share: 0.5 }).filter(|_| step >= WORTH_IT as f64);
    if let Some(step) = run.handle.get("continues").and_then(|c| c.get("step")).and_then(|s| s.as_f64()) {
        return real(step);
    }
    let label = compute::run_label(run).unwrap_or_default();
    if label.starts_with("background:") {
        return None;
    }
    let claim = claimed_step(&label).or_else(|| claimed_step(&compute::run_name(&run.command)?).map(|_| None))?;
    match claim {
        Some(step) => real(step),
        None => {
            let name = script(&run.command)?;
            let runs = compute::list_runs(st, Some(&run.project_id)).ok()?;
            let before = runs.iter().find(|r| {
                r.id != run.id && r.created_at <= run.created_at && r.is_terminal() && script(&r.command).as_deref() == Some(&name) && last_step(r).is_some()
            })?;
            real(last_step(before)?)
        }
    }
}

/// The last step a run logged.
pub fn last_step(run: &Run) -> Option<f64> {
    run.facts.as_ref().and_then(|f| f.last_step).or_else(|| run.metrics.get("step").and_then(|v| v.as_f64()))
}

/// Called after new metric lines: a run that was meant to go on but counts from the start again is reported at its
/// first step, while stopping it still saves the time. `before`: what the facts said before these lines.
pub fn watch(app: &AppHandle, st: &SharedState, run: &Run, before: bool) {
    let Some(f) = run.facts.as_ref().filter(|f| f.started_over && !before) else { return };
    let (Some(first), Some(at)) = (f.first_step.map(run_facts::step), f.expected_step.map(run_facts::step)) else { return };
    let message = if of(run).is_some() {
        format!(
            "This run was resumed from step {at}, but its script counts from step {first} again, so it would repeat training that is already done. \
             Stop it, fix the loop, and resume again. {HOW}"
        )
    } else {
        format!(
            "This run was meant to go on from step {at}, but the first step it logged is {first}: it trains from the beginning again. Stop it, unless \
             that is what you want. To go on, continue the stopped run itself with its own command and run name; a new name with old weights starts at step 0."
        )
    };
    compute::append_log(app, st, &run.id, &format!("\n[labmoss] warning: {message}\n"));
    if let Some(chat) = &run.chat_id {
        let payload = serde_json::json!({
            "runId": run.id, "backend": run.backend, "title": format!("This run started again at step {first}"), "message": message,
        });
        let _ = compute::add_notice(app, st, chat, Some(&run.id), "attention", payload, &format!("resume:{}", run.id));
    }
}

/// How an ended run can go on.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ContinueInfo {
    /// "checkpoint": Labmoss passes the file and step. "repeat": the same command again.
    pub how: &'static str,
    pub step: Option<f64>,
    pub checkpoint: Option<Checkpoint>,
    pub note: Option<String>,
}

/// How this run can go on, or why it cannot. Blocking.
pub fn plan(st: &SharedState, run: &Run) -> Result<ContinueInfo, String> {
    let id = &run.id;
    if !run.is_terminal() {
        return Err(format!("run {id} has not ended yet"));
    }
    match run.status.as_str() {
        "succeeded" => return Err(format!("run {id} finished, so there is nothing left to continue")),
        "diverged" => return Err(format!("the loss of run {id} became NaN, so going on from it would not help; fix the cause and start a new run")),
        _ => {}
    }
    if !matches!(run.backend.as_str(), "local" | "kaggle") {
        return Err(format!("a run on {} cannot be continued", run.backend));
    }
    let project = db::get_project(st, &run.project_id).map_err(|e| format!("{e:#}"))?;
    let found = find(st, run).filter(|c| c.step.is_some_and(|s| s > 0));
    if let Some(c) = found.filter(|c| supports(Path::new(&project.path), &run.command) && (run.backend == "kaggle" || c.path.exists())) {
        let at = run_facts::step(c.step.unwrap_or(0) as f64);
        let file = c.path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        return Ok(ContinueInfo { how: "checkpoint", step: c.step.map(|s| s as f64), checkpoint: Some(c), note: Some(format!("Goes on from step {at} with {file}.")) });
    }
    if run.backend == "kaggle" {
        // Each notebook starts with an empty disk, so the script could not find its own checkpoint there.
        return Err(format!("run {id} left no checkpoint that its script can load on Kaggle, where every run starts with an empty disk. {HOW}"));
    }
    let step = last_step(run).filter(|s| *s > 0.0).ok_or_else(|| format!("run {id} logged no step, so there is no progress to continue; launch it again instead"))?;
    Ok(ContinueInfo {
        how: "repeat",
        step: Some(step),
        checkpoint: None,
        note: Some(format!(
            "Runs the same command again. The script has to find its own checkpoint; Labmoss warns you if it starts again at step 0 instead of near step {}.",
            run_facts::step(step)
        )),
    })
}

/// How an ended run can go on; null when it cannot.
#[tauri::command]
pub async fn continue_info(state: State<'_, SharedState>, id: String) -> Result<Option<ContinueInfo>, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || compute::get_run(&st, &id).map(|r| plan(&st, &r).ok()).map_err(|e| format!("{e:#}")))
        .await
        .map_err(|e| e.to_string())?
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

    fn stored(st: &SharedState, id: &str, extra: serde_json::Value) -> Run {
        let mut v = serde_json::json!({
            "id": id, "projectId": "p", "backend": "local", "command": "python train.py run_name=s3", "status": "cancelled",
            "handle": {}, "metrics": {"step": 32143}, "gpu": true, "createdAt": 1, "startedAt": 1, "endedAt": 2
        });
        for (k, x) in extra.as_object().unwrap() {
            v[k] = x.clone();
        }
        let run: Run = serde_json::from_value(v).unwrap();
        compute::insert_run(st, &run).unwrap();
        run
    }
    fn state(d: &Path) -> SharedState {
        let st = crate::llm::tests::test_state();
        st.db.lock().unwrap().execute("INSERT INTO projects(id,name,path) VALUES('p','p',?1)", [d.display().to_string()]).unwrap();
        st
    }

    #[test]
    fn a_name_that_claims_to_go_on() {
        assert_eq!(claimed_step("Resume S3-S6 from s3 checkpoint at step 32k"), Some(Some(32_000.0)));
        assert_eq!(claimed_step("Resume S3-S6 from ckpt 29150"), Some(Some(29_150.0)));
        assert_eq!(claimed_step("resumed at 32,143"), Some(Some(32_143.0)));
        assert_eq!(claimed_step("ladder_G_resume3"), Some(None));
        assert_eq!(claimed_step("ladder_G_resume"), Some(None));
        assert_eq!(claimed_step("Continue training to step 50000, seed 1234"), Some(None));
        assert_eq!(claimed_step("resume @32143"), Some(Some(32_143.0)));
        assert_eq!(claimed_step("resume 32k"), Some(Some(32_000.0)));
        for l in ["resume with 5000 images", "resumed job 48213", "Resume 2026 sweep"] {
            assert_eq!(claimed_step(l), Some(None), "{l}");
        }
        for l in ["lr sweep 3e-4", "Continue the search with lr 1e-3", "continuous actions 5000", "presumed best"] {
            assert_eq!(claimed_step(l), None, "{l}");
        }
    }

    #[test]
    fn what_a_run_was_meant_to_go_on_from() {
        let d = dir();
        let st = state(&d);
        stored(&st, "run_old", serde_json::json!({}));
        let new = |handle, command: &str| Run { handle, created_at: 9, command: command.into(), ..stored(&st, &db::new_id("run"), serde_json::json!({"createdAt": 0, "metrics": {}})) };
        let of = |h: serde_json::Value, c: &str| expected(&st, &new(h, c)).map(|e| (e.step, e.share));
        assert_eq!(of(serde_json::json!({"resume": {"path": "a.pt", "step": 1000}, "continues": {"step": 1200}}), "python train.py"), Some((1000.0, 0.9)));
        assert_eq!(of(serde_json::json!({"continues": {"from": "run_old", "step": 1200, "how": "repeat"}}), "python train.py"), Some((1200.0, 0.5)));
        assert_eq!(of(serde_json::json!({"label": "Resume from step 32k"}), "python train.py"), Some((32_000.0, 0.5)));
        // A new name with old weights, as in the review: the last run of the same script says where it was.
        assert_eq!(of(serde_json::json!({}), "python train.py run_name=s3_resume3 init_from=a.pt"), Some((32_143.0, 0.5)));
        assert_eq!(of(serde_json::json!({"label": "Resume S3"}), "python other.py"), None);
        assert_eq!(of(serde_json::json!({"label": "baseline"}), "python train.py"), None);
        let _ = std::fs::remove_dir_all(d);
    }

    #[test]
    fn a_stopped_run_can_go_on_a_finished_one_cannot() {
        let d = dir();
        std::fs::write(d.join("train.py"), "pass").unwrap();
        let st = state(&d);
        let run = stored(&st, "run_a", serde_json::json!({}));
        let i = plan(&st, &run).unwrap();
        assert_eq!((i.how, i.step), ("repeat", Some(32_143.0)));
        // The run saved a checkpoint, but the script finds its own unless it reads the contract.
        put(&crate::hf::outputs_dir(&st, &run), "step_32000.pt", 1000);
        assert_eq!(plan(&st, &run).unwrap().how, "repeat");
        std::fs::write(d.join("train.py"), "os.environ.get('LF_RESUME_FROM')").unwrap();
        let i = plan(&st, &run).unwrap();
        assert_eq!((i.how, i.step), ("checkpoint", Some(32_000.0)));
        for s in ["running", "succeeded", "diverged"] {
            assert!(plan(&st, &Run { status: s.into(), ..run.clone() }).is_err(), "{s}");
        }
        assert!(plan(&st, &Run { id: "run_b".into(), metrics: Default::default(), ..run.clone() }).is_err());
        assert!(plan(&st, &Run { id: "run_b".into(), backend: "kaggle".into(), ..run }).is_err());
        let _ = std::fs::remove_dir_all(d);
    }

    #[test]
    fn a_script_that_ignores_the_step_is_noticed() {
        let d = dir();
        std::fs::write(d.join("train.py"), "model.load_state_dict(torch.load('latest.pt'))\nfor step in range(2000): pass\n").unwrap();
        assert!(!supports(&d, "python train.py"));
        std::fs::write(d.join("train.py"), "ckpt = os.environ.get('LF_RESUME_FROM')\n").unwrap();
        assert!(supports(&d, "python train.py"));
        assert_eq!(script("python .\\Train.py --steps 2000"), script("py train.py"));
        let _ = std::fs::remove_dir_all(d);
    }
}
