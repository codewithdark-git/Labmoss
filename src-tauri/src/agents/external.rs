//! Adapters for local agent CLIs: Claude Code, Codex, Pi, OpenCode.
//!
//! Each adapter runs the CLI headless in the project folder, appends the Labmoss
//! playbook to its system prompt, and normalizes its JSON event stream into
//! message parts (text, reasoning, tool call/result, error).
//!
//! The same adapters also run one task for a sub-agent ([`run_task`]) and the Test button.
//!
//! Configuration lives in the `agent_configs` table. Environment variable VALUES
//! are secrets (Credential Manager key `agent.<id>.<NAME>`); only the names are
//! stored in `env_json`.
use std::collections::{BTreeMap, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::State;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

use crate::agents::skills::{Access, AgentDef as SubAgent};
use crate::chats::{TurnCtx, TurnOutcome, TurnSink};
use crate::commands::CmdResult;
use crate::db::{Message, Part, Project};
use crate::proc::{self, Launch};
use crate::state::SharedState;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AgentInfo {
    pub id: String, pub name: String, pub installed: bool, pub path: Option<String>, pub version: Option<String>,
    pub enabled: bool, pub model: Option<String>, pub extra_args: Option<String>,
    pub env: std::collections::BTreeMap<String, String>, pub provider_id: Option<String>, pub permission_mode: String,
    pub install_hint: String, pub docs_url: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentConfigInput {
    pub enabled: bool, pub model: Option<String>, pub extra_args: Option<String>,
    pub env: Option<std::collections::BTreeMap<String, String>>, pub provider_id: Option<String>, pub permission_mode: Option<String>,
}

/// Placeholder shown for saved secret env values; sending it back means "keep".
pub const MASK: &str = "••••••";
const STDERR_TAIL: usize = 8 * 1024;
const NOISE_LINES: usize = 6;
/// Windows command lines are limited to 32767 UTF-16 units; keep a margin.
const MAX_CMDLINE: usize = 30_000;
const PRIOR_CONTEXT_CHARS: usize = 12_000;
/// A tool that has printed nothing for this long gets a "still running" note.
const QUIET_NOTE_AFTER: Duration = Duration::from_secs(5 * 60);
/// An agent that has printed nothing at all (stdout or stderr) for this long is stopped.
/// Generous on purpose: a silent training step or install can legitimately take a while.
const SILENCE_LIMIT: Duration = Duration::from_secs(30 * 60);
/// How often the watchdog looks.
const WATCH_TICK: Duration = Duration::from_secs(15);
/// Live output of a running tool is sent at most this often.
const PARTIAL_EVERY: Duration = Duration::from_millis(500);

/// Sets the chat status shown in the UI: (state, message).
type StatusFn = Box<dyn Fn(&str, &str) + Send + Sync>;

// ---------------------------------------------------------------------------
// Agent catalog
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Kind {
    Claude,
    Codex,
    Pi,
    OpenCode,
}

struct AgentDef {
    id: &'static str,
    kind: Kind,
    name: &'static str,
    bin: &'static str,
    install_hint: &'static str,
    docs_url: &'static str,
}

const AGENTS: [AgentDef; 4] = [
    AgentDef {
        id: "claude",
        kind: Kind::Claude,
        name: "Claude Code",
        bin: "claude",
        install_hint: "npm i -g @anthropic-ai/claude-code",
        docs_url: "https://docs.anthropic.com/en/docs/claude-code/overview",
    },
    AgentDef {
        id: "codex",
        kind: Kind::Codex,
        name: "Codex",
        bin: "codex",
        install_hint: "npm i -g @openai/codex",
        docs_url: "https://developers.openai.com/codex/cli",
    },
    AgentDef {
        id: "pi",
        kind: Kind::Pi,
        name: "Pi",
        bin: "pi",
        install_hint: "npm i -g @earendil-works/pi-coding-agent",
        docs_url: "https://github.com/earendil-works/pi-mono/tree/main/packages/coding-agent",
    },
    AgentDef {
        id: "opencode",
        kind: Kind::OpenCode,
        name: "OpenCode",
        bin: "opencode",
        install_hint: "npm i -g opencode-ai",
        docs_url: "https://opencode.ai/docs/cli/",
    },
];

fn agent_def(id: &str) -> Option<&'static AgentDef> {
    AGENTS.iter().find(|a| a.id == id)
}

/// Err with the list of agents when `id` is not one of them.
pub fn known(id: &str) -> Result<(), String> {
    agent_def(id).map(|_| ()).ok_or_else(|| unknown_agent(id))
}

fn unknown_agent(id: &str) -> String {
    format!("Unknown local agent '{id}'. Supported agents: claude, codex, pi, opencode.")
}

// ---------------------------------------------------------------------------
// Config storage
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
struct AgentConfig {
    enabled: bool,
    model: Option<String>,
    extra_args: Option<String>,
    env_names: Vec<String>,
    provider_id: Option<String>,
    permission_mode: String,
}

impl Default for AgentConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            model: None,
            extra_args: None,
            env_names: vec![],
            provider_id: None,
            permission_mode: "ask".into(),
        }
    }
}

fn non_empty(s: Option<String>) -> Option<String> {
    s.map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

/// Map a stored mode to "ask" | "auto" | "full" | "plan".
/// - ask:  edits allowed, other tools need approval (headless = denied); sandboxed where the CLI supports it
/// - auto: sandboxed autonomy (workspace-write sandbox / allowlisted tools)
/// - full: no sandbox, no approvals. Only ever set explicitly by the user; never inferred.
///   "yolo" (the app-wide name for this mode) is an alias.
fn norm_perm(s: &str) -> Option<&'static str> {
    match s.trim() {
        "ask" | "default" | "acceptEdits" | "manual" => Some("ask"),
        "auto" => Some("auto"),
        "full" | "yolo" => Some("full"),
        "plan" | "read-only" | "readonly" => Some("plan"),
        _ => None,
    }
}

/// Tools Claude Code may use without approval in "auto". This is an allowlist, not an
/// OS sandbox: file edits are scoped to the project folder, and the only command it may
/// run is the project's own run command (plus read-only inspection commands). No git: a `.git` folder that
/// came with the project can start programs and show files from elsewhere.
/// Arbitrary interpreters, package managers and web fetches still need "full" mode.
fn claude_auto_tools(run_command: &str) -> String {
    let mut tools = vec![
        "Read".to_string(), "Glob".into(), "Grep".into(), "LS".into(), "TodoWrite".into(), "WebSearch".into(),
        "Edit(./**)".into(), "MultiEdit(./**)".into(), "Write(./**)".into(),
        "Bash(ls:*)".into(), "Bash(dir:*)".into(), "Bash(nvidia-smi:*)".into(),
    ];
    // Only a simple single command; anything with shell operators is not pre-approved.
    if let Some(cmd) = simple_run_command(run_command) {
        tools.push(format!("Bash({cmd}:*)"));
    }
    tools.join(",")
}

fn load_config(st: &SharedState, id: &str) -> anyhow::Result<AgentConfig> {
    let db = st.db.lock().unwrap();
    let row = db
        .query_row(
            "SELECT enabled, model, extra_args, env_json, provider_id, permission_mode FROM agent_configs WHERE id=?1",
            [id],
            |r| {
                Ok((
                    r.get::<_, Option<i64>>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, Option<String>>(4)?,
                    r.get::<_, Option<String>>(5)?,
                ))
            },
        )
        .optional()?;
    let Some((enabled, model, extra, env_json, provider, perm)) = row else {
        return Ok(AgentConfig::default());
    };
    let env_names: Vec<String> = env_json
        .as_deref()
        .and_then(|s| serde_json::from_str::<Value>(s).ok())
        .map(|v| match v {
            Value::Array(a) => a.into_iter().filter_map(|x| x.as_str().map(String::from)).collect(),
            Value::Object(o) => o.keys().cloned().collect(),
            _ => vec![],
        })
        .unwrap_or_default();
    Ok(AgentConfig {
        enabled: enabled.unwrap_or(1) != 0,
        model: non_empty(model),
        extra_args: non_empty(extra),
        env_names,
        provider_id: non_empty(provider),
        permission_mode: perm.as_deref().and_then(norm_perm).unwrap_or("ask").to_string(),
    })
}

/// The permission mode set for a local agent in Settings → Local agents ("ask" if unset).
pub fn configured_permission(st: &SharedState, id: &str) -> String {
    load_config(st, id).map(|c| c.permission_mode).unwrap_or_else(|_| "ask".into())
}

fn store_config(st: &SharedState, id: &str, c: &AgentConfig) -> anyhow::Result<()> {
    let db = st.db.lock().unwrap();
    db.execute(
        "INSERT INTO agent_configs(id, enabled, model, extra_args, env_json, provider_id, permission_mode)
         VALUES(?1,?2,?3,?4,?5,?6,?7)
         ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled, model=excluded.model, extra_args=excluded.extra_args,
         env_json=excluded.env_json, provider_id=excluded.provider_id, permission_mode=excluded.permission_mode",
        params![
            id,
            c.enabled as i64,
            c.model,
            c.extra_args,
            serde_json::to_string(&c.env_names)?,
            c.provider_id,
            c.permission_mode
        ],
    )?;
    Ok(())
}

fn secret_key(id: &str, name: &str) -> String {
    format!("agent.{id}.{name}")
}

fn valid_env_name(n: &str) -> bool {
    let mut chars = n.chars();
    matches!(chars.next(), Some(c) if c == '_' || c.is_ascii_alphabetic())
        && chars.all(|c| c == '_' || c.is_ascii_alphanumeric())
}

/// Saved env values for an agent (name → secret value).
fn config_env(id: &str, c: &AgentConfig) -> Vec<(String, String)> {
    c.env_names
        .iter()
        .filter_map(|n| crate::secrets::get(&secret_key(id, n)).map(|v| (n.clone(), v)))
        .collect()
}

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

struct Detected {
    installed: bool,
    path: Option<String>,
    version: Option<String>,
}

/// npm packages: read `version` from the package.json next to the entry script.
/// Much faster than spawning node (Pi takes ~20 s to print its version).
fn npm_package_version(launch: &Launch) -> Option<String> {
    let script = launch.prefix_args.first().map(PathBuf::from)?;
    let ext = script.extension()?.to_str()?.to_ascii_lowercase();
    if !matches!(ext.as_str(), "js" | "mjs" | "cjs") {
        return None;
    }
    let mut dir = script.parent();
    for _ in 0..6 {
        let d = dir?;
        let pj = d.join("package.json");
        if pj.is_file() {
            let v: Value = serde_json::from_str(&std::fs::read_to_string(pj).ok()?).ok()?;
            if v.get("bin").is_some() {
                return v.get("version").and_then(|x| x.as_str()).map(String::from);
            }
        }
        dir = d.parent();
    }
    None
}

fn extract_version(out: &str) -> Option<String> {
    static RE: once_cell::sync::Lazy<regex::Regex> =
        once_cell::sync::Lazy::new(|| regex::Regex::new(r"\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.\-]+)?").unwrap());
    // Prefer a line that looks like a version line; stderr noise is ignored.
    for line in out.lines() {
        if let Some(m) = RE.find(line) {
            return Some(m.as_str().to_string());
        }
    }
    out.lines().map(str::trim).find(|l| !l.is_empty()).map(|l| l.chars().take(60).collect())
}

async fn run_version(launch: &Launch) -> Option<String> {
    let fut = proc::command_for(launch)
        .arg("--version")
        .env("NO_COLOR", "1")
        .env("PI_OFFLINE", "1")
        .stdin(Stdio::null())
        .kill_on_drop(true)
        .output();
    let out = tokio::time::timeout(Duration::from_secs(45), fut).await.ok()?.ok()?;
    let so = String::from_utf8_lossy(&out.stdout);
    if let Some(v) = extract_version(so.trim()) {
        return Some(v);
    }
    extract_version(String::from_utf8_lossy(&out.stderr).trim())
}

async fn detect_one(def: &'static AgentDef) -> Detected {
    let path = proc::which(def.bin);
    let Some(launch) = proc::resolve(def.bin) else {
        return Detected { installed: false, path: path.map(|p| p.to_string_lossy().into_owned()), version: None };
    };
    let version = match npm_package_version(&launch) {
        Some(v) => Some(v),
        None => run_version(&launch).await,
    };
    Detected { installed: true, path: path.map(|p| p.to_string_lossy().into_owned()), version }
}

