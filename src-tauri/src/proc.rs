//! Child-process helpers. Every child is spawned without a console window.
//!
//! npm-installed CLIs on Windows are `.cmd` shims. Rust refuses to pass arbitrary
//! arguments (quotes, newlines) to batch files, so `resolve` unwraps an npm shim
//! into `node <script.js>` when possible.
use std::path::{Path, PathBuf};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Find an executable on PATH, honoring PATHEXT. Returns the full path.
pub fn which(name: &str) -> Option<PathBuf> {
    let p = Path::new(name);
    if p.is_absolute() && p.exists() {
        return Some(p.to_path_buf());
    }
    let exts: Vec<String> = if cfg!(windows) {
        std::env::var("PATHEXT")
            .unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into())
            .split(';')
            .filter(|s| !s.is_empty())
            .map(|s| s.to_ascii_lowercase())
            .collect()
    } else {
        vec![String::new()]
    };
    let mut dirs: Vec<PathBuf> = std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()).collect();
    // Common install dirs that GUI apps may not have on PATH.
    if let Some(home) = std::env::var_os("USERPROFILE").map(PathBuf::from) {
        dirs.push(home.join(".local").join("bin"));
        dirs.push(home.join("AppData").join("Roaming").join("npm"));
        dirs.push(home.join(".cargo").join("bin"));
        dirs.push(home.join(".bun").join("bin"));
    }
    if let Some(la) = std::env::var_os("LOCALAPPDATA").map(PathBuf::from) {
        dirs.push(la.join("Programs").join("OpenAI").join("Codex").join("bin"));
    }
    // Prefer real executables over shims.
    let mut order = vec![".exe".to_string(), ".com".to_string()];
    for e in exts {
        if !order.contains(&e) {
            order.push(e);
        }
    }
    for dir in &dirs {
        for ext in &order {
            let cand = dir.join(format!("{name}{ext}"));
            if cand.is_file() {
                return Some(cand);
            }
        }
    }
    None
}

/// Program plus leading args needed to launch `name` safely with arbitrary args.
#[derive(Debug, Clone)]
pub struct Launch {
    pub program: PathBuf,
    pub prefix_args: Vec<String>,
}

pub fn resolve(name: &str) -> Option<Launch> {
    let path = which(name)?;
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    if ext == "cmd" || ext == "bat" {
        if let Some(l) = unwrap_npm_shim(&path) {
            return Some(l);
        }
        // Started by its own name, so that Rust runs it through cmd.exe and escapes every argument for it.
        // Putting `cmd.exe /c` in front by hand would turn an `&` in an argument into a second command.
    }
    Some(Launch { program: path, prefix_args: vec![] })
}

/// npm shims contain a line like: "%_prog%"  "%dp0%\node_modules\pkg\bin\cli.js" %*
fn unwrap_npm_shim(shim: &Path) -> Option<Launch> {
    let text = std::fs::read_to_string(shim).ok()?;
    let dir = shim.parent()?;
    let re = regex::Regex::new(r#""%dp0%\\([^"]+)""#).ok()?;
    let rel = re.captures_iter(&text).last()?.get(1)?.as_str().to_string();
    let target = dir.join(rel.replace('\\', "/"));
    if !target.exists() {
        return None;
    }
    let t_ext = target.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    if t_ext == "exe" {
        return Some(Launch { program: target, prefix_args: vec![] });
    }
    let node = dir.join("node.exe");
    let node = if node.exists() { node } else { which("node")? };
    Some(Launch { program: node, prefix_args: vec![target.to_string_lossy().into_owned()] })
}

/// Git settings for every program Labmoss starts, added to those the user's own environment has. A folder
/// that only looks like a repository is not taken for one, and git starts no file watcher that a project's
/// configuration names.
fn git_env() -> Vec<(String, String)> {
    let n: usize = std::env::var("GIT_CONFIG_COUNT").ok().and_then(|v| v.trim().parse().ok()).unwrap_or(0);
    let set = [("safe.bareRepository", "explicit"), ("core.fsmonitor", "false")];
    let mut env = vec![("GIT_CONFIG_COUNT".to_string(), (n + set.len()).to_string())];
    for (i, (k, v)) in set.iter().enumerate() {
        env.push((format!("GIT_CONFIG_KEY_{}", n + i), k.to_string()));
        env.push((format!("GIT_CONFIG_VALUE_{}", n + i), v.to_string()));
    }
    env
}

/// A tokio Command with no console window and piped stdio defaults left to caller.
pub fn command(program: impl AsRef<std::ffi::OsStr>) -> tokio::process::Command {
    #[allow(unused_mut)]
    let mut c = tokio::process::Command::new(program);
    c.envs(git_env());
    #[cfg(windows)]
    c.creation_flags(CREATE_NO_WINDOW);
    c
}

pub fn command_for(l: &Launch) -> tokio::process::Command {
    let mut c = command(&l.program);
    c.args(&l.prefix_args);
    c
}

/// Blocking std Command with no console window.
pub fn std_command(program: impl AsRef<std::ffi::OsStr>) -> std::process::Command {
    #[allow(unused_mut)]
    let mut c = std::process::Command::new(program);
    c.envs(git_env());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(CREATE_NO_WINDOW);
    }
    c
}

