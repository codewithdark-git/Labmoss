// The project context map: a compact view of the project folder (tree, README, key configs, PDFs)
// built at the start of every agent turn, so the agent knows the project without listing it first.
// The chat shows the same map behind a "Context" chip.
use std::path::Path;

use serde::Serialize;
use tauri::State;

use crate::commands::CmdResult;
use crate::db;
use crate::files::IGNORED_DIRS;
use crate::state::SharedState;

/// Folders that usually hold data or outputs: shown as one line with a file count, never expanded.
const BULK_DIRS: &[&str] = &[
    "data", "datasets", "dataset", "outputs", "output", "runs", "wandb", "checkpoints", "ckpt", "logs", "mlruns",
    "lightning_logs", "results", "cache", ".cache", "models", "weights",
];
const TREE_DEPTH: usize = 3;
const DIR_SHOWN: usize = 14;
const TREE_LINES: usize = 120;
const COUNT_CAP: usize = 2_000;
/// The whole map is built within this time; past it, the tree is shortened.
const WALK_BUDGET: std::time::Duration = std::time::Duration::from_secs(2);
const README_CHARS: usize = 1500;
const CONFIG_CHARS: usize = 600;
const PDF_LIMIT: usize = 6;
const PDF_PREVIEW_BYTES: u64 = 20 * 1024 * 1024;
const PDF_CHARS: usize = 220;
/// Hard cap on the block that goes into the system prompt.
pub const MAP_CHARS: usize = 9000;
/// Room of it for the classes and functions of the Python files.
const OUTLINE_CHARS: usize = 2600;
const OUTLINE_FILES: usize = 40;

const README_NAMES: &[&str] = &["README.md", "README.MD", "Readme.md", "readme.md", "README.rst", "README.txt", "README"];
const CONFIG_NAMES: &[&str] = &["requirements.txt", "pyproject.toml", "environment.yml", "environment.yaml", "setup.cfg", "Pipfile"];

#[derive(Serialize, Debug, Default, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ContextMap {
    /// The block as the agent sees it.
    pub text: String,
    pub files: usize,
    pub dirs: usize,
    pub readme: Option<String>,
    pub configs: Vec<String>,
    pub pdfs: Vec<String>,
    /// Python files whose classes and functions are listed.
    pub outlined: usize,
    /// True when the tree or a count was cut short.
    pub truncated: bool,
}

struct Walk {
    lines: Vec<String>,
    files: usize,
    dirs: usize,
    truncated: bool,
    pdfs: Vec<String>,
    /// Python files with the time they last changed.
    code: Vec<(std::time::SystemTime, String)>,
    until: std::time::Instant,
}

fn sorted_children(dir: &Path) -> Vec<(String, bool, u64)> {
    let mut v: Vec<(String, bool, u64)> = match std::fs::read_dir(dir) {
        Ok(rd) => rd
            .flatten()
            .filter_map(|e| {
                let ft = e.file_type().ok()?;
                if ft.is_symlink() {
                    return None;
                }
                let len = if ft.is_file() { e.metadata().map(|m| m.len()).unwrap_or(0) } else { 0 };
                Some((e.file_name().to_string_lossy().to_string(), ft.is_dir(), len))
            })
            .collect(),
        Err(_) => Vec::new(),
    };
    v.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.to_lowercase().cmp(&b.0.to_lowercase())));
    v
}

/// Files under `dir` (recursively), stopping at COUNT_CAP.
fn count_files(dir: &Path, until: std::time::Instant) -> (usize, u64, bool) {
    let mut n = 0;
    let mut bytes = 0;
    for e in walkdir::WalkDir::new(dir).into_iter().flatten() {
        if std::time::Instant::now() > until {
            return (n, bytes, true);
        }
        if e.file_type().is_file() {
            n += 1;
            bytes += e.metadata().map(|m| m.len()).unwrap_or(0);
            if n >= COUNT_CAP {
                return (n, bytes, true);
            }
        }
    }
    (n, bytes, false)
}

