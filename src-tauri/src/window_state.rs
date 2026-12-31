//! The window comes back where it was: size, place and whether it was maximized. Kept in window.json in the
//! data folder; a place that is on no screen any more is not used.
use std::path::PathBuf;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, PhysicalPosition, PhysicalSize, WebviewWindow, Window};

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
struct Place {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    maximized: bool,
}

static LAST: Mutex<Option<Place>> = Mutex::new(None);

fn file(app: &AppHandle) -> Option<PathBuf> {
    Some(app.path().app_data_dir().ok()?.join("window.json"))
}

/// Whether enough of the title bar is on one of the screens (x, y, width, height) to grab it.
fn reachable(p: &Place, screens: &[(i32, i32, u32, u32)]) -> bool {
    screens.iter().any(|&(x, y, w, h)| {
        let left = p.x.max(x);
        let right = (p.x + p.width as i32).min(x + w as i32);
        right - left >= 200 && p.y >= y - 10 && p.y + 40 <= y + h as i32
    })
}

/// Put the window back. Call at start, before it is shown.
pub fn restore(w: &WebviewWindow) {
    let saved: Option<Place> = file(w.app_handle()).and_then(|f| std::fs::read_to_string(f).ok()).and_then(|s| serde_json::from_str(&s).ok());
    let Some(p) = saved.filter(|p| p.width >= 400 && p.height >= 300) else { return };
    let screens: Vec<_> = w.available_monitors().unwrap_or_default().iter().map(|m| (m.position().x, m.position().y, m.size().width, m.size().height)).collect();
    if reachable(&p, &screens) {
        let _ = w.set_size(PhysicalSize::new(p.width, p.height));
        let _ = w.set_position(PhysicalPosition::new(p.x, p.y));
        *LAST.lock().unwrap() = Some(p);
    }
    if p.maximized {
        let _ = w.maximize();
    }
}

/// Remember where the window is now. A maximized window keeps the size it returns to.
pub fn note(w: &Window) {
    if w.is_minimized().unwrap_or(true) {
        return;
    }
    let maximized = w.is_maximized().unwrap_or(false);
    let mut last = LAST.lock().unwrap();
    if maximized {
        if let Some(p) = last.as_mut() {
            p.maximized = true;
            return;
        }
    }
    let (Ok(pos), Ok(size)) = (w.outer_position(), w.inner_size()) else { return };
    *last = Some(Place { x: pos.x, y: pos.y, width: size.width, height: size.height, maximized });
}

pub fn save(app: &AppHandle) {
    let (Some(p), Some(f)) = (*LAST.lock().unwrap(), file(app)) else { return };
    if let Ok(s) = serde_json::to_string(&p) {
        let _ = crate::run_host::write_atomic(&f, &s);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_window_on_a_screen_that_is_gone_is_not_put_there() {
        let p = |x, y| Place { x, y, width: 1300, height: 800, maximized: false };
        let one = [(0, 0, 1920, 1080)];
        assert!(reachable(&p(100, 100), &one) && reachable(&p(-900, 0), &one));
        assert!(!reachable(&p(2000, 100), &one), "on a second screen that was unplugged");
        assert!(reachable(&p(2000, 100), &[(0, 0, 1920, 1080), (1920, 0, 1920, 1080)]));
        assert!(!reachable(&p(100, -400), &one), "its title bar cannot be reached");
    }
}
