//! SQLite store. Schema is additive-only: never rename or retype a column.
use anyhow::Result;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::path::Path;

use crate::state::AppState;

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn new_id(prefix: &str) -> String {
    let u = uuid::Uuid::new_v4().simple().to_string();
    format!("{prefix}_{}", &u[..12])
}

const SCHEMA: &str = r#"
PRAGMA journal_mode=WAL;
PRAGMA synchronous=NORMAL;
PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value_json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS providers(
  id TEXT PRIMARY KEY, name TEXT NOT NULL, preset TEXT NOT NULL, base_url TEXT NOT NULL,
  default_model TEXT, models_json TEXT DEFAULT '[]', enabled INTEGER DEFAULT 1, created_at INTEGER);
CREATE TABLE IF NOT EXISTS agent_configs(
  id TEXT PRIMARY KEY, enabled INTEGER DEFAULT 1, model TEXT, extra_args TEXT, env_json TEXT DEFAULT '{}',
  provider_id TEXT, permission_mode TEXT DEFAULT 'default');
CREATE TABLE IF NOT EXISTS projects(
  id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL, run_command TEXT DEFAULT '',
  default_backend TEXT DEFAULT 'local', created_at INTEGER);
CREATE TABLE IF NOT EXISTS chats(
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, title TEXT,
  agent TEXT NOT NULL, provider_id TEXT, model TEXT, native_session_id TEXT,
  permission_mode TEXT DEFAULT 'ask', created_at INTEGER, updated_at INTEGER);
CREATE TABLE IF NOT EXISTS messages(
  id TEXT PRIMARY KEY, chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE, role TEXT NOT NULL,
  parts_json TEXT NOT NULL, created_at INTEGER, updated_at INTEGER);
CREATE INDEX IF NOT EXISTS messages_chat ON messages(chat_id, created_at);
CREATE TABLE IF NOT EXISTS runs(
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, chat_id TEXT,
  backend TEXT NOT NULL, command TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'submitting',
  exit_code INTEGER, external_url TEXT, handle_json TEXT DEFAULT '{}', metrics_json TEXT DEFAULT '{}',
  note TEXT, gpu INTEGER DEFAULT 1, created_at INTEGER, started_at INTEGER, ended_at INTEGER);
CREATE INDEX IF NOT EXISTS runs_project ON runs(project_id, created_at);
CREATE INDEX IF NOT EXISTS runs_status ON runs(status);
CREATE TABLE IF NOT EXISTS notices(
  id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, run_id TEXT, kind TEXT NOT NULL, payload_json TEXT NOT NULL,
  dedupe_key TEXT UNIQUE, created_at INTEGER, delivered_turn_id TEXT);
CREATE INDEX IF NOT EXISTS notices_pending ON notices(chat_id, delivered_turn_id);
CREATE TABLE IF NOT EXISTS turn_log(
  id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, origin TEXT NOT NULL, status TEXT NOT NULL,
  started_at INTEGER, ended_at INTEGER, error TEXT);
CREATE INDEX IF NOT EXISTS turn_log_chat ON turn_log(chat_id, started_at);
CREATE TABLE IF NOT EXISTS experiments(
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, run_id TEXT,
  parent_id TEXT, chat_id TEXT, hypothesis TEXT NOT NULL DEFAULT '', change TEXT NOT NULL DEFAULT '',
  metric REAL, status TEXT NOT NULL DEFAULT 'pending', lesson TEXT NOT NULL DEFAULT '', created_at INTEGER);
CREATE INDEX IF NOT EXISTS experiments_project ON experiments(project_id, created_at);
CREATE TABLE IF NOT EXISTS lessons(
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, text TEXT NOT NULL,
  experiment_id TEXT, created_at INTEGER);
CREATE TABLE IF NOT EXISTS chat_state(
  chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE, key TEXT NOT NULL, value_json TEXT NOT NULL,
  PRIMARY KEY(chat_id, key));
CREATE TABLE IF NOT EXISTS kaggle_quota(
  id INTEGER PRIMARY KEY CHECK (id = 1), fetched_at INTEGER, used_s REAL, total_s REAL,
  refresh_at TEXT, source TEXT, raw TEXT);
