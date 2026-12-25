//! How full the model's context window is, for the meter in the right panel. The server's own token
//! count is used when it sends one; otherwise the numbers are our estimate and marked so.

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};

use crate::llm::Usage;
use crate::state::{AppState, SharedState};

/// Estimated tokens by what they are spent on.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Parts {
    /// Labmoss's own rules for the agent.
    pub rules: usize,
    /// Tool descriptions.
    pub tools: usize,
    /// The project's instructions, AGENTS.md and NOTES.md.
    pub instructions: usize,
    /// What it remembers: memory, research and earlier runs.
    pub memory: usize,
    /// Folder tree, README, settings files and code outline.
    pub map: usize,
    /// Skills and sub-agents.
    pub skills: usize,
    /// Saved papers and datasets.
    pub sources: usize,
    /// The summary of earlier messages.
    pub summary: usize,
    /// What you and the agent wrote, and the agent's tool calls.
    pub chat: usize,
    /// File contents, command output and other tool results.
    pub results: usize,
}

impl Parts {
    fn each(&mut self) -> [&mut usize; 10] {
        [
            &mut self.rules, &mut self.tools, &mut self.instructions, &mut self.memory, &mut self.map, &mut self.skills, &mut self.sources,
            &mut self.summary, &mut self.chat, &mut self.results,
        ]
    }

    pub fn total(mut self) -> usize {
        self.each().iter().map(|n| **n).sum()
    }

    /// Scaled so the parts add up to the server's count.
    fn scaled(mut self, to: usize) -> Parts {
        let sum = self.total().max(1) as u128;
        for n in self.each() {
            *n = (*n as u128 * to as u128 / sum) as usize;
        }
        self
    }
}

/// A project file whose text is in the conversation.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeldFile {
    pub path: String,
    /// It was read, but its text has been taken out again to save room.
    pub dropped: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextUse {
    pub chat_id: String,
    pub model: String,
    pub used: usize,
    pub window: usize,
    /// Kept free for the model's answer.
    pub reserved: usize,
    /// Counted by the server, not estimated.
    pub exact: bool,
    pub parts: Parts,
    /// Newest first.
    #[serde(default)]
    pub files: Vec<HeldFile>,
    #[serde(default)]
    pub at: i64,
}

/// `answer` is our estimate of the reply, used when the server sent no count.
pub fn measure(chat_id: &str, model: &str, window: usize, reserved: usize, parts: Parts, answer: usize, usage: Option<Usage>) -> ContextUse {
    let usage = usage.filter(|u| u.prompt > 0);
    let (mut parts, answer) = match usage {
        Some(u) => (parts.scaled(u.prompt), u.completion),
        None => (parts, answer),
    };
    parts.chat += answer;
    ContextUse {
        chat_id: chat_id.into(), model: model.into(), used: parts.total(), window, reserved, exact: usage.is_some(), parts,
        files: Vec::new(), at: crate::db::now_ms(),
    }
}

/// How far our estimate is from the server's count, within reason.
pub fn correction(estimated: usize, usage: Option<Usage>) -> Option<f64> {
    let u = usage.filter(|u| u.prompt > 0 && estimated > 0)?;
    Some((u.prompt as f64 / estimated as f64).clamp(0.5, 2.0))
}

/// Kept with the chat, so the panel has it after a restart too.
pub fn report(app: &AppHandle, st: &AppState, u: ContextUse) {
    let _ = app.emit("chat://context", &u);
    let _ = crate::checkpoint::set_state(st, &u.chat_id, "context", &u);
}

/// The last reading of a chat.
#[tauri::command]
pub fn chat_context(state: State<'_, SharedState>, chat_id: String) -> Option<ContextUse> {
    crate::checkpoint::get_state(state.inner(), &chat_id, "context")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_servers_count_wins() {
        let p = Parts { rules: 100, tools: 100, chat: 100, results: 100, ..Default::default() };
        let u = measure("c", "m", 8_000, 1_000, p, 50, Some(Usage { prompt: 800, completion: 20 }));
        assert_eq!((u.used, u.exact), (820, true));
        assert_eq!(u.parts, Parts { rules: 200, tools: 200, chat: 220, results: 200, ..Default::default() });
        let u = measure("c", "m", 8_000, 1_000, p, 50, None);
        assert_eq!((u.used, u.exact), (450, false));
        assert_eq!(correction(400, Some(Usage { prompt: 600, completion: 0 })), Some(1.5));
        assert_eq!(correction(400, None), None);
    }
}
