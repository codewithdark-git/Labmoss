//! OpenAI-compatible LLM providers: CRUD, model listing, streaming chat with tools.
use std::time::Duration;

use anyhow::{anyhow, bail, Context};
use futures_util::StreamExt;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::State;
use tokio_util::sync::CancellationToken;

use crate::commands::CmdResult;
use crate::db;
use crate::state::SharedState;

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Provider {
    pub id: String, pub name: String, pub preset: String, pub base_url: String,
    pub default_model: Option<String>, pub models: Vec<String>, pub has_key: bool, pub enabled: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderInput {
    pub id: Option<String>, pub name: String, pub preset: String, pub base_url: String,
    pub api_key: Option<String>, pub default_model: Option<String>, pub enabled: Option<bool>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderTest { pub ok: bool, pub models: Vec<String>, pub error: Option<String> }

fn key_name(id: &str) -> String {
    format!("provider.{id}")
}

/// Raw DB row (before secret lookup).
struct Row {
    id: String,
    name: String,
    preset: String,
    base_url: String,
    default_model: Option<String>,
    models_json: Option<String>,
    enabled: bool,
    created_at: i64,
}

const COLS: &str = "id,name,preset,base_url,default_model,models_json,enabled,created_at";

fn map_row(r: &rusqlite::Row) -> rusqlite::Result<Row> {
    Ok(Row {
        id: r.get(0)?,
        name: r.get(1)?,
        preset: r.get(2)?,
        base_url: r.get(3)?,
        default_model: r.get(4)?,
        models_json: r.get(5)?,
        enabled: r.get::<_, Option<i64>>(6)?.unwrap_or(1) != 0,
        created_at: r.get::<_, Option<i64>>(7)?.unwrap_or(0),
    })
}

fn to_provider(r: Row) -> Provider {
    let models: Vec<String> = r
        .models_json
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_default();
    Provider {
        has_key: crate::secrets::has(&key_name(&r.id)),
        id: r.id,
        name: r.name,
        preset: r.preset,
        base_url: r.base_url,
        default_model: r.default_model.filter(|m| !m.trim().is_empty()),
        models,
        enabled: r.enabled,
    }
}

fn load_rows(st: &SharedState) -> anyhow::Result<Vec<Row>> {
    remember_state(st);
    let db = st.db.lock().unwrap();
    let mut stmt = db.prepare(&format!("SELECT {COLS} FROM providers ORDER BY created_at, rowid"))?;
    let v = stmt.query_map([], map_row)?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(v)
}

fn load_row(st: &SharedState, id: &str) -> anyhow::Result<Option<Row>> {
    remember_state(st);
    let db = st.db.lock().unwrap();
    Ok(db
        .query_row(&format!("SELECT {COLS} FROM providers WHERE id=?1"), [id], map_row)
        .optional()?)
}

/// True when the URL's host is loopback (127.0.0.0/8, ::1, localhost).
pub fn is_loopback_host(u: &url::Url) -> bool {
    match u.host() {
        Some(url::Host::Domain(d)) => d.eq_ignore_ascii_case("localhost"),
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        None => false,
    }
}

/// True when a provider's base URL points at a local (loopback) endpoint.
pub fn is_local_provider(p: &Provider) -> bool {
    url::Url::parse(&p.base_url).map(|u| is_loopback_host(&u)).unwrap_or(false)
}

/// Validate and normalize a base URL: https anywhere, http only on loopback.
pub fn normalize_base_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/').to_string();
    if trimmed.is_empty() {
        return Err("Base URL is required (for example https://openrouter.ai/api/v1).".into());
    }
    let u = url::Url::parse(&trimmed)
        .map_err(|e| format!("Base URL is not a valid URL ({e}). Include the scheme, e.g. https://…"))?;
    match u.scheme() {
        "https" => {}
        "http" => {
            if !is_loopback_host(&u) {
                return Err(
                    "Plain http:// is only allowed for local endpoints (127.0.0.1, localhost, [::1]). Use https:// for remote providers."
                        .into(),
                );
            }
        }
        other => return Err(format!("Unsupported URL scheme '{other}'. Use https:// (or http:// for a local endpoint).")),
    }
    if u.host().is_none() {
        return Err("Base URL has no host.".into());
    }
    Ok(trimmed)
}

#[tauri::command]
pub fn list_providers(state: State<'_, SharedState>) -> CmdResult<Vec<Provider>> {
    load_rows(&state)
        .map(|rows| rows.into_iter().map(to_provider).collect())
        .map_err(|e| format!("Could not load providers: {e:#}"))
}

#[tauri::command]
pub fn save_provider(state: State<'_, SharedState>, input: ProviderInput) -> CmdResult<Provider> {
    let st: &SharedState = &state;
    let name = input.name.trim().to_string();
    if name.is_empty() {
        return Err("Provider name is required.".into());
    }
    let base_url = normalize_base_url(&input.base_url)?;
    let preset = if input.preset.trim().is_empty() { "custom".to_string() } else { input.preset.trim().to_string() };
    let existing = match input.id.as_deref().filter(|s| !s.trim().is_empty()) {
        Some(id) => load_row(st, id).map_err(|e| format!("{e:#}"))?,
        None => None,
    };
    let id = existing
        .as_ref()
        .map(|r| r.id.clone())
        .or_else(|| input.id.clone().filter(|s| !s.trim().is_empty()))
        .unwrap_or_else(|| db::new_id("prv"));
    let created_at = existing.as_ref().map(|r| r.created_at).unwrap_or_else(db::now_ms);
    let enabled = input.enabled.or(existing.as_ref().map(|r| r.enabled)).unwrap_or(true);
    let default_model = input.default_model.map(|m| m.trim().to_string()).filter(|m| !m.is_empty());
    // A different endpoint invalidates the cached model list.
    let models_json = match &existing {
        Some(r) if r.base_url == base_url => r.models_json.clone().unwrap_or_else(|| "[]".into()),
        _ => "[]".into(),
    };

    if let Some(key) = input.api_key.as_deref() {
        let key = key.trim();
        if !key.is_empty() {
            crate::secrets::set(&key_name(&id), key)
                .map_err(|e| format!("Could not save the API key to Windows Credential Manager: {e:#}"))?;
            crate::model_check::forget(st, &id); // another key may reach other models
        }
    }
    if existing.as_ref().is_some_and(|r| r.base_url != base_url) {
        crate::model_check::forget(st, &id);
    }

    {
        let db = st.db.lock().unwrap();
        db.execute(
            "INSERT INTO providers(id,name,preset,base_url,default_model,models_json,enabled,created_at)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8)
             ON CONFLICT(id) DO UPDATE SET name=excluded.name, preset=excluded.preset, base_url=excluded.base_url,
             default_model=excluded.default_model, models_json=excluded.models_json, enabled=excluded.enabled",
            params![id, name, preset, base_url, default_model, models_json, enabled as i64, created_at],
        )
        .map_err(|e| format!("Could not save provider: {e}"))?;
    }
    get_provider(st, &id).map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub fn delete_provider(state: State<'_, SharedState>, id: String) -> CmdResult<()> {
    {
        let db = state.db.lock().unwrap();
        db.execute("DELETE FROM providers WHERE id=?1", [&id])
            .map_err(|e| format!("Could not delete provider: {e}"))?;
    }
    crate::secrets::delete(&key_name(&id));
    crate::model_check::forget(&state, &id);
    if db::get_setting::<String>(&state, "builtin.providerId").as_deref() == Some(id.as_str()) {
        let _ = db::set_setting(&state, "builtin.providerId", &Value::Null);
    }
    Ok(())
}

#[tauri::command]
pub async fn test_provider(state: State<'_, SharedState>, id: String) -> CmdResult<ProviderTest> {
    let st: SharedState = state.inner().clone();
    let p = match get_provider(&st, &id) {
        Ok(p) => p,
        Err(e) => return Ok(ProviderTest { ok: false, models: vec![], error: Some(format!("{e:#}")) }),
    };
    match fetch_models(&st, &p).await {
        Ok(models) => {
            {
                let db = st.db.lock().unwrap();
                let _ = db.execute(
                    "UPDATE providers SET models_json=?2 WHERE id=?1",
                    params![id, serde_json::to_string(&models).unwrap_or_else(|_| "[]".into())],
                );
            }
            crate::model_check::prune(&st, &id, &models);
            Ok(ProviderTest { ok: true, models, error: None })
        }
        Err(e) => Ok(ProviderTest { ok: false, models: vec![], error: Some(e) }),
    }
}

async fn fetch_models(st: &SharedState, p: &Provider) -> Result<Vec<String>, String> {
    let url = format!("{}/models", p.base_url);
    let mut req = st.http.get(&url).timeout(Duration::from_secs(30)).header("Accept", "application/json");
    if let Some(k) = provider_key(&p.id).filter(|k| !k.is_empty()) {
        req = req.bearer_auth(k);
    }
    let resp = req.send().await.map_err(|e| describe_reqwest_error(&e, &p.base_url))?;
    let status = resp.status();
    let body = resp.text().await.map_err(|e| format!("Failed to read the response from {url}: {e}"))?;
    if !status.is_success() {
        let mut msg = http_error_message(status, &body);
        if status.as_u16() == 401 || status.as_u16() == 403 {
            msg.push_str(if p.has_key { " — check that the API key is correct." } else { " — this provider needs an API key." });
        }
        return Err(msg);
    }
    let v: Value = serde_json::from_str(&body)
        .map_err(|_| format!("The endpoint did not return JSON from {url}. Is the base URL correct? Got: {}", short(&body, 200)))?;
    let list = if let Some(a) = v.get("data").and_then(|d| d.as_array()) {
        a.clone()
    } else if let Some(a) = v.get("models").and_then(|d| d.as_array()) {
        a.clone()
    } else if let Some(a) = v.as_array() {
        a.clone()
    } else {
        return Err(format!("Unexpected /models response (no data[] list): {}", short(&body, 200)));
    };
    let windows: serde_json::Map<String, Value> = list.iter().filter_map(listed_window).collect();
    if !windows.is_empty() {
        let _ = db::set_setting(st, &listed_context_key(p), &windows);
    }
    let mut models: Vec<String> = list
        .iter()
        .filter_map(|m| match m {
            Value::String(s) => Some(s.clone()),
            _ => m
                .get("id")
                .or_else(|| m.get("name"))
                .or_else(|| m.get("model"))
                .and_then(|x| x.as_str())
                .map(|s| s.to_string()),
        })
        .filter(|s| !s.is_empty())
        .collect();
    models.sort_by_key(|a| a.to_lowercase());
    models.dedup();
    Ok(models)
}

/// Setting that keeps the windows a provider's model list names.
fn listed_context_key(p: &Provider) -> String {
    format!("llm.contextListed.{}", p.id)
}

/// (model id, context window) when the model list says it. OpenRouter, vLLM, LM Studio, Groq and
/// Mistral each have their own name for it.
fn listed_window(m: &Value) -> Option<(String, Value)> {
    let id = m.get("id").or_else(|| m.get("name")).or_else(|| m.get("model"))?.as_str()?;
    let n = ["context_length", "context_window", "max_model_len", "max_context_length", "loaded_context_length"]
        .iter()
        .filter_map(|k| m.get(*k).and_then(|v| v.as_u64()))
        .filter(|n| (1024..=20_000_000).contains(n))
        .min()?;
    Some((id.to_string(), Value::from(n)))
}

fn describe_reqwest_error(e: &reqwest::Error, base: &str) -> String {
    if e.is_timeout() {
        format!("Timed out connecting to {base}. Check the URL and your network.")
    } else if e.is_connect() {
        if on_this_pc(base) {
            format!("Could not connect to {base}. Is the local server (Ollama / LM Studio) running?")
        } else {
            format!("Could not connect to {base}: {e}")
        }
    } else {
        format!("Request to {base} failed: {e}")
    }
}

/// Collapse whitespace and cut to `n` chars.
fn short(s: &str, n: usize) -> String {
    let collapsed = s.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.chars().count() > n {
        format!("{}…", collapsed.chars().take(n).collect::<String>())
    } else {
        collapsed
    }
}

/// "HTTP 401 Unauthorized: <message>" — prefers the JSON error message when present.
fn http_error_message(status: reqwest::StatusCode, body: &str) -> String {
    let detail = serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|v| {
            let e = v.get("error").cloned().unwrap_or(v.clone());
            e.get("message")
                .or_else(|| e.get("detail"))
                .and_then(|m| m.as_str().map(|s| s.to_string()))
                .or_else(|| e.as_str().map(|s| s.to_string()))
        })
        .unwrap_or_else(|| body.to_string());
    // NVIDIA names the account in "Not found for account '...'": not for screenshots and bug reports.
    static ACCOUNT: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| regex::Regex::new(r#"(?i)\baccount\s*[:=]?\s*['"]?[A-Za-z0-9_\-]{16,}['"]?"#).unwrap());
    let detail = short(&ACCOUNT.replace_all(&detail, "your account"), 300);
    let reason = status.canonical_reason().unwrap_or("");
    if detail.is_empty() {
        format!("HTTP {} {}", status.as_u16(), reason)
    } else {
        format!("HTTP {} {}: {}", status.as_u16(), reason, detail)
    }
}

pub fn get_provider(st: &SharedState, id: &str) -> anyhow::Result<Provider> {
    load_row(st, id)?
        .map(to_provider)
        .ok_or_else(|| anyhow!("LLM provider '{id}' not found. It may have been deleted; pick another one in Settings → LLM providers."))
}

/// The provider the built-in agent uses when a chat doesn't pick one:
/// setting "builtin.providerId" if it exists and is enabled, else the first enabled provider.
pub fn default_provider(st: &SharedState) -> Option<Provider> {
    if let Some(id) = db::get_setting::<String>(st, "builtin.providerId").filter(|s| !s.is_empty()) {
        if let Ok(p) = get_provider(st, &id) {
            if p.enabled {
                return Some(p);
            }
        }
    }
    load_rows(st).ok()?.into_iter().find(|r| r.enabled).map(to_provider)
}

/// Per-model limits used for context budgeting.
#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelLimits {
    /// Total context window in tokens.
    pub context_tokens: usize,
    /// Max tokens to request for one completion (sent as max_tokens).
    pub max_output_tokens: u32,
}

/// The app state, remembered the first time any provider lookup or request runs, so
/// `model_limits` (which has no state parameter) can still read "llm.context.<model>".
static APP_STATE: std::sync::OnceLock<std::sync::Weak<crate::state::AppState>> = std::sync::OnceLock::new();

fn remember_state(st: &SharedState) {
    let _ = APP_STATE.get_or_init(|| std::sync::Arc::downgrade(st));
}

/// Limits for `model` on `provider`: setting "llm.context.<model>" override, then the
/// known-model table (exact id, then family prefix), then 32k/4k (8k/2k on local endpoints).
pub fn model_limits(provider: &Provider, model: &str) -> ModelLimits {
    match APP_STATE.get().and_then(|w| w.upgrade()) {
        Some(st) => model_limits_for(&st, provider, model),
        None => limits_from(provider, model, None),
    }
}

/// `model_limits` with an explicit state (always sees the override setting).
pub fn model_limits_for(st: &SharedState, provider: &Provider, model: &str) -> ModelLimits {
    let ov = match db::get_setting::<Value>(st, &format!("llm.context.{model}")) {
        Some(Value::Number(n)) => n.as_f64(),
        Some(Value::String(s)) => s.trim().parse::<f64>().ok(),
        _ => None,
    };
    let mut l = limits_from(provider, model, ov);
    // What the server itself said beats our table, not the user's own number.
    if ov.is_none() {
        let listed = || db::get_setting::<serde_json::Map<String, Value>>(st, &listed_context_key(provider))?.get(model)?.as_u64().map(|n| n as usize);
        if let Some(n) = db::get_setting::<usize>(st, &learned_context_key(provider, model)).or_else(listed) {
            let (context_tokens, max_output_tokens) =
                crate::llm_guard::apply_context_override((l.context_tokens, l.max_output_tokens), Some(n as f64));
            l = ModelLimits { context_tokens, max_output_tokens };
        }
    }
    l
}

fn limits_from(provider: &Provider, model: &str, override_ctx: Option<f64>) -> ModelLimits {
    let base = crate::llm_guard::lookup_limits(model).unwrap_or(if is_local_provider(provider) {
        crate::llm_guard::LOCAL_DEFAULT_LIMITS
    } else {
        crate::llm_guard::DEFAULT_LIMITS
    });
    let (context_tokens, max_output_tokens) = crate::llm_guard::apply_context_override(base, override_ctx);
    ModelLimits { context_tokens, max_output_tokens }
}

/// True while an LLM request waits on the shared limiter or a 429/503 backoff
/// (for the "rate-limited" chat status).
pub fn limiter_waiting() -> bool {
    crate::llm_guard::limiter_waiting()
}

/// Per-endpoint (base URL + model) request and repair counters since app start.
#[tauri::command]
pub fn llm_diagnostics() -> Vec<crate::llm_guard::EndpointStats> {
    crate::llm_guard::snapshot()
}

/// API key for a provider (None for keyless local endpoints).
pub fn provider_key(id: &str) -> Option<String> { crate::secrets::get(&format!("provider.{id}")) }

// ---------------------------------------------------------------------------
// Streaming chat completions
// ---------------------------------------------------------------------------

/// An OpenAI-format chat message (`{"role": ..., "content": ...}`).
pub type ChatMessage = Value;

#[derive(Debug, Clone, Default, Serialize)]
pub struct ToolCall {
    pub id: String,
    pub name: String,
    /// Raw JSON arguments string as produced by the model.
    pub arguments: String,
}

/// Tokens of one request, as the server counted them.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Usage {
    pub prompt: usize,
    pub completion: usize,
}