/// Run a program and capture trimmed stdout (or stderr if stdout is empty). None on failure.
pub async fn capture(program: &Path, args: &[&str]) -> Option<String> {
    let fut = command(program).args(args).kill_on_drop(true).output();
    let out = tokio::time::timeout(std::time::Duration::from_secs(20), fut).await.ok()?.ok()?;
    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if !s.is_empty() {
        return Some(s);
    }
    let e = String::from_utf8_lossy(&out.stderr).trim().to_string();
    if out.status.success() || !e.is_empty() { Some(e) } else { None }
}

/// If Labmoss was itself started from inside a Claude Code session (a terminal in
/// Claude Code, or an agent launching it), that session's variables leak into every
/// child and make a nested `claude` act as a sub-session of it (wrong auth, wrong
/// base URL). Strip them so agent CLIs see the user's own configuration.
pub fn scrub_host_agent_env(c: &mut tokio::process::Command) {
    let nested = std::env::var_os("CLAUDECODE").is_some() || std::env::var_os("CLAUDE_CODE_SESSION_ID").is_some();
    for (k, _) in std::env::vars_os() {
        let Some(k) = k.to_str() else { continue };
        let host_var = k == "CLAUDECODE"
            || k == "CLAUDE_PID"
            || k == "CLAUDE_EFFORT"
            || k.starts_with("CLAUDE_CODE_")
            || k.starts_with("CLAUDE_AGENT_SDK_")
            || k.starts_with("CLAUDE_PREVIEW_");
        // A base URL inherited from a host session points at that session's proxy.
        if host_var || (nested && k == "ANTHROPIC_BASE_URL") {
            c.env_remove(k);
        }
    }
}

/// Tie a child to Labmoss: it and everything it starts end when Labmoss does, however
/// Labmoss ends (quit, crash, Windows shutdown). Call right after spawning. A failure is
/// not fatal: the child then only has the normal stop on quit.
pub fn tie_to_app(pid: Option<u32>) {
    let Some(pid) = pid.filter(|p| *p != 0) else { return };
    #[cfg(windows)]
    job::assign(pid);
    #[cfg(not(windows))]
    let _ = pid;
}

/// Make the app's job at the start, so that a problem with it does not wait for the first command.
pub fn prepare_job() -> bool {
    #[cfg(windows)]
    let ok = job::prepare();
    #[cfg(not(windows))]
    let ok = true;
    ok
}

/// A command and everything it starts, ended together. They also end when this value is dropped or the
/// process that holds it ends.
#[cfg(windows)]
pub use job::Job;

#[cfg(not(windows))]
pub struct Job(std::sync::atomic::AtomicU32);

#[cfg(not(windows))]
impl Job {
    pub fn new() -> Self {
        Job(Default::default())
    }
    pub fn assign(&self, pid: u32) {
        self.0.store(pid, std::sync::atomic::Ordering::SeqCst);
    }
    pub fn pids(&self) -> Vec<u32> {
        Vec::new()
    }
    pub fn active(&self) -> usize {
        0
    }
    pub fn terminate(&self) {
        kill_tree(self.0.load(std::sync::atomic::Ordering::SeqCst));
    }
}

