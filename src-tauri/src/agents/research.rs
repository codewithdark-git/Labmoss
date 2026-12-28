//! Research memory: the experiment archive, the project's research goal and distilled lessons.
//!
//! This is Labmoss's recursive self-improvement loop. Every experiment (a run plus the idea
//! behind it) is archived with its metric; keep / discard is decided by the metric against the
//! goal, never by the model. The archive, the best result and the lessons go into every agent
//! prompt of the project, so later chats build on what earlier ones learned. Parent selection
//! follows the archive-based methods (Darwin Gödel Machine, ShinkaEvolve, AIDE): prefer strong
//! experiments that have few children yet, and show a couple of other ideas for diversity.
use anyhow::{anyhow, bail, Result};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::State;

use crate::commands::CmdResult;
use crate::compute;
use crate::db::{self, Project, ResearchGoal};
use crate::state::{AppState, SharedState};

/// What an experiment can change. Success is counted for each, so the next idea goes where gains are.
pub const AREAS: [&str; 7] = ["data", "model", "optimizer", "regularization", "training", "inference", "other"];
/// Distill lessons every this many recorded experiments.
pub const DISTILL_EVERY: usize = 5;
/// AutoResearch experiment budget per chat when the goal sets none.
pub const DEFAULT_MAX_RUNS: u32 = 20;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Experiment {
    pub id: String,
    pub project_id: String,
    pub run_id: Option<String>,
    pub parent_id: Option<String>,
    pub chat_id: Option<String>,
    pub hypothesis: String,
    pub change: String,
    pub metric: Option<f64>,
    /// "keep" | "discard" | "crash" | "baseline"
    pub status: String,
    pub lesson: String,
    pub created_at: i64,
    /// One of [`AREAS`], empty for older experiments.
    pub area: String,
    /// The metric the agent expected before the run.
    pub expected: Option<f64>,
    /// The best value the run reported on the way. `metric` is the one that counts: the last.
    pub best: Option<f64>,
    pub last: Option<f64>,
    /// Why the result cannot be relied on; empty when it was checked, None when nobody looked yet
    /// (recorded before 0.6.1, see [`audit`]).
    pub doubt: Option<String>,
}

impl Experiment {
    /// A result that may lead: doubtful ones stay in the archive but nothing is compared with them.
    fn trusted(&self) -> bool {
        self.doubt.as_deref().is_none_or(str::is_empty)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Lesson {
    pub id: String,
    pub text: String,
    pub experiment_id: Option<String>,
    pub created_at: i64,
}

const EXP_COLS: &str = "id,project_id,run_id,parent_id,chat_id,hypothesis,change,metric,status,lesson,created_at,area,expected,best,last,doubt";

fn row_exp(r: &rusqlite::Row) -> rusqlite::Result<Experiment> {
    Ok(Experiment {
        id: r.get(0)?,
        project_id: r.get(1)?,
        run_id: r.get(2)?,
        parent_id: r.get(3)?,
        chat_id: r.get(4)?,
        hypothesis: r.get::<_, Option<String>>(5)?.unwrap_or_default(),
        change: r.get::<_, Option<String>>(6)?.unwrap_or_default(),
        metric: r.get(7)?,
        status: r.get(8)?,
        lesson: r.get::<_, Option<String>>(9)?.unwrap_or_default(),
        created_at: r.get::<_, Option<i64>>(10)?.unwrap_or(0),
        area: r.get::<_, Option<String>>(11)?.unwrap_or_default(),
        expected: r.get(12)?,
        best: r.get(13)?,
        last: r.get(14)?,
        doubt: r.get(15)?,
    })
}

/// Oldest first.
pub fn list(st: &AppState, project_id: &str) -> Result<Vec<Experiment>> {
    let db = st.db.lock().unwrap();
    let mut stmt = db.prepare(&format!("SELECT {EXP_COLS} FROM experiments WHERE project_id=?1 ORDER BY created_at ASC"))?;
    let v = stmt.query_map([project_id], row_exp)?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(v)
}

fn insert(st: &AppState, e: &Experiment) -> Result<()> {
    let db = st.db.lock().unwrap();
    db.execute(
        &format!("INSERT INTO experiments({EXP_COLS}) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16)"),
        params![e.id, e.project_id, e.run_id, e.parent_id, e.chat_id, e.hypothesis, e.change, e.metric, e.status, e.lesson, e.created_at, e.area, e.expected, e.best, e.last, e.doubt],
    )?;
    Ok(())
}

/// The lessons among the project's memory, oldest first.
pub fn lessons(st: &AppState, project_id: &str) -> Result<Vec<Lesson>> {
    let v = crate::memory::list(st, project_id)?;
    Ok(v.into_iter().filter(|m| m.kind == "lesson").map(Lesson::from).collect())
}

impl From<crate::memory::Memory> for Lesson {
    fn from(m: crate::memory::Memory) -> Self {
        Lesson { id: m.id, text: m.text, experiment_id: m.experiment_id, created_at: m.created_at }
    }
}

pub fn add_lesson(st: &AppState, project_id: &str, text: &str, chat_id: Option<&str>, experiment_id: Option<&str>) -> Result<Lesson> {
    crate::memory::save(st, project_id, crate::memory::New { kind: "lesson", text, chat_id, experiment_id, replaces: None }).map(Lesson::from)
}

// ---------------------------------------------------------------------------
// Scoring
// ---------------------------------------------------------------------------

fn better(goal: &ResearchGoal, a: f64, b: f64) -> bool {
    if goal.direction == "min" { a < b } else { a > b }
}

/// Scores that are written as a fraction by one program and in percent by the next.
fn has_two_units(metric: &str) -> bool {
    let k = metric.to_lowercase();
    crate::health::is_score(&k) || k.split(['_', '/', '-', '.', ' ']).any(|w| matches!(w, "wer" | "cer" | "eer" | "ap"))
}

/// Whether two values of a score are in different units: 90.5 and 0.54.
fn units_differ(metric: &str, a: f64, b: f64) -> bool {
    let (lo, hi) = if a.abs() < b.abs() { (a.abs(), b.abs()) } else { (b.abs(), a.abs()) };
    has_two_units(metric) && lo > 0.0 && lo <= 1.0 && hi > 1.5 && hi <= 100.0
}

/// The target in the unit the runs report: a goal of 90.5 is 0.905 when the runs print fractions.
pub fn target_of(goal: &ResearchGoal, exps: &[Experiment]) -> Option<f64> {
    let t = goal.target?;
    let top = exps.iter().filter(|e| e.trusted()).filter_map(|e| e.metric).filter(|m| m.is_finite()).fold(0.0f64, |a, m| a.max(m.abs()));
    Some(match units_differ(&goal.metric, t, top) {
        true if t.abs() > top => t / 100.0,
        true => t * 100.0,
        false => t,
    })
}

/// Best kept (or baseline) experiment with a metric.
pub fn best<'a>(goal: &ResearchGoal, exps: &'a [Experiment]) -> Option<&'a Experiment> {
    exps.iter()
        .filter(|e| matches!(e.status.as_str(), "keep" | "baseline") && e.trusted())
        .filter(|e| e.metric.is_some_and(f64::is_finite))
        .fold(None, |acc: Option<&Experiment>, e| match acc {
            Some(b) if !better(goal, e.metric.unwrap(), b.metric.unwrap()) => Some(b),
            _ => Some(e),
        })
}

pub fn target_reached(goal: &ResearchGoal, exps: &[Experiment]) -> bool {
    match (target_of(goal, exps), best(goal, exps).and_then(|b| b.metric)) {
        (Some(t), Some(m)) => if goal.direction == "min" { m <= t } else { m >= t },
        _ => false,
    }
}

