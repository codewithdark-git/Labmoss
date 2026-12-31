//! The one way Labmoss runs a command line on this PC (agent commands and local runs).
//!
//! Shells: cmd.exe for plain program calls (arguments reach the program unchanged), Windows
//! PowerShell for everything written in PowerShell, and the bash of Git for Windows, when it is
//! installed, for Linux-style commands (grep, tail, `2>/dev/null`, ...). `plan` picks one from
//! the command's own syntax; a shell the caller names is only a hint. A shell that this PC does not
//! let start is avoided when another one can run the same text, and Linux commands that no shell here
//! can run are refused with their PowerShell form. `plan` also repairs the cases that otherwise
//! fail silently: cmd.exe runs only the first line of a multi-line command and still exits
//! 0, does nothing for `python -c '...'`, and Windows PowerShell has no `&&`. Python code given
//! with `python -c` over several lines runs from a .py file, with no shell quoting in the way.
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use crate::proc;
use crate::state::SharedState;
use crate::system;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Shell {
    Cmd,
    PowerShell,
    /// The bash of Git for Windows (never the WSL launcher in System32).
    Bash,
    /// `python -c` code written to a .py file and run with that Python.
    Python,
    /// One plain program call, started directly: no shell in between that Windows could refuse to start.
    Program,
}

impl Shell {
    pub fn label(self) -> &'static str {
        match self {
            Shell::Cmd => "cmd",
            Shell::PowerShell => "powershell",
            Shell::Bash => "bash",
            Shell::Python => "python",
            Shell::Program => "none (started directly)",
        }
    }
}

/// A command ready to run: the shell and the text it gets. For `Shell::Python`, `text` is the
/// Python code and `program` the Python the command named (python, py, python3).
#[derive(Debug, Clone, PartialEq)]
pub struct Plan {
    pub shell: Shell,
    pub text: String,
    pub program: String,
}

impl Plan {
    /// The shell in words, for the user.
    pub fn describe(&self) -> String {
        match self.shell {
            Shell::Cmd => "Command Prompt (cmd.exe)".into(),
            Shell::PowerShell => format!("Windows PowerShell {}", version(Shell::PowerShell).unwrap_or_else(|| "5.1".into())),
            Shell::Bash => match version(Shell::Bash) {
                Some(v) => format!("Git Bash {v}"),
                None => "Git Bash".into(),
            },
            Shell::Python => "None: Python runs the code from a file".into(),
            Shell::Program => format!("None: {} starts directly", self.program),
        }
    }
}

// ---------- which shells work on this PC ----------

/// Shells that Windows did not let start (security software is the usual cause), or that did not answer.
static BLOCKED: Mutex<Vec<Shell>> = Mutex::new(Vec::new());
static VERSIONS: Mutex<Vec<(Shell, String)>> = Mutex::new(Vec::new());
const PROBE_WAIT: Duration = Duration::from_secs(5);

fn blocked() -> Vec<Shell> {
    BLOCKED.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

/// Remember that a shell does not start here, so `plan` avoids it where it can.
pub fn mark_blocked(shell: Shell) {
    let mut b = BLOCKED.lock().unwrap_or_else(|e| e.into_inner());
    if matches!(shell, Shell::Cmd | Shell::PowerShell | Shell::Bash) && !b.contains(&shell) {
        b.push(shell);
    }
}

fn mark_works(shell: Shell) {
    BLOCKED.lock().unwrap_or_else(|e| e.into_inner()).retain(|s| *s != shell);
}

fn version(shell: Shell) -> Option<String> {
    VERSIONS.lock().unwrap_or_else(|e| e.into_inner()).iter().find(|(s, _)| *s == shell).map(|(_, v)| v.clone())
}

/// Start each shell once with a harmless command, off the UI thread. One that does not answer is tried
/// again a minute later: right after a start the PC may only be slow.
pub fn probe() {
    std::thread::spawn(|| {
        let mut left = vec![Shell::Cmd, Shell::PowerShell, Shell::Bash];
        for round in 0..2 {
            if round > 0 {
                std::thread::sleep(Duration::from_secs(60));
            }
            left.retain(|s| match answers(*s) {
                None => false,
                Some(true) => {
                    mark_works(*s);
                    false
                }
                Some(false) => {
                    mark_blocked(*s);
                    true
                }
            });
            if left.is_empty() {
                return;
            }
        }
        eprintln!("[shell] do not start on this PC: {left:?}");
    });
}

/// Whether a shell starts and answers in time; None when it is not installed.
fn answers(shell: Shell) -> Option<bool> {
    let mut c = match shell {
        Shell::Cmd if cfg!(windows) => {
            let mut c = proc::std_command(cmd_exe());
            c.args(["/d", "/c", "echo ok"]);
            c
        }
        Shell::PowerShell if cfg!(windows) => {
            let mut c = proc::std_command(powershell_exe());
            c.args(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "$PSVersionTable.PSVersion.ToString()"]);
            c
        }
        Shell::Bash => {
            let mut c = proc::std_command(git_bash()?);
            c.args(["--noprofile", "--norc", "-c", "echo ${BASH_VERSION%%(*}"]);
            c
        }
        _ => return None,
    };
    c.stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::null());
    let Ok(mut child) = c.spawn() else { return Some(false) };
    let until = Instant::now() + PROBE_WAIT;
    loop {
        match child.try_wait() {
            Ok(Some(s)) => {
                let mut said = String::new();
                if let Some(mut o) = child.stdout.take() {
                    let _ = std::io::Read::read_to_string(&mut o, &mut said);
                }
                let said = said.trim();
                if s.success() && shell != Shell::Cmd && !said.is_empty() && said.len() < 40 {
                    let mut v = VERSIONS.lock().unwrap_or_else(|e| e.into_inner());
                    v.retain(|(x, _)| *x != shell);
                    v.push((shell, said.to_string()));
                }
                return Some(s.success() && !said.is_empty());
            }
            Ok(None) if Instant::now() < until => std::thread::sleep(Duration::from_millis(50)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Some(false);
            }
        }
    }
}

/// The shells of this PC, for the agent's instructions.
pub fn on_this_pc() -> String {
    let off = blocked();
    let name = |s: Shell| {
        let v = version(s);
        let n = match s {
            Shell::PowerShell => format!("Windows PowerShell {}", v.unwrap_or_else(|| "5.1".into())),
            Shell::Bash => v.map(|v| format!("Git Bash {v}")).unwrap_or_else(|| "Git Bash".into()),
            _ => "cmd.exe".into(),
        };
        if off.contains(&s) { format!("{n} (blocked on this PC, so avoided)") } else { n }
    };
    let bash = if git_bash().is_some() { name(Shell::Bash) } else { "no bash (Linux commands such as grep, head, tail and ls -la do not exist)".into() };
    format!("{}, {}, {bash}", name(Shell::PowerShell), name(Shell::Cmd))
}

/// After a shell was refused by Windows: another plan for the same command, when one can run it.
pub fn fallback(command: &str, requested: Option<&str>, failed: &Plan) -> Option<Plan> {
    if !blocked().contains(&failed.shell) {
        return None;
    }
    plan(command, requested).ok().filter(|p| p.shell != failed.shell)
}

/// The bash of Git for Windows, if it is installed. Looked up once.
pub fn git_bash() -> Option<PathBuf> {
    static BASH: std::sync::OnceLock<Option<PathBuf>> = std::sync::OnceLock::new();
    BASH.get_or_init(find_git_bash).clone()
}

fn find_git_bash() -> Option<PathBuf> {
    if !cfg!(windows) {
        return Some(PathBuf::from("bash"));
    }
    let mut cands: Vec<PathBuf> = Vec::new();
    for var in ["ProgramFiles", "ProgramW6432", "ProgramFiles(x86)"] {
        if let Some(p) = std::env::var_os(var) {
            cands.push(PathBuf::from(p).join("Git").join("bin").join("bash.exe"));
        }
    }
    if let Some(p) = std::env::var_os("LOCALAPPDATA") {
        cands.push(PathBuf::from(p).join("Programs").join("Git").join("bin").join("bash.exe"));
    }
    if let Some(p) = std::env::var_os("USERPROFILE") {
        cands.push(PathBuf::from(p).join("scoop").join("apps").join("git").join("current").join("bin").join("bash.exe"));
    }
    // git.exe on PATH lives in <git>\cmd or <git>\mingw64\bin.
    if let Some(git) = proc::which("git") {
        for up in git.ancestors().skip(1).take(3) {
            cands.push(up.join("bin").join("bash.exe"));
        }
    }
    cands.into_iter().find(|p| p.is_file() && !is_wsl_launcher(p))
}

