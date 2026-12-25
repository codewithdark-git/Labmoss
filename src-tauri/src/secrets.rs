//! Secrets live in Windows Credential Manager (service "LabForge"), never in the DB.
//! Keys used: "google.refresh_token", "google.client_secret", "kaggle.key",
//! "provider.<provider_id>", "agent.<agent_id>.<ENV_NAME>".
use anyhow::{Context, Result};

/// The app's first name. It stays, so that keys saved before the rename are still found.
const SERVICE: &str = "LabForge";

fn entry(key: &str) -> Result<keyring::Entry> {
    keyring::Entry::new(SERVICE, key).context("credential store unavailable")
}

pub fn set(key: &str, value: &str) -> Result<()> {
    entry(key)?.set_password(value).context("failed to save secret")
}

pub fn get(key: &str) -> Option<String> {
    entry(key).ok()?.get_password().ok()
}

pub fn has(key: &str) -> bool {
    get(key).map(|s| !s.is_empty()).unwrap_or(false)
}

static HIDDEN: std::sync::LazyLock<std::sync::RwLock<Vec<String>>> = std::sync::LazyLock::new(Default::default);

/// Never show this value again: `mask` replaces it. Call before a token is handed to a child process.
pub fn hide(value: &str) {
    let v = value.trim();
    if v.len() >= 12 && !HIDDEN.read().unwrap().iter().any(|h| h == v) {
        HIDDEN.write().unwrap().push(v.to_string());
    }
}

/// Text from a child process (logs, command output) without the tokens it was given.
pub fn mask(text: &str) -> std::borrow::Cow<'_, str> {
    let hidden = HIDDEN.read().unwrap();
    if !hidden.iter().any(|h| text.contains(h.as_str())) {
        return text.into();
    }
    let mut out = text.to_string();
    for h in hidden.iter() {
        out = out.replace(h.as_str(), "[hidden token]");
    }
    out.into()
}

#[cfg(test)]
mod tests {
    #[test]
    fn tokens_are_masked() {
        super::hide("hf_0123456789abcdef");
        super::hide("short");
        assert_eq!(super::mask("token=hf_0123456789abcdef;"), "token=[hidden token];");
        assert_eq!(super::mask("short text"), "short text");
    }
}

/// Signed links carry their access in the part after "?", so error texts keep only the address.
pub fn hide_queries(text: &str) -> String {
    static URL: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r#"(https?://[^\s?"'<>]+|\burl: /[^\s?"'<>]*)\?[^\s"'<>)]+"#).unwrap());
    URL.replace_all(text, "$1?…").into_owned()
}

pub fn delete(key: &str) {
    if let Ok(e) = entry(key) {
        let _ = e.delete_credential();
    }
}

#[cfg(test)]
mod link_tests {
    #[test]
    fn signed_links_lose_their_signature() {
        let t = super::hide_queries("404 for url: https://storage.googleapis.com/a/b.zip?X-Goog-Signature=abc&x=1 (see https://kaggle.com/x) and Max retries exceeded with url: /a/b?sig=abc");
        assert_eq!(t, "404 for url: https://storage.googleapis.com/a/b.zip?… (see https://kaggle.com/x) and Max retries exceeded with url: /a/b?…");
    }
}
