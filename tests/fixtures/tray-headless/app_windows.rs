// Headless stand-in for the settings window the tray menu event opens.
pub fn show_settings(_app: &tauri::AppHandle) {
    tauri::fake::note_settings_open();
}

// The harness never opens a browser page; the real handoff lives in
// windows.rs and is covered by the production build and server tests.
pub fn open_local_page(_app: &tauri::AppHandle, _path: &str) {}

// Headless stand-ins for the dragged badge place of the app in front: the
// harness never drags, so there is nothing to reset.
pub fn badge_place_saved(_app: &tauri::AppHandle) -> bool {
    false
}

pub fn reset_badge_place(_app: &tauri::AppHandle) {}