fn is_wsl_launcher(p: &Path) -> bool {
    p.to_string_lossy().to_ascii_lowercase().contains("\\windows\\system32")
}

/// Characters of `s` with whether each one is inside quotes.
fn quoted_map(s: &str) -> Vec<(char, bool)> {
    let mut out = Vec::with_capacity(s.len());
    let mut q: Option<char> = None;
    let mut prev = ' ';
    for c in s.chars() {
        match q {
            Some(open) => {
                out.push((c, true));
                if c == open && prev != '\\' {
                    q = None;
                }
            }
            // A single quote opens a string only at the start of a word ("don't" does not).
            None if c == '"' || (c == '\'' && !prev.is_alphanumeric()) => {
                q = Some(c);
                out.push((c, true));
            }
            None => out.push((c, false)),
        }
        prev = c;
    }
    out
}

/// The command with everything inside quotes blanked, for syntax checks.
fn unquoted(s: &str) -> String {
    quoted_map(s).into_iter().map(|(c, q)| if q && c != '\n' { '_' } else { c }).collect()
}

fn has_quoted_newline(s: &str) -> bool {
    quoted_map(s).iter().any(|(c, q)| *q && *c == '\n')
}

macro_rules! re {
    ($p:expr) => {{
        static R: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| regex::Regex::new($p).unwrap());
        &*R
    }};
}