CREATE TABLE IF NOT EXISTS datasets(
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, key TEXT NOT NULL, source TEXT NOT NULL,
  path TEXT, bytes INTEGER DEFAULT 0, files INTEGER DEFAULT 0, license TEXT, chat_id TEXT, created_at INTEGER,
  PRIMARY KEY(project_id, key));
CREATE TABLE IF NOT EXISTS papers(
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  key TEXT NOT NULL, title TEXT NOT NULL, authors_json TEXT DEFAULT '[]', year TEXT, source TEXT, url TEXT,
  note TEXT, chat_id TEXT, created_at INTEGER, updated_at INTEGER, UNIQUE(project_id, key));
"#;

/// Additive column migrations. Each is attempted once per start; "duplicate column" is expected.
const COLUMN_MIGRATIONS: &[&str] = &[
    "ALTER TABLE papers ADD COLUMN pdf_path TEXT",
    "ALTER TABLE messages ADD COLUMN hidden INTEGER DEFAULT 0",
    "ALTER TABLE projects ADD COLUMN settings_json TEXT DEFAULT '{}'",
    "ALTER TABLE chats ADD COLUMN effort TEXT DEFAULT 'medium'",
    "ALTER TABLE chats ADD COLUMN autoresearch INTEGER DEFAULT 0",
    "ALTER TABLE lessons ADD COLUMN kind TEXT DEFAULT 'lesson'",
    "ALTER TABLE lessons ADD COLUMN chat_id TEXT",
    "ALTER TABLE lessons ADD COLUMN updated_at INTEGER",
    "ALTER TABLE experiments ADD COLUMN area TEXT DEFAULT ''",
    "ALTER TABLE experiments ADD COLUMN expected REAL",
    "ALTER TABLE experiments ADD COLUMN best REAL",
    "ALTER TABLE experiments ADD COLUMN last REAL",
    "ALTER TABLE experiments ADD COLUMN doubt TEXT",
    "ALTER TABLE runs ADD COLUMN facts_json TEXT",
    "ALTER TABLE experiments ADD COLUMN scored_by TEXT",
];

/// Data migrations, idempotent, run at every start after the column migrations.
const DATA_MIGRATIONS: &[&str] = &[
    // v0.5: AutoResearch is a switch next to the effort slider, no longer a permission mode.
    "UPDATE chats SET autoresearch=1, permission_mode='auto' WHERE permission_mode='autoresearch'",
];

pub fn open(path: &Path) -> Result<Connection> {
    if let Some(p) = path.parent() {
        std::fs::create_dir_all(p)?;
    }
    let conn = Connection::open(path)?;
    conn.execute_batch(SCHEMA)?;
    for m in COLUMN_MIGRATIONS {
        if let Err(e) = conn.execute(m, []) {
            if !e.to_string().contains("duplicate column") {
                return Err(e.into());
            }
        }
    }
    for m in DATA_MIGRATIONS {
        conn.execute(m, [])?;
    }
    Ok(conn)
}

// ---------- settings (generic key/value JSON) ----------

pub fn get_setting<T: DeserializeOwned>(st: &AppState, key: &str) -> Option<T> {
    let db = st.db.lock().unwrap();
    let v: Option<String> = db
        .query_row("SELECT value_json FROM settings WHERE key=?1", [key], |r| r.get(0))
        .optional()
        .ok()
        .flatten();
    v.and_then(|s| serde_json::from_str(&s).ok())
}

pub fn set_setting<T: Serialize>(st: &AppState, key: &str, value: &T) -> Result<()> {
    let db = st.db.lock().unwrap();
    db.execute(
        "INSERT INTO settings(key,value_json) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json",
        params![key, serde_json::to_string(value)?],
    )?;
    Ok(())
}

pub fn all_settings(st: &AppState) -> Result<serde_json::Map<String, serde_json::Value>> {
    let db = st.db.lock().unwrap();
    let mut stmt = db.prepare("SELECT key, value_json FROM settings")?;
    let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
    let mut m = serde_json::Map::new();
    for row in rows {
        let (k, v) = row?;
        m.insert(k, serde_json::from_str(&v).unwrap_or(serde_json::Value::Null));
    }
    Ok(m)
}