#[derive(Debug, Clone, Default)]
pub struct Completion {
    pub usage: Option<Usage>,
    pub content: String,
    pub reasoning: String,
    pub tool_calls: Vec<ToolCall>,
    pub finish_reason: Option<String>,
    /// The provider rejected the tools; this completion was produced without them.
    pub tools_unsupported: bool,
}

#[derive(Debug, Clone)]
pub enum StreamEvent {
    Text(String),
    Reasoning(String),
    /// The answer was cut off and is being asked for again: drop what this call streamed.
    Restart,
    /// Nothing is arriving for a reason worth showing ("Reconnecting, try 2 of 10").
    Waiting(String),
    /// The wait is over.
    Resumed,
}

/// Silence allowed before the first chunk (big models think or load first), and between chunks.
const FIRST_CHUNK_TIMEOUT: Duration = Duration::from_secs(300);
const IDLE_TIMEOUT: Duration = Duration::from_secs(90);
/// Tries for a provider that takes the request but never answers, or fails inside the stream.
const MAX_STALLS: u32 = 2;

/// The provider stayed unreachable through every reconnect. The turn is paused, not failed.
#[derive(Debug)]
pub struct ConnectionLost(pub String);
impl std::fmt::Display for ConnectionLost {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for ConnectionLost {}

/// The conversation does not fit the model's window. The caller shortens it and asks again.
#[derive(Debug)]
pub struct TooLong {
    pub over: crate::llm_repair::Overflow,
    pub message: String,
}
impl std::fmt::Display for TooLong {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}
impl std::error::Error for TooLong {}

/// This one model cannot answer, although its provider can be reached with this key. Another model may.
#[derive(Debug)]
pub struct ModelDown {
    pub why: DownWhy,
    pub message: String,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DownWhy {
    /// It does not answer, or its servers fail.
    Silent,
    /// Too many requests, for longer than we wait.
    Busy,
    /// This account cannot use it.
    Gone,
}
impl std::fmt::Display for ModelDown {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}
impl std::error::Error for ModelDown {}
fn down(why: DownWhy, message: String) -> anyhow::Error {
    anyhow::Error::new(ModelDown { why, message })
}

/// Setting that keeps the window a server named when it refused a request.
fn learned_context_key(provider: &Provider, model: &str) -> String {
    format!("llm.contextLearned.{}.{model}", provider.id)
}

const SILENT: &str = "No data arrived";

/// A stream that broke before its end.
#[derive(Debug)]
struct Dropped(String);
impl std::fmt::Display for Dropped {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for Dropped {}

/// The provider reported an error inside the stream.
#[derive(Debug)]
struct StreamFault(String);
impl std::fmt::Display for StreamFault {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for StreamFault {}

fn on_this_pc(base: &str) -> bool {
    base.contains("127.0.0.1") || base.contains("localhost") || base.contains("[::1]")
}

/// Stream a chat completion. Text/reasoning deltas go to `on`; the full result is returned.
/// The agent loop's entry point: `stream_chat` plus the open-model tool-call guard
/// (repair tool calls leaked into content, re-ask once on an empty stop or invalid
/// arguments, normalize ids), the shared request limiter, `max_tokens` from
/// `model_limits`, and per-endpoint finish-reason counters.
///
/// Each kind of re-ask (empty reply, invalid arguments) happens at most once per call,
/// so one guarded call makes at most three requests. A discarded attempt is taken back with
/// `Restart`; the returned `Completion` is the final attempt, and its text is what was streamed.
pub async fn stream_chat_guarded(
    st: &SharedState,
    provider: &Provider,
    model: &str,
    messages: &[Value],
    tools: &[Value],
    cancel: &CancellationToken,
    on: impl FnMut(StreamEvent),
) -> anyhow::Result<Completion> {
    stream_chat_guarded_effort(st, provider, model, messages, tools, None, cancel, on).await
}

/// [`stream_chat_guarded`] at an effort level: providers and models that take a reasoning
/// parameter get the matching one (see [`reasoning_param`]).
#[allow(clippy::too_many_arguments)]
pub async fn stream_chat_guarded_effort(
    st: &SharedState,
    provider: &Provider,
    model: &str,
    messages: &[Value],
    tools: &[Value],
    effort: Option<&str>,
    cancel: &CancellationToken,
    mut on: impl FnMut(StreamEvent),
) -> anyhow::Result<Completion> {
    use crate::llm_guard as g;
    let endpoint = provider.base_url.as_str();
    let mut msgs: Vec<Value> = messages.to_vec();
    g::normalize_history(&mut msgs);
    let mut empty_reasked = false;
    let mut schema_reasked = false;
    loop {
        // (1) tool calls written as text: held back from the chat, and run as calls
        let mut filter = g::CallFilter::new(tools);
        let mut c = stream_chat_effort(st, provider, model, &msgs, tools, effort, cancel, |ev| match ev {
            StreamEvent::Text(t) => {
                let show = filter.push(&t);
                if !show.is_empty() {
                    on(StreamEvent::Text(show));
                }
            }
            StreamEvent::Restart => {
                filter.reset();
                on(StreamEvent::Restart);
            }
            ev => on(ev),
        })
        .await?;
        let mut repairs: Vec<&str> = Vec::new();
        // A call cut off by the output limit would be cut off again: the caller explains instead.
        let cut = c.finish_reason.as_deref() == Some("length");
        let written = filter.finish(cut);
        if !written.tail.is_empty() {
            on(StreamEvent::Text(written.tail));
        }
        // Exactly what was shown.
        c.content = filter.shown().to_string();
        let mut unreadable = written.dropped;
        if !c.tool_calls.is_empty() {
            unreadable = false;
        } else if !written.calls.is_empty() && !tools.is_empty() {
            c.tool_calls = written.calls;
            c.finish_reason = Some("tool_calls".into());
            unreadable = false;
            repairs.push("leaked_calls");
            g::bump(endpoint, model, g::Counter::LeakedRepaired);
        }
        // Small slips in names and types are put right here instead of asking again.
        if !tools.is_empty() {
            let mut fixed = 0;
            for tc in c.tool_calls.iter_mut() {
                let notes = crate::llm_repair::repair_call(tc, tools);
                if !notes.is_empty() {
                    eprintln!("[llm] {model}: repaired {} ({})", tc.name, notes.join(", "));
                    fixed += 1;
                }
            }
            if fixed > 0 {
                repairs.push("arguments");
            }
        }
        // (4) ids: non-empty, unique across this turn's history
        let mut used = g::history_call_ids(&msgs);
        g::normalize_ids(&mut c.tool_calls, &mut used);

        // (3) empty stop
        let empty = c.tool_calls.is_empty()
            && c.content.trim().is_empty()
            && matches!(c.finish_reason.as_deref(), None | Some("stop") | Some("length") | Some("eos") | Some("end_turn"));
        // (2) argument validation
        let errors: Vec<(usize, String)> = if tools.is_empty() {
            Vec::new()
        } else {
            c.tool_calls
                .iter()
                .enumerate()
                .filter_map(|(i, tc)| g::validate_call(tc, tools).err().map(|e| (i, e)))
                .collect()
        };

        let unreadable = unreadable && !tools.is_empty() && !cut;
        let will_reask_empty = (empty || unreadable) && !empty_reasked;
        let will_reask_schema = !errors.is_empty() && !schema_reasked && !cut;
        if empty {
            g::bump(endpoint, model, g::Counter::EmptyStop);
            if will_reask_empty {
                repairs.push("empty_reask");
            }
        }
        if will_reask_schema {
            repairs.push("schema_reask");
            g::bump(endpoint, model, g::Counter::SchemaReask);
        }
        g::set_finish(endpoint, model, c.finish_reason.as_deref());
        g::log_completion(st, endpoint, model, c.finish_reason.as_deref(), c.tool_calls.len(), &repairs);

        if will_reask_empty {
            empty_reasked = true;
            on(StreamEvent::Restart);
            msgs.push(json!({"role": "user", "content": if unreadable {
                "Your last reply contained a tool call written as text that could not be read, so nothing ran. Use the tool-call format of this API, with complete arguments."
            } else if tools.is_empty() {
                "Your last reply was empty. Answer in plain text. No tools can be called now."
            } else {
                "Your last reply was empty. Continue: either call a tool or answer."
            }}));
            continue;
        }
        if will_reask_schema {
            schema_reasked = true;
            on(StreamEvent::Restart);
            push_schema_reask(&mut msgs, &c, &errors);
            continue;
        }
        return Ok(c);
    }
}

/// Append the invalid attempt plus a corrective message for each call.
fn push_schema_reask(msgs: &mut Vec<Value>, c: &Completion, errors: &[(usize, String)]) {
    let err_for = |i: usize| errors.iter().find(|(j, _)| *j == i).map(|(_, e)| e.as_str());
    if !c.tools_unsupported {
        let calls: Vec<Value> = c
            .tool_calls
            .iter()
            .map(|t| json!({"id": t.id, "type": "function", "function": {"name": t.name, "arguments": t.arguments}}))
            .collect();
        let content = if c.content.trim().is_empty() { Value::Null } else { json!(c.content.trim()) };
        msgs.push(json!({"role": "assistant", "content": content, "tool_calls": calls}));
        for (i, t) in c.tool_calls.iter().enumerate() {
            let text = match err_for(i) {
                Some(e) => format!(
                    "Error: invalid arguments for `{}`: {e}. The call was not executed. Send the call again with arguments that match the tool's JSON schema.",
                    t.name
                ),
                None => "Not executed because another call in the same reply was invalid. Send it again together with the corrected call.".to_string(),
            };
            msgs.push(json!({"role": "tool", "tool_call_id": t.id, "content": text}));
        }
    } else {
        let rendered: Vec<String> = c.tool_calls.iter().map(|t| format!("{}({})", t.name, t.arguments)).collect();
        let mut content = c.content.trim().to_string();
        if !content.is_empty() {
            content.push('\n');
        }
        content.push_str(&rendered.join("\n"));
        msgs.push(json!({"role": "assistant", "content": content}));
        let lines: Vec<String> = errors
            .iter()
            .filter_map(|(i, e)| c.tool_calls.get(*i).map(|t| format!("- `{}`: {e}", t.name)))
            .collect();
        msgs.push(json!({
            "role": "user",
            "content": format!("None of those tool calls were executed; these had invalid arguments:\n{}\nReply again with corrected calls whose arguments match the tool schemas.", lines.join("\n"))
        }));
    }
}

/// Which output-length parameter a provider accepts.
#[derive(Clone, Copy, PartialEq, Debug)]
enum TokenParam {
    MaxTokens,
    MaxCompletionTokens,
    Omit,
}

/// Where a provider's requests go, for the parameters only some APIs accept.
#[derive(Clone, Copy, PartialEq, Debug)]
enum ApiKind {
    OpenAi,
    OpenRouter,
    Nim,
    Other,
}

fn api_kind(preset: &str, base_url: &str) -> ApiKind {
    let base = base_url.to_ascii_lowercase();
    if preset == "openrouter" || base.contains("openrouter.ai") {
        ApiKind::OpenRouter
    } else if preset == "openai" || base.contains("api.openai.com") {
        ApiKind::OpenAi
    } else if preset == "nim" || base.contains("integrate.api.nvidia.com") {
        ApiKind::Nim
    } else {
        ApiKind::Other
    }
}

/// OpenAI models that reason by default and take `reasoning_effort` (o-series, GPT-5, gpt-oss).
fn openai_reasoner(model: &str) -> bool {
    let name = model.rsplit('/').next().unwrap_or(model);
    ["o1", "o3", "o4", "gpt-5", "gpt-oss"].iter().any(|p| name.starts_with(p))
}

/// The request field that sets how hard the model thinks at this effort level, when the API and
/// model are known to take one. Low asks for less thinking (faster answers), High and above for
/// more. Medium and unknown levels send nothing, so the provider's default applies. Generic
/// OpenAI-compatible endpoints (Ollama, LM Studio, vLLM, Groq, Together) get nothing.
fn reasoning_param(preset: &str, base_url: &str, model: &str, effort: &str) -> Option<(&'static str, Value)> {
    let high = match effort {
        "low" => false,
        "high" | "xhigh" | "ultra" => true,
        _ => return None,
    };
    let level = if high { "high" } else { "low" };
    let m = model.to_ascii_lowercase();
    match api_kind(preset, base_url) {
        // OpenRouter maps this to each model's own switch. Low is sent only to models that think by
        // default: for the others it would turn thinking on.
        ApiKind::OpenRouter => (high || openai_reasoner(&m)).then(|| ("reasoning", json!({ "effort": level }))),
        ApiKind::OpenAi => openai_reasoner(&m).then(|| ("reasoning_effort", json!(level))),
        // NIM serves these through vLLM chat templates; each family has its documented switch.
        ApiKind::Nim if m.contains("gpt-oss") => Some(("reasoning_effort", json!(level))),
        ApiKind::Nim if m.contains("qwen3") => Some(("chat_template_kwargs", json!({ "enable_thinking": high }))),
        ApiKind::Nim if m.contains("deepseek-v3.1") || m.contains("deepseek-v3.2") => {
            Some(("chat_template_kwargs", json!({ "thinking": high })))
        }
        _ => None,
    }
}

/// "endpoint|model" pairs that refused the reasoning parameter in this session: never sent again.
static NO_REASONING: once_cell::sync::Lazy<std::sync::Mutex<std::collections::HashSet<String>>> =
    once_cell::sync::Lazy::new(Default::default);

/// Endpoints that refused `stream_options` in this session.
static NO_USAGE: once_cell::sync::Lazy<std::sync::Mutex<std::collections::HashSet<String>>> =
    once_cell::sync::Lazy::new(Default::default);

pub async fn stream_chat(
    st: &SharedState,
    provider: &Provider,
    model: &str,
    messages: &[Value],
    tools: &[Value],
    cancel: &CancellationToken,
    on: impl FnMut(StreamEvent),
) -> anyhow::Result<Completion> {
    stream_chat_effort(st, provider, model, messages, tools, None, cancel, on).await
}

/// One streamed request (with retries for dropped connections, rate limits and parameter quirks). `effort` adds the
/// provider's reasoning parameter; a provider that rejects it is retried once without it, and the
/// pair is remembered for the session.
#[allow(clippy::too_many_arguments)]
async fn stream_chat_effort(
    st: &SharedState,
    provider: &Provider,
    model: &str,
    messages: &[Value],
    tools: &[Value],
    effort: Option<&str>,
    cancel: &CancellationToken,
    mut on: impl FnMut(StreamEvent),
) -> anyhow::Result<Completion> {
    use crate::llm_guard as g;
    remember_state(st);
    let reasoning_key = format!("{}|{model}", provider.base_url);
    let mut reasoning = effort
        .and_then(|e| reasoning_param(&provider.preset, &provider.base_url, model, e))
        .filter(|_| !NO_REASONING.lock().map(|s| s.contains(&reasoning_key)).unwrap_or(false));
    let mut reasoning_dropped = false;
    // Ask for the token count; dropped for servers that do not know the parameter.
    let mut ask_usage = !NO_USAGE.lock().map(|s| s.contains(&provider.base_url)).unwrap_or(false);
    let mut usage_dropped = false;
    let mut use_tools = !tools.is_empty();
    let mut tools_unsupported = false;
    let mut max_out = model_limits_for(st, provider, model).max_output_tokens;
    let mut token_param = if provider.base_url.contains("api.openai.com") {
        TokenParam::MaxCompletionTokens
    } else {
        TokenParam::MaxTokens
    };
    let mut retries: u32 = 0;
    let mut waited = Duration::ZERO;
    let mut drops: u32 = 0;
    let mut stalls: u32 = 0;
    let endpoint = provider.base_url.as_str();
    // Wait out a dropped connection and ask again, or give up with ConnectionLost.
    macro_rules! reconnect {
        ($why:expr) => {{
            let why: String = $why;
            let Some(d) = g::reconnect_delay(drops, on_this_pc(endpoint)) else {
                if on_this_pc(endpoint) {
                    bail!("{why}");
                }
                return Err(anyhow::Error::new(ConnectionLost(format!(
                    "Lost the connection to {} and could not reconnect after {drops} tries. Everything done so far is kept. Send \"continue\" when the internet is back and the agent picks up from here. ({why})",
                    provider.name
                ))));
            };
            drops += 1;
            eprintln!("[llm] {}: {why}; reconnect {drops}/{} in {} s", provider.name, g::RECONNECT_TRIES, d.as_secs());
            on(StreamEvent::Restart);
            on(StreamEvent::Waiting(format!("Connection lost. Reconnecting, try {drops} of {}", g::RECONNECT_TRIES)));
            g::backoff_sleep(d, cancel).await?;
            continue;
        }};
    }
    loop {
        let mut body = json!({
            "model": model,
            "messages": messages,
            "stream": true,
        });
        match token_param {
            TokenParam::MaxTokens => body["max_tokens"] = json!(max_out),
            TokenParam::MaxCompletionTokens => body["max_completion_tokens"] = json!(max_out),
            TokenParam::Omit => {}
        }
        if use_tools {
            body["tools"] = Value::Array(tools.to_vec());
            body["tool_choice"] = json!("auto");
        }
        if let Some((k, v)) = &reasoning {
            body[*k] = v.clone();
        }
        if ask_usage {
            body["stream_options"] = json!({ "include_usage": true });
        }
        g::acquire(st, endpoint, false, cancel, |d| {
            on(StreamEvent::Waiting(format!("Waiting {} s to stay under the request limit", d.as_secs().max(1))))
        })
        .await?;
        g::bump(&provider.base_url, model, g::Counter::Request);
        let url = format!("{}/chat/completions", provider.base_url);
        let mut req = st
            .http
            .post(&url)
            .header("Accept", "text/event-stream, application/json")
            .json(&body);
        if let Some(k) = provider_key(&provider.id).filter(|k| !k.is_empty()) {
            req = req.bearer_auth(k);
        }
        if provider.preset == "openrouter" || provider.base_url.contains("openrouter.ai") {
            req = req.header("X-Title", "Labmoss");
        }
        let resp = tokio::select! {
            _ = cancel.cancelled() => bail!("cancelled"),
            r = tokio::time::timeout(Duration::from_secs(120), req.send()) => match r {
                Err(_) => {
                    stalls += 1;
                    if stalls > MAX_STALLS {
                        return Err(down(
                            DownWhy::Silent,
                            format!("{} did not respond within 120 s, {stalls} times in a row. The model may be overloaded; try another one.", provider.name),
                        ));
                    }
                    on(StreamEvent::Waiting(format!("{} is slow to answer. Asking again", provider.name)));
                    continue;
                }
                Ok(Err(e)) if e.is_builder() => bail!("{}", describe_reqwest_error(&e, endpoint)),
                Ok(Err(e)) => reconnect!(describe_reqwest_error(&e, endpoint)),
                Ok(Ok(r)) => r,
            },
        };
        let status = resp.status();
        if !status.is_success() {
            let retry_after =
                g::parse_retry_after(resp.headers().get(reqwest::header::RETRY_AFTER).and_then(|h| h.to_str().ok()));
            let text = tokio::select! {
                _ = cancel.cancelled() => bail!("cancelled"),
                t = resp.text() => t.unwrap_or_default(),
            };
            let code = status.as_u16();
            // Asked first: these texts also name max_tokens, tools and functions, which the checks
            // below would take for a missing feature.
            if let Some(over) = crate::llm_repair::overflow(code, &text) {
                if let Some(n) = over.limit {
                    let _ = db::set_setting(st, &learned_context_key(provider, model), &n);
                }
                // Only the room asked for the answer is too much: ask for less.
                if let Some(room) = over.room().map(|r| r as u32).filter(|r| *r < max_out && token_param != TokenParam::Omit) {
                    max_out = room;
                    continue;
                }
                let size = over.limit.map(|n| format!(" ({n} tokens)")).unwrap_or_default();
                return Err(anyhow::Error::new(TooLong {
                    over,
                    message: format!(
                        "This conversation no longer fits {model}'s context window{size}. Start a new chat, or pick a model with a larger window."
                    ),
                }));
            }
            // NVIDIA answers 400 for a model whose servers are down. Its text names a "function", which the
            // checks below would take for tools.
            if (400..600).contains(&code) && text.to_lowercase().contains("degraded") {
                return Err(down(DownWhy::Silent, format!("{} returned {}. {model} is not running there right now.", provider.name, http_error_message(status, &text))));
            }
            // 500 is often a real refusal, so it gets fewer tries than an overloaded server.
            if matches!(code, 429 | 502 | 503 | 504 | 520..=524 | 529) || (code == 500 && retries < 3) {
                if code == 429 {
                    g::bump(&provider.base_url, model, g::Counter::Http429);
                }
                if let Some(d) = g::backoff_delay(retries, retry_after, waited, g::jitter()) {
                    retries += 1;
                    waited += d;
                    if code == 429 {
                        g::hold(endpoint, d);
                    }
                    on(StreamEvent::Waiting(if code == 429 {
                        format!("{} asked to slow down. Continuing in {} s", provider.name, d.as_secs().max(1))
                    } else {
                        format!("{} is busy. Trying again in {} s", provider.name, d.as_secs().max(1))
                    }));
                    eprintln!("[llm] {} returned HTTP {code}; retry {retries}/{} in {:.1} s", provider.name, g::MAX_RETRIES, d.as_secs_f64());
                    g::backoff_sleep(d, cancel).await?;
                    continue;
                }
                let mut msg = format!("{} returned {}", provider.name, http_error_message(status, &text));
                if retries > 0 {
                    msg.push_str(&format!(" (still failing after {retries} retries over {} s)", waited.as_secs()));
                }
                msg.push_str(if code == 429 {
                    ". The provider is rate limiting. Wait a minute and try again, or lower the request rate (setting llm.rpm)."
                } else {
                    ". The provider is temporarily unavailable; try again in a few minutes."
                });
                return Err(down(if code == 429 { DownWhy::Busy } else { DownWhy::Silent }, msg));
            }
            let lower = text.to_lowercase();
            if (code == 400 || code == 422) && ask_usage && lower.contains("stream_options") {
                ask_usage = false;
                usage_dropped = true;
                continue;
            }
            // The reasoning parameter is an extra: an endpoint that names it in a refusal gets the
            // request again without it.
            let names_reasoning = ["reasoning", "thinking", "chat_template"].iter().any(|w| lower.contains(w));
            if (code == 400 || code == 422) && reasoning.is_some() && names_reasoning {
                reasoning = None;
                reasoning_dropped = true;
                continue;
            }
            // Output-length parameter quirks: some endpoints want max_completion_tokens, some reject both.
            if (code == 400 || code == 422) && token_param != TokenParam::Omit {
                if token_param == TokenParam::MaxTokens && lower.contains("max_completion_tokens") {
                    token_param = TokenParam::MaxCompletionTokens;
                    continue;
                }
                if lower.contains("max_tokens") || lower.contains("max_completion_tokens") || lower.contains("max_new_tokens") {
                    token_param = TokenParam::Omit;
                    continue;
                }
            }
            let tool_related = lower.contains("tool") || lower.contains("function");
            if use_tools && (status.as_u16() == 400 || status.as_u16() == 422) && tool_related {
                use_tools = false;
                tools_unsupported = true;
                continue;
            }
            // Nothing else explains the refusal: try once more without the reasoning parameter.
            if (code == 400 || code == 422) && reasoning.is_some() {
                reasoning = None;
                reasoning_dropped = true;
                continue;
            }
            if (code == 400 || code == 422) && ask_usage {
                ask_usage = false;
                usage_dropped = true;
                continue;
            }
            let mut msg = format!("{} returned {}", provider.name, http_error_message(status, &text));
            match status.as_u16() {
                // The key works, but not for this model.
                403 if lower.contains("model") && !lower.contains("api key") => {
                    crate::model_check::learned(st, &provider.id, model, Some("Your key has no access to it"));
                    return Err(down(DownWhy::Gone, format!("{msg}. Your key has no access to {model}.")));
                }
                401 | 403 => msg.push_str(". Check the API key in Settings → LLM providers."),
                404 | 410 if lower.contains("model") || lower.contains("function") => {
                    crate::model_check::learned(st, &provider.id, model, Some("Not available on your account"));
                    let msg = format!("{model} is not available on your {} account. Choose another model for this chat.", provider.name);
                    return Err(down(DownWhy::Gone, msg));
                }
                404 => {
                    msg.push_str(&format!(". Check the base URL and that the model '{model}' exists."))
                }
                _ => {}
            }
            bail!(msg);
        }
        if usage_dropped {
            if let Ok(mut s) = NO_USAGE.lock() {
                s.insert(provider.base_url.clone());
            }
        }
        if reasoning_dropped {
            eprintln!("[llm] {} / {model} refused the reasoning parameter; not sending it again this session", provider.name);
            if let Ok(mut s) = NO_REASONING.lock() {
                s.insert(reasoning_key.clone());
            }
        }
        on(StreamEvent::Resumed);
        let mut c = match read_completion(resp, cancel, &mut on).await {
            Ok(c) => c,
            // Connected, but the model says nothing at all: that is the model, not the line.
            Err(e) if e.is::<Dropped>() && e.to_string().starts_with(SILENT) => {
                stalls += 1;
                if stalls >= MAX_STALLS {
                    return Err(down(DownWhy::Silent, format!("{model} at {} took the request {stalls} times but did not answer. {e}.", provider.name)));
                }
                reconnect!(e.to_string())
            }
            Err(e) if e.is::<Dropped>() => reconnect!(e.to_string()),
            Err(e) if e.is::<StreamFault>() && stalls < MAX_STALLS => {
                stalls += 1;
                eprintln!("[llm] {}: {e}; asking again ({stalls}/{MAX_STALLS})", provider.name);
                on(StreamEvent::Restart);
                on(StreamEvent::Waiting(format!("{} stopped with an error. Asking again", provider.name)));
                g::backoff_sleep(Duration::from_secs(2), cancel).await?;
                continue;
            }
            Err(e) if e.is::<StreamFault>() => return Err(down(DownWhy::Silent, e.to_string())),
            Err(e) => return Err(e),
        };
        c.tools_unsupported = tools_unsupported;
        crate::model_check::learned(st, &provider.id, model, None);
        return Ok(c);
    }
}

#[derive(Default)]
struct PartialCall {
    index: Option<u64>,
    id: String,
    name: String,
    arguments: String,
}

#[derive(Default)]
struct Accum {
    usage: Option<Usage>,
    content: String,
    reasoning: String,
    calls: Vec<PartialCall>,
    finish_reason: Option<String>,
}

impl Accum {
    fn apply_tool_delta(&mut self, tc: &Value, position: usize) {
        let index = tc.get("index").and_then(|i| i.as_u64());
        let id = tc.get("id").and_then(|i| i.as_str()).unwrap_or("");
        let slot = if let Some(ix) = index {
            match self.calls.iter().position(|c| c.index == Some(ix)) {
                Some(p) if id.is_empty() || self.calls[p].id.is_empty() || self.calls[p].id == id => p,
                _ => {
                    self.calls.push(PartialCall { index: Some(ix), ..Default::default() });
                    self.calls.len() - 1
                }
            }
        } else if !id.is_empty() {
            match self.calls.iter().position(|c| c.id == id) {
                Some(p) => p,
                None => {
                    self.calls.push(PartialCall::default());
                    self.calls.len() - 1
                }
            }
        } else if self.calls.is_empty() || position >= self.calls.len() {
            if self.calls.is_empty() {
                self.calls.push(PartialCall::default());
            }
            self.calls.len() - 1
        } else {
            position
        };
        let call = &mut self.calls[slot];
        if call.id.is_empty() && !id.is_empty() {
            call.id = id.to_string();
        }
        let func = tc.get("function").unwrap_or(&Value::Null);
        if let Some(n) = func.get("name").and_then(|n| n.as_str()) {
            if call.name.is_empty() {
                call.name = n.to_string();
            } else if call.name != n {
                call.name.push_str(n);
            }
        }
        match func.get("arguments") {
            Some(Value::String(s)) => call.arguments.push_str(s),
            Some(v @ Value::Object(_)) => call.arguments = v.to_string(),
            _ => {}
        }
    }