fn size(b: u64) -> String {
    const U: [&str; 5] = ["B", "KB", "MB", "GB", "TB"];
    let mut v = b as f64;
    let mut i = 0;
    while v >= 1024.0 && i < U.len() - 1 {
        v /= 1024.0;
        i += 1;
    }
    if i == 0 { format!("{b} B") } else { format!("{v:.1} {}", U[i]) }
}

fn walk(root: &Path, rel: &str, depth: usize, w: &mut Walk) {
    if std::time::Instant::now() > w.until {
        w.truncated = true;
        return;
    }
    let dir = if rel.is_empty() { root.to_path_buf() } else { root.join(rel) };
    let kids = sorted_children(&dir);
    let indent = "  ".repeat(depth);
    let mut shown = 0;
    for (k, (name, is_dir, len)) in kids.iter().enumerate() {
        let path = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
        if *is_dir {
            if IGNORED_DIRS.contains(&name.as_str()) {
                continue;
            }
            w.dirs += 1;
        } else {
            w.files += 1;
            if crate::pdf::is_pdf(Path::new(name)) && w.pdfs.len() < PDF_LIMIT {
                w.pdfs.push(path.clone());
            }
            if name.ends_with(".py") && w.code.len() < 400 {
                let at = std::fs::metadata(root.join(&path)).and_then(|m| m.modified()).unwrap_or(std::time::UNIX_EPOCH);
                w.code.push((at, path.clone()));
            }
        }
        if w.lines.len() >= TREE_LINES {
            w.truncated = true;
            continue;
        }
        if shown >= DIR_SHOWN {
            let rest = kids.len() - k;
            w.lines.push(format!("{indent}… {rest} more"));
            w.truncated = true;
            // Still count what is not shown.
            for (n2, d2, _) in &kids[k..] {
                if *d2 {
                    if !IGNORED_DIRS.contains(&n2.as_str()) {
                        w.dirs += 1;
                    }
                } else {
                    w.files += 1;
                }
            }
            // The loop above counted this entry again; undo the double count.
            if *is_dir { w.dirs -= 1 } else { w.files -= 1 }
            break;
        }
        shown += 1;
        if *is_dir {
            let bulk = BULK_DIRS.contains(&name.to_lowercase().as_str());
            if bulk || depth + 1 >= TREE_DEPTH {
                let (n, bytes, capped) = count_files(&dir.join(name), w.until);
                w.files += n;
                w.truncated |= capped;
                let plus = if capped { "+" } else { "" };
                w.lines.push(format!("{indent}{name}/ ({n}{plus} file{}, {})", if n == 1 { "" } else { "s" }, size(bytes)));
            } else {
                w.lines.push(format!("{indent}{name}/"));
                walk(root, &path, depth + 1, w);
            }
        } else {
            w.lines.push(format!("{indent}{name} ({})", size(*len)));
        }
    }
}

fn read_head(path: &Path, max_chars: usize) -> Option<String> {
    use std::io::Read;
    let mut f = std::fs::File::open(path).ok()?;
    let mut buf = vec![0u8; max_chars * 4];
    let n = f.read(&mut buf).ok()?;
    buf.truncate(n);
    if buf.iter().take(4096).any(|&b| b == 0) {
        return None;
    }
    let text = String::from_utf8_lossy(&buf);
    let mut s: String = text.chars().take(max_chars).collect();
    if text.chars().count() > max_chars || n == buf.capacity() {
        s.push_str("\n[…]");
    }
    let s = s.trim().to_string();
    (!s.is_empty()).then_some(s)
}

/// The top-level classes and functions of a Python file, in order.
fn outline(text: &str) -> Vec<String> {
    static DEF: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| regex::Regex::new(r"(?m)^(?:async +)?(def|class) +(\w+)").unwrap());
    DEF.captures_iter(text).map(|c| if &c[1] == "def" { format!("{}()", &c[2]) } else { format!("class {}", &c[2]) }).collect()
}