// ---------- projects ----------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub id: String,
    pub name: String,
    pub path: String,
    pub run_command: String,
    pub default_backend: String,
    pub created_at: i64,
    /// Project-level settings (defaults for new chats and runs).
    #[serde(default)]
    pub settings: ProjectSettings,
}

/// Per-project settings. Global settings (providers, Kaggle account, theme, rate limit)
/// live in the `settings` table; these only set defaults inside one project.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ProjectSettings {
    /// Provider for new chats; None = the global default provider.
    pub default_provider_id: Option<String>,
    /// Model for new chats; None = the provider's default model.
    pub default_model: Option<String>,
    /// Permission mode for new chats: "ask" (Manual) | "auto" | "yolo" | "plan". None = "ask".
    pub default_permission: Option<String>,
    /// New chats start with AutoResearch on.
    pub default_autoresearch: bool,
    /// Request a GPU for Kaggle runs by default.
    pub kaggle_gpu: bool,
    /// Kaggle accelerator when kaggle_gpu: e.g. "NvidiaTeslaT4" (see compute::kaggle::ACCELERATORS).
    pub kaggle_accelerator: Option<String>,
    /// Free-form instructions added to the agent's system prompt for this project.
    pub instructions: String,
    /// Effort for new chats: "low" | "medium" | "high" | "xhigh" | "ultra". None = "medium".
    pub default_effort: Option<String>,
    /// Hugging Face repo (owner/name) runs are pushed to. None = `<user>/labmoss-<project>`.
    pub hf_repo: Option<String>,
    /// Push every successful run (code, metrics, log, outputs) to the Hub when it ends.
    pub hf_auto_push: bool,
    /// The research goal AutoResearch and the experiment archive work toward.
    pub goal: Option<ResearchGoal>,
}

/// What "better" means for a project: one metric, a direction and an optional target.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ResearchGoal {
    /// Plain-language objective, e.g. "Image classification on CIFAR-10 with a small ResNet".
    pub objective: String,
    /// Metric key as printed in `::lf::` lines, e.g. "val_acc".
    pub metric: String,
    /// "max" | "min"
    pub direction: String,
    pub baseline: Option<f64>,
    pub target: Option<f64>,
    /// AutoResearch stops after this many experiments in one session (None = 20).
    pub max_runs: Option<u32>,
    /// AutoResearch may use Kaggle GPUs (otherwise it runs CPU-only on Kaggle).
    pub allow_gpu: bool,
    /// The agent set this goal, not the user.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub by_agent: bool,
}

fn row_project(r: &rusqlite::Row) -> rusqlite::Result<Project> {
    Ok(Project {
        id: r.get(0)?,
        name: r.get(1)?,
        path: r.get(2)?,
        run_command: r.get::<_, Option<String>>(3)?.unwrap_or_default(),
        default_backend: r.get::<_, Option<String>>(4)?.unwrap_or_else(|| "local".into()),
        created_at: r.get::<_, Option<i64>>(5)?.unwrap_or(0),
        settings: r
            .get::<_, Option<String>>(6)?
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default(),
    })
}

pub fn list_projects(st: &AppState) -> Result<Vec<Project>> {
    let db = st.db.lock().unwrap();
    let mut stmt = db.prepare(
        "SELECT id,name,path,run_command,default_backend,created_at,settings_json FROM projects ORDER BY created_at DESC",
    )?;
    let v = stmt.query_map([], row_project)?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(v)
}

pub fn get_project(st: &AppState, id: &str) -> Result<Project> {
    let db = st.db.lock().unwrap();
    Ok(db.query_row(
        "SELECT id,name,path,run_command,default_backend,created_at,settings_json FROM projects WHERE id=?1",
        [id],
        row_project,
    )?)
}