/// Parent to build on next: kept experiments scored by rank (sigmoid-ish) divided by
/// 1 + number of children, so strong but unexplored branches win (DGM-style).
pub fn suggest_parent<'a>(goal: &ResearchGoal, exps: &'a [Experiment]) -> Option<&'a Experiment> {
    let mut kept: Vec<&Experiment> =
        exps.iter().filter(|e| matches!(e.status.as_str(), "keep" | "baseline") && e.trusted() && e.metric.is_some_and(f64::is_finite)).collect();
    if kept.is_empty() {
        return None;
    }
    kept.sort_by(|a, b| {
        let (x, y) = (a.metric.unwrap(), b.metric.unwrap());
        let o = x.partial_cmp(&y).unwrap_or(std::cmp::Ordering::Equal);
        if goal.direction == "min" { o } else { o.reverse() }
    });
    let n = kept.len() as f64;
    kept.iter()
        .enumerate()
        .map(|(rank, e)| {
            let quality = 1.0 - rank as f64 / n; // 1.0 for the best
            let children = exps.iter().filter(|c| c.parent_id.as_deref() == Some(e.id.as_str())).count() as f64;
            (quality / (1.0 + children), *e)
        })
        .fold(None, |acc: Option<(f64, &Experiment)>, (s, e)| match acc {
            Some((bs, be)) if bs >= s => Some((bs, be)),
            _ => Some((s, e)),
        })
        .map(|(_, e)| e)
}

fn fmt(v: Option<f64>) -> String {
    match v {
        Some(x) if x.abs() >= 1000.0 || x == x.trunc() => format!("{x}"),
        Some(x) => format!("{x:.4}"),
        None => "-".into(),
    }
}

fn short(s: &str, n: usize) -> String {
    let t = s.replace('\n', " ");
    if t.chars().count() > n { format!("{}…", t.chars().take(n).collect::<String>()) } else { t }
}

// ---------------------------------------------------------------------------
// Learning from the archive
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AreaScore {
    pub area: String,
    pub tried: usize,
    /// Of those, how many became the new best.
    pub kept: usize,
}

/// What the experiments so far say about the next one.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Strategy {
    /// "baseline" | "fix" | "exploit" | "widen" | "jump" | "done"
    pub phase: String,
    /// Finished experiments since the best one.
    pub since_best: usize,
    pub areas: Vec<AreaScore>,
    /// Change of the metric against the first result, in the goal's direction (positive is better).
    pub gain: Option<f64>,
    /// How many predictions could be checked, and how many of them were too hopeful.
    pub predicted: usize,
    pub hopeful: usize,
    pub advice: String,
}

/// Decide how bold the next idea should be. After a gain, go on where it came from; after a few
/// experiments without one, try something else; after many, leave this branch.
pub fn strategy(goal: &ResearchGoal, exps: &[Experiment]) -> Strategy {
    let exps: Vec<Experiment> = exps.iter().filter(|e| e.trusted()).cloned().collect();
    let exps = exps.as_slice();
    let mut areas: Vec<AreaScore> = Vec::new();
    for e in exps.iter().filter(|e| e.status != "baseline" && !e.area.is_empty()) {
        let a = match areas.iter_mut().position(|a| a.area == e.area) {
            Some(i) => &mut areas[i],
            None => {
                areas.push(AreaScore { area: e.area.clone(), tried: 0, kept: 0 });
                areas.last_mut().unwrap()
            }
        };
        a.tried += 1;
        a.kept += usize::from(e.status == "keep");
    }
    areas.sort_by(|a, b| (b.kept * a.tried).cmp(&(a.kept * b.tried)).then(b.tried.cmp(&a.tried)));
    let b = best(goal, exps);
    let at = b.and_then(|b| exps.iter().position(|e| e.id == b.id));
    let since: &[Experiment] = at.map(|i| &exps[i + 1..]).unwrap_or(exps);
    let since_best = since.iter().filter(|e| e.status != "crash").count();
    let crashes = exps.iter().rev().take_while(|e| e.status == "crash").count();
    let gain = b.and_then(|b| b.metric).zip(exps.iter().find_map(|e| e.metric.filter(|m| m.is_finite()))).map(|(b, first)| {
        if goal.direction == "min" { first - b } else { b - first }
    });
    let checked: Vec<(f64, f64)> = exps.iter().filter_map(|e| e.expected.zip(e.metric)).filter(|(a, b)| a.is_finite() && b.is_finite()).collect();
    let hopeful = checked.iter().filter(|(e, m)| better(goal, *e, *m)).count();

    let untried: Vec<&str> = AREAS.iter().filter(|a| **a != "other" && !areas.iter().any(|t| t.area == **a)).copied().collect();
    let good = areas.first().filter(|a| a.kept > 0);
    let bad: Vec<&str> = areas.iter().filter(|a| a.kept == 0 && a.tried >= 3).map(|a| a.area.as_str()).collect();
    let (phase, mut advice) = if b.is_none() {
        ("baseline", "Measure the unchanged code first. Everything later is compared with it.".to_string())
    } else if target_reached(goal, exps) {
        ("done", "The target is reached. Report it; go on only if the user asks for more.".to_string())
    } else if crashes >= 2 {
        ("fix", format!("The last {crashes} experiments crashed. Go back to the best code and make a smaller change, checked with a short smoke run first."))
    } else if since_best >= 6 {
        ("jump", format!(
            "{since_best} experiments without a gain: small changes on this branch are used up. Read the lessons and one or two papers, then try a \
             different kind of change{}. Ask researcher, analyst and explorer for ideas in one reply first.",
            match suggest_parent(goal, exps).filter(|p| Some(p.id.as_str()) != b.map(|b| b.id.as_str())) {
                Some(p) => format!(", or build on {} instead of the best", p.id),
                None => String::new(),
            }
        ))
    } else if since_best >= 3 {
        ("widen", format!("{since_best} experiments without a gain. Change a different part than the last ones. First ask analyst and explorer for ideas: two delegate calls in one reply."))
    } else {
        ("exploit", match good {
            Some(a) => format!("Go on with one change at a time. So far {} changes paid off most ({} of {}).", a.area, a.kept, a.tried),
            None => "Go on with one change at a time, the one you expect most from first.".to_string(),
        })
    };
    if matches!(phase, "widen" | "jump") && !untried.is_empty() {
        advice.push_str(&format!(" Not tried yet: {}.", untried.join(", ")));
    }
    if matches!(phase, "exploit" | "widen" | "jump") && !bad.is_empty() {
        advice.push_str(&format!(" No gain in three or more tries: {}.", bad.join(", ")));
    }
    if checked.len() >= 3 && hopeful * 4 >= checked.len() * 3 {
        advice.push_str(&format!(" Your predictions were too hopeful in {hopeful} of {} cases: expect less, and test the reason first.", checked.len()));
    }
    Strategy { phase: phase.into(), since_best, areas, gain, predicted: checked.len(), hopeful, advice }
}

fn strategy_text(s: &Strategy) -> String {
    let mut t = String::new();
    if !s.areas.is_empty() {
        let v: Vec<String> = s.areas.iter().map(|a| format!("{} {}/{}", a.area, a.kept, a.tried)).collect();
        t.push_str(&format!("Gains by kind of change (kept/tried): {}.\n", v.join(", ")));
    }
    t.push_str(&format!("Next step: {}\n", s.advice));
    t
}

// ---------------------------------------------------------------------------
// Prompt block
// ---------------------------------------------------------------------------

