//! Which of a provider's models really answer.
//!
//! `/models` lists everything a provider hosts, including models this key cannot use and
//! models that are not for chat. A one-token request per model tells them apart. The results
//! are stored, and the model menu leaves out what does not work.
//!
//! The checks share the request limit with the agents and always leave a slot for them.
use std::collections::{HashMap, HashSet};
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, State};
use tokio_util::sync::CancellationToken;

use crate::llm::{self, Provider};
use crate::state::SharedState;
use crate::{db, llm_guard as g};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ModelStatus {
    pub ok: bool,
    /// Why it does not work, for people.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub checked_at: i64,
    /// Down at the provider for now, not missing: asked again soon.
    #[serde(default)]
    pub temporary: bool,
    /// Whether it took a request with a tool. The agent works through tools.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tools: Option<bool>,
}

type Results = HashMap<String, ModelStatus>;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckState {
    pub provider_id: String,
    pub running: bool,
    pub done: usize,
    pub total: usize,
    /// Why the check stopped early.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// What a chat without a model of its own uses: the default model, or another one while that does not work.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_model: Option<String>,
    pub results: Results,
}

/// A stored result is trusted this long.
const FRESH_MS: i64 = 7 * 24 * 3600 * 1000;
/// A model that failed may only have been down; it gets another chance sooner.
const RETRY_FAILED_MS: i64 = 24 * 3600 * 1000;
/// The provider said it is only down for now.
const RETRY_DOWN_MS: i64 = 30 * 60 * 1000;
const ANSWER_TIMEOUT: Duration = Duration::from_secs(45);
const AT_ONCE: usize = 4;
/// Pause between checks while an agent is working, so it keeps most of the request limit.
const YIELD: Duration = Duration::from_secs(4);

/// Provider id -> (done, total) of the check that is running.
static RUNNING: LazyLock<Mutex<HashMap<String, (usize, usize)>>> = LazyLock::new(Default::default);
/// Held while the stored results are changed.
static STORE: Mutex<()> = Mutex::new(());

fn key(provider_id: &str) -> String {
    format!("llm.modelStatus.{provider_id}")
}

pub fn results(st: &SharedState, provider_id: &str) -> Results {
    db::get_setting::<Results>(st, &key(provider_id)).unwrap_or_default()
}

/// The provider's default model, or one that is known to answer when the default is known not to.
pub fn default_of(st: &SharedState, p: &Provider) -> Option<String> {
    pick_default(p, &results(st, &p.id), db::now_ms())
}

fn pick_default(p: &Provider, known: &Results, now: i64) -> Option<String> {
    let own = p.default_model.clone().filter(|m| !m.trim().is_empty())?;
    // A failure from long ago is worth another try: a provider that is not checked by itself would never get one.
    if known.get(&own).is_none_or(|s| !still_down(s, now)) {
        return Some(own);
    }
    let mut good: Vec<&String> = p.models.iter().filter(|m| !not_for_chat(m) && known.get(*m).is_some_and(|s| s.ok && s.tools != Some(false))).collect();
    // Models Labmoss knows the limits of come first: they are the common, capable ones.
    good.sort_by_key(|m| g::lookup_limits(m).is_none());
    Some(good.first().map(|m| m.to_string()).unwrap_or(own))
}

/// Another model answers instead of the chosen one.
#[derive(Debug, Clone, PartialEq)]
pub struct Swap {
    pub from: String,
    pub to: String,
    /// "is not responding"
    pub because: String,
    /// What the provider said, or what is known from before.
    pub said: String,
}

fn short(model: &str) -> &str {
    model.rsplit('/').next().unwrap_or(model)
}

impl Swap {
    pub fn title(&self) -> String {
        format!("Using {} because {} {}", short(&self.to), short(&self.from), self.because)
    }

    /// The line in the answer. The model never sees it.
    pub fn notice(&self) -> db::Part {
        let said = self.said.trim();
        let end = if said.is_empty() || said.ends_with(['.', '!', '?']) { "" } else { "." };
        db::Part::Notice {
            run_id: None,
            kind: "model".into(),
            title: self.title(),
            detail: format!("This answer was written by {}.\n{} {}.{}{said}{end}", self.to, self.from, self.because, if said.is_empty() { "" } else { " " }),
        }
    }
}

