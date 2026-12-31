//! What a run's own numbers say happened: where the steps went back, which values were not numbers, whether a
//! continued run really went on. Worked out by Labmoss from the points in the order they were logged, so neither
//! the chart nor a model has to guess it.
use std::collections::{BTreeMap, HashMap};
use std::sync::{LazyLock, Mutex};

use rusqlite::params;
use serde::{Deserialize, Serialize};

use crate::compute::{self, MetricPoint, Run};
use crate::state::SharedState;

/// Most resets kept (the first and the latest ones), and most stretches of invalid values.
const KEEP: usize = 40;
/// An evaluation line that arrives a step or two late is not a restart.
const LATE: f64 = 2.0;
/// Runs whose fold is kept in memory; the others are read again when they log something.
const LIVE: usize = 32;

/// The step count went back. "restart": training began again. "phase": a new epoch or stage counts from its own start.
/// "unclear": it is back where the run began and no epoch was logged, so it can be either.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StepReset {
    pub from: f64,
    pub to: f64,
    pub t: i64,
    pub kind: String,
}

/// NaN or infinite values of one metric in a row.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InvalidValues {
    pub key: String,
    #[serde(default)]
    pub step: Option<f64>,
    pub count: u64,
    #[serde(default)]
    pub recovered_at: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HealthLine {
    /// "good" | "warn" | "bad" | "neutral"
    pub level: String,
    pub text: String,
}

impl Default for HealthLine {
    fn default() -> Self {
        HealthLine { level: "neutral".into(), text: "No numbers yet".into() }
    }
}

/// Mirrors RunFacts in src/lib/api.ts.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RunFacts {
    pub first_step: Option<f64>,
    pub last_step: Option<f64>,
    pub max_step: Option<f64>,
    pub points: u64,
    pub resets: Vec<StepReset>,
    pub invalid: Vec<InvalidValues>,
    pub expected_step: Option<f64>,
    pub started_over: bool,
    pub health: HealthLine,
}

/// The step a continued run has to start near: below `share` of it, it began again.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Expected {
    pub step: f64,
    pub share: f64,
}

impl Expected {
    fn missed(&self, first: f64) -> bool {
        first < self.step * self.share && first + 1.0 < self.step
    }
}

/// Whether a metric counts epochs, stages, phases or folds ("epoch", "train/stage", "current_epoch"), not something
/// measured per epoch ("epoch_loss").
fn is_phase(key: &str) -> bool {
    let k = key.to_ascii_lowercase();
    let mut words = k.split(['_', '/', '-', '.', ' ']).peekable();
    let mut named = false;
    words.all(|w| {
        let phase = matches!(w, "epoch" | "stage" | "phase" | "fold" | "trial");
        named |= phase;
        phase || matches!(w, "train" | "training" | "trainer" | "current" | "cur" | "idx" | "index" | "id" | "no" | "num")
    }) && named
}

/// Where one metric is: its highest step since the last reset it took part in, and how many resets it has seen.
#[derive(Debug, Clone, Copy)]
struct Track {
    at: f64,
    round: u64,
}

/// Reads metric points one by one, in the order they were logged.
#[derive(Debug, Clone, Default)]
pub struct Fold {
    first: Option<f64>,
    second: Option<f64>,
    last: Option<f64>,
    max: Option<f64>,
    points: u64,
    tracks: HashMap<String, Track>,
    round: u64,
    /// Each reset with the number of points before it.
    resets: Vec<(StepReset, u64)>,
    phases: HashMap<String, f64>,
    /// The step at which an epoch or stage last went up.
    rose: Option<f64>,
    /// No point has gone on from the last reset yet: an epoch on the same line still says what it was.
    fresh: bool,
    open: BTreeMap<String, InvalidValues>,
    closed: Vec<InvalidValues>,
}

fn cap<T>(v: &mut Vec<T>) {
    if v.len() > KEEP {
        v.remove(KEEP / 2);
    }
}

impl Fold {
    pub fn of(points: &[MetricPoint]) -> Fold {
        let mut f = Fold::default();
        points.iter().for_each(|p| f.push(p));
        f
    }

