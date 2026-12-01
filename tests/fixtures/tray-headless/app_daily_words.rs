// Headless stand-in for the words of the day: scenarios replace the rows,
// the same visible change a word being marked used produces.
use tauri::Manager;

pub type Snapshot = Vec<(String, bool)>;

pub fn current_snapshot(app: &tauri::AppHandle) -> Snapshot {
    crate::state::lock(&app.state::<crate::state::AppState>().words).clone()
}

pub fn visible_word_rows(words: &Snapshot) -> Vec<(String, bool)> {
    words.clone()
}