/// "270b" in "nemotron-ultra-270b": a rough order of how capable models are.
fn size(model: &str) -> u32 {
    let m = model.to_ascii_lowercase();
    m.split(|c: char| !c.is_ascii_alphanumeric()).filter_map(|w| w.strip_suffix('b')?.trim_start_matches('a').parse::<u32>().ok()).filter(|n| *n < 5000).max().unwrap_or(0)
}

/// Whether a failure that was noted still counts.
fn still_down(s: &ModelStatus, now: i64) -> bool {
    !s.ok && now - s.checked_at < if s.temporary { RETRY_DOWN_MS } else { RETRY_FAILED_MS }
}

/// The model that goes on when `tried` have failed: the default one, else the largest that is known to answer
/// and to take tools. Only from the same provider, so nothing is sent or paid elsewhere.
fn next_model(p: &Provider, known: &Results, tried: &[String], now: i64) -> Option<String> {
    let free = |m: &String| !m.trim().is_empty() && !tried.contains(m) && !not_for_chat(m);
    let no_tools = |m: &String| known.get(m).is_some_and(|s| s.tools == Some(false));
    if let Some(d) = p.default_model.as_ref().filter(|m| free(m) && !no_tools(m) && !known.get(*m).is_some_and(|s| still_down(s, now))) {
        return Some(d.clone());
    }
    let mut good: Vec<&String> = p.models.iter().filter(|m| free(m) && !no_tools(m) && known.get(*m).is_some_and(|s| s.ok)).collect();
    good.sort_by_key(|m| (g::lookup_limits(m).is_none(), std::cmp::Reverse(size(m))));
    good.first().map(|m| m.to_string())
}

/// What to do about a model that just failed: note it, and name the one that goes on.
pub fn replace(st: &SharedState, p: &Provider, model: &str, tried: &[String], e: &llm::ModelDown) -> Option<Swap> {
    if e.why == llm::DownWhy::Silent {
        store(st, &p.id, model, fails("Not responding", true));
    }
    let because = match e.why {
        llm::DownWhy::Silent => "is not responding",
        llm::DownWhy::Busy => "is taking no more requests right now",
        llm::DownWhy::Gone => "is not available on your account",
    };
    let to = next_model(p, &results(st, &p.id), tried, db::now_ms())?;
    Some(Swap { from: model.to_string(), to, because: because.into(), said: e.message.clone() })
}

/// The model a turn starts with. `chosen`: the chat's own; None: the provider's default. A chosen model that
/// failed a moment ago is not waited for again, and a default that does not work is replaced, both openly.
fn first_model(p: &Provider, known: &Results, chosen: Option<&str>, now: i64) -> Option<(String, Option<Swap>)> {
    let swap = |from: &str, to: String, s: &ModelStatus| {
        let because = if s.temporary { "is not responding" } else { "is not available" };
        let said = s.reason.clone().unwrap_or_default();
        (to.clone(), Some(Swap { from: from.to_string(), to, because: because.into(), said }))
    };
    if let Some(m) = chosen.filter(|m| !m.trim().is_empty()) {
        let bad = known.get(m).filter(|s| s.temporary && still_down(s, now));
        let other = bad.and_then(|s| next_model(p, known, &[m.to_string()], now).map(|to| swap(m, to, s)));
        return Some(other.unwrap_or((m.to_string(), None)));
    }
    let own = p.default_model.clone().filter(|m| !m.trim().is_empty())?;
    let to = pick_default(p, known, now)?;
    match known.get(&own) {
        Some(s) if to != own => Some(swap(&own, to, s)),
        _ => Some((to, None)),
    }
}

pub fn for_turn(st: &SharedState, p: &Provider, chosen: Option<&str>) -> Option<(String, Option<Swap>)> {
    first_model(p, &results(st, &p.id), chosen, db::now_ms())
}

fn store(st: &SharedState, provider_id: &str, model: &str, status: ModelStatus) {
    let _g = STORE.lock().unwrap_or_else(|e| e.into_inner());
    let mut all = results(st, provider_id);
    all.insert(model.to_string(), status);
    let _ = db::set_setting(st, &key(provider_id), &all);
}

fn works(tools: Option<bool>) -> ModelStatus {
    ModelStatus { ok: true, reason: None, checked_at: db::now_ms(), temporary: false, tools }
}

