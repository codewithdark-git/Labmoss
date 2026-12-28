//! Core Tauri commands: settings, projects, chats, turns, runs.
//! Convention: every command returns Result<T, String>; errors are user-facing text.
use serde::Deserialize;
use tauri::{AppHandle, State};

use crate::compute::{self, LaunchInput, MetricPoint, Run};
use crate::db::{self, Chat, Message, Project};
use crate::state::SharedState;

pub type CmdResult<T> = Result<T, String>;

pub fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

// ---------- settings ----------

#[tauri::command]
pub fn get_settings(state: State<'_, SharedState>) -> CmdResult<serde_json::Map<String, serde_json::Value>> {
    db::all_settings(&state).map_err(err)
}

#[tauri::command]
pub fn set_setting(state: State<'_, SharedState>, key: String, value: serde_json::Value) -> CmdResult<()> {
    if key == "hf.private" {
        crate::agents::builtin::HUB_PRIVATE.store(value.as_bool().unwrap_or(true), std::sync::atomic::Ordering::Relaxed);
    }
    if key.starts_with("python") {
        crate::system::forget_detected_python();
    }
    db::set_setting(&state, &key, &value).map_err(err)
}

// ---------- projects ----------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectInput {
    pub id: Option<String>,
    pub name: String,
    pub path: String,
    pub run_command: Option<String>,
    pub default_backend: Option<String>,
    /// Omitted = keep the existing project's settings.
    pub settings: Option<db::ProjectSettings>,
    /// The user said yes to making a folder that is not there.
    #[serde(default)]
    pub create_folder: bool,
}

#[tauri::command]
pub fn list_projects(state: State<'_, SharedState>) -> CmdResult<Vec<Project>> {
    db::list_projects(&state).map_err(err)
}

/// Starts the error that asks whether to make the folder (ProjectDialog.tsx).
const NO_FOLDER: &str = "This folder does not exist";

#[tauri::command]
pub fn save_project(state: State<'_, SharedState>, input: ProjectInput) -> CmdResult<Project> {
    if input.name.trim().is_empty() {
        return Err("Project name is required".into());
    }
    let path = std::path::PathBuf::from(input.path.trim());
    if !path.is_absolute() {
        return Err("Choose an absolute folder path".into());
    }
    if path.is_file() {
        return Err("That is a file. Choose the folder it is in.".into());
    }
    // A typing mistake must not leave an empty folder behind that looks like the project.
    if !path.is_dir() && input.id.is_none() && !input.create_folder {
        return Err(format!("{NO_FOLDER}: {}", path.display()));
    }
    std::fs::create_dir_all(&path).map_err(|e| format!("Cannot create folder: {e}"))?;
    let existing = input.id.as_deref().and_then(|id| db::get_project(&state, id).ok());
    let p = Project {
        id: existing.as_ref().map(|p| p.id.clone()).unwrap_or_else(|| db::new_id("prj")),
        name: input.name.trim().to_string(),
        path: path.to_string_lossy().into_owned(),
        run_command: input.run_command.unwrap_or_default(),
        default_backend: input.default_backend.unwrap_or_else(|| "local".into()),
        settings: input
            .settings
            .map(normalize_project_settings)
            .or_else(|| existing.as_ref().map(|p| p.settings.clone()))
            .unwrap_or_default(),
        created_at: existing.map(|p| p.created_at).unwrap_or_else(db::now_ms),
    };
    db::upsert_project(&state, &p).map_err(err)?;
    Ok(p)
}

/// Permission modes for the built-in agent. "ask" is shown as "Manual".
pub const PERMISSION_MODES: &[&str] = &["ask", "auto", "yolo", "plan"];

/// Map legacy/alias permission values onto ask | auto | yolo | plan. The old "autoresearch"
/// mode is now Auto plus the AutoResearch switch (see [`is_legacy_autoresearch`]).
pub fn normalize_permission(m: &str) -> String {
    match m.trim().to_ascii_lowercase().as_str() {
        "auto" => "auto".into(),
        "yolo" | "full" | "bypass" => "yolo".into(),
        "plan" => "plan".into(),
        m if is_legacy_autoresearch(m) => "auto".into(),
        _ => "ask".into(),
    }
}

/// The pre-v0.5 AutoResearch permission mode (and its aliases).
pub fn is_legacy_autoresearch(m: &str) -> bool {
    matches!(m.trim().to_ascii_lowercase().as_str(), "autoresearch" | "auto-research" | "research")
}