/// The research-memory block for the system prompt. Empty when the project has no goal and
/// no experiments.
pub fn prompt_block(st: &AppState, project: &Project) -> String {
    let exps = list(st, &project.id).unwrap_or_default();
    let lessons = lessons(st, &project.id).unwrap_or_default();
    let Some(goal) = project.settings.goal.clone() else {
        if exps.is_empty() {
            return String::new();
        }
        return "\n## Research memory\nNo research goal is set. Ask the user for the metric to optimize, then call set_research_goal.\n".into();
    };
    let mut s = format!(
        "\n## Research memory (persists across chats; this is how the project improves over time)\nGoal: {}\nMetric: {} ({}){}{}\n",
        if goal.objective.trim().is_empty() { "(not described)" } else { goal.objective.trim() },
        goal.metric,
        if goal.direction == "min" { "lower is better" } else { "higher is better" },
        goal.baseline.map(|b| format!(", baseline {}", fmt(Some(b)))).unwrap_or_default(),
        goal.target.map(|t| format!(", target {}", fmt(Some(t)))).unwrap_or_default(),
    );
    if let Some(t) = target_of(&goal, &exps).filter(|t| Some(*t) != goal.target) {
        s.push_str(&format!("The runs report {} in another unit than the goal: the target counts as {}.\n", goal.metric, fmt(Some(t))));
    }
    let b = best(&goal, &exps);
    match b {
        Some(b) => s.push_str(&format!(
            "Best so far: {} = {} ({}, run {}): {}\n",
            goal.metric,
            fmt(b.metric),
            b.id,
            b.run_id.as_deref().unwrap_or("-"),
            short(&b.hypothesis, 160)
        )),
        None => s.push_str("No result yet: establish a baseline first (run the code unchanged and record it with status baseline).\n"),
    }
    if !exps.is_empty() {
        let kept = exps.iter().filter(|e| e.status == "keep").count();
        let crashed = exps.iter().filter(|e| e.status == "crash").count();
        s.push_str(&format!("{} experiments: {kept} kept, {} discarded, {crashed} crashed. Recent:\n", exps.len(), exps.len() - kept - crashed - exps.iter().filter(|e| e.status == "baseline").count()));
        for e in exps.iter().rev().take(8) {
            let mark = if e.trusted() { "" } else { ", unverified" };
            s.push_str(&format!("- {} [{}{mark}] {}={} {}\n", e.id, e.status, goal.metric, fmt(e.metric), short(&e.hypothesis, 110)));
        }
        let doubtful = exps.iter().filter(|e| !e.trusted()).count();
        if doubtful > 0 {
            s.push_str(&format!("{doubtful} are unverified: do not rely on their numbers or on lessons drawn from them, and never report them as results.\n"));
        }
        if let Some(p) = suggest_parent(&goal, &exps) {
            if Some(p.id.as_str()) != b.map(|b| b.id.as_str()) {
                s.push_str(&format!("Under-explored strong branch worth building on: {} ({}={}).\n", p.id, goal.metric, fmt(p.metric)));
            }
        }
        s.push_str(&strategy_text(&strategy(&goal, &exps)));
    }
    let since = exps.len() % DISTILL_EVERY;
    if exps.len() >= DISTILL_EVERY && since == 0 && lessons.iter().all(|l| l.created_at < exps.last().map(|e| e.created_at).unwrap_or(0)) {
        s.push_str("It is time to distill: call remember (kind lesson) with 1-3 general lessons from the recent experiments (what works, what never works).\n");
    }
    s.push_str("Before proposing an idea, check it against the experiments above and the lessons you remember: do not repeat a discarded idea unless you change it materially.\n");
    s
}

fn lessons_text(lessons: &[Lesson]) -> String {
    if lessons.is_empty() {
        return String::new();
    }
    let mut s = String::from("Lessons learned:\n");
    for l in lessons.iter().rev().take(20).rev() {
        s.push_str(&format!("- {}\n", short(&l.text, 220)));
    }
    s
}

/// AutoResearch instructions (permission mode "autoresearch").
pub fn autoresearch_guidance(goal: Option<&ResearchGoal>, used: usize) -> String {
    let budget = goal.and_then(|g| g.max_runs).unwrap_or(DEFAULT_MAX_RUNS);
    format!(
        r#"
## AutoResearch mode is ON
You run an autonomous research loop. The user is not watching; do not ask questions, decide.
1. If no research goal is set, infer the metric from the code (what the eval prints) and call set_research_goal.
   Then write a plan with update_plan: baseline, the ideas in the order you will try them, the final report. Follow it, tick off
   each idea when it is recorded, and change the plan when a result says so.
   You work in the project folder itself. Never copy the project or its code to another folder or file to keep a version: Labmoss
   keeps a checkpoint of every file you change with write_file or edit_file, and restore_code goes back to the code of any run.
2. If there is no baseline, launch the code unchanged and record it with status "baseline".
3. Loop: pick ONE idea (build on the best or the suggested branch, use lessons, avoid discarded ideas), make a
   small focused change, launch_run, wait_for_run, then record_experiment with the run id. Labmoss decides keep or
   discard from the metric: the last value the run reports counts, the best one on the way is only stored next to it.
   If the script goes back to its best checkpoint, evaluate that at the end and report it last. Only numbers in ::lf::
   lines count, and a run with the same code and command as an earlier one is not an experiment. Before each run write down the number you expect and why; pass it as expected, with the
   area of the change. A wrong prediction teaches more than a small gain: say in the lesson why it was wrong.
   Follow "Next step" of the research memory on how bold the next idea should be. On discard, call restore_code with the best run id before the next idea.
   On a crash, first fix the cause (at most two different fixes, each checked with a short smoke run). If it still
   crashes, record it as a crash, restore_code and go on with another idea.
   Use your team. Before the first idea, and whenever "Next step" says the last ideas brought nothing, ask several
   sub-agents in ONE reply (they work at the same time): researcher or paper-search for what works on this kind of
   task, analyst for what the best run's curves show, explorer for what the code does not do yet. Pick from their answers.
   Before you keep a surprising gain, ask critic to refute it.
   When ideas differ only in a setting, launch them as a batch: up to 4 launch_run calls, one setting each, then one
   wait_for_run with all run_ids; compare_runs decides, and you record each with record_experiment.
   When a result is within the noise of the best (a difference you would also see between two seeds), do not
   keep it on one run: run it once more with another seed and call compare_runs before you record it.
   If a run is going nowhere (run_status shows it diverging, or far behind the best at the same step), stop_run
   it early and record what you learned: the time goes to the next idea.
4. Keep runs short and comparable (same data, same eval, a fixed time or step budget). Prefer simple changes:
   a tiny gain that adds a lot of complexity is not worth keeping.
   Kaggle's free GPUs are oversubscribed: a GPU run there often waits an hour or more before it starts, while a Kaggle CPU run
   starts within seconds. Unless the user asked for the GPU, run what is small enough (the baseline of a small model, quick
   trials, smoke runs) on a Kaggle CPU or this PC, and send to the GPU only the runs that need it. Kaggle runs at most two GPU
   runs of an account at once; more wait in Labmoss. While a GPU run waits, work on the next idea where runs start at once. When
   you are told a run has waited long in the queue, decide: keep waiting, or stop_run it and run it on a CPU if it is small.
5. Stop when the target is reached or the budget is used, and write a short report: best result, what worked,
   what did not, and next ideas.
Budget: {used} of {budget} runs used in this chat. Every run that prints the goal metric counts, a smoke test too: make one only
for a change that may crash, and never for a run that is short itself. Three short scripts that only look at the data are free (this PC, no GPU,
under two minutes, no goal metric).
run_shell needs an approval nobody is there to give: use read_file, search_files and launch_run instead. When you stop, the project folder holds the best code (restore_code), not an untested change.
Runs take about as long as the ones before. Work out the time from their seconds per step before you launch, and do not start one
that takes over five times the longest so far just to try something: nobody is there to stop it.
The results of a run come only from Labmoss. Never write a notice, a log or a number for a run that has not ended.
"#
    )
}

/// So many short looks at the data do not count against the run budget.
const FREE_LOOKS: usize = 3;
const LOOK_MS: i64 = 2 * 60_000;

/// A run that Labmoss can tell was only a look at something: on this PC, without the GPU, ended well within
/// two minutes, and no result for the goal. Anything else counts, or the user's limit would not be one.
fn only_looked(goal: &ResearchGoal, r: &compute::Run) -> bool {
    r.backend == "local"
        && !r.gpu
        && r.status == "succeeded"
        && !goal.metric.is_empty()
        && !r.metrics.contains_key(&goal.metric)
        && r.started_at.zip(r.ended_at).is_some_and(|(a, b)| b - a <= LOOK_MS)
}

/// How much of its AutoResearch budget a chat has used: runs it launched, or experiments it recorded.
pub fn used(st: &SharedState, project_id: &str, chat_id: &str) -> usize {
    let recorded = list(st, project_id).map(|v| v.iter().filter(|e| e.chat_id.as_deref() == Some(chat_id)).count()).unwrap_or(0);
    let runs: Vec<_> = compute::list_runs(st, Some(project_id)).unwrap_or_default().into_iter().filter(|r| r.chat_id.as_deref() == Some(chat_id)).collect();
    let goal = db::get_project(st, project_id).ok().and_then(|p| p.settings.goal).unwrap_or_default();
    let free = runs.iter().filter(|r| only_looked(&goal, r)).count().min(FREE_LOOKS);
    recorded.max(runs.len() - free)
}

