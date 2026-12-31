//! Runs next to each other, in words, for the agent: what each one changed and what came of it.
//! The Runs page shows the same comparison as a table and charts (`src/lib/sweep.ts`).
use std::collections::BTreeMap;

use crate::compute::{self, Run};
use crate::state::SharedState;

/// Most runs in one comparison.
pub const MAX_RUNS: usize = 8;
/// Most metrics listed.
const MAX_METRICS: usize = 12;

/// A command as words; quotes keep words together.
fn words(command: &str) -> Vec<String> {
    let (mut out, mut cur, mut quote) = (Vec::new(), String::new(), None::<char>);
    for c in command.chars() {
        match quote {
            Some(q) if c == q => quote = None,
            Some(_) => cur.push(c),
            None if c == '"' || c == '\'' => quote = Some(c),
            None if c.is_whitespace() => {
                if !cur.is_empty() {
                    out.push(std::mem::take(&mut cur));
                }
            }
            None => cur.push(c),
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

fn is_name(s: &str) -> bool {
    s.chars().next().is_some_and(|c| c.is_ascii_alphabetic() || c == '_') && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
}

/// Named settings of a command (`--lr 3e-4`, `--lr=3e-4`, `lr=3e-4`, `--amp`) and its other words by position.
pub(crate) fn settings(command: &str) -> BTreeMap<String, String> {
    let w = words(command);
    let mut out = BTreeMap::new();
    let (mut i, mut free) = (0, 0);
    while i < w.len() {
        let bare = w[i].trim_start_matches('-');
        let dashed = bare.len() < w[i].len();
        if let Some((k, v)) = bare.split_once('=').filter(|(k, _)| is_name(k)) {
            out.insert(k.to_string(), v.to_string());
        } else if w[i] == "-c" && i > 0 && w[i - 1].to_lowercase().contains("python") && i + 1 < w.len() {
            // `python -c "code"`: the code is one thing, not a setting named c.
            let code: String = w[i + 1].split_whitespace().collect::<Vec<_>>().join(" ");
            out.insert(format!("#{free:03}"), if code.chars().count() > 60 { code.chars().take(59).chain(['…']).collect() } else { code });
            free += 1;
            i += 1;
        } else if dashed && is_name(bare) {
            match w.get(i + 1).filter(|n| !(n.starts_with('-') && n[1..].trim_start_matches('-').chars().next().is_some_and(|c| c.is_ascii_alphabetic()))) {
                Some(next) => {
                    out.insert(bare.to_string(), next.clone());
                    i += 1;
                }
                None => {
                    out.insert(bare.to_string(), "on".into());
                }
            }
        } else {
            out.insert(format!("#{free:03}"), w[i].clone());
            free += 1;
        }
        i += 1;
    }
    out
}

/// For each command, only what it does differently from the others ("lr=3e-4 bs=64"); empty when all are the same.
pub fn diffs(commands: &[&str]) -> Vec<String> {
    let maps: Vec<_> = commands.iter().map(|c| settings(c)).collect();
    let mut keys: Vec<&String> = maps.iter().flat_map(|m| m.keys()).collect();
    keys.sort();
    keys.dedup();
    let differing: Vec<&String> = keys.into_iter().filter(|k| maps.iter().any(|m| m.get(*k) != maps[0].get(*k))).collect();
    maps.iter()
        .map(|m| {
            differing
                .iter()
                .map(|k| match m.get(*k) {
                    Some(v) if k.starts_with('#') => v.clone(),
                    Some(v) if v == "on" => k.to_string(),
                    Some(v) => format!("{k}={v}"),
                    None if k.starts_with('#') => String::new(),
                    None => format!("no {k}"),
                })
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(" ")
        })
        .collect()
}

/// Lower is better for losses and errors, higher for everything else.
pub fn lower_is_better(metric: &str) -> bool {
    let m = metric.to_lowercase();
    ["loss", "err", "perplex", "ppl", "mse", "mae", "rmse", "wer", "cer", "fid", "nll", "bpd", "bpc", "distance", "regret"].iter().any(|w| m.contains(w))
}

/// A configuration value that a script logs next to its results: more or less of it is never "better".
pub fn is_setting(key: &str) -> bool {
    let k = key.to_lowercase();
    if crate::health::is_loss(&k) {
        return false;
    }
    let w: Vec<&str> = k.split(['_', '/', '-', '.', ' ']).filter(|w| !w.is_empty()).collect();
    let has = |x: &str| w.contains(&x);
    let pair = |a: &str, b: &str| w.windows(2).any(|p| p[0] == a && p[1] == b);
    let size = ["len", "length", "size", "frames", "seconds", "tokens"].iter().any(|x| has(x));
    has("lr") || pair("learning", "rate") || has("learningrate")
        || has("wd") || pair("weight", "decay") || has("warmup") || has("seed") || has("momentum") || has("dropout")
        || has("bs") || has("batchsize") || (has("batch") && size)
        || (size && ["clip", "max", "seq", "sequence", "context", "block"].iter().any(|x| has(x)))
        || matches!(k.as_str(), "maxlen" | "seqlen") || pair("grad", "clip") || pair("clip", "grad") || (has("max") && has("grad") && has("norm"))
        // Where the run was, not how well it did. "stage2_acc" is a result of a stage.
        || w.last().is_some_and(|l| matches!(*l, "step" | "steps" | "epoch" | "epochs" | "stage" | "phase" | "iteration" | "iter"))
}

/// The same for these runs: also every name that one of their commands sets, when it is not a loss or a score.
fn is_setting_of(key: &str, commands: &[&str]) -> bool {
    let plain = |s: &str| s.to_lowercase().replace('-', "_");
    let k = key.to_lowercase();
    is_setting(key)
        || (!crate::health::is_loss(&k) && !crate::health::is_score(&k) && commands.iter().any(|c| settings(c).keys().any(|s| plain(s) == plain(key))))
}

fn num(v: f64) -> String {
    let a = v.abs();
    if a != 0.0 && !(1e-3..1e5).contains(&a) {
        format!("{v:.3e}")
    } else {
        let s = format!("{v:.4}");
        s.trim_end_matches('0').trim_end_matches('.').to_string()
    }
}

/// (last, best) of each metric of a run. "Last" is the last one logged, also when its step is lower after a restart. `goal` says which way one metric is better, when the project has a goal.
type Cells = BTreeMap<String, (f64, f64)>;

fn cells(points: &[compute::MetricPoint], run: &Run, lower: &dyn Fn(&str) -> bool) -> Cells {
    let mut out = Cells::new();
    for p in points.iter().filter(|p| p.value.is_finite() && p.key != "step") {
        let low = lower(&p.key);
        out.entry(p.key.clone())
            .and_modify(|(last, best)| {
                *last = p.value;
                if (low && p.value < *best) || (!low && p.value > *best) {
                    *best = p.value;
                }
            })
            .or_insert((p.value, p.value));
    }
    // A run without a metrics file (an old or imported one) still has its last values.
    for (k, v) in run.metrics.iter().filter(|(k, _)| k.as_str() != "step") {
        if let Some(f) = v.as_f64().filter(|f| f.is_finite()) {
            out.entry(k.clone()).or_insert((f, f));
        }
    }
    out
}

/// The comparison as text: one block per run, then one line per metric with the winner.
pub fn text(runs: &[(Run, Vec<compute::MetricPoint>)], goal: Option<(&str, bool)>) -> String {
    let lower = |k: &str| match goal {
        Some((metric, low)) if metric == k => low,
        _ => lower_is_better(k),
    };
    let commands: Vec<&str> = runs.iter().map(|(r, _)| r.command.as_str()).collect();
    let d = diffs(&commands);
    let all: Vec<Cells> = runs.iter().map(|(r, p)| cells(p, r, &lower)).collect();
    let mut out = format!("{} runs compared.\n", runs.len());
    for (i, (r, _)) in runs.iter().enumerate() {
        let took = match (r.started_at, r.ended_at) {
            (Some(a), Some(b)) if b > a => format!(", took {}", crate::outbox::fmt_duration((b - a) / 1000)),
            _ => String::new(),
        };
        let label = compute::run_label(r).map(|l| format!(" \"{l}\"")).unwrap_or_default();
        let odd = r.facts.as_ref().and_then(crate::health::restart_title).map(|t| format!(" ({t})")).unwrap_or_default();
        let what = if d[i].is_empty() { "same command as the others".to_string() } else { d[i].clone() };
        out.push_str(&format!("{}. {}{label} [{}{took}] differs in: {what}{odd}\n", i + 1, r.id, r.status));
    }
    if d.iter().all(String::is_empty) {
        out.push_str("The commands are the same: any difference comes from the code or from chance (seed, data order).\n");
    }
    let mut keys: Vec<&String> = all.iter().flat_map(|c| c.keys()).collect();
    keys.sort_by_key(|k| (goal.is_none_or(|(m, _)| m != k.as_str()), !k.to_lowercase().contains("val"), k.to_lowercase()));
    keys.dedup();
    if keys.is_empty() {
        out.push_str("None of these runs reported metrics.\n");
        return out;
    }
    // The project's goal is a result, whatever it is called.
    let (config, keys): (Vec<&String>, Vec<&String>) = keys.into_iter().partition(|k| goal.is_none_or(|(m, _)| m != k.as_str()) && is_setting_of(k, &commands));
    if !config.is_empty() {
        out.push_str("\nSettings the scripts logged (value at the end; not results, so no run is better):\n");
        for k in config.iter().take(MAX_METRICS) {
            let row: Vec<String> = all.iter().enumerate().map(|(i, c)| format!("{}: {}", i + 1, c.get(*k).map_or("-".into(), |(last, _)| num(*last)))).collect();
            out.push_str(&format!("- {k}: {}\n", row.join(", ")));
        }
    }
    if keys.is_empty() {
        out.push_str("None of these runs reported a result.\n");
        return out;
    }
    out.push_str("\nMetrics (value when the run ended; best of the run in brackets when it differs):\n");
    for k in keys.iter().take(MAX_METRICS) {
        let low = lower(k);
        let bests: Vec<(usize, f64)> = all.iter().enumerate().filter_map(|(i, c)| c.get(*k).map(|(_, b)| (i, *b))).collect();
        let top = bests.iter().copied().reduce(|a, b| if (low && b.1 < a.1) || (!low && b.1 > a.1) { b } else { a });
        let row: Vec<String> = all
            .iter()
            .enumerate()
            .map(|(i, c)| match c.get(*k) {
                Some((last, best)) if last == best => format!("{}: {}", i + 1, num(*last)),
                Some((last, best)) => format!("{}: {} [{}]", i + 1, num(*last), num(*best)),
                None => format!("{}: -", i + 1),
            })
            .collect();
        let won = match top {
            Some((i, _)) if bests.len() > 1 && bests.iter().filter(|b| b.1 == bests[bests.iter().position(|x| x.0 == i).unwrap()].1).count() == 1 => {
                format!("  -> run {} is best ({})", i + 1, if low { "lower is better" } else { "higher is better" })
            }
            _ => String::new(),
        };
        out.push_str(&format!("- {k}: {}{won}\n", row.join(", ")));
    }
    if keys.len() > MAX_METRICS {
        out.push_str(&format!("({} more metrics not listed)\n", keys.len() - MAX_METRICS));
    }
    out.push_str("A difference smaller than the spread between two runs of the same command is not a result: repeat with another seed before you keep it.\n");
    out
}

/// Reads the runs and compares them.
pub fn of_runs(st: &SharedState, runs: Vec<Run>, goal: Option<(&str, bool)>) -> String {
    let with: Vec<_> = runs.into_iter().map(|r| (compute::read_metrics(st, &r.id), r)).map(|(p, r)| (r, p)).collect();
    text(&with, goal)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn commands_are_compared_by_their_settings() {
        assert_eq!(
            diffs(&["python train.py --lr 1e-3 --bs 32 --amp", "python train.py --bs 32 --lr=3e-4", "python train.py lr=1e-3 --bs 64"]),
            ["amp bs=32 lr=1e-3", "no amp bs=32 lr=3e-4", "no amp bs=64 lr=1e-3"]
        );
        assert_eq!(diffs(&["python a.py", "python b.py"]), ["a.py", "b.py"]);
        assert_eq!(diffs(&["python a.py --x 1", "python a.py --x 1"]), ["", ""]);
        assert_eq!(diffs(&["python -c \"print(1)\"", "python -c \"print(2)\""]), ["print(1)", "print(2)"]);
        // A negative number is a value, not the next flag.
        assert_eq!(diffs(&["t --shift -1", "t --shift 2"]), ["shift=-1", "shift=2"]);
        assert_eq!(diffs(&["t --name \"a b\"", "t --name c"]), ["name=a b", "name=c"]);
    }

    #[test]
    fn a_setting_has_no_winner() {
        for k in ["lr", "learning_rate", "train/lr", "encoder_lr", "step", "epoch", "stage", "clip_len", "max_len", "batch_size", "warmup_steps", "weight_decay", "seed", "max_grad_norm"] {
            assert!(is_setting(k), "{k}");
        }
        for k in ["loss", "val_loss", "stage_loss", "epoch_loss", "acc", "stage2_acc", "clip_score", "step_time", "f1", "reward"] {
            assert!(!is_setting(k), "{k}");
        }
        let run = |id: &str, cmd: &str| -> Run {
            serde_json::from_value(serde_json::json!({"id": id, "projectId": "p", "backend": "local", "command": cmd, "status": "succeeded", "handle": {}, "metrics": {}, "gpu": false, "createdAt": 0})).unwrap()
        };
        // Steps that go back: the last value logged counts.
        let pts = |lr: f64, end: f64| [(900.0, "loss", 0.55), (900.0, "lr", lr), (900.0, "width", lr), (0.0, "loss", end), (0.0, "lr", lr)]
            .map(|(step, k, value)| compute::MetricPoint { step, key: k.into(), value, t: 0 }).to_vec();
        let t = text(&[(run("run_a", "t --width 1e-3"), pts(1e-3, 0.8)), (run("run_b", "t --width 3e-4"), pts(3e-4, 0.9))], None);
        assert!(t.contains("- lr: 1: 0.001, 2: 3.000e-4\n") && t.contains("- width: 1: 0.001, 2: 3.000e-4\n"), "{t}");
        assert!(t.contains("- loss: 1: 0.8 [0.55], 2: 0.9 [0.55]\n"), "{t}");
        assert!(!t.contains("higher is better"), "{t}");
    }

    #[test]
    fn the_better_run_is_named_per_metric() {
        let run = |id: &str, cmd: &str| Run {
            id: id.into(),
            project_id: "p".into(),
            chat_id: None,
            backend: "local".into(),
            command: cmd.into(),
            status: "succeeded".into(),
            exit_code: Some(0),
            external_url: None,
            handle: serde_json::json!({}),
            metrics: Default::default(),
            note: None,
            gpu: false,
            created_at: 0,
            started_at: None,
            ended_at: None,
            facts: None,
        };
        let pts = |v: &[(&str, f64)]| v.iter().enumerate().map(|(i, (k, x))| compute::MetricPoint { step: i as f64, key: k.to_string(), value: *x, t: 0 }).collect::<Vec<_>>();
        let a = (run("run_a", "python t.py --lr 0.1"), pts(&[("val_loss", 0.9), ("val_loss", 0.4), ("val_loss", 0.5), ("acc", 0.7)]));
        let b = (run("run_b", "python t.py --lr 0.01"), pts(&[("val_loss", 0.8), ("val_loss", 0.6), ("acc", 0.8)]));
        let t = text(&[a.clone(), b.clone()], None);
        assert!(t.contains("1. run_a [succeeded] differs in: lr=0.1"), "{t}");
        assert!(t.contains("- val_loss: 1: 0.5 [0.4], 2: 0.6  -> run 1 is best (lower is better)"), "{t}");
        assert!(t.contains("- acc: 1: 0.7, 2: 0.8  -> run 2 is best (higher is better)"), "{t}");
        // The project's goal decides the direction of its own metric.
        let t = text(&[a, b], Some(("acc", true)));
        assert!(t.contains("- acc: 1: 0.7, 2: 0.8  -> run 1 is best (lower is better)"), "{t}");
        assert!(t.find("- acc").unwrap() < t.find("- val_loss").unwrap(), "the goal's metric comes first");
    }
}
