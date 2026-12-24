use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use rusqlite::Connection;
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

/// A running chat turn: cancel token plus pending tool approvals.
pub struct TurnHandle {
    pub turn_id: String,
    pub cancel: CancellationToken,
    pub approvals: HashMap<String, oneshot::Sender<bool>>,
    /// What the user wrote while the agent works: (id, text), read before its next step.
    pub inbox: Vec<(String, String)>,
}

pub struct AppState {
    pub db: Mutex<Connection>,
    /// %APPDATA%\dev.labforge.app (the app's first name; it stays so nobody loses data)
    pub data_dir: PathBuf,
    pub http: reqwest::Client,
    /// chat_id -> running turn
    pub turns: Mutex<HashMap<String, TurnHandle>>,
    /// run_id -> cancel token for in-process watchers (local runs, remote pollers)
    pub run_watchers: Mutex<HashMap<String, CancellationToken>>,
    /// chat_id -> last status broadcast on "chat://status" (for UI cold start)
    pub chat_status: Mutex<HashMap<String, crate::chats::ChatStatus>>,
}

pub type SharedState = Arc<AppState>;

impl AppState {
    pub fn runs_dir(&self) -> PathBuf {
        self.data_dir.join("runs")
    }
    pub fn run_dir(&self, run_id: &str) -> PathBuf {
        self.runs_dir().join(run_id)
    }
}