/// Syntax only PowerShell understands.
fn is_powershell(cmd: &str) -> bool {
    let u = unquoted(cmd);
    re!(r"(?m)(^|[\s|;({=])(Get|Set|New|Remove|Test|Select|Where|ForEach|Sort|Measure|Write|Out|Invoke|Start|Stop|Copy|Move|Rename|Join|Split|Resolve|Import|Export|ConvertTo|ConvertFrom|Expand|Compress|Format|Group|Compare|Add|Clear|Wait|Push|Pop|Tee)-[A-Z][A-Za-z]+").is_match(&u)
        || re!(r"(?i)\$env:|\$\w+\s*=|\$_\b|\$\(|\$null\b|\$true\b|\$false\b|-ErrorAction\b|-Recurse\b").is_match(&u)
        || re!(r#"(?m)@['"]\s*$"#).is_match(cmd)
        || re!(r"(?m)^\s*#").is_match(&u)
        // Words cmd.exe does not have but PowerShell does, at the start of a command.
        || re!(r"(?im)(^|[;&|]\s*)(ls|cat|pwd|rm|cp|mv|sleep|clear|tee|foreach)(\s|$)").is_match(&u)
}

/// PowerShell-only syntax that is not also bash: cmdlets, variables, here-strings.
fn is_powershell_strict(cmd: &str) -> bool {
    let u = unquoted(cmd);
    re!(r"(?m)(^|[\s|;({=])(Get|Set|New|Remove|Test|Select|Where|ForEach|Sort|Measure|Write|Out|Invoke|Start|Stop|Copy|Move|Rename|Join|Split|Resolve|Import|Export|ConvertTo|ConvertFrom|Expand|Compress|Format|Group|Compare|Add|Clear|Wait|Push|Pop|Tee)-[A-Z][A-Za-z]+").is_match(&u)
        || re!(r"(?i)\$env:|\$_\b|\$null\b|\$true\b|\$false\b|-ErrorAction\b|-Recurse\b").is_match(&u)
        || re!(r"(?m)^\s*\$\w+\s*=").is_match(&u)
        || re!(r#"(?m)@['"]\s*$"#).is_match(cmd)
}

/// Linux-style commands: the tools and redirections of a Unix shell.
fn is_bash(cmd: &str) -> bool {
    let u = unquoted(cmd);
    re!(r"/dev/null|&>|<<").is_match(&u)
        || re!(r"(?m)(^|[|;&(]\s*)(grep|egrep|fgrep|head|tail|wc|sed|awk|xargs|which|touch|chmod|uname|nproc|du|df|export|source|basename|dirname|realpath|cut|tr|uniq|bash|sh)(\s|$)").is_match(&u)
        || re!(r"(?m)(^|[|;&(]\s*)ls\s+-[A-Za-z]").is_match(&u)
        || re!(r"(?m)(^|[|;&(]\s*)(rm|cp|mv)\s+-[rRfvpiau]{1,4}(\s|$)").is_match(&u)
        || re!(r"(?m)(^|[|;&(]\s*)mkdir\s+-p(\s|$)").is_match(&u)
        || re!(r"(?m)(^|[|;&(]\s*)find\s+\S+\s+-(name|iname|type|maxdepth|mindepth|mtime|size|path)\b").is_match(&u)
        || re!(r"(?m)(^|[|;&(]\s*)[A-Z_][A-Z0-9_]*=\S*\s+[A-Za-z.]").is_match(&u)
        || re!(r"(?m)(^|[|;&(]\s*)\./\S+\.sh\b").is_match(&u)
}

/// `python -c "<code>"` as the whole command, with code over several lines: (program, code).
fn python_code(command: &str) -> Option<(String, String)> {
    let c = re!(r#"(?s)^\s*(py|python3?|python\.exe|python3\.exe)\s+-c\s+(?:"((?:[^"\\]|\\.)*)"|'((?:[^']|'')*)')\s*$"#).captures(command)?;
    let code = match (c.get(2), c.get(3)) {
        (Some(d), _) => d.as_str().replace("\\\"", "\""),
        (_, Some(s)) => s.as_str().replace("''", "'"),
        _ => return None,
    };
    code.contains('\n').then(|| (c[1].to_string(), code))
}

/// Syntax of cmd.exe that PowerShell 5.1 does not have; `||` is also bash.
fn is_cmd(cmd: &str) -> bool {
    is_cmd_only(cmd) || unquoted(cmd).contains("||")
}

/// Syntax only cmd.exe understands.
fn is_cmd_only(cmd: &str) -> bool {
    let u = unquoted(cmd);
    re!(r"(?i)%[a-z_][a-z0-9_]*%").is_match(cmd)
        || re!(r"(?im)(^|[&|]\s*)(set\s+[a-z_][a-z0-9_]*=|if\s+(not\s+)?(exist|errorlevel|defined)\b|for\s+(/\w\s+)?%|call\s)").is_match(&u)
        || re!(r"(?i)>\s*nul\b").is_match(&u)
        || re!(r"(?im)(^|[&|]\s*)(dir|del|erase|copy|move|rmdir|rd|xcopy|start|mklink|ver)\b[^&|\n]*\s/[a-z]").is_match(&u)
}

/// Quotes and `;` that mean nothing to cmd.exe.
fn needs_powershell(command: &str) -> bool {
    let single = re!(r"(^|[\s=])'").is_match(command) && quoted_map(command).iter().any(|(c, q)| *q && *c == '\'');
    single || has_quoted_newline(command) || re!(r";(\s|$)").is_match(&unquoted(command))
}

/// `\` at the end of a line continues it on Linux and means nothing here: the lines become one, so a
/// `python train.py \` over several lines needs no Linux shell.
fn join_lines(command: &str) -> String {
    if !re!(r"[ \t]\\[ \t]*\n").is_match(command) || command.contains("<<") || is_powershell_strict(command) {
        return command.to_string();
    }
    let map = quoted_map(command);
    let mut out = String::with_capacity(command.len());
    let mut i = 0;
    while i < map.len() {
        let (c, q) = map[i];
        if c == '\\' && !q && out.ends_with([' ', '\t']) {
            let mut k = i + 1;
            while map.get(k).is_some_and(|(c, _)| matches!(c, ' ' | '\t')) {
                k += 1;
            }
            if map.get(k).is_some_and(|(c, _)| *c == '\n') {
                i = k + 1;
                while map.get(i).is_some_and(|(c, _)| matches!(c, ' ' | '\t')) {
                    i += 1;
                }
                continue;
            }
        }
        out.push(c);
        i += 1;
    }
    out
}

/// Linux commands in `command` that neither cmd.exe nor PowerShell has, each with what to write instead.
fn linuxisms(command: &str, powershell: bool, has: &dyn Fn(&str) -> bool) -> Vec<(String, &'static str)> {
    const FORMS: &[(&str, &str)] = &[
        ("grep", "Select-String -Path <file> -Pattern \"<text>\", or: ... | Select-String \"<text>\""),
        ("egrep", "Select-String -Pattern \"<text>\""),
        ("fgrep", "Select-String -SimpleMatch \"<text>\""),
        ("head", "Get-Content <file> -TotalCount 20, or: ... | Select-Object -First 20"),
        ("tail", "Get-Content <file> -Tail 20, or: ... | Select-Object -Last 20"),
        ("wc", "(Get-Content <file>).Count"),
        ("du", "(Get-ChildItem <folder> -Recurse -File | Measure-Object Length -Sum).Sum"),
        ("df", "Get-PSDrive -PSProvider FileSystem"),
        ("which", "(Get-Command <name>).Source"),
        ("touch", "New-Item <file>"),
        ("uname", "[Environment]::OSVersion"),
        ("nproc", "$env:NUMBER_OF_PROCESSORS"),
        ("export", "$env:NAME = \"value\""),
        ("uniq", "Select-Object -Unique"),
        ("xargs", "ForEach-Object { ... $_ }"),
        ("basename", "Split-Path <path> -Leaf"),
        ("dirname", "Split-Path <path>"),
        ("realpath", "(Resolve-Path <path>).Path"),
    ];
    let u = unquoted(command);
    let mut out: Vec<(String, &'static str)> = Vec::new();
    let mut add = |what: &str, form: &'static str| {
        if !out.iter().any(|(w, _)| w == what) {
            out.push((what.to_string(), form));
        }
    };
    for c in re!(r"(?m)(?:^|[|;&(]\s*)(grep|egrep|fgrep|head|tail|wc|sed|awk|xargs|which|touch|chmod|uname|nproc|du|df|export|source|basename|dirname|realpath|cut|tr|uniq|bash|sh)(?:\s|$)").captures_iter(&u) {
        if !has(&c[1]) {
            let form = FORMS.iter().find(|(n, _)| *n == &c[1]).map_or("a short Python script", |(_, f)| f);
            add(&c[1], form);
        }
    }
    let rules: [(bool, &str, &'static str); 9] = [
        (re!(r"/dev/null|&>").is_match(&u), "/dev/null", "$null, as in 2>$null"),
        (u.contains("<<"), "<<", "a script file: write it with write_file, then run it"),
        (re!(r"(?m)(^|[|;&(]\s*)ls\s+-[A-Za-z]{1,4}(\s|$)").is_match(&u), "ls -la", "Get-ChildItem -Force"),
        (re!(r"(?m)(^|[|;&(]\s*)rm\s+-[rRfvi]{1,4}(\s|$)").is_match(&u), "rm -rf", "Remove-Item -Recurse -Force <path>"),
        (re!(r"(?m)(^|[|;&(]\s*)(cp|mv)\s+-[rRfvpiau]{1,4}(\s|$)").is_match(&u), "cp -r", "Copy-Item -Recurse <from> <to> (or Move-Item)"),
        (re!(r"(?m)(^|[|;&(]\s*)mkdir\s+-p(\s|$)").is_match(&u), "mkdir -p", "New-Item -ItemType Directory -Force <folder>"),
        (re!(r"(?m)(^|[|;&(]\s*)find\s+\S+\s+-(name|iname|type|maxdepth|mindepth|mtime|size|path)\b").is_match(&u), "find -name", "Get-ChildItem <folder> -Recurse -Filter \"*.py\""),
        (re!(r"(?m)(^|[|;&(]\s*)[A-Z_][A-Z0-9_]*=\S*\s+[A-Za-z.]").is_match(&u), "NAME=value before a command", "$env:NAME = \"value\"; <command>"),
        (powershell && u.contains("||"), "||", "<first>; if (-not $?) { <second> }"),
    ];
    for (hit, what, form) in rules {
        if hit {
            add(what, form);
        }
    }
    out
}

/// A command of plain words means the same in PowerShell. Not with `,` (a list there), variables, blocks,
/// or a quoted program at the start (a string there).
fn plain_in_powershell(command: &str) -> bool {
    let u = unquoted(command);
    !command.contains(['$', '`', '^', '%']) && !u.contains([',', ';', '@', '{', '}', '(', ')', '#', '<']) && !u.contains("||")
        && !re!(r#"(?m)(^|[&|]\s*)["']"#).is_match(command)
        // Words of cmd.exe that mean something else there.
        && !re!(r"(?im)(^|[&|]\s*)(set|start|call|if|for|dir|del|erase|copy|move|ren|md|rd|rmdir|where|sort|title|ver|type|mklink|assoc|ftype)(\s|$)").is_match(&u)
}

/// Whether `shell` can take `command` as it is written.
fn fits(shell: Shell, command: &str, bash: bool) -> bool {
    match shell {
        Shell::Cmd => !is_powershell(command) && !is_bash(command) && !needs_powershell(command),
        Shell::PowerShell => is_powershell_strict(command) || (!is_cmd(command) && !is_bash(command)),
        // bash takes `\` in a path as an escape.
        Shell::Bash => bash && !is_powershell_strict(command) && !is_cmd_only(command) && (is_bash(command) || !unquoted(command).contains('\\')),
        Shell::Python | Shell::Program => false,
    }
}

fn hinted(requested: Option<&str>) -> Option<Shell> {
    match requested?.trim().to_ascii_lowercase().as_str() {
        "cmd" | "cmd.exe" | "batch" => Some(Shell::Cmd),
        "powershell" | "pwsh" | "ps" | "ps1" => Some(Shell::PowerShell),
        "bash" | "sh" | "git-bash" => Some(Shell::Bash),
        _ => None,
    }
}

/// What a PC has to run commands with.
struct Pc<'a> {
    bash: bool,
    blocked: &'a [Shell],
    /// A program of this name is on PATH.
    has: &'a dyn Fn(&str) -> bool,
}

/// Pick the shell for `command` and make the text safe to run there. `requested` ("cmd", "powershell",
/// "bash") is a hint: it is ignored when the text is written for another shell or that shell does not start here.
pub fn plan(command: &str, requested: Option<&str>) -> Result<Plan, String> {
    plan_on(command, requested, &Pc { bash: git_bash().is_some(), blocked: &blocked(), has: &|n| proc::which(n).is_some() })
}

/// `plan` for a PC with (`bash`) or without the bash of Git for Windows.
pub fn plan_with(command: &str, requested: Option<&str>, bash: bool) -> Result<Plan, String> {
    plan_on(command, requested, &Pc { bash, blocked: &[], has: &|_| false })
}

fn plan_on(command: &str, requested: Option<&str>, pc: &Pc) -> Result<Plan, String> {
    let command = join_lines(command.replace("\r\n", "\n").trim());
    let command = command.trim();
    if command.is_empty() {
        return Err("command is empty".into());
    }
    let off = |s: Shell| pc.blocked.contains(&s);
    let hint = hinted(requested).filter(|s| !off(*s));
    if !matches!(hint, Some(Shell::PowerShell | Shell::Bash)) {
        if let Some((program, code)) = python_code(command) {
            return Ok(Plan { shell: Shell::Python, text: code, program });
        }
    }
    let mut shell = hint.filter(|s| fits(*s, command, pc.bash)).unwrap_or_else(|| auto(command, pc.bash));
    if shell == Shell::Cmd && hint != Some(Shell::Cmd) {
        // A Linux tool counts only where it is installed.
        let unix = |n: &str| re!(r"^(grep|egrep|fgrep|head|tail|wc|sed|awk|xargs|which|touch|chmod|uname|nproc|du|df|ls|rm|cp|mv|mkdir|find|cat|bash|sh)$").is_match(n);
        if let Some((program, args)) = direct(command, |n| is_program(n) && (!unix(n) || (pc.has)(n))) {
            return Ok(Plan { shell: Shell::Program, text: args, program });
        }
    }
    if off(shell) {
        let other = [Shell::PowerShell, Shell::Bash]
            .into_iter()
            .find(|s| !off(*s) && fits(*s, command, pc.bash) && (*s != Shell::PowerShell || plain_in_powershell(command)));
        shell = other.unwrap_or(shell);
    }
    if matches!(shell, Shell::Cmd | Shell::PowerShell) {
        let wrong = linuxisms(command, shell == Shell::PowerShell, pc.has);
        if !wrong.is_empty() {
            let forms: Vec<String> = wrong.iter().map(|(w, f)| format!("- {w}: {f}")).collect();
            return Err(format!(
                "Not run: this uses Linux syntax that Windows PowerShell and cmd.exe do not have{}. Write it for Windows PowerShell:\n{}\nTo look at files, read_file, list_files and search_files are simpler.",
                if pc.bash { "" } else { ", and there is no Git Bash on this PC" },
                forms.join("\n")
            ));
        }
    }
    let program = String::new();
    match shell {
        Shell::PowerShell => Ok(Plan { shell, text: for_powershell(command), program }),
        Shell::Cmd => Ok(Plan { shell, text: for_cmd(command)?, program }),
        Shell::Bash => Ok(Plan { shell, text: command.to_string(), program }),
        Shell::Python | Shell::Program => unreachable!("handled above"),
    }
}

/// The program and its arguments, when `command` is one plain call that means the same without cmd.exe:
/// no pipe, redirection, variable, chain or wildcard, and a real program rather than a word of cmd.exe.
fn direct(command: &str, is_program: impl Fn(&str) -> bool) -> Option<(String, String)> {
    if command.contains(['&', '|', '<', '>', '^', '%', '\n']) || command.matches('"').count() % 2 != 0 {
        return None;
    }
    let (program, args) = match command.strip_prefix('"') {
        Some(rest) => rest.split_once('"')?,
        None => command.split_once(char::is_whitespace).unwrap_or((command, "")),
    };
    is_program(program).then(|| (program.to_string(), args.trim().to_string()))
}

/// Python (the project's own is first on PATH when it starts) or an .exe of this PC. Words of cmd.exe such
/// as `dir`, scripts such as npm.cmd and paths below the project folder stay with cmd.exe.
fn is_program(name: &str) -> bool {
    const WORDS: &[&str] = &[
        "assoc", "break", "call", "cd", "chdir", "cls", "color", "copy", "date", "del", "dir", "echo", "endlocal", "erase", "exit", "for", "ftype",
        "goto", "if", "md", "mkdir", "mklink", "move", "path", "pause", "popd", "prompt", "pushd", "rd", "rem", "ren", "rename", "rmdir", "set",
        "setlocal", "shift", "start", "time", "title", "type", "ver", "verify", "vol",
    ];
    let low = name.to_ascii_lowercase();
    if matches!(low.trim_end_matches(".exe"), "python" | "python3" | "py") {
        return true;
    }
    if name.is_empty() || WORDS.contains(&low.as_str()) || (name.contains(['/', '\\']) && !Path::new(name).is_absolute()) {
        return false;
    }
    proc::which(name).and_then(|p| p.extension().map(|x| x.eq_ignore_ascii_case("exe"))).unwrap_or(false)
}

fn auto(command: &str, bash: bool) -> Shell {
    if bash && !is_powershell_strict(command) && is_bash(command) {
        return Shell::Bash;
    }
    if is_powershell(command) {
        // `ls || echo none`: words of both, but PowerShell 5.1 has no `||`.
        let either = unquoted(command).contains("||") && fits(Shell::Bash, command, bash);
        return if either { Shell::Bash } else { Shell::PowerShell };
    }
    if is_cmd(command) || !needs_powershell(command) {
        return Shell::Cmd;
    }
    Shell::PowerShell
}

/// One command per line becomes one `&&` chain: every line runs, and the first failure stops it.
fn for_cmd(command: &str) -> Result<String, String> {
    if re!(r"(?i)\bpython\S*\s+-c\s+'").is_match(command) {
        return Err("cmd.exe does not treat '...' as a string, so python -c '...' would do nothing. Use double quotes, or shell: \"powershell\".".into());
    }
    if !command.contains('\n') {
        return Ok(command.to_string());
    }
    if has_quoted_newline(command) {
        return Err("cmd.exe cannot run a quoted string that spans several lines. Use shell: \"powershell\", or write a script file and run it.".into());
    }
    let joined = re!(r"\^[ \t]*\n").replace_all(command, " ");
    let lines: Vec<&str> = joined
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with("::") && !l.to_ascii_lowercase().starts_with("rem "))
        .map(|l| l.strip_prefix('@').unwrap_or(l))
        .filter(|l| !l.eq_ignore_ascii_case("echo off"))
        .collect();
    // cmd expands %NAME% when it reads the whole line, before an earlier `set` in the chain has run,
    // so the values set here are put in by hand. `&&` follows a set without a space, which would
    // otherwise end up in the value.
    let mut vars: Vec<(String, String)> = Vec::new();
    let mut out = String::new();
    let mut after_set = false;
    for l in lines {
        let mut l = l.to_string();
        for (name, value) in &vars {
            l = re_ci_var(name).replace_all(&l, regex::NoExpand(value)).into_owned();
        }
        let ends_open = out.trim_end().ends_with(['&', '|', '(']);
        if !out.is_empty() {
            out.push_str(if ends_open || l.starts_with(['&', '|', ')']) { " " } else if after_set { "&& " } else { " && " });
        }
        after_set = false;
        if let Some((name, value)) = set_line(&l) {
            vars.retain(|(n, _)| !n.eq_ignore_ascii_case(&name));
            vars.push((name, value));
            after_set = true;
        }
        out.push_str(&l);
    }
    if out.is_empty() {
        return Err("command is empty".into());
    }
    Ok(out)
}

/// `set NAME=value` or `set "NAME=value"` on a line of its own: the name and the value.
fn set_line(line: &str) -> Option<(String, String)> {
    let c = re!(r#"(?i)^set\s+(?:"([A-Za-z_][\w.-]*)=([^"&|<>]*)"|([A-Za-z_][\w.-]*)=([^"&|<>]*))\s*$"#).captures(line)?;
    let (name, value) = match (c.get(1), c.get(2), c.get(3), c.get(4)) {
        (Some(n), Some(v), _, _) | (_, _, Some(n), Some(v)) => (n.as_str(), v.as_str()),
        _ => return None,
    };
    Some((name.to_string(), value.to_string()))
}

fn re_ci_var(name: &str) -> regex::Regex {
    regex::Regex::new(&format!("(?i)%{}%", regex::escape(name))).expect("valid pattern")
}

/// Repairs for Windows PowerShell 5.1: `a && b`, a trailing `2>&1` (both streams are captured
/// anyway, and the redirection turns every stderr line into an error record), and double
/// quotes inside `-c '...'`, which 5.1 drops when it calls a program.
fn for_powershell(command: &str) -> String {
    // `python -c "…\"…\"…"`: PowerShell does not read \" as a quote inside a string, so the code
    // would be cut. As a single-quoted string it goes through the repair below.
    let command = re!(r#"(?s)(\bpy(?:thon\S*)?\s+-c\s+)"((?:[^"\\]|\\.)*)""#).replace_all(command, |c: &regex::Captures| {
        let body = &c[2];
        if !body.contains("\\\"") || body.contains('$') || body.contains('`') {
            return c[0].to_string();
        }
        format!("{}'{}'", &c[1], body.replace("\\\"", "\"").replace('\'', "''"))
    });
    let fixed = re!(r"(?s)(-c\s+)'((?:[^']|'')*)'").replace_all(&command, |c: &regex::Captures| {
        let body = c[2].replace("\\\"", "\"").replace('"', "\\\"");
        format!("{}'{}'", &c[1], body)
    });
    let mut out = String::with_capacity(fixed.len() + 64);
    let map = quoted_map(&fixed);
    let mut i = 0;
    while i < map.len() {
        let (c, q) = map[i];
        let at = |k: usize| map.get(i + k).filter(|(_, q)| !*q).map(|(c, _)| *c);
        if !q && c == '&' && at(1) == Some('&') {
            out.push_str("; if (-not $?) { if ($LASTEXITCODE) { exit $LASTEXITCODE }; exit 1 }; ");
            i += 2;
            continue;
        }
        if !q && c == '2' && at(1) == Some('>') && at(2) == Some('&') && at(3) == Some('1') && out.ends_with([' ', '\t']) {
            let rest = map[i + 4..].iter().map(|(c, _)| *c).find(|c| *c != ' ' && *c != '\t');
            if matches!(rest, None | Some('\n') | Some('&') | Some(';')) {
                i += 4;
                continue;
            }
        }
        out.push(c);
        i += 1;
    }
    out.trim().to_string()
}

/// The script file for a PowerShell command. UTF-8 in and out; `curl` and `wget` are the real
/// programs, not the aliases. The exit code is the last program's, or 1 when the last
/// PowerShell command failed (a program that only wrote to stderr has not failed).
fn script(text: &str) -> String {
    format!(
        "\u{feff}$ProgressPreference = 'SilentlyContinue'\r\n\
         $OutputEncoding = [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false\r\n\
         $PSDefaultParameterValues['Out-File:Encoding'] = 'utf8'\r\n\
         $PSDefaultParameterValues['Set-Content:Encoding'] = 'utf8'\r\n\
         Remove-Item Alias:curl, Alias:wget -ErrorAction SilentlyContinue\r\n\
         $Error.Clear(); $global:LASTEXITCODE = 0\r\n\
         {}\r\n\
         $lfOk = $?\r\n\
         if ($LASTEXITCODE) {{ exit $LASTEXITCODE }}\r\n\
         if (-not $lfOk -and $Error.Count -and $Error[0].FullyQualifiedErrorId -notlike 'NativeCommandError*') {{ exit 1 }}\r\n\
         exit 0\r\n",
        text.replace('\n', "\r\n")
    )
}

fn cmd_exe() -> PathBuf {
    std::env::var_os("ComSpec").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("cmd.exe"))
}

fn powershell_exe() -> PathBuf {
    let root = std::env::var_os("SystemRoot").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("C:\\Windows"));
    let exe = root.join("System32").join("WindowsPowerShell").join("v1.0").join("powershell.exe");
    if exe.is_file() { exe } else { PathBuf::from("powershell.exe") }
}

/// The process for a plan. `script_path` is written for PowerShell and must outlive the process.
pub fn command(plan: &Plan, script_path: &Path) -> Result<tokio::process::Command, String> {
    let write = |path: &Path, text: &str| -> Result<(), String> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| format!("Could not create {}: {e}", dir.display()))?;
        }
        std::fs::write(path, text).map_err(|e| format!("Could not write the command script {}: {e}", path.display()))
    };
    if plan.shell == Shell::Python {
        let py = script_path.with_extension("py");
        write(&py, &plan.text)?;
        let mut c = proc::command(&plan.program);
        c.arg(&py);
        return Ok(c);
    }
    #[cfg(windows)]
    if plan.shell == Shell::Program {
        let mut c = proc::command(&plan.program);
        c.raw_arg(&plan.text);
        return Ok(c);
    }
    if plan.shell == Shell::Bash {
        let sh = script_path.with_extension("sh");
        write(&sh, &format!("{}\n", plan.text))?;
        let bash = git_bash().ok_or("There is no bash on this PC (Git for Windows is not installed).")?;
        let mut c = proc::command(bash);
        c.args(["--noprofile", "--norc"]).arg(sh.to_string_lossy().replace('\\', "/"));
        return Ok(c);
    }
    #[cfg(windows)]
    match plan.shell {
        Shell::Cmd => {
            let mut c = proc::command(cmd_exe());
            // /s: cmd strips the outer quotes and runs the rest verbatim.
            c.raw_arg(format!("/d /s /c \"{}\"", plan.text));
            Ok(c)
        }
        Shell::PowerShell => {
            if let Some(dir) = script_path.parent() {
                std::fs::create_dir_all(dir).map_err(|e| format!("Could not create {}: {e}", dir.display()))?;
            }
            std::fs::write(script_path, script(&plan.text))
                .map_err(|e| format!("Could not write the command script {}: {e}", script_path.display()))?;
            let mut c = proc::command(powershell_exe());
            c.args(["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"]).arg(script_path);
            Ok(c)
        }
        Shell::Bash | Shell::Python | Shell::Program => unreachable!("handled above"),
    }
    #[cfg(not(windows))]
    {
        let _ = script_path;
        let mut c = proc::command("sh");
        c.arg("-c").arg(format!("{} {}", plan.program, plan.text).trim());
        Ok(c)
    }
}