    pub fn push(&mut self, p: &MetricPoint) {
        let step = Some(p.step).filter(|s| s.is_finite());
        if let Some(s) = step {
            self.step(p, s);
        }
        if p.value.is_finite() && is_phase(&p.key) {
            self.phase(p, step);
        }
        if p.value.is_finite() {
            if let Some(mut o) = self.open.remove(&p.key) {
                o.recovered_at = step.or(self.last).or(o.step).or(Some(0.0));
                self.closed.push(o);
                cap(&mut self.closed);
            }
        } else {
            let o = self.open.entry(p.key.clone()).or_insert_with(|| InvalidValues { key: p.key.clone(), step, count: 0, recovered_at: None });
            o.count += 1;
        }
        self.points += 1;
    }

    fn step(&mut self, p: &MetricPoint, s: f64) {
        if self.first.is_none() {
            self.first = Some(s);
        } else if self.second.is_none() && self.first != Some(s) {
            self.second = Some(s);
        }
        let track = match self.tracks.get(&p.key) {
            Some(t) => *t,
            None => *self.tracks.entry(p.key.clone()).or_insert(Track { at: s, round: self.round }),
        };
        let mut at = s;
        if s < track.at - LATE {
            if track.round < self.round {
                // Another metric has already shown this reset.
                if let Some((r, _)) = self.resets.last_mut().filter(|_| track.round + 1 == self.round) {
                    r.from = r.from.max(track.at);
                }
            } else {
                let from = track.at;
                self.round += 1;
                // Below its first step it cannot be a new epoch: the run had gone on from somewhere.
                let own_start = self.first.is_some_and(|f| s == f || (0.0..=1.0).contains(&s) && (0.0..=1.0).contains(&f));
                let kind = if self.rose.is_some_and(|r| r == from || Some(r) == self.last) {
                    "phase"
                } else if own_start && self.phases.is_empty() {
                    "unclear"
                } else {
                    "restart"
                };
                self.resets.push((StepReset { from, to: s, t: p.t, kind: kind.into() }, self.points));
                self.regular();
                cap(&mut self.resets);
                self.fresh = true;
                self.rose = None;
            }
        } else {
            at = track.at.max(s);
            if self.fresh && self.resets.last().is_some_and(|(r, _)| s > r.to) {
                self.fresh = false;
            }
        }
        if let Some(t) = self.tracks.get_mut(&p.key) {
            *t = Track { at, round: self.round };
        }
        self.last = Some(s);
        self.max = Some(self.max.map_or(s, |m| m.max(s)));
    }

    fn phase(&mut self, p: &MetricPoint, step: Option<f64>) {
        let Some(before) = self.phases.insert(p.key.clone(), p.value) else { return };
        if self.fresh && p.value != before {
            if let Some((r, _)) = self.resets.last_mut() {
                r.kind = if p.value > before { "phase" } else { "restart" }.into();
            }
        } else if p.value > before && p.value.fract() == 0.0 {
            // A script may count the new epoch just before its steps go back.
            self.rose = step.or(self.last);
        }
    }

    /// The same step count over and over is a loop inside each epoch, also when the epoch is not logged.
    fn regular(&mut self) {
        let n = self.resets.len();
        if n < 3 {
            return;
        }
        let last = self.resets[n - 1].0.clone();
        let same = |r: &StepReset| (r.from - last.from).abs() <= LATE && r.to == last.to;
        if self.resets[n - 3..].iter().all(|(r, _)| same(r)) {
            self.resets.iter_mut().filter(|(r, _)| same(r)).for_each(|(r, _)| r.kind = "phase".into());
        }
    }

    /// Index of the first point after the last restart (or what may be one): trends are read from there, never across it.
    pub fn segment(&self) -> usize {
        self.resets.iter().rev().find(|(r, _)| r.kind != "phase").map_or(0, |(_, i)| *i as usize)
    }

