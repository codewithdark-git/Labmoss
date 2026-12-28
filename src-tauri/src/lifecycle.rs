//! Opening and closing the app.
//!
//! Closing: work on this PC ends with Labmoss. With local runs or agent turns active the
//! window asks first; quitting stops them and records why. A crash or a Windows shutdown is
//! covered by the job object in `proc` (the children end with the process) and by `recover`
//! at the next start.
//!
//! Opening: nothing starts by itself. Turns cut off by the last close are marked
//! interrupted and their chats show as paused until the user sends a message.
use std::sync::atomic::{AtomicBool, Ordering};

use rusqlite::params;
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

use crate::chats;
use crate::compute::{self, Run};
use crate::db::{self, Part};
use crate::state::{AppState, SharedState};

static QUITTING: AtomicBool = AtomicBool::new(false);
static ASKING: AtomicBool = AtomicBool::new(false);

/// The app is shutting down: no new turns or runs may start.
pub fn quitting() -> bool {
    QUITTING.load(Ordering::SeqCst)
}

pub const INTERRUPTED: &str = "Labmoss was closed while the agent was working";
const STEP_INTERRUPTED: &str = "Interrupted: Labmoss was closed before this step finished. Its result is unknown.";

// ---------- closing ----------

fn active_local_runs(st: &SharedState) -> Vec<Run> {
    compute::list_active_runs(st).unwrap_or_default().into_iter().filter(|r| r.backend == "local").collect()
}

/// What quitting would stop, as a sentence, or None when nothing is active. `unsent` are Kaggle
/// runs still waiting or being sent from here: they end with the app, the sent ones do not.
fn close_question(runs: usize, turns: usize, unsent: usize, kaggle: usize) -> Option<String> {
    let count = |n: usize, one: &str, many: &str| if n == 1 { format!("1 {one}") } else { format!("{n} {many}") };
    let mut what = Vec::new();
    if runs > 0 {
        what.push(count(runs, "run on this PC", "runs on this PC"));
    }
    if unsent > 0 {
        what.push(count(unsent, "Kaggle run that is not sent yet", "Kaggle runs that are not sent yet"));
    }
    if turns > 0 {
        what.push(count(turns, "chat where the agent is working", "chats where the agent is working"));
    }
    if what.is_empty() {
        return None;
    }
    let mut s = format!("Quitting now stops {}. Nothing restarts by itself when you open Labmoss again.", what.join(" and "));
    if kaggle > 0 {
        s.push_str(" Runs already on Kaggle keep going.");
    }
    Some(s)
}

/// Window close request. Returns true when the close must be held back (a dialog is asking).
pub fn on_close_requested(app: &AppHandle) -> bool {
    if quitting() {
        return false;
    }
    let st = app.state::<SharedState>().inner().clone();
    let (kaggle, unsent): (Vec<Run>, Vec<Run>) = compute::list_active_runs(&st).unwrap_or_default().into_iter()
        .filter(|r| r.backend == "kaggle").partition(compute::kaggle::sent);
    let turns = st.turns.lock().unwrap().len();
    let Some(question) = close_question(active_local_runs(&st).len(), turns, unsent.len(), kaggle.len()) else { return false };
    if ASKING.swap(true, Ordering::SeqCst) {
        return true; // already asking
    }
    let handle = app.clone();
    let mut dialog = app
        .dialog()
        .message(question)
        .title("Quit Labmoss?")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom("Stop and quit".into(), "Keep open".into()));
    if let Some(w) = app.get_webview_window("main") {
        dialog = dialog.parent(&w);
    }
    dialog.show(move |quit| {
        ASKING.store(false, Ordering::SeqCst);
        if quit {
            // Stopping process trees blocks for a moment; not on the UI thread.
            std::thread::spawn(move || {
                stop_everything(&handle);
                handle.exit(0);
            });
        }
    });
    true
}

/// Stop local work and record it. Runs once, whichever way the app exits.
pub fn stop_everything(app: &AppHandle) {
    if QUITTING.swap(true, Ordering::SeqCst) {
        return;
    }
    let Some(st) = app.try_state::<SharedState>().map(|s| s.inner().clone()) else { return };
    for r in active_local_runs(&st) {
        compute::local::stop_for_quit(app, &st, &r);
    }
    let running: Vec<String> = st.turns.lock().unwrap().keys().cloned().collect();
    for chat_id in running {
        chats::stop_turn(&st, &chat_id);
    }
    // The turns cannot finish their own bookkeeping any more.
    recover_turns(&st);
    crate::term::close_all();
}

// ---------- opening ----------

/// Mark turns that were cut off, and restore the paused state of chats that still wait for
/// the user. Call at start, before anything else touches runs or chats.
pub fn recover(st: &SharedState) {
    recover_turns(st);
    for (chat_id, message) in paused_chats(st) {
        chats::set_status_quiet(st, &chat_id, "paused", &message);
    }
}