fn build_info(def: &AgentDef, d: Detected, c: &AgentConfig) -> AgentInfo {
    let env = c
        .env_names
        .iter()
        .filter(|n| crate::secrets::has(&secret_key(def.id, n)))
        .map(|n| (n.clone(), MASK.to_string()))
        .collect::<BTreeMap<_, _>>();
    AgentInfo {
        id: def.id.into(),
        name: def.name.into(),
        installed: d.installed,
        path: d.path,
        version: d.version,
        enabled: c.enabled,
        model: c.model.clone(),
        extra_args: c.extra_args.clone(),
        env,
        provider_id: c.provider_id.clone(),
        permission_mode: c.permission_mode.clone(),
        install_hint: def.install_hint.into(),
        docs_url: def.docs_url.into(),
    }
}

#[tauri::command]
pub async fn detect_agents(state: State<'_, SharedState>) -> CmdResult<Vec<AgentInfo>> {
    let st = state.inner().clone();
    let detected = futures_util::future::join_all(AGENTS.iter().map(detect_one)).await;
    let mut out = Vec::with_capacity(AGENTS.len());
    for (def, d) in AGENTS.iter().zip(detected) {
        let c = load_config(&st, def.id).map_err(|e| format!("Could not read agent settings: {e}"))?;
        out.push(build_info(def, d, &c));
    }
    Ok(out)
}

#[tauri::command]
pub async fn save_agent_config(state: State<'_, SharedState>, id: String, config: AgentConfigInput) -> CmdResult<AgentInfo> {
    let st = state.inner().clone();
    let def = agent_def(&id).ok_or_else(|| unknown_agent(&id))?;
    let prev = load_config(&st, def.id).map_err(|e| format!("Could not read agent settings: {e}"))?;

    let permission_mode = match config.permission_mode.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        None => prev.permission_mode.clone(),
        Some(m) => norm_perm(m)
            .ok_or_else(|| format!("Unknown permission mode '{m}'. Use ask, auto or plan."))?
            .to_string(),
    };
    let extra_args = non_empty(config.extra_args);
    if let Some(a) = &extra_args {
        split_args(a).map_err(|e| format!("Extra arguments: {e}"))?;
    }
    let provider_id = non_empty(config.provider_id);
    if let Some(pid) = &provider_id {
        if !matches!(def.kind, Kind::OpenCode | Kind::Codex | Kind::Pi) {
            return Err(format!(
                "{} cannot use a Labmoss provider (it only talks to its own API). Clear the provider, or pick OpenCode, Codex or Pi.",
                def.name
            ));
        }
        crate::llm::get_provider(&st, pid).map_err(|e| e.to_string())?;
    }

    // Env: map value MASK = keep, "" = delete, anything else = new value.
    // Names saved before but absent from the map are deleted.
    let mut env_names = prev.env_names.clone();
    if let Some(env) = config.env {
        let mut next: Vec<String> = vec![];
        for (raw_name, value) in &env {
            let name = raw_name.trim();
            if name.is_empty() {
                continue;
            }
            if !valid_env_name(name) {
                return Err(format!(
                    "'{name}' is not a valid environment variable name. Use letters, digits and underscores, not starting with a digit."
                ));
            }
            if value == MASK {
                if prev.env_names.iter().any(|n| n == name) && crate::secrets::has(&secret_key(def.id, name)) {
                    next.push(name.to_string());
                }
            } else if value.is_empty() {
                crate::secrets::delete(&secret_key(def.id, name));
            } else {
                crate::secrets::set(&secret_key(def.id, name), value)
                    .map_err(|e| format!("Could not save {name} to Windows Credential Manager: {e:#}"))?;
                next.push(name.to_string());
            }
        }
        for old in &prev.env_names {
            if !next.contains(old) && !env.keys().any(|k| k.trim() == old) {
                crate::secrets::delete(&secret_key(def.id, old));
            }
        }
        next.sort();
        next.dedup();
        env_names = next;
    }

    let c = AgentConfig {
        enabled: config.enabled,
        model: non_empty(config.model),
        extra_args,
        env_names,
        provider_id,
        permission_mode,
    };
    store_config(&st, def.id, &c).map_err(|e| format!("Could not save agent settings: {e}"))?;
    let d = detect_one(def).await;
    Ok(build_info(def, d, &c))
}

// ---------------------------------------------------------------------------
// Open in terminal
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn open_agent_terminal(state: State<'_, SharedState>, id: String, project_id: String) -> CmdResult<()> {
    let st = state.inner().clone();
    let def = agent_def(&id).ok_or_else(|| unknown_agent(&id))?;
    let project = crate::db::get_project(&st, &project_id).map_err(|_| "Project not found. It may have been deleted.".to_string())?;
    let dir = PathBuf::from(&project.path);
    if !dir.is_dir() {
        return Err(format!("Project folder does not exist: {}", project.path));
    }
    let exe = proc::which(def.bin).ok_or_else(|| {
        format!("{} is not installed (or not on PATH). Install it with: {}", def.name, def.install_hint)
    })?;
    let cfg = load_config(&st, def.id).unwrap_or_default();
    let env = config_env(def.id, &cfg);

    // A small launcher script avoids every quoting pitfall of wt.exe and cmd.exe:
    // paths with spaces or parentheses, and npm .cmd shims.
    let script_dir = st.data_dir.join("terminal");
    std::fs::create_dir_all(&script_dir).map_err(|e| format!("Cannot create {}: {e}", script_dir.display()))?;
    // One script per agent+project, so opening two projects in quick succession
    // cannot make the first window run the second project's script.
    let proj_tag: String = project.id.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-').take(64).collect();
    let script = script_dir.join(format!("{}-{}.cmd", def.id, proj_tag));
    let esc = |p: &Path| p.to_string_lossy().replace('%', "%%");
    let body = format!(
        "@echo off\r\nchcp 65001 >nul 2>nul\r\ntitle Labmoss - {name}\r\ncd /d \"{dir}\"\r\ncall \"{exe}\"\r\n",
        name = def.name,
        dir = esc(&dir),
        exe = esc(&exe),
    );
    std::fs::write(&script, body).map_err(|e| format!("Cannot write {}: {e}", script.display()))?;

    let with_env = |c: &mut std::process::Command| {
        c.current_dir(&dir);
        c.env_remove("CLAUDECODE");
        for (k, v) in &env {
            c.env(k, v);
        }
    };

    // wt.exe may hand the tab to an already-running Windows Terminal process, which
    // would not inherit our environment, so saved env vars force the console path
    // (the console process is created by us and always inherits them). wt also
    // treats ';' as a command separator, so paths containing one skip it too.
    let wt_ok = env.is_empty()
        && !dir.to_string_lossy().contains(';')
        && !script.to_string_lossy().contains(';');
    if let Some(wt) = proc::which("wt").filter(|_| wt_ok) {
        let mut c = std::process::Command::new(wt);
        c.arg("-w").arg("new").arg("-d").arg(&dir).arg("--title").arg(format!("Labmoss - {}", def.name));
        c.arg("cmd.exe").arg("/k").arg(&script);
        with_env(&mut c);
        if c.spawn().is_ok() {
            return Ok(());
        }
    }
    let mut c = std::process::Command::new("cmd.exe");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;
        c.creation_flags(CREATE_NEW_CONSOLE);
        // /s strips only the outer quotes, so the inner quoted path survives
        // spaces and parentheses intact.
        c.raw_arg(format!("/s /k \"\"{}\"\"", script.to_string_lossy()));
    }
    #[cfg(not(windows))]
    c.arg("/k").arg(&script);
    with_env(&mut c);
    c.spawn().map_err(|e| format!("Could not open a terminal window: {e}"))?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Argument helpers
// ---------------------------------------------------------------------------

/// Shell-like split: whitespace separates; '...' and "..." group; inside double
/// quotes `\"` is a literal quote. Backslashes are otherwise literal (Windows paths).
pub fn split_args(s: &str) -> Result<Vec<String>, String> {
    let mut out = vec![];
    let mut cur = String::new();
    let mut in_tok = false;
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\'' => {
                in_tok = true;
                loop {
                    match chars.next() {
                        Some('\'') => break,
                        Some(x) => cur.push(x),
                        None => return Err("unclosed single quote".into()),
                    }
                }
            }
            '"' => {
                in_tok = true;
                loop {
                    match chars.next() {
                        Some('"') => break,
                        Some('\\') if chars.peek() == Some(&'"') => {
                            chars.next();
                            cur.push('"');
                        }
                        Some(x) => cur.push(x),
                        None => return Err("unclosed double quote".into()),
                    }
                }
            }
            c if c.is_whitespace() => {
                if in_tok {
                    out.push(std::mem::take(&mut cur));
                    in_tok = false;
                }
            }
            c => {
                in_tok = true;
                cur.push(c);
            }
        }
    }
    if in_tok {
        out.push(cur);
    }
    Ok(out)
}

/// Prior transcript for agents that have no native session to resume.
fn prior_context(history: &[Message]) -> Option<String> {
    let mut blocks: Vec<String> = vec![];
    let mut total = 0usize;
    for m in history.iter().rev() {
        let mut t = m.text();
        if m.role == "assistant" {
            let tools: Vec<&str> = m
                .parts
                .iter()
                .filter_map(|p| if let Part::Tool { name, .. } = p { Some(name.as_str()) } else { None })
                .collect();
            if !tools.is_empty() {
                t.push_str(&format!("\n[used tools: {}]", tools.join(", ")));
            }
        }
        let t = t.trim();
        if t.is_empty() {
            continue;
        }
        let who = if m.role == "user" { "User" } else { "Assistant" };
        let mut block = format!("{who}: {t}");
        if total + block.len() > PRIOR_CONTEXT_CHARS {
            if blocks.is_empty() {
                let keep: String = block.chars().rev().take(PRIOR_CONTEXT_CHARS).collect::<Vec<_>>().into_iter().rev().collect();
                block = format!("… {keep}");
                blocks.push(block);
            }
            break;
        }
        total += block.len();
        blocks.push(block);
    }
    if blocks.is_empty() {
        return None;
    }
    blocks.reverse();
    Some(format!(
        "Earlier conversation in this Labmoss chat (for context):\n\n{}\n\n---\n\nNew message:\n",
        blocks.join("\n\n")
    ))
}

/// Keep a prompt from being parsed as a flag (or, for Pi, an `@file` attachment)
/// by CLIs without `--` support.
fn guard_dash(s: String) -> String {
    if s.starts_with('-') || s.starts_with('@') { format!(" {s}") } else { s }
}

fn toml_str(s: &str) -> String {
    // A JSON string literal is a valid TOML basic string.
    serde_json::to_string(s).unwrap_or_else(|_| "\"\"".into())
}

// ---------------------------------------------------------------------------
// Turn execution
// ---------------------------------------------------------------------------

struct Plan {
    args: Vec<String>,
    env: Vec<(String, String)>,
    stdin: Option<String>,
    native_session_id: Option<String>,
    resuming: bool,
}

struct Inputs<'a> {
    def: &'static AgentDef,
    project: &'a Project,
    playbook: &'a str,
    model: Option<String>,
    perm: &'static str,
    session: Option<String>,
    text: String,
    extra: Vec<String>,
    provider: Option<RoutedProvider>,
    /// One task for a sub-agent: no saved session, and only the tools its access needs.
    once: Option<Once>,
    /// The chat's effort ("low" … "ultra"), passed to CLIs that have a real flag for it.
    effort: Option<&'a str>,
}

/// Pi tools for a permission mode. Pi has no approval channel in `-p` mode and no
/// allowlist for bash, so only Full access gets the shell. `None` keeps Pi's defaults.
fn pi_tools(perm: &str, once: Option<Once>) -> Option<&'static str> {
    const READ: &str = "read,grep,find,ls";
    const EDIT: &str = "read,grep,find,ls,edit,write";
    match once.map(|o| o.access) {
        // Bash can write files anyway, so the edit tools grant nothing extra.
        Some(Access::Run) => Some("read,grep,find,ls,bash,edit,write"),
        Some(Access::Write) => Some(EDIT),
        Some(Access::Read) => Some(READ),
        None => match perm {
            "plan" => Some(READ),
            "full" => None,
            // ask and auto: edits, no shell.
            _ => Some(EDIT),
        },
    }
}

/// Labmoss effort → Pi `--thinking` level (off, minimal, low, medium, high, xhigh, max).
fn pi_thinking(effort: &str) -> &'static str {
    match effort {
        "low" => "low",
        "high" => "high",
        "xhigh" => "xhigh",
        "ultra" => "max",
        _ => "medium",
    }
}

/// Labmoss effort → Codex `model_reasoning_effort`.
fn codex_effort(effort: &str) -> &'static str {
    match effort {
        "low" => "low",
        "high" => "high",
        "xhigh" | "ultra" => "xhigh",
        _ => "medium",
    }
}

/// Labmoss effort → Claude Code `--effort` (low, medium, high, xhigh, max).
fn claude_effort(effort: &str) -> &'static str {
    match effort {
        "low" => "low",
        "high" => "high",
        "xhigh" => "xhigh",
        "ultra" => "max",
        _ => "medium",
    }
}

