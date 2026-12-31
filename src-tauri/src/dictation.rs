//! Dictation: a recording from the message box goes to a speech service the user already has a key for,
//! and comes back as text. Without one, the box asks Windows for its own voice typing (Win+H).
//!
//! The key never leaves this module, the recording is never written to disk or logged, and nothing is
//! sent to a service the user has not allowed ("dictation.allowed").
use std::time::Duration;

use base64::Engine as _;
use reqwest::multipart::{Form, Part};
use serde::Serialize;
use serde_json::Value;
use tauri::State;

use crate::commands::CmdResult;
use crate::db;
use crate::state::SharedState;

const ALLOWED: &str = "dictation.allowed";
/// Five minutes of speech is about 1.2 MB; every service takes 25 MB.
const MAX_AUDIO: usize = 12 * 1024 * 1024;
/// Whisper reads at most 224 tokens of hint.
const MAX_HINT: usize = 500;
const HF_ID: &str = "huggingface";
const HF_BASE: &str = "https://router.huggingface.co/v1";

/// Services known to have `/audio/transcriptions`.
#[derive(Clone, Copy, PartialEq, Debug)]
enum Service { Groq, OpenAi, Together, OpenRouter, HuggingFace }

impl Service {
    /// By address, not by preset: a preset can be pointed at another server.
    fn of(base_url: &str) -> Option<Service> {
        let u = url::Url::parse(base_url).ok()?;
        if u.scheme() != "https" {
            return None;
        }
        match u.host_str()? {
            "api.groq.com" => Some(Service::Groq),
            "api.openai.com" => Some(Service::OpenAi),
            "api.together.xyz" | "api.together.ai" => Some(Service::Together),
            "openrouter.ai" => Some(Service::OpenRouter),
            "router.huggingface.co" => Some(Service::HuggingFace),
            _ => None,
        }
    }
    fn model(self) -> &'static str {
        match self {
            Service::Groq => "whisper-large-v3-turbo",
            // whisper-1 and the gpt-4o ones shut down on 26 February 2027.
            Service::OpenAi => "gpt-transcribe",
            Service::Together | Service::OpenRouter | Service::HuggingFace => "openai/whisper-large-v3",
        }
    }
    /// Hands the audio on to another company.
    fn passes_on(self) -> bool { matches!(self, Service::OpenRouter | Service::HuggingFace) }
    /// Best first when the user has several: quick and cheap, then direct, then through a router.
    fn rank(self) -> u8 {
        match self { Service::Groq => 0, Service::OpenAi => 1, Service::Together => 2, Service::OpenRouter => 3, Service::HuggingFace => 4 }
    }
}

struct Target { id: String, name: String, base: String, service: Service }

