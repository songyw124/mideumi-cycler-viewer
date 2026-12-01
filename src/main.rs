// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod data;
mod experiment;

fn main() {
    tauri::Builder::default()
        // Remembers window size/position/monitor between runs
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .plugin(tauri_plugin_dialog::init())
        .manage(experiment::AppState::default())
        .invoke_handler(tauri::generate_handler![
            experiment::find_files,
            experiment::open_experiment,
            experiment::view,
            experiment::initial_paths,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
