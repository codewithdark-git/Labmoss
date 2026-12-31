//! Terminal tab of the right panel: a real shell (Windows PowerShell) in the project folder,
//! on a pseudo-console. Output is streamed to the page as `term:data` events.
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::{LazyLock, Mutex};

use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use tauri::{AppHandle, Emitter, State};

use crate::commands::CmdResult;
use crate::db;
use crate::state::SharedState;

struct Session {
    master: Box<dyn MasterPty + Send>,
    /// Keystrokes go to a writer thread, in order: a pipe write that blocks never holds the
    /// sessions lock or the UI thread.
    input: std::sync::mpsc::Sender<Vec<u8>>,
    child: Box<dyn Child + Send + Sync>,
}

static SESSIONS: LazyLock<Mutex<HashMap<String, Session>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

#[derive(Serialize, Clone)]
struct Data<'a> {
    id: &'a str,
    data: String,
}

const PROFILE: &str = "foreach ($p in $PROFILE.AllUsersAllHosts, $PROFILE.AllUsersCurrentHost, $PROFILE.CurrentUserAllHosts, $PROFILE.CurrentUserCurrentHost) { \
    if (Test-Path -LiteralPath $p) { try { . $p } catch { Write-Host ('Your PowerShell profile was not loaded: ' + ($_.FullyQualifiedErrorId -replace 'UnauthorizedAccess', 'Windows blocks scripts on this PC')) -ForegroundColor DarkGray } } }; \
    Remove-Variable p -ErrorAction SilentlyContinue";

fn shell() -> CommandBuilder {
    if cfg!(windows) {
        let mut c = CommandBuilder::new("powershell.exe");
        // The user's own profile, but quietly: where scripts are blocked, Windows would print a red page
        // about it before the first prompt.
        c.args(["-NoLogo", "-NoProfile", "-NoExit", "-Command", PROFILE]);
        c
    } else {
        CommandBuilder::new(std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".into()))
    }
}

#[tauri::command]
pub async fn term_open(app: AppHandle, state: State<'_, SharedState>, project_id: String, cols: u16, rows: u16) -> CmdResult<String> {
    let project = db::get_project(state.inner(), &project_id).map_err(|e| format!("{e:#}"))?;
    let dir = std::path::PathBuf::from(&project.path);
    if !dir.is_dir() {
        return Err(format!("The project folder {} is missing.", dir.display()));
    }
    let pair = native_pty_system()
        .openpty(PtySize { rows: rows.max(5), cols: cols.max(20), pixel_width: 0, pixel_height: 0 })
        .map_err(|e| format!("Could not open a terminal: {e:#}"))?;
    let mut cmd = shell();
    cmd.cwd(&dir);
    let child = pair.slave.spawn_command(cmd).map_err(|e| format!("Could not start the shell: {e:#}"))?;
    crate::proc::tie_to_app(child.process_id());
    drop(pair.slave);
    let mut reader = pair.master.try_clone_reader().map_err(|e| format!("{e:#}"))?;
    let mut writer = pair.master.take_writer().map_err(|e| format!("{e:#}"))?;
    let (input, keys) = std::sync::mpsc::channel::<Vec<u8>>();
    // Ends when the session is removed (its sender dropped) or the pipe breaks.
    std::thread::spawn(move || {
        for data in keys {
            if writer.write_all(&data).and_then(|_| writer.flush()).is_err() {
                break;
            }
        }
    });
    let id = format!("term_{}", uuid::Uuid::new_v4().simple());
    SESSIONS.lock().unwrap().insert(id.clone(), Session { master: pair.master, input, child });

    let tid = id.clone();
    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        // Bytes of a UTF-8 character split across reads wait for the next read.
        let mut pending: Vec<u8> = Vec::new();
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    pending.extend_from_slice(&buf[..n]);
                    let valid = match std::str::from_utf8(&pending) {
                        Ok(_) => pending.len(),
                        Err(e) if e.error_len().is_none() => e.valid_up_to(),
                        Err(_) => pending.len(),
                    };
                    let chunk: Vec<u8> = pending.drain(..valid).collect();
                    let _ = app.emit("term:data", Data { id: &tid, data: String::from_utf8_lossy(&chunk).into_owned() });
                }
            }
        }
        SESSIONS.lock().unwrap().remove(&tid);
        let _ = app.emit("term:exit", Data { id: &tid, data: String::new() });
    });
    Ok(id)
}

#[tauri::command]
pub fn term_write(id: String, data: String) -> CmdResult<()> {
    let input = SESSIONS.lock().unwrap().get(&id).map(|s| s.input.clone()).ok_or("This terminal has closed.")?;
    input.send(data.into_bytes()).map_err(|_| "This terminal has closed.".to_string())
}

#[tauri::command]
pub fn term_resize(id: String, cols: u16, rows: u16) -> CmdResult<()> {
    let map = SESSIONS.lock().unwrap();
    let s = map.get(&id).ok_or("This terminal has closed.")?;
    s.master
        .resize(PtySize { rows: rows.max(5), cols: cols.max(20), pixel_width: 0, pixel_height: 0 })
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn term_close(id: String) -> CmdResult<()> {
    if let Some(mut s) = SESSIONS.lock().unwrap().remove(&id) {
        let _ = s.child.kill();
    }
    Ok(())
}

/// Close every terminal (app exit).
pub fn close_all() {
    for (_, mut s) in SESSIONS.lock().unwrap().drain() {
        let _ = s.child.kill();
    }
}
