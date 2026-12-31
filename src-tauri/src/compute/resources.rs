//! Per-run resource usage: only the compute a run actually used.
//! Local runs record CPU/RAM of the run's own process tree; Kaggle runs record
//! GPU (nvidia-smi) or CPU samples taken by the runner inside the kernel.
//!
//! Storage: `<run dir>/resources.jsonl`, one `ResourceSample` per line.
//! Live updates: event "run://resources" with payload `ResourceEvent`.
//!
//! CONTRACT (v0.3): types and command signatures are fixed; bodies are stubs to fill.
use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;

use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};

use crate::commands::CmdResult;
use crate::compute::{self, Run};
use crate::db;
use crate::state::SharedState;

/// One sample. `t` is epoch ms. Fields that do not apply are None
/// (a CPU-only sample has no gpu_*; a GPU sample may omit cpu_*).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ResourceSample {
    pub t: i64,
    /// "local" | "kaggle"
    pub source: String,
    pub cpu_pct: Option<f64>,
    pub ram_mb: Option<f64>,
    pub gpu_index: Option<u32>,
    pub gpu_name: Option<String>,
    pub gpu_util: Option<f64>,
    pub gpu_mem_mb: Option<f64>,
    pub gpu_mem_total_mb: Option<f64>,
    pub power_w: Option<f64>,
    pub temp_c: Option<f64>,
}

/// Aggregate over a run's samples. kind: "gpu" if any GPU sample, else "cpu" if any
/// CPU sample, else "none". GPU averages are across all GPUs and samples.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ResourceSummary {
    pub kind: String,
    pub samples: usize,
    pub avg_cpu_pct: Option<f64>,
    pub peak_cpu_pct: Option<f64>,
    pub peak_ram_mb: Option<f64>,
    pub gpu_name: Option<String>,
    pub gpu_count: u32,
    pub avg_gpu_util: Option<f64>,
    pub peak_gpu_util: Option<f64>,
    pub peak_gpu_mem_mb: Option<f64>,
    pub gpu_mem_total_mb: Option<f64>,
    pub avg_power_w: Option<f64>,
    pub peak_power_w: Option<f64>,
    pub peak_temp_c: Option<f64>,
    /// Integrated power over time (sum over GPUs), when power was reported.
    pub energy_wh: Option<f64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunResources {
    pub samples: Vec<ResourceSample>,
    pub summary: ResourceSummary,
}

/// Payload of "run://resources".
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResourceEvent {
    pub run_id: String,
    pub samples: Vec<ResourceSample>,
}

/// A finished or active run with its usage, for dashboards.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunUsage {
    pub run_id: String,
    pub project_id: String,
    pub backend: String,
    pub gpu: bool,
    /// Kaggle accelerator id when known (e.g. "NvidiaTeslaT4").
    pub accelerator: Option<String>,
    pub status: String,
    pub duration_s: Option<i64>,
    pub ended_at: Option<i64>,
    pub summary: ResourceSummary,
}

/// Per-project compute this week (since the Kaggle quota week start: Saturday 00:00 UTC).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectUsage {
    pub project_id: String,
    pub name: String,
    pub default_backend: String,
    pub local_seconds_week: i64,
    pub kaggle_cpu_seconds_week: i64,
    pub kaggle_gpu_seconds_week: i64,
    pub runs_week: u32,
    pub active_runs: u32,
    pub last_run_at: Option<i64>,
}

