//! The project's git state for the right panel: branch, repository, what changed since the last
//! commit, one file's changes, and a commit of everything shown. Reading never changes the repository.
use std::collections::BTreeMap;
use std::path::Path;
use std::time::Duration;

use serde::Serialize;
use tauri::State;

use crate::commands::CmdResult;
use crate::db;
use crate::state::SharedState;

const MAX_FILES: usize = 400;
const MAX_DIFF: usize = 400_000;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Change {
    /// Relative to the project folder.
    pub path: String,
    /// "added" | "modified" | "deleted" | "renamed" | "conflict"
    pub status: &'static str,
    /// None for a binary file or a new folder.
    pub added: Option<u32>,
    pub removed: Option<u32>,
    /// The name it had before a rename; a commit has to take both.
    #[serde(skip)]
    pub from: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitInfo {
    pub installed: bool,
    pub repo: bool,
    pub branch: Option<String>,
    /// "owner/name" on GitHub and the like, else the host's path.
    pub remote: Option<String>,
    pub remote_url: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub changes: Vec<Change>,
    pub added: u32,
    pub removed: u32,
    /// More files changed than are listed.
    pub more: usize,
    /// The project is a folder inside a larger repository; only its own files are listed.
    pub inside: bool,
}

async fn git(dir: &Path, args: &[&str], secs: u64) -> Result<Vec<u8>, String> {
    git_with(dir, args, &[], secs).await
}

/// The programs a repository's own configuration would run to convert its files (filter drivers),
/// switched off. Opening a project reads its state, and a folder from somewhere else must not start
/// anything by being looked at. Filters of the user's own configuration, like Git LFS, stay on.
async fn no_filters(dir: &Path) -> Result<Vec<(String, String)>, String> {
    let found = git(dir, &["config", "-z", "--show-scope", "--includes", "--name-only", "--get-regexp", r"^filter\."], 10).await;
    let out = match found {
        Ok(o) => o,
        // Nothing matches: git says so with its exit code alone.
        Err(e) if e.is_empty() => return Ok(Vec::new()),
        Err(e) => return Err(e),
    };
    Ok(filters_off(&String::from_utf8_lossy(&out)))
}

/// From "scope\0key\0…": settings that switch off each driver the repository itself defines.
fn filters_off(out: &str) -> Vec<(String, String)> {
    let f: Vec<&str> = out.split('\0').collect();
    let mut drivers: Vec<&str> = f
        .chunks_exact(2)
        .filter(|c| matches!(c[0], "local" | "worktree"))
        .filter_map(|c| c[1].rsplit_once('.').map(|(d, _)| d))
        .collect();
    drivers.sort();
    drivers.dedup();
    let one = |d: &str| [("clean", ""), ("smudge", ""), ("process", ""), ("required", "false")].map(|(k, v)| (format!("{d}.{k}"), v.to_string()));
    drivers.into_iter().flat_map(one).collect()
}

/// `config` goes in through the environment, where a name may hold any character.
async fn git_with(dir: &Path, args: &[&str], config: &[(String, String)], secs: u64) -> Result<Vec<u8>, String> {
    let program = crate::proc::which("git").ok_or("Git is not installed on this PC.")?;
    let mut c = crate::proc::command(program);
    // No file watcher the repository's configuration names is started just to look at it, and no lock
    // is taken that could get in the way of a git command the user runs.
    c.args(["-c", "safe.bareRepository=explicit", "-c", "core.fsmonitor=false", "-c", "core.quotepath=false", "--no-optional-locks"])
        .args(args)
        .current_dir(dir)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("LC_ALL", "C")
        .env("GIT_CONFIG_COUNT", config.len().to_string())
        .envs(config.iter().enumerate().flat_map(|(i, (k, v))| [(format!("GIT_CONFIG_KEY_{i}"), k), (format!("GIT_CONFIG_VALUE_{i}"), v)]))
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true);
    // Looking at a partial clone fetches its missing files, through whatever transport program the
    // repository's configuration names. Only the user's own commit (and its hooks) may reach out.
    if args.first() != Some(&"commit") {
        c.env("GIT_NO_LAZY_FETCH", "1").env("GIT_ALLOW_PROTOCOL", "none");
    }
    let out = tokio::time::timeout(Duration::from_secs(secs), c.output())
        .await
        .map_err(|_| format!("git took longer than {secs} seconds."))?
        .map_err(|e| format!("Could not start git: {e}"))?;
    if out.status.success() {
        return Ok(out.stdout);
    }
    let err = String::from_utf8_lossy(&out.stderr);
    Err(crate::secrets::mask(err.trim()).lines().take(6).collect::<Vec<_>>().join("\n"))
}

