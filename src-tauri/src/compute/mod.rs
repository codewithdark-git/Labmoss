//! Compute hub: run records, log + metric ingestion, snapshots, backend dispatch.
//!
//! Backend modules (local, kaggle, colab) expose the same free functions:
//!   pub async fn launch(app: AppHandle, st: SharedState, run: Run, project: Project) -> anyhow::Result<()>
//!   pub async fn cancel(app: AppHandle, st: SharedState, run: Run) -> anyhow::Result<()>
//!   pub fn watch(app: AppHandle, st: SharedState, run: Run)   // spawn a poll loop (remote) / no-op (local)
//! A backend reports progress only through `update_run` and `append_log`.
//!
//! Run files live in `<data>/runs/<run_id>/`: run.log, metrics.jsonl, snapshot.zip, remote/.
//! Metric lines: `::lf:: {"step":10,"loss":1.2}` (also `::orx::`).
pub mod colab;
pub mod kaggle;
pub mod local;
pub mod quota;
pub mod resources;
pub mod telemetry;

use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{bail, Result};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

use crate::db;
use crate::state::SharedState;

pub const TERMINAL: &[&str] = &["succeeded", "diverged", "failed", "cancelled", "lost"];

/// Colab syncs through Google sign-in, which is turned off for now (mirrors
/// GOOGLE_ENABLED in src/lib/features.ts). The Colab code stays in place.
pub const COLAB_ENABLED: bool = false;