/// The user's extra arguments already set one of these flags (as `--x v` or `--x=v`).
fn has_flag(extra: &[String], names: &[&str]) -> bool {
    extra.iter().any(|a| names.iter().any(|n| a == n || a.starts_with(&format!("{n}="))))
}

/// A Pi model pattern can carry its own thinking level (`provider/id:high`).
fn model_has_thinking(model: Option<&str>) -> bool {
    const LEVELS: [&str; 7] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
    model.and_then(|m| m.rsplit_once(':')).map(|(_, l)| LEVELS.contains(&l)).unwrap_or(false)
}

/// The project's run command when it is one simple command (no shell operators), for allowlists.
fn simple_run_command(run_command: &str) -> Option<&str> {
    let cmd = run_command.trim();
    (!cmd.is_empty() && !cmd.contains(['&', '|', ';', '>', '<', '`', '$', '\n', ')', '('])).then_some(cmd)
}

/// OpenCode `permission` config for a chat mode. `opencode run` is headless, so a rule of
/// "ask" would only stall: what needs approval is denied instead. Full access sets nothing.
fn opencode_permission(perm: &str, run_command: &str) -> Option<Value> {
    match perm {
        "ask" => Some(json!({ "edit": "allow", "bash": "deny", "webfetch": "allow" })),
        "auto" => {
            // Last matching rule wins, so the catch-all comes first.
            let mut bash = serde_json::Map::new();
            bash.insert("*".into(), json!("deny"));
            // Exact commands, or the command and its arguments: never a bare prefix ("ls*" would
            // allow "lsx"). No git: the agent may edit .git/config, whose hooks git would run.
            for p in ["ls", "dir", "nvidia-smi"] {
                bash.insert(p.into(), json!("allow"));
                bash.insert(format!("{p} *"), json!("allow"));
            }
            if let Some(cmd) = simple_run_command(run_command) {
                bash.insert(cmd.to_string(), json!("allow"));
                bash.insert(format!("{cmd} *"), json!("allow"));
            }
            Some(json!({ "edit": "allow", "bash": Value::Object(bash), "webfetch": "allow" }))
        }
        "plan" => Some(json!({ "edit": "deny", "bash": "deny", "webfetch": "allow" })),
        _ => None,
    }
}

#[derive(Clone, Copy)]
struct Once {
    access: Access,
    web: bool,
}

#[derive(Clone)]
struct RoutedProvider {
    name: String,
    preset: String,
    base_url: String,
    key: Option<String>,
}

fn build_plan(i: &Inputs<'_>) -> anyhow::Result<Plan> {
    let mut args: Vec<String> = vec![];
    let mut env: Vec<(String, String)> = vec![("NO_COLOR".into(), "1".into())];
    let mut stdin = None;
    let mut native = i.session.clone();
    let resuming = i.session.is_some();
    let s = |x: &str| x.to_string();
    match i.def.kind {
        Kind::Claude => {
            env.push((s("DISABLE_AUTOUPDATER"), s("1")));
            args.extend([s("-p"), s("--output-format"), s("stream-json"), s("--verbose")]);
            args.extend([s("--append-system-prompt"), i.playbook.to_string()]);
            if let Some(m) = &i.model {
                args.extend([s("--model"), m.clone()]);
            }
            if let Some(e) = i.effort.filter(|_| !has_flag(&i.extra, &["--effort"])) {
                args.extend([s("--effort"), s(claude_effort(e))]);
            }
            if let Some(sid) = &i.session {
                args.extend([s("--resume"), sid.clone()]);
            }
            let mode = match i.perm {
                "full" => "bypassPermissions",
                "plan" => "plan",
                _ => "acceptEdits",
            };
            args.extend([s("--permission-mode"), s(mode)]);
            if i.perm == "auto" {
                args.extend([s("--allowedTools"), claude_auto_tools(&i.project.run_command)]);
            }
            if let Some(o) = i.once {
                args.push(s("--no-session-persistence"));
                if o.web {
                    args.extend([s("--allowedTools"), s("WebSearch,WebFetch")]);
                }
            }
            args.extend(i.extra.iter().cloned());
            if cmdline_len(&args) + i.text.len() > MAX_CMDLINE {
                stdin = Some(i.text.clone()); // `claude -p` reads the prompt from stdin
            } else {
                args.extend([s("--"), i.text.clone()]);
            }
        }
        Kind::Codex => {
            args.push(s("exec"));
            if i.session.is_some() {
                // `exec resume` has no -C/-s flags: cwd is the project folder and the
                // sandbox is set through the equivalent config key.
                args.push(s("resume"));
                args.extend([s("--json"), s("--skip-git-repo-check")]);
                match i.perm {
                    "full" => args.push(s("--dangerously-bypass-approvals-and-sandbox")),
                    "plan" => args.extend([s("-c"), s("sandbox_mode=\"read-only\"")]),
                    _ => args.extend([s("-c"), s("sandbox_mode=\"workspace-write\"")]),
                }
            } else {
                args.extend([s("--json"), s("--skip-git-repo-check"), s("-C"), i.project.path.clone()]);
                if i.once.is_some() {
                    args.push(s("--ephemeral"));
                }
                match i.perm {
                    "full" => args.push(s("--dangerously-bypass-approvals-and-sandbox")),
                    "plan" => args.extend([s("-s"), s("read-only")]),
                    _ => args.extend([s("-s"), s("workspace-write")]),
                }
            }
            // Ask: anything beyond the workspace sandbox is a request for approval, which
            // `codex exec` cannot show, so it is refused. Auto: Codex is told it works alone.
            match i.perm {
                "ask" => args.extend([s("-c"), s("approval_policy=\"on-request\"")]),
                "auto" => args.extend([s("-c"), s("approval_policy=\"never\"")]),
                _ => {}
            }
            if let Some(m) = &i.model {
                args.extend([s("-m"), m.clone()]);
            }
            if let Some(e) = i.effort.filter(|_| !i.extra.iter().any(|a| a.contains("model_reasoning_effort"))) {
                args.extend([s("-c"), format!("model_reasoning_effort=\"{}\"", codex_effort(e))]);
            }
            if let Some(p) = &i.provider {
                // Codex only speaks the OpenAI Responses API to custom providers
                // (`wire_api = "chat"` was removed upstream).
                args.extend([s("-c"), s("model_provider=\"labmoss\"")]);
                args.extend([s("-c"), format!("model_providers.labmoss.name={}", toml_str(&format!("Labmoss: {}", p.name)))]);
                args.extend([s("-c"), format!("model_providers.labmoss.base_url={}", toml_str(&p.base_url))]);
                args.extend([s("-c"), s("model_providers.labmoss.wire_api=\"responses\"")]);
                if let Some(k) = &p.key {
                    args.extend([s("-c"), s("model_providers.labmoss.env_key=\"LABMOSS_PROVIDER_KEY\"")]);
                    env.push((s("LABMOSS_PROVIDER_KEY"), k.clone()));
                }
            }
            args.extend(i.extra.iter().cloned());
            args.push(s("--"));
            if let Some(sid) = &i.session {
                args.push(sid.clone());
            }
            let prompt = if i.session.is_some() {
                i.text.clone()
            } else {
                format!("{}\n\n---\n\n{}", i.playbook, i.text)
            };
            if cmdline_len(&args) + prompt.len() > MAX_CMDLINE {
                args.push(s("-"));
                stdin = Some(prompt);
            } else {
                args.push(prompt);
            }
        }
        Kind::Pi => {
            let sid = i.session.clone().unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
            native = Some(sid.clone());
            args.extend([s("-p"), s("--mode"), s("json")]);
            args.extend([s("--append-system-prompt"), i.playbook.to_string()]);
            if i.once.is_some() {
                args.push(s("--no-session"));
            } else {
                args.extend([s("--session-id"), sid]);
            }
            if let Some(p) = &i.provider {
                // Pi has built-in providers for these presets; route via its
                // provider flag and its standard key variable (never argv).
                let (pname, var) = pi_provider(p).ok_or_else(|| anyhow!("Pi has no built-in provider for the Labmoss preset '{}'", p.preset))?;
                args.extend([s("--provider"), s(pname)]);
                if let Some(k) = &p.key {
                    env.push((s(var), k.clone()));
                }
            }
            if let Some(m) = &i.model {
                args.extend([s("--model"), m.clone()]);
            }
            let thinking_set = has_flag(&i.extra, &["--thinking"]) || model_has_thinking(i.model.as_deref());
            if let Some(e) = i.effort.filter(|_| !thinking_set) {
                args.extend([s("--thinking"), s(pi_thinking(e))]);
            }
            let tools_set = has_flag(&i.extra, &["--tools", "-t", "--no-tools", "-nt"]);
            if let Some(t) = pi_tools(i.perm, i.once).filter(|_| !tools_set) {
                args.extend([s("--tools"), s(t)]);
            }
            args.extend(i.extra.iter().cloned());
            if cmdline_len(&args) + i.text.len() > MAX_CMDLINE {
                stdin = Some(i.text.clone()); // `pi -p` reads the prompt from piped stdin
            } else {
                args.push(guard_dash(i.text.clone()));
            }
        }
        Kind::OpenCode => {
            args.extend([s("run"), s("--format"), s("json"), s("--thinking"), s("--dir"), i.project.path.clone()]);
            let mut cfg = json!({});
            if let Some(o) = i.once {
                // Its modes alone do not stop the shell, so a sub-agent's limits are spelled out.
                let allow = |ok: bool| if ok { "allow" } else { "deny" };
                cfg["permission"] = json!({
                    "edit": allow(o.access != Access::Read),
                    "bash": allow(o.access == Access::Run),
                    "webfetch": allow(o.web),
                });
            } else if let Some(p) = opencode_permission(i.perm, &i.project.run_command) {
                // Its modes alone do not stop the shell either, so chats get explicit rules too.
                cfg["permission"] = p;
            }
            if let Some(p) = &i.provider {
                let model = i.model.clone().ok_or_else(|| anyhow!("no model"))?;
                let mut options = json!({ "baseURL": p.base_url });
                if let Some(k) = &p.key {
                    options["apiKey"] = json!(k);
                }
                let mut models = serde_json::Map::new();
                models.insert(model.clone(), json!({}));
                cfg["provider"] = json!({ "labmoss": {
                    "npm": "@ai-sdk/openai-compatible",
                    "name": format!("Labmoss: {}", p.name),
                    "options": options,
                    "models": models,
                }});
                args.extend([s("-m"), format!("labmoss/{model}")]);
            } else if let Some(m) = &i.model {
                args.extend([s("-m"), m.clone()]);
            }
            if cfg != json!({}) {
                env.push((s("OPENCODE_CONFIG_CONTENT"), cfg.to_string()));
            }
            if let Some(sid) = &i.session {
                args.extend([s("-s"), sid.clone()]);
            }
            match i.perm {
                "full" => args.push(s("--auto")),
                "plan" => args.extend([s("--agent"), s("plan")]),
                _ => {}
            }
            args.extend(i.extra.iter().cloned());
            // `opencode run` has no system-prompt flag: the playbook leads the first
            // message of a session (later turns resume it, so it stays in context).
            let prompt = if i.session.is_some() {
                i.text.clone()
            } else {
                format!("{}\n\n---\n\n{}", i.playbook, i.text)
            };
            args.push(guard_dash(prompt));
        }
    }
    if stdin.is_none() && cmdline_len(&args) > MAX_CMDLINE {
        bail!(
            "This message is too long to pass to {} on the command line ({} characters). Shorten it, or save the text to a file in the project folder and ask the agent to read it.",
            i.def.name,
            cmdline_len(&args)
        );
    }
    Ok(Plan { args, env, stdin, native_session_id: native, resuming })
}

fn cmdline_len(args: &[String]) -> usize {
    args.iter().map(|a| a.len() + 3).sum::<usize>() + 400
}

/// Labmoss preset → (Pi provider name, Pi API-key env var).
fn pi_provider(p: &RoutedProvider) -> Option<(&'static str, &'static str)> {
    match p.preset.as_str() {
        "nim" => Some(("nvidia", "NVIDIA_API_KEY")),
        "openrouter" => Some(("openrouter", "OPENROUTER_API_KEY")),
        "groq" => Some(("groq", "GROQ_API_KEY")),
        "together" => Some(("together", "TOGETHER_API_KEY")),
        "openai" if p.base_url.contains("api.openai.com") => Some(("openai", "OPENAI_API_KEY")),
        _ => None,
    }
}