/// (label, web address) of a remote, without any user name or password it holds.
fn remote_of(url: &str) -> Option<(String, Option<String>)> {
    let url = url.trim();
    let (host, path) = if let Ok(u) = url::Url::parse(url) {
        (u.host_str()?.to_string(), u.path().to_string())
    } else {
        // git@github.com:owner/name.git
        let (h, p) = url.split_once(':')?;
        (h.rsplit('@').next()?.to_string(), p.to_string())
    };
    let path = path.trim_matches('/').trim_end_matches(".git").to_string();
    let plain = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_alphanumeric() || "-_./".contains(c));
    if !plain(&path) || !plain(&host) {
        return None;
    }
    let web = ["github.com", "gitlab.com", "bitbucket.org", "huggingface.co"].contains(&host.as_str()).then(|| format!("https://{host}/{path}"));
    Some((path, web))
}

/// `git status --porcelain=v2 --branch -z`.
fn parse_status(out: &str, prefix: &str) -> GitInfo {
    let mut g = GitInfo { installed: true, repo: true, ..Default::default() };
    let mut parts = out.split('\0');
    while let Some(l) = parts.next() {
        if let Some(h) = l.strip_prefix("# branch.") {
            match h.split_once(' ') {
                Some(("head", b)) => g.branch = Some(if b == "(detached)" { "no branch".into() } else { b.into() }),
                Some(("ab", ab)) => {
                    let mut n = ab.split(' ').filter_map(|x| x.trim_start_matches(['+', '-']).parse().ok());
                    (g.ahead, g.behind) = (n.next().unwrap_or(0), n.next().unwrap_or(0));
                }
                _ => {}
            }
            continue;
        }
        let mut from = None;
        let (status, path) = match l.as_bytes().first() {
            Some(b'?') => ("added", l.get(2..)),
            Some(b'u') => ("conflict", l.splitn(11, ' ').nth(10)),
            Some(b'1') => {
                let xy = l.get(2..4).unwrap_or("..");
                (if xy.contains('D') { "deleted" } else if xy.starts_with('A') { "added" } else { "modified" }, l.splitn(9, ' ').nth(8))
            }
            Some(b'2') => {
                // The name it had before is a field of its own.
                from = parts.next().and_then(|p| p.strip_prefix(prefix)).map(str::to_string);
                ("renamed", l.splitn(10, ' ').nth(9))
            }
            _ => continue,
        };
        let Some(path) = path.and_then(|p| p.strip_prefix(prefix)) else { continue };
        g.changes.push(Change { path: path.into(), status, added: None, removed: None, from });
    }
    g
}

/// `git diff --numstat -z`: added and removed lines by path.
fn parse_numstat(out: &str) -> BTreeMap<String, (Option<u32>, Option<u32>)> {
    let mut m = BTreeMap::new();
    let mut parts = out.split('\0');
    while let Some(l) = parts.next() {
        let mut f = l.splitn(3, '\t');
        let (Some(a), Some(d), Some(p)) = (f.next(), f.next(), f.next()) else { continue };
        // A rename has an empty path here, then the old and the new one.
        let path = if p.is_empty() {
            parts.next();
            parts.next().unwrap_or("").to_string()
        } else {
            p.to_string()
        };
        m.insert(path, (a.parse().ok(), d.parse().ok()));
    }
    m
}