/// Backends that can be launched right now.
pub fn enabled_backends() -> &'static [&'static str] {
    if COLAB_ENABLED { &["local", "kaggle", "colab"] } else { &["local", "kaggle"] }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Run {
    pub id: String,
    pub project_id: String,
    pub chat_id: Option<String>,
    /// "local" | "kaggle" | "colab"
    pub backend: String,
    pub command: String,
    /// submitting | waiting_user | queued | running | succeeded | diverged | failed | cancelled | lost
    pub status: String,
    pub exit_code: Option<i64>,
    pub external_url: Option<String>,
    /// Backend-private state (pid, kernel slug, drive folder id, …)
    pub handle: serde_json::Value,
    /// Latest value per metric key.
    pub metrics: serde_json::Map<String, serde_json::Value>,
    pub note: Option<String>,
    pub gpu: bool,
    pub created_at: i64,
    pub started_at: Option<i64>,
    pub ended_at: Option<i64>,
    /// What its numbers say happened (see run_facts.rs). None: not worked out yet.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub facts: Option<crate::run_facts::RunFacts>,
}

impl Run {
    pub fn is_terminal(&self) -> bool {
        TERMINAL.contains(&self.status.as_str())
    }
}

/// The name the user (or agent) gave a run at launch. The note is not a name: backends write their
/// status there ("Queued on Kaggle").
pub fn run_label(r: &Run) -> Option<String> {
    r.handle
        .get("label")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// The name a command gives its own run (`run_name=ladder_G`, `--name x`), else the last folder of its output path.
pub fn run_name(command: &str) -> Option<String> {
    let set = crate::compare::settings(command);
    let get = |names: &[&str]| {
        names.iter().find_map(|n| set.iter().find(|(k, _)| k.to_lowercase().replace('-', "_") == *n).map(|(_, v)| v.trim().to_string())).filter(|v| !v.is_empty() && v != "on")
    };
    get(&["run_name", "exp_name", "experiment_name", "name", "run_id"]).or_else(|| {
        let dir = get(&["output_dir", "out_dir", "save_dir", "run_dir", "logging_dir", "log_dir", "out"])?;
        dir.trim_end_matches(['/', '\\']).rsplit(['/', '\\']).next().filter(|n| !n.is_empty() && !n.starts_with('.')).map(str::to_string)
    })
}

#[derive(Debug, Default, Clone)]
pub struct RunPatch {
    pub status: Option<String>,
    pub exit_code: Option<i64>,
    pub external_url: Option<String>,
    pub handle: Option<serde_json::Value>,
    pub note: Option<String>,
    pub started_at: Option<i64>,
    pub ended_at: Option<i64>,
}

const RUN_COLS: &str = "id,project_id,chat_id,backend,command,status,exit_code,external_url,handle_json,metrics_json,note,gpu,created_at,started_at,ended_at,facts_json";

fn row_run(r: &rusqlite::Row) -> rusqlite::Result<Run> {
    let handle: Option<String> = r.get(8)?;
    let metrics: Option<String> = r.get(9)?;
    Ok(Run {
        id: r.get(0)?,
        project_id: r.get(1)?,
        chat_id: r.get(2)?,
        backend: r.get(3)?,
        command: r.get(4)?,
        status: r.get(5)?,
        exit_code: r.get(6)?,
        external_url: r.get(7)?,
        handle: handle.and_then(|s| serde_json::from_str(&s).ok()).unwrap_or(serde_json::json!({})),
        metrics: metrics.and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default(),
        note: r.get(10)?,
        gpu: r.get::<_, Option<i64>>(11)?.unwrap_or(1) != 0,
        created_at: r.get::<_, Option<i64>>(12)?.unwrap_or(0),
        started_at: r.get(13)?,
        ended_at: r.get(14)?,
        facts: r.get::<_, Option<String>>(15)?.and_then(|s| serde_json::from_str(&s).ok()),
    })
}

pub fn get_run(st: &SharedState, id: &str) -> Result<Run> {
    let db = st.db.lock().unwrap();
    let r = db
        .query_row(&format!("SELECT {RUN_COLS} FROM runs WHERE id=?1"), [id], row_run)
        .optional()?;
    r.ok_or_else(|| anyhow::anyhow!("run {id} not found"))
}

/// Whether the run is really gone. A database that could not be read does not say that.
pub fn is_deleted(st: &SharedState, id: &str) -> bool {
    get_run(st, id).is_err_and(|e| e.to_string().ends_with("not found"))
}

pub fn list_runs(st: &SharedState, project_id: Option<&str>) -> Result<Vec<Run>> {
    let db = st.db.lock().unwrap();
    let mut v = Vec::new();
    if let Some(p) = project_id {
        let mut stmt = db.prepare(&format!(
            "SELECT {RUN_COLS} FROM runs WHERE project_id=?1 ORDER BY created_at DESC LIMIT 500"
        ))?;
        for r in stmt.query_map([p], row_run)? {
            v.push(r?);
        }
    } else {
        let mut stmt = db.prepare(&format!("SELECT {RUN_COLS} FROM runs ORDER BY created_at DESC LIMIT 500"))?;
        for r in stmt.query_map([], row_run)? {
            v.push(r?);
        }
    }
    Ok(v)
}

/// Every run that has not ended, in all projects (no limit: none may be missed at start or quit).
pub fn list_active_runs(st: &SharedState) -> Result<Vec<Run>> {
    let db = st.db.lock().unwrap();
    let mut stmt = db.prepare(&format!(
        "SELECT {RUN_COLS} FROM runs WHERE status NOT IN ('succeeded','diverged','failed','cancelled','lost') ORDER BY created_at DESC"
    ))?;
    let v = stmt.query_map([], row_run)?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(v)
}

pub(crate) fn insert_run(st: &SharedState, r: &Run) -> Result<()> {
    let db = st.db.lock().unwrap();
    db.execute(
        &format!("INSERT INTO runs({RUN_COLS}) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16)"),
        params![
            r.id, r.project_id, r.chat_id, r.backend, r.command, r.status, r.exit_code, r.external_url,
            r.handle.to_string(), serde_json::Value::Object(r.metrics.clone()).to_string(), r.note,
            r.gpu as i64, r.created_at, r.started_at, r.ended_at,
            r.facts.as_ref().and_then(|f| serde_json::to_string(f).ok())
        ],
    )?;
    Ok(())
}

/// The note of a run that was asked to stop and still saves its files.
pub(crate) const SAVING_NOTE: &str = "Saving before stopping…";

/// Apply a patch, persist, broadcast "run://update". Terminal status is sticky:
/// a run that already ended is never moved back to a live state.
pub fn update_run(app: &AppHandle, st: &SharedState, id: &str, patch: RunPatch) -> Result<Run> {
    // Its status can change between reading and writing (it ended just now): then the patch is judged again.
    for _ in 0..20 {
        if let Some(r) = try_update(app, st, id, patch.clone())? {
            return Ok(r);
        }
    }
    bail!("run {id} kept changing, so it could not be updated")
}

/// The run with the patch in it.
fn patched(mut r: Run, patch: RunPatch) -> Run {
    let was_terminal = r.is_terminal();
    let mut patch = patch;
    // What is said about a run that goes on does not fit one that has ended.
    let goes_on = patch.status.as_deref().is_some_and(|s| !TERMINAL.contains(&s)) || patch.note.as_deref() == Some(SAVING_NOTE);
    if was_terminal && goes_on {
        if patch.note.as_deref() == Some(SAVING_NOTE) {
            // It was asked to stop too late: nothing about it says that it is stopping.
            patch.handle = None;
        }
        patch.note = None;
    }
    if let Some(s) = patch.status {
        // An ended run keeps its result: a stop that arrives after the process finished must not turn
        // "succeeded" into "cancelled". Only "lost" (result unknown) may still be settled.
        if !(was_terminal && (r.status != "lost" || !TERMINAL.contains(&s.as_str()))) {
            if TERMINAL.contains(&s.as_str()) && r.ended_at.is_none() && patch.ended_at.is_none() {
                r.ended_at = Some(db::now_ms());
            }
            if s == "running" && r.started_at.is_none() && patch.started_at.is_none() {
                r.started_at = Some(db::now_ms());
            }
            r.status = s;
        }
    }
    if patch.exit_code.is_some() {
        r.exit_code = patch.exit_code;
    }
    if patch.external_url.is_some() {
        r.external_url = patch.external_url;
    }
    if let Some(h) = patch.handle {
        r.handle = h;
    }
    if patch.note.is_some() {
        r.note = patch.note;
    }
    if patch.started_at.is_some() {
        r.started_at = patch.started_at;
    }
    if patch.ended_at.is_some() {
        r.ended_at = patch.ended_at;
    }
    r
}

/// Write the run's own fields, unless its status is no longer `was`. Returns whether it was written.
fn store_run(db: &rusqlite::Connection, r: &Run, was: &str) -> rusqlite::Result<bool> {
    let n = db.execute(
        "UPDATE runs SET status=?2, exit_code=?3, external_url=?4, handle_json=?5, note=?6, started_at=?7, ended_at=?8 WHERE id=?1 AND status=?9",
        params![r.id, r.status, r.exit_code, r.external_url, r.handle.to_string(), r.note, r.started_at, r.ended_at, was],
    )?;
    Ok(n > 0)
}

/// None when the run's status changed meanwhile and nothing was written.
fn try_update(app: &AppHandle, st: &SharedState, id: &str, patch: RunPatch) -> Result<Option<Run>> {
    let r = get_run(st, id)?;
    let was_terminal = r.is_terminal();
    let was = r.status.clone();
    let mut patch = patch;
    // It ran to its end, but the loss was not a number any more: nothing to be proud of, or to build on.
    if !was_terminal && patch.status.as_deref() == Some("succeeded") && crate::health::ended_broken(&log_tail(st, id, 400_000)) {
        patch.status = Some("diverged".into());
        patch.note = Some("It ran to the end, but the loss became NaN, so its result cannot be used".into());
    }
    let mut r = patched(r, patch);
    // What the whole run looked like, read once more at its end.
    let ended = r.is_terminal() && r.status != was;
    if ended {
        r.facts = Some(crate::run_facts::read(st, &r));
    }
    // A run that just ended and was launched from a chat gets a "terminal" notice,
    // committed in the same transaction as the status so it is never lost or doubled.
    // A run ended only so that it can be deleted tells nobody: the user removed it on purpose.
    let forgetting = r.handle.get("forgetting").and_then(|v| v.as_bool()) == Some(true);
    let notice_payload = if !was_terminal && r.is_terminal() && r.chat_id.is_some() && !forgetting {
        Some(notice_payload(st, &r))
    } else {
        None
    };
    let mut new_notice: Option<String> = None;
    {
        let mut db = st.db.lock().unwrap();
        let tx = db.transaction()?;
        if !store_run(&tx, &r, &was)? {
            return Ok(None);
        }
        if ended {
            tx.execute("UPDATE runs SET facts_json=?2 WHERE id=?1", params![r.id, r.facts.as_ref().and_then(|f| serde_json::to_string(f).ok())])?;
        }
        if let (Some(payload), Some(chat_id)) = (&notice_payload, &r.chat_id) {
            new_notice = db::insert_notice(&tx, chat_id, Some(&r.id), "terminal", payload, &format!("terminal:{}", r.id))?;
        }
        tx.commit()?;
    }
    if ended && !forgetting {
        if let Err(e) = crate::agents::research::auto_record(st, &r) {
            eprintln!("[research] could not record {}: {e:#}", r.id);
        }
    }
    let _ = app.emit("run://update", &r);
    if !was_terminal && r.is_terminal() {
        crate::hf::maybe_auto_push(app, st, &r);
    }
    if let (Some(nid), Some(chat_id)) = (new_notice, &r.chat_id) {
        let _ = app.emit("notice://new", serde_json::json!({ "id": nid, "chatId": chat_id, "runId": r.id, "kind": "terminal" }));
        crate::outbox::kick(app, st);
    }
    Ok(Some(r))
}

/// What a notice tells the agent about a run: facts from the run store only.
pub fn notice_payload(st: &SharedState, r: &Run) -> serde_json::Value {
    let duration_s = match (r.started_at, r.ended_at) {
        (Some(a), Some(b)) if b >= a => Some((b - a) / 1000),
        _ => None,
    };
    let mut payload = serde_json::json!({
        "runId": r.id,
        "backend": r.backend,
        "command": r.command,
        "note": run_label(r),
        "status": r.status,
        "exitCode": r.exit_code,
        "metrics": serde_json::Value::Object(r.metrics.clone()),
        "durationS": duration_s,
        "externalUrl": r.external_url,
        "logTail": log_tail(st, &r.id, 2000),
    });
    if r.facts.as_ref().is_some_and(|f| f.points > 0) {
        payload["facts"] = serde_json::json!(r.facts);
    }
    let facts = crate::run_facts::text(st, r);
    if !facts.is_empty() {
        payload["factsText"] = serde_json::json!(facts);
    }
    // Why it ended ("Stopped because you closed Labmoss"), when that is not just the label.
    if let Some(n) = r.note.as_deref().map(str::trim).filter(|n| !n.is_empty() && Some(*n) != run_label(r).as_deref()) {
        payload["message"] = serde_json::json!(n);
    }
    if let Some(f) = crate::failure::of_run(st, r) {
        payload["failure"] = serde_json::json!(f.facts());
    }
    let samples = resources::read_samples(st, &r.id);
    if !samples.is_empty() {
        if let Ok(v) = serde_json::to_value(resources::summarize(&samples)) {
            payload["resources"] = v;
        }
        if let Some(a) = run_accelerator(r) {
            payload["accelerator"] = serde_json::json!(a);
        }
    }
    payload
}

/// Record a notice for a chat (e.g. Kaggle "attention"/"recovered", background shell done)
/// and wake the outbox. `dedupe_key` makes repeated calls safe. Returns the notice id if new.
pub fn add_notice(
    app: &AppHandle,
    st: &SharedState,
    chat_id: &str,
    run_id: Option<&str>,
    kind: &str,
    payload: serde_json::Value,
    dedupe_key: &str,
) -> Result<Option<String>> {
    let id = {
        let db = st.db.lock().unwrap();
        db::insert_notice(&db, chat_id, run_id, kind, &payload, dedupe_key)?
    };
    if let Some(nid) = &id {
        let _ = app.emit("notice://new", serde_json::json!({ "id": nid, "chatId": chat_id, "runId": run_id, "kind": kind }));
        crate::outbox::kick(app, st);
    }
    Ok(id)
}

// ---------- logs + metrics ----------

/// Starts the app's own lines in a run log; logs from before the rename have the old one.
pub const LOG_TAGS: [&str; 2] = ["[labmoss]", "[labforge]"];

pub fn is_own_line(line: &str) -> bool {
    LOG_TAGS.iter().any(|t| line.starts_with(t))
}

/// Run ids are generated by `db::new_id("run")`; anything else never reaches the filesystem.
pub fn valid_run_id(id: &str) -> bool {
    id.starts_with("run_") && id.len() <= 40 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

pub fn run_dir(st: &SharedState, id: &str) -> PathBuf {
    let safe = if valid_run_id(id) { id } else { "run_invalid" };
    let d = st.run_dir(safe);
    let _ = std::fs::create_dir_all(&d);
    d
}

pub fn log_path(st: &SharedState, id: &str) -> PathBuf {
    run_dir(st, id).join("run.log")
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MetricPoint {
    /// NaN when the line had no step; JSON stores that as null, read back as NaN.
    #[serde(deserialize_with = "nan_if_null")]
    pub step: f64,
    pub key: String,
    #[serde(deserialize_with = "nan_if_null")]
    pub value: f64,
    pub t: i64,
}

fn nan_if_null<'de, D: serde::Deserializer<'de>>(d: D) -> std::result::Result<f64, D::Error> {
    Ok(Option::<f64>::deserialize(d)?.unwrap_or(f64::NAN))
}

/// Stand-ins for the numbers JSON does not have, far above anything a script measures.
const NAN_MARK: &str = "1e300";
const INF_MARK: &str = "2e300";

/// A number read from a line prepared by `marked_json`.
fn unmark(v: f64) -> f64 {
    match v.abs() {
        a if a > 1.5e300 => f64::INFINITY.copysign(v),
        a if a > 0.9e300 => f64::NAN,
        _ => v,
    }
}

fn bare_words() -> &'static regex::Regex {
    static BARE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| regex::Regex::new(r"([:\[,]\s*)(-?)(Infinity|NaN)\b").unwrap());
    &BARE
}

/// `plain_json`, but `NaN` and `Infinity` stay known as such: `null` means that nothing was measured.
fn marked_json(s: &str) -> std::borrow::Cow<'_, str> {
    if !s.contains("NaN") && !s.contains("Infinity") {
        return s.into();
    }
    bare_words().replace_all(s, |c: &regex::Captures| format!("{}{}{}", &c[1], &c[2], if &c[3] == "NaN" { NAN_MARK } else { INF_MARK }))
}

/// Python writes `NaN` and `Infinity` into JSON, which JSON does not have: they become `null`, so
/// the other numbers on the line are kept.
pub fn plain_json(s: &str) -> std::borrow::Cow<'_, str> {
    if s.contains("NaN") || s.contains("Infinity") {
        bare_words().replace_all(s, "${1}null")
    } else {
        s.into()
    }
}

/// Parse one log line for a `::lf::`/`::orx::` JSON payload. A value that is NaN or infinite is kept as such.
pub fn parse_metric_line(line: &str) -> Option<(Option<f64>, Vec<(String, f64)>)> {
    let idx = line.find("::lf::").map(|i| i + 6).or_else(|| line.find("::orx::").map(|i| i + 7))?;
    let v: serde_json::Value = serde_json::from_str(&marked_json(line[idx..].trim())).ok()?;
    let obj = v.as_object()?;
    let step = obj.get("step").and_then(|s| s.as_f64()).map(unmark).filter(|s| s.is_finite());
    let mut out = Vec::new();
    // Upstream form: {"step","of","t","m":{...}}; flat form: {"step":1,"loss":2}
    let src = obj.get("m").and_then(|m| m.as_object()).unwrap_or(obj);
    for (k, val) in src {
        if matches!(k.as_str(), "step" | "of" | "t" | "m") {
            continue;
        }
        if let Some(f) = val.as_f64().map(unmark) {
            // "best": Infinity is where a record starts, not something that was measured.
            if !f.is_infinite() || !crate::health::is_record(&k.to_lowercase()) {
                out.push((k.clone(), f));
            }
        }
    }
    Some((step, out))
}