    fn apply_message(&mut self, m: &Value, on: &mut impl FnMut(StreamEvent), is_delta: bool) {
        for key in ["reasoning_content", "reasoning"] {
            if let Some(r) = m.get(key).and_then(|r| r.as_str()) {
                if !r.is_empty() {
                    self.reasoning.push_str(r);
                    on(StreamEvent::Reasoning(r.to_string()));
                }
                break;
            }
        }
        if let Some(t) = m.get("content").and_then(|c| c.as_str()) {
            if !t.is_empty() {
                self.content.push_str(t);
                on(StreamEvent::Text(t.to_string()));
            }
        }
        if let Some(calls) = m.get("tool_calls").and_then(|t| t.as_array()) {
            for (i, tc) in calls.iter().enumerate() {
                if is_delta {
                    self.apply_tool_delta(tc, i);
                } else {
                    let func = tc.get("function").unwrap_or(&Value::Null);
                    let args = match func.get("arguments") {
                        Some(Value::String(s)) => s.clone(),
                        Some(v) if !v.is_null() => v.to_string(),
                        _ => String::new(),
                    };
                    self.calls.push(PartialCall {
                        index: Some(i as u64),
                        id: tc.get("id").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                        name: func.get("name").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                        arguments: args,
                    });
                }
            }
        }
    }