/// Press Ctrl+C or Ctrl+Break for every process that shares a console with one of `pids` (the first that
/// still has one). False when none could be reached. Changes the console of the calling process: only the run host,
/// which has none of its own, may call it.
#[cfg(windows)]
pub fn press_ctrl(pids: &[u32], ctrl_c: bool) -> bool {
    use windows_sys::Win32::Foundation::{BOOL, TRUE};
    use windows_sys::Win32::System::Console::{AttachConsole, FreeConsole, GenerateConsoleCtrlEvent, SetConsoleCtrlHandler, CTRL_BREAK_EVENT, CTRL_C_EVENT};
    unsafe extern "system" fn ignore(_: u32) -> BOOL {
        TRUE
    }
    unsafe {
        FreeConsole();
        if !pids.iter().any(|p| *p != 0 && AttachConsole(*p) != 0) {
            return false;
        }
        // The signal reaches the sender too.
        SetConsoleCtrlHandler(Some(ignore), TRUE);
        let ok = GenerateConsoleCtrlEvent(if ctrl_c { CTRL_C_EVENT } else { CTRL_BREAK_EVENT }, 0) != 0;
        std::thread::sleep(std::time::Duration::from_millis(200));
        FreeConsole();
        ok
    }
}

/// Children inherit whether Ctrl+C is ignored; a program started from some terminals has it off.
pub fn allow_ctrl_c() {
    #[cfg(windows)]
    unsafe {
        windows_sys::Win32::System::Console::SetConsoleCtrlHandler(None, 0);
    }
}

#[cfg(not(windows))]
pub fn press_ctrl(_: &[u32], _: bool) -> bool {
    false
}