/// Puts a full log that was downloaded at the end in the place of what was shown live, so no line and no
/// metric is there twice. Labmoss's own lines are kept.
pub fn replace_log(app: &AppHandle, st: &SharedState, run_id: &str, full: &str) {
    let old = std::fs::read(log_path(st, run_id)).map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default();
    let seen = read_metrics(st, run_id);
    // The runner on Kaggle prints such lines too, and those are in the full log already.
    let there: std::collections::HashSet<&str> = full.lines().collect();
    let mut own: String = old.lines().filter(|l| is_own_line(l) && !there.contains(l)).map(|l| format!("{l}\n")).collect();
    own.push('\n');
    if std::fs::write(log_path(st, run_id), own).is_err() {
        return;
    }
    let _ = std::fs::remove_file(run_dir(st, run_id).join("metrics.jsonl"));
    forget_metrics(run_id);
    let _ = app.emit("run://log", serde_json::json!({ "runId": run_id, "replaced": true }));
    append_log(app, st, run_id, full);
    // The points keep the time they were first seen at.
    let mut points = read_metrics(st, run_id);
    keep_times(&mut points, &seen);
    let text: String = points.iter().map(|p| serde_json::to_string(p).unwrap_or_default() + "\n").collect();
    if !points.is_empty() && std::fs::write(run_dir(st, run_id).join("metrics.jsonl"), text).is_ok() {
        forget_metrics(run_id);
        if let Ok(mut r) = get_run(st, run_id) {
            let facts = crate::run_facts::read(st, &r);
            crate::run_facts::store(st, run_id, &facts);
            r.facts = Some(facts);
            let _ = app.emit("run://update", &r);
        }
    }
}

fn keep_times(points: &mut [MetricPoint], seen: &[MetricPoint]) {
    let id = |p: &MetricPoint| (p.step.to_bits(), p.key.clone(), p.value.to_bits());
    let mut times: std::collections::HashMap<_, std::collections::VecDeque<i64>> = Default::default();
    for p in seen {
        times.entry(id(p)).or_default().push_back(p.t);
    }
    for p in points {
        if let Some(t) = times.get_mut(&id(p)).and_then(|q| q.pop_front()) {
            p.t = t;
        }
    }
}

/// Append raw text to the run log, ingesting any metric lines. Use for local
/// streaming and for remote logs fetched incrementally (pass only new bytes).
pub fn append_log(app: &AppHandle, st: &SharedState, run_id: &str, text: &str) {
    append_log_timed(app, st, run_id, &[(db::now_ms(), text.to_string())]);
}

/// `append_log` for output that was printed at the given times (ms), which may be long ago: a run on this
/// PC goes on while Labmoss is closed.
pub fn append_log_timed(app: &AppHandle, st: &SharedState, run_id: &str, chunks: &[(i64, String)]) {
    let chunks: Vec<(i64, std::borrow::Cow<str>)> = chunks.iter().filter(|c| !c.1.is_empty()).map(|(t, s)| (*t, crate::secrets::mask(s))).collect();
    if chunks.is_empty() {
        return;
    }
    let text: String = chunks.iter().map(|c| c.1.as_ref()).collect();
    let text = text.as_str();
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(log_path(st, run_id)) {
        let _ = f.write_all(text.as_bytes());
    }
    let mut points = Vec::new();
    for (t, chunk) in &chunks {
        for (step, kv) in chunk.lines().filter_map(parse_metric_line) {
            let s = step.unwrap_or(f64::NAN);
            points.extend(kv.into_iter().map(|(k, v)| MetricPoint { step: s, key: k, value: v, t: *t }));
        }
    }
    let broken = crate::health::broken_line(text).is_some();
    if points.is_empty() {
        if broken {
            crate::health::watch(app, st, run_id, true);
        }
        let _ = app.emit("run://log", serde_json::json!({ "runId": run_id }));
        return;
    }
    let mpath = run_dir(st, run_id).join("metrics.jsonl");
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&mpath) {
        for p in &points {
            let _ = writeln!(f, "{}", serde_json::to_string(p).unwrap_or_default());
        }
    }
    if let Ok(mut r) = get_run(st, run_id) {
        for p in &points {
            // The last real value stays; the facts say that invalid ones came after it.
            if p.value.is_finite() {
                r.metrics.insert(p.key.clone(), serde_json::json!(p.value));
            }
            if p.step.is_finite() {
                r.metrics.insert("step".into(), serde_json::json!(p.step));
            }
        }
        let over = r.facts.as_ref().is_some_and(|f| f.started_over);
        // Lines that arrive after the end (a downloaded log) change the final verdict.
        let facts = if r.is_terminal() { crate::run_facts::read(st, &r) } else { crate::run_facts::add(st, &r, &points) };
        {
            let db = st.db.lock().unwrap();
            let _ = db.execute(
                "UPDATE runs SET metrics_json=?2, facts_json=?3 WHERE id=?1",
                params![run_id, serde_json::Value::Object(r.metrics.clone()).to_string(), serde_json::to_string(&facts).ok()],
            );
        }
        r.facts = Some(facts);
        let _ = app.emit("run://update", &r);
        crate::resume::watch(app, st, &r, over);
        crate::health::watch(app, st, run_id, broken);
    }
    let _ = app.emit("run://log", serde_json::json!({ "runId": run_id }));
}

/// Parsed metrics per run: (bytes of metrics.jsonl already parsed, points). A poll parses only
/// the lines added since. Few runs are open at once, so the cache is kept small.
static METRICS_CACHE: std::sync::Mutex<Vec<(String, u64, Vec<MetricPoint>)>> = std::sync::Mutex::new(Vec::new());
const METRICS_CACHE_RUNS: usize = 8;

/// Parse the complete lines of `bytes`. Returns the points and how many bytes were used
/// (a last line without its newline is left for the next read).
fn parse_metrics_tail(bytes: &[u8]) -> (Vec<MetricPoint>, usize) {
    let used = bytes.iter().rposition(|b| *b == b'\n').map(|i| i + 1).unwrap_or(0);
    let points = String::from_utf8_lossy(&bytes[..used]).lines().filter_map(|l| serde_json::from_str(l).ok()).collect();
    (points, used)
}

/// Every metric point of a run. Blocking file I/O: call it off the async runtime.
pub fn read_metrics(st: &SharedState, run_id: &str) -> Vec<MetricPoint> {
    use std::io::{Read, Seek, SeekFrom};
    let p = run_dir(st, run_id).join("metrics.jsonl");
    let Ok(mut f) = std::fs::File::open(&p) else {
        forget_metrics(run_id);
        return Vec::new();
    };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    let mut cache = METRICS_CACHE.lock().unwrap();
    let pos = cache.iter().position(|(id, _, _)| id == run_id);
    let (mut done, mut points) = match pos.map(|i| cache.remove(i)) {
        // A shorter file was rewritten: start over.
        Some((_, done, points)) if done <= len => (done, points),
        _ => (0, Vec::new()),
    };
    if len > done && f.seek(SeekFrom::Start(done)).is_ok() {
        let mut buf = Vec::new();
        if f.take(len - done).read_to_end(&mut buf).is_ok() {
            let (more, used) = parse_metrics_tail(&buf);
            points.extend(more);
            done += used as u64;
        }
    }
    let out = points.clone();
    cache.push((run_id.to_string(), done, points));
    if cache.len() > METRICS_CACHE_RUNS {
        cache.remove(0);
    }
    out
}

/// Drop a run's cached metrics (run deleted or file gone).
pub fn forget_metrics(run_id: &str) {
    METRICS_CACHE.lock().unwrap().retain(|(id, _, _)| id != run_id);
    crate::run_facts::forget(run_id);
}

/// Read log bytes from `offset`; returns (text, new_offset, total_size).
pub fn read_log(st: &SharedState, run_id: &str, offset: u64, max: u64) -> (String, u64, u64) {
    use std::io::{Read, Seek, SeekFrom};
    let p = log_path(st, run_id);
    let Ok(mut f) = std::fs::File::open(&p) else { return (String::new(), 0, 0) };
    let size = f.metadata().map(|m| m.len()).unwrap_or(0);
    let start = offset.min(size);
    let _ = f.seek(SeekFrom::Start(start));
    let mut buf = Vec::new();
    let _ = f.take(max).read_to_end(&mut buf);
    let end = start + buf.len() as u64;
    (String::from_utf8_lossy(&buf).into_owned(), end, size)
}

pub fn log_tail(st: &SharedState, run_id: &str, max: u64) -> String {
    let size = std::fs::metadata(log_path(st, run_id)).map(|m| m.len()).unwrap_or(0);
    read_log(st, run_id, size.saturating_sub(max), max).0
}

// ---------- snapshots ----------

pub(crate) const SKIP_DIRS: &[&str] = &[
    ".git", "node_modules", ".venv", "venv", "env", "__pycache__", ".mypy_cache", ".pytest_cache",
    ".ipynb_checkpoints", ".labmoss", ".labforge", "wandb", ".idea", ".vscode", "target",
];
const MAX_FILE: u64 = 50 * 1024 * 1024;
const MAX_TOTAL: u64 = 400 * 1024 * 1024;

/// The code sent to Kaggle for a run (`kaggle/snapshot.zip`, kept while it is needed to move the run), or the
/// copy that AutoResearch runs on this PC made before 0.6.1.
pub fn snapshot_path(st: &SharedState, id: &str) -> Option<PathBuf> {
    let dir = run_dir(st, id);
    [dir.join("snapshot.zip"), dir.join("kaggle").join("snapshot.zip")].into_iter().find(|p| p.is_file())
}