impl Target {
    fn host(&self) -> String {
        url::Url::parse(&self.base).ok().and_then(|u| u.host_str().map(str::to_string)).unwrap_or_default()
    }
    /// What a permission is for: the same provider at another address asks again.
    fn permission(&self) -> String { format!("{}@{}", self.id, self.host()) }
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DictationEngine {
    pub id: String, pub name: String, pub host: String, pub model: String,
    pub passes_on: bool,
    /// The user said the audio may go there.
    pub allowed: bool,
}

/// `kind` tells the page which next step to offer.
#[derive(Serialize, Debug)]
pub struct DictationError { pub kind: &'static str, pub message: String }

pub(crate) fn fail(kind: &'static str, message: impl Into<String>) -> DictationError {
    DictationError { kind, message: message.into() }
}

fn targets(providers: Vec<crate::llm::Provider>, hf: bool) -> Vec<Target> {
    let mut v: Vec<Target> = providers
        .into_iter()
        .filter(|p| p.enabled && p.has_key)
        .filter_map(|p| Some(Target { service: Service::of(&p.base_url)?, id: p.id, name: p.name, base: p.base_url }))
        .collect();
    if hf && !v.iter().any(|t| t.service == Service::HuggingFace) {
        v.push(Target { id: HF_ID.into(), name: "Hugging Face".into(), base: HF_BASE.into(), service: Service::HuggingFace });
    }
    v.sort_by_key(|t| t.service.rank());
    v
}

fn load_targets(state: State<'_, SharedState>) -> Result<Vec<Target>, String> {
    Ok(targets(crate::llm::list_providers(state)?, crate::hf::token().is_some()))
}

fn allowed(st: &SharedState) -> Vec<String> { db::get_setting(st, ALLOWED).unwrap_or_default() }

/// The configured services that can write speech down, best first.
#[tauri::command]
pub fn dictation_engines(state: State<'_, SharedState>) -> CmdResult<Vec<DictationEngine>> {
    let ok = allowed(&state);
    Ok(load_targets(state)?
        .into_iter()
        .map(|t| DictationEngine {
            allowed: ok.contains(&t.permission()),
            host: t.host(), model: t.service.model().into(), passes_on: t.service.passes_on(), id: t.id, name: t.name,
        })
        .collect())
}

/// The user's yes (or a yes taken back) to sending recordings to one service.
#[tauri::command]
pub fn dictation_allow(state: State<'_, SharedState>, engine: String, allow: bool) -> CmdResult<()> {
    let mut list = allowed(&state);
    let t = load_targets(state.clone())?.into_iter().find(|t| t.id == engine).ok_or("This provider is no longer set up.")?;
    let p = t.permission();
    list.retain(|x| *x != p);
    if allow {
        list.push(p);
    }
    db::set_setting(&state, ALLOWED, &list).map_err(|e| format!("Could not save this: {e:#}"))
}

/// Writes a recording down. `language`: codes with commas ("ur,en" for mixed speech), empty = find out.
#[tauri::command]
pub async fn dictate(
    state: State<'_, SharedState>, engine: String, audio: String, mime: String, language: String, terms: Vec<String>,
) -> Result<String, DictationError> {
    let ok = allowed(&state);
    let t = load_targets(state)
        .map_err(|e| fail("other", e))?
        .into_iter()
        .find(|t| t.id == engine)
        .ok_or_else(|| fail("key", "This provider is no longer set up. Choose another one in Settings."))?;
    if !ok.contains(&t.permission()) {
        return Err(fail("consent", format!("You have not allowed recordings to go to {} yet.", t.name)));
    }
    let key = if t.id == HF_ID { crate::hf::token() } else { crate::llm::provider_key(&t.id) };
    let key = key.filter(|k| !k.trim().is_empty()).ok_or_else(|| fail("key", format!("The key for {} is missing. Add it in Settings.", t.name)))?;
    if audio.len() / 4 * 3 > MAX_AUDIO {
        return Err(fail("size", "This recording is too long to send. Dictate it in shorter parts."));
    }
    let bytes = base64::engine::general_purpose::STANDARD.decode(audio).map_err(|_| fail("other", "The recording could not be read. Record it again."))?;
    transcribe(&t, &key, bytes, &mime, &language, &terms).await
}

/// File name for the upload; the services read the format from its ending.
fn file_name(mime: &str) -> &'static str {
    match mime.split(';').next().unwrap_or("").trim() {
        "audio/ogg" => "speech.ogg",
        "audio/mp4" => "speech.m4a",
        "audio/wav" => "speech.wav",
        _ => "speech.webm",
    }
}

/// The text fields each service takes, as its documentation has them (December 2026).
fn fields(service: Service, language: &str, terms: &[String]) -> Vec<(&'static str, String)> {
    let langs: Vec<&str> = language.split(',').map(str::trim).filter(|l| !l.is_empty()).collect();
    let mut hint = String::new();
    let mut words = Vec::new();
    for t in terms {
        let t = t.replace(['<', '>', '\r', '\n'], " ").trim().to_string();
        if t.is_empty() || hint.chars().count() + t.chars().count() + 2 > MAX_HINT {
            continue;
        }
        if !hint.is_empty() {
            hint.push_str(", ");
        }
        hint.push_str(&t);
        words.push(t);
    }
    let mut f = vec![("model", service.model().to_string()), ("response_format", "json".to_string())];
    if service == Service::OpenAi {
        f.extend(langs.iter().map(|l| ("languages[]", l.to_string())));
        f.extend(words.into_iter().map(|w| ("keywords[]", w)));
        return f;
    }
    match langs[..] {
        [one] => f.push(("language", one.to_string())),
        // Whisper takes one language; for mixed speech it finds out by itself. Together assumes English unless told.
        _ if service == Service::Together => f.push(("language", "auto".into())),
        _ => {}
    }
    if matches!(service, Service::Groq | Service::Together) && !hint.is_empty() {
        f.push(("prompt", hint));
    }
    f
}

/// No redirects: the recording goes to the address the user allowed, nowhere else.
fn client() -> &'static reqwest::Client {
    static CLIENT: once_cell::sync::Lazy<reqwest::Client> = once_cell::sync::Lazy::new(|| {
        reqwest::Client::builder()
            .user_agent(concat!("Labmoss/", env!("CARGO_PKG_VERSION")))
            .connect_timeout(Duration::from_secs(20))
            .timeout(Duration::from_secs(120))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("http client")
    });
    &CLIENT
}