fn fails(reason: &str, temporary: bool) -> ModelStatus {
    ModelStatus { ok: false, reason: Some(reason.to_string()), checked_at: db::now_ms(), temporary, tools: None }
}

/// Forget a provider's results (it was deleted, or its address or key changed).
pub fn forget(st: &SharedState, provider_id: &str) {
    let _g = STORE.lock().unwrap_or_else(|e| e.into_inner());
    let _ = db::set_setting(st, &key(provider_id), &Value::Null);
}

/// A chat just used the model. Only a change is written.
pub fn learned(st: &SharedState, provider_id: &str, model: &str, failure: Option<&str>) {
    let known = results(st, provider_id).get(model).map(|s| s.ok);
    match failure {
        Some(why) if known != Some(false) => store(st, provider_id, model, fails(why, false)),
        None if known == Some(false) => store(st, provider_id, model, works(None)),
        _ => {}
    }
}

/// Models for other jobs than chat, by name. They are hidden without spending a request.
fn not_for_chat(model: &str) -> bool {
    let m = model.to_ascii_lowercase();
    ["embed", "rerank", "reward", "bge-", "whisper", "-tts", "parakeet", "stable-diffusion", "flux", "ocdrnet", "retriever",
        "guard", "safety", "translat", "detector", "-pii", "gliner", "jailbreak", "topic-control", "content-safety", "moderation", "clip", "-asr", "-ocr",
        "transcribe", "dall-e", "sora", "veo", "imagen", "riva-", "audio2face", "cosmos-"]
        .iter()
        .any(|w| m.contains(w))
}

#[derive(Debug, PartialEq)]
enum Verdict {
    Works,
    Fails(String),
    /// It exists, but is not running at the provider right now.
    Down,
    /// Says nothing about the model; ask again later.
    Unknown,
    /// Says nothing about the model, and every other request would end the same way.
    Stop(String),
}

fn classify(status: u16, body: &str) -> Verdict {
    let lower = body.to_lowercase();
    match status {
        200..=299 => Verdict::Works,
        // NVIDIA answers 400 for a model whose servers are down.
        400..=599 if lower.contains("degraded") => Verdict::Down,
        // It got as far as reading the parameters: the model is there.
        400 | 422 if lower.contains("max_tokens") || lower.contains("max_completion_tokens") => Verdict::Works,
        401 => Verdict::Stop("The provider refused the API key.".into()),
        402 => Verdict::Stop("The account has no credit left.".into()),
        403 => Verdict::Fails("Your key has no access to it".into()),
        404 | 410 => Verdict::Fails("Not available on your account".into()),
        400 | 405 | 415 | 422 => Verdict::Fails("Does not take chat messages".into()),
        429 => Verdict::Unknown,
        500..=599 => Verdict::Down,
        _ => Verdict::Fails(format!("Answered with HTTP {status}")),
    }
}

async fn probe(st: &SharedState, p: &Provider, model: &str, cancel: &CancellationToken) -> (Verdict, Option<bool>) {
    // Asked with a tool first; a model that refuses it is asked again without.
    let mut tools = true;
    for _ in 0..4 {
        if g::acquire(st, &p.base_url, true, cancel, |_| {}).await.is_err() {
            return (Verdict::Unknown, None);
        }
        let mut body = json!({"model": model, "messages": [{"role": "user", "content": "Hi"}], "max_tokens": 1, "stream": false});
        if tools {
            body["tools"] = json!([{"type": "function", "function": {"name": "look", "description": "Look at a file",
                "parameters": {"type": "object", "properties": {"path": {"type": "string"}}}}}]);
        }
        let mut req = st.http.post(format!("{}/chat/completions", p.base_url)).timeout(ANSWER_TIMEOUT).json(&body);
        if let Some(k) = llm::provider_key(&p.id).filter(|k| !k.is_empty()) {
            req = req.bearer_auth(k);
        }
        let resp = match req.send().await {
            Ok(r) => r,
            Err(e) if e.is_connect() => return (Verdict::Stop("No connection to the provider.".into()), None),
            Err(e) if e.is_timeout() => return (Verdict::Down, None),
            Err(_) => return (Verdict::Unknown, None),
        };
        let status = resp.status().as_u16();
        let wait = g::parse_retry_after(resp.headers().get(reqwest::header::RETRY_AFTER).and_then(|h| h.to_str().ok()));
        match classify(status, &resp.text().await.unwrap_or_default()) {
            Verdict::Unknown if status == 429 => g::hold(&p.base_url, wait.unwrap_or(Duration::from_secs(15)).min(Duration::from_secs(60))),
            // Whatever is wrong with the request, it may be the tool.
            Verdict::Fails(_) if tools && matches!(status, 400 | 415 | 422) => tools = false,
            Verdict::Works => return (Verdict::Works, Some(tools)),
            v => return (v, None),
        }
    }
    (Verdict::Unknown, None)
}