/// Files that hold keys or passwords. They never leave this PC with the code: a notebook or dataset that
/// is made public later would publish them.
pub fn is_secret_file(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    let example = [".example", ".sample", ".template"].iter().any(|e| n.ends_with(e) || n.starts_with(&e[1..]) || n.contains(&format!("{e}.")));
    let stem_ext = n.rsplit_once('.').map(|(a, b)| (a.to_string(), b.to_string()));
    n == ".env"
        || n == ".envrc"
        || (n.starts_with(".env.") && !example)
        // docker-compose style: prod.env, app.env
        || (n.ends_with(".env") && !example)
        || stem_ext.as_ref().is_some_and(|(a, b)| a == "secrets" && ["toml", "json", "yaml", "yml", "ini", "env"].contains(&b.as_str()))
        || ["token.json", "token.pickle"].contains(&n.as_str())
        || ((n.starts_with("service_account") || n.starts_with("service-account")) && n.ends_with(".json"))
        || [".netrc", "_netrc", ".git-credentials", ".pypirc", "kaggle.json", "credentials.json", "client_secret.json", "id_rsa", "id_ed25519", "id_ecdsa", "id_dsa"].contains(&n.as_str())
        || n.starts_with("client_secret_")
        || [".pem", ".key", ".p12", ".pfx", ".keystore", ".jks"].iter().any(|e| n.ends_with(e))
}

/// Zip the project folder (code snapshot) into `dest`. Returns (files, bytes).
pub fn make_snapshot(project_dir: &Path, dest: &Path) -> Result<(usize, u64)> {
    make_snapshot_noting(project_dir, dest).map(|(n, total, _)| (n, total))
}

/// The same, and the files that were left out for their size.
pub fn make_snapshot_noting(project_dir: &Path, dest: &Path) -> Result<(usize, u64, Vec<String>)> {
    use zip::write::SimpleFileOptions;
    let mut left_out = Vec::new();
    if !project_dir.is_dir() {
        bail!("project folder {} does not exist", project_dir.display());
    }
    if let Some(p) = dest.parent() {
        std::fs::create_dir_all(p)?;
    }
    let file = std::fs::File::create(dest)?;
    let mut zw = zip::ZipWriter::new(file);
    let opts = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
    let (mut n, mut total) = (0usize, 0u64);
    let walker = walkdir::WalkDir::new(project_dir).into_iter().filter_entry(|e| {
        !(e.file_type().is_dir() && SKIP_DIRS.contains(&e.file_name().to_string_lossy().as_ref()))
    });
    for entry in walker.flatten() {
        if !entry.file_type().is_file() {
            continue;
        }
        if is_secret_file(&entry.file_name().to_string_lossy()) {
            let rel = entry.path().strip_prefix(project_dir).unwrap_or(entry.path()).to_string_lossy().replace('\\', "/");
            left_out.push(format!("{rel} (a secrets file)"));
            continue;
        }
        let len = entry.metadata().map(|m| m.len()).unwrap_or(0);
        if len > MAX_FILE {
            let rel = entry.path().strip_prefix(project_dir).unwrap_or(entry.path()).to_string_lossy().replace('\\', "/");
            left_out.push(format!("{rel} ({} MB)", len / 1024 / 1024));
            continue;
        }
        total += len;
        if total > MAX_TOTAL {
            let top = entry.path().strip_prefix(project_dir).ok().and_then(|p| p.components().next()).map(|c| c.as_os_str().to_string_lossy().into_owned()).unwrap_or_default();
            bail!(
                "the project's files are more than {} MB together (reached in \"{top}\"); move data and checkpoints out of the project folder",
                MAX_TOTAL / 1024 / 1024
            );
        }
        let rel = entry.path().strip_prefix(project_dir)?.to_string_lossy().replace('\\', "/");
        zw.start_file(rel, opts)?;
        let mut f = std::fs::File::open(entry.path())?;
        std::io::copy(&mut f, &mut zw)?;
        n += 1;
    }
    zw.finish()?;
    Ok((n, total, left_out))
}

/// Folders that hold data or outputs, never code.
pub(crate) const DATA_DIRS: &[&str] = &[
    "data", "datasets", "dataset", "runs", "outputs", "output", "checkpoints", "ckpt", "logs", "lightning_logs",
    "mlruns", "artifacts", "results", "cache", ".cache", "models", "weights",
];
/// A folder below the walk's root that never holds code (tools, environments, data, outputs).
pub(crate) fn is_data_or_skipped_dir(e: &walkdir::DirEntry) -> bool {
    if e.depth() == 0 || !e.file_type().is_dir() {
        return false;
    }
    let name = e.file_name().to_string_lossy().to_ascii_lowercase();
    SKIP_DIRS.contains(&name.as_str()) || DATA_DIRS.contains(&name.as_str())
}
pub(crate) const CODE_MAX_FILE: u64 = 2 * 1024 * 1024;
pub(crate) const CODE_MAX_TOTAL: u64 = 50 * 1024 * 1024;
pub(crate) const CODE_MAX_ENTRIES: usize = 50_000;

/// The shared remote runner (Kaggle, Colab). See assets/lf_runner.py.
pub const RUNNER_PY: &str = include_str!("../../assets/lf_runner.py");

// ---------- launch / cancel / refresh ----------

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchInput {
    pub project_id: String,
    pub backend: Option<String>,
    pub command: Option<String>,
    pub chat_id: Option<String>,
    pub gpu: Option<bool>,
    /// Kaggle accelerator id (e.g. "NvidiaTeslaT4"); None = project default, then T4.
    #[serde(default)]
    pub accelerator: Option<String>,
    pub note: Option<String>,
    /// Local runs: "cmd" | "powershell"; None = picked from the command's syntax.
    #[serde(default)]
    pub shell: Option<String>,
    /// Datasets the run uses ("kaggle:owner/name", "competition:name", "hf:owner/name").
    /// Kaggle runs get them attached.
    #[serde(default)]
    pub datasets: Vec<String>,
    /// Continue this stopped run from its last checkpoint and step (see resume.rs).
    #[serde(default)]
    pub resume_from: Option<String>,
    /// The checkpoint the user confirmed, when it lies outside the run's own output folder.
    #[serde(default)]
    pub resume_ok: Option<String>,
    /// Go on with this ended run: its own command, place and data again, whatever the other fields say.
    #[serde(default)]
    pub continue_from: Option<String>,
    /// The run goes on from one the agent started without asking: it does not get the account tokens either.
    /// Never set from the UI.
    #[serde(skip)]
    pub no_tokens: bool,
    /// Return as soon as the run is listed; packing and sending go on by themselves (the New run dialog).
    #[serde(skip)]
    pub background: bool,
    /// The run this one replaces: it uses the code that one started from, not the folder as it is now.
    #[serde(skip)]
    pub moved_from: Option<String>,
}

/// A path of this PC in a command (`C:\\data`, `\\\\server\\share`), which a Kaggle machine does not have.
pub fn pc_path(command: &str) -> Option<String> {
    static PC: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r#"(?:^|[\s"'=,(\[])((?:[A-Za-z]:[\\/]|\\\\\w)[^\s"']*)"#).unwrap());
    PC.captures(command).map(|c| c[1].to_string())
}

/// Why a command cannot run on this backend as it is written.
pub fn wrong_place(command: &str, backend: &str) -> Option<String> {
    let p = pc_path(command).filter(|_| backend == "kaggle")?;
    Some(format!(
        "The command uses {p}, a path on this PC that Kaggle does not have. Use a path relative to the project folder, and attach data as a dataset (it is then under /kaggle/input)."
    ))
}

/// Kaggle accelerator ids Labmoss offers (mirrors KAGGLE_ACCELERATORS in src/lib/api.ts).
/// "NvidiaTeslaT4" is 2 x T4, Kaggle's default GPU. P100 is retired on Kaggle.
pub const KAGGLE_ACCELERATORS: &[&str] = &["NvidiaTeslaT4", "NvidiaL4", "NvidiaL4X1"];
pub const DEFAULT_KAGGLE_ACCELERATOR: &str = "NvidiaTeslaT4";

/// Canonical accelerator id for `id` (case-insensitive), or an error listing the allowed ids.
pub fn validate_accelerator(id: &str) -> std::result::Result<String, String> {
    let t = id.trim();
    KAGGLE_ACCELERATORS
        .iter()
        .find(|a| a.eq_ignore_ascii_case(t))
        .map(|a| a.to_string())
        .ok_or_else(|| {
            format!("unknown Kaggle accelerator '{t}' (use one of: {})", KAGGLE_ACCELERATORS.join(", "))
        })
}

/// Whether a launch requests a GPU: the input's `gpu`, else (Kaggle) an explicit
/// accelerator or the project's `kaggle_gpu` setting, else (local) true.
pub fn effective_gpu(input: &LaunchInput, project: &db::Project, backend: &str) -> bool {
    match input.gpu {
        Some(g) => g,
        None if backend == "kaggle" => {
            input.accelerator.as_deref().map(|a| !a.trim().is_empty()).unwrap_or(false) || project.settings.kaggle_gpu
        }
        None => true,
    }
}

/// The accelerator a Kaggle GPU run uses: input.accelerator, else the project's
/// kaggle_accelerator, else "NvidiaTeslaT4". Ok(None) when the launch is not a Kaggle
/// GPU run. Unknown ids are an error that lists the allowed ids.
pub fn effective_accelerator(input: &LaunchInput, project: &db::Project) -> std::result::Result<Option<String>, String> {
    let backend = input.backend.clone().unwrap_or_else(|| project.default_backend.clone());
    if backend != "kaggle" || !effective_gpu(input, project, &backend) {
        return Ok(None);
    }
    let pick = |v: &Option<String>| v.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    if let Some(a) = pick(&input.accelerator) {
        return validate_accelerator(&a).map(Some);
    }
    if let Some(a) = pick(&project.settings.kaggle_accelerator) {
        return validate_accelerator(&a)
            .map(Some)
            .map_err(|e| format!("{e}; fix the accelerator in the project settings"));
    }
    Ok(Some(DEFAULT_KAGGLE_ACCELERATOR.to_string()))
}