async fn transcribe(t: &Target, key: &str, audio: Vec<u8>, mime: &str, language: &str, terms: &[String]) -> Result<String, DictationError> {
    let mut language = language;
    loop {
        let part = Part::bytes(audio.clone())
            .file_name(file_name(mime))
            .mime_str(mime.split(';').next().unwrap_or("audio/webm"))
            .map_err(|_| fail("other", "The recording has a format Labmoss does not know. Record it again."))?;
        let form = fields(t.service, language, terms).into_iter().fold(Form::new().part("file", part), |f, (k, v)| f.text(k, v));
        let res = client().post(format!("{}/audio/transcriptions", t.base)).bearer_auth(key).multipart(form).send().await;
        let res = res.map_err(|e| send_error(&e, &t.name))?;
        let status = res.status().as_u16();
        let body = res.text().await.map_err(|e| send_error(&e, &t.name))?;
        // A service may not know a language that was chosen (Pashto, Urdu): it can still find out by itself.
        if status == 400 && !language.is_empty() && body.to_lowercase().contains("language") {
            language = "";
            continue;
        }
        if !(200..300).contains(&status) {
            return Err(refusal(status, &body, t));
        }
        let text = serde_json::from_str::<Value>(&body).ok().and_then(|v| v["text"].as_str().map(|s| s.trim().to_string()));
        return match text {
            None => Err(fail("other", format!("{} sent an answer Labmoss could not read. Try again.", t.name))),
            Some(s) if s.is_empty() => Err(fail("silent", "Nothing was heard in the recording. Check the microphone, then try again.")),
            Some(s) => Ok(s),
        };
    }
}

fn send_error(e: &reqwest::Error, name: &str) -> DictationError {
    if e.is_timeout() {
        fail("offline", format!("{name} took too long to answer. Check your connection, then try again."))
    } else {
        fail("offline", format!("Labmoss could not reach {name}. Check your connection, then try again."))
    }
}

fn refusal(status: u16, body: &str, t: &Target) -> DictationError {
    let name = &t.name;
    match status {
        401 | 403 if t.service == Service::HuggingFace => fail("key", "Hugging Face refused the token. Give it the \"Inference Providers\" permission on huggingface.co, then try again."),
        401 | 403 => fail("key", format!("{name} refused the key. Check it in Settings, then try again.")),
        402 => fail("limit", format!("Your {name} account has no credit left. Add some, or choose Windows voice typing in Settings.")),
        413 => fail("size", format!("The recording is too long for {name}. Dictate it in shorter parts.")),
        429 => fail("limit", format!("{name} is at its limit for your account. Wait a minute, then try again.")),
        500..=599 => fail("other", format!("{name} has a problem of its own right now. Try again in a minute.")),
        _ => {
            let said = serde_json::from_str::<Value>(body).ok()
                .and_then(|v| v["error"]["message"].as_str().or(v["error"].as_str()).or(v["message"].as_str()).map(str::to_string))
                .map(|m| m.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(160).collect::<String>());
            match said.filter(|m| !m.is_empty()) {
                Some(m) => fail("other", format!("{name} did not take the recording: {m}")),
                None => fail("other", format!("{name} did not take the recording (error {status}). Try again.")),
            }
        }
    }
}

// ---------- Windows ----------

/// Opens Windows voice typing (Win+H). It types into the box that has the focus.
#[tauri::command]
pub async fn windows_voice_typing() -> CmdResult<()> {
    #[cfg(windows)]
    return win::voice_typing().await;
    #[cfg(not(windows))]
    Err("Voice typing is part of Windows.".into())
}

/// The Windows page where microphone access is turned on.
#[tauri::command]
pub fn open_microphone_settings() -> CmdResult<()> {
    if !cfg!(windows) {
        return Err("Allow the microphone for Labmoss in your system settings.".into());
    }
    tauri_plugin_opener::open_url("ms-settings:privacy-microphone", None::<&str>)
        .map_err(|_| "Open Windows Settings, then Privacy & security, Microphone.".to_string())
}

