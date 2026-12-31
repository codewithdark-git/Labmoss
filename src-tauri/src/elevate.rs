//! Restarting Labmoss as administrator, when the user asks for it. Windows shows its own question
//! (UAC) first; nothing here gets around it, and nothing does it on its own.
use tauri::AppHandle;

const WAIT_FOR: &str = "--after=";

/// Whether this Labmoss has administrator rights. They cannot change while it runs.
pub fn is_admin() -> bool {
    #[cfg(windows)]
    {
        static ADMIN: std::sync::LazyLock<bool> = std::sync::LazyLock::new(|| unsafe { windows_sys::Win32::UI::Shell::IsUserAnAdmin() != 0 });
        *ADMIN
    }
    #[cfg(not(windows))]
    false
}

#[tauri::command]
pub fn app_is_admin() -> bool {
    is_admin()
}

/// Start Labmoss again with administrator rights and close this one. Refused while work is running here,
/// because closing ends it (a run with its own process goes on).
#[tauri::command]
pub async fn restart_as_admin(app: AppHandle, st: tauri::State<'_, crate::state::SharedState>) -> Result<(), String> {
    if is_admin() {
        return Ok(());
    }
    let local = crate::compute::list_active_runs(&st).map_err(|e| format!("{e:#}"))?.iter().filter(|r| r.backend == "local" && !crate::compute::local::is_hosted(r)).count();
    if local > 0 || !st.turns.lock().unwrap().is_empty() {
        return Err("An agent, a waiting run or a background command is still working on this PC, and a restart would end it. Stop it or wait until it is done.".into());
    }
    let exe = std::env::current_exe().map_err(|e| format!("Could not find the Labmoss program: {e}"))?;
    tokio::task::spawn_blocking(move || run_elevated(&exe, &format!("{WAIT_FOR}{}", std::process::id())))
        .await
        .map_err(|e| e.to_string())??;
    crate::lifecycle::stop_everything(&app);
    app.exit(0);
    Ok(())
}

#[cfg(windows)]
fn run_elevated(exe: &std::path::Path, args: &str) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    let wide = |s: &std::ffi::OsStr| s.encode_wide().chain(Some(0)).collect::<Vec<u16>>();
    let (verb, file, args) = (wide("runas".as_ref()), wide(exe.as_os_str()), wide(args.as_ref()));
    let code = unsafe {
        windows_sys::Win32::UI::Shell::ShellExecuteW(
            std::ptr::null_mut(),
            verb.as_ptr(),
            file.as_ptr(),
            args.as_ptr(),
            std::ptr::null(),
            windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL,
        )
    } as usize;
    match code {
        33.. => Ok(()),
        5 => Err("Not restarted: Windows did not get a yes to its administrator question.".into()),
        c => Err(format!("Windows could not start Labmoss as administrator (code {c}).")),
    }
}

#[cfg(not(windows))]
fn run_elevated(_: &std::path::Path, _: &str) -> Result<(), String> {
    Err("Only on Windows.".into())
}

/// The process a restarted Labmoss has to wait for.
fn waits_for(args: impl Iterator<Item = String>) -> Option<u32> {
    args.filter_map(|a| a.strip_prefix(WAIT_FOR).and_then(|p| p.parse().ok())).next()
}

/// First thing at start: after a restart, wait until the old Labmoss is gone. Two at once would share
/// the database and the browser data, and the second would only bring the first one forward.
pub fn wait_for_old() {
    let Some(pid) = waits_for(std::env::args()) else { return };
    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE};
        let p = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
        if !p.is_null() {
            WaitForSingleObject(p, 30_000);
            CloseHandle(p);
        }
        // Its browser processes end a moment later.
        std::thread::sleep(std::time::Duration::from_millis(800));
    }
    #[cfg(not(windows))]
    let _ = pid;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_restart_names_the_process_to_wait_for() {
        let args = |v: &[&str]| waits_for(v.iter().map(|s| s.to_string()));
        assert_eq!(args(&["labmoss.exe", "--after=42"]), Some(42));
        assert_eq!(args(&["labmoss.exe"]), None);
        assert_eq!(args(&["labmoss.exe", "--after=x"]), None);
    }
}