/// Extra playbook lines for Pi: which tools this mode leaves it, and how to keep long commands bounded.
fn pi_hint(perm: &str, extra: &[String]) -> String {
    let custom_tools = has_flag(extra, &["--tools", "-t", "--no-tools", "-nt"]);
    match perm {
        _ if custom_tools => String::new(),
        "plan" => "\nThis chat is in Plan mode: you can read and search files but not edit them or run commands.".into(),
        "full" => "\nWhen a bash command may take long (training, installs, servers), pass a `timeout` in seconds so a stuck command cannot hang the turn.".into(),
        _ => "\nIn this chat you can read, search and edit files but have no shell (bash): the user has not given full access. \
              If a command must run, say which one and ask the user to run it or switch Pi to Full access in Settings → Local agents."
            .into(),
    }
}

/// Pi's session folder name for a project folder (its `getDefaultSessionDirPath`).
fn pi_session_folder(cwd: &str) -> String {
    let mut p = cwd.trim().to_string();
    if cfg!(windows) {
        p = p.replace('/', "\\");
    }
    while p.len() > 1 && (p.ends_with('\\') || p.ends_with('/')) && !p.ends_with(":\\") {
        p.pop();
    }
    let p = p.strip_prefix(['/', '\\']).unwrap_or(&p);
    format!("--{}--", p.replace(['/', '\\', ':'], "-"))
}

/// Whether Pi still has the saved session `sid` for this project folder. `None` when that
/// cannot be told (a custom agent or session folder): Pi then decides alone.
fn pi_session_found(cwd: &str, sid: &str, env: &[(String, String)], extra: &[String]) -> Option<bool> {
    if has_flag(extra, &["--session-dir"]) {
        return None;
    }
    const DIR_VAR: &str = "PI_CODING_AGENT_DIR";
    let home = || std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")).map(PathBuf::from);
    let agent_dir = match env.iter().find(|(k, _)| k == DIR_VAR).map(|(_, v)| v.clone()).or_else(|| std::env::var(DIR_VAR).ok()) {
        Some(d) if d.starts_with('~') => home()?.join(d.trim_start_matches(['~', '/', '\\'])),
        Some(d) => PathBuf::from(d),
        None => home()?.join(".pi").join("agent"),
    };
    // A sessionDir setting (global or project) moves the sessions elsewhere.
    for settings in [agent_dir.join("settings.json"), Path::new(cwd).join(".pi").join("settings.json")] {
        let custom = std::fs::read_to_string(settings)
            .ok()
            .and_then(|t| serde_json::from_str::<Value>(&t).ok())
            .map(|v| v.get("sessionDir").and_then(|d| d.as_str()).is_some_and(|d| !d.trim().is_empty()))
            .unwrap_or(false);
        if custom {
            return None;
        }
    }
    let dir = agent_dir.join("sessions").join(pi_session_folder(cwd));
    let Ok(entries) = std::fs::read_dir(&dir) else { return Some(false) };
    let suffix = format!("_{sid}.jsonl");
    Some(entries.flatten().any(|e| e.file_name().to_string_lossy().ends_with(&suffix)))
}

pub async fn run_turn(mut ctx: TurnCtx) -> anyhow::Result<TurnOutcome> {
    let agent_id = ctx.chat.agent.clone();
    let follow = crate::agents::skills::mentions_for_cli(&ctx.state, &ctx.project, &ctx.user_text);
    ctx.user_text.push_str(&follow);
    let Some(def) = agent_def(&agent_id) else {
        let msg = unknown_agent(&agent_id);
        ctx.sink.error(&msg);
        bail!(msg);
    };
    macro_rules! fail {
        ($($t:tt)*) => {{
            let msg = format!($($t)*);
            ctx.sink.error(&msg);
            bail!(msg);
        }};
    }

    let cfg = match load_config(&ctx.state, def.id) {
        Ok(c) => c,
        Err(e) => fail!("Could not read {} settings: {e}", def.name),
    };
    if !cfg.enabled {
        fail!("{} is disabled. Enable it in Settings → Local agents, or switch this chat to another agent.", def.name);
    }
    let Some(launch) = proc::resolve(def.bin) else {
        fail!(
            "{} is not installed or not on PATH. Install it with `{}`, then sign in once from a terminal and press Re-detect in Settings → Local agents.",
            def.name,
            def.install_hint
        );
    };
    if !Path::new(&ctx.project.path).is_dir() {
        fail!("The project folder does not exist: {}. Fix the path in the project settings.", ctx.project.path);
    }

    let perm = norm_perm(&ctx.chat.permission_mode).unwrap_or_else(|| norm_perm(&cfg.permission_mode).unwrap_or("ask"));
    // Labmoss does not see this agent's single steps, so with administrator rights it asks once per turn.
    // Only full access goes without asking.
    if perm != "full" && crate::elevate::is_admin() {
        let id = crate::db::new_id("admin");
        ctx.sink.tool_start(&id, "start_as_admin", &serde_json::json!({ "agent": def.name }).to_string());
        let answer = ctx.sink.ask(&id, &ctx.cancel, ctx.chat.autoresearch).await;
        if answer != crate::chats::Answer::Yes {
            return Ok(TurnOutcome { native_session_id: non_empty(ctx.chat.native_session_id.clone()) });
        }
        ctx.sink.tool_update(&id, "done", Some("Allowed for this turn."));
    }
    let mut model = non_empty(ctx.chat.model.clone()).or_else(|| cfg.model.clone());
    let extra = match cfg.extra_args.as_deref().map(split_args).transpose() {
        Ok(v) => v.unwrap_or_default(),
        Err(e) => fail!("{} extra arguments are invalid ({e}). Fix them in Settings → Local agents.", def.name),
    };

    // Provider routing.
    let mut provider = None;
    if let Some(pid) = &cfg.provider_id {
        let p = match crate::llm::get_provider(&ctx.state, pid) {
            Ok(p) => p,
            Err(e) => fail!("{e}"),
        };
        let routed = RoutedProvider {
            name: p.name.clone(),
            preset: p.preset.clone(),
            base_url: p.base_url.clone(),
            key: crate::llm::provider_key(&p.id).filter(|k| !k.is_empty()),
        };
        match def.kind {
            Kind::OpenCode | Kind::Codex => {
                if model.is_none() {
                    model = crate::model_check::default_of(&ctx.state, &p);
                }
                if model.is_none() {
                    fail!(
                        "{} is routed through the Labmoss provider '{}', but no model is set. Pick a model for this chat or set a default model on the provider.",
                        def.name,
                        p.name
                    );
                }
                provider = Some(routed);
            }
            Kind::Pi if pi_provider(&routed).is_some() => {
                if model.is_none() {
                    model = crate::model_check::default_of(&ctx.state, &p);
                }
                provider = Some(routed);
            }
            _ => {
                ctx.sink.reasoning_delta(&format!(
                    "Note: {} cannot be routed through the Labmoss provider '{}' ({}); it is using its own configured provider.\n",
                    def.name, p.name, p.preset
                ));
            }
        }
    }

    let hint = match crate::agents::builtin::remote_env(&ctx.project) {
        Some(env) => format!(
            "You are running as a local CLI agent; edit files directly in the project folder.
             ENVIRONMENT: this project runs on {env}. Do NOT run scripts, training, pip installs or any other              project command on this PC (no python, no pip, no notebooks). Edit files only; the user launches runs              on {env} from Labmoss (Runs → New run), or ask them to."
        ),
        None => "You are running as a local CLI agent; edit files directly in the project folder.".to_string(),
    };
    let hint = if def.kind == Kind::Pi { hint + &pi_hint(perm, &extra) } else { hint };
    let playbook = crate::agents::playbook(&ctx.project, &hint) + &crate::agents::project_instructions(&ctx.project)
        + &crate::memory::prompt_block(&crate::memory::list(&ctx.state, &ctx.project.id).unwrap_or_default());
    let mut env = config_env(def.id, &cfg);

    let session = non_empty(ctx.chat.native_session_id.clone());
    let fresh_text = |history: &[Message], text: &str| match prior_context(history) {
        Some(c) => format!("{c}{text}"),
        None => text.to_string(),
    };
    // Pi silently starts an empty session when its saved one is gone: check first, and
    // carry the transcript instead (the same id is reused, so later turns resume it).
    let mut pi_lost = false;
    if def.kind == Kind::Pi {
        if let Some(sid) = &session {
            if pi_session_found(&ctx.project.path, sid, &env, &extra) == Some(false) {
                pi_lost = true;
                ctx.sink.reasoning_delta(
                    "Note: Pi's saved session for this chat was not found, so it starts a new one with the recent conversation as context.\n",
                );
            }
        }
    }
    let text = if session.is_some() && !pi_lost { ctx.user_text.clone() } else { fresh_text(&ctx.history, &ctx.user_text) };

    let (app, st, chat_id) = (ctx.app.clone(), ctx.state.clone(), ctx.chat.id.clone());
    let status = move || -> StatusFn {
        let (app, st, chat_id) = (app.clone(), st.clone(), chat_id.clone());
        Box::new(move |s: &str, m: &str| crate::chats::emit_status(&app, &st, &chat_id, s, m))
    };

    let mut inputs = Inputs {
        def,
        project: &ctx.project,
        playbook: &playbook,
        model,
        perm,
        session,
        text,
        extra,
        provider,
        once: None,
        effort: Some(ctx.chat.effort.as_str()),
    };
    let plan = match build_plan(&inputs) {
        Ok(p) => p,
        Err(e) => fail!("{e}"),
    };
    env.extend(plan.env.iter().cloned());

    let parts_before = ctx.sink.msg.parts.len();
    let first = execute(&launch, def, &ctx.project.path, &plan, &env, &mut ctx.sink, &ctx.cancel, Some(status())).await;
    if let Ok(r) = &first {
        if def.kind == Kind::Pi && plan.resuming && !pi_lost && r.stderr.contains("No project session found") {
            reasoning_block(&mut ctx.sink, "Note: Pi could not find its saved session for this chat, so it did not see the earlier messages.");
        }
    }
    let res = match first {
        // A stale native session (deleted, or created in another folder): start fresh,
        // carrying the transcript as context.
        Ok(r) if plan.resuming && !r.produced && !r.cancelled && r.failed && def.kind != Kind::Pi => {
            ctx.sink.msg.parts.truncate(parts_before);
            ctx.sink.flush(true);
            inputs.session = None;
            inputs.text = fresh_text(&ctx.history, &ctx.user_text);
            let plan2 = match build_plan(&inputs) {
                Ok(p) => p,
                Err(e) => fail!("{e}"),
            };
            let mut env2 = config_env(def.id, &cfg);
            env2.extend(plan2.env.iter().cloned());
            execute(&launch, def, &ctx.project.path, &plan2, &env2, &mut ctx.sink, &ctx.cancel, Some(status()))
                .await
                .map(|mut r| {
                    if r.session.is_none() {
                        r.session = plan2.native_session_id.clone();
                    }
                    r
                })
        }
        Ok(mut r) => {
            if r.session.is_none() {
                r.session = plan.native_session_id.clone();
            }
            Ok(r)
        }
        Err(e) => Err(e),
    };

    match res {
        Ok(r) => {
            if r.fatal && !r.cancelled {
                bail!(r.error_summary.unwrap_or_else(|| format!("{} failed", def.name)));
            }
            Ok(TurnOutcome { native_session_id: r.session })
        }
        Err(e) => {
            let msg = format!("{e:#}");
            ctx.sink.error(&msg);
            Err(anyhow!(msg))
        }
    }
}

