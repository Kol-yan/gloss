// Headless stand-in for the settings window the tray menu event opens.
pub fn show_settings(_app: &tauri::AppHandle) {
    tauri::fake::note_settings_open();
}