    /// Apply one parsed chunk (stream delta or full non-stream body).
    fn apply_chunk(&mut self, v: &Value, on: &mut impl FnMut(StreamEvent)) -> anyhow::Result<()> {
        if let Some(err) = v.get("error").filter(|e| !e.is_null()) {
            let msg = err
                .get("message")
                .and_then(|m| m.as_str())
                .map(|s| s.to_string())
                .unwrap_or_else(|| err.to_string());
            return Err(anyhow::Error::new(StreamFault(format!("The provider reported an error mid-stream: {}", short(&msg, 400)))));
        }
        // The last chunk, often one without choices, carries the count for the whole request.
        if let Some(n) = v["usage"]["prompt_tokens"].as_u64() {
            self.usage = Some(Usage { prompt: n as usize, completion: v["usage"]["completion_tokens"].as_u64().unwrap_or(0) as usize });
        }
        let Some(choices) = v.get("choices").and_then(|c| c.as_array()) else { return Ok(()) };
        for ch in choices {
            if let Some(d) = ch.get("delta") {
                self.apply_message(d, on, true);
            } else if let Some(m) = ch.get("message") {
                self.apply_message(m, on, false);
            } else if let Some(t) = ch.get("text").and_then(|t| t.as_str()) {
                if !t.is_empty() {
                    self.content.push_str(t);
                    on(StreamEvent::Text(t.to_string()));
                }
            }
            if let Some(fr) = ch.get("finish_reason").and_then(|f| f.as_str()) {
                self.finish_reason = Some(fr.to_string());
            }
        }
        Ok(())
    }