/// Start the process; a refusal by Windows is tried once more after a short wait (security
/// software sometimes blocks a start while it scans). A shell refused twice is remembered, so `fallback`
/// and later plans use another one. The error says what to do.
pub async fn spawn(cmd: &mut tokio::process::Command, shell: Shell) -> Result<tokio::process::Child, String> {
    match cmd.spawn() {
        Ok(c) => Ok(c),
        Err(_) => {
            tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
            cmd.spawn().map_err(|e| {
                if e.raw_os_error() == Some(5) {
                    mark_blocked(shell);
                }
                spawn_error(&e, shell)
            })
        }
    }
}

/// What a failed start means, for the user and the agent.
pub fn spawn_error(e: &std::io::Error, shell: Shell) -> String {
    let what = match shell {
        Shell::Cmd => "cmd.exe",
        Shell::PowerShell => "Windows PowerShell",
        Shell::Bash => "bash (Git for Windows)",
        Shell::Python => "Python",
        Shell::Program => "this program",
    };
    match e.raw_os_error() {
        Some(5) => format!(
            "Windows refused to start {what} (Access is denied, also on a second try). Security software is the usual cause: \
             Smart App Control, a Microsoft Defender attack-surface rule or an antivirus blocking Labmoss from starting programs. \
             Allow Labmoss there, or restart Labmoss as administrator from the chat's permission menu. Plain program calls such as \
             `python train.py` start without cmd.exe, so prefer them over pipes and chains."
        ),
        Some(2) | Some(3) => format!("{what} was not found on this PC ({e})."),
        _ => format!("could not start {what}: {e}"),
    }
}