    /// The facts, with an empty health line (see `health::line`).
    pub fn facts(&self, expected: Option<Expected>) -> RunFacts {
        // A script can print a line at step 0 before it loads its checkpoint; the next step tells.
        let missed = |e: Expected| self.first.is_some_and(|f| e.missed(f) && !(f == 0.0 && self.second.is_some_and(|s| !e.missed(s))));
        RunFacts {
            first_step: self.first,
            last_step: self.last,
            max_step: self.max,
            points: self.points,
            resets: self.resets.iter().map(|(r, _)| r.clone()).collect(),
            invalid: self.closed.iter().chain(self.open.values()).cloned().collect(),
            expected_step: expected.map(|e| e.step),
            started_over: expected.is_some_and(missed),
            health: HealthLine::default(),
        }
    }
}

impl RunFacts {
    pub fn restarts(&self) -> impl DoubleEndedIterator<Item = &StepReset> {
        self.resets.iter().filter(|r| r.kind == "restart")
    }

    /// The last time the steps went back for a reason that cannot be told.
    pub fn unclear(&self) -> Option<&StepReset> {
        self.resets.iter().rfind(|r| r.kind == "unclear")
    }

    /// Something happened that the health line has to show at once.
    fn news(&self, old: Option<&RunFacts>) -> bool {
        old.is_none_or(|o| o.resets != self.resets || o.invalid != self.invalid || o.started_over != self.started_over || (o.points == 0) != (self.points == 0))
    }
}