// ---------------------------------------------------------------------------
// Agent tools
// ---------------------------------------------------------------------------

fn arg<'a>(args: &'a Value, k: &str) -> Option<&'a str> {
    args.get(k).and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty())
}

/// set_research_goal: saves the goal in the project settings. While AutoResearch runs (`ar`) the user's
/// goal stays as it is, and so does the agent's own once there are results: a loop that can move its
/// target could always say that it reached it.
pub fn tool_set_goal(st: &SharedState, project: &mut Project, args: &Value, ar: bool) -> Result<String> {
    let metric = arg(args, "metric").ok_or_else(|| anyhow!("metric is required"))?.to_string();
    let mut g = project.settings.goal.clone().unwrap_or_default();
    if ar && !g.metric.is_empty() && (!g.by_agent || !list(st, &project.id)?.is_empty()) {
        bail!(
            "The goal is set and stays: {} {}{}. Go on with the loop. Only the user can change it, on the Research page.",
            if g.direction == "min" { "minimize" } else { "maximize" },
            g.metric,
            g.target.map(|t| format!(", target {}", fmt(Some(t)))).unwrap_or_default()
        );
    }
    g.by_agent = g.metric.is_empty() || g.by_agent;
    g.metric = metric;
    g.direction = if arg(args, "direction").is_some_and(|d| d.eq_ignore_ascii_case("min")) { "min".into() } else { "max".into() };
    if let Some(o) = arg(args, "objective") {
        g.objective = o.chars().take(500).collect();
    }
    if let Some(t) = args.get("target").and_then(Value::as_f64) {
        g.target = Some(t);
    }
    if let Some(b) = args.get("baseline").and_then(Value::as_f64) {
        g.baseline = Some(b);
    }
    // The agent may only tighten the AutoResearch run budget (when the user names a limit);
    // raising it stays a user decision on the Research page.
    if let Some(n) = args.get("max_runs").and_then(Value::as_u64) {
        let cap = g.max_runs.unwrap_or(DEFAULT_MAX_RUNS);
        g.max_runs = Some((n.max(1) as u32).min(cap));
    }
    project.settings.goal = Some(g.clone());
    db::upsert_project(st, project)?;
    Ok(format!(
        "Research goal saved: {} {} ({}){}.",
        if g.direction == "min" { "minimize" } else { "maximize" },
        g.metric,
        short(&g.objective, 120),
        g.target.map(|t| format!(", target {}", fmt(Some(t)))).unwrap_or_default()
            + &g.max_runs.map(|n| format!(", at most {n} runs per AutoResearch chat")).unwrap_or_default()
    ))
}

/// record_experiment: archive one experiment. Keep/discard is decided here from the metric.
pub fn tool_record(st: &SharedState, project: &Project, chat_id: &str, args: &Value) -> Result<String> {
    let goal = project.settings.goal.clone().ok_or_else(|| anyhow!("No research goal yet: call set_research_goal first."))?;
    let hypothesis = arg(args, "hypothesis").ok_or_else(|| anyhow!("hypothesis is required"))?;
    let id = arg(args, "run_id").ok_or_else(|| anyhow!("run_id is required: an experiment is a run whose numbers Labmoss has read"))?;
    let run = compute::get_run(st, id).map_err(|_| anyhow!("run {id} not found"))?;
    if run.project_id != project.id {
        bail!("run {id} belongs to another project");
    }
    if !run.is_terminal() {
        bail!("run {id} is still {}: wait for it to end (wait_for_run) before recording it", run.status);
    }
    let exps = list(st, &project.id)?;
    if let Some(e) = exps.iter().find(|e| e.run_id.as_deref() == Some(id)) {
        bail!("run {id} is already recorded as {} ({})", e.id, e.status);
    }
    let failed = run.status != "succeeded";
    // What the run reported counts, not what the agent says it was, and not a number that happens to be in the log.
    let (top, last) = reported(st, &run, &goal);
    if !failed && last.is_none() {
        bail!(
            "Not recorded: run {id} never reported {m}. Only a value the run itself reports counts. Print it in a line like \
             ::lf:: {{\"step\": 10, \"{m}\": 0.5}} and run again. If this run was only a look at something, it is not an experiment: leave it out.",
            m = goal.metric
        );
    }
    if !failed {
        if let Some(e) = same_as(st, &run, &exps) {
            bail!(
                "Not recorded: run {id} has the same code, command and data as {} (run {}), so it tested nothing new. If you meant to change \
                 something, the change did not reach the code: check that the edit was saved and that the script uses it, then run again. For \
                 another seed, pass it in the command.",
                e.id,
                e.run_id.as_deref().unwrap_or("-")
            );
        }
    }
    let metric = last;
    let said = args.get("metric").and_then(Value::as_f64);
    let prev_best = best(&goal, &exps).and_then(|b| b.metric);
    if let Some((m, p)) = metric.zip(prev_best).filter(|(m, p)| !failed && units_differ(&goal.metric, *m, *p)) {
        bail!(
            "Not recorded: run {id} reports {} = {}, but the best result so far is {}. One is in percent, the other a fraction, so they \
             cannot be compared. Report {} in the same unit as before and run again.",
            goal.metric, fmt(Some(m)), fmt(Some(p)), goal.metric
        );
    }
    let doubt = if failed { None } else { made_up_data(&compute::log_tail(st, id, 200_000), &format!("{hypothesis} {} {}", arg(args, "change").unwrap_or(""), goal.objective)) };
    let status = if failed || metric.is_none_or(|m| !m.is_finite()) {
        "crash"
    } else if doubt.is_some() {
        "discard"
    } else if prev_best.is_none() {
        // The first result is the baseline. A later "baseline" is compared like any other result:
        // a worse one must not become the code the next experiments build on.
        "baseline"
    } else if better(&goal, metric.unwrap(), prev_best.unwrap()) {
        "keep"
    } else {
        "discard"
    };
    let parent = arg(args, "parent_id")
        .map(str::to_string)
        .and_then(|p| exps.iter().find(|e| e.id == p || e.run_id.as_deref() == Some(&p)).map(|e| e.id.clone()))
        .or_else(|| best(&goal, &exps).map(|b| b.id.clone()));
    let e = Experiment {
        id: db::new_id("exp"),
        project_id: project.id.clone(),
        run_id: Some(id.to_string()),
        parent_id: parent,
        chat_id: Some(chat_id.to_string()),
        hypothesis: hypothesis.chars().take(600).collect(),
        change: arg(args, "change").unwrap_or("").chars().take(1200).collect(),
        metric,
        status: status.into(),
        lesson: arg(args, "lesson").unwrap_or("").chars().take(400).collect(),
        created_at: db::now_ms(),
        area: arg(args, "area").map(str::to_lowercase).filter(|a| AREAS.contains(&a.as_str())).unwrap_or_default(),
        expected: args.get("expected").and_then(Value::as_f64).filter(|x| x.is_finite()),
        best: top,
        last,
        doubt: Some(doubt.clone().unwrap_or_default()),
    };
    insert(st, &e)?;
    if !e.lesson.is_empty() {
        let _ = add_lesson(st, &project.id, &e.lesson, Some(chat_id), Some(&e.id));
    }
    let mut out = format!("Recorded {} as {}: {} = {}", e.id, e.status.to_uppercase(), goal.metric, fmt(e.metric));
    if let Some((t, l)) = top.zip(last).filter(|(t, l)| (t - l).abs() > 1e-4 * l.abs().max(1.0)) {
        out.push_str(&format!(" at the end (its best was {}, but the last value {} counts)", fmt(Some(t)), fmt(Some(l))));
    }
    if let Some(d) = &doubt {
        out.push_str(&format!(". UNVERIFIED, so it cannot become the best: {d}"));
    }
    match (status, prev_best) {
        ("discard", _) if doubt.is_some() => {}
        ("keep", Some(p)) => out.push_str(&format!(" (new best, previous {}).", fmt(Some(p)))),
        ("discard", Some(p)) => out.push_str(&format!(
            " (best is still {}). Restore the best code with restore_code before trying the next idea.",
            fmt(Some(p))
        )),
        ("crash", _) => out.push_str(". The run failed, diverged or was stopped: read its log tail (run_status), fix the bug if it is trivial, else restore_code and move on."),
        ("baseline", _) => out.push_str(" (baseline)."),
        _ => out.push('.'),
    }
    if let Some((s, p)) = said.zip(last).filter(|(s, p)| (s - p).abs() > 1e-4 * p.abs().max(1.0)) {
        out.push_str(&format!(" You gave {}, but the run reported {}, and that counts.", fmt(Some(s)), fmt(Some(p))));
    }
    if let Some((x, m)) = e.expected.zip(e.metric) {
        out.push_str(&format!(" You expected {}, it was {}.", fmt(Some(x)), fmt(Some(m))));
    }
    let all = list(st, &project.id)?;
    if target_reached(&goal, &all) {
        out.push_str(" TARGET REACHED.");
    }
    if all.len() % DISTILL_EVERY == 0 {
        out.push_str(" Distill 1-3 general lessons with remember (kind lesson) now.");
    }
    out.push_str(&format!("\n{}", strategy_text(&strategy(&goal, &all)).trim_end()));
    Ok(out)
}

