//! What the agent changed in a project's files, so an AutoResearch loop can go back to the version a run
//! used. Nothing is copied when a run starts: only the text of a file the agent changes is kept, before and
//! after the change. A run notes its place in this list, and going back undoes what came after it.
//!
//! Files: `<data>/code_history/<project>/index.jsonl` and one file per distinct text, named by its hash.
use std::collections::{BTreeMap, HashSet};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

const MAX_FILE: u64 = 5 * 1024 * 1024;

/// Two chats of one project may write at the same moment.
static LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Change {
    n: u64,
    /// Relative to the project folder, with forward slashes.
    path: String,
    /// Hash of the text; None = there was no such file.
    before: Option<String>,
    after: Option<String>,
}

fn dir(data: &Path, project_id: &str) -> Result<PathBuf> {
    if project_id.is_empty() || !project_id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
        bail!("invalid project id");
    }
    Ok(data.join("code_history").join(project_id))
}

fn read(d: &Path) -> Vec<Change> {
    let text = std::fs::read_to_string(d.join("index.jsonl")).unwrap_or_default();
    // A line cut off by a crash is left out.
    text.lines().filter_map(|l| serde_json::from_str(l).ok()).collect()
}

fn hash(b: &[u8]) -> String {
    Sha256::digest(b).iter().take(16).map(|x| format!("{x:02x}")).collect()
}