fn normalize_project_settings(mut s: db::ProjectSettings) -> db::ProjectSettings {
    if s.default_permission.as_deref().is_some_and(is_legacy_autoresearch) {
        s.default_autoresearch = true;
    }
    s.default_permission = s.default_permission.map(|m| normalize_permission(&m));
    s.default_provider_id = s.default_provider_id.filter(|v| !v.trim().is_empty());
    s.default_model = s.default_model.filter(|v| !v.trim().is_empty());
    s.kaggle_accelerator = s.kaggle_accelerator.filter(|v| !v.trim().is_empty());
    s.default_effort = s.default_effort.map(|e| normalize_effort(&e));
    s.hf_repo = s.hf_repo.map(|r| r.trim().to_string()).filter(|r| !r.is_empty());
    if let Some(g) = s.goal.as_mut() {
        g.metric = g.metric.trim().to_string();
        g.direction = if g.direction.trim().eq_ignore_ascii_case("min") { "min".into() } else { "max".into() };
    }
    if s.goal.as_ref().is_some_and(|g| g.metric.is_empty()) {
        s.goal = None;
    }
    s
}

/// Its live runs are ended first: deleting the project deletes them, and a Kaggle run nobody tracks keeps a GPU session.
#[tauri::command]
pub async fn delete_project(app: AppHandle, state: State<'_, SharedState>, id: String) -> CmdResult<()> {
    let st = state.inner().clone();
    compute::end_project_runs(&app, &st, &id).await.map_err(|e| format!("{e:#}"))?;
    tokio::task::spawn_blocking(move || db::delete_project(&st, &id)).await.map_err(err)?.map_err(err)
}

// ---------- chats ----------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatInput {
    pub id: Option<String>,
    pub project_id: String,
    pub agent: String,
    pub provider_id: Option<String>,
    pub model: Option<String>,
    pub title: Option<String>,
    pub permission_mode: Option<String>,
    pub effort: Option<String>,
    pub autoresearch: Option<bool>,
}

/// Effort levels; anything else becomes "medium".
pub fn normalize_effort(e: &str) -> String {
    match e.trim().to_ascii_lowercase().as_str() {
        x @ ("low" | "medium" | "high" | "xhigh" | "ultra") => x.to_string(),
        "ultracode" | "ultra-code" | "max" => "ultra".into(),
        _ => "medium".into(),
    }
}

#[tauri::command]
pub fn list_chats(state: State<'_, SharedState>, project_id: String) -> CmdResult<Vec<Chat>> {
    db::list_chats(&state, &project_id).map_err(err)
}

/// The permission mode a saved chat gets.
/// A local agent's mode is set in Settings → Local agents, so a chat created on one or switched to
/// one takes that mode, never the project default or the previous agent's mode. A chat switched
/// from a local agent back to a built-in one starts from the project default, so a local agent's
/// Full access never turns into YOLO. `existing` is the saved chat's (agent, mode).
fn chat_permission(
    requested: Option<String>,
    existing: Option<(&str, &str)>,
    agent: &str,
    project_default: impl FnOnce() -> Option<String>,
    agent_configured: impl FnOnce() -> String,
) -> String {
    use crate::agents::is_builtin;
    let fallback = |d: Option<String>| d.unwrap_or_else(|| "ask".into());
    match existing {
        _ if !is_builtin(agent) && existing.map(|(a, _)| a != agent).unwrap_or(true) => agent_configured(),
        None => requested.or_else(project_default).unwrap_or_else(|| "ask".into()),
        Some((old_agent, old_mode)) if old_agent == agent || is_builtin(old_agent) => {
            requested.unwrap_or_else(|| old_mode.to_string())
        }
        // Local agent → built-in: the old mode echoed back by the UI does not count.
        Some((_, old_mode)) => match requested.filter(|m| m != old_mode) {
            Some(m) => m,
            None => fallback(project_default()),
        },
    }
}

