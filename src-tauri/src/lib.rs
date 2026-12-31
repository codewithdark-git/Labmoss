//! Labmoss: an open-source (MIT) Windows workspace for research agents.
pub mod agents;
pub mod auth_google;
pub mod chats;
pub mod checkpoint;
pub mod code_history;
pub mod commands;
pub mod context_map;
pub mod context_use;
pub mod compare;
pub mod compute;
pub mod datasets;
pub mod db;
pub mod dictation;
pub mod files;
pub mod elevate;
pub mod failure;
pub mod git;
pub mod health;
pub mod hf;
pub mod lifecycle;
mod kaggle_auth;
mod nav_guard;
pub mod lit;
pub mod memory;
pub mod llm;
pub mod llm_guard;
pub mod llm_repair;
pub mod model_check;
pub mod resume;
pub mod run_chat;
pub mod run_host;
pub mod window_state;
pub mod run_facts;
pub mod outbox;
pub mod papers;
pub mod permissions;
pub mod scholar;
pub mod websearch;
mod pdf;
pub mod proc;
pub mod progress;
pub mod secrets;
pub mod shell;
pub mod speech;
pub mod state;
pub mod system;
pub mod term;
pub mod transfers;
pub mod undo;
pub mod vision;

use std::sync::{Arc, Mutex};

use tauri::Manager;