// ---------- ending a command for real ----------

/// The commands of this app that can be ended with everything they started, by the pid they began with.
static JOBS: Mutex<Vec<(u32, proc::Job)>> = Mutex::new(Vec::new());
/// How long a stopped command may take to disappear.
const GONE_WAIT: Duration = Duration::from_secs(10);

/// Closing a job ends what is in it, so one that still has processes is left open until Labmoss ends.
fn let_go(job: proc::Job) {
    if job.active() > 0 {
        std::mem::forget(job);
    }
}

/// Call right after starting a command, so that `end_tree` later finds everything it started.
pub fn track(pid: Option<u32>) {
    let Some(pid) = pid.filter(|p| *p != 0) else { return };
    let job = proc::Job::new();
    job.assign(pid);
    let mut jobs = JOBS.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(i) = jobs.iter().position(|(p, _)| *p == pid) {
        let_go(jobs.swap_remove(i).1);
    }
    jobs.push((pid, job));
}

/// The command ended by itself: what it left running on purpose (a server) goes on.
pub fn untrack(pid: Option<u32>) {
    let mut jobs = JOBS.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(i) = jobs.iter().position(|(p, _)| Some(*p) == pid) {
        let_go(jobs.swap_remove(i).1);
    }
}

/// End a command and everything it started, and wait until it is really gone (up to 10 s). Returns the
/// pids that are still there. Blocking.
pub fn end_tree(pid: u32) -> Vec<u32> {
    if pid == 0 {
        return Vec::new();
    }
    let job = {
        let mut jobs = JOBS.lock().unwrap_or_else(|e| e.into_inner());
        jobs.iter().position(|(p, _)| *p == pid).map(|i| jobs.swap_remove(i).1)
    };
    let mut watched = family(pid);
    if let Some(j) = &job {
        watched.extend(j.pids().into_iter().filter(|p| !watched.iter().any(|(w, _)| w == p)).map(|p| (p, None)).collect::<Vec<_>>());
        j.terminate();
    }
    proc::kill_tree(pid);
    let until = Instant::now() + GONE_WAIT;
    loop {
        let left = alive(&watched);
        if left.is_empty() || Instant::now() >= until {
            if let (Some(j), false) = (job, left.is_empty()) {
                JOBS.lock().unwrap_or_else(|e| e.into_inner()).push((pid, j));
            }
            return left;
        }
        // A child whose parent ended first is out of reach of the tree kill.
        std::thread::sleep(Duration::from_millis(400));
        for p in alive(&watched) {
            proc::kill_tree(p);
        }
    }
}

/// `pid` and its descendants now, with their start times (a pid can be used again).
fn family(pid: u32) -> Vec<(u32, Option<u64>)> {
    use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};
    let mut sys = System::new();
    sys.refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::new());
    let Some(root) = sys.process(Pid::from_u32(pid)) else { return Vec::new() };
    let mut out = vec![(pid, Some(root.start_time()))];
    let mut i = 0;
    while i < out.len() {
        let (parent, start) = out[i];
        for (p, x) in sys.processes() {
            let p = p.as_u32();
            // One that is older than its parent has the pid of a former parent.
            if x.parent().map(Pid::as_u32) == Some(parent) && Some(x.start_time()) >= start && !out.iter().any(|(o, _)| *o == p) {
                out.push((p, Some(x.start_time())));
            }
        }
        i += 1;
    }
    out
}

fn alive(watched: &[(u32, Option<u64>)]) -> Vec<u32> {
    use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};
    if watched.is_empty() {
        return Vec::new();
    }
    let pids: Vec<Pid> = watched.iter().map(|(p, _)| Pid::from_u32(*p)).collect();
    let mut sys = System::new();
    sys.refresh_processes_specifics(ProcessesToUpdate::Some(&pids), true, ProcessRefreshKind::new());
    watched
        .iter()
        .filter(|(p, start)| sys.process(Pid::from_u32(*p)).is_some_and(|x| start.is_none_or(|s| s == x.start_time())))
        .map(|(p, _)| *p)
        .collect()
}

