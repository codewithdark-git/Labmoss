//! Undo the file changes of one answer. Before the agent changes a file, its earlier text is kept
//! under the answer's id. A file that was changed again afterwards is left alone.
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};

use crate::db::{self, Part};
use crate::state::SharedState;

const MAX_BYTES: u64 = 5 * 1024 * 1024;
/// Answers whose changes stay undoable.
const KEEP: usize = 200;

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Entry {
    path: PathBuf,
    /// The file did not exist before.
    created: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UndoFile {
    pub path: String,
    pub created: bool,
    /// Changed again since, so it is left as it is.
    pub changed_since: bool,
}

fn dir(data: &Path, message_id: &str) -> Option<PathBuf> {
    let ok = !message_id.is_empty() && message_id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
    ok.then(|| data.join("undo").join(message_id))
}

fn read_index(d: &Path) -> Vec<Entry> {
    std::fs::read_to_string(d.join("index.json")).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}

/// What a file held before a change. None when it is too big to keep.
pub struct Before(Option<Vec<u8>>);

impl Before {
    pub fn text(&self) -> &Option<Vec<u8>> {
        &self.0
    }
}

pub fn before(path: &Path) -> Option<Before> {
    match std::fs::metadata(path) {
        Ok(m) if m.len() > MAX_BYTES || !m.is_file() => None,
        Ok(_) => std::fs::read(path).ok().map(|b| Before(Some(b))),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Some(Before(None)),
        Err(_) => None,
    }
}

/// Record a change that was made. The first state of a file in an answer is the one to go back to.
pub fn record(data: &Path, message_id: &str, path: &Path, before: Before) -> std::io::Result<()> {
    let Some(d) = dir(data, message_id) else { return Ok(()) };
    if !d.exists() {
        prune(&data.join("undo"), KEEP - 1);
    }
    std::fs::create_dir_all(&d)?;
    let mut index = read_index(&d);
    let i = match index.iter().position(|e| e.path == path) {
        Some(i) => i,
        None => {
            if let Some(b) = &before.0 {
                std::fs::write(d.join(format!("{}.before", index.len())), b)?;
            }
            index.push(Entry { path: path.to_path_buf(), created: before.0.is_none() });
            index.len() - 1
        }
    };
    std::fs::copy(path, d.join(format!("{i}.after")))?;
    std::fs::write(d.join("index.json"), serde_json::to_vec(&index)?)
}

fn prune(root: &Path, keep: usize) {
    let mut dirs: Vec<(std::time::SystemTime, PathBuf)> = std::fs::read_dir(root)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
        .filter_map(|e| Some((e.metadata().ok()?.modified().ok()?, e.path())))
        .collect();
    dirs.sort();
    let extra = dirs.len().saturating_sub(keep);
    for (_, d) in dirs.into_iter().take(extra) {
        let _ = std::fs::remove_dir_all(d);
    }
}

/// The file is exactly as the agent left it, and still in the same real folder.
fn untouched(d: &Path, i: usize, e: &Entry) -> bool {
    let same_place = e.path.parent().is_some_and(|p| p.canonicalize().is_ok_and(|c| c == p))
        && std::fs::symlink_metadata(&e.path).is_ok_and(|m| m.is_file());
    same_place && matches!((std::fs::read(&e.path), std::fs::read(d.join(format!("{i}.after")))), (Ok(a), Ok(b)) if a == b)
}

fn list(d: &Path) -> Vec<UndoFile> {
    read_index(d)
        .iter()
        .enumerate()
        .map(|(i, e)| UndoFile { path: e.path.display().to_string().trim_start_matches(r"\\?\").to_string(), created: e.created, changed_since: !untouched(d, i, e) })
        .collect()
}

/// Put the untouched files back. Returns every file, with the ones left alone marked.
fn restore(d: &Path) -> std::io::Result<Vec<UndoFile>> {
    let files = list(d);
    for ((i, e), f) in read_index(d).iter().enumerate().zip(&files) {
        if f.changed_since {
            continue;
        }
        if e.created {
            std::fs::remove_file(&e.path)?;
        } else {
            std::fs::write(&e.path, std::fs::read(d.join(format!("{i}.before")))?)?;
        }
    }
    std::fs::remove_dir_all(d)?;
    Ok(files)
}

fn name(p: &str) -> &str {
    p.rsplit(['\\', '/']).next().unwrap_or(p)
}

#[tauri::command]
pub async fn undo_files(state: State<'_, SharedState>, message_id: String) -> Result<Vec<UndoFile>, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || dir(&st.data_dir, &message_id).map(|d| list(&d)).unwrap_or_default()).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn undo_answer(app: AppHandle, state: State<'_, SharedState>, chat_id: String, message_id: String) -> Result<Vec<UndoFile>, String> {
    let st = state.inner().clone();
    if st.turns.lock().unwrap().contains_key(&chat_id) {
        return Err("The agent is working in this chat. Stop it first.".into());
    }
    tokio::task::spawn_blocking(move || {
        let mut msg = db::list_messages(&st, &chat_id)
            .map_err(|e| format!("{e:#}"))?
            .into_iter()
            .find(|m| m.id == message_id)
            .ok_or("This answer is not in the chat any more.")?;
        let d = dir(&st.data_dir, &message_id).filter(|d| d.is_dir()).ok_or("There is nothing left to undo for this answer.")?;
        // Before the first file changes: a local run after this has other code than the user last saw run.
        let chat = db::get_chat(&st, &chat_id).map_err(|e| format!("{e:#}"))?;
        crate::agents::builtin::note_project_edit(&st, &chat.project_id).map_err(|e| format!("{e:#}"))?;
        let files = restore(&d).map_err(|e| format!("Could not undo everything: {e}"))?;
        // In the answer itself, so the user sees it and the agent knows it from now on.
        let say = |changed: bool| files.iter().filter(|f| f.changed_since == changed).map(|f| format!("`{}`", name(&f.path))).collect::<Vec<_>>().join(", ");
        let (back, left) = (say(false), say(true));
        let mut text = String::new();
        if !back.is_empty() {
            text.push_str(&format!("\n\n_The user undid the file changes of this answer: {back}._"));
        }
        if !left.is_empty() {
            text.push_str(&format!("\n\n_Left as they are, because they changed again since: {left}._"));
        }
        msg.parts.push(Part::Text { text });
        db::save_message(&st, &msg).map_err(|e| format!("{e:#}"))?;
        let _ = app.emit("chat://update", &msg);
        Ok(files)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn puts_files_back_and_leaves_later_changes() {
        let root = std::env::temp_dir().join(format!("lf-undo-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&root).unwrap();
        let root = root.canonicalize().unwrap();
        let data = root.join("data");
        let (a, b, c) = (root.join("a.py"), root.join("new.py"), root.join("c.py"));
        std::fs::write(&a, "one").unwrap();
        std::fs::write(&c, "c1").unwrap();
        let change = |p: &Path, text: &str| {
            let old = before(p).unwrap();
            std::fs::write(p, text).unwrap();
            record(&data, "msg_1", p, old).unwrap();
        };
        change(&a, "two");
        change(&a, "three");
        change(&b, "made");
        change(&c, "c2");
        std::fs::write(&c, "mine").unwrap();
        let d = dir(&data, "msg_1").unwrap();
        assert_eq!(list(&d).iter().map(|f| (f.created, f.changed_since)).collect::<Vec<_>>(), vec![(false, false), (true, false), (false, true)]);
        restore(&d).unwrap();
        assert_eq!(std::fs::read_to_string(&a).unwrap(), "one");
        assert!(!b.exists());
        assert_eq!(std::fs::read_to_string(&c).unwrap(), "mine");
        assert!(!d.exists());
        assert!(dir(&data, "../x").is_none());
        let _ = std::fs::remove_dir_all(&root);
    }
}
