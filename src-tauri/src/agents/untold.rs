//! What a run's numbers say and the answer left out. A model reads "loss 2.1" and reports success although
//! training began again at step 0. Whether the answer says so is checked here, and if it does not, Labmoss adds
//! one line of its own. No model is asked.
use std::sync::LazyLock;

use regex::Regex;

use crate::compute::{self, Run};
use crate::db::Part;
use crate::run_facts::{step, RunFacts};
use crate::state::SharedState;

static RUN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\brun_[A-Za-z0-9]+").unwrap());
const FROM: &str = "Labmoss: ";
/// Runs of one turn that get a line.
const MOST: usize = 4;

/// The runs this turn looked at or was told about: asked for by id, or the first one in the result when asked
/// for by name. A list of all runs is not a look at each.
fn seen(parts: &[Part], notice: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut add = |text: &str, most: usize| {
        // Words of Labmoss's own that look like an id.
        for m in RUN.find_iter(text).filter(|m| !matches!(m.as_str(), "run_id" | "run_ids" | "run_name" | "run_status" | "run_shell" | "run_dir")).take(most) {
            if !out.iter().any(|x| x == m.as_str()) {
                out.push(m.as_str().to_string());
            }
        }
    };
    for l in notice.lines().filter(|l| !l.trim_start().starts_with(['>', '|'])) {
        add(l, 1);
    }
    for p in parts {
        let Part::Tool { name, input, output, status, .. } = p else { continue };
        if status != "done" || !matches!(name.as_str(), "run_status" | "wait_for_run" | "compare_runs" | "stop_run") {
            continue;
        }
        let args: serde_json::Value = serde_json::from_str(input).unwrap_or_default();
        let list = args["run_ids"].as_array().into_iter().flatten();
        for asked in list.chain([&args["run_id"]]).filter_map(|v| v.as_str()).map(str::trim).filter(|v| !v.is_empty()) {
            let id = RUN.find(asked).is_some_and(|m| m.as_str() == asked);
            add(if id { asked } else { output.as_deref().unwrap_or("") }, 1);
        }
    }
    out
}

/// A sentence that says it, and not that it did not happen or will be done.
fn says(answer: &str, what: &Regex) -> bool {
    static NOT: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)(?:\b(?:no|not|never|without|zero|any|will|would|should|could|can|may|might|want me to|let me|if|i'll|i will)\b|n't)[\s\w,'-]{0,24}$").unwrap());
    // A point inside a number does not end a sentence.
    answer.replace("**", "").split(['\n', '!', '?', ';']).flat_map(|l| l.split(". ")).any(|s| what.find_iter(s).any(|m| !NOT.is_match(&s[..m.start()])))
}

fn tells_restart(answer: &str) -> bool {
    static R: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?i)\brestart(?:ed|s|ing)?\b|\b(?:start|begin|beg[au]n)(?:ed|s|ing|ning)? (?:\w+ ){0,3}(?:over|again|anew|from (?:scratch|zero|0|step 0|the (?:start|beginning)))|\b(?:back|reset|dropped|fell|returned) to (?:step )?(?:0|zero|one|1)\b|\bstep (?:count|counter|number)s? (?:\w+ )?(?:went|goes|jumped|jumps|fell) back|\breset(?:s|ting)?\b|\bfrom scratch\b",
        )
        .unwrap()
    });
    // "It did not continue" says it by itself.
    static DID_NOT: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)\b(?:did not|didn't|never|failed to|instead of) (?:actually |really |properly |correctly )?(?:resum|continu|carry on|pick)").unwrap());
    let plain = answer.replace('\u{2019}', "'");
    says(&plain, &R) || DID_NOT.is_match(&plain)
}

fn tells_invalid(answer: &str) -> bool {
    static R: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\bnans?\b|\bnot a number\b|\binf(?:inity|inite)?\b|\bdiverg\w*|\binvalid\b|\bexplod\w*|\bblew up\b").unwrap());
    says(&answer.replace('\u{2019}', "'"), &R)
}

/// What the answer does not say about one run, in one sentence without the subject.
fn missing(f: &RunFacts, answer: &str) -> Option<String> {
    let mut out: Vec<String> = Vec::new();
    if !tells_restart(answer) {
        if let (true, Some(from), Some(first)) = (f.started_over, f.expected_step, f.first_step) {
            out.push(format!("started again at step {} instead of going on from step {}", step(first), step(from)));
        } else if let Some(r) = f.restarts().next_back() {
            let n = f.restarts().count();
            let times = if n > 1 { format!(", {n} times in all") } else { String::new() };
            out.push(format!("restarted at step {} after step {}{times}", step(r.to), step(r.from)));
        }
    }
    if !tells_invalid(answer) {
        if let Some(i) = f.invalid.iter().find(|i| i.recovered_at.is_none()) {
            out.push(format!("has had no valid {} (NaN or infinite){}", i.key, i.step.map(|s| format!(" since step {}", step(s))).unwrap_or_default()));
        }
    }
    (!out.is_empty()).then(|| out.join(", and "))
}

