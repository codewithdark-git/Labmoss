//! Small helpers around the agent's tools: a syntax check after an edit, and the full text of a
//! long command output kept in the project so nothing is lost when the chat shows a part of it.
use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::state::SharedState;

/// Reads the file (.py is compiled, .toml parsed) without running anything, and prints the first problem.
const PY: &str = "import sys\np=sys.argv[1]\nb=open(p,'rb').read()\ntry:\n    if p.endswith('.toml'):\n        try:\n            import tomllib\n        except ImportError:\n            sys.exit()\n        tomllib.loads(b.decode('utf-8-sig'))\n    else:\n        compile(b,p,'exec',dont_inherit=True)\nexcept (SyntaxError,ValueError) as e:\n    t=(getattr(e,'text',None) or '').strip()\n    n=getattr(e,'lineno',None)\n    print((f\"line {n}: \" if n else '')+str(getattr(e,'msg',e))+(f\": {t[:160]}\" if t else ''))";

/// What is wrong with a file the agent just wrote, if its kind can be checked: the first line of the tool's
/// result, where both the agent and the user see it.
pub async fn syntax(st: &SharedState, path: &Path) -> Option<String> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    let python = match ext.as_str() {
        "py" | "toml" => {
            let s = st.clone();
            Some(tokio::task::spawn_blocking(move || crate::system::local_python(&s)).await.ok()??)
        }
        _ => None,
    };
    let problem = problem(&ext, path, python.as_deref()).await?;
    let problem = problem.strip_prefix("line ").map_or(format!(" {problem}"), |p| format!(" line {p}"));
    Some(format!("Saved, but the file has a syntax error:{problem}\nFix it before running anything."))
}

async fn problem(ext: &str, path: &Path, python: Option<&Path>) -> Option<String> {
    let found = match ext {
        "json" => {
            let name = path.file_name()?.to_str()?;
            // These allow comments.
            if name.starts_with("tsconfig") || path.components().any(|c| c.as_os_str() == ".vscode") {
                return None;
            }
            let text = tokio::fs::read_to_string(path).await.ok()?;
            let e = serde_json::from_str::<serde::de::IgnoredAny>(text.trim_start_matches('\u{feff}')).err()?;
            let what = e.to_string();
            format!("line {}: {}", e.line(), what.split(" at line ").next().unwrap_or(&what))
        }
        "py" | "toml" => {
            let mut c = crate::proc::command(python?);
            // -B: no __pycache__.
            c.args(["-I", "-S", "-B", "-c", PY]).arg(path).env("PYTHONIOENCODING", "utf-8").stdin(std::process::Stdio::null()).kill_on_drop(true);
            let out = tokio::time::timeout(Duration::from_secs(5), c.output()).await.ok()?.ok()?;
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        }
        _ => return None,
    };
    (!found.is_empty()).then_some(found)
}

const KEEP_OUTPUTS: usize = 30;

/// A real folder or file, not a link or a Windows junction.
fn plain(p: &Path, folder: bool) -> bool {
    let Ok(m) = std::fs::symlink_metadata(p) else { return false };
    #[cfg(windows)]
    if std::os::windows::fs::MetadataExt::file_attributes(&m) & 0x400 != 0 {
        return false;
    }
    if folder { m.is_dir() } else { m.is_file() }
}

/// "<time>-<4 hex digits>.txt": only files this module made are ever deleted.
fn is_ours(p: &Path) -> bool {
    p.file_name().and_then(|n| n.to_str()).and_then(|n| n.strip_suffix(".txt")).and_then(|n| n.split_once('-')).is_some_and(|(t, h)| {
        t.len() >= 13 && t.bytes().all(|b| b.is_ascii_digit()) && h.len() == 4 && h.bytes().all(|b| b.is_ascii_hexdigit())
    })
}

/// Save a long output in the project's own Labmoss folder. Returns the path to read it by.
pub fn keep_output(labmoss_dir: &Path, project: &Path, text: &str) -> Option<String> {
    use std::io::Write;
    let dir = labmoss_dir.join("output");
    // One level at a time, and each a real folder: a link could lead out of the project.
    for d in [labmoss_dir, dir.as_path()] {
        match std::fs::symlink_metadata(d) {
            Ok(_) => {}
            Err(_) => std::fs::create_dir(d).ok()?,
        }
        if !plain(d, true) {
            return None;
        }
    }
    let real = project.canonicalize().ok()?.join(labmoss_dir.file_name()?).join("output");
    if dir.canonicalize().ok()? != real {
        return None;
    }
    // create_new never follows or overwrites what is there.
    let create = |p: &Path, text: &str| std::fs::OpenOptions::new().write(true).create_new(true).open(p).and_then(|mut f| f.write_all(text.as_bytes()));
    let _ = create(&dir.join(".gitignore"), "*\n");
    let mut old: Vec<PathBuf> = std::fs::read_dir(&dir).ok()?.flatten().map(|e| e.path()).filter(|p| is_ours(p) && plain(p, false)).collect();
    old.sort();
    for p in old.iter().take(old.len().saturating_sub(KEEP_OUTPUTS - 1)) {
        let _ = std::fs::remove_file(p);
    }
    let file = dir.join(format!("{}-{}.txt", crate::db::now_ms(), &uuid::Uuid::new_v4().simple().to_string()[..4]));
    create(&file, text).ok()?;
    Some(file.strip_prefix(project).ok()?.display().to_string().replace('\\', "/"))
}