/// One line per Python file, the ones changed last first. Returns the lines and how many files they cover.
fn outlines(root: &Path, w: &mut Walk) -> (String, usize) {
    w.code.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    let (mut s, mut n) = (String::new(), 0);
    for (_, rel) in w.code.iter().take(OUTLINE_FILES * 2) {
        if n >= OUTLINE_FILES || std::time::Instant::now() > w.until {
            break;
        }
        let Some(names) = read_head(&root.join(rel), 60_000).map(|t| outline(&t)).filter(|v| !v.is_empty()) else { continue };
        let more = names.len().saturating_sub(14);
        let line = format!("- {rel}: {}{}\n", names[..names.len() - more].join(", "), if more > 0 { format!(", {more} more") } else { String::new() });
        if s.len() + line.len() > OUTLINE_CHARS {
            break;
        }
        s.push_str(&line);
        n += 1;
    }
    (s, n)
}

/// Build the map. `pdf_text` adds the first lines of each PDF (slower on first sight of a big file).
pub fn build(root: &Path, pdf_text: bool) -> ContextMap {
    let mut w = Walk { lines: Vec::new(), files: 0, dirs: 0, truncated: false, pdfs: Vec::new(), code: Vec::new(), until: std::time::Instant::now() + WALK_BUDGET };
    walk(root, "", 0, &mut w);

    let mut text = String::from("\n## Project map\nBuilt from the project folder at the start of this turn. Use it to orient; read a file before relying on its contents.\n");
    if w.lines.is_empty() {
        text.push_str("The project folder is empty.\n");
    } else {
        text.push_str(&format!("{} files in {} folders{}:\n```\n", w.files, w.dirs, if w.truncated { " (tree shortened)" } else { "" }));
        text.push_str(&w.lines.join("\n"));
        text.push_str("\n```\n");
    }

    let (code, outlined) = outlines(root, &mut w);
    if outlined > 0 {
        text.push_str(&format!("\nWhat the Python files define (last changed first):\n{code}"));
    }

    let readme = README_NAMES.iter().find(|n| root.join(n).is_file()).map(|n| n.to_string());
    if let Some(r) = &readme {
        if let Some(head) = read_head(&root.join(r), README_CHARS) {
            text.push_str(&format!("\n{r} (start):\n{head}\n"));
        }
    }
    let mut configs = Vec::new();
    for c in CONFIG_NAMES {
        let p = root.join(c);
        if p.is_file() {
            configs.push(c.to_string());
            if configs.len() <= 2 {
                if let Some(head) = read_head(&p, CONFIG_CHARS) {
                    text.push_str(&format!("\n{c}:\n```\n{head}\n```\n"));
                }
            }
        }
    }

    if !w.pdfs.is_empty() {
        text.push_str("\nPDFs in the project (read_file reads them page by page):\n");
        for rel in &w.pdfs {
            let p = root.join(rel);
            let small = std::fs::metadata(&p).map(|m| m.len() <= PDF_PREVIEW_BYTES).unwrap_or(false);
            let pages = if pdf_text && small { crate::pdf::pages(&p).ok() } else { None };
            match pages {
                Some(pg) => {
                    let first: String = pg.iter().take(2).map(|s| s.as_str()).collect::<Vec<_>>().join(" ");
                    let first: String = first.split_whitespace().collect::<Vec<_>>().join(" ");
                    let first: String = first.chars().take(PDF_CHARS).collect();
                    text.push_str(&format!("- {rel} ({} pages): {}\n", pg.len(), if first.is_empty() { "no extractable text".into() } else { first }));
                }
                None => text.push_str(&format!("- {rel}\n")),
            }
        }
    }

    if text.chars().count() > MAP_CHARS {
        text = text.chars().take(MAP_CHARS).collect();
        text.push_str("\n[project map truncated]\n");
        w.truncated = true;
    }
    ContextMap { text, files: w.files, dirs: w.dirs, readme, configs, pdfs: w.pdfs, outlined, truncated: w.truncated }
}

/// Maps built in the last minute, by folder: an agent turn every few seconds does not walk a big
/// project again each time.
static CACHE: std::sync::LazyLock<std::sync::Mutex<std::collections::HashMap<std::path::PathBuf, (std::time::Instant, ContextMap)>>> =
    std::sync::LazyLock::new(Default::default);
