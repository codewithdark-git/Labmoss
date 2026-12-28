//! The app window only ever shows the app. Content inside it (a link in a model answer, a
//! diagram, a README preview, a page the agent fetched) can never take the window somewhere
//! else: a navigation to anything but the app's own origin is refused, and an http(s) one is
//! opened in the system browser instead, which is what a click on a web link means.

use tauri::{plugin::TauriPlugin, Runtime};
use url::Url;

/// True for the app's own pages: the bundled frontend, the dev server, and in-page documents
/// (blob: PDFs and pictures in the Files viewer, about:blank frames).
pub fn allowed(url: &Url) -> bool {
    match url.scheme() {
        "tauri" | "blob" | "about" => true,
        "http" | "https" => match url.host_str() {
            Some("tauri.localhost") => true,
            // The dev server (tauri.conf.json devUrl), only when the app loads it: `tauri dev`,
            // debug or --release. A built app (custom protocol) never allows it.
            Some("localhost") | Some("127.0.0.1") => tauri::is_dev() && url.port() == Some(1430),
            _ => false,
        },
        _ => false,
    }
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    tauri::plugin::Builder::new("nav-guard")
        .on_navigation(|_webview, url| {
            if allowed(url) {
                return true;
            }
            if matches!(url.scheme(), "http" | "https") {
                let _ = tauri_plugin_opener::open_url(url.as_str(), None::<&str>);
            }
            false
        })
        .build()
}

#[cfg(test)]
mod tests {
    use super::allowed;
    use url::Url;

    fn ok(s: &str) -> bool {
        allowed(&Url::parse(s).unwrap())
    }

    #[test]
    fn app_pages_are_allowed() {
        assert!(ok("tauri://localhost/"));
        assert!(ok("http://tauri.localhost/index.html"));
        assert!(ok("https://tauri.localhost/#/chat"));
        assert!(ok("blob:http://tauri.localhost/1b2c3d"));
        assert!(ok("about:blank"));
    }

    #[test]
    fn everything_else_is_refused() {
        assert!(!ok("https://evil.example/labmoss-login"));
        assert!(!ok("http://tauri.localhost.evil.example/"));
        assert!(!ok("file:///C:/Windows/win.ini"));
        assert!(!ok("javascript:alert(1)"));
        assert!(!ok("data:text/html,<script>1</script>"));
        assert!(!ok("http://localhost:8080/"));
    }

    #[test]
    fn dev_server_only_in_dev_mode() {
        assert_eq!(ok("http://localhost:1430/"), tauri::is_dev());
        assert!(!ok("http://localhost:1431/"));
    }
}