/// Run one task on an installed agent CLI and return its final answer. `progress` gets its steps so far.
/// What the agent may do follows from its tools; the caller has asked the user where that is needed.
#[allow(clippy::too_many_arguments)]
pub async fn run_task(
    app: &tauri::AppHandle,
    st: &SharedState,
    cli: &str,
    project: &Project,
    agent: &SubAgent,
    task: &str,
    cancel: &tokio_util::sync::CancellationToken,
    progress: impl Fn(String) + Send + Sync + 'static,
) -> Result<String, String> {
    let def = agent_def(cli).ok_or_else(|| unknown_agent(cli))?;
    let cfg = load_config(st, def.id).map_err(|e| format!("Could not read {} settings: {e}", def.name))?;
    if !cfg.enabled {
        return Err(format!("{} is turned off in Settings → Agents.", def.name));
    }
    let launch = proc::resolve(def.bin).ok_or_else(|| format!("{} is not installed. Install it with: {}", def.name, def.install_hint))?;
    let mut model = agent.model.clone().or_else(|| cfg.model.clone());
    let provider = match agent.provider_id.as_ref().or(cfg.provider_id.as_ref()) {
        None => None,
        Some(id) => {
            let p = crate::llm::get_provider(st, id).map_err(|e| e.to_string())?;
            model = model.or_else(|| crate::model_check::default_of(st, &p));
            let r = RoutedProvider { name: p.name.clone(), preset: p.preset.clone(), base_url: p.base_url.clone(), key: crate::llm::provider_key(&p.id).filter(|k| !k.is_empty()) };
            let ok = match def.kind {
                Kind::Pi => pi_provider(&r).is_some(),
                Kind::Claude => false,
                _ => model.is_some(),
            };
            if !ok {
                return Err(format!("{} cannot use the provider {}. Pick another provider for it, or its own login.", def.name, p.name));
            }
            Some(r)
        }
    };
    let has = |t: &str| agent.tools.iter().any(|x| x == t);
    let web = has("web_search") || has("fetch_url");
    // Pi has no web tools at all: say so, to the log and to Pi, instead of dropping it silently.
    let no_web = if def.kind == Kind::Pi && web {
        eprintln!("[agents] sub-agent \"{}\" runs on Pi, which has no web tools: its web access is not available there.", agent.name);
        "\n\nYou have no web access in this run. If the task needs the web, say so in your answer instead of guessing."
    } else {
        ""
    };
    let playbook = format!(
        "{}\n\nYou are the \"{}\" agent inside Labmoss, working for its main agent on the project \"{}\". Work on the task alone and \
         finish with your final answer only: it is returned word for word to the main agent, so make it complete and cite sources.{no_web}",
        agent.prompt, agent.name, project.name
    );
    let inputs = Inputs {
        def,
        project,
        playbook: &playbook,
        model,
        perm: match agent.access() {
            Access::Read => "plan",
            Access::Write => "ask",
            Access::Run => "auto",
        },
        session: None,
        text: task.to_string(),
        // The user's extra arguments are for their own chats: one like `--permission-mode` would
        // lift the limits of a sub-agent.
        extra: vec![],
        provider,
        once: Some(Once { access: agent.access(), web }),
        effort: None,
    };
    let plan = build_plan(&inputs).map_err(|e| format!("{e:#}"))?;
    let mut env = config_env(def.id, &cfg);
    env.extend(plan.env.iter().cloned());
    let mut sink = TurnSink::detached(app.clone(), st.clone(), move |m| progress(steps_log(&m.parts)));
    let r = execute(&launch, def, &project.path, &plan, &env, &mut sink, cancel, None).await.map_err(|e| format!("{e:#}"))?;
    if r.cancelled {
        return Err("Cancelled".into());
    }
    task_result(&sink.msg.parts, def.name)
}

/// A sub-agent's answer, or its error. An answer that came after the last error wins
/// (the agent recovered from it, for example by retrying).
fn task_result(parts: &[Part], name: &str) -> Result<String, String> {
    match parts.iter().rposition(|p| matches!(p, Part::Error { .. })) {
        None => final_answer(parts).ok_or_else(|| format!("{name} finished without an answer.")),
        Some(i) => final_answer(&parts[i + 1..]).ok_or_else(|| {
            let Part::Error { text } = &parts[i] else { unreachable!() };
            with_sign_in_hint(text.clone(), name)
        }),
    }
}

/// A CLI's own sign-in error says "run /login", which means nothing inside Labmoss.
fn with_sign_in_hint(e: String, name: &str) -> String {
    let l = e.to_lowercase();
    if ["not logged in", "/login", "401", "unauthorized"].iter().any(|k| l.contains(k)) {
        format!("{e}\n{name} could not sign in. Open it in a terminal from Settings, Agents and sign in there, or route it through a Labmoss provider where it supports that.")
    } else {
        e
    }
}

/// One line per step of a CLI agent, like the built-in sub-agents show.
fn steps_log(parts: &[Part]) -> String {
    let mut out = String::new();
    for p in parts {
        if let Part::Tool { name, input, status, .. } = p {
            let v: Value = serde_json::from_str(input).unwrap_or(Value::Null);
            let what = ["path", "file_path", "filePath", "command", "pattern", "query", "url"].iter().find_map(|k| v[*k].as_str()).unwrap_or("");
            let mark = match status.as_str() {
                "running" => "…",
                "done" => "✓",
                _ => "✗",
            };
            out.push_str(&format!("{mark} {name} {}\n", what.lines().next().unwrap_or("").chars().take(80).collect::<String>()));
        }
    }
    out
}

/// The text after the last step (the answer), else all text.
fn final_answer(parts: &[Part]) -> Option<String> {
    let text = |ps: &[Part]| {
        let t = ps.iter().filter_map(|p| if let Part::Text { text } = p { Some(text.trim()) } else { None }).collect::<Vec<_>>().join("\n\n");
        (!t.trim().is_empty()).then(|| t.trim().to_string())
    };
    let after = parts.iter().rposition(|p| matches!(p, Part::Tool { .. })).map(|i| i + 1).unwrap_or(0);
    text(&parts[after..]).or_else(|| text(parts))
}

#[derive(Serialize)]
pub struct AgentTest {
    ok: bool,
    /// The reply, or what went wrong.
    message: String,
    ms: u64,
}

/// Settings → Agents → Test: one short question, in an empty folder, read-only.
#[tauri::command]
pub async fn test_agent(app: tauri::AppHandle, state: State<'_, SharedState>, id: String) -> CmdResult<AgentTest> {
    let st = state.inner().clone();
    let dir = st.data_dir.join("agent-test");
    std::fs::create_dir_all(&dir).map_err(|e| format!("Cannot create {}: {e}", dir.display()))?;
    let project: Project = serde_json::from_value(json!({
        "id": "agent-test", "name": "Test", "path": dir.to_string_lossy(), "runCommand": "", "defaultBackend": "local", "createdAt": 0
    }))
    .map_err(|e| e.to_string())?;
    let agent = SubAgent {
        name: "test".into(),
        description: String::new(),
        tools: vec!["read_file".into()],
        prompt: "This is a connection test.".into(),
        path: String::new(),
        builtin: true,
        runs_on: None,
        provider_id: None,
        model: None,
    };
    let cancel = tokio_util::sync::CancellationToken::new();
    let t0 = std::time::Instant::now();
    let run = run_task(&app, &st, &id, &project, &agent, "Reply with one short sentence: which model are you?", &cancel, |_| {});
    let r = match tokio::time::timeout(Duration::from_secs(150), run).await {
        Ok(r) => r,
        // Dropping the run kills the process (kill_on_drop).
        Err(_) => Err("No answer within 150 seconds. Open the agent in a terminal to see what it is waiting for (often a login).".into()),
    };
    let (ok, message) = match r {
        Ok(a) => (true, a.chars().take(300).collect()),
        Err(e) => (false, e),
    };
    Ok(AgentTest { ok, message, ms: t0.elapsed().as_millis() as u64 })
}

struct RunResult {
    session: Option<String>,
    /// Any text, reasoning or tool output reached the transcript.
    produced: bool,
    cancelled: bool,
    /// Non-zero exit or an agent-reported error.
    failed: bool,
    /// Nothing useful came out; the turn should be reported as failed.
    fatal: bool,
    error_summary: Option<String>,
    /// The cleaned stderr tail.
    stderr: String,
}

#[allow(clippy::too_many_arguments)]
async fn execute(
    launch: &Launch,
    def: &AgentDef,
    cwd: &str,
    plan: &Plan,
    env: &[(String, String)],
    sink: &mut TurnSink,
    cancel: &tokio_util::sync::CancellationToken,
    status: Option<StatusFn>,
) -> anyhow::Result<RunResult> {
    let mut cmd = proc::command_for(launch);
    cmd.args(&plan.args)
        .current_dir(cwd)
        .stdin(if plan.stdin.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    proc::scrub_host_agent_env(&mut cmd);
    for (k, v) in env {
        cmd.env(k, v);
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| anyhow!("Could not start {} ({}): {e}", def.name, launch.program.display()))?;
    let pid = child.id();
    proc::tie_to_app(pid);

    if let (Some(input), Some(mut w)) = (plan.stdin.clone(), child.stdin.take()) {
        tokio::spawn(async move {
            let _ = w.write_all(input.as_bytes()).await;
            let _ = w.shutdown().await;
        });
    }

    let tail = Arc::new(Mutex::new(String::new()));
    // Last time the agent printed anything (stdout or stderr), for the watchdog.
    let last_output = Arc::new(Mutex::new(Instant::now()));
    let stderr_task = child.stderr.take().map(|mut err| {
        let tail = tail.clone();
        let last_output = last_output.clone();
        tokio::spawn(async move {
            let mut buf = [0u8; 4096];
            loop {
                match err.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        *last_output.lock().unwrap() = Instant::now();
                        let mut t = tail.lock().unwrap();
                        t.push_str(&String::from_utf8_lossy(&buf[..n]));
                        if t.len() > STDERR_TAIL * 2 {
                            let mut cut = t.len() - STDERR_TAIL;
                            while !t.is_char_boundary(cut) {
                                cut += 1;
                            }
                            t.drain(..cut);
                        }
                    }
                }
            }
        })
    });

    let stdout = child.stdout.take().ok_or_else(|| anyhow!("{} stdout unavailable", def.name))?;
    // Read raw bytes per line (lossy UTF-8): a stray non-UTF-8 byte must not stop
    // the reader, or the child would block on a full pipe and the turn would hang.
    let mut reader = BufReader::new(stdout);
    let mut buf: Vec<u8> = Vec::with_capacity(8 * 1024);
    let mut parser = Parser::new(def.kind);
    parser.status = status;
    parser.set_status("thinking", "Thinking");
    let mut cancelled = false;
    let mut timed_out = false;
    let mut quiet_noted = false;
    let mut exited: Option<std::process::ExitStatus> = None;
    loop {
        tokio::select! {
            _ = cancel.cancelled() => {
                cancelled = true;
                break;
            }
            s = child.wait(), if exited.is_none() => match s {
                Ok(s) => exited = Some(s),
                Err(_) => break,
            },
            r = reader.read_until(b'\n', &mut buf) => match r {
                Ok(0) => {
                    if !buf.is_empty() {
                        parser.line(&String::from_utf8_lossy(&buf), sink);
                        buf.clear();
                    }
                    break;
                }
                Ok(_) => {
                    *last_output.lock().unwrap() = Instant::now();
                    quiet_noted = false;
                    let l = String::from_utf8_lossy(&buf).into_owned();
                    buf.clear();
                    parser.line(&l, sink);
                }
                Err(_) => break,
            },
            // Watchdog: note a tool that has gone quiet; stop an agent silent for too long.
            _ = tokio::time::sleep(WATCH_TICK), if exited.is_none() => {
                let quiet = last_output.lock().unwrap().elapsed();
                match watchdog(quiet, !parser.running.is_empty(), quiet_noted) {
                    Watch::Stop => {
                        timed_out = true;
                        break;
                    }
                    Watch::Note => {
                        quiet_noted = true;
                        let mins = quiet.as_secs() / 60;
                        let what = parser.running_names.last().cloned().unwrap_or_else(|| "A tool".into());
                        parser.set_status("running_tools", &format!("{what}: no output for {mins} min"));
                        reasoning_block(sink, &format!(
                            "Note: {what} has printed nothing for {mins} minutes. It may be a long step or it may be stuck; press Stop to end it. \
                             Labmoss stops the agent after {} minutes with no output at all.\n",
                            SILENCE_LIMIT.as_secs() / 60
                        ));
                    }
                    Watch::Wait => {}
                }
            }
            // The agent has exited but a background process it started (a training
            // run, a dev server) still holds the stdout pipe: drain what is buffered,
            // then finish the turn instead of waiting for that process.
            _ = tokio::time::sleep(Duration::from_millis(1500)), if exited.is_some() => {
                if !buf.is_empty() {
                    parser.line(&String::from_utf8_lossy(&buf), sink);
                    buf.clear();
                }
                break;
            }
        }
    }
    if cancelled || timed_out {
        if let Some(pid) = pid {
            let _ = tokio::task::spawn_blocking(move || proc::kill_tree(pid)).await;
        }
        let _ = child.start_kill();
    }

    let status = match exited {
        Some(s) => Some(s),
        None => match tokio::time::timeout(Duration::from_secs(if cancelled || timed_out { 5 } else { 30 }), child.wait()).await {
            Ok(Ok(s)) => Some(s),
            _ => {
                if let Some(pid) = pid {
                    let _ = tokio::task::spawn_blocking(move || proc::kill_tree(pid)).await;
                }
                let _ = child.start_kill();
                None
            }
        },
    };
    if let Some(t) = stderr_task {
        let _ = tokio::time::timeout(Duration::from_secs(2), t).await;
    }
    let stderr_tail = {
        let t = tail.lock().unwrap();
        let s = t.trim();
        let mut cut = s.len().saturating_sub(STDERR_TAIL);
        while !s.is_char_boundary(cut) {
            cut += 1;
        }
        clean_stderr(&s[cut..])
    };

    parser.finish(sink);

    if cancelled {
        parser.close_running_tools(sink, "error", "Stopped");
        text_block(sink, "Stopped.");
        return Ok(RunResult {
            session: parser.session,
            produced: true,
            cancelled: true,
            failed: false,
            fatal: false,
            error_summary: None,
            stderr: stderr_tail,
        });
    }
    if timed_out {
        let mins = SILENCE_LIMIT.as_secs() / 60;
        parser.close_running_tools(sink, "error", &format!("Stopped: no output for {mins} minutes"));
        let head = format!("{} printed nothing for {mins} minutes, so Labmoss stopped it.", def.name);
        let detail = if stderr_tail.is_empty() { String::new() } else { format!("\n\nLast messages from {}:\n{stderr_tail}", def.name) };
        sink.error(&format!(
            "{head} The last step may be stuck (for example a command waiting for input or a login). Send a message to continue, or run the step yourself in a terminal.{detail}"
        ));
        return Ok(RunResult {
            session: parser.session,
            produced: parser.produced,
            cancelled: false,
            failed: true,
            fatal: !parser.produced,
            error_summary: Some(head),
            stderr: stderr_tail,
        });
    }

    let exit_ok = status.map(|s| s.success()).unwrap_or(false);
    let code = status.and_then(|s| s.code());
    parser.close_running_tools(sink, if exit_ok { "done" } else { "error" }, "");
    let mut failed = parser.failed || !exit_ok;
    let mut fatal = false;
    let mut summary = None;

    if !exit_ok && !parser.reported_error {
        let detail = if !stderr_tail.is_empty() {
            stderr_tail.clone()
        } else if let Some(e) = &parser.last_error {
            e.clone()
        } else if !parser.noise.is_empty() {
            parser.noise.iter().cloned().collect::<Vec<_>>().join("\n")
        } else {
            String::new()
        };
        let head = match code {
            Some(c) => format!("{} exited with code {c}.", def.name),
            None => format!("{} stopped unexpectedly.", def.name),
        };
        let hint = failure_hint(def, &detail);
        let msg = if detail.is_empty() { format!("{head}{hint}") } else { format!("{head}{hint}\n\n{detail}") };
        if !parser.produced {
            fatal = true;
            summary = Some(head.clone());
        }
        sink.error(&msg);
        failed = true;
    } else if exit_ok && !parser.produced && !parser.reported_error {
        let detail = if let Some(e) = &parser.last_error {
            e.clone()
        } else if !parser.noise.is_empty() {
            parser.noise.iter().cloned().collect::<Vec<_>>().join("\n")
        } else {
            stderr_tail.clone()
        };
        if !detail.is_empty() {
            sink.error(&format!("{} returned no response.\n\n{detail}", def.name));
            failed = true;
        } else {
            text_block(sink, &format!("({} finished without a reply.)", def.name));
        }
    }
    Ok(RunResult { session: parser.session, produced: parser.produced, cancelled: false, failed, fatal, error_summary: summary, stderr: stderr_tail })
}