pub fn upsert_project(st: &AppState, p: &Project) -> Result<()> {
    let db = st.db.lock().unwrap();
    db.execute(
        "INSERT INTO projects(id,name,path,run_command,default_backend,created_at,settings_json) VALUES(?1,?2,?3,?4,?5,?6,?7)
         ON CONFLICT(id) DO UPDATE SET name=excluded.name, path=excluded.path, run_command=excluded.run_command,
         default_backend=excluded.default_backend, settings_json=excluded.settings_json",
        params![p.id, p.name, p.path, p.run_command, p.default_backend, p.created_at, serde_json::to_string(&p.settings).unwrap_or_else(|_| "{}".into())],
    )?;
    Ok(())
}

pub fn delete_project(st: &AppState, id: &str) -> Result<()> {
    let db = st.db.lock().unwrap();
    db.execute("DELETE FROM projects WHERE id=?1", [id])?;
    Ok(())
}

// ---------- chats ----------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Chat {
    pub id: String,
    pub project_id: String,
    pub title: String,
    /// "builtin" | "mlintern" | "claude" | "codex" | "pi" | "opencode"
    pub agent: String,
    pub provider_id: Option<String>,
    pub model: Option<String>,
    pub native_session_id: Option<String>,
    /// builtin: "ask" | "auto" | "yolo" | "plan"; external agents: passed to the adapter
    pub permission_mode: String,
    pub created_at: i64,
    pub updated_at: i64,
    /// "low" | "medium" | "high" | "xhigh" | "ultra"
    #[serde(default = "default_effort")]
    pub effort: String,
    /// The AutoResearch loop is on for this chat (any effort, any permission mode but Plan).
    #[serde(default)]
    pub autoresearch: bool,
}

pub fn default_effort() -> String {
    "medium".into()
}

fn row_chat(r: &rusqlite::Row) -> rusqlite::Result<Chat> {
    Ok(Chat {
        id: r.get(0)?,
        project_id: r.get(1)?,
        title: r.get::<_, Option<String>>(2)?.unwrap_or_default(),
        agent: r.get(3)?,
        provider_id: r.get(4)?,
        model: r.get(5)?,
        native_session_id: r.get(6)?,
        permission_mode: r.get::<_, Option<String>>(7)?.unwrap_or_else(|| "ask".into()),
        created_at: r.get::<_, Option<i64>>(8)?.unwrap_or(0),
        updated_at: r.get::<_, Option<i64>>(9)?.unwrap_or(0),
        effort: r.get::<_, Option<String>>(10)?.filter(|e| !e.is_empty()).unwrap_or_else(default_effort),
        autoresearch: r.get::<_, Option<i64>>(11)?.unwrap_or(0) != 0,
    })
}

const CHAT_COLS: &str =
    "id,project_id,title,agent,provider_id,model,native_session_id,permission_mode,created_at,updated_at,effort,autoresearch";

pub fn list_chats(st: &AppState, project_id: &str) -> Result<Vec<Chat>> {
    let db = st.db.lock().unwrap();
    let mut stmt = db.prepare(&format!(
        "SELECT {CHAT_COLS} FROM chats WHERE project_id=?1 ORDER BY updated_at DESC"
    ))?;
    let v = stmt.query_map([project_id], row_chat)?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(v)
}

pub fn get_chat(st: &AppState, id: &str) -> Result<Chat> {
    let db = st.db.lock().unwrap();
    Ok(db.query_row(&format!("SELECT {CHAT_COLS} FROM chats WHERE id=?1"), [id], row_chat)?)
}

pub fn upsert_chat(st: &AppState, c: &Chat) -> Result<()> {
    let db = st.db.lock().unwrap();
    db.execute(
        "INSERT INTO chats(id,project_id,title,agent,provider_id,model,native_session_id,permission_mode,created_at,updated_at,effort,autoresearch)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)
         ON CONFLICT(id) DO UPDATE SET title=excluded.title, agent=excluded.agent, provider_id=excluded.provider_id,
         model=excluded.model, native_session_id=excluded.native_session_id, permission_mode=excluded.permission_mode,
         updated_at=excluded.updated_at, effort=excluded.effort, autoresearch=excluded.autoresearch",
        params![
            c.id, c.project_id, c.title, c.agent, c.provider_id, c.model, c.native_session_id,
            c.permission_mode, c.created_at, c.updated_at, c.effort, c.autoresearch as i64
        ],
    )?;
    Ok(())
}