    fn finish(self) -> Completion {
        let tool_calls = self
            .calls
            .into_iter()
            .filter(|c| !c.name.is_empty())
            .map(|c| ToolCall {
                id: if c.id.is_empty() {
                    format!("call_{}", &uuid::Uuid::new_v4().simple().to_string()[..12])
                } else {
                    c.id
                },
                name: c.name,
                arguments: if c.arguments.trim().is_empty() { "{}".into() } else { c.arguments },
            })
            .collect();
        Completion {
            usage: self.usage,
            content: self.content,
            reasoning: self.reasoning,
            tool_calls,
            finish_reason: self.finish_reason,
            tools_unsupported: false,
        }
    }
}

async fn read_completion(
    resp: reqwest::Response,
    cancel: &CancellationToken,
    on: &mut impl FnMut(StreamEvent),
) -> anyhow::Result<Completion> {
    let mut stream = resp.bytes_stream();
    let mut parser = SseParser::default();
    let mut acc = Accum::default();
    let mut limit = FIRST_CHUNK_TIMEOUT;

    while !parser.done {
        let next = tokio::select! {
            _ = cancel.cancelled() => bail!("cancelled"),
            n = tokio::time::timeout(limit, stream.next()) => n,
        };
        let chunk = match next {
            Err(_) => return Err(anyhow::Error::new(Dropped(format!("{SILENT} for {} s", limit.as_secs())))),
            Ok(None) => break,
            // The answer was complete; only the closing bytes were lost.
            Ok(Some(Err(_))) if acc.finish_reason.is_some() => break,
            Ok(Some(Err(e))) => return Err(anyhow::Error::new(Dropped(format!("The answer was cut off: {e}")))),
            Ok(Some(Ok(b))) => b,
        };
        limit = IDLE_TIMEOUT;
        parser.feed(&chunk, &mut acc, on)?;
    }
    parser.finish(&mut acc, on)?;
    Ok(acc.finish())
}

/// Incremental SSE reader. Lines may be split across network chunks, and one
/// event's JSON may be split across several `data:` lines (joined with '\n'
/// per the SSE spec). Falls back to a plain JSON body if no `data:` line is seen.
#[derive(Default)]
struct SseParser {
    buf: Vec<u8>,
    /// Data lines of the current event that did not parse as JSON yet.
    pending: String,
    /// Everything that wasn't an SSE line, in case the provider ignored stream:true.
    raw: Vec<u8>,
    sse: bool,
    done: bool,
}

impl SseParser {
    fn feed(&mut self, chunk: &[u8], acc: &mut Accum, on: &mut impl FnMut(StreamEvent)) -> anyhow::Result<()> {
        self.buf.extend_from_slice(chunk);
        while !self.done {
            let Some(pos) = self.buf.iter().position(|&b| b == b'\n') else { break };
            let line: Vec<u8> = self.buf.drain(..=pos).collect();
            self.line(&line[..line.len() - 1], acc, on)?;
        }
        Ok(())
    }