/// "32,000", "0.5".
pub fn step(v: f64) -> String {
    if v.fract() != 0.0 || v.abs() >= 1e15 {
        return format!("{v}");
    }
    let d = format!("{}", v.abs() as u64);
    let mut out = String::new();
    for (i, c) in d.chars().enumerate() {
        if i > 0 && (d.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(c);
    }
    if v < 0.0 { format!("-{out}") } else { out }
}

// ---------- kept up to date ----------

struct Live {
    id: String,
    fold: Fold,
    expected: Option<Expected>,
}

static FOLDS: LazyLock<Mutex<Vec<Live>>> = LazyLock::new(Default::default);

/// Drop what is known about a run (deleted, or its metrics were replaced).
pub fn forget(id: &str) {
    FOLDS.lock().unwrap_or_else(|e| e.into_inner()).retain(|l| l.id != id);
}

/// Facts of a run after `points` were added to its metrics file. The file is read only when the run is not in
/// memory (the first batch, or after a start of the app).
pub fn add(st: &SharedState, run: &Run, points: &[MetricPoint]) -> RunFacts {
    let known = {
        let mut all = FOLDS.lock().unwrap_or_else(|e| e.into_inner());
        all.iter().position(|l| l.id == run.id).map(|i| {
            let mut l = all.remove(i);
            points.iter().for_each(|p| l.fold.push(p));
            let f = l.fold.facts(l.expected);
            // The runs used last stay.
            all.push(l);
            f
        })
    };
    let mut facts = known.unwrap_or_else(|| {
        let fold = Fold::of(&compute::read_metrics(st, &run.id));
        let expected = crate::resume::expected(st, run);
        let f = fold.facts(expected);
        let mut all = FOLDS.lock().unwrap_or_else(|e| e.into_inner());
        all.retain(|l| l.id != run.id);
        all.push(Live { id: run.id.clone(), fold, expected });
        if all.len() > LIVE {
            all.remove(0);
        }
        f
    });
    // The trend is looked at now and then (health::watch); what just happened is said at once.
    facts.health = match &run.facts {
        Some(old) if !facts.news(Some(old)) => old.health.clone(),
        _ => crate::health::line(&facts, &[], &[], &run.status),
    };
    facts
}

/// Facts read from the whole metrics file, with the trend in the health line. Blocking.
pub fn read(st: &SharedState, run: &Run) -> RunFacts {
    let points = compute::read_metrics(st, &run.id);
    let mut facts = Fold::of(&points).facts(crate::resume::expected(st, run));
    let findings = crate::health::with_facts(st, run, &points, &facts);
    facts.health = crate::health::line(&facts, &findings, &points, &run.status);
    facts
}

pub fn store(st: &SharedState, id: &str, facts: &RunFacts) {
    let Ok(json) = serde_json::to_string(facts) else { return };
    let _ = st.db.lock().unwrap().execute("UPDATE runs SET facts_json=?2 WHERE id=?1", params![id, json]);
}

/// Facts for ended runs that have none (from before 0.6.2), in the background: it reads every metrics file.
pub fn backfill(st: &SharedState) {
    let st = st.clone();
    std::thread::spawn(move || fill(&st));
}

fn fill(st: &SharedState) {
    let ids: Vec<String> = {
        let db = st.db.lock().unwrap();
        let Ok(mut q) = db.prepare("SELECT id FROM runs WHERE facts_json IS NULL AND status IN ('succeeded','diverged','failed','cancelled','lost') ORDER BY created_at DESC") else { return };
        let ids = q.query_map([], |r| r.get(0)).map(|v| v.flatten().collect()).unwrap_or_default();
        ids
    };
    for id in ids {
        if let Ok(run) = compute::get_run(st, &id) {
            store(st, &id, &read(st, &run));
        }
    }
}

// ---------- in words, for the agent ----------

fn when(st: &SharedState, ms: i64) -> String {
    st.db
        .lock()
        .unwrap()
        .query_row("SELECT strftime('%Y-%m-%d %H:%M', ?1/1000, 'unixepoch', 'localtime')", [ms], |r| r.get::<_, String>(0))
        .unwrap_or_else(|_| "unknown".into())
}

/// What the user has to hear about, however good the last number is.
pub fn must_tell(f: &RunFacts) -> Vec<String> {
    let mut out = Vec::new();
    if f.started_over {
        out.push(format!(
            "The run was meant to go on from step {}, but it started again at step {}. It did not continue the earlier training.",
            f.expected_step.map(step).unwrap_or_default(),
            f.first_step.map(step).unwrap_or_default()
        ));
    }
    for r in f.restarts().rev().take(3) {
        out.push(format!("Training restarted: the step count went back from {} to {}. What was trained before that was done again or lost.", step(r.from), step(r.to)));
    }
    for i in f.invalid.iter().filter(|i| i.recovered_at.is_none()) {
        out.push(format!("{} is not a number (NaN or infinite){} and never recovered.", i.key, i.step.map(|s| format!(" since step {}", step(s))).unwrap_or_default()));
    }
    out
}

/// The facts of a run as lines, for run_status and the notices.
pub fn text(st: &SharedState, run: &Run) -> String {
    let mut out = String::new();
    let mut line = |k: &str, v: String| out.push_str(&format!("{k}: {v}\n"));
    if let Some(a) = run.started_at {
        line("started", when(st, a));
        let last = run.ended_at.or_else(|| {
            let t = std::fs::metadata(compute::log_path(st, &run.id)).ok()?.modified().ok()?;
            Some(t.duration_since(std::time::UNIX_EPOCH).ok()?.as_millis() as i64)
        });
        if let Some(b) = last.filter(|b| *b >= a) {
            line(if run.is_terminal() { "ended (last activity)" } else { "last activity" }, when(st, b));
            line(
                "time it has run, measured by Labmoss",
                format!("{}. Any time in the log is the script's own, and is often the time LEFT, not the time trained.", crate::outbox::fmt_duration((b - a) / 1000)),
            );
        }
    }
    if let Some(f) = &run.facts {
        if let (Some(a), Some(b)) = (f.first_step, f.last_step) {
            let max = f.max_step.filter(|m| *m > b).map(|m| format!(", highest {}", step(m))).unwrap_or_default();
            line("steps logged", format!("first {}, last {}{max}", step(a), step(b)));
        }
        for r in f.resets.iter().rev().take(5) {
            let what = match r.kind.as_str() {
                "restart" => "training RESTARTED",
                "unclear" => "a new epoch, or a restart: no epoch was logged, so the script or the log has to tell",
                _ => "a new epoch or stage counts from its own start",
            };
            line("step count went back", format!("from {} to {} ({what})", step(r.from), step(r.to)));
        }
        for i in f.invalid.iter().rev().take(5) {
            let end = match i.recovered_at {
                Some(s) => format!("recovered at step {}", step(s)),
                None => "NOT recovered".into(),
            };
            line("invalid values", format!("{} of {}{}, {end}", i.count, i.key, i.step.map(|s| format!(" from step {}", step(s))).unwrap_or_default()));
        }
        line("health", f.health.text.clone());
        let tell = must_tell(f);
        if !tell.is_empty() {
            out.push_str(&format!("You must tell the user about this: {}\n", tell.join(" ")));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(step: f64, key: &str, value: f64) -> MetricPoint {
        MetricPoint { step, key: key.into(), value, t: 1000 + step as i64 }
    }
    fn facts(points: &[MetricPoint]) -> RunFacts {
        Fold::of(points).facts(None)
    }
    fn loss(steps: impl IntoIterator<Item = i32>) -> Vec<MetricPoint> {
        steps.into_iter().map(|s| p(s as f64, "loss", 1.0)).collect()
    }

    #[test]
    fn a_run_that_goes_back_to_zero_restarted() {
        // The plan's release test: 500 to 900, then 0 to 400, with an evaluation that shows it later.
        let mut v = Vec::new();
        for s in (500..=900).step_by(100).chain((0..=400).step_by(100)) {
            v.push(p(s as f64, "loss", 1.0 - s as f64 / 1000.0));
            if s % 200 == 0 {
                v.push(p(s as f64, "val_loss", 1.0));
            }
        }
        let f = facts(&v);
        assert_eq!((f.first_step, f.last_step, f.max_step), (Some(500.0), Some(400.0), Some(900.0)));
        assert_eq!(f.resets.len(), 1, "{:?}", f.resets);
        assert_eq!((f.resets[0].from, f.resets[0].to, f.resets[0].kind.as_str()), (900.0, 0.0, "restart"));
        assert_eq!(Fold::of(&v).segment(), v.iter().position(|p| p.step == 0.0).unwrap());
        assert!(must_tell(&f)[0].contains("from 900 to 0"));
    }

    #[test]
    fn late_evaluations_and_steady_runs_are_no_reset() {
        assert!(facts(&[p(100.0, "loss", 1.0), p(110.0, "loss", 0.9), p(100.0, "val_loss", 1.0), p(120.0, "loss", 0.8), p(118.0, "loss", 0.8)]).resets.is_empty());
    }

    #[test]
    fn a_new_epoch_or_stage_is_not_a_restart() {
        // On the same line, on a line of its own before, and counted at the end of the last step.
        let same = [p(900.0, "epoch", 1.0), p(900.0, "loss", 1.0), p(0.0, "epoch", 2.0), p(0.0, "loss", 1.0)];
        let after = [p(900.0, "loss", 1.0), p(900.0, "stage", 1.0), p(0.0, "loss", 1.0), p(0.0, "stage", 2.0)];
        let before = [p(1.0, "stage", 1.0), p(900.0, "loss", 1.0), p(f64::NAN, "stage", 2.0), p(0.0, "loss", 1.0)];
        for v in [&same[..], &after[..], &before[..]] {
            let f = facts(v);
            assert_eq!(f.resets.iter().map(|r| r.kind.as_str()).collect::<Vec<_>>(), ["phase"], "{v:?}");
        }
        // The epoch went back too: that is a restart.
        let f = facts(&[p(900.0, "epoch", 3.0), p(900.0, "loss", 1.0), p(0.0, "epoch", 0.0), p(0.0, "loss", 1.0)]);
        assert_eq!(f.resets[0].kind, "restart");
        assert!(is_phase("train/epoch") && is_phase("stage") && !is_phase("epoch_loss") && !is_phase("num_epochs") && !is_phase("train"));
    }

    #[test]
    fn steps_that_go_back_to_the_start_without_an_epoch_are_not_called_a_restart() {
        for (steps, n) in [(vec![0, 450, 900, 0, 450, 900], 1), (vec![10, 450, 900, 10, 450, 900, 10, 450], 2), (vec![1, 900, 0, 900], 1)] {
            let f = facts(&loss(steps.clone()));
            assert_eq!(f.resets.iter().map(|r| r.kind.as_str()).collect::<Vec<_>>(), vec!["unclear"; n], "{steps:?}");
            assert!(must_tell(&f).is_empty() && f.restarts().next().is_none() && f.unclear().is_some());
        }
        // Below its first step, or in the middle, or with an epoch that did not go up: a restart.
        for v in [loss([500, 900, 0, 400]), loss([0, 900, 500, 600]), vec![p(0.0, "epoch", 1.0), p(0.0, "loss", 1.0), p(900.0, "loss", 1.0), p(0.0, "loss", 1.0)]] {
            assert_eq!(facts(&v).resets[0].kind, "restart", "{v:?}");
        }
        // Three times the same is a loop inside each epoch.
        assert!(facts(&loss([0, 900, 0, 900, 0, 900, 0])).resets.iter().all(|r| r.kind == "phase"));
    }

    #[test]
    fn a_step_that_counts_inside_each_epoch_does_not_grow_the_list() {
        let v: Vec<_> = (0..500).flat_map(|_| loss([0, 50, 100])).collect();
        let f = facts(&v);
        assert_eq!(f.resets.len(), KEEP);
        assert!(f.resets.iter().all(|r| r.kind == "phase"));
        assert_eq!(f.points, 1500);
    }

    #[test]
    fn invalid_values_say_where_they_were_and_where_it_recovered() {
        let f = facts(&[p(300.0, "loss", 1.0), p(400.0, "loss", f64::NAN), p(500.0, "loss", 0.9), p(500.0, "grad", f64::INFINITY), p(600.0, "grad", f64::NAN)]);
        assert_eq!(f.invalid[0], InvalidValues { key: "loss".into(), step: Some(400.0), count: 1, recovered_at: Some(500.0) });
        assert_eq!(f.invalid[1], InvalidValues { key: "grad".into(), step: Some(500.0), count: 2, recovered_at: None });
    }

    #[test]
    fn a_continued_run_that_begins_again_is_noticed() {
        let repeat = Some(Expected { step: 32_000.0, share: 0.5 });
        assert!(Fold::of(&loss([0])).facts(repeat).started_over && Fold::of(&loss([10, 20])).facts(repeat).started_over);
        // Back at its last checkpoint, and one line at 0 before it loaded it.
        assert!(!Fold::of(&loss([29_000])).facts(repeat).started_over && !Fold::of(&loss([0, 32_010])).facts(repeat).started_over);
        let checkpoint = Some(Expected { step: 1000.0, share: 0.9 });
        assert!(Fold::of(&loss([500])).facts(checkpoint).started_over && !Fold::of(&loss([950])).facts(checkpoint).started_over);
    }

    #[test]
    fn batches_give_the_same_facts_as_the_whole_file_and_old_runs_are_filled() {
        let st = crate::llm::tests::test_state();
        st.db.lock().unwrap().execute("INSERT INTO projects(id,name,path) VALUES('p','p','.')", []).unwrap();
        let run: Run = serde_json::from_value(serde_json::json!({
            "id": format!("run_{}", uuid::Uuid::new_v4().simple()), "projectId": "p", "backend": "local", "command": "python t.py", "status": "running",
            "handle": {}, "metrics": {}, "gpu": false, "createdAt": 1
        }))
        .unwrap();
        compute::insert_run(&st, &run).unwrap();
        let v = loss([500, 600, 900, 0, 100]);
        let file = compute::run_dir(&st, &run.id).join("metrics.jsonl");
        let write = |n: usize| std::fs::write(&file, v[..n].iter().map(|p| serde_json::to_string(p).unwrap() + "\n").collect::<String>()).unwrap();
        write(2);
        add(&st, &run, &v[..2]);
        write(5);
        let f = add(&st, &run, &v[2..]);
        assert_eq!((f.points, f.resets.len(), f.health.text.as_str()), (5, 1, "Restarted at step 0 (was at 900)"));
        // A run from 0.6.1 has none; the start of the app adds them.
        st.db.lock().unwrap().execute("UPDATE runs SET status='succeeded' WHERE id=?1", [&run.id]).unwrap();
        assert!(compute::get_run(&st, &run.id).unwrap().facts.is_none());
        fill(&st);
        let f = compute::get_run(&st, &run.id).unwrap().facts.unwrap();
        assert_eq!((f.points, f.resets.len(), f.health.level.as_str()), (5, 1, "warn"));
        forget(&run.id);
    }

    #[test]
    fn steps_are_easy_to_read() {
        assert_eq!([step(0.0), step(900.0), step(32_000.0), step(1_234_567.0), step(0.5)], ["0", "900", "32,000", "1,234,567", "0.5"]);
    }
}