/// The accelerator recorded for a run (`handle.accelerator`), if any.
pub fn run_accelerator(r: &Run) -> Option<String> {
    r.handle.get("accelerator").and_then(|v| v.as_str()).map(str::to_string).filter(|s| !s.is_empty())
}

/// What launching `run` again to continue it takes, and what the new run's handle says about it.
pub fn continue_input(st: &SharedState, input: &LaunchInput, id: &str) -> Result<(LaunchInput, serde_json::Value)> {
    let run = get_run(st, id).map_err(|_| anyhow::anyhow!("run {id} was not found, so there is nothing to continue"))?;
    if run.project_id != input.project_id {
        bail!("run {id} belongs to another project");
    }
    let plan = crate::resume::plan(st, &run).map_err(|e| anyhow::anyhow!("not continued: {e}"))?;
    let text = |k: &str| run.handle.get(k).and_then(|v| v.as_str()).map(str::to_string);
    let next = LaunchInput {
        project_id: run.project_id.clone(),
        backend: Some(run.backend.clone()),
        command: Some(run.command.clone()),
        chat_id: input.chat_id.clone().or(run.chat_id.clone()),
        gpu: Some(run.gpu),
        accelerator: run_accelerator(&run),
        note: run_label(&run),
        shell: text("shell"),
        datasets: run.handle.get("datasets").and_then(|d| serde_json::from_value(d.clone()).ok()).unwrap_or_default(),
        resume_from: (plan.how == "checkpoint").then(|| run.id.clone()),
        resume_ok: input.resume_ok.clone(),
        no_tokens: input.no_tokens || withheld_tokens(st, Some(id)),
        background: input.background,
        ..Default::default()
    };
    Ok((next, serde_json::json!({ "from": run.id, "step": crate::resume::last_step(&run).or(plan.step), "how": plan.how })))
}

pub async fn launch_run(app: AppHandle, st: SharedState, input: LaunchInput) -> Result<Run> {
    let mut input = input;
    let mut continues = None;
    if let Some(from) = input.continue_from.take().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
        let (s, i) = (st.clone(), input.clone());
        let (next, link) = tokio::task::spawn_blocking(move || continue_input(&s, &i, &from)).await??;
        (input, continues) = (next, Some(link));
    } else if let Some(r) = input.resume_from.as_deref().and_then(|id| get_run(&st, id.trim()).ok()) {
        continues = Some(serde_json::json!({ "from": r.id, "step": crate::resume::last_step(&r), "how": "checkpoint" }));
    }
    if crate::lifecycle::quitting() {
        bail!("Labmoss is closing");
    }
    let project = db::get_project(&st, &input.project_id)?;
    let backend = input.backend.clone().unwrap_or_else(|| project.default_backend.clone());
    if backend == "colab" && !COLAB_ENABLED {
        bail!("the Colab backend is turned off in this version; use local or kaggle");
    }
    if !enabled_backends().contains(&backend.as_str()) {
        bail!("unknown backend '{backend}' (use {})", enabled_backends().join(" or "));
    }
    let command = input
        .command
        .clone()
        .filter(|c| !c.trim().is_empty())
        .unwrap_or_else(|| project.run_command.clone());
    if command.trim().is_empty() {
        bail!("no run command: set one on the project or pass a command");
    }
    if let Some(why) = wrong_place(&command, &backend) {
        bail!(why);
    }
    let gpu = effective_gpu(&input, &project, &backend);
    let accelerator = effective_accelerator(&LaunchInput { backend: Some(backend.clone()), ..input.clone() }, &project)
        .map_err(|e| anyhow::anyhow!(e))?;
    // The Kaggle backend reads the accelerator from here (and must keep it in the handle).
    let mut handle = match &accelerator {
        Some(a) => serde_json::json!({ "accelerator": a }),
        None => serde_json::json!({}),
    };
    // Backends reuse `note` for status text ("Finished on Kaggle"), so the user's own label
    // is kept here too, where it is never overwritten. See run_label.
    if let Some(l) = input.note.as_deref().map(str::trim).filter(|l| !l.is_empty()) {
        handle["label"] = serde_json::Value::String(l.to_string());
    }
    if crate::shell::unasked() || input.no_tokens || withheld_tokens(&st, input.resume_from.as_deref()) {
        handle["noTokens"] = serde_json::Value::Bool(true);
    }
    // A continued run needs the data the first part had.
    let mut data = crate::datasets::normalize(&input.datasets)?;
    if data.is_empty() {
        if let Some(from) = input.resume_from.as_deref().and_then(|id| get_run(&st, id.trim()).ok()) {
            data = from.handle.get("datasets").and_then(|d| serde_json::from_value(d.clone()).ok()).unwrap_or_default();
        }
    }
    if !data.is_empty() {
        handle["datasets"] = serde_json::json!(data);
    }
    if let Some(from) = input.resume_from.clone().filter(|s| !s.trim().is_empty()) {
        let ok = input.resume_ok.clone().or_else(crate::resume::confirmed);
        let (s, p, b, c) = (st.clone(), project.clone(), backend.clone(), command.clone());
        handle["resume"] = tokio::task::spawn_blocking(move || crate::resume::prepare(&s, &p, from.trim(), &b, &c, ok.as_deref())).await??;
    }
    if let Some(c) = continues {
        handle["continues"] = c;
    }
    if let Some(old) = &input.moved_from {
        handle["movedFrom"] = serde_json::json!(old);
    }
    // What the code looked like, so a failed launch is not repeated unchanged (see failure.rs).
    let dir = PathBuf::from(&project.path);
    let before = input.moved_from.as_deref().and_then(|id| get_run(&st, id).ok()).filter(|r| r.handle.get("code").is_some());
    if let Some(r) = before {
        for k in ["code", "settings", "checkpoint"] {
            if let Some(v) = r.handle.get(k) {
                handle[k] = v.clone();
            }
        }
    } else {
        let (data, id, c) = (st.data_dir.clone(), project.id.clone(), command.clone());
        let marks = tokio::task::spawn_blocking(move || {
            // The place in the list of the agent's changes: what "the code of this run" means later.
            (crate::code_history::now(&data, &id), crate::failure::code_hash(&dir), crate::code_history::settings_mark(&dir, &c))
        });
        if let Ok((at, code, settings)) = marks.await {
            handle["checkpoint"] = serde_json::json!(at);
            handle["code"] = serde_json::json!(code);
            handle["settings"] = serde_json::json!(settings);
        }
    }
    if backend == "local" {
        let plan = crate::shell::plan(&command, input.shell.as_deref()).map_err(|e| anyhow::anyhow!(e))?;
        handle["shell"] = serde_json::json!(plan.shell.label());
    }
    let run = Run {
        id: db::new_id("run"),
        project_id: project.id.clone(),
        chat_id: input.chat_id.clone(),
        backend: backend.clone(),
        command,
        status: "submitting".into(),
        exit_code: None,
        external_url: None,
        handle,
        metrics: Default::default(),
        note: input.note.clone(),
        gpu,
        created_at: db::now_ms(),
        started_at: None,
        ended_at: None,
        facts: None,
    };
    insert_run(&st, &run)?;
    let _ = app.emit("run://update", &run);
    if input.background {
        let r = run.clone();
        tauri::async_runtime::spawn(async move {
            if let Err(e) = start(app, st, r, project).await {
                eprintln!("[runs] launch: {e:#}");
            }
        });
        return Ok(run);
    }
    start(app, st, run, project).await
}

/// Hands a listed run to its backend and notes when that fails.
async fn start(app: AppHandle, st: SharedState, run: Run, project: db::Project) -> Result<Run> {
    // The launch runs on its own task: a caller that goes away (the chat's Stop) must not cut
    // it off halfway. The guard stops the run instead, before anything is sent.
    let guard = StopIfDropped { app: app.clone(), st: st.clone(), id: run.id.clone(), armed: true };
    let (a, s, r) = (app.clone(), st.clone(), run.clone());
    let res = tauri::async_runtime::spawn(async move {
        match r.backend.as_str() {
            "local" => local::launch(a, s, r, project).await,
            "kaggle" => kaggle::launch(a, s, r, project).await,
            _ => colab::launch(a, s, r, project).await,
        }
    })
    .await
    .map_err(|e| anyhow::anyhow!("the launch task failed: {e}"))
    .and_then(|r| r);
    let mut guard = guard;
    guard.armed = false;
    if let Err(e) = res {
        if get_run(&st, &run.id).is_ok_and(|r| !r.is_terminal()) {
            append_log(&app, &st, &run.id, &format!("\n[labmoss] launch failed: {e:#}\n"));
            update_run(&app, &st, &run.id, RunPatch {
                status: Some("failed".into()),
                note: Some(format!("launch failed: {e}")),
                ..Default::default()
            })?;
        }
    }
    get_run(&st, &run.id)
}

/// Stops a run whose launch was abandoned by its caller before it finished.
struct StopIfDropped {
    app: AppHandle,
    st: SharedState,
    id: String,
    armed: bool,
}

impl Drop for StopIfDropped {
    fn drop(&mut self) {
        if !self.armed || !get_run(&self.st, &self.id).is_ok_and(|r| !r.is_terminal()) {
            return;
        }
        append_log(&self.app, &self.st, &self.id, "\n[labmoss] the chat was stopped while this run was being launched\n");
        let _ = update_run(&self.app, &self.st, &self.id, RunPatch {
            status: Some("cancelled".into()),
            note: Some("stopped with the chat before it started".into()),
            ..Default::default()
        });
        // A local process that already started ends with its supervisor.
        if let Some(tok) = self.st.run_watchers.lock().unwrap().remove(&self.id) {
            tok.cancel();
        }
    }
}

/// The run still exists and has not ended (not stopped, given up on or deleted).
pub fn is_live(st: &SharedState, id: &str) -> bool {
    get_run(st, id).is_ok_and(|r| !r.is_terminal())
}