const CACHE_FOR: std::time::Duration = std::time::Duration::from_secs(60);
/// A folder that does not answer in this time gets no map (the drive may be stalled).
const BUILD_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(8);

/// Built off the async runtime (it walks the folder and may parse PDFs), reused for a minute,
/// and never waited for longer than BUILD_TIMEOUT.
pub async fn build_async(root: std::path::PathBuf) -> ContextMap {
    if let Some((at, m)) = CACHE.lock().unwrap().get(&root) {
        if at.elapsed() < CACHE_FOR {
            return m.clone();
        }
    }
    let r = root.clone();
    match tokio::time::timeout(BUILD_TIMEOUT, tokio::task::spawn_blocking(move || build(&r, true))).await {
        Ok(Ok(m)) => {
            CACHE.lock().unwrap().insert(root, (std::time::Instant::now(), m.clone()));
            m
        }
        Ok(Err(_)) => ContextMap::default(),
        Err(_) => ContextMap {
            text: format!(
                "\n## Project map\nNot available: reading the project folder took over {} s, so the drive that holds it may be slow or stalled. Commands that read files there may hang too; tell the user if they do.\n",
                BUILD_TIMEOUT.as_secs()
            ),
            truncated: true,
            ..Default::default()
        },
    }
}

#[tauri::command]
pub async fn project_context(state: State<'_, SharedState>, project_id: String) -> CmdResult<ContextMap> {
    let p = db::get_project(state.inner(), &project_id).map_err(|e| format!("{e:#}"))?;
    let root = std::path::PathBuf::from(&p.path);
    if !root.is_dir() {
        return Err(format!("The project folder {} is missing.", root.display()));
    }
    Ok(build_async(root).await)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn tmp() -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("lf-ctx-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn map_shows_tree_readme_configs_and_collapses_data() {
        let d = tmp();
        fs::write(d.join("train.py"), "print(1)").unwrap();
        fs::write(d.join("README.md"), "# Tiny MoE\nTrains a small mixture of experts.").unwrap();
        fs::write(d.join("requirements.txt"), "torch\nnumpy\n").unwrap();
        fs::create_dir_all(d.join("src/nets")).unwrap();
        fs::write(d.join("src/nets/moe.py"), "class MoE: pass").unwrap();
        fs::create_dir_all(d.join("data/raw")).unwrap();
        for i in 0..30 {
            fs::write(d.join(format!("data/raw/{i}.csv")), "a,b").unwrap();
        }
        fs::create_dir_all(d.join(".git/objects")).unwrap();
        fs::write(d.join(".git/HEAD"), "ref").unwrap();
        fs::create_dir_all(d.join("inputs")).unwrap();

        let m = build(&d, false);
        assert!(m.text.contains("train.py"), "{}", m.text);
        assert!(m.text.contains("src/") && m.text.contains("moe.py"), "{}", m.text);
        assert!(m.text.contains("data/ (30 files"), "{}", m.text);
        assert!(!m.text.contains("0.csv"));
        assert!(!m.text.contains(".git"));
        assert!(m.text.contains("README.md (start):\n# Tiny MoE"));
        assert!(m.text.contains("requirements.txt:") && m.text.contains("torch"));
        assert_eq!(m.readme.as_deref(), Some("README.md"));
        assert_eq!(m.configs, vec!["requirements.txt".to_string()]);
        assert_eq!(m.files, 4 + 30);
        assert!(m.text.chars().count() <= MAP_CHARS + 40);
    }

    #[test]
    fn long_folders_are_shortened_but_counted() {
        let d = tmp();
        for i in 0..40 {
            fs::write(d.join(format!("f{i:02}.py")), "x").unwrap();
        }
        let m = build(&d, false);
        assert_eq!(m.files, 40);
        assert!(m.truncated);
        assert!(m.text.contains("… 26 more"), "{}", m.text);
    }

    #[test]
    fn empty_folder() {
        let m = build(&tmp(), false);
        assert!(m.text.contains("The project folder is empty."));
        assert_eq!(m.files, 0);
    }
}
