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
/// Kaggle's output links carry it in the path instead (`/kf/<session>/<encrypted token>`), so that piece goes too,
/// as does any JWT/JWE-shaped token. Other long path pieces (model shards, revisions, dataset names) stay readable.
pub fn hide_queries(text: &str) -> String {
    static URL: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r#"(https?://[^\s?"'<>]+|\burl: /[^\s?"'<>]*)\?[^\s"'<>)]+"#).unwrap());
    static PATH: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r#"(/kf/\d+/)[A-Za-z0-9_\-.~%=]{24,}"#).unwrap());
    static JWT: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r"\beyJ[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-.]{8,}").unwrap());
    let s = URL.replace_all(text, "$1?…");
    let s = PATH.replace_all(&s, "$1…");
    JWT.replace_all(&s, "…").into_owned()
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

    #[test]
    fn a_token_in_the_path_goes_too() {
        let tok = "eyJhbGciOiJkaXIiLCJlbmMiOiJBMTI4Q0JDLUhTMjU2In0..byDXfFvP_Dv9xfErt1ixSQ.Y58HVdj1PbRVqf9B6-ZThE4ZPr2SKw8fsHcDltn5wp6Uc";
        let t = super::hide_queries(&format!("HTTPSConnectionPool(host='www.kaggleusercontent.com', port=443): Max retries exceeded with url: /kf/389010088/{tok} (Caused by SSLError)"));
        assert_eq!(t, "HTTPSConnectionPool(host='www.kaggleusercontent.com', port=443): Max retries exceeded with url: /kf/389010088/… (Caused by SSLError)");
        let t = super::hide_queries(&format!("GET https://www.kaggleusercontent.com/kf/1/{tok}/output.zip failed"));
        assert!(!t.contains("eyJ") && t.contains("https://www.kaggleusercontent.com/kf/1/…"), "{t}");
        // A token that is not JWT-shaped goes by its place in a Kaggle output link.
        let t = super::hide_queries("url: /kf/389010088/AbCdEf0123456789_-AbCdEf0123456789xyzQ/output.zip");
        assert_eq!(t, "url: /kf/389010088/…/output.zip");
        let t = super::hide_queries("https://www.kaggleusercontent.com/kf/7/AbCdEf0123456789_-AbCdEf0123456789xyzQ");
        assert_eq!(t, "https://www.kaggleusercontent.com/kf/7/…");
        // Ordinary paths and names stay readable, long ones too.
        for ok in [
            "see https://www.kaggle.com/code/someone/lf-run-4055488b975c and /tmp/out/step_1000.pt",
            "https://huggingface.co/meta-llama/Llama-2-7b-hf/resolve/main/model-00001-of-00002.safetensors",
            "https://huggingface.co/x/y/resolve/86b5e0934494bd15c9632b12f734a8a67f723594/config.json",
            "404 for url: https://www.kaggle.com/api/v1/datasets/download/owner/my-very-long-dataset-name-for-training",
        ] {
            assert_eq!(super::hide_queries(ok), ok);
        }
    }
}