/// Items of the latest plan in this answer that are not done.
pub fn open_items(parts: &[crate::db::Part]) -> Vec<String> {
    let plan = parts.iter().rev().find_map(|p| match p {
        crate::db::Part::Tool { name, input, status, .. } if name == "update_plan" && status == "done" => Some(input),
        _ => None,
    });
    plan.and_then(|i| serde_json::from_str::<serde_json::Value>(i).ok())
        .and_then(|v| v["items"].as_array().cloned())
        .unwrap_or_default()
        .iter()
        .filter(|i| i["status"] != "completed")
        .filter_map(|i| i["content"].as_str().map(|s| s.trim().to_string()))
        .filter(|s| !s.is_empty())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::Part;

    #[tokio::test]
    async fn a_broken_file_is_named_with_its_line() {
        let d = std::env::temp_dir().join(format!("lf-syntax-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&d).unwrap();
        let file = |name: &str, text: &str| {
            std::fs::write(d.join(name), text).unwrap();
            d.join(name)
        };
        let p = problem("json", &file("a.json", "{\n \"a\": 1,\n}"), None).await.unwrap();
        assert!(p.starts_with("line 3: ") && !p.contains("at line"), "{p}");
        assert_eq!(problem("json", &file("b.json", "{}"), None).await, None);
        assert_eq!(problem("json", &file("tsconfig.json", "// x"), None).await, None);
        // Without a Python nothing is said about these.
        assert_eq!(problem("py", &file("a.py", "def f(:\n"), None).await, None);
        let python = ["python", "python3"].iter().find(|p| std::process::Command::new(p).args(["-c", "import tomllib"]).output().is_ok_and(|o| o.status.success()));
        if let Some(python) = python.map(Path::new) {
            let mark = d.join("ran");
            let good = format!("open({:?}, 'w')\n", mark.display().to_string());
            assert_eq!(problem("py", &file("good.py", &good), Some(python)).await, None);
            assert!(!mark.exists() && !d.join("__pycache__").exists(), "the file is only read");
            let p = problem("py", &file("a.py", "x = 1\ndef f(:\n    pass\n"), Some(python)).await.unwrap();
            assert!(p.starts_with("line 2: ") && p.contains("def f(:"), "{p}");
            let p = problem("toml", &file("a.toml", "a = 1\nb = \n"), Some(python)).await.unwrap();
            assert!(p.contains("line 2"), "{p}");
            assert_eq!(problem("toml", &file("b.toml", "a = 1\n"), Some(python)).await, None);
        }
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn long_output_is_kept_and_old_ones_go() {
        let p = std::env::temp_dir().join(format!("lf-out-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&p).unwrap();
        let mut last = String::new();
        for i in 0..KEEP_OUTPUTS + 3 {
            last = keep_output(&p.join(".labmoss"), &p, &format!("text {i}")).unwrap();
        }
        assert!(last.starts_with(".labmoss/output/"), "{last}");
        assert_eq!(std::fs::read_to_string(p.join(&last)).unwrap(), format!("text {}", KEEP_OUTPUTS + 2));
        let n = std::fs::read_dir(p.join(".labmoss/output")).unwrap().flatten().filter(|e| e.path().extension().is_some_and(|x| x == "txt")).count();
        assert_eq!(n, KEEP_OUTPUTS);
        assert!(is_ours(Path::new("1798000000000-0af3.txt")) && !is_ours(Path::new("notes.txt")) && !is_ours(Path::new("2026-12-24.txt")));
        // A junction in place of the folder is not written through.
        let (q, out) = (p.join("q"), p.join("elsewhere"));
        std::fs::create_dir_all(&q).unwrap();
        std::fs::create_dir_all(&out).unwrap();
        #[cfg(windows)]
        {
            let made = std::process::Command::new("cmd").args(["/C", "mklink", "/J"]).arg(q.join(".labmoss")).arg(&out).output().unwrap();
            assert!(made.status.success());
            assert!(keep_output(&q.join(".labmoss"), &q, "x").is_none());
            assert_eq!(std::fs::read_dir(&out).unwrap().count(), 0);
            let _ = std::fs::remove_dir(q.join(".labmoss"));
        }
        let _ = std::fs::remove_dir_all(&p);
    }

    #[test]
    fn open_plan_items_come_from_the_latest_plan() {
        let plan = |s: &str, status: &str| Part::Tool {
            id: "1".into(), name: "update_plan".into(), input: s.into(), output: None, status: status.into(), started_at: None, ended_at: None, waited_ms: None,
        };
        let a = r#"{"items":[{"content":"a","status":"in_progress"},{"content":"b","status":"pending"}]}"#;
        let b = r#"{"items":[{"content":"a","status":"completed"},{"content":"b"}]}"#;
        assert_eq!(open_items(&[plan(a, "done"), plan(b, "done"), plan(a, "error")]), vec!["b"]);
        assert!(open_items(&[]).is_empty());
    }
}