#[cfg(windows)]
mod job {
    use std::sync::LazyLock;

    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectBasicProcessIdList, JobObjectExtendedLimitInformation, QueryInformationJobObject,
        SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE};

    /// The one job of this app. Its handle is never closed, so Windows closes it when the
    /// process ends and then ends every process in the job. Kept as an integer: a raw handle
    /// is not Sync.
    static JOB: LazyLock<isize> = LazyLock::new(|| unsafe { create() as isize });

    /// A job whose processes end when its last handle closes; null on failure.
    unsafe fn create() -> HANDLE {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job.is_null() {
            return job;
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let ok = SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const core::ffi::c_void,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        if ok == 0 {
            CloseHandle(job);
            return std::ptr::null_mut();
        }
        job
    }

    unsafe fn assign_to(job: HANDLE, pid: u32) -> bool {
        if job.is_null() {
            return false;
        }
        let p = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
        if p.is_null() {
            return false; // already gone
        }
        let ok = AssignProcessToJobObject(job, p) != 0;
        CloseHandle(p);
        ok
    }

    pub fn prepare() -> bool {
        if *JOB == 0 {
            eprintln!("[proc] no job for the app: commands end with it only on a normal quit");
        }
        *JOB != 0
    }

    pub fn assign(pid: u32) {
        unsafe {
            assign_to(*JOB as HANDLE, pid);
        }
    }

    /// See the re-export. The handle is an integer because a raw one is not Send.
    pub struct Job(isize);

    impl Job {
        #[allow(clippy::new_without_default)]
        pub fn new() -> Self {
            Job(unsafe { create() as isize })
        }

        pub fn assign(&self, pid: u32) {
            unsafe {
                assign_to(self.0 as HANDLE, pid);
            }
        }

        /// The processes in it now (at most 1000 are listed).
        pub fn pids(&self) -> Vec<u32> {
            // JOBOBJECT_BASIC_PROCESS_ID_LIST: two u32 counts, then one usize per process.
            const HEAD: usize = 8 / std::mem::size_of::<usize>();
            let mut buf = vec![0usize; HEAD + 1000];
            unsafe {
                QueryInformationJobObject(
                    self.0 as HANDLE,
                    JobObjectBasicProcessIdList,
                    buf.as_mut_ptr() as *mut core::ffi::c_void,
                    std::mem::size_of_val(buf.as_slice()) as u32,
                    std::ptr::null_mut(),
                );
                let n = *(buf.as_ptr() as *const u32).add(1) as usize;
                buf[HEAD..].iter().take(n.min(1000)).map(|p| *p as u32).collect()
            }
        }

        pub fn active(&self) -> usize {
            self.pids().len()
        }

        pub fn terminate(&self) {
            unsafe {
                TerminateJobObject(self.0 as HANDLE, 1);
            }
        }
    }

    impl Drop for Job {
        fn drop(&mut self) {
            if self.0 != 0 {
                unsafe {
                    CloseHandle(self.0 as HANDLE);
                }
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

    #[test]
    fn git_does_not_take_a_plain_folder_for_a_repository() {
        let Some(git) = crate::proc::which("git") else { return };
        let d = std::env::temp_dir().join(crate::db::new_id("lfbare"));
        std::fs::create_dir_all(&d).unwrap();
        assert!(crate::proc::std_command(&git).args(["init", "-q", "--bare"]).arg(&d).status().unwrap().success());
        let ok = |mut c: std::process::Command| c.args(["rev-parse", "--git-dir"]).current_dir(&d).output().unwrap().status.success();
        assert!(ok(std::process::Command::new(&git)), "git alone takes it for one");
        assert!(!ok(crate::proc::std_command(&git)));
        let _ = std::fs::remove_dir_all(&d);
    }

    /// A batch file gets its arguments as they are: none of them starts another command.
    #[test]
    fn batch_arguments_are_not_commands() {
        let d = std::env::temp_dir().join(crate::db::new_id("lfbat"));
        std::fs::create_dir_all(&d).unwrap();
        // Prints its arguments through Python, which shows exactly what arrived.
        std::fs::write(d.join("tool.cmd"), "@python -c \"import sys; print(sys.argv[1:])\" %*\r\n").unwrap();
        let l = crate::proc::resolve(&d.join("tool.cmd").to_string_lossy()).unwrap();
        for a in ["x&echo HACKED>hacked.txt", "a|b", "c^d", "p%PATH%q", "two words & more"] {
            let out = crate::proc::std_command(&l.program).args(&l.prefix_args).arg(a).current_dir(&d).output().unwrap();
            let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
            assert_eq!(text, format!("['{a}']"), "{}", String::from_utf8_lossy(&out.stderr));
        }
        assert!(!d.join("hacked.txt").exists());
        let _ = std::fs::remove_dir_all(&d);
    }

        /// The app of the test below: makes its job as the start does, starts a command and dies without a word.
        #[test]
        fn app_entry() {
            let Some(out) = std::env::var_os("LF_TEST_APP_OUT") else { return };
            assert!(crate::proc::prepare_job());
            let c = crate::proc::std_command("cmd.exe").args(["/d", "/c", "ping -n 60 127.0.0.1 >nul"]).spawn().unwrap();
            crate::proc::tie_to_app(Some(c.id()));
            std::fs::write(out, c.id().to_string()).unwrap();
            std::thread::sleep(std::time::Duration::from_secs(1));
            std::process::abort();
        }

        #[test]
        fn a_crash_of_the_app_ends_its_commands() {
            use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};
            let out = std::env::temp_dir().join(crate::db::new_id("lfapp"));
            let mut app = crate::proc::std_command(std::env::current_exe().unwrap())
                .args(["--exact", "proc::job::tests::app_entry"])
                .env("LF_TEST_APP_OUT", &out)
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .unwrap();
            assert!(!app.wait().unwrap().success());
            let pid = Pid::from_u32(std::fs::read_to_string(&out).unwrap().parse().unwrap());
            let t = std::time::Instant::now();
            loop {
                let mut sys = System::new();
                sys.refresh_processes_specifics(ProcessesToUpdate::Some(&[pid]), true, ProcessRefreshKind::new());
                if sys.process(pid).is_none() {
                    break;
                }
                assert!(t.elapsed().as_secs() < 10, "the command outlived the app");
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
            let _ = std::fs::remove_file(out);
        }

        /// Closing the job ends the child and the process the child started.
        #[test]
        fn closing_the_job_ends_the_tree() {
            let mut child = super::super::std_command("cmd.exe")
                .args(["/d", "/c", "ping -n 60 127.0.0.1 >nul"])
                .spawn()
                .unwrap();
            unsafe {
                let job = create();
                assert!(!job.is_null());
                assert!(assign_to(job, child.id()));
                std::thread::sleep(std::time::Duration::from_millis(600));
                assert!(child.try_wait().unwrap().is_none(), "still running while the job is open");
                CloseHandle(job);
            }
            let t = std::time::Instant::now();
            while child.try_wait().unwrap().is_none() {
                assert!(t.elapsed().as_secs() < 10, "child survived the job");
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
        }
    }
}

/// Kill a process tree (Windows: taskkill /T /F).
pub fn kill_tree(pid: u32) {
    #[cfg(windows)]
    {
        let _ = std_command("taskkill").args(["/PID", &pid.to_string(), "/T", "/F"]).output();
    }
    #[cfg(not(windows))]
    {
        let _ = std::process::Command::new("kill").args(["-TERM", &format!("-{pid}")]).output();
    }
}