/// The lines to add. `earlier`: the text of the answers before, where the same line may stand already.
fn lines(runs: &[Run], answer: &str, earlier: &str) -> Vec<String> {
    runs.iter()
        .filter_map(|r| {
            let what = missing(r.facts.as_ref()?, answer)?;
            let named = compute::run_label(r).or_else(|| compute::run_name(&r.command)).map(|n| format!("run {} ({n})", r.id)).unwrap_or_else(|| format!("run {}", r.id));
            let told = earlier.lines().any(|l| l.starts_with(FROM) && l.ends_with(&format!(" {what}.")) && (l.contains(&r.id) || l.contains("this run")));
            (!told).then(|| format!("{FROM}{} {what}.", if runs.len() == 1 { "this run" } else { &named }))
        })
        .take(MOST)
        .collect()
}

/// What to add to the answer that `parts` end with. Blocking.
pub(crate) fn note(st: &SharedState, project_id: &str, parts: &[Part], notice: &str, earlier: &str) -> Option<String> {
    let runs: Vec<Run> = seen(parts, notice).iter().filter_map(|id| compute::get_run(st, id).ok()).filter(|r| r.project_id == project_id).collect();
    let answer: String = parts.iter().filter_map(|p| if let Part::Text { text } = p { Some(text.as_str()) } else { None }).collect::<Vec<_>>().join("\n");
    let l = lines(&runs, &answer, earlier);
    (!l.is_empty()).then(|| l.join("\n\n"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::run_facts::{InvalidValues, StepReset};

    fn reset(from: f64, to: f64, kind: &str) -> StepReset {
        StepReset { from, to, t: 0, kind: kind.into() }
    }
    fn run(id: &str, facts: RunFacts) -> Run {
        serde_json::from_value(serde_json::json!({
            "id": id, "projectId": "p", "backend": "local", "command": "python train.py", "status": "succeeded", "handle": {}, "metrics": {},
            "gpu": false, "createdAt": 1, "facts": facts
        }))
        .unwrap()
    }

    #[test]
    fn a_restart_that_is_not_mentioned_gets_one_line() {
        let r = [run("run_a", RunFacts { resets: vec![reset(900.0, 0.0, "restart")], ..Default::default() })];
        assert_eq!(lines(&r, "The run finished with loss 2.1.", ""), ["Labmoss: this run restarted at step 0 after step 900."]);
        for told in ["It restarted at step 0.", "Training began again from step 0 after 900.", "It did not actually resume.", "The step counter went back to 0.", "**Restarted** once"] {
            assert!(lines(&r, told, "").is_empty(), "{told}");
        }
        for not in ["It ran without restarting.", "There were no restarts.", "It continued well and never restarted.", "I can restart it if you like.", "Should I restart?"] {
            assert_eq!(lines(&r, not, "").len(), 1, "{not}");
        }
        // Said in an earlier answer of this chat.
        assert!(lines(&r, "Still fine.", "Labmoss: this run restarted at step 0 after step 900.").is_empty());
        // An epoch that counts from its own start is no restart.
        assert!(lines(&[run("run_a", RunFacts { resets: vec![reset(900.0, 0.0, "phase")], ..Default::default() })], "Good.", "").is_empty());
        assert!(lines(&[run("run_a", RunFacts::default())], "Good.", "").is_empty());
    }

    #[test]
    fn started_over_and_values_that_are_no_numbers() {
        let over = run("run_a", RunFacts { started_over: true, expected_step: Some(32000.0), first_step: Some(1.0), ..Default::default() });
        let nan = |recovered_at| InvalidValues { key: "loss".into(), step: Some(500.0), count: 9, recovered_at };
        let bad = run("run_b", RunFacts { invalid: vec![nan(None)], ..Default::default() });
        let l = lines(&[over, bad], "Both runs are done.", "");
        assert_eq!(l, ["Labmoss: run run_a started again at step 1 instead of going on from step 32,000.", "Labmoss: run run_b has had no valid loss (NaN or infinite) since step 500."]);
        let bad = [run("run_b", RunFacts { invalid: vec![nan(None)], ..Default::default() })];
        assert!(lines(&bad, "The loss became NaN at step 500.", "").is_empty());
        assert_eq!(lines(&bad, "No NaN was seen.", "").len(), 1);
        assert!(lines(&[run("run_b", RunFacts { invalid: vec![nan(Some(510.0))], ..Default::default() })], "Good.", "").is_empty());
    }

    #[test]
    fn only_runs_that_were_looked_at_count() {
        let tool = |name: &str, input: &str, output: &str| Part::Tool {
            id: "1".into(), name: name.into(), input: input.into(), output: Some(output.into()), status: "done".into(), started_at: None, ended_at: None, waited_ms: None,
        };
        let parts = [
            tool("run_status", "{}", "- run_x1 [failed]\n- run_x2 [failed]"),
            tool("run_status", "{\"run_id\": \"run_a\"}", "run_a, continues run_z"),
            tool("wait_for_run", "{\"run_id\": \"ladder_G\"}", "The run has already ended.\nrun_b [succeeded]"),
            tool("read_file", "{\"path\": \"run_c\"}", "run_c"),
        ];
        assert_eq!(seen(&parts, "Run run_n (local) finished"), ["run_n", "run_a", "run_b"]);
    }
}