fn recover_turns(st: &AppState) {
    let chats_hit: Vec<String> = {
        let db = st.db.lock().unwrap();
        let ids = db
            .prepare("SELECT DISTINCT chat_id FROM turn_log WHERE status='running'")
            .and_then(|mut s| s.query_map([], |r| r.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>())
            .unwrap_or_default();
        let _ = db.execute(
            "UPDATE turn_log SET status='interrupted', ended_at=?1, error=?2 WHERE status='running'",
            params![db::now_ms(), INTERRUPTED],
        );
        ids
    };
    for chat_id in chats_hit {
        let Ok(list) = db::list_messages(st, &chat_id) else { continue };
        let Some(mut m) = list.into_iter().rev().find(|m| m.role == "assistant") else { continue };
        if close_open_steps(&mut m.parts) {
            let _ = db::save_message(st, &m);
        }
    }
}

/// Steps that never finished get a final state, so the transcript and the next turn do not
/// take them for running or done.
fn close_open_steps(parts: &mut [Part]) -> bool {
    let mut changed = false;
    for p in parts.iter_mut() {
        if let Part::Tool { status, output, ended_at, .. } = p {
            match status.as_str() {
                "running" => {
                    *status = "error".into();
                    let before = output.take().filter(|o| !o.trim().is_empty());
                    *output = Some(match before {
                        Some(o) => format!("{o}\n\n{STEP_INTERRUPTED}"),
                        None => STEP_INTERRUPTED.into(),
                    });
                }
                "pending_approval" => {
                    *status = "denied".into();
                    *output = Some("Not run: Labmoss was closed before you answered.".into());
                }
                _ => continue,
            }
            *ended_at = Some(db::now_ms());
            changed = true;
        }
    }
    changed
}

/// Chats whose latest turn was interrupted or held back, with the reason.
fn paused_chats(st: &AppState) -> Vec<(String, String)> {
    let db = st.db.lock().unwrap();
    let Ok(mut stmt) = db.prepare(
        "SELECT t.chat_id, COALESCE(t.error,'') FROM turn_log t JOIN chats c ON c.id=t.chat_id
         WHERE t.status IN ('interrupted','paused')
           AND t.rowid = (SELECT x.rowid FROM turn_log x WHERE x.chat_id=t.chat_id ORDER BY x.started_at DESC, x.rowid DESC LIMIT 1)",
    ) else {
        return Vec::new();
    };
    let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)));
    rows.and_then(|it| it.collect::<rusqlite::Result<Vec<_>>>()).unwrap_or_default()
}

/// Whether the chat's latest turn was interrupted or held back (the next one resumes it).
/// Reads only this chat's latest turn (indexed by turn_log_chat).
pub fn is_paused(st: &AppState, chat_id: &str) -> bool {
    let db = st.db.lock().unwrap();
    let status: Option<String> = db
        .query_row(
            "SELECT status FROM turn_log WHERE chat_id=?1 ORDER BY started_at DESC, rowid DESC LIMIT 1",
            [chat_id],
            |r| r.get(0),
        )
        .ok();
    matches!(status.as_deref(), Some("interrupted" | "paused"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn close_question_names_what_stops() {
        assert_eq!(close_question(0, 0, 0, 2), None);
        let q = close_question(1, 0, 0, 0).unwrap();
        assert!(q.contains("1 run on this PC") && !q.contains("Kaggle"), "{q}");
        let q = close_question(2, 1, 0, 1).unwrap();
        assert!(q.contains("2 runs on this PC and 1 chat") && q.contains("already on Kaggle keep going"), "{q}");
        // Waiting to be sent: they end with the app, so closing asks.
        let q = close_question(0, 0, 2, 1).unwrap();
        assert!(q.contains("stops 2 Kaggle runs that are not sent yet") && q.contains("keep going"), "{q}");
    }

    #[test]
    fn open_steps_are_closed() {
        let tool = |status: &str, output: Option<&str>| Part::Tool {
            id: "c".into(),
            name: "run_shell".into(),
            input: "{}".into(),
            output: output.map(str::to_string),
            status: status.into(),
            started_at: Some(1),
            ended_at: None, waited_ms: None,
        };
        let mut parts = vec![tool("done", Some("ok")), tool("running", Some("epoch 1")), tool("pending_approval", None)];
        assert!(close_open_steps(&mut parts));
        assert!(matches!(&parts[0], Part::Tool { status, .. } if status == "done"));
        assert!(matches!(&parts[1], Part::Tool { status, output: Some(o), .. } if status == "error" && o.starts_with("epoch 1\n\nInterrupted")));
        assert!(matches!(&parts[2], Part::Tool { status, .. } if status == "denied"));
        assert!(!close_open_steps(&mut parts));
    }
}