/// Whether run `id` was kept from the account tokens: a run continued from its checkpoint is kept from them too.
fn withheld_tokens(st: &SharedState, id: Option<&str>) -> bool {
    id.and_then(|id| get_run(st, id.trim()).ok()).is_some_and(|r| r.handle.get("noTokens").and_then(|v| v.as_bool()) == Some(true))
}

/// Launch a run's command again somewhere else: `to` "local" = this PC, else Kaggle (`accelerator` None = a Kaggle
/// CPU). The old run is stopped first, so the two never spend quota together.
pub async fn move_run(app: AppHandle, st: SharedState, id: &str, accelerator: Option<String>, to: Option<String>) -> Result<Run> {
    let run = get_run(&st, id)?;
    if run.backend != "kaggle" {
        bail!("only Kaggle runs can be moved to another accelerator");
    }
    let local = match to.as_deref().map(str::trim) {
        None | Some("") | Some("kaggle") => false,
        Some("local") => true,
        Some(t) => bail!("unknown place to move a run to: '{t}' (use kaggle or local)"),
    };
    let accelerator = if local { None } else { accelerator.map(|a| validate_accelerator(&a)).transpose().map_err(|e| anyhow::anyhow!(e))? };
    // Continued from a checkpoint: check that the new place can load it before this run is ended, so a failed
    // move never leaves the user with no run at all. The file the user confirmed then is confirmed again.
    let resume_from = run.handle.get("resume").and_then(|r| r.get("from")).and_then(|f| f.as_str()).map(str::to_string);
    let resume_ok = run.handle.get("resume").and_then(|r| r.get("path")).and_then(|p| p.as_str()).map(str::to_string);
    if let Some(from) = resume_from.clone() {
        let project = db::get_project(&st, &run.project_id)?;
        let (s, b, c, ok) = (st.clone(), if local { "local" } else { "kaggle" }.to_string(), run.command.clone(), resume_ok.clone());
        tokio::task::spawn_blocking(move || crate::resume::prepare(&s, &project, &from, &b, &c, ok.as_deref()))
            .await
            .map_err(|e| anyhow::anyhow!("{e}"))?
            .map_err(|e| anyhow::anyhow!("not moved, the run goes on where it is: {e:#}"))?;
    }
    if !run.is_terminal() {
        // It starts on the other machine right away, so this one ends at once.
        kaggle::cancel_now(app.clone(), st.clone(), run.clone()).await?;
    }
    if get_run(&st, id)?.status == "succeeded" {
        bail!("this run has already finished");
    }
    // The user picked another machine, not other code: the files may have been edited since. On Kaggle the packed
    // code is sent again; a run on this PC works in the project folder, so it runs the code as it is now (and its
    // code marks say so).
    let moved_from = if local { None } else { snapshot_path(&st, id).map(|_| id.to_string()) };
    let datasets = run.handle.get("datasets").and_then(|d| serde_json::from_value(d.clone()).ok()).unwrap_or_default();
    launch_run(app, st, LaunchInput {
        project_id: run.project_id.clone(),
        backend: Some(if local { "local" } else { "kaggle" }.into()),
        command: Some(run.command.clone()),
        chat_id: run.chat_id.clone(),
        // On this PC: its GPU when the run asked for one and the PC has one.
        gpu: Some(if local { run.gpu } else { accelerator.is_some() }),
        accelerator,
        note: run_label(&run),
        datasets,
        moved_from,
        // Still from the same checkpoint, when it was itself continued from one.
        resume_from,
        resume_ok,
        // Moving is not looking at the code: a run the agent started without asking stays without the tokens.
        no_tokens: run.handle.get("noTokens").and_then(|v| v.as_bool()) == Some(true),
        ..Default::default()
    })
    .await
}

pub async fn cancel_run(app: AppHandle, st: SharedState, id: &str) -> Result<Run> {
    let run = get_run(&st, id)?;
    if run.is_terminal() {
        return Ok(run);
    }
    // Its own task, so a caller that goes away does not leave a stop half done.
    let (a, s) = (app.clone(), st.clone());
    tauri::async_runtime::spawn(async move {
        match run.backend.as_str() {
            "local" => local::cancel(a, s, run).await,
            "kaggle" => kaggle::cancel(a, s, run).await,
            _ => colab::cancel(a, s, run).await,
        }
    })
    .await
    .map_err(|e| anyhow::anyhow!("the stop task failed: {e}"))??;
    get_run(&st, id)
}

/// End a live run where it runs before Labmoss forgets about it. A Kaggle notebook that is queued or running
/// keeps one of the account's two GPU slots, and nothing would ever end it; a run on this PC keeps its process.
pub async fn end_before_forgetting(app: &AppHandle, st: &SharedState, run: &Run) -> Result<()> {
    if run.is_terminal() {
        return Ok(());
    }
    match run.backend.as_str() {
        "kaggle" => kaggle::cancel_now(app.clone(), st.clone(), run.clone()).await,
        "local" => local::cancel_now(app.clone(), st.clone(), run.clone()).await,
        _ => Ok(()),
    }
}

/// Mark a live run as about to be deleted (or undo that), so that ending it sends no notice.
fn set_forgetting(app: &AppHandle, st: &SharedState, id: &str, on: bool) -> Result<Run> {
    let r = get_run(st, id)?;
    let mut h = r.handle.clone();
    if !h.is_object() {
        h = serde_json::json!({});
    }
    h["forgetting"] = serde_json::Value::Bool(on);
    update_run(app, st, id, RunPatch { handle: Some(h), ..Default::default() })
}

/// How long giving up on a run waits for it to end where it runs, before it is given up anyway.
const ABANDON_WAIT: std::time::Duration = std::time::Duration::from_secs(20);

/// Give up on a live run. It is ended where it runs first; when that does not work within ABANDON_WAIT it is
/// still given up (the attempt goes on in the background), and the note says what may still be going on there.
pub async fn abandon_live_run(app: AppHandle, st: SharedState, id: &str) -> Result<Run> {
    let run = get_run(&st, id)?;
    if run.is_terminal() {
        return Ok(run);
    }
    let (a, s, r) = (app.clone(), st.clone(), run.clone());
    let task = tauri::async_runtime::spawn(async move { end_before_forgetting(&a, &s, &r).await });
    let ended = match tokio::time::timeout(ABANDON_WAIT, task).await {
        Ok(Ok(res)) => res,
        Ok(Err(e)) => Err(anyhow::anyhow!("the stop task failed: {e}")),
        Err(_) => Err(anyhow::anyhow!("Kaggle did not confirm it within {} s; Labmoss keeps trying", ABANDON_WAIT.as_secs())),
    };
    let now = get_run(&st, id)?;
    if now.is_terminal() {
        return Ok(now);
    }
    let (a, s, i) = (app.clone(), st.clone(), id.to_string());
    let lost = tokio::task::spawn_blocking(move || abandon_run(&a, &s, &i)).await.map_err(|e| anyhow::anyhow!("{e}"))??;
    if let (Err(e), Some(url)) = (ended, run.external_url.as_deref().filter(|u| !u.is_empty())) {
        return update_run(&app, &st, id, RunPatch {
            note: Some(format!("abandoned by user; Labmoss could not end it on Kaggle ({e:#}), so it may still hold one of your GPU sessions there: {url}")),
            ..Default::default()
        });
    }
    Ok(lost)
}

/// Delete a run, ending it first if it is live. When it cannot be ended, it is not deleted: it would go on
/// unseen (on Kaggle, holding a GPU session).
pub async fn delete_live_run(app: AppHandle, st: SharedState, id: &str) -> Result<()> {
    if !valid_run_id(id) {
        bail!("invalid run id");
    }
    let mut run = get_run(&st, id)?;
    if !run.is_terminal() {
        run = set_forgetting(&app, &st, id, true)?;
    }
    if let Err(e) = end_before_forgetting(&app, &st, &run).await {
        let _ = set_forgetting(&app, &st, id, false);
        bail!("It is still running and could not be stopped, so it was not deleted ({e:#}). Stop it first, then delete it.");
    }
    let (s, i) = (st.clone(), id.to_string());
    tokio::task::spawn_blocking(move || delete_run(&s, &i)).await.map_err(|e| anyhow::anyhow!("{e}"))?
}

/// End every live run of a project before the project (and with it its runs) is deleted.
/// Each run is read again right before it is ended (ending one can take minutes, while another is sent to Kaggle),
/// and the list is read again until no live run is left: an agent may have launched one meanwhile.
pub async fn end_project_runs(app: &AppHandle, st: &SharedState, project_id: &str) -> Result<()> {
    let live = || -> Result<Vec<String>> {
        Ok(list_active_runs(st)?.into_iter().filter(|r| r.project_id == project_id).map(|r| r.id).collect())
    };
    let mut failed: Vec<(String, String)> = Vec::new();
    for _round in 0..5 {
        let ids: Vec<String> = live()?.into_iter().filter(|id| !failed.iter().any(|(f, _)| f == id)).collect();
        if ids.is_empty() {
            break;
        }
        for id in ids {
            let Ok(r) = set_forgetting(app, st, &id, true) else { continue };
            if r.is_terminal() {
                continue;
            }
            if let Err(e) = end_before_forgetting(app, st, &r).await {
                let _ = set_forgetting(app, st, &id, false);
                failed.push((id, format!("{} ({e:#})", run_label(&r).unwrap_or_else(|| r.id.clone()))));
            }
        }
    }
    if !failed.is_empty() {
        let names: Vec<String> = failed.into_iter().map(|(_, n)| n).collect();
        bail!("These runs are still going and could not be stopped, so the project was not deleted: {}. Stop them first.", names.join("; "));
    }
    if !live()?.is_empty() {
        bail!("New runs keep starting in this project, so it was not deleted. Stop them (and AutoResearch), then delete it.");
    }
    Ok(())
}