/// research_state: full archive as text.
pub fn tool_state(st: &SharedState, project: &Project) -> Result<String> {
    let exps = list(st, &project.id)?;
    let goal = project.settings.goal.clone();
    let mut out = String::new();
    match &goal {
        Some(g) => out.push_str(&format!(
            "Goal: {} {} {}{}\n",
            if g.direction == "min" { "minimize" } else { "maximize" },
            g.metric,
            short(&g.objective, 200),
            g.target.map(|t| format!(" (target {})", fmt(Some(t)))).unwrap_or_default()
        )),
        None => out.push_str("No research goal set.\n"),
    }
    if exps.is_empty() {
        out.push_str("No experiments recorded yet.\n");
    }
    for e in &exps {
        out.push_str(&format!(
            "- {} [{}] metric={}{} run={} parent={}\n  idea: {}\n{}{}{}",
            e.id,
            e.status,
            fmt(e.metric),
            e.best.filter(|b| Some(*b) != e.metric).map(|b| format!(" (best on the way {})", fmt(Some(b)))).unwrap_or_default(),
            e.run_id.as_deref().unwrap_or("-"),
            e.parent_id.as_deref().unwrap_or("-"),
            short(&e.hypothesis, 300),
            if e.change.is_empty() { String::new() } else { format!("  change: {}\n", short(&e.change, 300)) },
            if e.lesson.is_empty() { String::new() } else { format!("  lesson: {}\n", short(&e.lesson, 200)) },
            if e.trusted() { String::new() } else { format!("  UNVERIFIED, do not rely on it: {}\n", e.doubt.as_deref().unwrap_or("")) },
        ));
    }
    if let Some(g) = &goal {
        if let Some(b) = best(g, &exps) {
            out.push_str(&format!("Best: {} ({}), run {}\n", b.id, fmt(b.metric), b.run_id.as_deref().unwrap_or("-")));
        }
        if let Some(p) = suggest_parent(g, &exps) {
            out.push_str(&format!("Suggested parent: {}\n", p.id));
        }
        out.push_str(&strategy_text(&strategy(g, &exps)));
    }
    let ls = lessons(st, &project.id)?;
    out.push_str(&lessons_text(&ls));
    Ok(out)
}

/// The best and the last value of the goal metric that a run reported in its ::lf:: lines.
fn reported(st: &SharedState, run: &compute::Run, goal: &ResearchGoal) -> (Option<f64>, Option<f64>) {
    let key = run.metrics.keys().find(|k| **k == goal.metric).or_else(|| run.metrics.keys().find(|k| k.eq_ignore_ascii_case(&goal.metric)));
    let Some(key) = key else { return (None, None) };
    let last = run.metrics.get(key).and_then(Value::as_f64).filter(|v| v.is_finite());
    let top = compute::read_metrics(st, &run.id)
        .iter()
        .filter(|p| &p.key == key && p.value.is_finite())
        .map(|p| p.value)
        .chain(last)
        .reduce(|a, b| if better(goal, b, a) { b } else { a });
    (top, last)
}

/// Same command, code and data. Runs from before the code was noted never match.
fn repeats(a: &compute::Run, b: &compute::Run) -> bool {
    let of = |r: &compute::Run, k: &str| r.handle.get(k).cloned().unwrap_or(Value::Null);
    let words = |c: &str| c.split_whitespace().map(str::to_string).collect::<Vec<_>>();
    a.id != b.id && of(a, "code").is_string() && ["code", "settings", "datasets", "resume"].iter().all(|k| of(a, k) == of(b, k)) && words(&a.command) == words(&b.command)
}

/// The recorded experiment this run only repeats. One that crashed does not count: running it again is a real try.
fn same_as<'a>(st: &SharedState, run: &compute::Run, exps: &'a [Experiment]) -> Option<&'a Experiment> {
    exps.iter().filter(|e| e.status != "crash").find(|e| {
        e.run_id.as_deref().and_then(|id| compute::get_run(st, id).ok()).is_some_and(|r| repeats(run, &r) && !settings_differ(st, run, &r))
    })
}

/// For runs from before 0.6.1, which have no mark of their settings files: read from the copy they kept.
fn settings_differ(st: &SharedState, a: &compute::Run, b: &compute::Run) -> bool {
    let read = |r: &compute::Run| -> Option<std::collections::BTreeMap<String, u32>> {
        let mut z = zip::ZipArchive::new(std::fs::File::open(compute::snapshot_path(st, &r.id)?).ok()?).ok()?;
        let mut out = std::collections::BTreeMap::new();
        for i in 0..z.len() {
            let f = z.by_index(i).ok()?;
            let name = f.name().to_lowercase();
            let file = name.rsplit('/').next().unwrap_or("");
            let settings = ["config", "param", "arg", "setting"].iter().any(|w| file.contains(w)) || r.command.to_lowercase().contains(file);
            if file.ends_with(".json") && settings {
                out.insert(name.clone(), f.crc32());
            }
        }
        Some(out)
    };
    read(a).zip(read(b)).is_some_and(|(x, y)| x != y)
}

/// A run that says it trained on generated data, while the idea does not mention it. Such a result says
/// nothing about the real data.
fn made_up_data(log: &str, idea: &str) -> Option<String> {
    static SAYS: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"(?i)\b(us(e|es|ing)|generat(e|ed|ing)|creat(e|ed|ing)|fall(s|ing)? back to|fallback|with|on)\b[^\n]{0,40}\b(synthetic|dummy|fake|mock|made-up|simulated)\b[^\n]{0,20}\b(data|dataset|features?|videos?|samples?|images?|clips?)\b").unwrap()
    });
    let idea = idea.to_lowercase();
    if ["synthetic", "dummy", "fake", "mock", "simulated"].iter().any(|w| idea.contains(w)) {
        return None;
    }
    let line = log.lines().find(|l| SAYS.is_match(l))?;
    Some(format!("the log says the data was not real (\"{}\").", short(line.trim(), 160)))
}

/// Looks once at every experiment recorded before 0.6.1, when a number from the log, the best value on the way or a
/// repeated run could be taken for a result. What cannot be confirmed from the run is marked and no longer leads.
pub fn audit(st: &SharedState) -> Result<()> {
    for project in db::list_projects(st)? {
        let Some(goal) = project.settings.goal.as_ref().filter(|g| !g.metric.is_empty()) else { continue };
        let exps = list(st, &project.id)?;
        for (i, e) in exps.iter().enumerate().filter(|(_, e)| e.doubt.is_none()) {
            let run = e.run_id.as_deref().and_then(|id| compute::get_run(st, id).ok());
            let (top, last) = run.as_ref().map(|r| reported(st, r, goal)).unwrap_or_default();
            let doubt = match (&run, last, e.metric) {
                _ if e.status == "crash" => String::new(),
                (None, ..) => "its run was deleted, so the number cannot be checked.".to_string(),
                (Some(r), ..) if r.status == "diverged" => "the loss of its run became NaN.".into(),
                (Some(_), None, _) => format!("its run never reported {}.", goal.metric),
                (Some(_), Some(l), Some(m)) if (l - m).abs() > 1e-3 * l.abs().max(1e-6) => {
                    format!("it was recorded as {}, but the run ended at {}.", fmt(Some(m)), fmt(Some(l)))
                }
                (Some(r), ..) => match same_as(st, r, &exps[..i]) {
                    Some(o) => format!("it has the same code and command as {}.", o.id),
                    None => made_up_data(&compute::log_tail(st, &r.id, 200_000), &format!("{} {} {}", e.hypothesis, e.change, goal.objective)).unwrap_or_default(),
                },
            };
            let db = st.db.lock().unwrap();
            db.execute("UPDATE experiments SET best=?2, last=?3, doubt=?4 WHERE id=?1", params![e.id, top, last, doubt])?;
        }
    }
    Ok(())
}