    fn dispatch(&mut self, acc: &mut Accum, on: &mut impl FnMut(StreamEvent), at_boundary: bool) -> anyhow::Result<()> {
        let payload = self.pending.trim();
        if payload.is_empty() {
            self.pending.clear();
            return Ok(());
        }
        if payload == "[DONE]" {
            self.pending.clear();
            self.done = true;
            return Ok(());
        }
        match serde_json::from_str::<Value>(payload) {
            Ok(v) => {
                self.pending.clear();
                acc.apply_chunk(&v, on)?;
            }
            // Incomplete JSON: keep waiting for more data lines, unless the event ended.
            Err(_) if at_boundary => self.pending.clear(),
            Err(_) => {}
        }
        Ok(())
    }

    fn line(&mut self, line: &[u8], acc: &mut Accum, on: &mut impl FnMut(StreamEvent)) -> anyhow::Result<()> {
        let line = String::from_utf8_lossy(line);
        let line = line.trim_end_matches('\r');
        if let Some(rest) = line.strip_prefix("data:") {
            self.sse = true;
            let rest = rest.strip_prefix(' ').unwrap_or(rest);
            if !self.pending.is_empty() {
                self.pending.push('\n');
            }
            self.pending.push_str(rest);
            self.dispatch(acc, on, false)
        } else if line.is_empty() {
            // Event boundary.
            self.dispatch(acc, on, true)
        } else if line.starts_with(':') || line.starts_with("event:") || line.starts_with("id:") || line.starts_with("retry:") {
            // SSE comments and metadata
            Ok(())
        } else if !self.sse {
            self.raw.extend_from_slice(line.as_bytes());
            self.raw.push(b'\n');
            Ok(())
        } else {
            Ok(())
        }
    }