/// The file now: Ok(None) = it does not exist.
fn content(p: &Path) -> Result<Option<Vec<u8>>> {
    match std::fs::metadata(p) {
        Ok(m) if !m.is_file() || m.len() > MAX_FILE => bail!("{} is not a file of at most {} MB", p.display(), MAX_FILE / 1024 / 1024),
        Ok(_) => Ok(Some(std::fs::read(p)?)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

fn keep(d: &Path, text: &Option<Vec<u8>>) -> Result<Option<String>> {
    let Some(b) = text else { return Ok(None) };
    let h = hash(b);
    let to = d.join(&h);
    if !to.is_file() {
        let tmp = d.join(format!("{h}.tmp"));
        std::fs::write(&tmp, b)?;
        std::fs::rename(&tmp, &to)?;
    }
    Ok(Some(h))
}

/// The real path. A file that is gone is named through its folder.
fn canonical(p: &Path) -> PathBuf {
    let gone = || Some(p.parent()?.canonicalize().ok()?.join(p.file_name()?));
    p.canonicalize().ok().or_else(gone).unwrap_or_else(|| p.to_path_buf())
}

/// The place in the list right now. A run that starts keeps it.
pub fn now(data: &Path, project_id: &str) -> u64 {
    dir(data, project_id).map(|d| read(&d).last().map_or(0, |c| c.n)).unwrap_or(0)
}

/// Note a change that was just written. `before` is the text it replaced. Files outside the project are not kept.
pub fn record(data: &Path, project_id: &str, root: &Path, path: &Path, before: &Option<Vec<u8>>) -> Result<()> {
    let Ok(rel) = canonical(path).strip_prefix(canonical(root)).map(|r| r.to_string_lossy().replace('\\', "/")) else { return Ok(()) };
    let after = content(path)?;
    if &after == before {
        return Ok(());
    }
    let _l = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let d = dir(data, project_id)?;
    std::fs::create_dir_all(&d)?;
    let c = Change { n: read(&d).last().map_or(0, |c| c.n) + 1, path: rel, before: keep(&d, before)?, after: keep(&d, &after)? };
    let mut f = std::fs::OpenOptions::new().create(true).append(true).open(d.join("index.jsonl"))?;
    writeln!(f, "{}", serde_json::to_string(&c)?)?;
    Ok(())
}

/// Files changed since `at`: what each held then, and what the agent last wrote.
fn since(d: &Path, at: u64) -> BTreeMap<String, (Option<String>, Option<String>)> {
    let mut out: BTreeMap<String, (Option<String>, Option<String>)> = BTreeMap::new();
    for c in read(d).into_iter().filter(|c| c.n > at) {
        out.entry(c.path).and_modify(|e| e.1 = c.after.clone()).or_insert((c.before, c.after));
    }
    out
}

/// Whether a file the agent changed since `at` holds something else now than it did then.
pub fn differs(data: &Path, project_id: &str, root: &Path, at: u64) -> bool {
    let Ok(d) = dir(data, project_id) else { return false };
    since(&d, at).iter().any(|(p, (then, last))| {
        let now = content(&root.join(p)).ok().flatten().map(|b| hash(&b));
        // One the user changed is theirs, and going back leaves it alone.
        now != *then && now == *last
    })
}

#[derive(Debug, Default, PartialEq)]
pub struct Restored {
    pub back: Vec<String>,
    pub removed: Vec<String>,
    /// Changed by someone else since the agent's last edit, so left as they are.
    pub left: Vec<String>,
}

/// Put the files the agent changed since `at` back to what they held then. Going back is itself in the
/// list, so a later version can be reached again.
pub fn restore(data: &Path, project_id: &str, root: &Path, at: u64) -> Result<Restored> {
    let d = dir(data, project_id)?;
    let mut out = Restored::default();
    for (rel, (then, last)) in since(&d, at) {
        let p = root.join(&rel);
        // The folder may have been replaced by a link since.
        let inside = p.parent().is_some_and(|x| !x.exists() || canonical(x).starts_with(canonical(root)));
        let now = content(&p).ok();
        let now_hash = now.as_ref().and_then(|n| n.as_ref().map(|b| hash(b)));
        if now.is_some() && now_hash == then {
            continue;
        }
        let Some(before) = now.filter(|_| inside && now_hash == last) else {
            out.left.push(rel);
            continue;
        };
        match &then {
            Some(h) => {
                let text = std::fs::read(d.join(h)).with_context(|| format!("the earlier text of {rel} is missing"))?;
                if let Some(x) = p.parent() {
                    std::fs::create_dir_all(x)?;
                }
                std::fs::write(&p, text)?;
                out.back.push(rel);
            }
            None => {
                std::fs::remove_file(&p)?;
                out.removed.push(rel);
            }
        }
        record(data, project_id, root, &p, &before)?;
    }
    Ok(out)
}

/// The settings a run reads from JSON files. They are no part of the code mark, because runs write their
/// results as JSON too; a changed settings file is another experiment all the same.
pub fn settings_mark(root: &Path, command: &str) -> String {
    let command = command.to_lowercase();
    let mut seen = HashSet::new();
    let mut h = Sha256::new();
    let mut files: Vec<PathBuf> = walkdir::WalkDir::new(root)
        .into_iter()
        .filter_entry(|e| !crate::compute::is_data_or_skipped_dir(e))
        .flatten()
        .take(crate::compute::CODE_MAX_ENTRIES)
        .filter(|e| e.file_type().is_file() && e.metadata().is_ok_and(|m| m.len() <= crate::compute::CODE_MAX_FILE))
        .filter(|e| {
            let n = e.file_name().to_string_lossy().to_lowercase();
            n.ends_with(".json") && (["config", "param", "arg", "setting"].iter().any(|w| n.contains(w)) || command.contains(&n))
        })
        .map(|e| e.into_path())
        .collect();
    files.sort();
    for p in files {
        if seen.insert(p.clone()) {
            h.update(p.strip_prefix(root).unwrap_or(&p).to_string_lossy().as_bytes());
            h.update([0]);
            h.update(std::fs::read(&p).unwrap_or_default());
            h.update([0]);
        }
    }
    h.finalize().iter().take(12).map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn goes_back_to_a_run_and_leaves_the_users_edits() {
        let base = std::env::temp_dir().join(format!("lf-hist-{}", uuid::Uuid::new_v4().simple()));
        let (data, root) = (base.join("data"), base.join("proj"));
        std::fs::create_dir_all(&root).unwrap();
        let put = |name: &str, text: &str| {
            let p = root.join(name);
            let before = content(&p).unwrap();
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(&p, text).unwrap();
            record(&data, "prj_1", &root, &p, &before).unwrap();
        };
        let get = |name: &str| std::fs::read_to_string(root.join(name)).ok();
        std::fs::write(root.join("train.py"), "v0").unwrap();
        std::fs::write(root.join("big_untouched.csv"), "data").unwrap();
        assert_eq!(now(&data, "prj_1"), 0);
        put("train.py", "best");
        let best = now(&data, "prj_1");
        assert!(!differs(&data, "prj_1", &root, best));
        put("train.py", "worse");
        put("train.py", "worst");
        put("src/extra.py", "new");
        put("notes.py", "agent");
        std::fs::write(root.join("notes.py"), "the user's").unwrap();
        assert!(differs(&data, "prj_1", &root, best));
        let worst = now(&data, "prj_1");
        let r = restore(&data, "prj_1", &root, best).unwrap();
        assert_eq!((r.back, r.removed, r.left), (vec!["train.py".into()], vec!["src/extra.py".into()], vec!["notes.py".to_string()]));
        assert_eq!((get("train.py").as_deref(), get("src/extra.py"), get("notes.py").as_deref()), (Some("best"), None, Some("the user's")));
        assert!(!differs(&data, "prj_1", &root, best));
        // The other way again.
        restore(&data, "prj_1", &root, worst).unwrap();
        assert_eq!((get("train.py").as_deref(), get("src/extra.py").as_deref()), (Some("worst"), Some("new")));
        restore(&data, "prj_1", &root, 0).unwrap();
        assert_eq!(get("train.py").as_deref(), Some("v0"));
        // Only what was changed is kept, never the folder.
        assert!(!std::fs::read_dir(data.join("code_history/prj_1")).unwrap().flatten().any(|f| std::fs::read(f.path()).unwrap() == b"data"));
        let _ = std::fs::remove_dir_all(base);
    }

    #[test]
    fn a_settings_file_counts_and_a_result_does_not() {
        let root = std::env::temp_dir().join(format!("lf-set-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("config.json"), "1").unwrap();
        let a = settings_mark(&root, "python train.py");
        std::fs::write(root.join("results.json"), "x").unwrap();
        assert_eq!(settings_mark(&root, "python train.py"), a);
        std::fs::write(root.join("config.json"), "2").unwrap();
        assert_ne!(settings_mark(&root, "python train.py"), a);
        let _ = std::fs::remove_dir_all(root);
    }
}