/// Where in the list of the agent's changes the run started. None for runs from before 0.6.1.
fn checkpoint_of(st: &SharedState, run_id: &str) -> Option<u64> {
    compute::get_run(st, run_id).ok()?.handle.get("checkpoint")?.as_u64()
}

/// Whether the project folder holds other code now than the run used.
fn folder_differs(st: &SharedState, project: &Project, run_id: &str) -> bool {
    if let Some(at) = checkpoint_of(st, run_id) {
        return crate::code_history::differs(&st.data_dir, &project.id, std::path::Path::new(&project.path), at);
    }
    let differs = || -> Option<bool> {
        let mut z = zip::ZipArchive::new(std::fs::File::open(compute::snapshot_path(st, run_id)?).ok()?).ok()?;
        for i in 0..z.len() {
            let mut entry = z.by_index(i).ok()?;
            let Some(rel) = entry.enclosed_name().filter(|_| entry.is_file()) else { continue };
            // Notes and logs go on; only code decides what a run does.
            if !matches!(rel.extension().and_then(|x| x.to_str()), Some("py" | "yaml" | "yml" | "json" | "toml" | "sh")) {
                continue;
            }
            let mut buf = Vec::new();
            std::io::Read::read_to_end(&mut entry, &mut buf).ok()?;
            if std::fs::read(std::path::Path::new(&project.path).join(&rel)).ok() != Some(buf) {
                return Some(true);
            }
        }
        Some(false)
    };
    differs().unwrap_or(false)
}

/// Ended runs that printed the goal metric and are in no experiment.
fn unrecorded(goal: &ResearchGoal, runs: &[compute::Run], exps: &[Experiment]) -> Vec<String> {
    runs.iter()
        .filter(|r| r.is_terminal() && r.metrics.contains_key(&goal.metric) && !exps.iter().any(|e| e.run_id.as_deref() == Some(&r.id)))
        // A repeat of a recorded run is refused, so nobody is asked to record it.
        .filter(|r| !runs.iter().any(|o| repeats(r, o) && exps.iter().any(|e| e.status != "crash" && e.run_id.as_deref() == Some(&o.id))))
        .map(|r| r.id.clone())
        .collect()
}

/// Added to a launch in an AutoResearch loop: decisions rest on what is recorded, so results do not wait for the end.
pub fn launch_note(st: &SharedState, project: &Project, chat_id: &str) -> Option<String> {
    let goal = project.settings.goal.as_ref().filter(|g| !g.metric.is_empty())?;
    let runs: Vec<_> = compute::list_runs(st, Some(&project.id)).ok()?.into_iter().filter(|r| r.chat_id.as_deref() == Some(chat_id)).collect();
    let loose = unrecorded(goal, &runs, &list(st, &project.id).ok()?);
    (!loose.is_empty()).then(|| format!("Not recorded yet: {}. Call record_experiment for those that tested something, before you wait.", loose.join(", ")))
}

/// What an AutoResearch loop still has to do when the agent ends its turn with nothing running; None
/// when it is really finished. Nobody is there to say "go on".
pub fn unfinished(st: &SharedState, project_id: &str, chat_id: &str, asked: bool) -> Option<String> {
    let project = db::get_project(st, project_id).ok()?;
    let goal = project.settings.goal.clone().filter(|g| !g.metric.is_empty())?;
    let exps = list(st, project_id).ok()?;
    let runs: Vec<_> = compute::list_runs(st, Some(project_id)).ok()?.into_iter().filter(|r| r.chat_id.as_deref() == Some(chat_id)).collect();
    if runs.is_empty() || runs.iter().any(|r| !r.is_terminal()) {
        return None;
    }
    let budget = goal.max_runs.unwrap_or(DEFAULT_MAX_RUNS) as usize;
    let mut todo = Vec::new();
    // Asked for once: what is still missing after that are smoke tests.
    let loose = if asked { Vec::new() } else { unrecorded(&goal, &runs, &exps) };
    if !loose.is_empty() {
        todo.push(format!(
            "Not recorded yet: {}. Call record_experiment for each that tested something, also when it was worse: later chats learn only from \
             what is recorded. Leave out smoke tests and repeats.",
            loose.join(", ")
        ));
    }
    if target_reached(&goal, &exps) || used(st, project_id, chat_id) >= budget {
        // With runs still to record, the best one is not known yet; the next look gets to the folder.
        let run = best(&goal, &exps).and_then(|b| b.run_id.as_deref()).filter(|r| loose.is_empty() && folder_differs(st, &project, r));
        let Some(run) = run else { return (!todo.is_empty()).then(|| todo.join(" ")) };
        todo.push(format!("The project folder does not hold the best version, but code changed after it. Call restore_code with {run}, then say so in one sentence. Do not repeat the report."));
    } else {
        let s = strategy(&goal, &exps);
        todo.push(format!(
            "The loop is not finished: the target is not reached and {} of {budget} runs are left. {} Go on now. If you are sure no idea can help, restore the \
             best code and say why in the report.",
            budget - used(st, project_id, chat_id),
            s.advice
        ));
    }
    Some(todo.join(" "))
}