/// Mark a live run as lost (user gave up on it).
pub fn abandon_run(app: &AppHandle, st: &SharedState, id: &str) -> Result<Run> {
    if let Some(tok) = st.run_watchers.lock().unwrap().remove(id) {
        tok.cancel();
    }
    update_run(app, st, id, RunPatch { status: Some("lost".into()), note: Some("abandoned by user".into()), ..Default::default() })
}

/// At startup: keep tracking remote runs and settle local runs of the last session.
/// Only observes; it never launches anything.
pub fn resume_all(app: &AppHandle, st: &SharedState) {
    let Ok(runs) = list_active_runs(st) else { return };
    for r in runs {
        match r.backend.as_str() {
            "local" => local::watch(app.clone(), st.clone(), r),
            "kaggle" => kaggle::watch(app.clone(), st.clone(), r),
            "colab" => colab::watch(app.clone(), st.clone(), r),
            _ => {}
        }
    }
}

pub fn delete_run(st: &SharedState, id: &str) -> Result<()> {
    if !valid_run_id(id) {
        bail!("invalid run id");
    }
    get_run(st, id)?;
    if let Some(tok) = st.run_watchers.lock().unwrap().remove(id) {
        tok.cancel();
    }
    {
        let db = st.db.lock().unwrap();
        db.execute("DELETE FROM runs WHERE id=?1", [id])?;
        // Nobody is told about a run that is gone.
        db.execute("DELETE FROM notices WHERE run_id=?1 AND delivered_turn_id IS NULL", [id])?;
    }
    resources::forget(id);
    forget_metrics(id);
    // Move the folder aside first so a new run can never meet a half-deleted one, then remove it
    // in the background: a big run folder can take long to delete.
    let dir = st.run_dir(id);
    let trash = st.runs_dir().join(format!(".deleted-{id}-{}", db::now_ms()));
    let _ = std::fs::rename(&dir, &trash);
    std::thread::spawn(move || remove_for_good(&[trash, dir], &REMOVE_AGAIN));
    Ok(())
}

/// When a deleted run's folder is looked at again. The first time is after a process that was still starting
/// has ended (see local::HOST_STOP): until then it reads there that it has to.
const REMOVE_AGAIN: [Duration; 3] = [Duration::from_secs(12), Duration::from_secs(12), Duration::from_secs(40)];

/// Remove folders now and look again later: a process that is just ending keeps files open, or writes one more.
fn remove_for_good(dirs: &[PathBuf], again: &[Duration]) {
    let remove = || dirs.iter().for_each(|d| { let _ = std::fs::remove_dir_all(d); });
    remove();
    for wait in again {
        std::thread::sleep(*wait);
        remove();
    }
}

/// Register a watcher token for a run (replaces any previous one).
pub fn watcher_token(st: &SharedState, run_id: &str) -> tokio_util::sync::CancellationToken {
    let tok = tokio_util::sync::CancellationToken::new();
    if let Some(old) = st.run_watchers.lock().unwrap().insert(run_id.to_string(), tok.clone()) {
        old.cancel();
    }
    tok
}