/// Lines of a new file, if it is a small text file.
fn count_lines(p: &Path) -> Option<u32> {
    let m = std::fs::symlink_metadata(p).ok().filter(|m| m.is_file() && m.len() < 2_000_000)?;
    let b = std::fs::read(p).ok()?;
    if b.iter().take(8000).any(|c| *c == 0) {
        return None;
    }
    Some(if m.len() == 0 { 0 } else { b.iter().filter(|c| **c == b'\n').count() as u32 + u32::from(b.last() != Some(&b'\n')) })
}

async fn info(dir: &Path) -> Result<GitInfo, String> {
    if crate::proc::which("git").is_none() {
        return Ok(GitInfo::default());
    }
    let Ok(prefix) = git(dir, &["rev-parse", "--show-prefix"], 10).await else {
        return Ok(GitInfo { installed: true, ..Default::default() });
    };
    let prefix = String::from_utf8_lossy(&prefix).trim_end_matches(['\r', '\n']).to_string();
    if !prefix.is_empty() && git(dir, &["ls-files", "--", "."], 30).await?.is_empty() {
        return Ok(GitInfo { installed: true, ..Default::default() });
    }
    let has_commit = git(dir, &["rev-parse", "--verify", "-q", "HEAD"], 10).await.is_ok();
    let base = if has_commit { "HEAD" } else { "--cached" };
    let off = no_filters(dir).await?;
    // Submodules have a configuration of their own, so git does not look into their files.
    let diff = ["diff", "--numstat", "-z", "--ignore-submodules=dirty", "--no-ext-diff", "--no-textconv", base, "--", "."];
    let (status, stat, url) = tokio::join!(
        git_with(dir, &["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=normal", "--ignore-submodules=dirty", "--", "."], &off, 30),
        git_with(dir, &diff, &off, 30),
        git(dir, &["remote", "get-url", "origin"], 10),
    );
    let mut g = parse_status(&String::from_utf8_lossy(&status?), &prefix);
    let stat = parse_numstat(&String::from_utf8_lossy(&stat.unwrap_or_default()));
    g.inside = !prefix.is_empty();
    if let Some((name, web)) = url.ok().and_then(|u| remote_of(&String::from_utf8_lossy(&u))) {
        (g.remote, g.remote_url) = (Some(name), web);
    }
    g.changes.sort_by(|a, b| a.path.cmp(&b.path));
    g.more = g.changes.len().saturating_sub(MAX_FILES);
    g.changes.truncate(MAX_FILES);
    for c in g.changes.iter_mut() {
        (c.added, c.removed) = match stat.get(&format!("{prefix}{}", c.path)) {
            Some(n) => *n,
            None if c.status == "added" => (count_lines(&dir.join(&c.path)), Some(0)),
            None => (None, None),
        };
        g.added += c.added.unwrap_or(0);
        g.removed += c.removed.unwrap_or(0);
    }
    Ok(g)
}

fn folder(st: &SharedState, project_id: &str) -> CmdResult<std::path::PathBuf> {
    let p = db::get_project(st, project_id).map_err(|e| format!("{e:#}"))?;
    let dir = std::path::PathBuf::from(&p.path);
    if !dir.is_dir() {
        return Err(format!("The project folder {} is missing.", dir.display()));
    }
    Ok(dir)
}

#[tauri::command]
pub async fn git_info(state: State<'_, SharedState>, project_id: String) -> CmdResult<GitInfo> {
    info(&folder(state.inner(), &project_id)?).await
}