#[derive(Debug, PartialEq)]
enum Watch {
    Wait,
    /// A tool has been quiet long enough to tell the user (once per quiet stretch).
    Note,
    /// Silent past the limit: stop the agent.
    Stop,
}

fn watchdog(quiet: Duration, tool_running: bool, noted: bool) -> Watch {
    if quiet >= SILENCE_LIMIT {
        Watch::Stop
    } else if tool_running && !noted && quiet >= QUIET_NOTE_AFTER {
        Watch::Note
    } else {
        Watch::Wait
    }
}

/// Drop well-known harmless noise (extension bridges, update banners) from stderr.
fn clean_stderr(s: &str) -> String {
    s.lines()
        .filter(|l| {
            let t = l.trim();
            !t.is_empty() && !t.contains("MCP bridge]") && !t.starts_with("(node:") && !t.contains("--trace-warnings")
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn failure_hint(def: &AgentDef, detail: &str) -> String {
    let d = detail.to_ascii_lowercase();
    if d.contains("login") || d.contains("log in") || d.contains("auth") || d.contains("api key") || d.contains("401") {
        return format!(
            " It looks like {} is not signed in. Use Open in terminal (Settings → Local agents) to sign in once, then retry.",
            def.name
        );
    }
    if d.contains("model") && (d.contains("not found") || d.contains("unknown") || d.contains("invalid") || d.contains("not supported")) {
        return " Check the model name in the chat or in Settings → Local agents.".into();
    }
    if def.kind == Kind::Pi && needs_git_bash(&d) {
        return format!(" {GIT_BASH_HINT}");
    }
    String::new()
}

const GIT_BASH_HINT: &str =
    "Pi needs a bash shell on Windows: install Git for Windows (https://git-scm.com/download/win), then restart Labmoss.";

/// Pi's error when it finds no bash to run commands with (it ships none on Windows).
fn needs_git_bash(text: &str) -> bool {
    let t = text.to_ascii_lowercase();
    t.contains("no bash shell found") || t.contains("bash: not found") || t.contains("'bash' is not recognized")
}

// ---------------------------------------------------------------------------
// Event stream parsing
// ---------------------------------------------------------------------------

fn text_block(sink: &mut TurnSink, s: &str) {
    if s.trim().is_empty() {
        return;
    }
    if let Some(Part::Text { text }) = sink.msg.parts.last() {
        if !text.is_empty() && !text.ends_with('\n') {
            sink.text_delta("\n\n");
        }
    }
    sink.text_delta(s);
}

fn reasoning_block(sink: &mut TurnSink, s: &str) {
    if s.trim().is_empty() {
        return;
    }
    if let Some(Part::Reasoning { text }) = sink.msg.parts.last() {
        if !text.is_empty() && !text.ends_with('\n') {
            sink.reasoning_delta("\n\n");
        }
    }
    sink.reasoning_delta(s);
}

fn str_of<'a>(v: &'a Value, k: &str) -> Option<&'a str> {
    v.get(k).and_then(|x| x.as_str())
}

fn json_input(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => "{}".into(),
        Some(Value::String(s)) => s.clone(),
        Some(x) => serde_json::to_string_pretty(x).unwrap_or_default(),
    }
}