/// Short human summary for agents.
pub fn describe(st: &SharedState, r: &Run) -> String {
    let metrics = serde_json::Value::Object(r.metrics.clone());
    let mut s = format!(
        "run {} [{}] backend={} status={} exit={:?}\ncommand: {}\nmetrics: {}",
        r.id, run_label(r).unwrap_or_default(), r.backend, r.status, r.exit_code, r.command, metrics
    );
    let facts = crate::run_facts::text(st, r);
    if !facts.is_empty() {
        s.push_str(&format!("\n--- facts, worked out by Labmoss from the run's own numbers (reliable; report them) ---\n{}", facts.trim_end()));
    }
    // The backend's own status text, when it differs from the label.
    if let Some(n) = r.note.as_deref().map(str::trim).filter(|n| !n.is_empty() && Some(*n) != run_label(r).as_deref()) {
        s.push_str(&format!("\nstatus: {n}"));
    }
    if let Some(u) = &r.external_url {
        s.push_str(&format!("\nurl: {u}"));
    }
    if !r.is_terminal() {
        s.push_str(&format!("\nprogress: {}", crate::progress::line(&crate::progress::of_run(st, r))));
    }
    if r.backend == "kaggle" {
        if let Some(t) = kaggle::timing_line(r, db::now_ms()) {
            s.push_str(&format!("\nkaggle timing: {t}"));
        }
    }
    if let Some(f) = crate::failure::of_run(st, r) {
        s.push_str(&format!("\n--- why it failed (read from the log by Labmoss) ---\n{}", f.facts()));
    }
    let health = crate::health::of_run(st, r);
    if !health.is_empty() {
        s.push_str(&format!("\n--- how it is going (read from the numbers by Labmoss) ---\n{}", crate::health::text(&health)));
    }
    let tail = log_tail(st, &r.id, 3000);
    if !tail.is_empty() {
        s.push_str("\n--- log tail ---\n");
        s.push_str(&tail);
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_deleted_folder_that_comes_back_is_removed_again() {
        let d = std::env::temp_dir().join(format!("lf-gone-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&d).unwrap();
        // A process that is just ending writes its last file after the first look.
        let late = d.clone();
        let writer = std::thread::spawn(move || {
            while late.exists() {
                std::thread::sleep(Duration::from_millis(5));
            }
            std::fs::create_dir_all(&late).unwrap();
            std::fs::write(late.join("exit.json"), "{}").unwrap();
        });
        remove_for_good(&[d.clone()], &[Duration::from_millis(600)]);
        writer.join().unwrap();
        assert!(!d.exists());
    }

    #[test]
    fn a_run_kept_from_the_tokens_passes_that_on() {
        let st = crate::llm::tests::test_state();
        st.db.lock().unwrap().execute("INSERT INTO projects(id,name,path) VALUES('p','p','.')", []).unwrap();
        let run = |id: &str, handle: serde_json::Value| Run {
            id: id.into(), project_id: "p".into(), chat_id: None, backend: "kaggle".into(), command: "c".into(), status: "cancelled".into(),
            exit_code: None, external_url: None, handle, metrics: Default::default(), note: None, gpu: true, created_at: 1, started_at: None, ended_at: None, facts: None,
        };
        insert_run(&st, &run("run_unasked", serde_json::json!({ "noTokens": true }))).unwrap();
        insert_run(&st, &run("run_asked", serde_json::json!({}))).unwrap();
        assert!(withheld_tokens(&st, Some("run_unasked")));
        assert!(!withheld_tokens(&st, Some("run_asked")));
        assert!(!withheld_tokens(&st, Some("run_gone")));
        assert!(!withheld_tokens(&st, None));
    }

    #[test]
    fn continuing_repeats_the_run_and_not_the_callers_command() {
        let st = crate::llm::tests::test_state();
        st.db.lock().unwrap().execute("INSERT INTO projects(id,name,path) VALUES('p','p',?1)", [st.data_dir.display().to_string()]).unwrap();
        let run: Run = serde_json::from_value(serde_json::json!({
            "id": "run_old", "projectId": "p", "chatId": "c", "backend": "local", "command": "python train.py run_name=s3", "status": "cancelled",
            "handle": {"label": "Stage 3", "datasets": ["hf:a/b"], "noTokens": true, "shell": "powershell"}, "metrics": {"step": 42450}, "gpu": false, "createdAt": 1
        }))
        .unwrap();
        insert_run(&st, &run).unwrap();
        let asked = LaunchInput { project_id: "p".into(), command: Some("python train.py run_name=s3_resume3 init_from=a.pt".into()), backend: Some("kaggle".into()), gpu: Some(true), ..Default::default() };
        let (i, link) = continue_input(&st, &asked, "run_old").unwrap();
        assert_eq!((i.command.as_deref(), i.backend.as_deref(), i.gpu, i.note.as_deref()), (Some("python train.py run_name=s3"), Some("local"), Some(false), Some("Stage 3")));
        assert_eq!((i.datasets, i.no_tokens, i.resume_from, i.chat_id.as_deref()), (vec!["hf:a/b".to_string()], true, None, Some("c")));
        assert_eq!(link, serde_json::json!({"from": "run_old", "step": 42450.0, "how": "repeat"}));
        assert!(continue_input(&st, &asked, "run_gone").is_err());
    }

    #[test]
    fn the_agent_gets_the_reset_as_a_fact() {
        let st = crate::llm::tests::test_state();
        st.db.lock().unwrap().execute("INSERT INTO projects(id,name,path) VALUES('p','p','.')", []).unwrap();
        let run: Run = serde_json::from_value(serde_json::json!({
            "id": "run_r", "projectId": "p", "backend": "local", "command": "python t.py", "status": "succeeded",
            "handle": {}, "metrics": {"loss": 0.8, "step": 400}, "gpu": false, "createdAt": 1, "startedAt": 1_000_000, "endedAt": 36_640_000
        }))
        .unwrap();
        insert_run(&st, &run).unwrap();
        let text: String = [500, 900, 0, 400].iter().map(|s| format!("{{\"step\":{s},\"key\":\"loss\",\"value\":0.8,\"t\":1}}\n")).collect();
        std::fs::write(run_dir(&st, "run_r").join("metrics.jsonl"), text).unwrap();
        let r = Run { facts: Some(crate::run_facts::read(&st, &run)), ..run };
        for t in [describe(&st, &r), notice_payload(&st, &r)["factsText"].as_str().unwrap().to_string()] {
            for needle in ["You must tell the user about this", "from 900 to 0", "first 500, last 400, highest 900", "9h54m", "time LEFT"] {
                assert!(t.contains(needle), "missing {needle}\n{t}");
            }
        }
        assert_eq!(notice_payload(&st, &r)["facts"]["resets"][0]["from"], 900.0);
    }

    #[test]
    fn secrets_files_stay_on_this_pc() {
        for n in [
            ".env", ".env.local", "kaggle.json", "id_rsa", "server.pem", "Cert.P12", ".git-credentials", "client_secret_123.json",
            "prod.env", ".envrc", "secrets.toml", "secrets.json", "token.pickle", "service-account-abc.json", "service_account.json",
        ] {
            assert!(is_secret_file(n), "{n}");
        }
        for n in [
            ".env.example", "train.py", "monkey.py", "keys.txt", "config.json", "README.md", "example.env", ".env.sample", "tokenizer.json",
            "secrets.py", "environment.yml", "venv",
        ] {
            assert!(!is_secret_file(n), "{n}");
        }
        let dir = std::env::temp_dir().join(format!("lf-secret-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::write(dir.join("train.py"), "print(1)").unwrap();
        std::fs::write(dir.join("sub").join(".env"), "KEY=1").unwrap();
        let zip = dir.with_extension("zip");
        let (n, _, left) = make_snapshot_noting(&dir, &zip).unwrap();
        assert_eq!(n, 1);
        assert_eq!(left, vec!["sub/.env (a secrets file)".to_string()]);
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_file(&zip);
    }

    #[test]
    fn metrics_tail_keeps_a_partial_last_line() {
        let a = r#"{"step":1,"key":"loss","value":2.0,"t":5}"#;
        let b = r#"{"step":null,"key":"acc","value":0.5,"t":6}"#;
        let text = format!("{a}\n{b}\n{{\"step\":2,\"ke");
        let (points, used) = parse_metrics_tail(text.as_bytes());
        assert_eq!(points.len(), 2);
        assert_eq!(used, a.len() + b.len() + 2);
        assert!(points[1].step.is_nan() && points[1].key == "acc");
        // Nothing complete yet: nothing used.
        assert_eq!(parse_metrics_tail(b"{\"step\"").1, 0);
    }

    fn project(backend: &str, kaggle_gpu: bool, acc: Option<&str>) -> db::Project {
        db::Project {
            id: "p".into(),
            name: "P".into(),
            path: ".".into(),
            run_command: "python x.py".into(),
            default_backend: backend.into(),
            created_at: 0,
            settings: db::ProjectSettings {
                kaggle_gpu,
                kaggle_accelerator: acc.map(str::to_string),
                ..Default::default()
            },
        }
    }

    fn input(backend: Option<&str>, gpu: Option<bool>, acc: Option<&str>) -> LaunchInput {
        LaunchInput {
            project_id: "p".into(),
            backend: backend.map(str::to_string),
            gpu,
            accelerator: acc.map(str::to_string),
            ..Default::default()
        }
    }

    #[test]
    fn accelerator_defaults_and_validation() {
        let p = project("kaggle", true, None);
        assert_eq!(effective_accelerator(&input(None, None, None), &p).unwrap().as_deref(), Some("NvidiaTeslaT4"));
        assert_eq!(effective_accelerator(&input(None, None, Some("nvidial4")), &p).unwrap().as_deref(), Some("NvidiaL4"));
        let e = effective_accelerator(&input(None, None, Some("NvidiaTeslaP100")), &p).unwrap_err();
        assert!(e.contains("NvidiaTeslaT4, NvidiaL4, NvidiaL4X1"), "{e}");
        // Project default accelerator.
        let p2 = project("kaggle", true, Some("NvidiaL4X1"));
        assert_eq!(effective_accelerator(&input(None, None, None), &p2).unwrap().as_deref(), Some("NvidiaL4X1"));
        // CPU Kaggle run, local run: no accelerator.
        assert_eq!(effective_accelerator(&input(None, Some(false), Some("NvidiaL4")), &p).unwrap(), None);
        assert_eq!(effective_accelerator(&input(None, None, None), &project("kaggle", false, None)).unwrap(), None);
        assert_eq!(effective_accelerator(&input(Some("local"), None, None), &p).unwrap(), None);
    }

    #[test]
    fn gpu_defaults() {
        let p = project("kaggle", false, None);
        assert!(!effective_gpu(&input(None, None, None), &p, "kaggle"));
        assert!(effective_gpu(&input(None, None, Some("NvidiaL4")), &p, "kaggle"));
        assert!(effective_gpu(&input(None, None, None), &project("kaggle", true, None), "kaggle"));
        assert!(effective_gpu(&input(None, None, None), &p, "local"));
        assert!(!effective_gpu(&input(None, Some(false), None), &p, "local"));
    }
}

#[cfg(test)]
mod metric_tests {
    use super::*;

    #[test]
    fn a_line_with_nan_keeps_its_other_numbers() {
        let (step, kv) = parse_metric_line(r#"::lf:: {"step": 5, "loss": 0.41, "grad_norm": NaN, "best": -Infinity, "name": "NaN"}"#).unwrap();
        assert_eq!(step, Some(5.0));
        assert!(kv.len() == 2 && kv[0].0 == "grad_norm" && kv[0].1.is_nan() && kv[1] == ("loss".to_string(), 0.41), "{kv:?}");
        // "null" is "not measured"; the record of a best value starts at infinity.
        let of = |l: &str| parse_metric_line(l).unwrap();
        assert_eq!(of(r#"::lf:: {"step": NaN, "loss": null, "best_loss": Infinity, "x": -Infinity}"#), (None, vec![("x".to_string(), f64::NEG_INFINITY)]));
        assert_eq!(plain_json(r#"{"a": [NaN, 1], "b":Infinity}"#), r#"{"a": [null, 1], "b":null}"#);
        // Text that only looks like it is left alone.
        assert_eq!(plain_json(r#"{"note": "NaN"}"#), r#"{"note": "NaN"}"#);
    }

    #[test]
    fn an_invalid_value_is_stored_as_null_and_reads_back() {
        let line = serde_json::to_string(&MetricPoint { step: 1.0, key: "loss".into(), value: f64::INFINITY, t: 0 }).unwrap();
        assert_eq!(line, r#"{"step":1.0,"key":"loss","value":null,"t":0}"#);
        assert!(serde_json::from_str::<MetricPoint>(&line).unwrap().value.is_nan());
    }

    #[test]
    fn a_command_names_its_run() {
        let name = |c: &str| run_name(c);
        assert_eq!(name("python t.py run_name=ladder_G_seed1 --lr 1").as_deref(), Some("ladder_G_seed1"));
        assert_eq!(name("python t.py --run-name a --output_dir out/b").as_deref(), Some("a"));
        assert_eq!(name("python t.py --output_dir=runs\\s3_seed2/").as_deref(), Some("s3_seed2"));
        assert_eq!(name("python t.py --lr 1"), None);
    }

    #[test]
    fn a_run_that_ended_stays_ended() {
        let st = crate::llm::tests::test_state();
        st.db.lock().unwrap().execute("INSERT INTO projects(id,name,path) VALUES('p','p','.')", []).unwrap();
        let live: Run = serde_json::from_value(serde_json::json!({
            "id": "run_ended", "projectId": "p", "backend": "local", "command": "x", "status": "running", "handle": {}, "metrics": {}, "gpu": false, "createdAt": 1
        }))
        .unwrap();
        insert_run(&st, &live).unwrap();
        let patch = |status: Option<&str>, note: &str| RunPatch { status: status.map(Into::into), note: Some(note.into()), ..Default::default() };
        let done = patched(live.clone(), patch(Some("succeeded"), "ok"));
        assert!(done.is_terminal() && done.ended_at.is_some());
        // Asked to stop with what was read before the end: not written, and judged again it changes nothing.
        let mut asked = patch(None, SAVING_NOTE);
        asked.handle = Some(serde_json::json!({ "stoppingAt": 5 }));
        assert_eq!(patched(done.clone(), asked.clone()).handle, serde_json::json!({}), "asked too late: it is not stopping");
        assert_eq!(patched(live.clone(), asked).handle["stoppingAt"], 5);
        let late = patched(live.clone(), patch(None, SAVING_NOTE));
        assert_eq!(late.note.as_deref(), Some(SAVING_NOTE));
        assert!(store_run(&st.db.lock().unwrap(), &done, "running").unwrap());
        assert!(!store_run(&st.db.lock().unwrap(), &late, "running").unwrap());
        for p in [patch(None, SAVING_NOTE), patch(Some("running"), "Running")] {
            let r = patched(get_run(&st, "run_ended").unwrap(), p);
            assert_eq!((r.status.as_str(), r.note.as_deref()), ("succeeded", Some("ok")));
        }
    }

    #[test]
    fn metric_without_step_reads_back() {
        let p: MetricPoint = serde_json::from_str(r#"{"step":null,"key":"val_r2","value":0.99,"t":1}"#).unwrap();
        assert!(p.step.is_nan());
        assert_eq!(p.value, 0.99);
        let line = serde_json::to_string(&MetricPoint { step: f64::NAN, key: "k".into(), value: 1.0, t: 0 }).unwrap();
        assert!(serde_json::from_str::<MetricPoint>(&line).unwrap().step.is_nan());
    }
}

#[cfg(test)]
mod place_tests {
    use super::*;

    #[test]
    fn a_path_of_this_pc_does_not_go_to_kaggle() {
        for c in ["python D:\\work\\train.py", "python train.py --data=C:/data", "python t.py --d \"E:\\my data\"", r"python t.py \\nas\share\x"] {
            assert!(wrong_place(c, "kaggle").is_some(), "{c}");
            assert!(wrong_place(c, "local").is_none());
        }
        for c in ["python train.py --data /kaggle/input/x", "python t.py --url https://x.y/z", "python t.py --tag a:b", "python sub\\t.py"] {
            assert!(wrong_place(c, "kaggle").is_none(), "{c}");
        }
    }

    #[test]
    fn a_replaced_log_keeps_when_points_were_seen() {
        let p = |step: f64, value: f64, t| MetricPoint { step, key: "loss".into(), value, t };
        let mut full = vec![p(1.0, 0.5, 99), p(2.0, 0.4, 99), p(3.0, 0.3, 99)];
        keep_times(&mut full, &[p(1.0, 0.5, 10), p(3.0, 0.3, 30)]);
        assert_eq!(full.iter().map(|p| p.t).collect::<Vec<_>>(), [10, 99, 30]);
    }
}