    fn finish(&mut self, acc: &mut Accum, on: &mut impl FnMut(StreamEvent)) -> anyhow::Result<()> {
        if !self.done && !self.buf.is_empty() {
            let rest = std::mem::take(&mut self.buf);
            self.line(&rest, acc, on)?;
        }
        if !self.done {
            self.dispatch(acc, on, true)?;
        }
        if !self.sse {
            let text = String::from_utf8_lossy(&self.raw).trim().to_string();
            if text.is_empty() {
                bail!("The provider returned an empty response.");
            }
            let v: Value = serde_json::from_str(&text)
                .with_context(|| format!("Unexpected response from the provider: {}", short(&text, 300)))?;
            acc.apply_chunk(&v, on)?;
        }
        Ok(())
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    #[test]
    fn model_lists_name_their_window() {
        let w = |v: Value| listed_window(&v).map(|(id, n)| (id, n.as_u64().unwrap()));
        assert_eq!(w(json!({"id": "a", "context_length": 131072})), Some(("a".into(), 131072)));
        assert_eq!(w(json!({"id": "b", "max_model_len": 32768, "max_context_length": 65536})), Some(("b".into(), 32768)));
        assert_eq!(w(json!({"id": "c", "context_length": 0})), None);
        assert_eq!(w(json!({"id": "d"})), None);
    }

    #[test]
    fn base_url_rules() {
        assert_eq!(normalize_base_url("https://x.ai/v1/").unwrap(), "https://x.ai/v1");
        assert!(normalize_base_url("http://127.0.0.1:11434/v1").is_ok());
        assert!(normalize_base_url("http://localhost:1234/v1").is_ok());
        assert!(normalize_base_url("http://[::1]:1234/v1").is_ok());
        assert!(normalize_base_url("http://example.com/v1").is_err());
        assert!(normalize_base_url("ftp://example.com").is_err());
        assert!(normalize_base_url("").is_err());
    }

    #[test]
    fn sse_split_across_chunks_and_lines() {
        let mut p = SseParser::default();
        let mut acc = Accum::default();
        let mut text = String::new();
        let mut on = |e: StreamEvent| {
            if let StreamEvent::Text(t) = e {
                text.push_str(&t)
            }
        };
        let stream = "data: {\"choices\":[{\"delta\":{\"content\":\"Hé\"}}],\"error\":null}\r\n\r\n: ping\n\ndata: {\"choices\":\ndata: [{\"delta\":{\"content\":\"llo\"}}]}\n\ndata: [DONE]\n\n";
        let bytes = stream.as_bytes();
        // Feed in 3-byte chunks, splitting UTF-8 and lines.
        for c in bytes.chunks(3) {
            p.feed(c, &mut acc, &mut on).unwrap();
        }
        p.finish(&mut acc, &mut on).unwrap();
        assert!(p.done);
        drop(on);
        assert_eq!(text, "Héllo");
    }

    #[test]
    fn non_stream_json_fallback() {
        let mut p = SseParser::default();
        let mut acc = Accum::default();
        let mut on = |_e: StreamEvent| {};
        let body = "{\n  \"choices\": [{\"message\": {\"content\": null, \"tool_calls\": [{\"id\":\"x\",\"function\":{\"name\":\"list_files\",\"arguments\":{}}}]}, \"finish_reason\": \"tool_calls\"}]\n}";
        p.feed(body.as_bytes(), &mut acc, &mut on).unwrap();
        p.finish(&mut acc, &mut on).unwrap();
        let c = acc.finish();
        assert_eq!(c.tool_calls.len(), 1);
        assert_eq!(c.tool_calls[0].arguments, "{}");
    }

    #[test]
    fn tool_call_fragments_accumulate() {
        let mut acc = Accum::default();
        let mut on = |_e: StreamEvent| {};
        let chunks = [
            r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"a","function":{"name":"read_file","arguments":""}}]}}]}"#,
            r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\"pa"}}]}}]}"#,
            r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"th\":\"x\"}"}}]}}]}"#,
            r#"{"choices":[{"delta":{"tool_calls":[{"index":1,"function":{"name":"list_files","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}"#,
        ];
        for c in chunks {
            acc.apply_chunk(&serde_json::from_str(c).unwrap(), &mut on).unwrap();
        }
        let c = acc.finish();
        assert_eq!(c.tool_calls.len(), 2);
        assert_eq!(c.tool_calls[0].arguments, r#"{"path":"x"}"#);
        assert_eq!(c.tool_calls[0].id, "a");
        assert!(c.tool_calls[1].id.starts_with("call_"));
        assert_eq!(c.finish_reason.as_deref(), Some("tool_calls"));
    }

    /// Minimal HTTP/1.1 mock: answers each request with the next scripted (status, extra headers, body)
    /// and records request bodies.
    async fn mock_server(script: Vec<(u16, &'static str, String)>) -> (String, std::sync::Arc<std::sync::Mutex<Vec<Value>>>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen2 = seen.clone();
        tokio::spawn(async move {
            for (status, headers, body) in script {
                let Ok((mut sock, _)) = listener.accept().await else { return };
                let mut buf = Vec::new();
                let mut tmp = [0u8; 4096];
                loop {
                    let n = sock.read(&mut tmp).await.unwrap_or(0);
                    if n == 0 { break; }
                    buf.extend_from_slice(&tmp[..n]);
                    if let Some(h) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        let head = String::from_utf8_lossy(&buf[..h]).to_lowercase();
                        let len = head.lines().find_map(|l| l.strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap_or(0))).unwrap_or(0);
                        if buf.len() >= h + 4 + len {
                            let v: Value = serde_json::from_slice(&buf[h + 4..h + 4 + len]).unwrap_or(Value::Null);
                            seen2.lock().unwrap().push(v);
                            break;
                        }
                    }
                }
                let resp = format!(
                    "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n{headers}\r\n{body}",
                    body.len()
                );
                let _ = sock.write_all(resp.as_bytes()).await;
                let _ = sock.shutdown().await;
            }
        });
        (format!("http://{addr}/v1"), seen)
    }

    pub(crate) fn test_state() -> SharedState {
        let dir = std::env::temp_dir().join(format!("lf-llm-test-{}", uuid::Uuid::new_v4().simple()));
        let conn = db::open(&dir.join("t.db")).unwrap();
        let st: SharedState = std::sync::Arc::new(crate::state::AppState {
            db: std::sync::Mutex::new(conn),
            data_dir: dir,
            http: reqwest::Client::new(),
            turns: std::sync::Mutex::new(Default::default()),
            run_watchers: std::sync::Mutex::new(Default::default()),
            chat_status: std::sync::Mutex::new(Default::default()),
        });
        db::set_setting(&st, "llm.rpm", &json!(600)).unwrap();
        st
    }

    fn msg_body(content: Value, tool_calls: Value, finish: &str) -> String {
        json!({"choices":[{"message":{"role":"assistant","content":content,"tool_calls":tool_calls},"finish_reason":finish}]}).to_string()
    }

    #[tokio::test]
    async fn guarded_backoff_empty_leaked_and_schema_reask() {
        let script = vec![
            (429, "Retry-After: 0\r\n", r#"{"error":{"message":"slow down"}}"#.to_string()),
            (200, "", msg_body(json!(""), Value::Null, "stop")),
            (200, "", msg_body(json!("Reading.\n<tool_call>{\"name\":\"read_file\",\"arguments\":{}}</tool_call>"), Value::Null, "stop")),
            (200, "", msg_body(Value::Null, json!([{"id":"","type":"function","function":{"name":"read_file","arguments":"{\"path\":\"a.py\"}"}}]), "tool_calls")),
        ];
        let (base, seen) = mock_server(script).await;
        let st = test_state();
        let provider = Provider {
            id: format!("test-{}", uuid::Uuid::new_v4().simple()), name: "Mock".into(), preset: "custom".into(), base_url: base.clone(),
            default_model: None, models: vec![], has_key: false, enabled: true,
        };
        let tools = vec![json!({"type":"function","function":{"name":"read_file","parameters":{"type":"object","properties":{"path":{"type":"string"}},"required":["path"]}}})];
        let msgs = vec![json!({"role":"user","content":"look at a.py"})];
        let cancel = CancellationToken::new();
        let c = stream_chat_guarded(&st, &provider, "google/gemma-4-31b-it", &msgs, &tools, &cancel, |_| {}).await.unwrap();
        assert_eq!(c.tool_calls.len(), 1);
        assert_eq!(c.tool_calls[0].arguments, r#"{"path":"a.py"}"#);
        assert!(!c.tool_calls[0].id.is_empty());
        let seen = seen.lock().unwrap().clone();
        assert_eq!(seen.len(), 4);
        assert_eq!(seen[0]["max_tokens"], 8192);
        let last_user = |v: &Value| v["messages"].as_array().unwrap().last().unwrap().clone();
        assert!(last_user(&seen[2])["content"].as_str().unwrap().contains("Your last reply was empty"));
        let tool_msg = last_user(&seen[3]);
        assert_eq!(tool_msg["role"], "tool");
        assert!(tool_msg["content"].as_str().unwrap().contains("missing required key `path`"));
        let n = seen[3]["messages"].as_array().unwrap().len();
        let attempt = &seen[3]["messages"][n - 2];
        assert_eq!(attempt["content"], "Reading.");
        assert_eq!(attempt["tool_calls"][0]["id"], tool_msg["tool_call_id"]);
        let stats = crate::llm_guard::snapshot().into_iter().find(|s| s.endpoint == base).unwrap();
        assert_eq!((stats.requests, stats.http_429, stats.empty_stops, stats.leaked_calls_repaired, stats.schema_reasks), (4, 1, 1, 1, 1));
        let log = std::fs::read_to_string(st.data_dir.join("diagnostics").join("llm.jsonl")).unwrap();
        assert_eq!(log.lines().count(), 3);
    }

    fn mock_provider(base: &str) -> Provider {
        Provider {
            id: format!("test-{}", uuid::Uuid::new_v4().simple()), name: "Mock".into(), preset: "custom".into(), base_url: base.into(),
            default_model: None, models: vec![], has_key: false, enabled: true,
        }
    }

    #[tokio::test]
    async fn a_model_that_is_down_is_told_from_a_wrong_key() {
        for (status, body, want) in [
            (400, r#"{"detail":"DEGRADED function cannot be invoked"}"#, Some(DownWhy::Silent)),
            (404, r#"{"detail":"Function 'x': Not found for account"}"#, Some(DownWhy::Gone)),
            (403, r#"{"error":{"message":"No access to this model"}}"#, Some(DownWhy::Gone)),
            (200, "{\"error\":{\"message\":\"worker died\"}}", Some(DownWhy::Silent)),
            // Another model would fail the same way.
            (401, r#"{"error":{"message":"bad key"}}"#, None),
            (402, r#"{"error":{"message":"no credit"}}"#, None),
        ] {
            let (base, _) = mock_server(vec![(status, "", body.to_string()); 4]).await;
            let (st, provider) = (test_state(), mock_provider(&base));
            let tools = vec![json!({"type":"function","function":{"name":"read_file","parameters":{"type":"object","properties":{}}}})];
            let e = stream_chat_guarded(&st, &provider, "a/m", &[json!({"role":"user","content":"hi"})], &tools, &CancellationToken::new(), |_| {}).await.unwrap_err();
            assert_eq!(e.downcast_ref::<ModelDown>().map(|d| d.why), want, "{status}: {e:#}");
        }
    }

    #[tokio::test]
    async fn a_call_written_as_text_runs_and_is_not_streamed() {
        let text = "The run started.\n<tool_call> <function=wait_for_run>\n<parameter=run_id>\nrun_1\n</parameter>\n</function>\n</tool_call>";
        let half = "One moment.\n<function=wait_for_run>\n<parameter=run_id>\nrun_";
        let script = vec![(200, "", msg_body(json!(half), Value::Null, "stop")), (200, "", msg_body(json!(text), Value::Null, "stop"))];
        let (base, seen) = mock_server(script).await;
        let (st, provider) = (test_state(), mock_provider(&base));
        let tools = vec![json!({"type":"function","function":{"name":"wait_for_run","parameters":{"type":"object","properties":{"run_id":{"type":"string"}}}}})];
        let mut shown = String::new();
        let c = stream_chat_guarded(&st, &provider, "a/nemotron-9b", &[json!({"role":"user","content":"go"})], &tools, &CancellationToken::new(), |e| match e {
            StreamEvent::Text(t) => shown.push_str(&t),
            StreamEvent::Restart => shown.clear(),
            _ => {}
        })
        .await
        .unwrap();
        assert_eq!((c.tool_calls.len(), c.tool_calls[0].name.as_str(), c.tool_calls[0].arguments.as_str()), (1, "wait_for_run", r#"{"run_id":"run_1"}"#));
        assert_eq!((shown.trim(), shown == c.content), ("The run started.", true));
        // The half call was asked for again, with the reason.
        let seen = seen.lock().unwrap().clone();
        assert!(seen[1]["messages"].to_string().contains("could not be read"));
    }

    #[test]
    fn reasoning_param_per_api_and_effort() {
        let p = |preset: &str, base: &str, model: &str, effort: &str| reasoning_param(preset, base, model, effort);
        let oai = "https://api.openai.com/v1";
        assert_eq!(p("openai", oai, "o3-mini", "low"), Some(("reasoning_effort", json!("low"))));
        assert_eq!(p("custom", oai, "gpt-5", "ultra"), Some(("reasoning_effort", json!("high"))));
        assert_eq!(p("openai", oai, "gpt-4o", "high"), None);
        assert_eq!(p("openai", oai, "o3", "medium"), None);
        let or = "https://openrouter.ai/api/v1";
        assert_eq!(p("openrouter", or, "anthropic/claude-sonnet-4", "xhigh"), Some(("reasoning", json!({"effort": "high"}))));
        assert_eq!(p("openrouter", or, "anthropic/claude-sonnet-4", "low"), None);
        assert_eq!(p("openrouter", or, "openai/o4-mini", "low"), Some(("reasoning", json!({"effort": "low"}))));
        let nim = "https://integrate.api.nvidia.com/v1";
        assert_eq!(p("nim", nim, "qwen/qwen3-235b-a22b", "low"), Some(("chat_template_kwargs", json!({"enable_thinking": false}))));
        assert_eq!(p("nim", nim, "deepseek-ai/deepseek-v3.1", "high"), Some(("chat_template_kwargs", json!({"thinking": true}))));
        assert_eq!(p("nim", nim, "openai/gpt-oss-120b", "low"), Some(("reasoning_effort", json!("low"))));
        assert_eq!(p("nim", nim, "meta/llama-3.3-70b-instruct", "ultra"), None);
        assert_eq!(p("ollama", "http://127.0.0.1:11434/v1", "qwen3:8b", "low"), None);
        assert_eq!(p("groq", "https://api.groq.com/openai/v1", "openai/gpt-oss-20b", "high"), None);
    }

    #[tokio::test]
    async fn refused_reasoning_parameter_is_dropped_and_remembered() {
        let script = vec![
            (400, "", r#"{"error":{"message":"Unrecognized request argument supplied: reasoning"}}"#.to_string()),
            (200, "", msg_body(json!("hi"), Value::Null, "stop")),
            (200, "", msg_body(json!("again"), Value::Null, "stop")),
        ];
        let (base, seen) = mock_server(script).await;
        let st = test_state();
        let provider = Provider {
            id: format!("test-{}", uuid::Uuid::new_v4().simple()), name: "Mock".into(), preset: "openrouter".into(), base_url: base,
            default_model: None, models: vec![], has_key: false, enabled: true,
        };
        let cancel = CancellationToken::new();
        let msgs = vec![json!({"role":"user","content":"hi"})];
        let model = format!("vendor/m-{}", uuid::Uuid::new_v4().simple());
        let c = stream_chat_guarded_effort(&st, &provider, &model, &msgs, &[], Some("ultra"), &cancel, |_| {}).await.unwrap();
        assert_eq!(c.content, "hi");
        let c = stream_chat_guarded_effort(&st, &provider, &model, &msgs, &[], Some("ultra"), &cancel, |_| {}).await.unwrap();
        assert_eq!(c.content, "again");
        let seen = seen.lock().unwrap().clone();
        assert_eq!(seen.len(), 3);
        assert_eq!(seen[0]["reasoning"], json!({"effort": "high"}));
        assert!(seen[1].get("reasoning").is_none());
        assert!(seen[2].get("reasoning").is_none(), "remembered for the session");
    }

    /// Content-Length promises more than arrives: the connection drops mid-answer, and the
    /// next try starts the answer over.
    #[tokio::test]
    async fn dropped_stream_starts_the_answer_over() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}/v1", listener.local_addr().unwrap());
        tokio::spawn(async move {
            for (extra, text) in [(500usize, "half an ans"), (0, "whole answer")] {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut tmp = [0u8; 65536];
                let _ = sock.read(&mut tmp).await;
                let body = format!("data: {}\n\n", json!({"choices":[{"delta":{"content": text}, "finish_reason": if extra == 0 { json!("stop") } else { Value::Null }}]}));
                let head = format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len() + extra);
                let _ = sock.write_all(format!("{head}{body}").as_bytes()).await;
                let _ = sock.shutdown().await;
            }
        });
        let st = test_state();
        let provider = Provider {
            id: format!("test-{}", uuid::Uuid::new_v4().simple()), name: "Mock".into(), preset: "custom".into(), base_url: base,
            default_model: None, models: vec![], has_key: false, enabled: true,
        };
        let msgs = vec![json!({"role":"user","content":"hi"})];
        let (mut text, mut restarts, mut waits) = (String::new(), 0, Vec::new());
        let c = stream_chat(&st, &provider, "m", &msgs, &[], &CancellationToken::new(), |ev| match ev {
            StreamEvent::Text(t) => text.push_str(&t),
            StreamEvent::Restart => { restarts += 1; text.clear() }
            StreamEvent::Waiting(w) => waits.push(w),
            _ => {}
        })
        .await
        .unwrap();
        assert_eq!((c.content.as_str(), text.as_str(), restarts), ("whole answer", "whole answer", 1));
        assert!(waits[0].contains("try 1 of 10"), "{waits:?}");
    }

    #[tokio::test]
    async fn guarded_gives_up_after_one_reask_and_cancel_stops_backoff() {
        let script = vec![
            (200, "", msg_body(json!(""), Value::Null, "stop")),
            (200, "", msg_body(json!(""), Value::Null, "stop")),
            (429, "Retry-After: 30\r\n", "{}".to_string()),
        ];
        let (base, _seen) = mock_server(script).await;
        let st = test_state();
        let provider = Provider {
            id: format!("test-{}", uuid::Uuid::new_v4().simple()), name: "Mock".into(), preset: "custom".into(), base_url: base,
            default_model: None, models: vec![], has_key: false, enabled: true,
        };
        let cancel = CancellationToken::new();
        let msgs = vec![json!({"role":"user","content":"hi"})];
        let c = stream_chat_guarded(&st, &provider, "m", &msgs, &[], &cancel, |_| {}).await.unwrap();
        assert!(c.content.is_empty() && c.tool_calls.is_empty());
        let c2 = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(300)).await;
            c2.cancel();
        });
        let started = std::time::Instant::now();
        let err = stream_chat(&st, &provider, "m", &msgs, &[], &cancel, |_| {}).await.unwrap_err();
        assert_eq!(err.to_string(), "cancelled");
        assert!(started.elapsed() < Duration::from_secs(5));
    }
}
