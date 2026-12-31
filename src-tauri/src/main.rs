// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // A background process that owns one training run, not the app.
    if labmoss_lib::run_host::run_if_asked() {
        return;
    }
    labmoss_lib::run()
}
