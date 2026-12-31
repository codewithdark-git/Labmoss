//! What the user allowed for good, per project, and what an open approval is really about.
//!
//! A rule is found by working out what "Always allow" would save for a call (`rule_for`) and looking for that in
//! the project's list, so saving and matching can never disagree. Rules make Manual and Auto ask less. They
//! never apply to Kaggle GPU runs, while Labmoss has administrator rights, in Plan mode, or outside the project.
use std::path::Path;
use std::sync::LazyLock;

use regex::Regex;
use rusqlite::params;
use serde::Serialize;
use serde_json::Value;
use tauri::State;

use crate::agents::builtin;
use crate::db::{self, Part, Project};
use crate::state::SharedState;

macro_rules! re {
    ($s:expr) => {{
        static R: LazyLock<Regex> = LazyLock::new(|| Regex::new($s).unwrap());
        &*R
    }};
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PermissionRule {
    pub id: String,
    pub tool: String,
    pub pattern: String,
    pub label: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalInfo {
    pub shell: Option<String>,
    pub backend: Option<String>,
    pub gpu: Option<bool>,
    /// The run a continue_run goes on from: the agent may have named it by its label.
    pub run: Option<String>,
    pub rule: Option<String>,
    pub diff: Option<String>,
}

/// Once at the start.
pub fn init(st: &SharedState) -> anyhow::Result<()> {
    st.db.lock().unwrap().execute_batch(
        "CREATE TABLE IF NOT EXISTS permission_rules(
           id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
           tool TEXT NOT NULL, pattern TEXT NOT NULL, label TEXT NOT NULL, created_at INTEGER NOT NULL,
           UNIQUE(project_id, tool, pattern));",
    )?;
    Ok(())
}

pub fn list(st: &SharedState, project_id: &str) -> anyhow::Result<Vec<PermissionRule>> {
    let db = st.db.lock().unwrap();
    let mut q = db.prepare("SELECT id,tool,pattern,label,created_at FROM permission_rules WHERE project_id=?1 ORDER BY created_at DESC, id")?;
    let rows = q.query_map([project_id], |r| {
        Ok(PermissionRule { id: r.get(0)?, tool: r.get(1)?, pattern: r.get(2)?, label: r.get(3)?, created_at: r.get(4)? })
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

fn save(st: &SharedState, project_id: &str, tool: &str, (pattern, label): &(String, String)) -> anyhow::Result<()> {
    st.db.lock().unwrap().execute(
        "INSERT OR IGNORE INTO permission_rules(id,project_id,tool,pattern,label,created_at) VALUES(?1,?2,?3,?4,?5,?6)",
        params![db::new_id("rule"), project_id, tool, pattern, label, db::now_ms()],
    )?;
    Ok(())
}

/// The user allowed this call for good. A list that cannot be read allows nothing.
pub fn allowed(st: &SharedState, project: &Project, tool: &str, args: &Value) -> bool {
    rule_for(tool, args, project).is_some_and(|(pattern, _)| list(st, &project.id).unwrap_or_default().iter().any(|r| r.tool == tool && r.pattern == pattern))
}

/// What "Always allow" saves for this call: the pattern, and the same in words. None when it cannot be
/// allowed for good.
pub(crate) fn rule_for(tool: &str, args: &Value, project: &Project) -> Option<(String, String)> {
    let shell = args.get("shell").and_then(|v| v.as_str());
    match tool {
        "run_shell" => shell_rule(args.get("command")?.as_str()?, shell, project),
        "launch_run" => {
            let input = builtin::launch_input(args, project, None);
            let backend = builtin::effective_backend(args, project);
            let command = input.command.as_deref().unwrap_or(&project.run_command);
            let gpu = crate::compute::effective_gpu(&input, project, &backend);
            if gpu && backend == "kaggle" {
                return None;
            }
            let on = match backend.as_str() {
                "local" => "on this PC",
                "kaggle" => "on Kaggle",
                "colab" => "on Google Colab",
                _ => return None,
            };
            let device = if gpu { "with the GPU" } else { "CPU only" };
            // Its code gets the account tokens (see shell::set_env), and nobody looks at it again.
            let login = if backend == "local" { ". It can use your Hugging Face and Kaggle logins" } else { "" };
            let kind = if gpu { "gpu" } else { "cpu" };
            let how = if backend == "local" {
                if planted(command, project) {
                    return None;
                }
                other_shell(command, shell)
            } else {
                None
            };
            let (at, words) = in_shell(how);
            let forward = command.trim().replace('\\', "/");
            if builtin::is_plain_script_run(&forward) && stays_inside(command, project) {
                let script = crate::resume::script(command)?;
                return Some((format!("{backend}:{kind}:script{at}:{script}"), format!("{script} {on}{words}, {device}, with any settings, also after its code changes{login}")));
            }
            let command = repeatable(command, project)?;
            Some((format!("{backend}:{kind}:exact{at}:{command}"), format!("exactly \"{command}\" {on}{words}, {device}, also after the files it runs change{login}")))
        }
        _ => None,
    }
}

/// Program and subcommand that only look at things, with the options `only_looks` knows. Not pip: it loads what
/// lies in the environment, which the agent can edit.
const LOOKING: &[&str] = &["git status", "git log", "git diff", "git show"];

fn shell_rule(command: &str, shell: Option<&str>, project: &Project) -> Option<(String, String)> {
    let command = repeatable(command, project)?;
    if planted(&command, project) {
        return None;
    }
    let head = command.split(' ').take(2).collect::<Vec<_>>().join(" ");
    if LOOKING.contains(&head.as_str()) {
        let root = Path::new(&project.path).canonicalize().ok()?;
        // Something in the project decides what git starts: looked at each time.
        if builtin::shadowed(&root, "git") || !git_starts_nothing(&root) {
            return None;
        }
        if only_looks(&command, shell, &root, &|w| builtin::inside_project(&root, w)) {
            return Some((format!("prefix:{head}"), format!("{head}, with any options that only read")));
        }
    }
    let (at, words) = in_shell(other_shell(&command, shell));
    Some((format!("exact{at}:{command}"), format!("exactly \"{command}\"{words}, also after the files it runs change")))
}

/// The shell of the command, when the caller's hint puts it in another one than its text alone would: the same
/// words can then start something else.
fn other_shell(command: &str, hint: Option<&str>) -> Option<&'static str> {
    let asked = crate::shell::plan(command, hint).ok();
    (asked != crate::shell::plan(command, None).ok()).then(|| asked.map_or("unknown", |p| p.shell.label()))
}

fn in_shell(shell: Option<&str>) -> (String, String) {
    shell.map(|s| (format!("@{s}"), format!(" in {s}"))).unwrap_or_default()
}

/// Whether a file in the project folder has the name of an installed program that the command starts: cmd.exe
/// would run that file.
fn planted(command: &str, project: &Project) -> bool {
    let root = Path::new(&project.path);
    command.split(|c: char| c.is_whitespace() || "\"'|&;<>()".contains(c)).filter(|w| !w.is_empty() && !w.starts_with('-') && !w.contains(['/', '\\'])).any(|w| {
        let w = w.to_lowercase();
        let name = [".exe", ".cmd", ".bat", ".com"].iter().find_map(|e| w.strip_suffix(e)).unwrap_or(&w);
        builtin::holds_program(root, name, false) && crate::proc::which(name).is_some()
    })
}

// ---------- commands that only look ----------

/// Whether a command only reads, and only what the file tools may read, so that nobody has to be asked. Every
/// word must be an option from a list, written out in full, or a path that `inside` accepts; anything else asks.
/// `root` is the canonical project folder.
pub(crate) fn only_looks(command: &str, shell: Option<&str>, root: &Path, inside: &dyn Fn(&str) -> bool) -> bool {
    use crate::shell::Shell;
    let command = command.trim();
    // No quote, variable, wildcard or chain, nor the typographic dashes and quotes that PowerShell also takes.
    if !command.chars().all(|c| c.is_alphanumeric() || " ._-/\\:=,+~".contains(c)) {
        return false;
    }
    let words: Vec<&str> = command.split(' ').filter(|w| !w.is_empty()).collect();
    let Some((first, args)) = words.split_first() else { return false };
    let first = first.to_ascii_lowercase();
    let prog = first.trim_end_matches(".exe");
    if builtin::shadowed(root, prog) || builtin::shadowed(root, &first) {
        return false;
    }
    let Ok(plan) = crate::shell::plan(command, shell) else { return false };
    let (cmd, ps, bash) = (matches!(plan.shell, Shell::Cmd | Shell::Program), plan.shell == Shell::PowerShell, plan.shell == Shell::Bash);
    // bash drops `\`, so what it opens is not what was checked.
    let path = |w: &str| plain_path(w) && !(bash && w.contains('\\')) && inside(w);
    const LIST: &[&str] = &["-recurse", "-name", "-file", "-directory", "-force", "-depth"];
    const READ: &[&str] = &["-tail", "-totalcount", "-head", "-encoding", "-raw"];
    // The options with `-`, and the switches with `/`: those exist only in cmd.exe and in real programs, for
    // everything else `/x` is a path. Git Bash turns `/x` into a path for programs too.
    let (dash, slash): (&[&str], &[&str]) = match prog {
        "git" => return git_starts_nothing(root) && git_looks(args, root.join(".git").exists(), &path),
        // Not `-v`: that starts Python itself, with whatever the environment loads.
        "python" | "python3" | "py" => return matches!(args, ["--version"] | ["-V"]),
        "nvcc" => return matches!(args, ["--version"]),
        "get-location" | "pwd" | "ver" | "hostname" | "whoami" => return args.is_empty(),
        "nvidia-smi" => {
            return args.iter().all(|a| {
                matches!(*a, "-q" | "-L" | "-d" | "MEMORY" | "UTILIZATION" | "POWER" | "TEMPERATURE" | "CLOCK" | "PERFORMANCE")
                    || a.split_once('=').is_some_and(|(k, v)| matches!(k, "--query-gpu" | "--query-compute-apps" | "--format") && plain_value(v))
            })
        }
        "dir" if cmd => (&[], &["/s", "/b", "/a", "/ad", "/o", "/on", "/od", "/w", "/q"]),
        "dir" | "ls" | "get-childitem" if ps => (LIST, &[]),
        "ls" if bash => (&["-l", "-a", "-la", "-al", "-lr", "-1", "-r", "-h", "-lh", "-lah"], &[]),
        "type" if cmd => (&[], &[]),
        "type" | "cat" | "get-content" if ps => (READ, &[]),
        "cat" if bash => (&["-n"], &[]),
        "test-path" if ps => (&[], &[]),
        "tree" if !bash => (&[], &["/f", "/a"]),
        // Without /s: it goes into every folder, also through links.
        "findstr" if !bash => (&[], &["/i", "/n", "/r", "/m", "/l", "/b", "/e", "/v", "/x"]),
        _ => return false,
    };
    args.iter().all(|a| {
        let low = a.to_ascii_lowercase();
        dash.contains(&low.as_str()) || slash.contains(&low.as_str()) || path(a)
    })
}

/// A path that means the same to the check and to every shell: no option, list, stream, other drive (`env:X`),
/// `..`, or dot at the end of a name, which Windows drops when it opens the file.
fn plain_path(w: &str) -> bool {
    let b = w.as_bytes();
    let rest = if b.len() > 2 && b[0].is_ascii_alphabetic() && b[1] == b':' && matches!(b[2], b'/' | b'\\') { &w[3..] } else { w };
    !w.starts_with(['-', '/', '\\', '~']) && !rest.contains([':', '=', ',']) && rest.split(['/', '\\']).all(|s| s == "." || !s.ends_with('.'))
}

/// The value of a listed option: a number, a date, a name or a list of names.
fn plain_value(v: &str) -> bool {
    !v.is_empty() && v.chars().all(|c| c.is_alphanumeric() || "._-+,".contains(c))
}

/// Whether git starts no program that the repository names in its settings, nor its one hook for commands that
/// only read (the index is written again).
fn git_starts_nothing(root: &Path) -> bool {
    builtin::plain_git(root) && !root.join(".git").join("hooks").join("post-index-change").exists()
}

/// Arguments of git that only read. `own`: the project folder is the repository. In a part of a larger one, what
/// lies in files outside the project is not shown without asking.
fn git_looks(args: &[&str], own: bool, path: &dyn Fn(&str) -> bool) -> bool {
    const PLAIN: &[&str] = &[
        "--", "--oneline", "--stat", "--shortstat", "--numstat", "--summary", "--name-only", "--name-status", "--graph", "--decorate", "--all", "-p", "--patch",
        "--no-patch", "--cached", "--staged", "-n", "--abbrev-commit", "--no-color", "--reverse", "--short", "-s", "-b", "-u", "-v", "-w", "--porcelain", "--branch",
        "--abbrev-ref", "--show-toplevel", "--verify", "--others", "--exclude-standard", "--modified", "--deleted", "--no-merges", "--merges", "--first-parent",
        "--no-ext-diff", "--no-textconv", "--word-diff",
    ];
    const VALUED: &[&str] = &[
        "--max-count", "--skip", "--format", "--pretty", "--date", "--since", "--until", "--after", "--before", "--author", "--grep", "--abbrev", "--color",
        "--diff-filter", "--unified", "--untracked-files", "--porcelain",
    ];
    let Some((sub, rest)) = args.split_first() else { return false };
    let number = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    let option = |a: &str| match a.split_once('=') {
        Some((k, v)) => VALUED.contains(&k) && plain_value(v),
        None => PLAIN.contains(&a) || ["-n", "-U", "-"].iter().any(|p| a.strip_prefix(p).is_some_and(number)),
    };
    // A revision or a path; `rev:path` reads the path from the repository.
    let word = |a: &str| match a.split_once(':') {
        None => path(a),
        Some((rev, p)) => {
            own && rev.len() > 1 && !rev.starts_with(['-', '/', '~']) && rev.chars().all(|c| c.is_alphanumeric() || "._-/~".contains(c)) && !p.contains(':') && path(p)
        }
    };
    let content = |a: &&str| matches!(*a, "-p" | "--patch" | "-u" | "--word-diff") || a.starts_with("-U") || a.starts_with("--unified");
    match *sub {
        "status" | "rev-parse" | "ls-files" => {}
        "log" if own || !rest.iter().any(content) => {}
        "diff" | "show" if own => {}
        // Any other word would make or change one.
        "branch" => return rest.iter().all(|a| matches!(*a, "-v" | "-vv" | "-a" | "-r" | "--list" | "--show-current")),
        "remote" => return rest.iter().all(|a| *a == "-v"),
        _ => return false,
    }
    rest.iter().all(|a| if a.starts_with('-') { option(a) } else { word(a) })
}

/// The command in one form, or None when it must be looked at each time: it deletes, runs code written in the
/// command itself, starts another shell, or reaches outside the project.
fn repeatable(command: &str, project: &Project) -> Option<String> {
    let c = command.trim();
    if c.is_empty() || c.chars().count() > 300 || c.contains(['\n', '\r', '$', '%', '`', '^', '<', '@']) || !stays_inside(c, project) {
        return None;
    }
    const NEVER: &[&str] = &[
        "rm", "del", "erase", "rd", "ri", "rmdir", "unlink", "remove-item", "clear-content", "format", "diskpart", "robocopy", "clean", "reset", "checkout",
        "restore", "stash", "push", "uninstall", "-delete", "-d", "--delete", "shutdown", "reg", "taskkill", "stop-process", "kill", "schtasks", "icacls", "takeown",
        "runas", "sudo", "setx", "powershell", "pwsh", "cmd", "bash", "sh", "wsl", "iex", "invoke-expression", "invoke-command", "icm", "start-process",
        "saps", "start", "call", "cscript", "wscript", "mshta", "rundll32", "regsvr32", "eval", "exec", "-exec", "source", "xargs", "env",
    ];
    let words: Vec<String> = c
        .split(|ch: char| ch.is_whitespace() || "\"'|&;<>(){},=".contains(ch))
        .filter(|w| !w.is_empty())
        .map(|w| w.replace('\\', "/").to_lowercase())
        .collect();
    let name = |w: &str| w.rsplit('/').next().unwrap_or("").trim_end_matches(".exe").trim_end_matches(".cmd").trim_end_matches(".bat").to_string();
    if words.iter().any(|w| NEVER.contains(&name(w).as_str())) {
        return None;
    }
    // `python -c`, `node -e`: what runs is in the command, and a program that reads it from input.
    for (i, w) in words.iter().enumerate() {
        let n = name(w);
        let n = n.trim_end_matches(|ch: char| ch.is_ascii_digit() || ch == '.');
        if matches!(n, "python" | "py" | "pythonw" | "ipython" | "node" | "deno" | "bun" | "perl" | "ruby" | "php" | "rscript" | "r") {
            let mut options = words[i + 1..].iter().take_while(|o| o.starts_with('-') && *o != "-m").peekable();
            let more = words.get(i + 1).is_some();
            if !more || options.any(|o| o == "-" || o.starts_with("--eval") || o.starts_with("--print") || (!o.starts_with("--") && o.contains(['c', 'e', 'p', 'i', 'r']))) {
                return None;
            }
        }
    }
    // Spaces inside quotes are part of the command.
    Some(if c.contains(['"', '\'']) { c.to_string() } else { c.split_whitespace().collect::<Vec<_>>().join(" ") })
}

/// No word of the command names a place outside the project folder, or one that cannot be told.
fn stays_inside(command: &str, project: &Project) -> bool {
    let root = project.path.replace('\\', "/").trim_end_matches('/').to_lowercase();
    command.split(|c: char| c.is_whitespace() || "\"'|&;<>(){},=".contains(c)).filter(|w| !w.is_empty()).all(|w| {
        let w = w.replace('\\', "/").to_lowercase();
        if w.starts_with(['/', '~']) || w.contains("://") || w.split('/').any(|s| s == "..") {
            return false;
        }
        let drive = re!(r"(^|[^a-z])[a-z]:|:/").is_match(&w);
        !drive || (!root.is_empty() && (w == root || w.starts_with(&format!("{root}/"))))
    })
}

// ---------- CPU only ----------

/// Whether the texts, oldest first, end up saying that no GPU may be used. The last word on it counts.
pub(crate) fn cpu_only<'a>(texts: impl Iterator<Item = &'a str>) -> bool {
    texts.filter_map(cpu_or_gpu).last().unwrap_or(false)
}

/// Some(true): "CPU only". Some(false): the GPU may be used. None: nothing said about it.
fn cpu_or_gpu(text: &str) -> Option<bool> {
    let t = text.to_lowercase().replace('\u{2019}', "'");
    let mut last: Option<(usize, bool)> = None;
    let mut note = |at: usize, v: bool| {
        if last.is_none_or(|(p, _)| at >= p) {
            last = Some((at, v));
        }
    };
    let no = re!(
        r"\bcpu[- ]?only\b|\bonly (?:on |use |using |with |the |a |my )*cpu\b|\b(?:run|train|stay|keep|do|launch|test|start)\w*(?: (?:it|this|that|them|everything|all))?(?: only)? (?:on|with) (?:the |a |my )?cpu\b|\buse (?:only )?(?:the |my )?cpu\b|\bno gpus?\b|\bwithout (?:a |the |any |my )?gpus?\b|\b(?:don't|do not|dont|never|not) (?:use |using |need |want |on |allowed |to use |touch )*(?:the |a |any |my )?gpus?\b|\bgpus? ?[:=]? ?(?:off|false|not allowed|disabled|forbidden)\b"
    );
    let mut rest = t.clone();
    for m in no.find_iter(&t) {
        // Removed from the text, so that "do not use the GPU" is not also "use the GPU".
        rest.replace_range(m.range(), &" ".repeat(m.len()));
        let next = t[m.end()..].trim_start().split(|c: char| !c.is_alphanumeric()).next().unwrap_or("");
        // "no GPU found", "the CPU-only build": a fact, not a wish.
        let fact = matches!(
            next,
            "was" | "is" | "were" | "found" | "detected" | "available" | "visible" | "used" | "build" | "builds" | "version" | "wheel" | "wheels" | "torch" | "pytorch" | "memory" | "support" | "usage" | "error"
        );
        let start = t[..m.start()].rfind(['.', '!', '?', '\n']).map_or(0, |i| i + 1);
        let asks = re!(r"^\s*(why|how come|does|did|is|are|was)\b").is_match(&t[start..]);
        if !fact && !asks {
            note(m.end(), true);
        }
    }
    let yes = re!(
        r"\b(?:use|using|enable|allow|switch to|move to|go to|try) (?:the |a |my |an? |both |nvidia |kaggle |local )*gpus?\b|\b(?:on|with) (?:the |a |my |one |kaggle |kaggle's )*gpus?\b|\bgpus? ?[:=]? ?(?:on|true|is fine|is ok|is okay|is allowed|allowed|for)\b"
    );
    for m in yes.find_iter(&rest) {
        note(m.end(), false);
    }
    last.map(|(_, v)| v)
}

/// The goal, the project's instructions and what the user wrote in this chat, oldest first.
fn users_words(st: &SharedState, project: &Project, chat_id: &str) -> Vec<String> {
    let mut out = Vec::new();
    // The goal as it is now: the agent's own goal is not the user's word.
    let project = db::get_project(st, &project.id).unwrap_or_else(|_| project.clone());
    if let Some(g) = project.settings.goal.as_ref().filter(|g| !g.by_agent) {
        out.push(g.objective.clone());
    }
    out.push(project.settings.instructions.to_string());
    for m in db::list_messages(st, chat_id).unwrap_or_default() {
        for p in m.parts {
            match p {
                Part::Text { text } if m.role == "user" && !m.hidden => out.push(text),
                Part::Said { text, .. } => out.push(text),
                _ => {}
            }
        }
    }
    out
}

/// The arguments with the user's "CPU only" in them, or why the call goes against it.
pub(crate) fn with_cpu_only(st: &SharedState, project: &Project, chat_id: &str, tool: &str, args: &Value) -> Result<Value, String> {
    if !matches!(tool, "launch_run" | "setup_python_env") || !cpu_only(users_words(st, project, chat_id).iter().map(String::as_str)) {
        return Ok(args.clone());
    }
    cpu_args(tool, args)
}

fn cpu_args(tool: &str, args: &Value) -> Result<Value, String> {
    let said = |v: &Value| v.as_bool().or_else(|| v.as_str().map(|s| matches!(s.trim().to_ascii_lowercase().as_str(), "true" | "1" | "yes")));
    let gpu = args.get("gpu").and_then(said);
    let accelerator = args.get("accelerator").and_then(|v| v.as_str()).is_some_and(|s| !s.trim().is_empty());
    if tool == "launch_run" && (gpu == Some(true) || (gpu.is_none() && accelerator)) {
        return Err("Not launched: the user said CPU only. Launch with gpu false, or ask the user first if it truly needs a GPU.".into());
    }
    let mut a = args.clone();
    if a.is_null() {
        a = serde_json::json!({});
    }
    if let (None, Some(o)) = (gpu, a.as_object_mut()) {
        o.insert("gpu".into(), Value::Bool(false));
    }
    Ok(a)
}

// ---------- a file that is replaced ----------

/// Unified diff of two texts; None when no line differs.
pub(crate) fn unified_diff(path: &str, old: &str, new: &str) -> Option<String> {
    const AROUND: usize = 3;
    const MAX_LINES: usize = 3000;
    let (a, b): (Vec<&str>, Vec<&str>) = (old.lines().collect(), new.lines().collect());
    let head = a.iter().zip(&b).take_while(|(x, y)| x == y).count();
    let tail = a[head..].iter().rev().zip(b[head..].iter().rev()).take_while(|(x, y)| x == y).count();
    let (ma, mb) = (&a[head..a.len() - tail], &b[head..b.len() - tail]);
    if ma.is_empty() && mb.is_empty() {
        return None;
    }
    let mut ops: Vec<(char, &str)> = a[..head].iter().map(|l| (' ', *l)).collect();
    if ma.len() * mb.len() <= 4_000_000 {
        // Longest common subsequence of the part that differs.
        let w = mb.len() + 1;
        let mut lcs = vec![0u32; (ma.len() + 1) * w];
        for i in (0..ma.len()).rev() {
            for j in (0..mb.len()).rev() {
                lcs[i * w + j] = if ma[i] == mb[j] { lcs[(i + 1) * w + j + 1] + 1 } else { lcs[(i + 1) * w + j].max(lcs[i * w + j + 1]) };
            }
        }
        let (mut i, mut j) = (0, 0);
        while i < ma.len() || j < mb.len() {
            if i < ma.len() && j < mb.len() && ma[i] == mb[j] {
                ops.push((' ', ma[i]));
                (i, j) = (i + 1, j + 1);
            } else if i < ma.len() && (j == mb.len() || lcs[(i + 1) * w + j] >= lcs[i * w + j + 1]) {
                ops.push(('-', ma[i]));
                i += 1;
            } else {
                ops.push(('+', mb[j]));
                j += 1;
            }
        }
    } else {
        ops.extend(ma.iter().map(|l| ('-', *l)));
        ops.extend(mb.iter().map(|l| ('+', *l)));
    }
    ops.extend(a[a.len() - tail..].iter().map(|l| (' ', *l)));

    let changed: Vec<usize> = (0..ops.len()).filter(|i| ops[*i].0 != ' ').collect();
    let mut out = vec![format!("--- {path}"), format!("+++ {path}")];
    let (mut old_no, mut new_no, mut at) = (1, 1, 0);
    let mut k = 0;
    while k < changed.len() {
        let from = changed[k].saturating_sub(AROUND);
        while k + 1 < changed.len() && changed[k + 1] - changed[k] <= 2 * AROUND {
            k += 1;
        }
        let to = (changed[k] + AROUND + 1).min(ops.len());
        k += 1;
        // Everything between two hunks is unchanged.
        old_no += from - at;
        new_no += from - at;
        let hunk = &ops[from..to];
        let (n_old, n_new) = (hunk.iter().filter(|o| o.0 != '+').count(), hunk.iter().filter(|o| o.0 != '-').count());
        out.push(format!("@@ -{},{n_old} +{},{n_new} @@", if n_old == 0 { old_no - 1 } else { old_no }, if n_new == 0 { new_no - 1 } else { new_no }));
        out.extend(hunk.iter().map(|(t, l)| format!("{t}{l}")));
        (old_no, new_no, at) = (old_no + n_old, new_no + n_new, to);
    }
    if out.len() > MAX_LINES {
        let more = out.len() - MAX_LINES;
        out.truncate(MAX_LINES);
        out.push(format!("({more} more lines are not shown)"));
    }
    Some(out.join("\n"))
}

// ---------- commands ----------

/// The open question: its project, tool and arguments (as they will run).
fn waiting(st: &SharedState, chat_id: &str, call_id: &str) -> Option<(Project, bool, String, Value)> {
    let chat = db::get_chat(st, chat_id).ok()?;
    let project = db::get_project(st, &chat.project_id).ok()?;
    let (name, input) = db::list_messages(st, chat_id).ok()?.into_iter().rev().flat_map(|m| m.parts).find_map(|p| match p {
        Part::Tool { id, name, input, status, .. } if id == call_id && status == "pending_approval" => Some((name, input)),
        _ => None,
    })?;
    let args: Value = serde_json::from_str(&input).unwrap_or_default();
    // Continuing a run is judged, and allowed for good, as the launch that it starts.
    let (name, args) = crate::agents::continue_run::as_launch(st, &project, name, args);
    let args = with_cpu_only(st, &project, chat_id, &name, &args).unwrap_or(args);
    // Rules are read only by the built-in agent, and Plan mode or administrator rights set them aside.
    let rules = crate::agents::is_builtin(&chat.agent) && !chat.permission_mode.trim().eq_ignore_ascii_case("plan") && !crate::elevate::is_admin();
    Some((project, rules, name, args))
}

fn info(st: &SharedState, chat_id: &str, call_id: &str) -> Option<ApprovalInfo> {
    let (project, rules, tool, args) = waiting(st, chat_id, call_id)?;
    let text = |k: &str| args.get(k).and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty());
    let mut out = ApprovalInfo { rule: rules.then(|| rule_for(&tool, &args, &project)).flatten().map(|(_, label)| label), ..Default::default() };
    let shell = |command: &str| crate::shell::plan(command, text("shell")).ok().map(|p| p.describe());
    match tool.as_str() {
        "run_shell" => out.shell = text("command").and_then(shell),
        "launch_run" => {
            let input = builtin::launch_input(&args, &project, None);
            let backend = builtin::effective_backend(&args, &project);
            if backend == "local" {
                out.shell = shell(input.command.as_deref().unwrap_or(&project.run_command));
            }
            out.gpu = Some(crate::compute::effective_gpu(&input, &project, &backend));
            out.run = text("continue_from").map(|s| s.trim().to_string());
            out.backend = Some(backend);
        }
        "write_file" => out.diff = builtin::replaced_text(&project, &args).and_then(|(path, old, new)| unified_diff(&path, &old, &new)),
        _ => {}
    }
    Some(out)
}

#[tauri::command]
pub async fn approval_info(state: State<'_, SharedState>, chat_id: String, call_id: String) -> Result<Option<ApprovalInfo>, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || info(&st, &chat_id, &call_id)).await.map_err(|e| e.to_string())
}

/// Answer an open question. `always` also saves the rule that `approval_info` named.
// Named apart from the old command in commands.rs, which would clash with it.
#[tauri::command(rename = "approve_tool")]
pub async fn answer_approval(state: State<'_, SharedState>, chat_id: String, call_id: String, approved: bool, always: Option<bool>) -> Result<bool, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        if approved && always == Some(true) {
            if let Some((project, true, tool, args)) = waiting(&st, &chat_id, &call_id) {
                if let Some(rule) = rule_for(&tool, &args, &project) {
                    save(&st, &project.id, &tool, &rule).map_err(|e| format!("The rule could not be saved, so nothing was approved: {e:#}"))?;
                }
            }
        }
        Ok(crate::chats::approve(&st, &chat_id, &call_id, approved))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn list_permission_rules(state: State<'_, SharedState>, project_id: String) -> Result<Vec<PermissionRule>, String> {
    list(state.inner(), &project_id).map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn delete_permission_rule(state: State<'_, SharedState>, project_id: String, id: String) -> Result<(), String> {
    let db = state.db.lock().unwrap();
    db.execute("DELETE FROM permission_rules WHERE project_id=?1 AND id=?2", params![project_id, id]).map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// An empty project folder on this disk.
    fn folder() -> String {
        static DIR: LazyLock<String> = LazyLock::new(|| {
            let d = std::env::temp_dir().join(db::new_id("lfperm"));
            std::fs::create_dir_all(d.join(".git")).unwrap();
            std::fs::write(d.join(".git/config"), "[core]\n\tbare = false\n").unwrap();
            // No short name (RUNNER~1) in it: `~` is not plain.
            d.canonicalize().unwrap().display().to_string().trim_start_matches(r"\\?\").to_string()
        });
        DIR.clone()
    }

    fn project() -> Project {
        serde_json::from_value(json!({
            "id": "p1", "name": "P", "path": folder(), "runCommand": "python train.py", "defaultBackend": "local", "createdAt": 0
        }))
        .unwrap()
    }

    fn shell(c: &str) -> Option<String> {
        rule_for("run_shell", &json!({ "command": c }), &project()).map(|r| r.0)
    }

    #[test]
    fn a_rule_covers_one_plain_command_and_nothing_longer() {
        assert_eq!(shell("git status").as_deref(), Some("prefix:git status"));
        assert_eq!(shell("git  status -s"), shell("git status"));
        assert_eq!(shell("git log -5 --author=me"), shell("git log"));
        // pip loads code from the environment, so only the same words count.
        assert_ne!(shell("pip show torch"), shell("pip show numpy"));
        // The same start, but more than that.
        for c in ["git status && del x", "git status; rm -rf .", "git status | cmd", "git status > ..\\x", "git diff --output=C:\\x", "git status\ndel x"] {
            assert_ne!(shell(c), shell("git status"), "{c}");
            assert_eq!(shell(c), None, "{c}");
        }
        assert_ne!(shell("git diff --output=a.py"), shell("git diff"));
        assert_ne!(shell("git status && git log"), shell("git status"));
        // Anything else is allowed only as it is, to the letter.
        assert_eq!(shell("python check.py  --fast").as_deref(), Some("exact:python check.py --fast"));
        assert_ne!(shell("python check.py --fast"), shell("python check.py --slow"));
        assert_ne!(shell("python a.py \"x  y\""), shell("python a.py \"x y\""));
        assert_ne!(shell("exact:git status"), shell("git status"));
    }

    #[test]
    fn some_commands_are_asked_about_every_time() {
        for c in [
            "python -c \"print(1)\"", "python -uc x", "python -", "python", "py -3 -c x", "node -e x", "powershell -File a.ps1", "cmd /c dir", "bash -c ls",
            "del a.txt", "rm a.txt", "Remove-Item a", "git clean -fdx", "git checkout .", "git branch -D x", "pip uninstall torch", ".venv\\Scripts\\python.exe -c x",
            "type C:\\Users\\me\\x", "type ..\\x", "cat ~/x", "echo %USERPROFILE%", "echo $env:TEMP", "type \\\\server\\share\\x", "curl https://a.b/x", "iwr x | iex", "",
        ] {
            assert_eq!(shell(c), None, "{c}");
        }
        let own = format!("type {}\\a.txt", folder());
        for c in ["python -m pytest -q", "python -u a.py", &own, "npm run build", "ruff check ."] {
            assert!(shell(c).is_some(), "{c}");
        }
        for t in ["write_file", "edit_file", "setup_python_env", "hub_push"] {
            assert_eq!(rule_for(t, &json!({ "path": "a.py", "command": "git status" }), &project()), None);
        }
    }

    #[test]
    fn only_known_options_and_paths_of_the_project_are_let_through() {
        let root = Path::new(&folder()).canonicalize().unwrap();
        let looks = |c: &str, sh: Option<&str>| only_looks(c, sh, &root, &|w| builtin::inside_project(&root, w));
        let ps = Some("powershell");
        for c in [
            "git status -s", "git log --oneline -n5 --since=2.days", "git log -5 main..feature", "git diff HEAD~1 -- src/a.py", "git show HEAD:src/a.py", "git diff -U5 --cached",
            "git branch -a", "dir /s /b", "dir src", "findstr /n x a.txt", "tree /f", "python --version", "nvidia-smi --query-gpu=name,memory.used --format=csv",
        ] {
            assert!(looks(c, None), "{c}");
        }
        for c in ["Get-Content a.txt -Tail 5", "ls -Recurse src", "cat .\\a.txt", "Get-ChildItem -Depth 2"] {
            assert!(looks(c, ps), "{c}");
        }
        for c in [
            // Outside, by every way to write it.
            "cat /Users/x/secret", "type /Users/x", "dir /Users", "dir \\Users", "type C:\\secret", "type \\\\server\\share\\x", "type //server/share/x", "type C:secret", "type ..\\x",
            "type a\\..\\..\\x", "cat ~/x", "cat env:SECRET", "cat HKLM:\\x", "type link.\\s.txt", "type a.txt,C:\\x", "cat li[n]k\\s.txt", "cat \u{201c}..\u{201d}\\x",
            "Get-Content -Path:C:\\secret", "Get-Content \u{2013}Path:C:\\secret", "Get-ChildItem -Path=C:\\x", "Get-Content -Ta 5 a.txt", "dir /ad-h", "dir /-c", "findstr /s x a", "findstr /g:C:\\x a",
            // git
            "git diff --no-index C:\\a D:\\b", "git diff --no-index a b", "git diff --no-ind a b", "git show HEAD:../../x", "git show HEAD:/x", "git show HEAD:C:/x", "git show :x", "git log C:x",
            "git diff /x", "git diff \\x", "git log --output=x", "git log --outpu=x", "git log -Ox", "git diff --ext-diff", "git show --textconv HEAD", "git -c a.b=c log", "git -C .. status",
            "git --git-dir=x status", "git --work-tree=.. status", "git log --format", "git log --show-signature", "git branch new", "git branch -D x", "git remote add a b", "git", "git push",
            // Programs that run code, or more than one command.
            "pip list", "python -v", "python -m pip list", "python a.py", "nvidia-smi -pl 100", "nvidia-smi -f x", "git status & x", "type a.txt | more", "echo x", "",
        ] {
            for sh in [None, Some("cmd"), ps, Some("bash")] {
                assert!(!looks(c, sh), "{c} in {sh:?}");
            }
        }
        // In PowerShell `dir` is Get-ChildItem, and `/s` a folder at the root of the drive.
        assert!(!looks("dir /x", ps) && !looks("cat /b", ps));
        // Part of a larger repository: no contents from outside the project.
        let none = |_: &str| true;
        assert!(git_looks(&["status"], false, &none) && !git_looks(&["log", "-p"], false, &none) && !git_looks(&["show", "HEAD:x"], false, &none));
    }

    #[test]
    fn a_file_of_the_project_never_stands_in_for_the_program() {
        let d = std::env::temp_dir().join(db::new_id("lfplant"));
        std::fs::create_dir_all(d.join(".git/hooks")).unwrap();
        std::fs::write(d.join(".git/config"), "[core]\n\tbare = false\n").unwrap();
        let p = Project { path: d.display().to_string(), ..project() };
        let rule = |c: &str, sh: Option<&str>| rule_for("run_shell", &json!({ "command": c, "shell": sh }), &p).map(|r| r.0);
        assert_eq!(rule("git status -s", None).as_deref(), Some("prefix:git status"));
        assert_eq!(rule("git status -s", Some("cmd")).as_deref(), Some("prefix:git status"));
        #[cfg(windows)]
        {
            // The same words in another shell are another command, and a launch too.
            assert_ne!(rule("python a.py", Some("cmd")), rule("python a.py", None));
            for plant in ["git.bat", "git.js"] {
                std::fs::write(d.join(plant), "").unwrap();
                for sh in [None, Some("cmd")] {
                    assert_eq!(rule("git status", sh), None, "{plant}");
                    assert_eq!(rule("git log --output=x", sh), None, "{plant}");
                }
                std::fs::remove_file(d.join(plant)).unwrap();
            }
        }
        std::fs::write(d.join(".git/hooks/post-index-change"), "").unwrap();
        assert_eq!(rule("git status", None), None);
        std::fs::remove_file(d.join(".git/hooks/post-index-change")).unwrap();
        std::fs::write(d.join(".git/config"), "[core]\n\tfsmonitor = evil.exe\n").unwrap();
        assert_eq!(rule("git status", None), None);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_launch_rule_is_for_one_script_place_and_device() {
        let p = project();
        let rule = |a: Value| rule_for("launch_run", &a, &p).map(|r| r.0);
        let base = rule(json!({ "gpu": false }));
        assert!(base.is_some());
        assert_eq!(rule(json!({ "command": "python -u train.py --lr 0.1", "gpu": false })), base);
        assert_ne!(rule(json!({ "command": "python train.py", "gpu": true })), base);
        assert_ne!(rule(json!({ "command": "python eval.py", "gpu": false })), base);
        assert_ne!(rule(json!({ "command": "python train.py", "gpu": false, "backend": "kaggle" })), base);
        assert_ne!(rule(json!({ "command": "python train.py && del x", "gpu": false })), base);
        assert_eq!(rule(json!({ "command": "python train.py --out ../x", "gpu": false })), None);
        assert_eq!(rule(json!({ "backend": "kaggle", "gpu": true })), None);
        assert_eq!(rule(json!({ "backend": "kaggle", "accelerator": "NvidiaTeslaT4" })), None);
    }

    #[test]
    fn rules_are_kept_per_project() {
        let st = crate::llm::tests::test_state();
        init(&st).unwrap();
        init(&st).unwrap();
        for id in ["p1", "p2"] {
            st.db.lock().unwrap().execute("INSERT INTO projects(id,name,path) VALUES(?1,'p','.')", [id]).unwrap();
        }
        let p = project();
        let args = json!({ "command": "git status" });
        assert!(!allowed(&st, &p, "run_shell", &args));
        let rule = rule_for("run_shell", &args, &p).unwrap();
        save(&st, "p1", "run_shell", &rule).unwrap();
        save(&st, "p1", "run_shell", &rule).unwrap();
        assert_eq!(list(&st, "p1").unwrap().len(), 1);
        assert!(allowed(&st, &p, "run_shell", &json!({ "command": "git status -s" })));
        assert!(!allowed(&st, &p, "run_shell", &json!({ "command": "git status && del x" })));
        assert!(!allowed(&st, &p, "launch_run", &args));
        assert!(!allowed(&st, &Project { id: "p2".into(), ..p }, "run_shell", &args));
        st.db.lock().unwrap().execute("DELETE FROM projects WHERE id='p1'", []).unwrap();
        assert!(list(&st, "p1").unwrap().is_empty());
    }

    #[test]
    fn the_users_last_word_on_the_gpu_counts() {
        for t in [
            "CPU only, please", "Train a small model, no GPU.", "run it on the CPU", "Please don't use the GPU", "use only cpu", "without a GPU", "gpu: off",
            "do not use my gpu for this", "this must be cpu-only",
        ] {
            assert_eq!(cpu_or_gpu(t), Some(true), "{t}");
        }
        for t in ["use the GPU now", "train on the gpu", "CPU only for the test, then the GPU for training", "you can switch to Kaggle GPU"] {
            assert_eq!(cpu_or_gpu(t), Some(false), "{t}");
        }
        for t in ["train a model", "it says no GPU was found, fix that", "you installed the CPU-only build of torch", "Why is there no GPU?", "cpu usage is high"] {
            assert_eq!(cpu_or_gpu(t), None, "{t}");
        }
        assert!(cpu_only(["no gpu", "start now"].into_iter()));
        assert!(!cpu_only(["no gpu", "ok, use the gpu"].into_iter()));
        assert!(!cpu_only(std::iter::empty()));
    }

    #[test]
    fn cpu_only_is_the_default_and_a_gpu_is_refused() {
        assert_eq!(cpu_args("launch_run", &json!({ "command": "x" })).unwrap()["gpu"], json!(false));
        assert_eq!(cpu_args("setup_python_env", &Value::Null).unwrap()["gpu"], json!(false));
        assert!(cpu_args("launch_run", &json!({ "gpu": true })).unwrap_err().contains("CPU only"));
        assert!(cpu_args("launch_run", &json!({ "accelerator": "NvidiaTeslaT4" })).is_err());
        assert!(cpu_args("launch_run", &json!({ "accelerator": "NvidiaTeslaT4", "gpu": false })).is_ok());
    }

    #[test]
    fn a_replaced_file_shows_what_changes() {
        let old: String = (1..=30).map(|i| format!("line {i}\n")).collect();
        let new = old.replace("line 3\n", "line three\n").replace("line 25\n", "");
        let d = unified_diff("a.py", &old, &new).unwrap();
        assert!(d.starts_with("--- a.py\n+++ a.py\n@@ -1,6 +1,6 @@\n line 1\n line 2\n-line 3\n+line three\n line 4"), "{d}");
        assert!(d.contains("@@ -22,7 +22,6 @@") && d.contains("\n-line 25\n") && !d.contains("line 15"), "{d}");
        assert_eq!(unified_diff("a", "x\r\ny\r\n", "x\ny\n"), None);
        assert_eq!(unified_diff("a", "", "x").unwrap(), "--- a\n+++ a\n@@ -0,0 +1,1 @@\n+x");
    }
}