#[tauri::command]
pub fn save_chat(state: State<'_, SharedState>, input: ChatInput) -> CmdResult<Chat> {
    let existing = input.id.as_deref().and_then(|id| db::get_chat(&state, id).ok());
    let now = db::now_ms();
    let agent_changed = existing.as_ref().map(|c| c.agent != input.agent).unwrap_or(false);
    // New chats take the project's defaults for anything not given.
    let proj_settings = if existing.is_none() {
        db::get_project(&state, &input.project_id).map(|p| p.settings).unwrap_or_default()
    } else {
        db::ProjectSettings::default()
    };
    let provider_id = input.provider_id.or_else(|| proj_settings.default_provider_id.clone());
    let model = input.model.or_else(|| proj_settings.default_model.clone());
    let permission_mode = chat_permission(
        input.permission_mode,
        existing.as_ref().map(|c| (c.agent.as_str(), c.permission_mode.as_str())),
        &input.agent,
        || match &existing {
            None => proj_settings.default_permission.clone(),
            Some(_) => db::get_project(&state, &input.project_id).ok().and_then(|p| p.settings.default_permission),
        },
        || crate::agents::external::configured_permission(&state, &input.agent),
    );
    let builtin = crate::agents::is_builtin(&input.agent);
    let legacy_ar = builtin && is_legacy_autoresearch(&permission_mode);
    let permission_mode = if builtin { normalize_permission(&permission_mode) } else { permission_mode };
    let autoresearch = builtin
        && (legacy_ar
            || input
                .autoresearch
                .or_else(|| existing.as_ref().map(|c| c.autoresearch))
                .unwrap_or(proj_settings.default_autoresearch));
    let effort = normalize_effort(
        &input
            .effort
            .or_else(|| existing.as_ref().map(|c| c.effort.clone()))
            .or_else(|| proj_settings.default_effort.clone())
            .unwrap_or_else(db::default_effort),
    );
    let c = Chat {
        id: existing.as_ref().map(|c| c.id.clone()).unwrap_or_else(|| db::new_id("chat")),
        project_id: input.project_id,
        title: input
            .title
            .or_else(|| existing.as_ref().map(|c| c.title.clone()))
            .unwrap_or_else(|| "New chat".into()),
        agent: input.agent,
        provider_id,
        model: model.filter(|m| !m.trim().is_empty()),
        // Switching agents invalidates the native session.
        native_session_id: if agent_changed { None } else { existing.as_ref().and_then(|c| c.native_session_id.clone()) },
        permission_mode,
        created_at: existing.as_ref().map(|c| c.created_at).unwrap_or(now),
        updated_at: now,
        effort,
        autoresearch,
    };
    db::upsert_chat(&state, &c).map_err(err)?;
    Ok(c)
}

#[cfg(test)]
mod chat_permission_tests {
    use super::chat_permission;

    fn perm(requested: Option<&str>, existing: Option<(&str, &str)>, agent: &str) -> String {
        chat_permission(requested.map(String::from), existing, agent, || Some("yolo".into()), || "plan".into())
    }

    #[test]
    fn local_agents_take_their_configured_mode() {
        // New chat on a local agent: neither the request nor the project default (yolo).
        assert_eq!(perm(Some("ask"), None, "pi"), "plan");
        assert_eq!(perm(None, None, "codex"), "plan");
        // Switched from the built-in agent or from another local agent.
        assert_eq!(perm(Some("yolo"), Some(("builtin", "yolo")), "pi"), "plan");
        assert_eq!(perm(None, Some(("claude", "full")), "pi"), "plan");
        // Same agent: the chat keeps its mode.
        assert_eq!(perm(None, Some(("pi", "auto")), "pi"), "auto");
    }

    #[test]
    fn builtin_chats() {
        assert_eq!(perm(None, None, "builtin"), "yolo");
        assert_eq!(perm(Some("plan"), None, "builtin"), "plan");
        assert_eq!(perm(None, Some(("builtin", "auto")), "builtin"), "auto");
        assert_eq!(perm(None, Some(("mlintern", "auto")), "builtin"), "auto");
        // Back from a local agent: its Full access is not carried over.
        assert_eq!(perm(Some("full"), Some(("pi", "full")), "builtin"), "yolo");
        assert_eq!(
            chat_permission(None, Some(("pi", "full")), "builtin", || None, || "plan".into()),
            "ask"
        );
        assert_eq!(perm(Some("plan"), Some(("pi", "full")), "builtin"), "plan");
    }
}

#[tauri::command]
pub fn delete_chat(state: State<'_, SharedState>, id: String) -> CmdResult<()> {
    crate::chats::stop_turn(&state, &id);
    db::delete_chat(&state, &id).map_err(err)
}

#[tauri::command]
pub fn get_messages(state: State<'_, SharedState>, chat_id: String) -> CmdResult<Vec<Message>> {
    db::list_messages(&state, &chat_id).map_err(err)
}

/// Async: starting a turn loads the chat history from the DB, which must not block the UI thread.
#[tauri::command]
pub async fn send_message(app: AppHandle, state: State<'_, SharedState>, chat_id: String, text: String) -> CmdResult<String> {
    if text.trim().is_empty() {
        return Err("Message is empty".into());
    }
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || crate::chats::start_turn(app, st, &chat_id, text))
        .await
        .map_err(err)?
        .map_err(|e| format!("{e:#}"))
}

/// Tell the agent something while it works. Returns None when no turn is running any more.
#[tauri::command]
pub fn say(state: State<'_, SharedState>, chat_id: String, text: String) -> CmdResult<Option<String>> {
    if text.trim().is_empty() {
        return Err("Message is empty".into());
    }
    Ok(crate::chats::say(&state, &chat_id, text))
}