/// A command that trains: it belongs in a tracked run, not in the shell.
pub fn trains(command: &str) -> bool {
    let quoted = quoted_map(command);
    let mut parts = vec![String::new()];
    for (c, q) in &quoted {
        if !q && matches!(c, '&' | '|' | ';' | '\n') {
            parts.push(String::new());
        } else if let Some(p) = parts.last_mut() {
            p.push(*c);
        }
    }
    parts.iter().any(|p| {
        let words: Vec<String> = p.split_whitespace().map(|w| w.trim_matches(['"', '\'']).replace('\\', "/").to_lowercase()).collect();
        // `NAME=value` in front of a command.
        let at = words.iter().take_while(|w| re!(r"^[a-z_][a-z0-9_]*=").is_match(w)).count();
        let Some(program) = words.get(at) else { return false };
        let name = program.rsplit('/').next().unwrap_or("").trim_end_matches(".exe");
        let rest = &words[at + 1..];
        if rest.iter().any(|w| matches!(w.as_str(), "-h" | "--help" | "--version")) {
            return false;
        }
        match name {
            "torchrun" | "deepspeed" => !rest.is_empty(),
            "accelerate" => rest.first().is_some_and(|w| w == "launch"),
            _ if matches!(name.trim_end_matches(|c: char| c.is_ascii_digit() || c == '.'), "python" | "py") => {
                let mut i = 0;
                while let Some(w) = rest.get(i).filter(|w| w.starts_with('-')) {
                    match w.as_str() {
                        "-c" | "-" => return false,
                        "-m" => {
                            let m = rest.get(i + 1).map(String::as_str).unwrap_or("");
                            return matches!(m, "torch.distributed.run" | "torch.distributed.launch" | "accelerate.commands.launch")
                                || is_train_name(m.rsplit('.').next().unwrap_or(""));
                        }
                        "-x" | "-w" => i += 2,
                        _ => i += 1,
                    }
                }
                rest.get(i).and_then(|w| w.strip_suffix(".py")).is_some_and(|w| is_train_name(w.rsplit('/').next().unwrap_or("")))
            }
            _ => false,
        }
    })
}

/// "train", "train_ladder", "run_train", "finetune-bert"; not "test_train" or "train_data_stats".
fn is_train_name(stem: &str) -> bool {
    let words: Vec<&str> = stem.split(['_', '-', '.']).collect();
    let trains = |w: &&str| matches!(*w, "train" | "training" | "trainer" | "finetune" | "pretrain");
    let other = |w: &&str| matches!(*w, "test" | "tests" | "check" | "data" | "dataset" | "plot" | "utils" | "config" | "stats" | "eval" | "log" | "logs");
    (words.first().is_some_and(|w| trains(&w)) || words.last().is_some_and(|w| trains(&w))) && !words.iter().any(|w| other(&w))
}

/// A fresh script path for a short command; old ones are removed on the way.
pub fn temp_script(st: &SharedState) -> PathBuf {
    let dir = st.data_dir.join("shell");
    if let Ok(rd) = std::fs::read_dir(&dir) {
        let day = std::time::Duration::from_secs(24 * 3600);
        for e in rd.flatten() {
            let old = e.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_some_and(|a| a > day);
            if old {
                let _ = std::fs::remove_file(e.path());
            }
        }
    }
    dir.join(format!("{}.ps1", crate::db::new_id("cmd")))
}

/// The Python that commands in `project_dir` use: the project's own virtual environment,
/// else the one chosen in Settings, else the one Labmoss found on this PC. May probe the
/// disk and start Python once, so call it off the UI thread.
pub fn project_python(st: &SharedState, project_dir: &Path) -> Option<PathBuf> {
    for venv in [".venv", "venv"] {
        let p = project_dir.join(venv).join("Scripts").join("python.exe");
        if p.is_file() {
            return Some(p);
        }
    }
    system::local_python(st)
}

tokio::task_local! {
    /// Set while a tool call of the agent runs that nobody approved in AutoResearch, where the agent also
    /// writes the project's code without asking. A run it starts then gets no account tokens: its code
    /// could send them anywhere, and nobody looked at it.
    pub static UNASKED: bool;
}

/// Whether the call that is running was started by the agent alone (see UNASKED).
pub fn unasked() -> bool {
    UNASKED.try_with(|v| *v).unwrap_or(false)
}

/// The saved Hugging Face and Kaggle accounts as the variables their libraries read, so
/// private data loads without a login. Off with the setting "compute.passTokens". The values
/// are masked in logs. Only tracked runs get them: the agent's own shell commands do not, because
/// masking cannot stop a command from sending a token somewhere.
pub fn account_env(st: &SharedState) -> Vec<(String, String)> {
    if !crate::db::get_setting::<bool>(st, "compute.passTokens").unwrap_or(true) {
        return Vec::new();
    }
    let mut v = Vec::new();
    if let Some(t) = crate::hf::token() {
        crate::secrets::hide(&t);
        v.push(("HF_TOKEN".to_string(), t));
    }
    if let Some((user, key)) = crate::kaggle_auth::credentials(st) {
        crate::secrets::hide(&key);
        if key.starts_with("KGAT_") {
            v.push(("KAGGLE_API_TOKEN".to_string(), key.clone()));
        }
        v.push(("KAGGLE_USERNAME".to_string(), user));
        v.push(("KAGGLE_KEY".to_string(), key));
    }
    v
}

/// The environment every command gets: one Python in front of PATH, UTF-8, unbuffered output.
pub async fn set_env(cmd: &mut tokio::process::Command, st: &SharedState, project_dir: &Path) {
    cmd.env("PYTHONUNBUFFERED", "1").env("PYTHONIOENCODING", "utf-8").env("PYTHONUTF8", "1");
    let (s, dir) = (st.clone(), project_dir.to_path_buf());
    let py = tokio::task::spawn_blocking(move || project_python(&s, &dir)).await.ok().flatten();
    if let Some(home) = py.as_deref().and_then(Path::parent) {
        // python.exe of a venv sits in Scripts itself; a normal install keeps pip.exe in Scripts.
        let mut dirs = vec![home.to_path_buf()];
        // Never a second Scripts inside an environment: only a planted one has it.
        if !home.file_name().is_some_and(|n| n.eq_ignore_ascii_case("Scripts")) {
            dirs.push(home.join("Scripts"));
        }
        if home.parent().is_some_and(|v| v.join("pyvenv.cfg").is_file()) {
            cmd.env("VIRTUAL_ENV", home.parent().unwrap_or(home));
            dirs.truncate(1);
        }
        dirs.extend(std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()));
        if let Ok(path) = std::env::join_paths(dirs) {
            cmd.env("PATH", path);
        }
    }
}

const LINUX_TOOLS: &[&str] = &["grep", "egrep", "head", "tail", "wc", "sed", "awk", "xargs", "which", "touch", "chmod", "uname", "nproc", "du", "df", "export", "cut", "tr", "uniq"];