/// Text from MCP/Anthropic-style content: string, or array of {type:"text",text}.
fn content_text(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Array(a) => a
            .iter()
            .filter_map(|b| match b {
                Value::String(s) => Some(s.clone()),
                Value::Object(_) => match str_of(b, "type") {
                    Some("text") => str_of(b, "text").map(String::from),
                    Some("image") => Some("[image]".into()),
                    _ => str_of(b, "text").map(String::from),
                },
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("\n"),
        Value::Object(_) => {
            if let Some(c) = v.get("content") {
                let t = content_text(c);
                if !t.is_empty() {
                    return t;
                }
            }
            serde_json::to_string_pretty(v).unwrap_or_default()
        }
        x => x.to_string(),
    }
}

struct Parser {
    kind: Kind,
    session: Option<String>,
    produced: bool,
    reported_error: bool,
    failed: bool,
    last_error: Option<String>,
    noise: VecDeque<String>,
    /// Tool ids started but not yet finished (closed on exit).
    running: Vec<String>,
    /// Names of the running tools, in start order (for status lines).
    running_names: Vec<String>,
    /// Claude: final result text, shown if no assistant text arrived.
    result_text: Option<String>,
    saw_text: bool,
    /// Pi: an error it may still retry. Reported only if nothing good follows.
    pending_error: Option<String>,
    /// When live tool output was last sent.
    last_partial: Option<Instant>,
    /// Chat status updates (None for sub-agents, which have no chat status of their own).
    status: Option<StatusFn>,
    last_status: String,
    /// The Git for Windows hint was shown.
    git_hint: bool,
}

impl Parser {
    fn new(kind: Kind) -> Self {
        Self {
            kind,
            session: None,
            produced: false,
            reported_error: false,
            failed: false,
            last_error: None,
            noise: VecDeque::new(),
            running: vec![],
            running_names: vec![],
            result_text: None,
            saw_text: false,
            pending_error: None,
            last_partial: None,
            status: None,
            last_status: String::new(),
            git_hint: false,
        }
    }

    /// Set the chat status, skipping repeats.
    fn set_status(&mut self, state: &str, message: &str) {
        let key = format!("{state}\u{0}{message}");
        if key == self.last_status {
            return;
        }
        if let Some(f) = &self.status {
            f(state, message);
        }
        self.last_status = key;
    }

    /// Pi: an error it may still retry. Held until a later answer, a retry result or the end.
    fn hold_error(&mut self, msg: String) {
        self.failed = true;
        self.pending_error = Some(msg);
    }

    /// Pi: a retry worked, so the held error is dropped.
    fn recovered(&mut self) {
        if self.pending_error.take().is_some() && !self.reported_error {
            self.failed = false;
        }
    }

    /// Pi: retrying failed; the error to report.
    fn retries_failed(&mut self, final_error: Option<&str>) -> String {
        let held = self.pending_error.take();
        final_error.map(String::from).or(held).unwrap_or_else(|| "Pi gave up after retrying.".into())
    }

    /// A note for the user that does not count as the agent's output.
    fn note(&mut self, sink: &mut TurnSink, s: &str) {
        reasoning_block(sink, &format!("{}\n", s.trim_end()));
    }

    fn line(&mut self, raw: &str, sink: &mut TurnSink) {
        let l = raw.trim();
        if l.is_empty() {
            return;
        }
        let v: Value = match serde_json::from_str(l) {
            Ok(v @ Value::Object(_)) => v,
            _ => {
                if self.noise.len() >= NOISE_LINES {
                    self.noise.pop_front();
                }
                self.noise.push_back(l.chars().take(500).collect());
                return;
            }
        };
        match self.kind {
            Kind::Claude => self.claude(&v, sink),
            Kind::Codex => self.codex(&v, sink),
            Kind::Pi => self.pi(&v, sink),
            Kind::OpenCode => self.opencode(&v, sink),
        }
    }

    fn text(&mut self, sink: &mut TurnSink, s: &str) {
        if !s.trim().is_empty() {
            self.produced = true;
            self.saw_text = true;
            self.writing();
            text_block(sink, s);
        }
    }

    /// Status while the agent writes its answer.
    fn writing(&mut self) {
        if self.running.is_empty() {
            self.set_status("thinking", "Writing");
        }
    }

    fn reasoning(&mut self, sink: &mut TurnSink, s: &str) {
        if !s.trim().is_empty() {
            self.produced = true;
            reasoning_block(sink, s);
        }
    }

    fn tool_start(&mut self, sink: &mut TurnSink, id: &str, name: &str, input: &str) {
        self.produced = true;
        if !self.running.iter().any(|r| r == id) {
            self.running.push(id.to_string());
            self.running_names.push(name.to_string());
            self.set_status("running_tools", &format!("Running {name}"));
        }
        sink.tool_start(id, name, input);
    }

    /// Live output of a running tool, at most every PARTIAL_EVERY.
    fn tool_partial(&mut self, sink: &mut TurnSink, id: &str, output: &str) {
        if !self.running.iter().any(|r| r == id) || output.is_empty() {
            return;
        }
        if self.last_partial.is_some_and(|t| t.elapsed() < PARTIAL_EVERY) {
            return;
        }
        self.last_partial = Some(Instant::now());
        sink.tool_update(id, "running", Some(output));
    }

    fn tool_end(&mut self, sink: &mut TurnSink, id: &str, status: &str, output: Option<&str>) {
        self.produced = true;
        sink.tool_update(id, status, output);
        self.forget_running(id);
    }

    /// A tool finished: drop it from the running list and update the status.
    fn forget_running(&mut self, id: &str) {
        if let Some(i) = self.running.iter().position(|r| r == id) {
            self.running.remove(i);
            if i < self.running_names.len() {
                self.running_names.remove(i);
            }
        }
        match self.running_names.last().cloned() {
            Some(name) => self.set_status("running_tools", &format!("Running {name}")),
            None => self.set_status("thinking", "Thinking"),
        }
    }

    fn error(&mut self, sink: &mut TurnSink, msg: &str) {
        let m = if msg.trim().is_empty() { "The agent reported an error." } else { msg.trim() };
        self.reported_error = true;
        self.failed = true;
        sink.error(m);
    }

    fn close_running_tools(&mut self, sink: &mut TurnSink, status: &str, note: &str) {
        self.running_names.clear();
        for id in std::mem::take(&mut self.running) {
            sink.tool_update(&id, status, if note.is_empty() { None } else { Some(note) });
        }
    }

    fn finish(&mut self, sink: &mut TurnSink) {
        // An error Pi was still retrying when it stopped is real after all.
        if let Some(e) = self.pending_error.take() {
            self.error(sink, &e);
        }
        if !self.saw_text {
            if let Some(t) = self.result_text.take() {
                self.text(sink, &t);
            }
        }
    }

    // ----- Claude Code: --output-format stream-json --verbose -----
    fn claude(&mut self, v: &Value, sink: &mut TurnSink) {
        if let Some(sid) = str_of(v, "session_id").filter(|s| !s.is_empty()) {
            self.session = Some(sid.to_string());
        }
        match str_of(v, "type").unwrap_or("") {
            "assistant" => {
                let Some(blocks) = v.pointer("/message/content").and_then(|c| c.as_array()) else { return };
                for b in blocks {
                    match str_of(b, "type").unwrap_or("") {
                        "text" => self.text(sink, str_of(b, "text").unwrap_or("")),
                        "thinking" => self.reasoning(sink, str_of(b, "thinking").unwrap_or("")),
                        "tool_use" | "server_tool_use" | "mcp_tool_use" => {
                            let id = str_of(b, "id").unwrap_or("tool");
                            let name = str_of(b, "name").unwrap_or("tool");
                            self.tool_start(sink, id, name, &json_input(b.get("input")));
                        }
                        _ => {}
                    }
                }
            }
            "user" => {
                let Some(blocks) = v.pointer("/message/content").and_then(|c| c.as_array()) else { return };
                for b in blocks {
                    if str_of(b, "type") == Some("tool_result") {
                        let id = str_of(b, "tool_use_id").unwrap_or("tool");
                        let err = b.get("is_error").and_then(|x| x.as_bool()).unwrap_or(false);
                        let out = content_text(b.get("content").unwrap_or(&Value::Null));
                        self.tool_end(sink, id, if err { "error" } else { "done" }, Some(&out));
                    }
                }
            }
            "result" => {
                let is_err = v.get("is_error").and_then(|x| x.as_bool()).unwrap_or(false)
                    || str_of(v, "subtype").map(|s| s.starts_with("error")).unwrap_or(false);
                let result = str_of(v, "result").unwrap_or("").to_string();
                if is_err {
                    let msg = if !result.is_empty() {
                        result
                    } else if let Some(errs) = v.get("errors").and_then(|e| e.as_array()) {
                        errs.iter().map(|e| e.as_str().map(String::from).unwrap_or_else(|| e.to_string())).collect::<Vec<_>>().join("\n")
                    } else {
                        format!("Claude Code ended with {}", str_of(v, "subtype").unwrap_or("an error"))
                    };
                    self.error(sink, &msg);
                } else if !result.is_empty() {
                    self.result_text = Some(result);
                }
            }
            _ => {}
        }
    }

    // ----- Codex: exec --json -----
    fn codex(&mut self, v: &Value, sink: &mut TurnSink) {
        let ty = str_of(v, "type").unwrap_or("");
        match ty {
            "thread.started" => {
                if let Some(t) = str_of(v, "thread_id") {
                    self.session = Some(t.to_string());
                }
            }
            "turn.failed" => {
                let msg = v
                    .pointer("/error/message")
                    .and_then(|m| m.as_str())
                    .map(String::from)
                    .or_else(|| self.last_error.clone())
                    .unwrap_or_else(|| "Codex turn failed.".into());
                self.error(sink, &msg);
            }
            "error" => {
                if let Some(m) = str_of(v, "message") {
                    self.last_error = Some(m.to_string());
                }
            }
            "item.started" | "item.updated" | "item.completed" => {
                if let Some(item) = v.get("item") {
                    self.codex_item(ty, item, sink);
                }
            }
            _ => {}
        }
    }

    fn codex_item(&mut self, ev: &str, item: &Value, sink: &mut TurnSink) {
        let done = ev == "item.completed";
        let id = str_of(item, "id").unwrap_or("item").to_string();
        let status = str_of(item, "status").unwrap_or("");
        let end_status = |ok: bool| -> &'static str {
            match status {
                "declined" => "denied",
                "failed" => "error",
                _ if ok => "done",
                _ => "error",
            }
        };
        match str_of(item, "type").or_else(|| str_of(item, "item_type")).unwrap_or("") {
            "agent_message" | "assistant_message" if done => self.text(sink, str_of(item, "text").unwrap_or("")),
            "reasoning" if done => self.reasoning(sink, str_of(item, "text").unwrap_or("")),
            "command_execution" => {
                let input = json!({ "command": item.get("command").cloned().unwrap_or(Value::Null) }).to_string();
                self.tool_start(sink, &id, "shell", &input);
                if done {
                    let mut out = str_of(item, "aggregated_output").unwrap_or("").to_string();
                    let code = item.get("exit_code").and_then(|c| c.as_i64());
                    if let Some(c) = code.filter(|c| *c != 0) {
                        out.push_str(&format!("\n[exit code {c}]"));
                    }
                    let st = end_status(code.map(|c| c == 0).unwrap_or(status != "failed"));
                    self.tool_end(sink, &id, st, Some(out.trim_start()));
                }
            }
            "file_change" => {
                let changes = item.get("changes").cloned().unwrap_or(Value::Null);
                self.tool_start(sink, &id, "edit", &json_input(Some(&json!({ "changes": changes }))));
                if done {
                    let summary = changes
                        .as_array()
                        .map(|a| {
                            a.iter()
                                .map(|c| format!("{} {}", str_of(c, "kind").unwrap_or("update"), str_of(c, "path").unwrap_or("?")))
                                .collect::<Vec<_>>()
                                .join("\n")
                        })
                        .unwrap_or_default();
                    self.tool_end(sink, &id, end_status(true), Some(&summary));
                }
            }
            "mcp_tool_call" => {
                let name = match (str_of(item, "server"), str_of(item, "tool")) {
                    (Some(s), Some(t)) => format!("{s}.{t}"),
                    (_, Some(t)) => t.to_string(),
                    _ => "mcp".into(),
                };
                self.tool_start(sink, &id, &name, &json_input(item.get("arguments")));
                if done {
                    let err = item.pointer("/error/message").and_then(|m| m.as_str());
                    match err {
                        Some(e) => self.tool_end(sink, &id, "error", Some(e)),
                        None => {
                            let out = item.get("result").map(content_text).unwrap_or_default();
                            self.tool_end(sink, &id, end_status(true), Some(&out));
                        }
                    }
                }
            }
            "web_search" => {
                let input = json!({ "query": item.get("query").cloned().unwrap_or(Value::Null) }).to_string();
                self.tool_start(sink, &id, "web_search", &input);
                if done {
                    self.tool_end(sink, &id, end_status(true), None);
                }
            }
            "todo_list" => {
                let list = item
                    .get("items")
                    .and_then(|i| i.as_array())
                    .map(|a| {
                        a.iter()
                            .map(|t| {
                                let c = t.get("completed").and_then(|x| x.as_bool()).unwrap_or(false);
                                format!("[{}] {}", if c { "x" } else { " " }, str_of(t, "text").unwrap_or(""))
                            })
                            .collect::<Vec<_>>()
                            .join("\n")
                    })
                    .unwrap_or_default();
                self.tool_start(sink, &id, "todo", "{}");
                sink.tool_update(&id, if done { "done" } else { "running" }, Some(&list));
                if done {
                    self.forget_running(&id);
                }
            }
            "error" if done => {
                if let Some(m) = str_of(item, "message") {
                    self.reasoning(sink, &format!("Warning: {m}"));
                }
            }
            _ => {}
        }
    }

    // ----- Pi: -p --mode json -----
    fn pi(&mut self, v: &Value, sink: &mut TurnSink) {
        match str_of(v, "type").unwrap_or("") {
            "session" => {
                if let Some(id) = str_of(v, "id") {
                    self.session = Some(id.to_string());
                }
            }
            "message_update" => {
                let Some(ev) = v.get("assistantMessageEvent") else { return };
                let delta = str_of(ev, "delta").unwrap_or("");
                match str_of(ev, "type").unwrap_or("") {
                    "text_start" => {
                        if let Some(Part::Text { text }) = sink.msg.parts.last() {
                            if !text.is_empty() && !text.ends_with('\n') {
                                sink.text_delta("\n\n");
                            }
                        }
                    }
                    "text_delta" if !delta.is_empty() => {
                        self.produced = true;
                        self.saw_text = true;
                        self.writing();
                        sink.text_delta(delta);
                    }
                    "thinking_delta" if !delta.is_empty() => {
                        self.produced = true;
                        sink.reasoning_delta(delta);
                    }
                    "error" => {
                        if let Some(m) = ev.pointer("/error/errorMessage").and_then(|m| m.as_str()) {
                            self.last_error = Some(m.to_string());
                        }
                    }
                    _ => {}
                }
            }
            "tool_execution_start" => {
                let id = str_of(v, "toolCallId").unwrap_or("tool").to_string();
                let name = str_of(v, "toolName").unwrap_or("tool").to_string();
                self.tool_start(sink, &id, &name, &json_input(v.get("args")));
            }
            "tool_execution_update" => {
                let id = str_of(v, "toolCallId").unwrap_or("tool").to_string();
                let out = v.get("partialResult").map(content_text).unwrap_or_default();
                self.tool_partial(sink, &id, &out);
            }
            "tool_execution_end" => {
                let id = str_of(v, "toolCallId").unwrap_or("tool").to_string();
                let err = v.get("isError").and_then(|x| x.as_bool()).unwrap_or(false);
                let out = v.get("result").map(content_text).unwrap_or_default();
                self.tool_end(sink, &id, if err { "error" } else { "done" }, Some(&out));
                if err && !self.git_hint && needs_git_bash(&out) {
                    self.git_hint = true;
                    self.note(sink, &format!("Note: {GIT_BASH_HINT}"));
                }
            }
            "message_end" => {
                let Some(m) = v.get("message") else { return };
                if str_of(m, "role") != Some("assistant") {
                    return;
                }
                match str_of(m, "stopReason") {
                    Some("error") => {
                        let msg = str_of(m, "errorMessage")
                            .map(String::from)
                            .or_else(|| self.last_error.clone())
                            .unwrap_or_else(|| "Pi reported an error.".into());
                        self.hold_error(msg);
                    }
                    Some("aborted") => {}
                    other => {
                        // A good answer after an error: Pi recovered.
                        self.recovered();
                        if other == Some("length") {
                            self.reasoning(sink, "Note: the response hit the model's output limit.");
                        }
                    }
                }
            }
            "auto_retry_start" => {
                let attempt = v.get("attempt").and_then(|x| x.as_u64()).unwrap_or(1);
                let max = v.get("maxAttempts").and_then(|x| x.as_u64()).unwrap_or(attempt);
                let secs = v.get("delayMs").and_then(|x| x.as_u64()).unwrap_or(0).div_ceil(1000);
                let why = str_of(v, "errorMessage").unwrap_or("an error");
                self.set_status("thinking", &format!("Retrying ({attempt}/{max})"));
                self.note(sink, &format!("Retrying in {secs} s (attempt {attempt} of {max}) after: {}", why.lines().next().unwrap_or(why)));
            }
            "auto_retry_end" => {
                if v.get("success").and_then(|x| x.as_bool()).unwrap_or(false) {
                    self.recovered();
                } else {
                    let e = self.retries_failed(str_of(v, "finalError"));
                    self.error(sink, &e);
                }
            }
            "compaction_start" => {
                self.set_status("thinking", "Compacting context");
                self.note(sink, "Pi is compacting the conversation to fit the model's context…");
            }
            "compaction_end" => {
                if let Some(e) = str_of(v, "errorMessage") {
                    self.note(sink, &format!("Warning: {e}"));
                }
                self.set_status("thinking", "Thinking");
            }
            _ => {}
        }
    }

    // ----- OpenCode: run --format json -----
    fn opencode(&mut self, v: &Value, sink: &mut TurnSink) {
        if let Some(sid) = str_of(v, "sessionID").filter(|s| !s.is_empty()) {
            self.session = Some(sid.to_string());
        }
        let part = v.get("part").unwrap_or(&Value::Null);
        match str_of(v, "type").unwrap_or("") {
            "text" => self.text(sink, str_of(part, "text").unwrap_or("")),
            "reasoning" => self.reasoning(sink, str_of(part, "text").unwrap_or("")),
            "tool_use" => {
                let id = str_of(part, "callID").or_else(|| str_of(part, "id")).unwrap_or("tool").to_string();
                let name = str_of(part, "tool").unwrap_or("tool").to_string();
                let state = part.get("state").unwrap_or(&Value::Null);
                self.tool_start(sink, &id, &name, &json_input(state.get("input")));
                match str_of(state, "status").unwrap_or("") {
                    "error" => {
                        let e = str_of(state, "error").unwrap_or("Tool failed").to_string();
                        self.tool_end(sink, &id, "error", Some(&e));
                    }
                    "completed" => {
                        let out = match state.get("output") {
                            Some(Value::String(s)) => s.clone(),
                            Some(o) => content_text(o),
                            None => str_of(state, "title").unwrap_or("").to_string(),
                        };
                        self.tool_end(sink, &id, "done", Some(&out));
                    }
                    _ => {}
                }
            }
            "error" => {
                let e = v.get("error").unwrap_or(&Value::Null);
                let msg = e
                    .pointer("/data/message")
                    .and_then(|m| m.as_str())
                    .map(String::from)
                    .or_else(|| str_of(e, "message").map(String::from))
                    .or_else(|| str_of(e, "name").map(String::from))
                    .or_else(|| e.as_str().map(String::from))
                    .unwrap_or_else(|| "OpenCode reported an error.".into());
                self.error(sink, &msg);
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn split_args_handles_quotes_and_paths() {
        assert_eq!(
            split_args(r#"--a 1 --path "C:\Program Files\x" 'b c' --q="x y" "say \"hi\"""#).unwrap(),
            vec!["--a", "1", "--path", r"C:\Program Files\x", "b c", "--q=x y", r#"say "hi""#]
        );
        assert!(split_args("\"open").is_err());
        assert!(split_args("   ").unwrap().is_empty());
        assert_eq!(split_args("''").unwrap(), vec![""]);
    }

    #[test]
    fn sign_in_hint() {
        assert!(with_sign_in_hint("Not logged in · Please run /login".into(), "Claude Code").contains("Claude Code could not sign in"));
        assert_eq!(with_sign_in_hint("model not found".into(), "Pi"), "model not found");
    }

    #[test]
    fn version_extraction() {
        assert_eq!(extract_version("codex-cli 0.153.4").as_deref(), Some("0.153.4"));
        assert_eq!(extract_version("2.1.245 (Claude Code)").as_deref(), Some("2.1.245"));
        assert_eq!(extract_version("1.18.23").as_deref(), Some("1.18.23"));
    }

    #[test]
    fn env_names() {
        assert!(valid_env_name("ANTHROPIC_API_KEY"));
        assert!(valid_env_name("_x1"));
        assert!(!valid_env_name("1ABC"));
        assert!(!valid_env_name("A-B"));
    }

    #[test]
    fn perm_modes() {
        assert_eq!(norm_perm("default"), Some("ask"));
        assert_eq!(norm_perm("auto"), Some("auto"));
        assert_eq!(norm_perm("plan"), Some("plan"));
        assert_eq!(norm_perm("full"), Some("full"));
        assert_eq!(norm_perm("bypassPermissions"), None);
        assert_eq!(norm_perm("yolo"), Some("full"));
        assert_eq!(norm_perm("weird"), None);
    }

    fn project(run: &str) -> Project {
        serde_json::from_value(json!({
            "id": "p", "name": "P", "path": "C:\\proj", "runCommand": run, "defaultBackend": "local", "createdAt": 0
        }))
        .unwrap()
    }

    fn plan_for(id: &str, perm: &'static str, effort: Option<&str>, extra: &[&str], once: Option<Once>, model: Option<&str>) -> Plan {
        let p = project("python train.py");
        let i = Inputs {
            def: agent_def(id).unwrap(),
            project: &p,
            playbook: "PB",
            model: model.map(String::from),
            perm,
            session: None,
            text: "hello".into(),
            extra: extra.iter().map(|s| s.to_string()).collect(),
            provider: None,
            once,
            effort,
        };
        build_plan(&i).unwrap()
    }

    fn flag<'a>(args: &'a [String], f: &str) -> Option<&'a str> {
        args.iter().position(|a| a == f).and_then(|i| args.get(i + 1)).map(String::as_str)
    }

    #[test]
    fn pi_tools_follow_the_mode() {
        assert_eq!(flag(&plan_for("pi", "plan", None, &[], None, None).args, "--tools"), Some("read,grep,find,ls"));
        assert_eq!(flag(&plan_for("pi", "ask", None, &[], None, None).args, "--tools"), Some("read,grep,find,ls,edit,write"));
        assert_eq!(flag(&plan_for("pi", "auto", None, &[], None, None).args, "--tools"), Some("read,grep,find,ls,edit,write"));
        assert_eq!(flag(&plan_for("pi", "full", None, &[], None, None).args, "--tools"), None);
        // The user's own --tools wins.
        let a = plan_for("pi", "ask", None, &["--tools", "read"], None, None).args;
        assert_eq!(a.iter().filter(|x| *x == "--tools").count(), 1);
        assert_eq!(flag(&a, "--tools"), Some("read"));
        // Sub-agents: Run keeps the edit tools.
        let run = Once { access: Access::Run, web: false };
        assert_eq!(flag(&plan_for("pi", "auto", None, &[], Some(run), None).args, "--tools"), Some("read,grep,find,ls,bash,edit,write"));
        let read = Once { access: Access::Read, web: false };
        assert_eq!(flag(&plan_for("pi", "plan", None, &[], Some(read), None).args, "--tools"), Some("read,grep,find,ls"));
    }

    #[test]
    fn pi_thinking_from_effort() {
        assert_eq!(flag(&plan_for("pi", "ask", Some("low"), &[], None, None).args, "--thinking"), Some("low"));
        assert_eq!(flag(&plan_for("pi", "ask", Some("ultra"), &[], None, None).args, "--thinking"), Some("max"));
        assert_eq!(flag(&plan_for("pi", "ask", None, &[], None, None).args, "--thinking"), None);
        let a = plan_for("pi", "ask", Some("high"), &["--thinking", "off"], None, None).args;
        assert_eq!(flag(&a, "--thinking"), Some("off"));
        assert_eq!(flag(&plan_for("pi", "ask", Some("high"), &[], None, Some("openai/gpt-5:low")).args, "--thinking"), None);
        assert!(!model_has_thinking(Some("ollama/llama3:8b")));
    }

    #[test]
    fn pi_long_prompt_goes_to_stdin() {
        let p = project("");
        let mut i = Inputs {
            def: agent_def("pi").unwrap(),
            project: &p,
            playbook: "PB",
            model: None,
            perm: "ask",
            session: None,
            text: "-x".repeat(MAX_CMDLINE),
            extra: vec![],
            provider: None,
            once: None,
            effort: None,
        };
        let plan = build_plan(&i).unwrap();
        assert_eq!(plan.stdin.as_deref().map(str::len), Some(MAX_CMDLINE * 2));
        assert!(!plan.args.iter().any(|a| a.contains("-x-x")));
        i.text = "-short".into();
        let plan = build_plan(&i).unwrap();
        assert!(plan.stdin.is_none());
        assert_eq!(plan.args.last().map(String::as_str), Some(" -short"));
    }

    #[test]
    fn codex_modes_and_effort() {
        let ask = plan_for("codex", "ask", Some("ultra"), &[], None, None).args;
        assert!(ask.contains(&"approval_policy=\"on-request\"".to_string()));
        assert!(ask.contains(&"model_reasoning_effort=\"xhigh\"".to_string()));
        assert_eq!(flag(&ask, "-s"), Some("workspace-write"));
        let auto = plan_for("codex", "auto", Some("low"), &[], None, None).args;
        assert!(auto.contains(&"approval_policy=\"never\"".to_string()));
        assert!(auto.contains(&"model_reasoning_effort=\"low\"".to_string()));
        let full = plan_for("codex", "full", None, &["-c", "model_reasoning_effort=\"high\""], None, None).args;
        assert!(!full.iter().any(|a| a.starts_with("approval_policy")));
        assert_eq!(full.iter().filter(|a| a.contains("model_reasoning_effort")).count(), 1);
    }

    #[test]
    fn claude_effort_flag() {
        assert_eq!(flag(&plan_for("claude", "ask", Some("ultra"), &[], None, None).args, "--effort"), Some("max"));
        assert_eq!(flag(&plan_for("claude", "ask", Some("xhigh"), &[], None, None).args, "--effort"), Some("xhigh"));
        assert_eq!(flag(&plan_for("claude", "ask", Some("high"), &["--effort=low"], None, None).args, "--effort"), None);
    }

    #[test]
    fn opencode_chat_permissions() {
        let cfg = |perm: &'static str| -> Value {
            let plan = plan_for("opencode", perm, None, &[], None, None);
            plan.env.iter().find(|(k, _)| k == "OPENCODE_CONFIG_CONTENT").map(|(_, v)| serde_json::from_str(v).unwrap()).unwrap_or(Value::Null)
        };
        assert_eq!(cfg("ask")["permission"]["bash"], "deny");
        assert_eq!(cfg("ask")["permission"]["edit"], "allow");
        let auto = cfg("auto");
        assert_eq!(auto["permission"]["bash"]["*"], "deny");
        assert_eq!(auto["permission"]["bash"]["python train.py"], "allow");
        assert_eq!(auto["permission"]["bash"]["python train.py *"], "allow");
        assert!(auto["permission"]["bash"]["python train.py*"].is_null());
        assert!(auto["permission"]["bash"]["git status*"].is_null());
        assert!(!claude_auto_tools("python train.py").contains("git"));
        assert_eq!(auto["permission"]["bash"]["ls *"], "allow");
        assert_eq!(cfg("plan")["permission"]["edit"], "deny");
        assert_eq!(cfg("full"), Value::Null);
        assert!(opencode_permission("auto", "python a.py && rm x").unwrap()["permission"].is_null());
        assert_eq!(opencode_permission("auto", "python a.py && rm x").unwrap()["bash"].as_object().unwrap().len(), 7);
    }

    #[test]
    fn pi_session_lookup() {
        assert_eq!(pi_session_folder(r"D:\CodeBackground\HRM"), "--D--CodeBackground-HRM--");
        assert_eq!(pi_session_folder(r"D:\CodeBackground\HRM\"), "--D--CodeBackground-HRM--");
        let root = std::env::temp_dir().join(format!("lf-pi-test-{}", uuid::Uuid::new_v4()));
        let env = vec![("PI_CODING_AGENT_DIR".to_string(), root.to_string_lossy().into_owned())];
        let cwd = r"D:\Some\Proj";
        assert_eq!(pi_session_found(cwd, "abc", &env, &[]), Some(false));
        let dir = root.join("sessions").join(pi_session_folder(cwd));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("2026-01-01T00-00-00-000Z_abc.jsonl"), "{}").unwrap();
        assert_eq!(pi_session_found(cwd, "abc", &env, &[]), Some(true));
        assert_eq!(pi_session_found(cwd, "abd", &env, &[]), Some(false));
        assert_eq!(pi_session_found(cwd, "abd", &env, &["--session-dir".into(), "x".into()]), None);
        std::fs::write(root.join("settings.json"), r#"{"sessionDir":"E:\\s"}"#).unwrap();
        assert_eq!(pi_session_found(cwd, "abd", &env, &[]), None);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn watchdog_notes_then_stops() {
        let m = |s: u64| Duration::from_secs(s * 60);
        assert_eq!(watchdog(m(1), true, false), Watch::Wait);
        assert_eq!(watchdog(m(6), true, false), Watch::Note);
        assert_eq!(watchdog(m(6), true, true), Watch::Wait);
        assert_eq!(watchdog(m(6), false, false), Watch::Wait);
        assert_eq!(watchdog(m(31), false, true), Watch::Stop);
    }

    #[test]
    fn pi_retried_errors_are_held() {
        let mut p = Parser::new(Kind::Pi);
        p.hold_error("overloaded".into());
        assert!(p.failed);
        p.recovered();
        assert!(!p.failed && p.pending_error.is_none());
        p.hold_error("overloaded".into());
        assert_eq!(p.retries_failed(None), "overloaded");
        p.hold_error("overloaded".into());
        assert_eq!(p.retries_failed(Some("rate limit")), "rate limit");
        assert!(p.pending_error.is_none());
    }

    #[test]
    fn task_answer_after_error_wins() {
        let err = Part::Error { text: "boom".into() };
        let txt = |t: &str| Part::Text { text: t.into() };
        assert_eq!(task_result(&[err.clone(), txt("done")], "Pi"), Ok("done".into()));
        assert_eq!(task_result(&[txt("early"), err.clone()], "Pi"), Err("boom".into()));
        assert!(task_result(&[], "Pi").unwrap_err().contains("without an answer"));
    }

    #[test]
    fn git_bash_hint() {
        assert!(needs_git_bash("Error: No bash shell found. Options:\n..."));
        assert!(!needs_git_bash("bash exited with code 1"));
        let pi = agent_def("pi").unwrap();
        assert!(failure_hint(pi, "No bash shell found").contains("Git for Windows"));
        assert!(pi_hint("ask", &[]).contains("no shell"));
        assert!(pi_hint("full", &[]).contains("timeout"));
        assert!(pi_hint("ask", &["--tools".into(), "bash".into()]).is_empty());
    }
}