#[tauri::command]
pub fn stop_turn(state: State<'_, SharedState>, chat_id: String) -> CmdResult<()> {
    crate::chats::stop_turn(&state, &chat_id);
    Ok(())
}

#[tauri::command]
pub fn approve_tool(state: State<'_, SharedState>, chat_id: String, call_id: String, approved: bool) -> CmdResult<bool> {
    Ok(crate::chats::approve(&state, &chat_id, &call_id, approved))
}

#[tauri::command]
pub fn running_turns(state: State<'_, SharedState>) -> CmdResult<Vec<String>> {
    Ok(state.turns.lock().unwrap().keys().cloned().collect())
}

#[tauri::command]
pub fn list_notices(state: State<'_, SharedState>, chat_id: Option<String>) -> CmdResult<Vec<db::Notice>> {
    db::list_notices(&state, chat_id.as_deref(), 200).map_err(err)
}

#[tauri::command]
pub fn chat_statuses(state: State<'_, SharedState>) -> CmdResult<Vec<crate::chats::ChatStatus>> {
    Ok(state.chat_status.lock().unwrap().values().cloned().collect())
}

// ---------- runs ----------

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogChunk {
    pub text: String,
    pub offset: u64,
    pub size: u64,
}

#[tauri::command]
pub async fn launch_run(app: AppHandle, state: State<'_, SharedState>, mut input: LaunchInput) -> CmdResult<Run> {
    input.background = true;
    compute::launch_run(app, state.inner().clone(), input).await.map_err(|e| format!("{e:#}"))
}

/// Ask the backend about a run now instead of at the next check.
#[tauri::command]
pub fn check_run(app: AppHandle, state: State<'_, SharedState>, id: String) -> CmdResult<bool> {
    let run = compute::get_run(&state, &id).map_err(err)?;
    if run.is_terminal() {
        return Ok(compute::kaggle::fetch_again(app, state.inner().clone(), run));
    }
    Ok(compute::kaggle::check_now(&id))
}

#[tauri::command]
pub fn list_runs(state: State<'_, SharedState>, project_id: Option<String>) -> CmdResult<Vec<Run>> {
    compute::list_runs(&state, project_id.as_deref()).map_err(err)
}

#[tauri::command]
pub fn get_run(state: State<'_, SharedState>, id: String) -> CmdResult<Run> {
    compute::get_run(&state, &id).map_err(err)
}

#[tauri::command]
pub fn get_run_log(state: State<'_, SharedState>, id: String, offset: u64) -> CmdResult<LogChunk> {
    let (text, offset, size) = compute::read_log(&state, &id, offset, 512 * 1024);
    Ok(LogChunk { text, offset, size })
}

/// Async: reads the metrics file off the UI thread (only the new lines are parsed).
#[tauri::command]
pub async fn get_run_metrics(state: State<'_, SharedState>, id: String, from: Option<usize>) -> CmdResult<Vec<MetricPoint>> {
    let st = state.inner().clone();
    // `from`: how many points the page has already. A long run sends only what is new.
    tokio::task::spawn_blocking(move || {
        let mut v = compute::read_metrics(&st, &id);
        v.split_off(from.unwrap_or(0).min(v.len()))
    })
    .await
    .map_err(err)
}

#[tauri::command]
/// `to`: "local" moves the run to this PC; left out or "kaggle", to `accelerator` on Kaggle (none = a CPU).
pub async fn move_run(app: AppHandle, state: State<'_, SharedState>, id: String, accelerator: Option<String>, to: Option<String>) -> CmdResult<Run> {
    compute::move_run(app, state.inner().clone(), &id, accelerator, to).await.map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn cancel_run(app: AppHandle, state: State<'_, SharedState>, id: String) -> CmdResult<Run> {
    compute::cancel_run(app, state.inner().clone(), &id).await.map_err(|e| format!("{e:#}"))
}

/// Async: ending a run builds its notice (log tails, run list) off the UI thread.
/// A live run is ended where it runs first (on Kaggle it would keep a GPU session).
#[tauri::command]
pub async fn abandon_run(app: AppHandle, state: State<'_, SharedState>, id: String) -> CmdResult<Run> {
    compute::abandon_live_run(app, state.inner().clone(), &id).await.map_err(|e| format!("{e:#}"))
}

/// Async: a live run is stopped first, and removing the run's folder is file work that must not block the UI thread.
#[tauri::command]
pub async fn delete_run(app: AppHandle, state: State<'_, SharedState>, id: String) -> CmdResult<()> {
    compute::delete_live_run(app, state.inner().clone(), &id).await.map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub fn run_dir_path(state: State<'_, SharedState>, id: String) -> CmdResult<String> {
    Ok(compute::run_dir(&state, &id).to_string_lossy().into_owned())
}