/// The models worth asking now: never checked, or checked too long ago. `again` asks every
/// model that is not known to work. Known chat models come first.
fn due(models: &[String], known: &Results, now: i64, again: bool) -> Vec<String> {
    let mut v: Vec<String> = models
        .iter()
        .filter(|m| !not_for_chat(m))
        .filter(|m| match known.get(*m) {
            None => true,
            Some(s) if s.ok => now - s.checked_at > FRESH_MS,
            Some(s) if s.temporary => again || now - s.checked_at > RETRY_DOWN_MS,
            Some(s) => again || now - s.checked_at > RETRY_FAILED_MS,
        })
        .cloned()
        .collect();
    v.sort_by_key(|m| g::lookup_limits(m).is_none());
    v
}

fn state_of(st: &SharedState, provider: &Provider, error: Option<String>) -> CheckState {
    let running = RUNNING.lock().unwrap_or_else(|e| e.into_inner()).get(&provider.id).copied();
    let mut results = results(st, &provider.id);
    for m in provider.models.iter().filter(|m| not_for_chat(m)) {
        results.insert(m.clone(), ModelStatus { checked_at: 0, ..fails("Not a chat model", false) });
    }
    let (done, total) = running.unwrap_or_default();
    CheckState { provider_id: provider.id.clone(), running: running.is_some(), done, total, error, default_model: default_of(st, provider), results }
}

/// Free to ask in bulk. Elsewhere a check costs money (or loads every model on this PC),
/// so it only runs when the user asks for it.
fn automatic(p: &Provider) -> bool {
    p.preset == "nim" || p.base_url.contains("integrate.api.nvidia.com")
}

async fn check(app: AppHandle, st: SharedState, p: Provider, todo: Vec<String>) {
    let cancel = CancellationToken::new();
    let stopped: Mutex<Option<String>> = Mutex::new(None);
    futures_util::stream::iter(todo)
        .for_each_concurrent(AT_ONCE, |model| {
            let (app, st, p, cancel, stopped) = (&app, &st, &p, &cancel, &stopped);
            async move {
                if cancel.is_cancelled() || crate::lifecycle::quitting() {
                    return;
                }
                if !st.turns.lock().unwrap().is_empty() {
                    tokio::time::sleep(YIELD * AT_ONCE as u32).await;
                }
                match probe(st, p, &model, cancel).await {
                    (Verdict::Works, tools) => store(st, &p.id, &model, works(tools)),
                    (Verdict::Fails(why), _) => store(st, &p.id, &model, fails(&why, false)),
                    (Verdict::Down, _) => store(st, &p.id, &model, fails("Not running at the provider right now", true)),
                    (Verdict::Unknown, _) => {}
                    (Verdict::Stop(why), _) => {
                        stopped.lock().unwrap().get_or_insert(why);
                        cancel.cancel();
                        return;
                    }
                }
                if let Some(r) = RUNNING.lock().unwrap_or_else(|e| e.into_inner()).get_mut(&p.id) {
                    r.0 += 1;
                }
                let _ = app.emit("models://check", state_of(st, p, None));
            }
        })
        .await;
    RUNNING.lock().unwrap_or_else(|e| e.into_inner()).remove(&p.id);
    let error = stopped.lock().unwrap().take();
    let _ = app.emit("models://check", state_of(&st, &p, error));
}