pub fn delete_chat(st: &AppState, id: &str) -> Result<()> {
    let db = st.db.lock().unwrap();
    db.execute("DELETE FROM chats WHERE id=?1", [id])?;
    Ok(())
}

// ---------- messages ----------

/// A message part. Serialized with a `type` tag, camelCase fields.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Part {
    Text { text: String },
    Reasoning { text: String },
    /// status: "pending_approval" | "running" | "done" | "error" | "denied"
    Tool {
        id: String,
        name: String,
        input: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        output: Option<String>,
        status: String,
        /// When the call started running / finished (ms). Older messages have none.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        started_at: Option<i64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ended_at: Option<i64>,
        /// How long it waited for the user's answer (ms): not work time.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        waited_ms: Option<i64>,
    },
    Error { text: String },
    /// Something the user wrote while the agent was working, where the agent read it.
    Said { id: String, text: String },
    /// A background event delivered to the agent (run finished, run needs attention, …).
    /// Rendered as a compact card; the agent sees the accompanying hidden text part.
    Notice {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        run_id: Option<String>,
        /// "terminal" | "attention" | "recovered" | "shell_done"
        kind: String,
        title: String,
        #[serde(default)]
        detail: String,
    },
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub id: String,
    pub chat_id: String,
    /// "user" | "assistant"
    pub role: String,
    pub parts: Vec<Part>,
    pub created_at: i64,
    /// Hidden messages (notice deliveries) are sent to the agent but rendered compactly.
    #[serde(default)]
    pub hidden: bool,
}

