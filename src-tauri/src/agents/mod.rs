//! Agents: the built-in research agent (OpenAI-compatible providers) and
//! adapters for local agent CLIs (Claude Code, Codex, Pi, OpenCode).
pub mod after_edit;
pub mod builtin;
pub mod continue_run;
pub mod edit;
pub mod external;
pub mod guard;
pub mod library;
pub mod research;
pub mod skills;
pub mod sub;
pub mod untold;

/// Agents that run inside Labmoss (OpenAI-compatible providers). Since v0.6 both ids are one unified
/// agent, shown as "Labmoss"; "mlintern" stays for older chats and always gets the ML workflow.
pub fn is_builtin(agent: &str) -> bool {
    matches!(agent, "builtin" | "mlintern")
}

use crate::db::Project;

/// The Labmoss playbook appended to every agent's system prompt.
pub fn playbook(project: &Project, backend_hint: &str) -> String {
    format!(
        r#"You are a research agent working inside Labmoss, a local research workspace on Windows.

Project: {name}
Project folder (your working directory): {path}
Default run command: {cmd}
Default compute backend: {backend}

How to work:
- Ground hypotheses in literature first when the question is open-ended; cite arXiv ids.
- Change one thing per experiment. Keep a short log of what you tried and why in NOTES.md.
- Make training/eval scripts print metrics as single lines:  ::lf:: {{"step": 10, "of": 1000, "loss": 1.23, "acc": 0.5}}  ("of" is the total number of steps; it gives the user a progress bar and the time left)
  Labmoss parses these into charts. Print one line per step or eval.
- Every training script must be able to continue after a stop. Save model, optimizer, scheduler and the step together to
  $LF_OUT, with the step in the name (step_1000.pt). When LF_RESUME_FROM is set, load it (torch.load with weights_only=True) and start at
  LF_START_STEP (steps already done): `for step in range(start + 1, total + 1)`. The total stays the same: 2000 steps
  stopped at 1000 means 1000 more, never 2000 more. Print the real step number, not one counted from the restart.
  With the Hugging Face Trainer pass resume_from_checkpoint to trainer.train().
- Prefer small, fast runs first (smoke test), then scale.
- Compute backends: "local" uses this machine (GPU if present, CUDA via the user's Python);
  "kaggle" runs a private Kaggle notebook (CPU, or a GPU: 2x T4 by default, or L4; GPU time uses the user's
  weekly Kaggle quota, so request a GPU only when the run needs one).
{backend_hint}
- Never print, copy or commit API keys or credentials.
"#,
        name = project.name,
        path = project.path,
        cmd = if project.run_command.is_empty() { "(none set)" } else { &project.run_command },
        backend = project.default_backend,
    )
}

/// Max characters of the user's project instructions put in the system prompt.
pub const PROJECT_INSTRUCTIONS_CAP: usize = 4000;

/// The project's own instructions (Project settings), as a system-prompt section.
/// Empty when the project has none.
pub fn project_instructions(project: &Project) -> String {
    let text = project.settings.instructions.trim();
    if text.is_empty() {
        return String::new();
    }
    let mut body: String = text.chars().take(PROJECT_INSTRUCTIONS_CAP).collect();
    if text.chars().count() > PROJECT_INSTRUCTIONS_CAP {
        body.push_str("
[... truncated]");
    }
    format!("
## Project instructions from the user
Follow these for this project unless the user says otherwise in the chat.
{body}
")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project(instructions: &str) -> Project {
        let mut p: Project = serde_json::from_value(serde_json::json!({
            "id": "p1", "name": "P", "path": "C:/p", "runCommand": "", "defaultBackend": "local", "createdAt": 0
        }))
        .unwrap();
        p.settings.instructions = instructions.into();
        p
    }

    #[test]
    fn instructions_block_empty_and_capped() {
        assert_eq!(project_instructions(&project("   ")), "");
        let b = project_instructions(&project("Use PyTorch only."));
        assert!(b.contains("Project instructions from the user"));
        assert!(b.contains("Use PyTorch only."));
        let long = "x".repeat(PROJECT_INSTRUCTIONS_CAP + 500);
        let b = project_instructions(&project(&long));
        assert!(b.contains("[... truncated]"));
        assert!(b.chars().filter(|c| *c == 'x').count() == PROJECT_INSTRUCTIONS_CAP);
    }
}
