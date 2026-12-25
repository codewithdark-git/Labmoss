//! What a run's own numbers say about how it is going: a loss that is not a number, one that climbs,
//! overfitting, a run that does not learn, a GPU that waits. Plain arithmetic, so it costs no model
//! request and can watch every run. The run page, the agents and the side chat all read it.
use std::collections::{HashMap, HashSet};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, State};

use crate::compute::resources::{self, ResourceSample};
use crate::compute::{self, MetricPoint, Run};
use crate::state::SharedState;

const LOG_BYTES: u64 = 16_000;
/// A running run is looked at this often at most.
const CHECK_EVERY: Duration = Duration::from_secs(20);

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Finding {
    /// "stop": going on wastes the time. "warn": look at it. "info": good to know.
    pub level: &'static str,
    pub kind: &'static str,
    pub title: String,
    pub detail: String,
    pub hint: &'static str,
}

fn is_val(k: &str) -> bool {
    ["val", "eval", "test", "dev"].iter().any(|p| k.split(['_', '/', '-', '.', ' ']).any(|w| w == *p || (*p == "val" && w.starts_with("valid"))))
}

fn is_loss(k: &str) -> bool {
    k.contains("loss") || k.split(['_', '/', '-', '.', ' ']).any(|w| matches!(w, "nll" | "perplexity" | "ppl"))
}

pub(crate) fn is_score(k: &str) -> bool {
    ["acc", "f1", "auc", "bleu", "rouge", "iou", "map", "recall", "precision"].iter().any(|p| k.split(['_', '/', '-', '.', ' ']).any(|w| w.starts_with(p)))
}

fn median(v: &[f64]) -> f64 {
    let mut v = v.to_vec();
    v.sort_by(f64::total_cmp);
    match v.len() {
        0 => f64::NAN,
        n if n % 2 == 1 => v[n / 2],
        n => (v[n / 2 - 1] + v[n / 2]) / 2.0,
    }
}

fn n(v: f64) -> String {
    let a = v.abs();
    if a != 0.0 && !(0.001..1e5).contains(&a) { format!("{v:.2e}") } else { format!("{:.4}", v).trim_end_matches('0').trim_end_matches('.').to_string() }
}

fn at(p: &MetricPoint) -> String {
    if p.step.is_finite() { format!("step {}", n(p.step)) } else { "an earlier point".into() }
}

/// Points per metric, in the order the metrics first appeared.
fn series(points: &[MetricPoint]) -> Vec<(String, Vec<&MetricPoint>)> {
    let mut order: Vec<(String, Vec<&MetricPoint>)> = Vec::new();
    let mut at: HashMap<&str, usize> = HashMap::new();
    for p in points.iter().filter(|p| p.value.is_finite()) {
        let i = *at.entry(p.key.as_str()).or_insert_with(|| {
            order.push((p.key.clone(), Vec::new()));
            order.len() - 1
        });
        order[i].1.push(p);
    }
    order
}