/// Start a check in the background if there is something to ask. `again` is the user's own
/// request: it also covers providers that are not checked automatically.
#[tauri::command]
pub fn check_models(app: AppHandle, state: State<'_, SharedState>, provider_id: String, again: bool) -> Result<CheckState, String> {
    let st = state.inner().clone();
    let p = llm::get_provider(&st, &provider_id).map_err(|e| format!("{e:#}"))?;
    if p.enabled && (again || automatic(&p)) {
        let todo = due(&p.models, &results(&st, &p.id), db::now_ms(), again);
        let mut running = RUNNING.lock().unwrap_or_else(|e| e.into_inner());
        if !todo.is_empty() && !running.contains_key(&p.id) {
            running.insert(p.id.clone(), (0, todo.len()));
            tauri::async_runtime::spawn(check(app, st.clone(), p.clone(), todo));
        }
    }
    Ok(state_of(&st, &p, None))
}

/// Drop results of models the provider no longer lists.
pub fn prune(st: &SharedState, provider_id: &str, models: &[String]) {
    let _g = STORE.lock().unwrap_or_else(|e| e.into_inner());
    let listed: HashSet<&String> = models.iter().collect();
    let mut all = results(st, provider_id);
    let before = all.len();
    all.retain(|m, _| listed.contains(m));
    if all.len() != before {
        let _ = db::set_setting(st, &key(provider_id), &all);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn answers_are_told_apart() {
        assert_eq!(classify(200, "{}"), Verdict::Works);
        assert_eq!(classify(400, r#"{"error":"Unsupported parameter: max_tokens"}"#), Verdict::Works);
        assert!(matches!(classify(404, r#"{"detail":"Function 'x': Not found for account"}"#), Verdict::Fails(_)));
        assert!(matches!(classify(400, r#"{"error":"model does not support chat"}"#), Verdict::Fails(_)));
        assert_eq!(classify(503, ""), Verdict::Down);
        assert_eq!(classify(400, r#"{"detail":"DEGRADED function cannot be invoked"}"#), Verdict::Down);
        assert_eq!(classify(429, ""), Verdict::Unknown);
        assert!(matches!(classify(401, ""), Verdict::Stop(_)));
    }

    fn provider() -> Provider {
        serde_json::from_value(json!({
            "id": "p", "name": "P", "preset": "nim", "baseUrl": "https://x", "defaultModel": "nvidia/default",
            "models": ["nvidia/default", "a/small-8b", "a/big-120b", "a/notools-400b", "a/unknown-500b", "a/llama-guard-900b"], "hasKey": true, "enabled": true
        }))
        .unwrap()
    }

    #[test]
    fn a_failed_model_is_followed_by_one_that_answers() {
        let p = provider();
        let now = 100 * FRESH_MS;
        let s = |ok, temporary, tools, age| ModelStatus { ok, reason: None, checked_at: now - age, temporary, tools };
        let mut known: Results = [
            ("a/small-8b".to_string(), s(true, false, Some(true), 1)),
            ("a/big-120b".to_string(), s(true, false, Some(true), 1)),
            ("a/notools-400b".to_string(), s(true, false, Some(false), 1)),
            ("a/llama-guard-900b".to_string(), s(true, false, Some(true), 1)),
        ]
        .into();
        let tried = |l: &[&str]| l.iter().map(|m| m.to_string()).collect::<Vec<_>>();
        // The default first, also when nobody has checked it yet.
        assert_eq!(next_model(&p, &known, &tried(&["a/unknown-500b"]), now).as_deref(), Some("nvidia/default"));
        // Then the largest that is known to work with tools.
        assert_eq!(next_model(&p, &known, &tried(&["nvidia/default"]), now).as_deref(), Some("a/big-120b"));
        assert_eq!(next_model(&p, &known, &tried(&["nvidia/default", "a/big-120b"]), now).as_deref(), Some("a/small-8b"));
        assert_eq!(next_model(&p, &known, &tried(&["nvidia/default", "a/big-120b", "a/small-8b"]), now), None);
        // A default that is known to be down is skipped, until it is worth another try.
        known.insert("nvidia/default".into(), s(false, true, None, 1000));
        assert_eq!(next_model(&p, &known, &tried(&["a/x"]), now).as_deref(), Some("a/big-120b"));
        known.insert("nvidia/default".into(), s(false, true, None, RETRY_DOWN_MS + 1));
        assert_eq!(next_model(&p, &known, &tried(&["a/x"]), now).as_deref(), Some("nvidia/default"));
        assert!(size("meta/llama-3.1-405b-instruct") > size("qwen/qwen3-next-80b-a3b") && size("nvidia/default") == 0);
    }

    #[test]
    fn a_turn_says_when_another_model_answers() {
        let p = provider();
        let now = 100 * FRESH_MS;
        let bad = |temporary, age| ModelStatus { ok: false, reason: Some("Not responding".into()), checked_at: now - age, temporary, tools: None };
        let mut known: Results = [("a/big-120b".to_string(), works(Some(true)))].into();
        assert_eq!(first_model(&p, &known, None, now), Some(("nvidia/default".into(), None)));
        assert_eq!(first_model(&p, &known, Some("a/small-8b"), now), Some(("a/small-8b".into(), None)));
        known.insert("nvidia/default".into(), bad(true, 1000));
        let (m, swap) = first_model(&p, &known, None, now).unwrap();
        let swap = swap.unwrap();
        assert_eq!((m.as_str(), swap.title().as_str()), ("a/big-120b", "Using big-120b because default is not responding"));
        let db::Part::Notice { kind, detail, .. } = swap.notice() else { panic!() };
        assert!(kind == "model" && detail.contains("a/big-120b") && detail.contains("nvidia/default is not responding. Not responding."), "{detail}");
        // The chat's own model: only a failure of a moment ago counts.
        known.insert("a/small-8b".into(), bad(true, 1000));
        assert_eq!(first_model(&p, &known, Some("a/small-8b"), now).unwrap().0, "a/big-120b");
        known.insert("a/small-8b".into(), bad(true, RETRY_DOWN_MS + 1));
        assert_eq!(first_model(&p, &known, Some("a/small-8b"), now).unwrap(), ("a/small-8b".into(), None));
        // The user picked a model that a check called unfit: it is asked.
        known.insert("a/small-8b".into(), bad(false, 1000));
        assert_eq!(first_model(&p, &known, Some("a/small-8b"), now).unwrap(), ("a/small-8b".into(), None));
    }

    #[test]
    fn only_what_is_due_is_asked() {
        let models: Vec<String> = ["acme/new", "meta/llama-3.3-70b-instruct", "nvidia/nv-embed-v1", "a/ok", "a/old", "a/bad"].map(String::from).to_vec();
        let now = 100 * FRESH_MS;
        let s = |ok, age| ModelStatus { ok, reason: None, checked_at: now - age, temporary: false, tools: None };
        let known: Results =
            [("a/ok".to_string(), s(true, 1000)), ("a/old".to_string(), s(true, FRESH_MS + 1)), ("a/bad".to_string(), s(false, 1000))].into();
        assert_eq!(due(&models, &known, now, false), ["meta/llama-3.3-70b-instruct", "acme/new", "a/old"]);
        assert_eq!(due(&models, &known, now, true), ["meta/llama-3.3-70b-instruct", "acme/new", "a/old", "a/bad"]);
        // A model that was only down is asked again soon.
        let mut known = known;
        known.insert("a/bad".into(), ModelStatus { temporary: true, ..s(false, RETRY_DOWN_MS + 1) });
        assert!(due(&models, &known, now, false).contains(&"a/bad".to_string()));
    }

    #[test]
    fn a_default_that_does_not_work_is_replaced() {
        let p: Provider = serde_json::from_value(json!({
            "id": "p", "name": "P", "preset": "nim", "baseUrl": "https://x", "defaultModel": "a/default",
            "models": ["a/default", "a/notools", "a/good", "acme/safety-guard"], "hasKey": true, "enabled": true
        }))
        .unwrap();
        let mut known = Results::new();
        assert_eq!(pick_default(&p, &known, db::now_ms()).as_deref(), Some("a/default"));
        known.insert("a/default".into(), fails("gone", false));
        // Nothing better is known yet.
        assert_eq!(pick_default(&p, &known, db::now_ms()).as_deref(), Some("a/default"));
        known.insert("a/notools".into(), works(Some(false)));
        known.insert("acme/safety-guard".into(), works(Some(true)));
        known.insert("a/good".into(), works(Some(true)));
        assert_eq!(pick_default(&p, &known, db::now_ms()).as_deref(), Some("a/good"));
        assert_eq!(pick_default(&p, &known, db::now_ms() + RETRY_FAILED_MS + 1).as_deref(), Some("a/default"));
        assert!(not_for_chat("meta/llama-guard-4-12b") && !not_for_chat("meta/llama-3.3-70b-instruct"));
    }
}