/// restore_code: go back to the code a run used, by undoing the agent's later changes. Runs from before
/// 0.6.1 have a copy of their code instead.
pub fn tool_restore(st: &SharedState, project: &Project, args: &Value) -> Result<String> {
    let id = arg(args, "run_id").ok_or_else(|| anyhow!("run_id is required"))?;
    let run = compute::get_run(st, id).map_err(|_| anyhow!("run {id} not found"))?;
    if run.project_id != project.id {
        bail!("run {id} belongs to another project");
    }
    let root = std::path::PathBuf::from(&project.path);
    if let Some(at) = checkpoint_of(st, id) {
        let r = crate::code_history::restore(&st.data_dir, &project.id, &root, at)?;
        let mut out = format!("Back to the code of run {id}.");
        for (what, files) in [
            ("Put back", &r.back),
            ("Removed, because they were made after it", &r.removed),
            ("Left as they are, because someone else changed them since", &r.left),
        ] {
            if !files.is_empty() {
                out.push_str(&format!(" {what}: {}.", files.join(", ")));
            }
        }
        if r == Default::default() {
            out.push_str(" Your file changes since then: none, so nothing had to be put back.");
        }
        return Ok(out);
    }
    let Some(snap) = compute::snapshot_path(st, id) else {
        bail!("run {id} has no checkpoint of its code on this PC");
    };
    let f = std::fs::File::open(&snap)?;
    let mut z = zip::ZipArchive::new(f)?;
    let mut restored = std::collections::HashSet::new();
    let mut changed = 0usize;
    for i in 0..z.len() {
        let mut entry = z.by_index(i)?;
        let Some(rel) = entry.enclosed_name() else { continue };
        if entry.is_dir() {
            continue;
        }
        let dest = root.join(&rel);
        let mut buf = Vec::new();
        std::io::Read::read_to_end(&mut entry, &mut buf)?;
        restored.insert(rel.to_string_lossy().replace('\\', "/"));
        if std::fs::read(&dest).ok().as_deref() == Some(buf.as_slice()) {
            continue;
        }
        if let Some(p) = dest.parent() {
            std::fs::create_dir_all(p)?;
        }
        std::fs::write(&dest, &buf)?;
        changed += 1;
    }
    // Files the agent added since that snapshot (code only; data folders are left alone).
    let mut extra = Vec::new();
    for e in walkdir::WalkDir::new(&root).max_depth(3).into_iter().flatten() {
        if !e.file_type().is_file() {
            continue;
        }
        let rel = e.path().strip_prefix(&root).map(|p| p.to_string_lossy().replace('\\', "/")).unwrap_or_default();
        let code = rel.ends_with(".py") || rel.ends_with(".yaml") || rel.ends_with(".yml") || rel.ends_with(".json") || rel.ends_with(".sh");
        if code && !restored.contains(&rel) && !rel.starts_with('.') && !rel.contains("/.") {
            extra.push(rel);
        }
    }
    let mut out = format!("Restored the code of run {id}: {changed} file(s) changed, {} in the snapshot.", restored.len());
    if !extra.is_empty() {
        extra.truncate(15);
        out.push_str(&format!(" Files not in that snapshot (delete them if they belong to the discarded idea): {}", extra.join(", ")));
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResearchOverview {
    pub goal: Option<ResearchGoal>,
    pub experiments: Vec<Experiment>,
    pub lessons: Vec<Lesson>,
    pub best_id: Option<String>,
    pub suggested_parent_id: Option<String>,
    pub target_reached: bool,
    /// The target in the unit the runs report.
    pub target: Option<f64>,
    pub strategy: Option<Strategy>,
}

#[tauri::command]
pub fn research_overview(state: State<'_, SharedState>, project_id: String) -> CmdResult<ResearchOverview> {
    let st = state.inner();
    let p = db::get_project(st, &project_id).map_err(|e| e.to_string())?;
    let experiments = list(st, &project_id).map_err(|e| e.to_string())?;
    let lessons = lessons(st, &project_id).map_err(|e| e.to_string())?;
    let goal = p.settings.goal.clone();
    let (best_id, suggested_parent_id, reached) = match &goal {
        Some(g) => (
            best(g, &experiments).map(|e| e.id.clone()),
            suggest_parent(g, &experiments).map(|e| e.id.clone()),
            target_reached(g, &experiments),
        ),
        None => (None, None, false),
    };
    let strategy = goal.as_ref().map(|g| strategy(g, &experiments));
    let target = goal.as_ref().and_then(|g| target_of(g, &experiments));
    Ok(ResearchOverview { goal, experiments, lessons, best_id, suggested_parent_id, target_reached: reached, target, strategy })
}

#[tauri::command]
pub fn delete_experiment(state: State<'_, SharedState>, id: String) -> CmdResult<()> {
    let db = state.db.lock().unwrap();
    db.execute("UPDATE experiments SET parent_id=NULL WHERE parent_id=?1", [&id]).map_err(|e| e.to_string())?;
    db.execute("DELETE FROM experiments WHERE id=?1", [&id]).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn save_lesson(app: tauri::AppHandle, state: State<'_, SharedState>, project_id: String, text: String) -> CmdResult<Lesson> {
    let l = add_lesson(state.inner(), &project_id, &text, None, None).map_err(|e| e.to_string())?;
    crate::memory::changed(&app, &project_id);
    Ok(l)
}

#[tauri::command]
pub fn delete_lesson(app: tauri::AppHandle, state: State<'_, SharedState>, id: String) -> CmdResult<()> {
    let project: Option<String> = {
        let db = state.db.lock().unwrap();
        let p = db.query_row("SELECT project_id FROM lessons WHERE id=?1", [&id], |r| r.get(0)).ok();
        db.execute("DELETE FROM lessons WHERE id=?1", [&id]).map_err(|e| e.to_string())?;
        p
    };
    if let Some(p) = project {
        crate::memory::changed(&app, &p);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn exp(id: &str, status: &str, m: Option<f64>, parent: Option<&str>) -> Experiment {
        Experiment {
            id: id.into(), project_id: "p".into(), run_id: None, parent_id: parent.map(Into::into), chat_id: None,
            hypothesis: id.into(), change: String::new(), metric: m, status: status.into(), lesson: String::new(), created_at: 0,
            area: String::new(), expected: None, best: m, last: m, doubt: Some(String::new()),
        }
    }

    fn goal(dir: &str, target: Option<f64>) -> ResearchGoal {
        ResearchGoal { metric: "acc".into(), direction: dir.into(), target, ..Default::default() }
    }

    #[test]
    fn best_respects_direction_and_status() {
        let v = vec![exp("a", "baseline", Some(0.5), None), exp("b", "keep", Some(0.7), Some("a")), exp("c", "discard", Some(0.9), Some("b"))];
        assert_eq!(best(&goal("max", None), &v).unwrap().id, "b");
        assert_eq!(best(&goal("min", None), &v).unwrap().id, "a");
        assert!(target_reached(&goal("max", Some(0.7)), &v));
        assert!(!target_reached(&goal("max", Some(0.8)), &v));
    }

    #[test]
    fn a_loop_cannot_move_its_goal_or_its_numbers() {
        let unfinished = |st: &SharedState, p: &str, c: &str| super::unfinished(st, p, c, false);
        let st = crate::llm::tests::test_state();
        let dir = st.data_dir.join("proj");
        std::fs::create_dir_all(&dir).unwrap();
        let mut p = Project { id: "p".into(), name: "p".into(), path: dir.display().to_string(), run_command: String::new(), default_backend: "local".into(), settings: Default::default(), created_at: 0 };
        p.settings.goal = Some(goal("max", Some(0.9)));
        db::upsert_project(&st, &p).unwrap();
        let easier = serde_json::json!({"metric": "acc", "direction": "max", "target": 0.5});
        assert!(tool_set_goal(&st, &mut p, &easier, true).unwrap_err().to_string().contains("target 0.9"));
        assert_eq!(db::get_project(&st, "p").unwrap().settings.goal.unwrap().target, Some(0.9));
        // Asked for in a normal chat it is the user's wish; a goal the agent set may be corrected until there are results.
        tool_set_goal(&st, &mut p, &easier, false).unwrap();
        p.settings.goal = None;
        tool_set_goal(&st, &mut p, &easier, true).unwrap();
        tool_set_goal(&st, &mut p, &serde_json::json!({"metric": "acc", "direction": "max", "target": 0.8}), true).unwrap();
        // A number the agent gives does not replace what the run printed.
        let run: compute::Run = serde_json::from_value(serde_json::json!({
            "id": "run_1", "projectId": "p", "chatId": "c", "backend": "local", "command": "python train.py", "status": "succeeded",
            "handle": {}, "metrics": {"acc": 0.6}, "gpu": false, "createdAt": 1
        }))
        .unwrap();
        compute::insert_run(&st, &run).unwrap();
        let out = tool_record(&st, &p, "c", &serde_json::json!({"run_id": "run_1", "hypothesis": "h", "metric": 0.95})).unwrap();
        assert!(out.contains("acc = 0.6000") && out.contains("You gave 0.9500") && !out.contains("TARGET REACHED"), "{out}");
        assert!(tool_set_goal(&st, &mut p, &easier, true).is_err());
        assert_eq!(used(&st, "p", "c"), 1);
        // Looking at the data is free.
        let look: compute::Run = serde_json::from_value(serde_json::json!({
            "id": "run_look", "projectId": "p", "chatId": "c", "backend": "local", "command": "python look.py", "status": "succeeded",
            "handle": {}, "metrics": {}, "gpu": false, "createdAt": 2, "startedAt": 1000, "endedAt": 31000
        }))
        .unwrap();
        compute::insert_run(&st, &look).unwrap();
        assert_eq!(used(&st, "p", "c"), 1);
        // Only a short one on this PC without the GPU.
        let g = goal("max", None);
        assert!(only_looked(&g, &look));
        for changed in [
            compute::Run { gpu: true, ..look.clone() },
            compute::Run { backend: "kaggle".into(), ..look.clone() },
            compute::Run { ended_at: Some(1000 + LOOK_MS + 1), ..look.clone() },
            compute::Run { ended_at: None, ..look.clone() },
            compute::Run { status: "failed".into(), ..look.clone() },
        ] {
            assert!(!only_looked(&g, &changed), "{changed:?}");
        }
        let made_up = serde_json::json!({"run_id": "run_look", "hypothesis": "h", "metric": 0.95});
        assert!(tool_record(&st, &p, "c", &made_up).unwrap_err().to_string().contains("never reported acc"));
        let go = unfinished(&st, "p", "c").unwrap();
        assert!(go.contains("19 of 20 runs are left"), "{go}");
        // At the end the folder has to hold the best version.
        p.settings.goal.as_mut().unwrap().max_runs = Some(1);
        db::upsert_project(&st, &p).unwrap();
        std::fs::write(dir.join("train.py"), "best").unwrap();
        let snap = st.data_dir.join("runs").join("run_1").join("snapshot.zip");
        std::fs::create_dir_all(snap.parent().unwrap()).unwrap();
        compute::make_snapshot(&dir, &snap).unwrap();
        assert_eq!(unfinished(&st, "p", "c"), None);
        std::fs::write(dir.join("train.py"), "untested").unwrap();
        assert!(unfinished(&st, "p", "c").unwrap().contains("restore_code with run_1"));
        // A result nobody recorded comes first, also when the budget is used up.
        let worse: compute::Run = serde_json::from_value(serde_json::json!({
            "id": "run_2", "projectId": "p", "chatId": "c", "backend": "local", "command": "python train.py --lr 1", "status": "succeeded",
            "handle": {}, "metrics": {"acc": 0.4}, "gpu": false, "createdAt": 3
        }))
        .unwrap();
        compute::insert_run(&st, &worse).unwrap();
        let ask = unfinished(&st, "p", "c").unwrap();
        assert!(ask.contains("Not recorded yet: run_2") && !ask.contains("restore_code"), "{ask}");
        assert!(super::launch_note(&st, &p, "c").unwrap().contains("run_2"));
        // Asked once; then the folder has its turn, whatever was left out.
        assert!(super::unfinished(&st, "p", "c", true).unwrap().contains("restore_code with run_1"));
        tool_record(&st, &p, "c", &serde_json::json!({"run_id": "run_2", "hypothesis": "h2"})).unwrap();
        assert!(unfinished(&st, "p", "c").unwrap().contains("restore_code with run_1"));
        tool_restore(&st, &p, &serde_json::json!({"run_id": "run_1"})).unwrap();
        assert_eq!(unfinished(&st, "p", "c"), None);
    }

    #[test]
    fn only_a_real_result_is_recorded() {
        let st = crate::llm::tests::test_state();
        let mut p = Project { id: "p".into(), name: "p".into(), path: st.data_dir.display().to_string(), run_command: String::new(), default_backend: "local".into(), settings: Default::default(), created_at: 0 };
        p.settings.goal = Some(goal("max", Some(90.5)));
        db::upsert_project(&st, &p).unwrap();
        let add = |id: &str, code: &str, status: &str, acc: f64, points: &[f64]| {
            let run: compute::Run = serde_json::from_value(serde_json::json!({
                "id": id, "projectId": "p", "chatId": "c", "backend": "local", "command": "python train.py", "status": status,
                "handle": {"code": code}, "metrics": {"acc": acc}, "gpu": false, "createdAt": 1
            }))
            .unwrap();
            compute::insert_run(&st, &run).unwrap();
            let text: String = points.iter().map(|v| format!("{{\"step\":1,\"key\":\"acc\",\"value\":{v},\"t\":1}}\n")).collect();
            std::fs::write(compute::run_dir(&st, id).join("metrics.jsonl"), text).unwrap();
        };
        let record = |id: &str, idea: &str| tool_record(&st, &p, "c", &serde_json::json!({"run_id": id, "hypothesis": idea}));
        // The last value counts, also for a run that was better on the way.
        add("run_a", "one", "succeeded", 0.42, &[0.3, 0.58, 0.42]);
        let out = record("run_a", "baseline").unwrap();
        assert!(out.contains("acc = 0.4200") && out.contains("best was 0.5800"), "{out}");
        let e = &list(&st, "p").unwrap()[0];
        assert_eq!((e.metric, e.best, e.last), (Some(0.42), Some(0.58), Some(0.42)));
        // The goal is in percent, the runs are not.
        assert_eq!(target_of(p.settings.goal.as_ref().unwrap(), &list(&st, "p").unwrap()), Some(0.905));
        // The same code again is not an experiment, whatever it is called, and nobody is asked to record it.
        add("run_b", "one", "succeeded", 0.44, &[0.44]);
        assert!(record("run_b", "cosine annealing").unwrap_err().to_string().contains("same code"));
        assert_eq!(launch_note(&st, &p, "c"), None);
        // Another unit, and a run whose loss became NaN.
        add("run_c", "two", "succeeded", 54.0, &[54.0]);
        assert!(record("run_c", "x").unwrap_err().to_string().contains("percent"));
        add("run_d", "three", "diverged", 0.9, &[0.9]);
        assert!(record("run_d", "y").unwrap().contains("CRASH"));
        // Data that is not real never leads.
        add("run_e", "four", "succeeded", 0.8, &[0.8]);
        std::fs::write(compute::log_path(&st, "run_e"), "XD-Violence not found, using synthetic data\n").unwrap();
        assert!(record("run_e", "train on real XD-Violence").unwrap().contains("UNVERIFIED"));
        assert_eq!(best(p.settings.goal.as_ref().unwrap(), &list(&st, "p").unwrap()).unwrap().run_id.as_deref(), Some("run_a"));
        assert!(made_up_data("training on real data", "").is_none() && made_up_data("using synthetic data", "a synthetic toy task").is_none());
        // Older records are looked at once: the best value on the way was taken for the result.
        add("run_f", "five", "succeeded", 0.42, &[0.58, 0.42]);
        add("run_g", "six", "succeeded", 0.5, &[0.5]);
        for (id, run, m) in [("old_f", Some("run_f"), 0.58), ("old_g", Some("run_g"), 0.5), ("old_h", None, 0.99)] {
            insert(&st, &Experiment { project_id: "p".into(), run_id: run.map(Into::into), doubt: None, created_at: 9_000_000_000_000, ..exp(id, "keep", Some(m), None) }).unwrap();
        }
        audit(&st).unwrap();
        let all = list(&st, "p").unwrap();
        let of = |id: &str| all.iter().find(|e| e.id == id).unwrap().doubt.clone().unwrap();
        assert!(of("old_f").contains("ended at 0.4200") && of("old_g").is_empty() && of("old_h").contains("deleted"));
        assert_eq!(best(p.settings.goal.as_ref().unwrap(), &all).unwrap().id, "old_g");
    }

    #[test]
    fn the_next_step_follows_the_results() {
        let g = goal("max", Some(0.9));
        assert_eq!(strategy(&g, &[]).phase, "baseline");
        let of = |id: &str, status: &str, m: f64, area: &str, x: f64| Experiment { area: area.into(), expected: Some(x), ..exp(id, status, Some(m), None) };
        let mut v = vec![exp("a", "baseline", Some(0.5), None), of("b", "keep", 0.6, "optimizer", 0.7)];
        let s = strategy(&g, &v);
        assert_eq!((s.phase.as_str(), s.since_best), ("exploit", 0));
        assert!(s.advice.contains("optimizer") && (s.gain.unwrap() - 0.1).abs() < 1e-9);
        for i in 0..3 {
            v.push(of(&format!("c{i}"), "discard", 0.55, "model", 0.7));
        }
        let s = strategy(&g, &v);
        assert_eq!((s.phase.as_str(), s.since_best, s.predicted, s.hopeful), ("widen", 3, 4, 4));
        assert!(s.advice.contains("Not tried yet: data") && s.advice.contains("No gain in three or more tries: model") && s.advice.contains("too hopeful in 4 of 4"), "{}", s.advice);
        for i in 0..3 {
            v.push(of(&format!("d{i}"), "discard", 0.5, "data", 0.6));
        }
        assert_eq!(strategy(&g, &v).phase, "jump");
        v.push(exp("x", "crash", None, None));
        v.push(exp("y", "crash", None, None));
        assert_eq!(strategy(&g, &v).phase, "fix");
        v.push(exp("z", "keep", Some(0.95), None));
        assert_eq!(strategy(&g, &v).phase, "done");
    }

    #[test]
    fn parent_prefers_unexplored_strong_branch() {
        let mut v = vec![exp("a", "baseline", Some(0.5), None), exp("b", "keep", Some(0.8), Some("a")), exp("c", "keep", Some(0.79), Some("a"))];
        assert_eq!(suggest_parent(&goal("max", None), &v).unwrap().id, "b");
        for i in 0..3 {
            v.push(exp(&format!("d{i}"), "discard", Some(0.1), Some("b")));
        }
        assert_eq!(suggest_parent(&goal("max", None), &v).unwrap().id, "c");
    }
}