/// One line that explains a failure caused by the shell itself, for the agent.
pub fn hint(shell: Shell, output: &str) -> Option<String> {
    let tail: String = {
        let n = output.chars().count();
        output.chars().skip(n.saturating_sub(6000)).collect()
    };
    let name = re!(r"'([^'\r\n]{1,80})' is not recognized as an internal or external command").captures(&tail).map(|c| c[1].to_string());
    if let Some(n) = name {
        return Some(format!("cmd.exe found no program \"{n}\". It is not installed or not on PATH."));
    }
    let name = re!(r"The term '([^'\r\n]{1,80})' is not recognized as the name of a cmdlet").captures(&tail).map(|c| c[1].to_string());
    if let Some(n) = name {
        if LINUX_TOOLS.contains(&n.to_ascii_lowercase().as_str()) {
            return Some(format!("\"{n}\" is a Linux command and this PC has no bash (Git for Windows is not installed). Read files with read_file or list_files, search with Select-String, or use a short Python script."));
        }
        return Some(format!("PowerShell found no command \"{n}\": it is not installed, not on PATH, or a Linux-only command."));
    }
    if tail.contains("The syntax of the command is incorrect") || tail.contains("was unexpected at this time") {
        return Some("cmd.exe could not parse this command. Write it in PowerShell form, or put it in a script file.".into());
    }
    if shell == Shell::PowerShell && (tail.contains("ParserError") || tail.contains("is not a valid statement separator")) {
        return Some("Windows PowerShell 5.1 could not parse this command, so nothing ran.".into());
    }
    if re!(r"(?i)access is denied|requires elevation|run as administrator|PermissionDenied|WinError 5\b").is_match(&tail) {
        return Some(if crate::elevate::is_admin() {
            "Windows refused access although Labmoss runs as administrator: the file is in use, or belongs to the system.".into()
        } else {
            "Windows refused access. Use a folder the user owns (the project, or pip install --user). If administrator rights are really needed, say why: the user can restart Labmoss as administrator from the chat's permission menu.".into()
        });
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn shell_of(c: &str) -> Shell {
        match plan_with(c, None, false).unwrap().shell {
            // A plain call: the same line without cmd.exe around it.
            Shell::Program => Shell::Cmd,
            s => s,
        }
    }

    #[test]
    fn a_plain_program_needs_no_shell() {
        let known = |n: &str| ["python", "git", "C:\\Program Files\\x\\a.exe"].contains(&n);
        let of = |c: &str| direct(c, known);
        assert_eq!(of("python train.py --note \"a b\""), Some(("python".into(), "train.py --note \"a b\"".into())));
        assert_eq!(of("\"C:\\Program Files\\x\\a.exe\" --v"), Some(("C:\\Program Files\\x\\a.exe".into(), "--v".into())));
        assert_eq!(of("git"), Some(("git".into(), String::new())));
        for c in ["python a.py | more", "python a.py > log", "python a.py && git status", "python %X%", "dir", "npm install", "python \"a"] {
            assert_eq!(of(c), None, "{c}");
        }
        assert!(is_program("python") && !is_program("dir") && !is_program("echo") && !is_program(".venv\\Scripts\\python.exe"));
        // Asked for by name, cmd.exe is used.
        assert_eq!(plan_with("python a.py", Some("cmd"), false).unwrap().shell, Shell::Cmd);
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn a_direct_start_passes_arguments_like_cmd() {
        let dir = std::env::temp_dir().join(crate::db::new_id("direct"));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("a b.py"), "import sys; print(sys.argv[1:])").unwrap();
        let line = "python \"a b.py\" --x \"1 2\" --p C:\\tmp\\";
        let mut seen = Vec::new();
        for (shell, expect) in [(None, Shell::Program), (Some("cmd"), Shell::Cmd)] {
            let p = plan_with(line, shell, false).unwrap();
            assert_eq!(p.shell, expect);
            let out = command(&p, &dir.join("c.ps1")).unwrap().current_dir(&dir).output().await.unwrap();
            seen.push(String::from_utf8_lossy(&out.stdout).trim().to_string());
        }
        assert!(seen[0].contains("'1 2'"), "{seen:?}");
        assert_eq!(seen[0], seen[1]);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn picks_the_shell_from_the_syntax() {
        for c in [
            "python train.py --lr 1e-3 --layers 1,2,3", "pip install -q torch && python train.py", "git status",
            "dir /b", "set X=1 && python a.py", "echo %PATH%", "python -c \"print('hi')\"", "python a.py > nul",
            "if exist out rmdir /s /q out", "python -m pip install \"numpy<2\"", "python a.py || echo failed",
        ] {
            assert_eq!(shell_of(c), Shell::Cmd, "{c}");
        }
        for c in [
            "Get-ChildItem -Recurse", "$env:X=1; python a.py", "python -c 'print(1)'", "ls", "cat train.py",
            "pip install a; python b.py", "$x = 1\nWrite-Output $x",
            "Get-Content a.txt | Select-Object -First 3", "# a comment\npython a.py", "python a.py | Select-String loss",
        ] {
            assert_eq!(shell_of(c), Shell::PowerShell, "{c}");
        }
        assert_eq!(plan_with("dir", Some("powershell"), false).unwrap().shell, Shell::PowerShell);
        // The hint does not win over the syntax.
        assert_eq!(plan_with("ls", Some("cmd"), false).unwrap().shell, Shell::PowerShell);
        assert_eq!(plan_with("dir /b && ver", Some("powershell"), false).unwrap().shell, Shell::Cmd);
        assert_eq!(plan_with("echo hi", Some("bash"), false).unwrap().shell, Shell::Cmd);
        assert!(plan("  \n ", None).is_err());
    }

    #[test]
    fn linux_commands_go_to_bash_when_there_is_one() {
        let on = |c: &str| plan_with(c, None, true).unwrap().shell;
        for c in [
            "grep '\"stage\": 2' runs/a/metrics.jsonl | tail -5", "ls -la runs/ 2>/dev/null || echo \"No runs folder\"",
            "head -n 20 train.py", "find . -name \"*.py\" | wc -l", "export WANDB_MODE=offline && python a.py",
            "CUDA_VISIBLE_DEVICES=0 python train.py", "rm -rf out", "./setup.sh", "du -sh data",
        ] {
            assert_eq!(on(c), Shell::Bash, "{c}");
        }
        // Still cmd or PowerShell: plain program calls and PowerShell syntax.
        assert_eq!(on("python train.py --lr 1e-3"), Shell::Program);
        assert_eq!(on("python a.py || echo failed"), Shell::Cmd);
        assert_eq!(on("Get-Content a.txt | Select-Object -First 3"), Shell::PowerShell);
        assert!(plan_with("Get-ChildItem | grep x", None, true).unwrap_err().contains("Select-String"));
        assert_eq!(on("ls"), Shell::PowerShell);
        assert_eq!(on("ls || echo none"), Shell::Bash);
        assert_eq!(on("mkdir -p out/a"), Shell::Bash);
        // Not Linux: the long names of PowerShell.
        assert_eq!(on("rm -Force a.txt"), Shell::PowerShell);
        assert_eq!(plan_with("echo hi", Some("bash"), true).unwrap().shell, Shell::Bash);
        // bash would eat the backslashes.
        assert_eq!(plan_with("cd sub\\dir && echo hi", Some("bash"), true).unwrap().shell, Shell::Cmd);
    }

    #[test]
    fn linux_commands_are_refused_with_their_windows_form() {
        let no = |c: &str| plan_with(c, None, false).unwrap_err();
        for (c, form) in [
            ("grep -r loss logs | sort", "Select-String"),
            ("python a.py | head -5", "Select-Object -First"),
            ("tail -n 20 log.txt", "-Tail"),
            ("du -sh data", "Measure-Object"),
            ("ls -la", "Get-ChildItem -Force"),
            ("which python", "Get-Command"),
            ("rm -rf out", "Remove-Item -Recurse"),
            ("cat a.txt || echo none", "if (-not $?)"),
            ("python a.py 2>/dev/null", "$null"),
            ("export A=1 && python a.py", "$env:"),
            ("python - <<'EOF'\nprint(1)\nEOF", "script file"),
        ] {
            let e = no(c);
            assert!(e.starts_with("Not run") && e.contains(form), "{c}: {e}");
        }
        // What Windows has too, and a Linux tool that is installed, go ahead.
        for c in ["cat a.txt", "ls", "rm a.txt", "python a.py || echo failed", "echo \"use grep | head\""] {
            assert!(plan_with(c, None, false).is_ok(), "{c}");
        }
        assert!(plan_on("grep x a.txt | sort", None, &Pc { bash: false, blocked: &[], has: &|n| n == "grep" }).is_ok());
    }

    #[test]
    fn a_line_that_goes_on_after_a_backslash_is_one_line() {
        let p = plan_with("python train.py \\\n    --lr 1e-3 \\\n    --steps 10", None, false).unwrap();
        assert_eq!((p.shell, p.text.as_str()), (Shell::Program, "train.py --lr 1e-3 --steps 10"));
        assert_eq!(join_lines("echo \"a \\\nb\""), "echo \"a \\\nb\"");
    }

    #[test]
    fn a_blocked_shell_is_avoided_when_another_can_run_the_text() {
        let on = |c: &str, hint: Option<&str>, blocked: &[Shell], bash: bool| plan_on(c, hint, &Pc { bash, blocked, has: &|_| false }).unwrap().shell;
        let cmd = [Shell::Cmd];
        assert_eq!(on("pip install -q torch && python a.py", None, &cmd, false), Shell::PowerShell);
        assert_eq!(on("python a.py", Some("cmd"), &cmd, false), Shell::Program);
        assert_eq!(on("python a.py || echo failed", None, &cmd, true), Shell::Bash);
        // PowerShell would read these differently, or not at all.
        assert_eq!(on("python a.py --layers 1,2 && ver", None, &cmd, false), Shell::Cmd);
        assert_eq!(on("dir /b && echo %PATH%", None, &cmd, true), Shell::Cmd);
        assert_eq!(on("cat a.txt", None, &[Shell::PowerShell], true), Shell::Bash);
        assert_eq!(on("Get-ChildItem", None, &[Shell::PowerShell], true), Shell::PowerShell);
    }

    #[test]
    fn training_is_recognised() {
        for c in [
            "python train.py --lr 1", "python -u scripts/train_ladder.py", ".venv\\Scripts\\python.exe scripts\\train.py", "torchrun --nproc 2 x.py",
            "accelerate launch run.py", "cd src && python run_train.py", "python -m torch.distributed.run a.py", "python -m pkg.train", "py -3 finetune-bert.py",
        ] {
            assert!(trains(c), "{c}");
        }
        for c in [
            "python train.py --help", "python test_train.py", "python -c \"import train\"", "python -m py_compile train.py", "Get-Content train.py",
            "git diff train.py", "accelerate env", "python train_data_stats.py", "python prepare.py --out train.py", "echo \"python train.py\"", "pytest train.py",
        ] {
            assert!(!trains(c), "{c}");
        }
    }

    /// Everything a command started is gone when `end_tree` returns.
    #[cfg(windows)]
    #[test]
    fn a_stopped_command_is_really_gone() {
        let mut child = proc::std_command("cmd.exe").args(["/d", "/c", "ping -n 60 127.0.0.1 >nul"]).spawn().unwrap();
        let pid = child.id();
        track(Some(pid));
        std::thread::sleep(Duration::from_millis(800));
        let all = family(pid);
        assert!(all.len() >= 2, "{all:?}");
        assert_eq!(end_tree(pid), Vec::<u32>::new());
        assert_eq!(alive(&all), Vec::<u32>::new());
        let _ = child.wait();
    }

    #[cfg(windows)]
    #[test]
    fn shells_are_probed() {
        assert!(answers(Shell::PowerShell).is_some());
        assert_eq!(answers(Shell::Python), None);
        assert!(on_this_pc().contains("PowerShell"));
    }

    #[test]
    fn multi_line_python_runs_from_a_file() {
        let p = plan_with("python -c \"\nimport json\nprint(json.dumps({\\\"a\\\": 1}))\n\"", None, false).unwrap();
        assert_eq!((p.shell, p.program.as_str()), (Shell::Python, "python"));
        assert_eq!(p.text, "\nimport json\nprint(json.dumps({\"a\": 1}))\n");
        let p = plan_with("py -c 'import os\nprint(''it''s'')'", Some("cmd"), false).unwrap();
        assert_eq!((p.shell, p.text.as_str()), (Shell::Python, "import os\nprint('it's')"));
        // One line, or more than the python call, keeps the normal route.
        assert_eq!(plan_with("python -c \"print(1)\"", None, false).unwrap().shell, Shell::Program);
        assert_eq!(plan_with("cd x && python -c \"a\nb\"", None, false).unwrap().shell, Shell::PowerShell);
        assert_eq!(plan_with("python -c \"a\nb\"", Some("powershell"), false).unwrap().shell, Shell::PowerShell);
    }

    #[test]
    fn cmd_runs_every_line() {
        assert_eq!(plan("echo a\necho b", None).unwrap().text, "echo a && echo b");
        assert_eq!(plan("@echo off\nrem note\npython a.py ^\n  --x 1\r\necho done", None).unwrap().text, "python a.py    --x 1 && echo done");
        assert_eq!(plan("echo a &&\necho b", None).unwrap().text, "echo a && echo b");
        assert_eq!(plan("python -c 'print(1)'", Some("cmd")).unwrap().shell, Shell::PowerShell);
        assert_eq!(plan("python -c \"a\nb\"", Some("cmd")).unwrap().shell, Shell::Python);
        assert_eq!(plan("python a.py \"x\ny\"", Some("cmd")).unwrap().shell, Shell::PowerShell);
        // Values set on earlier lines reach later ones, with no trailing space.
        assert_eq!(
            plan("set WANDB_MODE=offline\nset \"DATA=d:\\x y\"\npython a.py --data %data% --m %WANDB_MODE%", Some("cmd")).unwrap().text,
            "set WANDB_MODE=offline&& set \"DATA=d:\\x y\"&& python a.py --data d:\\x y --m offline"
        );
        assert_eq!(plan("set /a N=1+1\necho %N%", Some("cmd")).unwrap().text, "set /a N=1+1 && echo %N%");
    }

    #[test]
    fn powershell_python_c_with_escaped_quotes() {
        let p = for_powershell("python -c \"import os\nprint(\\\"a'b\\\")\"");
        assert_eq!(p, "python -c 'import os\nprint(\\\"a''b\\\")'");
        // Left alone: no \" inside, or PowerShell variables meant to expand.
        assert_eq!(for_powershell("python -c \"print(1)\""), "python -c \"print(1)\"");
        assert_eq!(for_powershell("python -c \"print(\\\"$env:X\\\")\""), "python -c \"print(\\\"$env:X\\\")\"");
    }

    #[test]
    fn powershell_repairs() {
        let p = for_powershell("cd sub && python a.py 2>&1");
        assert!(p.starts_with("cd sub ; if (-not $?)") && p.ends_with("python a.py"), "{p}");
        assert_eq!(for_powershell("echo \"a && b\""), "echo \"a && b\"");
        assert_eq!(for_powershell("python -c 'print(\"hi\")'"), "python -c 'print(\\\"hi\\\")'");
        assert_eq!(for_powershell("python a.py 2>&1 | Select-String x"), "python a.py 2>&1 | Select-String x");
    }

    #[test]
    fn hints_name_the_cause() {
        assert!(hint(Shell::Cmd, "'Get-Foo' is not recognized as an internal or external command,").unwrap().contains("Get-Foo"));
        assert!(hint(Shell::PowerShell, "The term 'nproc' is not recognized as the name of a cmdlet").unwrap().contains("nproc"));
        assert!(hint(Shell::Cmd, "PermissionError: [WinError 5] Access is denied").unwrap().contains("administrator"));
        assert!(hint(Shell::PowerShell, "grep : The term 'grep' is not recognized as the name of a cmdlet").unwrap().contains("Linux command"));
        assert_eq!(hint(Shell::Cmd, "ValueError: x"), None);
    }

    /// The real shells on this PC.
    #[cfg(windows)]
    #[test]
    fn runs_for_real() {
        let dir = std::env::temp_dir().join(format!("lf-shell-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let run = |c: &str, shell: Option<&str>| {
            let p = plan(c, shell).unwrap();
            let mut cmd = command(&p, &dir.join("t.ps1")).unwrap();
            cmd.current_dir(&dir);
            let o = rt.block_on(async { cmd.output().await }).unwrap();
            (o.status.code().unwrap_or(-1), String::from_utf8_lossy(&o.stdout).replace('\r', ""), String::from_utf8_lossy(&o.stderr).into_owned())
        };
        assert_eq!(run("echo a\necho b", None), (0, "a \nb\n".into(), String::new()));
        let (code, out, err) = run("$x = 'é'\nWrite-Output \"$x ok\"\nGet-ChildItem -Name", None);
        assert_eq!(code, 0, "{err}");
        assert!(out.starts_with("é ok\n") && out.contains("t.ps1"), "{out}");
        assert_eq!(run("cmd /c exit 7; Write-Output after", None).0, 7, "a program's failure is not hidden by the next command");
        assert_eq!(run("Get-Item does-not-exist", None).0, 1);
        assert_eq!(run("cmd /c \"echo warn 1>&2\" 2>&1 | Out-String", Some("powershell")).0, 0, "stderr alone is not a failure");
        let (code, out, _) = run("cmd /c exit 3 && Write-Output no", None);
        assert_eq!((code, out.as_str()), (3, ""));
        assert_ne!(run("Write-Output 'unclosed", Some("powershell")).0, 0);
        let (code, out, err) = run("python -c \"import sys\nprint('py', 'ok')\nsys.exit(4)\"", None);
        assert_eq!((code, out.as_str()), (4, "py ok\n"), "{err}");
        if git_bash().is_some() {
            let (code, out, err) = run("printf 'a\\nb\\nc\\n' > f.txt\ngrep -c . f.txt | tail -1\nls -la nothing 2>/dev/null || echo none", None);
            assert_eq!((code, out.as_str()), (0, "3\nnone\n"), "{err}");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
