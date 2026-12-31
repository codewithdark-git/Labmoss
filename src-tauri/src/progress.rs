//! Where a run is right now, the same for Kaggle and this PC: the stage, the step, how long it
//! took and how long is left. Read from the run record and its log, so the agent's answer to
//! "how is it going" and the run card on screen can never disagree.
use serde::Serialize;
use tauri::State;

use crate::compute::{self, Run};
use crate::state::SharedState;

const LOG_BYTES: u64 = 16_000;
const TAIL_LINES: usize = 4;

/// The note a Kaggle run carries while its output is fetched.
pub const FETCHING_NOTE: &str = "Downloading the results from Kaggle";

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    /// "preparing" | "queued" | "running" | "finishing" | "done"
    pub stage: &'static str,
    /// Why it is not running yet, or what it is doing around the run itself.
    pub reason: Option<String>,
    pub step: Option<f64>,
    pub total: Option<f64>,
    /// Where a resumed run started: the steps before it were done by the stopped run.
    pub from: Option<f64>,
    /// "step" | "epoch"
    pub unit: &'static str,
    pub elapsed_ms: Option<i64>,
    /// Only when the script reports a total.
    pub left_ms: Option<i64>,
    /// The last lines of the log, without metric and Labmoss lines.
    pub tail: Vec<String>,
}

fn num(o: &serde_json::Map<String, serde_json::Value>, keys: &[&str]) -> Option<f64> {
    keys.iter().find_map(|k| o.get(*k).and_then(|v| v.as_f64())).filter(|v| v.is_finite() && *v >= 0.0)
}

/// (position, total, unit, seconds left) from the newest line that says so: a metric line with
/// a total, or a tqdm bar. A metric line without one still gives the step.
fn position(log: &str) -> Option<(f64, Option<f64>, &'static str, Option<i64>)> {
    static BAR: once_cell::sync::Lazy<regex::Regex> =
        once_cell::sync::Lazy::new(|| regex::Regex::new(r"(\d{1,3})%\|[^|]*\|\s*([\d.]+)([kM]?)/([\d.]+)([kM]?)\s*\[[\d:]+<([\d:]+)").unwrap());
    let mut step_only = None;
    for line in log.rsplit(['\n', '\r']).map(str::trim).filter(|l| !l.is_empty()) {
        let payload = line.find("::lf::").map(|i| &line[i + 6..]).or_else(|| line.find("::orx::").map(|i| &line[i + 7..]));
        if let Some(o) = payload.and_then(|p| serde_json::from_str::<serde_json::Value>(&crate::compute::plain_json(p.trim())).ok()).and_then(|v| v.as_object().cloned()) {
            let step = num(&o, &["step", "global_step"]);
            let total = num(&o, &["of", "total_steps", "max_steps", "total"]);
            if let (Some(s), Some(t)) = (step, total.filter(|t| *t > 0.0)) {
                return Some((s, Some(t), "step", None));
            }
            if let (Some(e), Some(t)) = (num(&o, &["epoch"]), num(&o, &["epochs", "num_epochs", "total_epochs"]).filter(|t| *t > 0.0)) {
                return Some((e, Some(t), "epoch", None));
            }
            step_only = step_only.or(step);
            continue;
        }
        if let Some(c) = BAR.captures(line) {
            let n = |v: &str, unit: &str| v.parse::<f64>().ok().map(|x| x * match unit { "k" => 1e3, "M" => 1e6, _ => 1.0 });
            let left = c[6].split(':').try_fold(0i64, |a, p| p.parse::<i64>().ok().map(|v| a * 60 + v));
            if let (Some(s), Some(t)) = (n(&c[2], &c[3]), n(&c[4], &c[5]).filter(|t| *t > 1.0)) {
                // A bar on its own line belongs to whatever loop is running, so it counts only
                // when the script reports no steps itself.
                return Some(match step_only {
                    Some(s) => (s, None, "step", None),
                    None => (s, Some(t), "step", left),
                });
            }
        }
    }
    step_only.map(|s| (s, None, "step", None))
}

fn tail(log: &str) -> Vec<String> {
    let mut v: Vec<String> = log
        .rsplit('\n')
        // A progress bar redraws one line with carriage returns: only its last state counts.
        .map(|l| l.trim_end().rsplit('\r').next().unwrap_or("").trim_end().to_string())
        .filter(|l| !l.trim().is_empty() && !l.contains("::lf") && !l.contains("::orx::") && !crate::compute::is_own_line(l))
        .take(TAIL_LINES)
        .map(|l| l.chars().take(240).collect())
        .collect();
    v.reverse();
    v
}

