//! Stops an agent that goes in circles. The old check saw only the same call three times in a row;
//! a model that alternates two calls, or keeps failing with one tool in slightly different ways, got
//! through and used up its steps.
use std::collections::VecDeque;

use sha2::{Digest, Sha256};

/// Calls looked back on.
const WINDOW: usize = 12;
/// The same call with the same result this often is a loop.
const SAME: usize = 3;
/// One tool failing this often in a row is a loop, whatever the arguments.
const FAILS: usize = 4;
/// After this many warnings the turn is ended with a report.
pub const GIVE_UP: usize = 2;

/// Tools that can be run next to each other: they read and change nothing.
pub const READ_ONLY: &[&str] =
    &["read_file", "list_files", "search_files", "search_papers", "web_search", "fetch_url", "hf_search", "find_dataset", "inspect_dataset", "research_state", "compare_runs"];

#[derive(Default)]
pub struct LoopGuard {
    seen: VecDeque<(String, [u8; 8], bool)>,
    fails: (String, usize),
    pub warnings: usize,
}

fn hash(s: &str) -> [u8; 8] {
    let d = Sha256::digest(s.as_bytes());
    let mut h = [0u8; 8];
    h.copy_from_slice(&d[..8]);
    h
}

/// The step did not happen because the user, or nobody, answered.
pub fn refused(result: &str) -> bool {
    result.starts_with("User denied") || result.starts_with("Not run:")
}

impl LoopGuard {
    /// Note a call and what came back. Returns what to tell the model when it is going in circles.
    pub fn note(&mut self, tool: &str, args: &str, result: &str) -> Option<String> {
        let failed = result.starts_with("Error") || refused(result);
        // Something changed: what was read before may now read differently.
        if !failed && matches!(tool, "write_file" | "edit_file" | "run_shell" | "launch_run" | "continue_run" | "restore_code") {
            self.seen.clear();
            self.fails = (String::new(), 0);
            return None;
        }
        if failed && self.fails.0 == tool {
            self.fails.1 += 1;
        } else {
            self.fails = (tool.to_string(), usize::from(failed));
        }
        let key = format!("{tool}|{args}");
        let h = hash(result);
        let same = 1 + self.seen.iter().filter(|(k, r, _)| *k == key && *r == h).count();
        self.seen.push_back((key, h, failed));
        if self.seen.len() > WINDOW {
            self.seen.pop_front();
        }
        let why = if same >= SAME {
            format!("You called {tool} with the same arguments {same} times and got the same result each time. It will not change.")
        } else if self.fails.1 >= FAILS {
            format!("{tool} failed {} times in a row. Read the error text: the same kind of call will keep failing.", self.fails.1)
        } else {
            return None;
        };
        self.seen.clear();
        self.fails = (String::new(), 0);
        self.warnings += 1;
        Some(if self.warnings >= GIVE_UP {
            format!("[Labmoss loop guard] {why} This is the second time in this turn, so tools are off now. Report what you found, what blocks you and what you would need.")
        } else {
            format!("[Labmoss loop guard] {why} Use what you already have, try a different approach, or stop and report what blocks you.")
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sees_circles_that_are_not_consecutive() {
        let mut g = LoopGuard::default();
        // A-B-A-B-A: the third A with the same result.
        assert!(g.note("read_file", "a", "one").is_none());
        assert!(g.note("list_files", "", "x").is_none());
        assert!(g.note("read_file", "a", "one").is_none());
        assert!(g.note("list_files", "", "x").is_none());
        assert!(g.note("read_file", "a", "one").is_some());
        assert_eq!(g.warnings, 1);
    }

    #[test]
    fn a_changed_result_or_an_edit_is_progress() {
        let mut g = LoopGuard::default();
        for i in 0..6 {
            assert!(g.note("run_status", "r1", &format!("step {i}")).is_none());
        }
        for _ in 0..5 {
            assert!(g.note("read_file", "a", "one").is_none());
            assert!(g.note("edit_file", "a", "Edited").is_none());
        }
    }

    #[test]
    fn a_denied_step_is_no_progress() {
        let mut g = LoopGuard::default();
        for i in 0..3 {
            assert!(g.note("edit_file", &format!("{i}"), "User denied this action. Do not").is_none());
        }
        assert!(g.note("edit_file", "3", "User denied this action. Do not").is_some());
    }

    #[test]
    fn one_tool_failing_in_different_ways_is_a_circle() {
        let mut g = LoopGuard::default();
        for i in 0..3 {
            assert!(g.note("edit_file", &format!("try {i}"), &format!("Error: no match {i}")).is_none());
        }
        let w = g.note("edit_file", "try 3", "Error: no match 3").unwrap();
        assert!(w.contains("failed 4 times"));
        // A failure of another tool in between starts the count again.
        for i in 0..3 {
            assert!(g.note("edit_file", &format!("t{i}"), &format!("Error: {i}")).is_none());
        }
        assert!(g.note("read_file", "x", "Error: missing").is_none());
        assert!(g.note("edit_file", "t9", "Error: 9").is_none());
        // The second warning ends the turn.
        for _ in 0..2 {
            g.note("search_files", "q", "nothing");
        }
        assert!(g.note("search_files", "q", "nothing").unwrap().contains("tools are off"));
    }
}