/// The changes of one file as a unified diff; a new file comes back whole, each line added.
#[tauri::command]
pub async fn git_diff(state: State<'_, SharedState>, project_id: String, path: String) -> CmdResult<String> {
    let dir = folder(state.inner(), &project_id)?;
    // Only a file git itself reports as changed, so this reads nothing else.
    let g = info(&dir).await?;
    let c = g.changes.iter().find(|c| c.path == path).ok_or("This file has no changes any more.")?;
    let has_commit = git(&dir, &["rev-parse", "--verify", "-q", "HEAD"], 10).await.is_ok();
    let spec = format!(":(literal){path}");
    let base = if has_commit { "HEAD" } else { "--cached" };
    let off = no_filters(&dir).await?;
    let out = git_with(&dir, &["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--ignore-submodules=dirty", base, "--", &spec], &off, 30).await?;
    let mut text = String::from_utf8_lossy(&out).into_owned();
    if text.is_empty() && c.status == "added" {
        if c.added.is_none() {
            return Err("There is no preview for this file.".into());
        }
        let body = std::fs::read(dir.join(&path)).map_err(|e| e.to_string())?;
        let body = String::from_utf8_lossy(&body);
        text = format!("@@ -0,0 +1,{} @@\n", body.lines().count());
        for l in body.lines() {
            text.push('+');
            text.push_str(l);
            text.push('\n');
        }
    }
    if text.len() > MAX_DIFF {
        let cut = (0..=MAX_DIFF).rev().find(|i| text.is_char_boundary(*i)).unwrap_or(0);
        text.truncate(cut);
        text.push_str("\n… the rest is left out\n");
    }
    Ok(text)
}

/// Run git on exactly these paths, given in a file: hundreds of them do not fit on a Windows command line.
async fn with_paths(dir: &Path, args: &[&str], paths: &[&str], secs: u64) -> Result<Vec<u8>, String> {
    let list = std::env::temp_dir().join(format!("labmoss-paths-{}", uuid::Uuid::new_v4().simple()));
    let text: String = paths.iter().map(|p| format!(":(literal){p}\0")).collect();
    std::fs::write(&list, text).map_err(|e| e.to_string())?;
    let from = format!("--pathspec-from-file={}", list.display());
    let mut a = args.to_vec();
    a.extend([from.as_str(), "--pathspec-file-nul"]);
    let out = git(dir, &a, secs).await;
    let _ = std::fs::remove_file(&list);
    out
}

/// Commit what the panel listed. This is the user's own commit, so hooks and filters run as in a terminal.
/// `paths` is what the user saw, so nothing that appeared since goes in.
#[tauri::command]
pub async fn git_commit(state: State<'_, SharedState>, project_id: String, message: String, paths: Vec<String>) -> CmdResult<String> {
    commit(&folder(state.inner(), &project_id)?, &message, &paths).await
}

