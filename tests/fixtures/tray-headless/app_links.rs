// Headless stand-in for the pages the tray menu opens: it notes each one.
use std::sync::Mutex;

#[derive(Debug, Clone, Copy)]
pub enum AppLink {
    Help,
    ReportProblem,
    Update,
}

static OPENED: Mutex<Vec<String>> = Mutex::new(Vec::new());

pub fn open(_app: &tauri::AppHandle, link: AppLink) -> Result<(), String> {
    OPENED.lock().unwrap().push(format!("{link:?}"));
    Ok(())
}

pub fn opened() -> String {
    OPENED.lock().unwrap().join(",")
}
