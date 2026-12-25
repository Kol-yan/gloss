// Headless stand-in for the settings the tray menu reads.
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

pub const SNOOZE_SECONDS: u64 = 3600;

const EXTENSION_BROWSERS: &[&str] = &[
    "Chrome",
    "Google Chrome",
    "Chromium",
    "Microsoft Edge",
    "Brave",
    "Brave Browser",
    "Vivaldi",
    "Opera",
    "Arc",
];

pub fn dictation_key_is_off(shortcut: &str) -> bool {
    shortcut == "Off"
}

#[derive(Debug, Clone)]
pub struct Settings {
    pub server_url: String,
    pub check_shortcut: String,
    pub dictation_shortcut: String,
    pub disabled_programs: Vec<String>,
    pub disabled_until: HashMap<String, u64>,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            server_url: String::new(),
            check_shortcut: "CommandOrControl+Shift+K".into(),
            dictation_shortcut: "CommandOrControl+Shift+D".into(),
            disabled_programs: Vec::new(),
            disabled_until: HashMap::new(),
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct SettingsStore;

static SAVE_FAILS: AtomicBool = AtomicBool::new(false);

pub fn set_save_fails(fails: bool) {
    SAVE_FAILS.store(fails, Ordering::SeqCst);
}

impl SettingsStore {
    pub fn save(&self, _settings: &Settings) -> Result<(), ()> {
        crate::auto_check::record_event("save");
        if SAVE_FAILS.load(Ordering::SeqCst) {
            Err(())
        } else {
            Ok(())
        }
    }
}

pub fn is_extension_browser(name: &str) -> bool {
    EXTENSION_BROWSERS
        .iter()
        .any(|browser| browser.eq_ignore_ascii_case(name.trim()))
}

pub fn normalize_program_names(names: Vec<String>) -> Vec<String> {
    let mut normalized: Vec<String> = Vec::new();
    for name in names.into_iter().take(100) {
        let name: String = name.trim().chars().take(120).collect();
        if name.is_empty() || normalized.iter().any(|current| current.eq_ignore_ascii_case(&name))
        {
            continue;
        }
        normalized.push(name);
    }
    normalized
}

pub fn now_epoch() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|age| age.as_secs())
        .unwrap_or(0)
}

pub fn checking_suppressed(name: &str, settings: &Settings) -> bool {
    let wanted = name.trim();
    if wanted.is_empty() {
        return false;
    }
    is_extension_browser(wanted)
        || settings
            .disabled_programs
            .iter()
            .any(|program| program.trim().eq_ignore_ascii_case(wanted))
        || settings.disabled_until.iter().any(|(program, expires)| {
            *expires > now_epoch() && program.trim().eq_ignore_ascii_case(wanted)
        })
}