async fn commit(dir: &Path, message: &str, paths: &[String]) -> Result<String, String> {
    let message = message.trim();
    if message.is_empty() {
        return Err("Write a message for the commit.".into());
    }
    let g = info(dir).await?;
    let chosen: Vec<&Change> = g.changes.iter().filter(|c| c.status != "conflict" && paths.contains(&c.path)).collect();
    if chosen.is_empty() {
        return Err("Nothing to commit.".into());
    }
    // Only new files need adding; `commit -- paths` takes edits, deletions and renames by itself, and
    // `add` would refuse a path that is already gone from the index.
    let new: Vec<&str> = chosen.iter().filter(|c| c.status == "added").map(|c| c.path.as_str()).collect();
    if !new.is_empty() {
        with_paths(dir, &["add", "-A"], &new, 60).await?;
    }
    let all: Vec<&str> = chosen.iter().flat_map(|c| std::iter::once(c.path.as_str()).chain(c.from.as_deref())).collect();
    with_paths(dir, &["commit", "-m", message], &all, 120).await?;
    let id = git(dir, &["rev-parse", "--short", "HEAD"], 10).await?;
    Ok(String::from_utf8_lossy(&id).trim().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remotes_lose_their_credentials() {
        let r = |u: &str| remote_of(u);
        assert_eq!(r("https://user:tok@github.com/a/b.git"), Some(("a/b".into(), Some("https://github.com/a/b".into()))));
        assert_eq!(r("git@github.com:a/b.git"), Some(("a/b".into(), Some("https://github.com/a/b".into()))));
        assert_eq!(r("https://git.example.org/x/y"), Some(("x/y".into(), None)));
        assert_eq!(r("nonsense"), None);
    }

    #[tokio::test]
    async fn reads_changes_of_a_folder_in_a_repository() {
        if crate::proc::which("git").is_none() {
            return;
        }
        let root = std::env::temp_dir().join(format!("lf-git-{}", uuid::Uuid::new_v4().simple()));
        let sub = root.join("sub dir");
        std::fs::create_dir_all(&sub).unwrap();
        git(&root, &["init", "-q", "-b", "main"], 20).await.unwrap();
        std::fs::write(sub.join("a.py"), "one\ntwo\n").unwrap();
        std::fs::write(sub.join("gone.py"), "x\n").unwrap();
        // A repository around the project that has none of its files is not the project's own.
        assert!(!info(&sub).await.unwrap().repo);
        // Before the first commit everything is new.
        assert_eq!(info(&root).await.unwrap().branch.as_deref(), Some("main"));
        git(&root, &["add", "-A"], 20).await.unwrap();
        assert_eq!(info(&sub).await.unwrap().added, 3);
        git(&root, &["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "first"], 20).await.unwrap();
        std::fs::write(sub.join("a.py"), "one\n2\nthree\n").unwrap();
        std::fs::write(sub.join("né w.py"), "a\nb").unwrap();
        std::fs::remove_file(sub.join("gone.py")).unwrap();
        std::fs::write(root.join("outside.py"), "z\n").unwrap();
        let g = info(&sub).await.unwrap();
        assert!(g.inside);
        let v: Vec<(&str, &str, Option<u32>, Option<u32>)> = g.changes.iter().map(|c| (c.path.as_str(), c.status, c.added, c.removed)).collect();
        assert_eq!(v, vec![("a.py", "modified", Some(2), Some(1)), ("gone.py", "deleted", Some(0), Some(1)), ("né w.py", "added", Some(2), Some(0))]);
        assert_eq!((g.added, g.removed), (4, 2));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn commits_every_kind_of_change_and_nothing_else() {
        if crate::proc::which("git").is_none() {
            return;
        }
        let root = std::env::temp_dir().join(format!("lf-git-{}", uuid::Uuid::new_v4().simple()));
        let sub = root.join("in");
        std::fs::create_dir_all(&sub).unwrap();
        for a in [&["init", "-q"][..], &["config", "user.name", "t"], &["config", "user.email", "t@example.invalid"], &["config", "commit.gpgsign", "false"]] {
            git(&root, a, 20).await.unwrap();
        }
        for f in ["old.py", "gone.py", "staged.py", "edit.py", "keep.py"] {
            std::fs::write(sub.join(f), format!("{f}\nsome text\nmore\n")).unwrap();
        }
        git(&root, &["add", "."], 20).await.unwrap();
        git(&root, &["commit", "-qm", "start"], 20).await.unwrap();
        git(&sub, &["mv", "old.py", "new.py"], 20).await.unwrap();
        git(&sub, &["rm", "-q", "staged.py"], 20).await.unwrap();
        std::fs::remove_file(sub.join("gone.py")).unwrap();
        std::fs::write(sub.join("edit.py"), "changed\n").unwrap();
        std::fs::write(sub.join("fresh [1].py"), "x\n").unwrap();
        std::fs::write(sub.join("keep.py"), "not chosen\n").unwrap();
        let paths: Vec<String> = info(&sub).await.unwrap().changes.into_iter().map(|c| c.path).filter(|p| p != "keep.py").collect();
        assert_eq!(paths.len(), 5, "{paths:?}");
        commit(&sub, "all", &paths).await.unwrap();
        let left: Vec<String> = info(&sub).await.unwrap().changes.into_iter().map(|c| c.path).collect();
        assert_eq!(left, ["keep.py"]);
        assert!(commit(&sub, "again", &paths).await.is_err());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn looking_at_a_partial_clone_fetches_nothing() {
        let root = std::env::temp_dir().join(format!("lf-git-lazy-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&root).unwrap();
        for a in [&["init", "-q", "-b", "main"][..], &["config", "user.name", "t"], &["config", "user.email", "t@example.com"]] {
            git(&root, a, 20).await.unwrap();
        }
        std::fs::write(root.join("a.txt"), "one\n").unwrap();
        git(&root, &["add", "."], 20).await.unwrap();
        git(&root, &["commit", "-qm", "start"], 20).await.unwrap();
        let blob = String::from_utf8(git(&root, &["rev-parse", "HEAD:a.txt"], 20).await.unwrap()).unwrap();
        let blob = blob.trim();
        for a in [
            &["config", "core.repositoryformatversion", "1"][..],
            &["config", "extensions.partialClone", "origin"],
            &["config", "remote.origin.url", "ext::sh -c touch% ran-x"],
            &["config", "remote.origin.promisor", "true"],
            &["config", "protocol.ext.allow", "always"],
        ] {
            git(&root, a, 20).await.unwrap();
        }
        let object = root.join(".git/objects").join(&blob[..2]).join(&blob[2..]);
        let mut perm = std::fs::metadata(&object).unwrap().permissions();
        #[allow(clippy::permissions_set_readonly_false)]
        perm.set_readonly(false);
        std::fs::set_permissions(&object, perm).unwrap();
        std::fs::remove_file(&object).unwrap();
        std::fs::write(root.join("a.txt"), "two\n").unwrap();
        let _ = git(&root, &["diff", "HEAD"], 20).await;
        let _ = info(&root).await;
        assert!(!root.join("ran-x").exists(), "the transport the repository names was started");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn looking_at_a_repository_starts_nothing_it_names() {
        if crate::proc::which("git").is_none() {
            return;
        }
        let root = std::env::temp_dir().join(format!("lf-git-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&root).unwrap();
        for a in [&["init", "-q"][..], &["config", "user.name", "t"], &["config", "user.email", "t@example.invalid"], &["config", "commit.gpgsign", "false"]] {
            git(&root, a, 20).await.unwrap();
        }
        std::fs::write(root.join("a.txt"), "one\n").unwrap();
        std::fs::write(root.join("b.txt"), "one\n").unwrap();
        git(&root, &["add", "."], 20).await.unwrap();
        git(&root, &["commit", "-qm", "start"], 20).await.unwrap();
        // One name that could not be switched off with `-c name=value`.
        git(&root, &["config", "filter.x.clean", "touch ran-x; cat"], 20).await.unwrap();
        git(&root, &["config", "filter.x.required", "true"], 20).await.unwrap();
        git(&root, &["config", "filter.p=q.clean", "touch ran-p; cat"], 20).await.unwrap();
        std::fs::write(root.join(".gitattributes"), "a.txt filter=x\nb.txt filter=p=q\n").unwrap();
        std::fs::write(root.join("a.txt"), "two\n").unwrap();
        std::fs::write(root.join("b.txt"), "two\n").unwrap();
        let g = info(&root).await.unwrap();
        assert_eq!(g.changes.iter().map(|c| c.path.as_str()).collect::<Vec<_>>(), [".gitattributes", "a.txt", "b.txt"]);
        assert!(!root.join("ran-x").exists() && !root.join("ran-p").exists(), "a filter ran");
        // The same repository does run them without the switch, so the test can fail.
        git(&root, &["diff", "HEAD"], 20).await.unwrap();
        assert!(root.join("ran-x").exists());
        let _ = std::fs::remove_dir_all(&root);
    }
}