use state::{AppState, SharedState};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    elevate::wait_for_old();
    tauri::Builder::default()
        // First: a second start only brings the running window forward.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.show();
                let _ = w.set_focus();
            }
        }))
        .plugin(tauri_plugin_opener::init())
        // The window shows only the app; web links open in the system browser (nav_guard.rs).
        .plugin(nav_guard::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .setup(|app| {
            if let Some(w) = app.get_webview_window("main") {
                window_state::restore(&w);
                let _ = w.show();
            }
            let data_dir = app.path().app_data_dir().expect("no app data dir");
            std::fs::create_dir_all(&data_dir)?;
            // The app's first name, kept with the data folder and the saved keys.
            let conn = db::open(&data_dir.join("labforge.db"))?;
            let http = reqwest::Client::builder()
                .user_agent(concat!("Labmoss/", env!("CARGO_PKG_VERSION")))
                .connect_timeout(std::time::Duration::from_secs(20))
                .build()?;
            let st: SharedState = Arc::new(AppState {
                db: Mutex::new(conn),
                data_dir,
                http,
                turns: Mutex::new(Default::default()),
                run_watchers: Mutex::new(Default::default()),
                chat_status: Mutex::new(Default::default()),
            });
            app.manage(st.clone());
            transfers::init(app.handle().clone());
            hf::keep_old_repos(&st);
            agents::skills::seed(&st);
            agents::skills::unique_names(&st);
            agents::builtin::HUB_PRIVATE.store(
                db::get_setting::<bool>(&st, "hf.private").unwrap_or(true),
                std::sync::atomic::Ordering::Relaxed,
            );
            permissions::init(&st)?;
            proc::prepare_job();
            shell::probe();
            lifecycle::recover(&st);
            compute::resume_all(app.handle(), &st);
            {
                let st = st.clone();
                std::thread::spawn(move || compute::local::correct_end_times(&st));
            }
            {
                let st = st.clone();
                std::thread::spawn(move || {
                    if let Err(e) = agents::research::audit(&st) {
                        eprintln!("[research] could not check older experiments: {e:#}");
                    }
                });
            }
            run_facts::backfill(&st);
            outbox::spawn(app.handle().clone(), st.clone());
            compute::telemetry::spawn_sampler(app.handle().clone(), st.clone());
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main" {
                match event {
                    tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_) => window_state::note(window),
                    // Leaving the window is often the last thing before a crash or a shutdown.
                    tauri::WindowEvent::Focused(false) | tauri::WindowEvent::CloseRequested { .. } => {
                        window_state::note(window);
                        window_state::save(window.app_handle());
                    }
                    _ => {}
                }
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" && lifecycle::on_close_requested(window.app_handle()) {
                    api.prevent_close();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            elevate::app_is_admin,
            elevate::restart_as_admin,
            // core
            commands::get_settings,
            commands::set_setting,
            commands::list_projects,
            commands::save_project,
            commands::delete_project,
            commands::list_chats,
            commands::save_chat,
            commands::delete_chat,
            commands::get_messages,
            commands::send_message,
            commands::stop_turn,
            permissions::answer_approval,
            permissions::approval_info,
            permissions::list_permission_rules,
            permissions::delete_permission_rule,
            commands::running_turns,
            commands::list_notices,
            commands::chat_statuses,
            context_use::chat_context,
            checkpoint::chat_checkpoint,
            agents::builtin::compact_chat,
            memory::list_memory,
            memory::save_memory,
            memory::delete_memory,
            git::git_info,
            git::git_diff,
            git::git_commit,
            transfers::list_transfers,
            resume::resume_source,
            health::run_health,
            undo::undo_files,
            undo::undo_answer,
            undo::redo_answer,
            undo::answer_changes,
            commands::say,
            run_chat::ask_run,
            run_chat::stop_ask,
            compute::quota::get_kaggle_quota,
            compute::quota::refresh_kaggle_quota,
            compute::telemetry::get_compute_status,
            llm::llm_diagnostics,
            compute::resources::get_run_resources,
            compute::resources::compute_overview,
            commands::launch_run,
            commands::check_run,
            commands::list_runs,
            commands::get_run,
            commands::get_run_log,
            commands::get_run_metrics,
            resume::run_checkpoint,
            resume::continue_info,
            commands::cancel_run,
            commands::move_run,
            commands::abandon_run,
            commands::delete_run,
            commands::run_dir_path,
            // system check
            system::system_check,
            system::install_python_package,
            // google
            auth_google::google_status,
            auth_google::google_set_client,
            auth_google::google_import_client,
            auth_google::google_sign_in,
            auth_google::google_sign_out,
            // kaggle
            kaggle_auth::kaggle_status,
            kaggle_auth::kaggle_save,
            kaggle_auth::kaggle_clear,
            // llm providers
            llm::list_providers,
            llm::save_provider,
            llm::delete_provider,
            llm::test_provider,
            model_check::check_models,
            // dictation
            dictation::dictation_engines,
            dictation::dictation_allow,
            dictation::dictate,
            dictation::windows_voice_typing,
            speech::speech_languages,
            speech::speech_download,
            speech::speech_download_stop,
            speech::speech_remove,
            speech::speech_start,
            speech::speech_push,
            speech::speech_finish,
            speech::speech_cancel,
            dictation::open_microphone_settings,
            // local agents
            agents::external::detect_agents,
            agents::external::save_agent_config,
            agents::external::open_agent_terminal,
            // literature
            scholar::search_papers,
            scholar::get_paper,
            context_map::project_context,
            papers::list_project_papers,
            papers::save_project_paper,
            papers::delete_project_paper,
            // datasets
            failure::run_failure,
            progress::run_progress,
            datasets::list_datasets,
            datasets::delete_dataset,
            datasets::datasets_dir,
            // hugging face
            hf::hf_status,
            hf::hf_save,
            hf::hf_clear,
            hf::hf_push_run,
            // research memory
            agents::research::research_overview,
            agents::research::delete_experiment,
            agents::research::save_lesson,
            agents::research::delete_lesson,
            // skills + sub-agents
            agents::skills::list_skills,
            agents::skills::read_skill,
            agents::skills::save_skill,
            agents::library::browse_library,
            agents::library::preview_library_item,
            agents::library::install_library_item,
            agents::skills::delete_skill,
            agents::skills::set_skill_enabled,
            agents::skills::list_agent_defs,
            agents::skills::save_agent_def,
            agents::skills::save_agent_role,
            agents::skills::delete_agent_def,
            agents::external::test_agent,
            websearch::web_search_status,
            websearch::save_web_search,
            // right panel and attachments
            files::list_dir,
            files::read_project_file,
            files::find_files,
            files::import_files,
            files::save_attachment,
            term::term_open,
            term::term_write,
            term::term_resize,
            term::term_close,
        ])
        .build(context())
        .expect("error while building Labmoss")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                lifecycle::stop_everything(app);
            }
        });
}

/// A development build can take another identity (LABMOSS_TEST_ID): then it has its own data folder and
/// runs beside the installed app without touching the user's chats and runs.
fn context() -> tauri::Context {
    #[allow(unused_mut)]
    let mut c = tauri::generate_context!();
    #[cfg(debug_assertions)]
    if let Some(id) = std::env::var("LABMOSS_TEST_ID").ok().filter(|v| v.starts_with("dev.labforge.") && v != "dev.labforge.app") {
        c.config_mut().identifier = id;
    }
    c
}
