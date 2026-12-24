//! How full the model's context window is, for the meter in the right panel. The server's own token
//! count is used when it sends one; otherwise the numbers are our estimate and marked so.

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};

use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::llm::Usage;

/// Estimated tokens by what they are spent on.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Parts {
    /// The system prompt with project notes, map and skills.
    pub instructions: usize,
    /// Tool descriptions.
    pub tools: usize,
    /// What you and the agent wrote, and the agent's tool calls.
    pub chat: usize,
    /// File contents, command output and other tool results.
    pub results: usize,
}

impl Parts {
    pub fn total(&self) -> usize {
        self.instructions + self.tools + self.chat + self.results
    }

    /// Scaled so the parts add up to the server's count.
    fn scaled(&self, to: usize) -> Parts {
        let sum = self.total().max(1) as u128;
        let f = |n: usize| (n as u128 * to as u128 / sum) as usize;
        Parts { instructions: f(self.instructions), tools: f(self.tools), chat: f(self.chat), results: f(self.results) }
    }
}

#[derive(Debug, Clone, Serialize)]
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
}

/// `answer` is our estimate of the reply, used when the server sent no count.
pub fn measure(chat_id: &str, model: &str, window: usize, reserved: usize, parts: Parts, answer: usize, usage: Option<Usage>) -> ContextUse {
    let usage = usage.filter(|u| u.prompt > 0);
    let (mut parts, answer) = match usage {
        Some(u) => (parts.scaled(u.prompt), u.completion),
        None => (parts, answer),
    };
    parts.chat += answer;
    ContextUse { chat_id: chat_id.into(), model: model.into(), used: parts.total(), window, reserved, exact: usage.is_some(), parts }
}

/// How far our estimate is from the server's count, within reason.
pub fn correction(estimated: usize, usage: Option<Usage>) -> Option<f64> {
    let u = usage.filter(|u| u.prompt > 0 && estimated > 0)?;
    Some((u.prompt as f64 / estimated as f64).clamp(0.5, 2.0))
}

static LAST: LazyLock<Mutex<HashMap<String, ContextUse>>> = LazyLock::new(Default::default);

pub fn report(app: &AppHandle, u: ContextUse) {
    let _ = app.emit("chat://context", &u);
    LAST.lock().unwrap_or_else(|e| e.into_inner()).insert(u.chat_id.clone(), u);
}

/// The last reading of a chat since the app started.
#[tauri::command]
pub fn chat_context(chat_id: String) -> Option<ContextUse> {
    LAST.lock().unwrap_or_else(|e| e.into_inner()).get(&chat_id).cloned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_servers_count_wins() {
        let p = Parts { instructions: 100, tools: 100, chat: 100, results: 100 };
        let u = measure("c", "m", 8_000, 1_000, p, 50, Some(Usage { prompt: 800, completion: 20 }));
        assert_eq!((u.used, u.exact), (820, true));
        assert_eq!(u.parts, Parts { instructions: 200, tools: 200, chat: 220, results: 200 });
        let u = measure("c", "m", 8_000, 1_000, p, 50, None);
        assert_eq!((u.used, u.exact), (450, false));
        assert_eq!(correction(400, Some(Usage { prompt: 600, completion: 0 })), Some(1.5));
        assert_eq!(correction(400, None), None);
    }
}