#[cfg(windows)]
mod win {
    use std::time::Duration;
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowThreadProcessId};

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct Key { vk: u16, scan: u16, flags: u32, time: u32, extra: usize }
    /// INPUT with its keyboard member; the padding is what the larger mouse member takes.
    #[repr(C)]
    #[derive(Clone, Copy)]
    pub(super) struct Input { kind: u32, key: Key, pad: [u8; 8] }

    #[link(name = "user32")]
    extern "system" {
        fn SendInput(count: u32, inputs: *const Input, size: i32) -> u32;
        fn GetAsyncKeyState(key: i32) -> i16;
    }

    const INPUT_KEYBOARD: u32 = 1;
    const KEY_UP: u32 = 2;
    const LWIN: u16 = 0x5B;
    const RWIN: u16 = 0x5C;
    const H: u16 = 0x48;
    /// Shift, Ctrl, Alt.
    const HELD: [u16; 5] = [0x10, 0x11, 0x12, LWIN, RWIN];

    fn press(vk: u16, flags: u32) -> Input {
        Input { kind: INPUT_KEYBOARD, key: Key { vk, scan: 0, flags, time: 0, extra: 0 }, pad: [0; 8] }
    }

    fn in_front() -> bool {
        let mut pid = 0u32;
        unsafe { GetWindowThreadProcessId(GetForegroundWindow(), &mut pid) };
        pid == std::process::id()
    }

    pub(super) async fn voice_typing() -> Result<(), String> {
        // Started with Ctrl+Shift+D, those keys are still down, and Windows would see Ctrl+Shift+Win+H.
        for i in 0.. {
            if !HELD.iter().any(|k| unsafe { GetAsyncKeyState(*k as i32) } < 0) {
                break;
            }
            if i > 150 {
                return Err("A key is held down. Let go of it, then try again, or press Win+H yourself.".into());
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        // The words would go into another program.
        if !in_front() {
            return Err("Labmoss is not in front. Click into the message box, then press Win+H.".into());
        }
        let keys = [press(LWIN, 0), press(H, 0), press(H, KEY_UP), press(LWIN, KEY_UP)];
        let sent = unsafe { SendInput(keys.len() as u32, keys.as_ptr(), std::mem::size_of::<Input>() as i32) };
        if sent as usize == keys.len() {
            return Ok(());
        }
        // Never leave a key down.
        let up = [press(H, KEY_UP), press(LWIN, KEY_UP)];
        unsafe { SendInput(up.len() as u32, up.as_ptr(), std::mem::size_of::<Input>() as i32) };
        Err("Windows did not open voice typing. Click into the message box, then press Win+H.".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    /// Answers each request with the next (status, body) and keeps what was sent.
    async fn server(script: Vec<(u16, &'static str)>) -> (String, Arc<Mutex<Vec<String>>>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}/v1", listener.local_addr().unwrap());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        tokio::spawn(async move {
            for (status, body) in script {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut buf = Vec::new();
                let mut tmp = [0u8; 4096];
                loop {
                    let n = sock.read(&mut tmp).await.unwrap_or(0);
                    if n == 0 { break; }
                    buf.extend_from_slice(&tmp[..n]);
                    let Some(h) = buf.windows(4).position(|w| w == b"\r\n\r\n") else { continue };
                    let head = String::from_utf8_lossy(&buf[..h]).to_lowercase();
                    let len = head.lines().find_map(|l| l.strip_prefix("content-length:")?.trim().parse::<usize>().ok()).unwrap_or(0);
                    if buf.len() >= h + 4 + len { break; }
                }
                log.lock().unwrap().push(String::from_utf8_lossy(&buf).to_string());
                let res = format!("HTTP/1.1 {status} X\r\nLocation: http://127.0.0.1:9/\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                let _ = sock.write_all(res.as_bytes()).await;
                let _ = sock.shutdown().await;
            }
        });
        (base, seen)
    }

    fn target(base: String, service: Service) -> Target { Target { id: "p".into(), name: "Groq".into(), base, service } }
    fn provider(id: &str, base: &str, has_key: bool, enabled: bool) -> crate::llm::Provider {
        crate::llm::Provider { id: id.into(), name: id.into(), preset: "custom".into(), base_url: base.into(), default_model: None, models: vec![], has_key, enabled }
    }
    fn terms() -> Vec<String> { vec!["CIFAR".into(), "LoRA".into()] }

    #[tokio::test]
    async fn dictation_sends_the_recording_and_reads_the_text() {
        let (base, seen) = server(vec![(200, r#"{"text":"  Train it for ten epochs. "}"#)]).await;
        let out = transcribe(&target(base, Service::Groq), "sk-test", b"OPUSDATA".to_vec(), "audio/webm;codecs=opus", "ur", &terms()).await.unwrap();
        assert_eq!(out, "Train it for ten epochs.");
        let req = seen.lock().unwrap()[0].clone();
        assert!(req.starts_with("POST /v1/audio/transcriptions "));
        assert!(req.to_lowercase().contains("authorization: bearer sk-test"));
        for part in ["OPUSDATA", "filename=\"speech.webm\"", "audio/webm", "whisper-large-v3-turbo", "name=\"language\"\r\n\r\nur", "name=\"prompt\"\r\n\r\nCIFAR, LoRA"] {
            assert!(req.contains(part), "missing {part}");
        }
    }

    #[tokio::test]
    async fn dictation_lets_the_service_find_a_language_it_refused() {
        let (base, seen) = server(vec![(400, r#"{"error":{"message":"Invalid language 'ps'"}}"#), (200, r#"{"text":"ok"}"#)]).await;
        assert_eq!(transcribe(&target(base, Service::Groq), "k", vec![1], "audio/webm", "ps", &[]).await.unwrap(), "ok");
        assert!(!seen.lock().unwrap()[1].contains("name=\"language\""));
    }

    #[tokio::test]
    async fn dictation_errors_are_plain_and_hold_no_key() {
        for (status, body, kind) in [(401, "{}", "key"), (429, "{}", "limit"), (402, "{}", "limit"), (413, "", "size"), (503, "", "other"), (307, "", "other"), (200, r#"{"text":" "}"#, "silent"), (200, "<html>", "other")] {
            let (base, _) = server(vec![(status, body)]).await;
            let e = transcribe(&target(base, Service::Groq), "sk-secret", vec![1], "audio/webm", "", &[]).await.unwrap_err();
            assert_eq!(e.kind, kind, "{status}");
            assert!(!e.message.contains("sk-secret"));
        }
        let e = transcribe(&target("http://127.0.0.1:1/v1".into(), Service::Groq), "k", vec![1], "audio/webm", "", &[]).await.unwrap_err();
        assert_eq!(e.kind, "offline");
    }

    #[test]
    fn dictation_fields_follow_each_service() {
        let has = |f: &[(&str, String)], k: &str, v: &str| f.iter().any(|(a, b)| *a == k && b == v);
        let f = fields(Service::OpenAi, "ur,en", &terms());
        assert!(has(&f, "languages[]", "ur") && has(&f, "languages[]", "en") && has(&f, "keywords[]", "LoRA"));
        assert!(!f.iter().any(|(k, _)| *k == "language" || *k == "prompt"));
        // Mixed speech: Whisper takes one language, so it is left to find out.
        assert!(!fields(Service::Groq, "ur,en", &[]).iter().any(|(k, _)| *k == "language"));
        assert!(has(&fields(Service::Together, "", &[]), "language", "auto"));
        let long: Vec<String> = (0..500).map(|i| format!("term{i}")).collect();
        let hint = fields(Service::Groq, "", &long).into_iter().find(|(k, _)| *k == "prompt").unwrap().1;
        assert!(hint.len() <= MAX_HINT);
    }

    #[test]
    fn dictation_uses_only_known_services_with_a_key() {
        let list = vec![
            provider("nim", "https://integrate.api.nvidia.com/v1", true, true),
            provider("router", "https://openrouter.ai/api/v1", true, true),
            provider("nokey", "https://api.openai.com/v1", false, true),
            provider("off", "https://api.openai.com/v1", true, false),
            provider("fake", "https://api.groq.com.evil.example/v1", true, true),
            provider("groq", "https://api.groq.com/openai/v1", true, true),
        ];
        let t = targets(list, true);
        assert_eq!(t.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(), ["groq", "router", HF_ID]);
        assert_eq!(t[0].permission(), "groq@api.groq.com");
        assert!(targets(vec![], false).is_empty());
    }

    #[cfg(all(windows, target_pointer_width = "64"))]
    #[test]
    fn dictation_key_event_has_the_size_windows_expects() {
        assert_eq!(std::mem::size_of::<win::Input>(), 40);
    }
}