impl Message {
    pub fn text(&self) -> String {
        self.parts
            .iter()
            .filter_map(|p| match p {
                Part::Text { text } => Some(text.as_str()),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("")
    }
}

pub fn list_messages(st: &AppState, chat_id: &str) -> Result<Vec<Message>> {
    let db = st.db.lock().unwrap();
    let mut stmt = db.prepare(
        "SELECT id,chat_id,role,parts_json,created_at,hidden FROM messages WHERE chat_id=?1 ORDER BY created_at, rowid",
    )?;
    let v = stmt
        .query_map([chat_id], |r| {
            let parts: String = r.get(3)?;
            Ok(Message {
                id: r.get(0)?,
                chat_id: r.get(1)?,
                role: r.get(2)?,
                parts: serde_json::from_str(&parts).unwrap_or_default(),
                created_at: r.get::<_, Option<i64>>(4)?.unwrap_or(0),
                hidden: r.get::<_, Option<i64>>(5)?.unwrap_or(0) != 0,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(v)
}

/// Insert or update a message and touch its chat, in one transaction.
/// The parts are serialized before the DB lock is taken.
pub fn save_message(st: &AppState, m: &Message) -> Result<()> {
    let parts = serde_json::to_string(&m.parts)?;
    let now = now_ms();
    let db = st.db.lock().unwrap();
    let tx = db.unchecked_transaction()?;
    tx.execute(
        "INSERT INTO messages(id,chat_id,role,parts_json,created_at,updated_at,hidden) VALUES(?1,?2,?3,?4,?5,?6,?7)
         ON CONFLICT(id) DO UPDATE SET parts_json=excluded.parts_json, updated_at=excluded.updated_at",
        params![m.id, m.chat_id, m.role, parts, m.created_at, now, m.hidden as i64],
    )?;
    tx.execute("UPDATE chats SET updated_at=?2 WHERE id=?1", params![m.chat_id, now])?;
    tx.commit()?;
    Ok(())
}

// ---------- notices (background events delivered to a chat exactly once) ----------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Notice {
    pub id: String,
    pub chat_id: String,
    pub run_id: Option<String>,
    /// "terminal" | "attention" | "recovered" | "shell_done"
    pub kind: String,
    pub payload: serde_json::Value,
    pub created_at: i64,
    pub delivered_turn_id: Option<String>,
}

fn row_notice(r: &rusqlite::Row) -> rusqlite::Result<Notice> {
    let payload: String = r.get(4)?;
    Ok(Notice {
        id: r.get(0)?,
        chat_id: r.get(1)?,
        run_id: r.get(2)?,
        kind: r.get(3)?,
        payload: serde_json::from_str(&payload).unwrap_or(serde_json::Value::Null),
        created_at: r.get::<_, Option<i64>>(5)?.unwrap_or(0),
        delivered_turn_id: r.get(6)?,
    })
}

const NOTICE_COLS: &str = "id,chat_id,run_id,kind,payload_json,created_at,delivered_turn_id";

/// Insert a notice unless one with the same dedupe key exists. Works inside a transaction.
/// Returns the new notice id, or None when it was a duplicate.
pub fn insert_notice(
    conn: &Connection,
    chat_id: &str,
    run_id: Option<&str>,
    kind: &str,
    payload: &serde_json::Value,
    dedupe_key: &str,
) -> Result<Option<String>> {
    let id = new_id("ntc");
    let n = conn.execute(
        "INSERT OR IGNORE INTO notices(id,chat_id,run_id,kind,payload_json,dedupe_key,created_at) VALUES(?1,?2,?3,?4,?5,?6,?7)",
        params![id, chat_id, run_id, kind, payload.to_string(), dedupe_key, now_ms()],
    )?;
    Ok(if n == 1 { Some(id) } else { None })
}

pub fn pending_notices(st: &AppState, chat_id: &str) -> Result<Vec<Notice>> {
    let db = st.db.lock().unwrap();
    let mut stmt = db.prepare(&format!(
        "SELECT {NOTICE_COLS} FROM notices WHERE chat_id=?1 AND delivered_turn_id IS NULL ORDER BY created_at, rowid"
    ))?;
    let v = stmt.query_map([chat_id], row_notice)?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(v)
}

/// Chats that have at least one undelivered notice (and still exist).
pub fn chats_with_pending_notices(st: &AppState) -> Result<Vec<String>> {
    let db = st.db.lock().unwrap();
    let mut stmt = db.prepare(
        "SELECT DISTINCT n.chat_id FROM notices n JOIN chats c ON c.id = n.chat_id WHERE n.delivered_turn_id IS NULL",
    )?;
    let v = stmt.query_map([], |r| r.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(v)
}

pub fn mark_notices_delivered(st: &AppState, ids: &[String], turn_id: &str) -> Result<()> {
    let db = st.db.lock().unwrap();
    for id in ids {
        db.execute("UPDATE notices SET delivered_turn_id=?2 WHERE id=?1 AND delivered_turn_id IS NULL", params![id, turn_id])?;
    }
    Ok(())
}

pub fn list_notices(st: &AppState, chat_id: Option<&str>, limit: i64) -> Result<Vec<Notice>> {
    let db = st.db.lock().unwrap();
    let mut out = Vec::new();
    if let Some(c) = chat_id {
        let mut stmt = db.prepare(&format!("SELECT {NOTICE_COLS} FROM notices WHERE chat_id=?1 ORDER BY created_at DESC LIMIT ?2"))?;
        for n in stmt.query_map(params![c, limit], row_notice)? {
            out.push(n?);
        }
    } else {
        let mut stmt = db.prepare(&format!("SELECT {NOTICE_COLS} FROM notices ORDER BY created_at DESC LIMIT ?1"))?;
        for n in stmt.query_map([limit], row_notice)? {
            out.push(n?);
        }
    }
    Ok(out)
}

// ---------- turn log ----------

pub fn log_turn_start(st: &AppState, turn_id: &str, chat_id: &str, origin: &str) {
    let db = st.db.lock().unwrap();
    let _ = db.execute(
        "INSERT OR REPLACE INTO turn_log(id,chat_id,origin,status,started_at) VALUES(?1,?2,?3,'running',?4)",
        params![turn_id, chat_id, origin, now_ms()],
    );
}

pub fn log_turn_end(st: &AppState, turn_id: &str, status: &str, error: Option<&str>) {
    let db = st.db.lock().unwrap();
    let _ = db.execute(
        "UPDATE turn_log SET status=?2, ended_at=?3, error=?4 WHERE id=?1",
        params![turn_id, status, now_ms(), error],
    );
}