/// What a local run is doing before it starts: its latest Labmoss log line, in plain words.
fn preparing_step(log: &str) -> String {
    let last = log.lines().rev().find_map(|l| {
        crate::compute::LOG_TAGS.iter().find_map(|t| l.trim().strip_prefix(t)).map(str::trim).filter(|s| !s.is_empty())
    });
    match last {
        Some(s) => {
            let mut c = s.chars();
            c.next().map(|f| f.to_uppercase().collect::<String>() + c.as_str()).unwrap_or_default()
        }
        None => "Getting ready to start on this PC".to_string(),
    }
}

pub fn of(run: &Run, log: &str, now: i64) -> Progress {
    // The note is the backend's own status text unless it still holds the name given at launch.
    let label = run.handle.get("label").and_then(|v| v.as_str()).map(str::trim);
    let note = run.note.as_deref().map(str::trim).filter(|n| !n.is_empty() && Some(*n) != label);
    let stage = match run.status.as_str() {
        "submitting" => "preparing",
        "waiting_user" | "queued" => "queued",
        _ if run.is_terminal() => "done",
        _ if note == Some(FETCHING_NOTE) => "finishing",
        _ => "running",
    };
    let reason = match stage {
        "preparing" if run.backend == "kaggle" => Some("Packing the code and sending it to Kaggle".to_string()),
        "preparing" => Some(preparing_step(log)),
        "queued" | "finishing" => note.map(str::to_string),
        // Asked to stop, and still saving its files.
        "running" if run.handle.get("stoppingAt").is_some_and(|t| t.is_i64()) => note.map(str::to_string),
        _ => None,
    };
    let elapsed_ms = run.started_at.map(|s| (run.ended_at.unwrap_or(now) - s).max(0));
    let pos = if matches!(stage, "running" | "finishing" | "done") { position(log) } else { None };
    let from = crate::resume::of(run).map(|(_, s)| s as f64).filter(|_| pos.is_some_and(|p| p.2 == "step"));
    // After a restart (or what may be one) only the steps since then say how fast it is.
    let again = run.facts.as_ref().filter(|_| pos.is_some_and(|p| p.2 == "step")).and_then(|f| f.resets.iter().rfind(|r| r.kind != "phase"));
    let base = again.map(|r| r.to).or(from).unwrap_or(0.0);
    let spent = again.map(|r| (now - r.t).max(0)).or(elapsed_ms);
    let left_ms = match (stage, pos, spent) {
        ("running", Some((_, _, _, Some(s))), _) => Some(s * 1000),
        // The first few percent are dominated by startup, so no estimate from them.
        ("running", Some((s, Some(t), _, None)), Some(e)) if s > base && (s - base) / (t - base) >= 0.03 && s <= t => {
            Some((e as f64 * (t - s) / (s - base)) as i64)
        }
        _ => None,
    };
    Progress {
        stage,
        reason,
        step: pos.map(|p| p.0),
        total: pos.and_then(|p| p.1),
        from,
        unit: pos.map(|p| p.2).unwrap_or("step"),
        elapsed_ms,
        left_ms,
        tail: if stage == "running" { tail(log) } else { Vec::new() },
    }
}

pub fn of_run(st: &SharedState, run: &Run) -> Progress {
    of(run, &compute::log_tail(st, &run.id, LOG_BYTES), crate::db::now_ms())
}

/// One line for the agent.
pub fn line(p: &Progress) -> String {
    let dur = |ms: i64| crate::outbox::fmt_duration(ms / 1000);
    let mut s = p.stage.to_string();
    if let Some(r) = &p.reason {
        s.push_str(&format!(" ({r})"));
    }
    match (p.step, p.total) {
        (Some(a), Some(b)) => s.push_str(&format!(", {} {a} of {b} ({:.0}%)", p.unit, a / b * 100.0)),
        (Some(a), None) => s.push_str(&format!(", {} {a}", p.unit)),
        _ => {}
    }
    if let Some(e) = p.elapsed_ms {
        s.push_str(&format!(", {} so far", dur(e)));
    }
    if let Some(l) = p.left_ms {
        s.push_str(&format!(", about {} left (Labmoss's estimate)", dur(l)));
    }
    s
}

