//! Undo the file changes of one answer. Before the agent changes a file, its earlier text is kept
//! under the answer's id, and its text after the change, so an undo can be taken back. A file that was
//! changed again afterwards is left alone, until it matches again.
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
    /// Put back as it was. Missing in what older versions wrote.
    #[serde(default)]
    undone: bool,
}

/// What an answer did to a file, from its first state to its last.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AnswerChange {
    /// Relative to the project, with forward slashes, when it is in it.
    pub path: String,
    pub added: usize,
    pub removed: usize,
    pub created: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UndoFile {
    pub path: String,
    pub created: bool,
    /// Changed again since, so it is left as it is.
    pub changed_since: bool,
    /// Put back already, so it can be done again.
    pub undone: bool,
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

/// Record a change that was made. The first state of a file in an answer is the one to go back to, unless
/// somebody else changed the file between two of the agent's edits: then undo goes back to that change.
pub fn record(data: &Path, message_id: &str, path: &Path, before: Before) -> std::io::Result<()> {
    let Some(d) = dir(data, message_id) else { return Ok(()) };
    if !d.exists() {
        prune(&data.join("undo"), KEEP - 1);
    }
    std::fs::create_dir_all(&d)?;
    let mut index = read_index(&d);
    let i = match index.iter().position(|e| e.path == path) {
        Some(i) => {
            let e = &mut index[i];
            let first = d.join(format!("{i}.before"));
            // Some(None): no file. None: it could not be read, and then the first state stays.
            let left = if e.undone && e.created {
                Some(None)
            } else {
                std::fs::read(if e.undone { first.clone() } else { d.join(format!("{i}.after")) }).ok().map(Some)
            };
            if left.is_some_and(|l| l != before.0) {
                if let Some(b) = &before.0 {
                    std::fs::write(&first, b)?;
                }
                e.created = before.0.is_none();
            }
            i
        }
        None => {
            if let Some(b) = &before.0 {
                std::fs::write(d.join(format!("{}.before", index.len())), b)?;
            }
            index.push(Entry { path: path.to_path_buf(), created: before.0.is_none(), undone: false });
            index.len() - 1
        }
    };
    std::fs::copy(path, d.join(format!("{i}.after")))?;
    index[i].undone = false;
    write_index(&d, &index)
}

/// The files of this answer that are still as the agent left them. Asked before it does something that may
/// change files without a record: a command, a restore, another agent.
pub fn untouched(data: &Path, message_id: &str) -> Vec<usize> {
    let Some(d) = dir(data, message_id) else { return Vec::new() };
    read_index(&d).iter().enumerate().filter(|(i, e)| !e.undone && matches(&d, *i, e)).map(|(i, _)| i).collect()
}

/// And after it: what changed in those files is the agent's work too, not the user's.
pub fn changed_by_agent(data: &Path, message_id: &str, files: &[usize]) {
    let Some(d) = dir(data, message_id) else { return };
    let index = read_index(&d);
    for i in files {
        let Some(e) = index.get(*i) else { continue };
        if !matches(&d, *i, e) && std::fs::metadata(&e.path).is_ok_and(|m| m.is_file() && m.len() <= MAX_BYTES) {
            let _ = std::fs::copy(&e.path, d.join(format!("{i}.after")));
        }
    }
}

fn write_index(d: &Path, index: &[Entry]) -> std::io::Result<()> {
    let tmp = d.join("index.json.tmp");
    std::fs::write(&tmp, serde_json::to_vec(index)?)?;
    std::fs::rename(&tmp, d.join("index.json"))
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

/// The file is exactly as the agent left it (or, when undone, as it was before), and still in the same
/// real folder.
fn matches(d: &Path, i: usize, e: &Entry) -> bool {
    if !e.path.parent().is_some_and(|p| p.canonicalize().is_ok_and(|c| c == p)) {
        return false;
    }
    let now = std::fs::symlink_metadata(&e.path);
    if e.undone && e.created {
        return now.is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound);
    }
    let kept = d.join(format!("{i}.{}", if e.undone { "before" } else { "after" }));
    now.is_ok_and(|m| m.is_file()) && matches!((std::fs::read(&e.path), std::fs::read(kept)), (Ok(a), Ok(b)) if a == b)
}

fn shown_path(e: &Entry) -> String {
    e.path.display().to_string().trim_start_matches(r"\\?\").to_string()
}

fn list(d: &Path) -> Vec<UndoFile> {
    read_index(d)
        .iter()
        .enumerate()
        .map(|(i, e)| UndoFile { path: shown_path(e), created: e.created, changed_since: !matches(d, i, e), undone: e.undone })
        .collect()
}

/// One way to write a path, to compare two.
fn plain(p: &str) -> String {
    p.trim().trim_start_matches(r"\\?\").replace('\\', "/").trim_end_matches('/').to_lowercase()
}

/// `only` names the file: whole, or relative to the project.
fn named(e: &Entry, only: &str, project: &str) -> bool {
    let (path, only) = (plain(&shown_path(e)), plain(only));
    path == only || path == format!("{}/{}", plain(project), only.trim_start_matches("./"))
}

/// Undo (`back`) or do again the files that match, all or only one. Returns every file as it is afterwards,
/// and the names of those that were asked for but left alone.
fn switch(d: &Path, back: bool, only: Option<&str>, project: &str) -> std::io::Result<(Vec<UndoFile>, Vec<String>)> {
    let mut index = read_index(d);
    let mut left = Vec::new();
    for i in 0..index.len() {
        let e = &index[i];
        if e.undone == back || only.is_some_and(|o| !named(e, o, project)) {
            continue;
        }
        if !matches(d, i, e) {
            left.push(shown_path(e));
            continue;
        }
        if back && e.created {
            std::fs::remove_file(&e.path)?;
        } else {
            std::fs::write(&e.path, std::fs::read(d.join(format!("{i}.{}", if back { "before" } else { "after" })))?)?;
        }
        // After each file, so that a failure at the next one does not forget this one.
        index[i].undone = back;
        write_index(d, &index)?;
    }
    Ok((list(d), left))
}

/// Lines added and removed between two texts.
fn line_counts(old: &str, new: &str) -> (usize, usize) {
    let (a, b): (Vec<&str>, Vec<&str>) = (old.lines().collect(), new.lines().collect());
    let head = a.iter().zip(&b).take_while(|(x, y)| x == y).count();
    let tail = a[head..].iter().rev().zip(b[head..].iter().rev()).take_while(|(x, y)| x == y).count();
    let (a, b) = (&a[head..a.len() - tail], &b[head..b.len() - tail]);
    if a.len().saturating_mul(b.len()) > 20_000_000 {
        return (b.len(), a.len());
    }
    // Length of the longest common subsequence.
    let mut row = vec![0usize; b.len() + 1];
    for x in a {
        let mut diagonal = 0;
        for (j, y) in b.iter().enumerate() {
            let above = row[j + 1];
            row[j + 1] = if x == y { diagonal + 1 } else { above.max(row[j]) };
            diagonal = above;
        }
    }
    let same = row[b.len()];
    (b.len() - same, a.len() - same)
}

fn changes(d: &Path, project: &str) -> Vec<AnswerChange> {
    let root = format!("{}/", plain(project));
    let text = |f: String| std::fs::read(d.join(f)).map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default();
    read_index(d)
        .iter()
        .enumerate()
        .map(|(i, e)| {
            let (added, removed) = line_counts(&if e.created { String::new() } else { text(format!("{i}.before")) }, &text(format!("{i}.after")));
            let path = shown_path(e).replace('\\', "/");
            let path = if plain(&path).starts_with(&root) { path.get(root.len()..).unwrap_or(&path).to_string() } else { path };
            AnswerChange { path, added, removed, created: e.created }
        })
        .collect()
}

const UNDID: &str = "\n\n_The user undid the file changes of this answer: ";
const LEFT: &str = "\n\n_Left as they are, because they changed again since: ";

/// The line in the answer itself, so the user sees it and the agent knows it from now on. None: all is as
/// the answer says.
fn note(files: &[UndoFile], left: &[String]) -> Option<String> {
    let names = |l: Vec<&str>| l.into_iter().map(|p| format!("`{}`", name(p))).collect::<Vec<_>>().join(", ");
    let undone: Vec<&str> = files.iter().filter(|f| f.undone).map(|f| f.path.as_str()).collect();
    let mut text = String::new();
    if !undone.is_empty() {
        text.push_str(&format!("{UNDID}{}._", names(undone)));
    }
    if !left.is_empty() {
        text.push_str(&format!("{LEFT}{}._", names(left.iter().map(String::as_str).collect())));
    }
    (!text.is_empty()).then_some(text)
}

fn name(p: &str) -> &str {
    p.rsplit(['\\', '/']).next().unwrap_or(p)
}

#[tauri::command]
pub async fn undo_files(state: State<'_, SharedState>, message_id: String) -> Result<Vec<UndoFile>, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || dir(&st.data_dir, &message_id).map(|d| list(&d)).unwrap_or_default()).await.map_err(|e| e.to_string())
}

/// Lines an answer added and removed per file, first state against last.
#[tauri::command]
pub async fn answer_changes(state: State<'_, SharedState>, message_id: String) -> Result<Vec<AnswerChange>, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        let Some(d) = dir(&st.data_dir, &message_id).filter(|d| d.is_dir()) else { return Vec::new() };
        let project: String = st
            .db
            .lock()
            .unwrap()
            .query_row(
                "SELECT p.path FROM messages m JOIN chats c ON c.id=m.chat_id JOIN projects p ON p.id=c.project_id WHERE m.id=?1",
                [&message_id],
                |r| r.get(0),
            )
            .unwrap_or_default();
        changes(&d, &project)
    })
    .await
    .map_err(|e| e.to_string())
}

/// Put files of an answer back as they were: all that match, or only `path`.
#[tauri::command]
pub async fn undo_answer(app: AppHandle, state: State<'_, SharedState>, chat_id: String, message_id: String, path: Option<String>) -> Result<Vec<UndoFile>, String> {
    turn_back(app, state.inner().clone(), chat_id, message_id, path, true).await
}

/// Take an undo back.
#[tauri::command]
pub async fn redo_answer(app: AppHandle, state: State<'_, SharedState>, chat_id: String, message_id: String, path: Option<String>) -> Result<Vec<UndoFile>, String> {
    turn_back(app, state.inner().clone(), chat_id, message_id, path, false).await
}

async fn turn_back(app: AppHandle, st: SharedState, chat_id: String, message_id: String, path: Option<String>, back: bool) -> Result<Vec<UndoFile>, String> {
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
        let project = db::get_project(&st, &chat.project_id).map_err(|e| format!("{e:#}"))?;
        crate::agents::builtin::note_project_edit(&st, &chat.project_id).map_err(|e| format!("{e:#}"))?;
        let done = switch(&d, back, path.as_deref(), &project.path);
        // Also when it stopped halfway: the answer must say what is undone now.
        let (files, left) = done.as_ref().map(|(f, l)| (f.clone(), l.clone())).unwrap_or_else(|_| (list(&d), Vec::new()));
        msg.parts.retain(|p| !matches!(p, Part::Text { text } if text.starts_with(UNDID) || text.starts_with(LEFT)));
        msg.parts.extend(note(&files, &left).map(|text| Part::Text { text }));
        db::save_message(&st, &msg).map_err(|e| format!("{e:#}"))?;
        let _ = app.emit("chat://update", &msg);
        done.map_err(|e| format!("Could not {} everything: {e}", if back { "undo" } else { "redo" }))?;
        Ok(files)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup() -> (PathBuf, PathBuf) {
        let root = std::env::temp_dir().join(format!("lf-undo-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&root).unwrap();
        let root = root.canonicalize().unwrap();
        (root.clone(), root.join("data"))
    }
    fn change(data: &Path, p: &Path, text: &str) {
        let old = before(p).unwrap();
        std::fs::write(p, text).unwrap();
        record(data, "msg_1", p, old).unwrap();
    }
    fn text(p: &Path) -> String {
        std::fs::read_to_string(p).unwrap()
    }

    #[test]
    fn puts_files_back_and_leaves_later_changes() {
        let (root, data) = setup();
        let (a, b, c) = (root.join("a.py"), root.join("new.py"), root.join("c.py"));
        std::fs::write(&a, "one").unwrap();
        std::fs::write(&c, "c1").unwrap();
        for (p, t) in [(&a, "two"), (&a, "three"), (&b, "made"), (&c, "c2")] {
            change(&data, p, t);
        }
        std::fs::write(&c, "mine").unwrap();
        let d = dir(&data, "msg_1").unwrap();
        let state = |d: &Path| list(d).iter().map(|f| (f.created, f.changed_since, f.undone)).collect::<Vec<_>>();
        assert_eq!(state(&d), vec![(false, false, false), (true, false, false), (false, true, false)]);
        let (files, left) = switch(&d, true, None, "").unwrap();
        assert_eq!((text(&a).as_str(), b.exists(), text(&c).as_str()), ("one", false, "mine"));
        assert_eq!(left.len(), 1);
        let said = note(&files, &left).unwrap();
        assert!(said.contains("undid the file changes of this answer: `a.py`, `new.py`.") && said.contains("changed again since: `c.py`"), "{said}");
        // The one left alone matches again: it can be undone now.
        std::fs::write(&c, "c2").unwrap();
        switch(&d, true, None, "").unwrap();
        assert_eq!(text(&c), "c1");
        // And everything done again.
        let (files, left) = switch(&d, false, None, "").unwrap();
        assert_eq!((text(&a).as_str(), text(&b).as_str(), text(&c).as_str()), ("three", "made", "c2"));
        assert!(note(&files, &left).is_none());
        assert!(dir(&data, "../x").is_none());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn undo_keeps_what_the_user_changed_during_the_answer() {
        let (root, data) = setup();
        let (a, b, c) = (root.join("a.py"), root.join("b.py"), root.join("c.py"));
        std::fs::write(&a, "one").unwrap();
        change(&data, &a, "two");
        std::fs::write(&a, "two, and mine").unwrap();
        change(&data, &a, "two, mine and more");
        // Made by the agent, then changed by the user: undo must not remove it.
        change(&data, &b, "made");
        std::fs::write(&b, "made, and mine").unwrap();
        change(&data, &b, "made again");
        // Removed by the user, then made again by the agent.
        std::fs::write(&c, "old").unwrap();
        change(&data, &c, "new");
        std::fs::remove_file(&c).unwrap();
        change(&data, &c, "newer");
        let d = dir(&data, "msg_1").unwrap();
        let (_, left) = switch(&d, true, None, "").unwrap();
        assert_eq!((text(&a).as_str(), text(&b).as_str(), c.exists(), left.len()), ("two, and mine", "made, and mine", false, 0));
        // Changed again after an undo: that undo is the state to go back to.
        change(&data, &a, "three");
        switch(&d, true, None, "").unwrap();
        assert_eq!(text(&a), "two, and mine");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_command_of_the_agent_is_not_taken_for_the_user() {
        let (root, data) = setup();
        let (a, b, c) = (root.join("a.py"), root.join("b.py"), root.join("c.py"));
        std::fs::write(&a, "one").unwrap();
        std::fs::write(&c, "old").unwrap();
        change(&data, &a, "x=1");
        change(&data, &b, "y=1");
        change(&data, &c, "new");
        std::fs::write(&c, "new, and mine").unwrap();
        // A formatter goes over all of them.
        let files = untouched(&data, "msg_1");
        assert_eq!(files, vec![0, 1]);
        for (p, t) in [(&a, "x = 1"), (&b, "y = 1"), (&c, "new,  and mine")] {
            std::fs::write(p, t).unwrap();
        }
        changed_by_agent(&data, "msg_1", &files);
        change(&data, &a, "x = 2");
        change(&data, &b, "y = 2");
        // The kept text cannot be read: the first state stays.
        std::fs::remove_file(dir(&data, "msg_1").unwrap().join("0.after")).unwrap();
        change(&data, &a, "x = 3");
        let d = dir(&data, "msg_1").unwrap();
        let (_, left) = switch(&d, true, None, "").unwrap();
        assert_eq!((text(&a).as_str(), b.exists(), text(&c).as_str(), left.len()), ("one", false, "new,  and mine", 1));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn one_file_at_a_time_and_never_over_newer_text() {
        let (root, data) = setup();
        let (a, b) = (root.join("a.py"), root.join("b.py"));
        change(&data, &a, "a");
        change(&data, &b, "b");
        let d = dir(&data, "msg_1").unwrap();
        let project = root.display().to_string().trim_start_matches(r"\\?\").to_string();
        switch(&d, true, Some("a.py"), &project).unwrap();
        assert!(!a.exists() && b.exists());
        // The path as the list gives it.
        switch(&d, true, Some(&list(&d)[1].path), &project).unwrap();
        assert!(!b.exists());
        // The user made a file of that name since: redo leaves it.
        std::fs::write(&a, "mine").unwrap();
        let (files, left) = switch(&d, false, None, &project).unwrap();
        assert_eq!((text(&a).as_str(), text(&b).as_str(), left.len()), ("mine", "b", 1));
        assert!(files[0].undone && files[0].changed_since && !files[1].undone);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn what_older_versions_kept_still_reads() {
        let (root, data) = setup();
        let a = root.join("a.py");
        change(&data, &a, "a");
        let d = dir(&data, "msg_1").unwrap();
        std::fs::write(d.join("index.json"), serde_json::json!([{ "path": a, "created": true }]).to_string()).unwrap();
        assert_eq!(list(&d).iter().map(|f| (f.changed_since, f.undone)).collect::<Vec<_>>(), vec![(false, false)]);
        switch(&d, true, None, "").unwrap();
        assert!(!a.exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn lines_are_counted_from_the_first_state_to_the_last() {
        let (root, data) = setup();
        let (a, b) = (root.join("a.py"), root.join("sub.py"));
        std::fs::write(&a, "1\n2\n3\n").unwrap();
        // The same line three times: one line changed, not three.
        for t in ["1\nx\n3\n", "1\ny\n3\n", "1\nz\n3\n4\n"] {
            change(&data, &a, t);
        }
        change(&data, &b, "a\nb\n");
        let project = root.display().to_string().trim_start_matches(r"\\?\").to_string();
        let c = |path: &str, added, removed, created| AnswerChange { path: path.into(), added, removed, created };
        assert_eq!(changes(&dir(&data, "msg_1").unwrap(), &project), vec![c("a.py", 2, 1, false), c("sub.py", 2, 0, true)]);
        assert_eq!(line_counts("a\nb\nc", "a\nc\nb"), (1, 1));
        assert_eq!(line_counts("same", "same"), (0, 0));
        let _ = std::fs::remove_dir_all(&root);
    }
}