/// A metric line whose loss is NaN or infinite. JSON has no such numbers, so these lines never
/// reach the metrics.
pub fn broken_line(text: &str) -> Option<&str> {
    static BAD: LazyLock<regex::Regex> =
        LazyLock::new(|| regex::Regex::new(r#"(?i)["']?([\w/ .-]*loss[\w/ .-]*)["']?\s*[:=]\s*["']?(-?nan|[+-]?inf(inity)?)\b"#).unwrap());
    // "best_val_loss = inf" is how a script starts its record of the best value, not a broken loss.
    const RECORD: &[&str] = &["best", "min", "lowest", "prev", "patience", "threshold", "target", "stop"];
    text.lines().rev().map(str::trim).find(|l| {
        BAD.captures_iter(l).any(|c| {
            let key = c[1].to_lowercase();
            // Infinity is a start value for records; NaN is never one.
            c[2].to_lowercase().contains("nan") || !RECORD.iter().any(|w| key.contains(w))
        })
    })
}

/// The run ended with a loss that was not a number: no loss with a real value came after it.
pub fn ended_broken(log: &str) -> bool {
    let Some(bad) = broken_line(log) else { return false };
    let at = bad.as_ptr() as usize - log.as_ptr() as usize + bad.len();
    !log[at..].lines().filter_map(compute::parse_metric_line).any(|(_, kv)| kv.iter().any(|(k, _)| k.to_lowercase().contains("loss")))
}

pub fn findings(points: &[MetricPoint], samples: &[ResourceSample], log: &str, running: bool, now: i64) -> Vec<Finding> {
    let mut out = Vec::new();
    if let Some(l) = broken_line(log) {
        out.push(Finding {
            level: "stop",
            kind: "nan",
            title: "The loss is not a number any more".into(),
            detail: format!("The log says: {}", l.chars().take(200).collect::<String>()),
            hint: "Training cannot recover from this. Stop it, lower the learning rate, clip gradients, and check the data for empty or infinite values.",
        });
    }
    let all = series(points);
    let mut train_falling = false;
    for (key, s) in all.iter().filter(|(k, _)| is_loss(&k.to_lowercase()) && !is_val(&k.to_lowercase())) {
        let v: Vec<f64> = s.iter().map(|p| p.value).collect();
        if v.len() < 20 {
            continue;
        }
        let w = (v.len() / 20).clamp(5, 50);
        let (first, last) = (median(&v[..w]), median(&v[v.len() - w..]));
        let (mut best, mut best_at) = (f64::INFINITY, 0);
        for (i, c) in v.chunks(w).enumerate().filter(|(_, c)| c.len() == w) {
            let m = median(c);
            if m < best {
                (best, best_at) = (m, i * w);
            }
        }
        train_falling |= last <= best * 1.02;
        let spread = (first - best).abs().max(best.abs() * 0.1);
        if last > first && last > best + 2.0 * spread && last > 0.0 {
            out.push(Finding {
                level: "stop",
                kind: "diverging",
                title: format!("{key} is climbing instead of falling"),
                detail: format!("It started near {}, was lowest near {} ({}), and is now near {}.", n(first), n(best), at(s[best_at]), n(last)),
                hint: "Stop it and go back to the best checkpoint with a lower learning rate, a warmup or gradient clipping.",
            });
        } else if v.len() >= 40 {
            let half = v.len() / 2;
            let (a, b) = (median(&v[half..half + half / 2]), median(&v[half + half / 2..]));
            let moved = (a - b) / a.abs().max(1e-12);
            let learned = (first - last) / first.abs().max(1e-12);
            if learned < 0.02 {
                out.push(Finding {
                    level: "warn",
                    kind: "not_learning",
                    title: format!("{key} has hardly moved"),
                    detail: format!("From {} to {} in {} points.", n(first), n(last), v.len()),
                    hint: "Check that the optimizer gets the model's parameters, that labels match inputs, and try a higher learning rate on a few hundred examples.",
                });
            } else if moved.abs() < 0.005 {
                out.push(Finding {
                    level: "info",
                    kind: "plateau",
                    title: format!("{key} has levelled off near {}", n(last)),
                    detail: "The last quarter of the run improved it by less than 0.5%.".into(),
                    hint: "More steps at this learning rate will change little. Lower the rate, or end the run here.",
                });
            }
        }
    }
    for (key, s) in &all {
        let k = key.to_lowercase();
        if is_loss(&k) && is_val(&k) && s.len() >= 4 {
            let (i, best) = s.iter().enumerate().min_by(|a, b| a.1.value.total_cmp(&b.1.value)).map(|(i, p)| (i, *p)).expect("not empty");
            let since = s.len() - 1 - i;
            let last = median(&s[s.len() - 2..].iter().map(|p| p.value).collect::<Vec<_>>());
            let worse = (last - best.value) / best.value.abs().max(1e-12);
            if since >= 3 && worse >= 0.05 {
                out.push(Finding {
                    level: if since >= 5 && worse >= 0.2 { "stop" } else { "warn" },
                    kind: "overfitting",
                    title: format!("{key} has been getting worse since {}", at(best)),
                    detail: format!(
                        "Its best was {}; it is now near {} ({}% worse), {since} evaluations later{}.",
                        n(best.value),
                        n(last),
                        (worse * 100.0).round(),
                        if train_falling { ", while the training loss still falls: the model is memorizing" } else { "" }
                    ),
                    hint: "Use the checkpoint from its best point. For the next run: early stopping, more data or augmentation, dropout or weight decay.",
                });
            }
        }
        if is_score(&k) && s.len() >= 5 && s.iter().all(|p| p.value == s[0].value) && s[0].value < 0.95 {
            out.push(Finding {
                level: "warn",
                kind: "stuck_score",
                title: format!("{key} is exactly {} every time", n(s[0].value)),
                detail: format!("{} measurements, all the same.", s.len()),
                hint: "Often the model predicts one class, or the evaluation does not use the trained weights. Print a few predictions to be sure.",
            });
        }
    }
    if running {
        let mut times: Vec<i64> = points.iter().map(|p| p.t).collect();
        times.sort_unstable();
        times.dedup();
        if times.len() >= 5 {
            let mut gaps: Vec<f64> = times.windows(2).map(|w| (w[1] - w[0]) as f64).collect();
            let usual = median(&std::mem::take(&mut gaps));
            let quiet = (now - times[times.len() - 1]) as f64;
            if quiet > 5.0 * 60e3 && quiet > usual * 10.0 {
                out.push(Finding {
                    level: "warn",
                    kind: "silent",
                    title: format!("No new numbers for {} minutes", (quiet / 60e3).round()),
                    detail: format!("They usually come every {} seconds.", (usual / 1e3).round().max(1.0)),
                    hint: "It may be saving, evaluating or hanging. Look at the end of the log.",
                });
            }
        }
        let gpu: Vec<f64> = samples.iter().rev().filter_map(|s| s.gpu_util).take(20).collect();
        if gpu.len() == 20 && !points.is_empty() && gpu.iter().sum::<f64>() / 20.0 < 15.0 {
            out.push(Finding {
                level: "warn",
                kind: "gpu_idle",
                title: "The GPU is mostly waiting".into(),
                detail: format!("It averaged {}% over the last {} samples.", n((gpu.iter().sum::<f64>() / 2.0).round() / 10.0), gpu.len()),
                hint: "Check that the model and batches are on the GPU, then raise num_workers or the batch size, or tokenize the data beforehand.",
            });
        }
    }
    if let Some(s) = samples.iter().rev().find(|s| s.gpu_mem_total_mb.is_some_and(|t| t > 0.0 && s.gpu_mem_mb.unwrap_or(0.0) / t >= 0.97)) {
        out.push(Finding {
            level: "info",
            kind: "gpu_memory",
            title: "GPU memory is almost full".into(),
            detail: format!("{} of {} MB in use.", n(s.gpu_mem_mb.unwrap_or(0.0).round()), n(s.gpu_mem_total_mb.unwrap_or(0.0).round())),
            hint: "A longer sequence or a larger evaluation batch can end the run. Lower the batch size or use gradient accumulation.",
        });
    }
    out.sort_by_key(|f| match f.level { "stop" => 0, "warn" => 1, _ => 2 });
    out
}

/// Blocking: reads the run's metrics, samples and log.
pub fn of_run(st: &SharedState, run: &Run) -> Vec<Finding> {
    let log = compute::log_tail(st, &run.id, LOG_BYTES);
    findings(&compute::read_metrics(st, &run.id), &resources::read_samples(st, &run.id), &log, run.status == "running", crate::db::now_ms())
}

pub fn text(f: &[Finding]) -> String {
    f.iter().map(|f| format!("[{}] {}. {} {}", f.level, f.title, f.detail, f.hint)).collect::<Vec<_>>().join("\n")
}

/// The curves as a small table: up to `rows` points per metric, evenly spread, with the best one.
pub fn curves(points: &[MetricPoint], rows: usize) -> String {
    let mut out = String::new();
    for (key, s) in series(points).into_iter().filter(|(k, _)| k != "epoch").take(12) {
        let k = key.to_lowercase();
        let pick: Vec<&&MetricPoint> = if s.len() <= rows { s.iter().collect() } else { (0..rows).map(|i| &s[i * (s.len() - 1) / (rows - 1)]).collect() };
        let line = pick.iter().map(|p| if p.step.is_finite() { format!("{}:{}", n(p.step), n(p.value)) } else { n(p.value) }).collect::<Vec<_>>().join(" ");
        let by = |a: &&&MetricPoint, b: &&&MetricPoint| a.value.total_cmp(&b.value);
        let best = if is_loss(&k) { s.iter().min_by(by).map(|p| ("lowest", p)) } else if is_score(&k) { s.iter().max_by(by).map(|p| ("highest", p)) } else { None };
        let best = best.map(|(w, p)| format!("; {w} {} at {}", n(p.value), at(p))).unwrap_or_default();
        out.push_str(&format!("{key} ({} points{best}): {line}\n", s.len()));
    }
    out
}

/// Everything there is to judge a run by. Blocking.
pub fn report(st: &SharedState, run: &Run) -> String {
    let mut s = compute::describe(st, run);
    let points = compute::read_metrics(st, &run.id);
    if !points.is_empty() {
        s.push_str(&format!("\n--- curves (step:value) ---\n{}", curves(&points, 24)));
    }
    let samples = resources::read_samples(st, &run.id);
    if !samples.is_empty() {
        s.push_str(&format!("\n--- hardware ---\n{}\n", serde_json::to_string(&resources::summarize(&samples)).unwrap_or_default()));
    }
    let others: Vec<String> = compute::list_runs(st, Some(&run.project_id))
        .unwrap_or_default()
        .iter()
        .filter(|r| r.id != run.id && !r.metrics.is_empty())
        .take(6)
        .map(|r| format!("{} [{}] {} | {} | {}", r.id, r.status, compute::run_label(r).unwrap_or_default(), r.command, serde_json::Value::Object(r.metrics.clone())))
        .collect();
    if !others.is_empty() {
        s.push_str(&format!("\n--- other runs of this project, newest first ---\n{}\n", others.join("\n")));
    }
    s
}

static CHECKED: LazyLock<Mutex<HashMap<String, Instant>>> = LazyLock::new(Default::default);
static TOLD: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(Default::default);

/// Called with new log text of a run: tells its chat, once per problem, when going on is a waste.
pub fn watch(app: &AppHandle, st: &SharedState, run_id: &str, broken: bool) {
    {
        let mut c = CHECKED.lock().unwrap_or_else(|e| e.into_inner());
        if !broken && c.get(run_id).is_some_and(|t| t.elapsed() < CHECK_EVERY) {
            return;
        }
        c.retain(|_, t| t.elapsed() < Duration::from_secs(3600));
        c.insert(run_id.to_string(), Instant::now());
    }
    let Ok(run) = compute::get_run(st, run_id) else { return };
    let Some(chat) = run.chat_id.as_deref().filter(|_| run.status == "running") else { return };
    for f in of_run(st, &run).into_iter().filter(|f| f.level == "stop") {
        let key = format!("health:{}:{}", run.id, f.kind);
        if !TOLD.lock().unwrap_or_else(|e| e.into_inner()).insert(key.clone()) {
            continue;
        }
        // In an AutoResearch loop nobody is watching: a run that cannot recover only burns time and GPU
        // quota until it ends, so it is stopped and the agent goes on with the next idea.
        let unattended = f.kind == "nan" && crate::db::get_chat(st, chat).is_ok_and(|c| c.autoresearch);
        let mut message = format!("{}. {} {}", f.title, f.detail, f.hint);
        if unattended {
            message.push_str(" Labmoss stopped the run, because AutoResearch is on and it could not recover. Record it as a crash and fix the cause before the next run.");
            let (app, st, id) = (app.clone(), st.clone(), run.id.clone());
            tauri::async_runtime::spawn(async move {
                if let Err(e) = compute::cancel_run(app, st, &id).await {
                    eprintln!("[health] could not stop {id}: {e:#}");
                }
            });
        }
        let payload = serde_json::json!({
            "runId": run.id, "backend": run.backend, "title": f.title, "message": message,
        });
        let _ = compute::add_notice(app, st, chat, Some(&run.id), "attention", payload, &key);
    }
}

/// A run of an AutoResearch loop is asked about after this long at the earliest.
const LONG_RUN_MS: i64 = 10 * 60_000;

/// How often a run has outgrown the longest finished one: 0 not yet, 1 at three times its length (and at
/// least ten minutes), then once more each time it has doubled.
fn outgrown(elapsed_ms: i64, longest_ms: i64) -> u32 {
    let limit = (3 * longest_ms).max(LONG_RUN_MS);
    if elapsed_ms < limit { 0 } else { (elapsed_ms / limit).ilog2() + 1 }
}

/// Wakes an AutoResearch loop that waits for a run far longer than its others. Nobody is there to notice a
/// script that would search until the morning. Whether to stop it stays the agent's choice: long training
/// can be meant.
pub fn watch_long_runs(app: &AppHandle, st: &SharedState) {
    let now = crate::db::now_ms();
    for run in compute::list_active_runs(st).unwrap_or_default() {
        let (Some(chat), Some(started), true) = (run.chat_id.as_deref(), run.started_at, run.status == "running") else { continue };
        if now - started < LONG_RUN_MS || !crate::db::get_chat(st, chat).is_ok_and(|c| c.autoresearch) {
            continue;
        }
        let longest = compute::list_runs(st, Some(&run.project_id))
            .unwrap_or_default()
            .iter()
            .filter(|r| r.is_terminal() && r.chat_id.as_deref() == Some(chat))
            .filter_map(|r| Some(r.ended_at? - r.started_at?))
            .max()
            .unwrap_or(0);
        let times = outgrown(now - started, longest);
        let key = format!("health:{}:long:{times}", run.id);
        if times == 0 || !TOLD.lock().unwrap_or_else(|e| e.into_inner()).insert(key.clone()) {
            continue;
        }
        let dur = |ms: i64| crate::outbox::fmt_duration(ms / 1000);
        let before = if longest > 0 { format!("the longest run before it took {}", dur(longest)) } else { "it is the first run".into() };
        let payload = serde_json::json!({
            "runId": run.id, "backend": run.backend, "command": run.command,
            "title": format!("Run {} is still going after {}", run.id, dur(now - started)),
            "message": format!("It has run for {} and {before}. Nobody is there to stop it. Judge from its output below when it will end. If you cannot \
                tell, or it is not worth the time, call stop_run and do it with less work. If it is worth it, call wait_for_run again.", dur(now - started)),
            "logTail": compute::log_tail(st, &run.id, 2000),
        });
        let _ = compute::add_notice(app, st, chat, Some(&run.id), "attention", payload, &key);
    }
}

#[tauri::command]
pub async fn run_health(state: State<'_, SharedState>, id: String) -> Result<Vec<Finding>, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || compute::get_run(&st, &id).map(|r| of_run(&st, &r)).map_err(|e| format!("{e:#}")))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn curve(key: &str, v: impl IntoIterator<Item = f64>) -> Vec<MetricPoint> {
        v.into_iter().enumerate().map(|(i, value)| MetricPoint { step: (i * 10) as f64, key: key.into(), value, t: i as i64 * 1000 }).collect()
    }
    fn kinds(p: &[MetricPoint]) -> Vec<(&'static str, &'static str)> {
        findings(p, &[], "", false, 0).iter().map(|f| (f.level, f.kind)).collect()
    }
    /// The same small noise every time.
    fn noise(i: usize) -> f64 {
        [0.03, -0.05, 0.01, 0.04, -0.02, -0.04, 0.05][i % 7]
    }

    #[test]
    fn a_healthy_run_has_no_findings() {
        let mut p = curve("loss", (0..200).map(|i| 2.5 * (-(i as f64) / 80.0).exp() + 0.3 + noise(i)));
        p.extend(curve("val_loss", (0..10).map(|i| 2.0 - i as f64 * 0.1)));
        p.extend(curve("val_acc", (0..10).map(|i| 0.5 + i as f64 * 0.03)));
        assert_eq!(kinds(&p), vec![]);
    }

    #[test]
    fn a_run_is_asked_about_when_it_outgrows_the_others() {
        let min = |m: i64| m * 60_000;
        assert_eq!(outgrown(min(9), 0), 0);
        assert_eq!(outgrown(min(10), min(1)), 1);
        assert_eq!(outgrown(min(19), min(1)), 1);
        assert_eq!(outgrown(min(20), min(1)), 2);
        assert_eq!(outgrown(min(41), min(1)), 3);
        // Hours are normal where the runs before took an hour.
        assert_eq!(outgrown(min(170), min(60)), 0);
        assert_eq!(outgrown(min(180), min(60)), 1);
    }

    #[test]
    fn a_climbing_loss_says_stop() {
        let v = (0..100).map(|i| if i < 50 { 2.0 - i as f64 * 0.02 } else { 1.0 + (i - 50) as f64 * 0.2 });
        assert_eq!(kinds(&curve("train_loss", v)), vec![("stop", "diverging")]);
        // One spike is not divergence.
        let spike = (0..100).map(|i| if i == 60 { 30.0 } else { 2.0 - i as f64 * 0.015 });
        assert_eq!(kinds(&curve("loss", spike)), vec![]);
    }

    #[test]
    fn overfitting_needs_several_worse_evaluations() {
        let mut p = curve("loss", (0..100).map(|i| 2.0 - i as f64 * 0.019));
        p.extend(curve("eval/loss", [1.5, 1.2, 1.0, 1.1, 1.2, 1.3, 1.4, 1.5]));
        let f = findings(&p, &[], "", false, 0);
        assert_eq!((f[0].level, f[0].kind), ("stop", "overfitting"));
        assert!(f[0].title.contains("step 20") && f[0].detail.contains("memorizing"), "{f:?}");
        assert_eq!(kinds(&curve("val_loss", [1.5, 1.2, 1.0, 1.02, 1.01, 1.0])), vec![]);
    }

    #[test]
    fn a_flat_loss_and_a_stuck_score() {
        assert_eq!(kinds(&curve("loss", (0..60).map(|i| 0.693 + noise(i) * 0.01))), vec![("warn", "not_learning")]);
        assert_eq!(kinds(&curve("val_acc", [0.1; 6])), vec![("warn", "stuck_score")]);
    }

    #[test]
    fn a_loss_that_is_not_a_number() {
        for l in [r#"::lf:: {"step": 40, "loss": NaN}"#, "step 40 train_loss=nan", r#"{'loss': inf}"#] {
            assert!(broken_line(&format!("ok\n{l}\nmore")).is_some(), "{l}");
        }
        for l in [r#"::lf:: {"step": 40, "loss": 0.5}"#, "loss: information", "nan values were dropped before the loss"] {
            assert!(broken_line(l).is_none(), "{l}");
        }
        // How scripts start their record of the best value is not a broken loss; NaN always is.
        for l in ["best_val_loss = inf", "min loss: Infinity", "early stop threshold loss=inf", "prev_best_loss: inf"] {
            assert!(broken_line(l).is_none(), "{l}");
        }
        for l in ["best_val_loss = nan", "epoch 3 best_loss=inf loss=nan"] {
            assert!(broken_line(l).is_some(), "{l}");
        }
    }

    #[test]
    fn silence_and_an_idle_gpu_count_only_while_running() {
        let p = curve("loss", (0..10).map(|i| 1.0 - i as f64 * 0.05));
        let idle = vec![ResourceSample { gpu_util: Some(3.0), ..Default::default() }; 20];
        let f = |running| findings(&p, &idle, "", running, 9_000 + 10 * 60_000).iter().map(|f| f.kind).collect::<Vec<_>>();
        assert_eq!(f(true), vec!["silent", "gpu_idle"]);
        assert!(f(false).is_empty());
    }

    #[test]
    fn curves_keep_the_ends_and_the_best() {
        let t = curves(&curve("val_loss", (0..101).map(|i| (i as f64 - 60.0).abs())), 5);
        assert_eq!(t, "val_loss (101 points; lowest 0 at step 600): 0:60 250:35 500:10 750:15 1000:40\n");
    }
}

#[cfg(test)]
mod diverged_tests {
    use super::ended_broken;

    #[test]
    fn a_run_that_ends_in_nan_is_told_from_one_that_recovered() {
        assert!(ended_broken("::lf:: {\"step\": 1, \"loss\": 0.5}\n::lf:: {\"step\": 2, \"loss\": NaN}\ndone\n"));
        assert!(ended_broken("epoch 3 loss: nan\nsaved\n"));
        assert!(!ended_broken("::lf:: {\"step\": 2, \"loss\": NaN}\n::lf:: {\"step\": 3, \"loss\": 0.4}\n"));
        assert!(!ended_broken("best_val_loss = inf\n::lf:: {\"step\": 3, \"loss\": 0.4}\n") && !ended_broken("all good\n"));
    }
}