#[tauri::command]
pub async fn run_progress(state: State<'_, SharedState>, id: String) -> Result<Progress, String> {
    let st = state.inner().clone();
    let run = compute::get_run(&st, &id).map_err(|e| format!("{e:#}"))?;
    tokio::task::spawn_blocking(move || of_run(&st, &run)).await.map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(status: &str, backend: &str, note: Option<&str>) -> Run {
        serde_json::from_value(serde_json::json!({
            "id": "run_a", "projectId": "p", "chatId": null, "backend": backend, "command": "python t.py", "status": status,
            "exitCode": null, "externalUrl": null, "handle": {}, "metrics": {}, "note": note, "gpu": true,
            "createdAt": 0, "startedAt": if matches!(status, "submitting" | "queued") { None } else { Some(1000) }, "endedAt": null
        }))
        .unwrap()
    }

    #[test]
    fn step_total_and_time_left() {
        let p = of(&run("running", "local", None), "epoch\n::lf:: {\"step\": 25, \"of\": 100, \"loss\": 1.0}\nsaving\n", 11_000);
        assert_eq!((p.stage, p.step, p.total, p.elapsed_ms, p.left_ms), ("running", Some(25.0), Some(100.0), Some(10_000), Some(30_000)));
        assert_eq!(p.tail, ["epoch", "saving"]);
        let p = of(&run("running", "local", None), "::lf:: {\"step\": 1, \"total_steps\": 100}\n", 11_000);
        assert_eq!(p.left_ms, None);
        let p = of(&run("running", "kaggle", None), "::lf:: {\"epoch\": 1, \"epochs\": 4}\n", 11_000);
        assert_eq!((p.unit, p.left_ms), ("epoch", Some(30_000)));
    }

    #[test]
    fn a_resumed_run_counts_only_its_own_steps() {
        let mut r = run("running", "local", None);
        r.handle = serde_json::json!({ "resume": { "from": "run_0", "path": "x/step_1000.pt", "step": 1000 } });
        // 250 of its own 1000 steps in 10 s: 30 s left, not 6.
        let p = of(&r, "::lf:: {\"step\": 1250, \"of\": 2000}\n", 11_000);
        assert_eq!((p.from, p.left_ms), (Some(1000.0), Some(30_000)));
        assert_eq!(of(&r, "::lf:: {\"step\": 1001, \"of\": 2000}\n", 11_000).left_ms, None);
    }

    #[test]
    fn a_restart_does_not_count_for_the_time_left() {
        let mut r = run("running", "local", None);
        r.facts = Some(crate::run_facts::RunFacts {
            resets: vec![crate::run_facts::StepReset { from: 900.0, to: 0.0, t: 91_000, kind: "restart".into() }],
            ..Default::default()
        });
        // 250 of 1000 steps in the 10 s since the restart.
        assert_eq!(of(&r, "::lf:: {\"step\": 250, \"of\": 1000}\n", 101_000).left_ms, Some(30_000));
    }

    #[test]
    fn reads_tqdm_bars() {
        let log = " 10%|# | 100/1000 [00:10<01:30, 10it/s]\r 45%|####5     | 450/1000 [02:10<02:39,  3.45it/s]";
        let p = of(&run("running", "local", None), log, 131_000);
        assert_eq!((p.step, p.total, p.left_ms), (Some(450.0), Some(1000.0), Some(159_000)));
        assert_eq!(p.tail.len(), 1);
        // The script's own steps win over a bar of some inner loop.
        let p = of(&run("running", "local", None), &format!("::lf:: {{\"step\": 7, \"loss\": 1}}\n{log}"), 131_000);
        assert_eq!(p.step, Some(450.0));
        let p = of(&run("running", "local", None), &format!("{log}\n::lf:: {{\"step\": 7, \"loss\": 1}}\n"), 131_000);
        assert_eq!((p.step, p.total), (Some(7.0), None));
    }

    #[test]
    fn both_backends_have_the_same_stages() {
        for b in ["local", "kaggle"] {
            assert_eq!(of(&run("submitting", b, None), "", 0).stage, "preparing");
            let q = of(&run("queued", b, Some("Waiting for the GPU: run_b is using it")), "", 0);
            assert_eq!((q.stage, q.reason.as_deref()), ("queued", Some("Waiting for the GPU: run_b is using it")));
            assert_eq!(of(&run("succeeded", b, None), "", 0).stage, "done");
        }
        let f = of(&run("running", "kaggle", Some(FETCHING_NOTE)), "", 2000);
        assert_eq!(line(&f), "finishing (Downloading the results from Kaggle), 1s so far");
    }
}