/// Whole-app compute picture. A section is present only if it is used:
/// `local` only if any local run exists; `kaggle` only if Kaggle is configured or used.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputeOverview {
    pub local: Option<LocalOverview>,
    pub kaggle: Option<KaggleOverview>,
    pub by_project: Vec<ProjectUsage>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalOverview {
    pub active_runs: u32,
    pub seconds_week: i64,
    pub recent: Vec<RunUsage>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KaggleOverview {
    pub configured: bool,
    pub quota: Option<crate::compute::quota::KaggleQuota>,
    pub active_runs: u32,
    pub gpu_seconds_week: i64,
    pub cpu_seconds_week: i64,
    pub recent: Vec<RunUsage>,
}

/// Stop appending past this many lines (about 11 h of 2 s local samples, or a long
/// Kaggle session with two GPUs at 5 s). The summary stays representative.
pub const MAX_LINES: usize = 20_000;
/// Past the cap, the least time between two kept samples.
const THIN_GAP_MS: i64 = 20_000;
/// A gap longer than this between two power readings is not integrated (missing data).
const MAX_ENERGY_GAP_MS: i64 = 120_000;
/// Finished runs listed per backend on the dashboard.
const RECENT_PER_BACKEND: usize = 8;

/// Per-run append bookkeeping: line count, newest `t`, and the GPU indexes already
/// stored at that `t` (so a replayed live log does not duplicate samples).
#[derive(Debug, Default, Clone)]
struct Tail {
    lines: usize,
    last_t: i64,
    at_last_t: HashSet<Option<u32>>,
}

static TAILS: Lazy<Mutex<HashMap<String, Tail>>> = Lazy::new(|| Mutex::new(HashMap::new()));

fn samples_path(st: &SharedState, run_id: &str) -> PathBuf {
    compute::run_dir(st, run_id).join("resources.jsonl")
}

fn tail_of(samples: &[ResourceSample]) -> Tail {
    let mut t = Tail { lines: samples.len(), last_t: i64::MIN, at_last_t: HashSet::new() };
    for s in samples {
        t.observe(s);
    }
    t
}

impl Tail {
    /// True if `s` is new (strictly later, or same instant from another GPU).
    fn accepts(&self, s: &ResourceSample) -> bool {
        s.t > self.last_t || (s.t == self.last_t && !self.at_last_t.contains(&s.gpu_index))
    }
    fn observe(&mut self, s: &ResourceSample) {
        if s.t > self.last_t {
            self.last_t = s.t;
            self.at_last_t.clear();
        }
        if s.t == self.last_t {
            self.at_last_t.insert(s.gpu_index);
        }
    }
}

/// Keep only the samples `tail` has not seen, in order, up to the line cap.
fn accept_new(tail: &mut Tail, samples: &[ResourceSample]) -> Vec<ResourceSample> {
    let mut out = Vec::new();
    for s in samples {
        if tail.lines >= MAX_LINES * 2 {
            break;
        }
        if s.t <= 0 || !tail.accepts(s) {
            continue;
        }
        // A long run keeps being measured, ten times less often: one sample in ten from here on,
        // so the chart and the checks see the end of the run and not only its first hours.
        if tail.lines >= MAX_LINES && s.t != tail.last_t && s.t - tail.last_t < THIN_GAP_MS {
            continue;
        }
        tail.observe(s);
        tail.lines += 1;
        out.push(s.clone());
    }
    out
}

/// Append samples to the run's resources.jsonl and emit "run://resources".
/// Samples older than what is stored (e.g. a live log replayed from the start) are
/// dropped; nothing is appended past `MAX_LINES`.
pub fn append_samples(app: &AppHandle, st: &SharedState, run_id: &str, samples: &[ResourceSample]) {
    if samples.is_empty() || !compute::valid_run_id(run_id) {
        return;
    }
    let fresh = {
        let mut tails = TAILS.lock().unwrap();
        let tail = tails.entry(run_id.to_string()).or_insert_with(|| tail_of(&read_samples(st, run_id)));
        accept_new(tail, samples)
    };
    if fresh.is_empty() {
        return;
    }
    let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(samples_path(st, run_id)) else {
        return;
    };
    let mut buf = String::new();
    for s in &fresh {
        if let Ok(line) = serde_json::to_string(s) {
            buf.push_str(&line);
            buf.push('\n');
        }
    }
    let _ = f.write_all(buf.as_bytes());
    let _ = app.emit("run://resources", ResourceEvent { run_id: run_id.to_string(), samples: fresh });
}

/// Replace all samples of a run (a Kaggle run's full sample file arrived; it supersedes
/// the coarser live samples). Emits "run://resources" with EMPTY `samples` as a
/// "reload this run" signal, since appending the full set would duplicate a live view.
pub fn replace_samples(app: &AppHandle, st: &SharedState, run_id: &str, samples: &[ResourceSample]) {
    if !compute::valid_run_id(run_id) {
        return;
    }
    let mut sorted: Vec<ResourceSample> = samples.iter().filter(|s| s.t > 0).cloned().collect();
    sorted.sort_by_key(|s| (s.t, s.gpu_index));
    sorted.dedup_by(|a, b| a.t == b.t && a.gpu_index == b.gpu_index);
    sorted.truncate(MAX_LINES);
    let mut buf = String::new();
    for s in &sorted {
        if let Ok(line) = serde_json::to_string(s) {
            buf.push_str(&line);
            buf.push('\n');
        }
    }
    let path = samples_path(st, run_id);
    let tmp = path.with_extension("jsonl.tmp");
    let ok = std::fs::write(&tmp, buf.as_bytes()).is_ok() && std::fs::rename(&tmp, &path).is_ok();
    if !ok {
        let _ = std::fs::remove_file(&tmp);
        return;
    }
    TAILS.lock().unwrap().insert(run_id.to_string(), tail_of(&sorted));
    let _ = app.emit("run://resources", ResourceEvent { run_id: run_id.to_string(), samples: Vec::new() });
}

/// Forget append bookkeeping for a run (e.g. after it was deleted).
pub fn forget(run_id: &str) {
    TAILS.lock().unwrap().remove(run_id);
}

/// All samples of a run (empty if none). Unreadable lines are skipped.
pub fn read_samples(st: &SharedState, run_id: &str) -> Vec<ResourceSample> {
    if !compute::valid_run_id(run_id) {
        return Vec::new();
    }
    parse_lines(&std::fs::read_to_string(samples_path(st, run_id)).unwrap_or_default())
}

fn parse_lines(text: &str) -> Vec<ResourceSample> {
    text.lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .filter_map(|l| serde_json::from_str::<ResourceSample>(l).ok())
        .collect()
}

fn finite(v: Option<f64>) -> Option<f64> {
    v.filter(|f| f.is_finite())
}

fn is_gpu(s: &ResourceSample) -> bool {
    s.gpu_index.is_some() || finite(s.gpu_util).is_some() || finite(s.gpu_mem_mb).is_some()
}

#[derive(Default)]
struct Acc {
    sum: f64,
    n: usize,
    max: Option<f64>,
}

impl Acc {
    fn add(&mut self, v: Option<f64>) {
        if let Some(v) = finite(v) {
            self.sum += v;
            self.n += 1;
            self.max = Some(self.max.map_or(v, |m| m.max(v)));
        }
    }
    fn avg(&self) -> Option<f64> {
        (self.n > 0).then(|| self.sum / self.n as f64)
    }
}

/// Energy in Wh: trapezoid integration of power over time per GPU (by index), summed.
/// Segments with a missing reading or a gap above `MAX_ENERGY_GAP_MS` are skipped.
pub fn energy_wh(samples: &[ResourceSample]) -> Option<f64> {
    let mut per_gpu: BTreeMap<Option<u32>, Vec<(i64, f64)>> = BTreeMap::new();
    for s in samples.iter().filter(|s| is_gpu(s)) {
        if let Some(p) = finite(s.power_w) {
            per_gpu.entry(s.gpu_index).or_default().push((s.t, p));
        }
    }
    let mut total_ws = 0.0;
    let mut any = false;
    for pts in per_gpu.values_mut() {
        pts.sort_by_key(|p| p.0);
        for w in pts.windows(2) {
            let dt = w[1].0 - w[0].0;
            if dt <= 0 || dt > MAX_ENERGY_GAP_MS {
                continue;
            }
            total_ws += (w[0].1 + w[1].1) / 2.0 * (dt as f64 / 1000.0);
            any = true;
        }
    }
    any.then(|| total_ws / 3600.0)
}

/// Aggregate samples.
pub fn summarize(samples: &[ResourceSample]) -> ResourceSummary {
    let (mut cpu, mut ram) = (Acc::default(), Acc::default());
    let (mut util, mut mem, mut mem_total, mut power, mut temp) =
        (Acc::default(), Acc::default(), Acc::default(), Acc::default(), Acc::default());
    let mut gpu_name: Option<String> = None;
    let mut indexes: HashSet<Option<u32>> = HashSet::new();
    let mut gpu_samples = 0usize;
    for s in samples {
        cpu.add(s.cpu_pct);
        ram.add(s.ram_mb);
        if is_gpu(s) {
            gpu_samples += 1;
            indexes.insert(s.gpu_index);
            util.add(s.gpu_util);
            mem.add(s.gpu_mem_mb);
            mem_total.add(s.gpu_mem_total_mb);
            power.add(s.power_w);
            temp.add(s.temp_c);
            if gpu_name.is_none() {
                gpu_name = s.gpu_name.as_ref().map(|n| n.trim().to_string()).filter(|n| !n.is_empty());
            }
        }
    }
    let kind = if gpu_samples > 0 {
        "gpu"
    } else if cpu.n > 0 || ram.n > 0 {
        "cpu"
    } else {
        "none"
    };
    let has_gpu = gpu_samples > 0;
    ResourceSummary {
        kind: kind.into(),
        samples: samples.len(),
        avg_cpu_pct: cpu.avg(),
        peak_cpu_pct: cpu.max,
        peak_ram_mb: ram.max,
        gpu_name,
        gpu_count: if has_gpu { indexes.iter().filter(|i| i.is_some()).count().max(1) as u32 } else { 0 },
        avg_gpu_util: util.avg(),
        peak_gpu_util: util.max,
        peak_gpu_mem_mb: mem.max,
        gpu_mem_total_mb: mem_total.max,
        avg_power_w: power.avg(),
        peak_power_w: power.max,
        peak_temp_c: temp.max,
        energy_wh: if has_gpu { energy_wh(samples) } else { None },
    }
}

#[tauri::command]
pub fn get_run_resources(state: State<'_, SharedState>, id: String) -> CmdResult<RunResources> {
    let samples = read_samples(state.inner(), &id);
    let summary = summarize(&samples);
    Ok(RunResources { samples, summary })
}

// ---------- compute overview ----------

/// Milliseconds of [started_at, ended_at or now] inside [from, now].
fn run_ms_since(r: &Run, from: i64, now: i64) -> i64 {
    let Some(a) = r.started_at else { return 0 };
    let b = if r.is_terminal() { r.ended_at.unwrap_or(a) } else { now };
    (b.min(now) - a.max(from)).max(0)
}

fn duration_s(r: &Run, now: i64) -> Option<i64> {
    let a = r.started_at?;
    let b = if r.is_terminal() { r.ended_at? } else { now };
    (b >= a).then(|| (b - a) / 1000)
}

fn run_usage(st: &SharedState, r: &Run, now: i64) -> RunUsage {
    RunUsage {
        run_id: r.id.clone(),
        project_id: r.project_id.clone(),
        backend: r.backend.clone(),
        gpu: r.gpu,
        accelerator: compute::run_accelerator(r),
        status: r.status.clone(),
        duration_s: duration_s(r, now),
        ended_at: r.ended_at,
        summary: summarize(&read_samples(st, &r.id)),
    }
}

fn recent(st: &SharedState, runs: &[Run], backend: &str, now: i64) -> Vec<RunUsage> {
    let mut done: Vec<&Run> = runs.iter().filter(|r| r.backend == backend && r.is_terminal()).collect();
    done.sort_by_key(|r| std::cmp::Reverse(r.ended_at.unwrap_or(r.created_at)));
    done.into_iter().take(RECENT_PER_BACKEND).map(|r| run_usage(st, r, now)).collect()
}

/// Build the overview from runs and projects (no I/O except reading sample files).
fn build_overview(
    st: &SharedState,
    projects: &[db::Project],
    runs: &[Run],
    kaggle_configured: bool,
    now: i64,
) -> ComputeOverview {
    let week = compute::quota::week_start_ms(now);
    let by_project = projects
        .iter()
        .map(|p| {
            let mut u = ProjectUsage {
                project_id: p.id.clone(),
                name: p.name.clone(),
                default_backend: p.default_backend.clone(),
                ..Default::default()
            };
            for r in runs.iter().filter(|r| r.project_id == p.id) {
                let secs = run_ms_since(r, week, now) / 1000;
                match (r.backend.as_str(), r.gpu) {
                    ("local", _) => u.local_seconds_week += secs,
                    ("kaggle", true) => u.kaggle_gpu_seconds_week += secs,
                    ("kaggle", false) => u.kaggle_cpu_seconds_week += secs,
                    _ => {}
                }
                if r.created_at >= week {
                    u.runs_week += 1;
                }
                if !r.is_terminal() {
                    u.active_runs += 1;
                }
                u.last_run_at = Some(u.last_run_at.map_or(r.created_at, |t: i64| t.max(r.created_at)));
            }
            u
        })
        .collect();

    let of = |b: &'static str| runs.iter().filter(move |r| r.backend == b);
    let local = of("local").next().is_some().then(|| LocalOverview {
        active_runs: of("local").filter(|r| !r.is_terminal()).count() as u32,
        seconds_week: of("local").map(|r| run_ms_since(r, week, now)).sum::<i64>() / 1000,
        recent: recent(st, runs, "local", now),
    });
    let kaggle = (kaggle_configured || of("kaggle").next().is_some()).then(|| KaggleOverview {
        configured: kaggle_configured,
        quota: None,
        active_runs: of("kaggle").filter(|r| !r.is_terminal()).count() as u32,
        gpu_seconds_week: of("kaggle").filter(|r| r.gpu).map(|r| run_ms_since(r, week, now)).sum::<i64>() / 1000,
        cpu_seconds_week: of("kaggle").filter(|r| !r.gpu).map(|r| run_ms_since(r, week, now)).sum::<i64>() / 1000,
        recent: recent(st, runs, "kaggle", now),
    });
    ComputeOverview { local, kaggle, by_project }
}

#[tauri::command]
pub async fn compute_overview(state: State<'_, SharedState>) -> CmdResult<ComputeOverview> {
    let st = state.inner().clone();
    let mut ov = tokio::task::spawn_blocking(move || -> Result<ComputeOverview, String> {
        let projects = db::list_projects(&st).map_err(|e| e.to_string())?;
        let runs = compute::list_runs(&st, None).map_err(|e| e.to_string())?;
        let configured = crate::kaggle_auth::credentials(&st).is_some();
        Ok(build_overview(&st, &projects, &runs, configured, db::now_ms()))
    })
    .await
    .map_err(|e| e.to_string())??;
    if let Some(k) = ov.kaggle.as_mut() {
        let st = state.inner().clone();
        // Cached value when present (refreshed in the background when old); a first-ever
        // CLI call is not waited on for long.
        match tokio::time::timeout(std::time::Duration::from_secs(3), compute::quota::get_kaggle_quota(state)).await {
            Ok(Ok(q)) => k.quota = Some(q),
            Ok(Err(_)) => {}
            Err(_) => compute::quota::refresh_in_background(&st),
        }
    }
    Ok(ov)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn gpu(t: i64, idx: u32, util: f64, mem: f64, power: Option<f64>) -> ResourceSample {
        ResourceSample {
            t,
            source: "kaggle".into(),
            gpu_index: Some(idx),
            gpu_name: Some("Tesla T4".into()),
            gpu_util: Some(util),
            gpu_mem_mb: Some(mem),
            gpu_mem_total_mb: Some(15360.0),
            power_w: power,
            temp_c: Some(60.0 + idx as f64),
            ..Default::default()
        }
    }

    fn cpu(t: i64, pct: f64, ram: f64) -> ResourceSample {
        ResourceSample { t, source: "local".into(), cpu_pct: Some(pct), ram_mb: Some(ram), ..Default::default() }
    }

    #[test]
    fn empty_is_none() {
        let s = summarize(&[]);
        assert_eq!(s.kind, "none");
        assert_eq!(s.samples, 0);
        assert_eq!(s.gpu_count, 0);
        assert_eq!(s.energy_wh, None);
    }

    #[test]
    fn cpu_only() {
        let s = summarize(&[cpu(1000, 20.0, 500.0), cpu(3000, 40.0, 812.0), cpu(5000, f64::NAN, 700.0)]);
        assert_eq!(s.kind, "cpu");
        assert_eq!(s.samples, 3);
        assert_eq!(s.avg_cpu_pct, Some(30.0));
        assert_eq!(s.peak_cpu_pct, Some(40.0));
        assert_eq!(s.peak_ram_mb, Some(812.0));
        assert_eq!(s.gpu_count, 0);
        assert_eq!(s.avg_gpu_util, None);
        assert_eq!(s.energy_wh, None);
    }

    #[test]
    fn two_gpus() {
        let v = vec![
            gpu(0, 0, 50.0, 1000.0, Some(60.0)),
            gpu(0, 1, 70.0, 9100.0, Some(40.0)),
            gpu(10_000, 0, 60.0, 1200.0, Some(60.0)),
            gpu(10_000, 1, 80.0, 9000.0, None),
        ];
        let s = summarize(&v);
        assert_eq!(s.kind, "gpu");
        assert_eq!(s.gpu_count, 2);
        assert_eq!(s.gpu_name.as_deref(), Some("Tesla T4"));
        assert_eq!(s.avg_gpu_util, Some(65.0));
        assert_eq!(s.peak_gpu_util, Some(80.0));
        assert_eq!(s.peak_gpu_mem_mb, Some(9100.0));
        assert_eq!(s.gpu_mem_total_mb, Some(15360.0));
        assert_eq!(s.avg_power_w, Some(160.0 / 3.0));
        assert_eq!(s.peak_power_w, Some(60.0));
        assert_eq!(s.peak_temp_c, Some(61.0));
        // GPU 0: 60 W for 10 s = 600 J; GPU 1 has one power reading, nothing to integrate.
        let e = s.energy_wh.unwrap();
        assert!((e - 600.0 / 3600.0).abs() < 1e-9, "{e}");
    }

    #[test]
    fn trapezoid_and_gaps() {
        // 0 W -> 100 W over 36 s: average 50 W * 36 s = 1800 J = 0.5 Wh.
        let v = vec![gpu(0, 0, 0.0, 0.0, Some(0.0)), gpu(36_000, 0, 0.0, 0.0, Some(100.0))];
        assert!((energy_wh(&v).unwrap() - 0.5).abs() < 1e-9);
        // A 10 min gap is not integrated; unsorted input is fine.
        let v = vec![
            gpu(1_000_000, 0, 0.0, 0.0, Some(100.0)),
            gpu(0, 0, 0.0, 0.0, Some(100.0)),
            gpu(36_000, 0, 0.0, 0.0, Some(100.0)),
        ];
        assert!((energy_wh(&v).unwrap() - 1.0).abs() < 1e-9);
        assert_eq!(energy_wh(&[gpu(0, 0, 0.0, 0.0, None)]), None);
    }

    #[test]
    fn gpu_without_index_counts_one() {
        let mut g = gpu(0, 0, 10.0, 10.0, None);
        g.gpu_index = None;
        let s = summarize(&[g, cpu(0, 5.0, 100.0)]);
        assert_eq!(s.kind, "gpu");
        assert_eq!(s.gpu_count, 1);
        assert_eq!(s.avg_cpu_pct, Some(5.0));
    }

    #[test]
    fn bad_lines_skipped() {
        let text = format!(
            "{}\nnot json\n\n{{\"t\":5,\"source\":\"local\",\"cpuPct\":3}}\n",
            serde_json::to_string(&cpu(1, 2.0, 3.0)).unwrap()
        );
        let v = parse_lines(&text);
        assert_eq!(v.len(), 2);
        assert_eq!(v[1].cpu_pct, Some(3.0));
        assert_eq!(v[1].ram_mb, None);
    }

    #[test]
    fn replayed_samples_are_dropped() {
        let mut tail = Tail { last_t: i64::MIN, ..Default::default() };
        let first = vec![gpu(1, 0, 1.0, 1.0, None), gpu(1, 1, 1.0, 1.0, None), gpu(2, 0, 1.0, 1.0, None)];
        assert_eq!(accept_new(&mut tail, &first).len(), 3);
        // A reconnect replays everything, then continues.
        let replay = vec![gpu(1, 0, 1.0, 1.0, None), gpu(2, 0, 1.0, 1.0, None), gpu(2, 1, 1.0, 1.0, None), gpu(3, 0, 1.0, 1.0, None)];
        let got = accept_new(&mut tail, &replay);
        assert_eq!(got.iter().map(|s| (s.t, s.gpu_index)).collect::<Vec<_>>(), vec![(2, Some(1)), (3, Some(0))]);
        // Cap.
        let mut full = Tail { lines: MAX_LINES, last_t: 0, ..Default::default() };
        assert!(accept_new(&mut full, &[cpu(10, 1.0, 1.0)]).is_empty());
    }

    fn run(id: &str, backend: &str, gpu: bool, status: &str, started: Option<i64>, ended: Option<i64>) -> Run {
        Run {
            id: id.into(),
            project_id: "p1".into(),
            chat_id: None,
            backend: backend.into(),
            command: "python x.py".into(),
            status: status.into(),
            exit_code: None,
            external_url: None,
            handle: serde_json::json!({}),
            metrics: Default::default(),
            note: None,
            gpu,
            created_at: started.unwrap_or(0),
            started_at: started,
            ended_at: ended,
            facts: None,
        }
    }

    #[test]
    fn week_clipping() {
        let now = 1_000_000;
        assert_eq!(run_ms_since(&run("a", "local", false, "succeeded", Some(100), Some(600)), 0, now), 500);
        // Started before the week: only the part inside counts.
        assert_eq!(run_ms_since(&run("a", "local", false, "succeeded", Some(100), Some(600)), 400, now), 200);
        // Active: until now.
        assert_eq!(run_ms_since(&run("a", "kaggle", true, "running", Some(999_000), None), 0, now), 1000);
        // Never started.
        assert_eq!(run_ms_since(&run("a", "kaggle", true, "queued", None, None), 0, now), 0);
        assert_eq!(duration_s(&run("a", "local", false, "failed", Some(0), Some(61_500)), now), Some(61));
    }
}
