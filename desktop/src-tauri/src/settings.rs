//! Settings the learner can change, stored as JSON in the app's config folder.
//! Credentials never go here; see `credentials.rs`.

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use url::{Host, Url};

// The embedded server prefers this loopback port in every build. If it is
// occupied, the supervisor selects a free port and replaces this value.
pub const DEFAULT_SERVER_URL: &str = "http://127.0.0.1:43180";
// Control+Option on macOS and Control+Alt elsewhere are rarely taken by
// system or app shortcuts, and the same keys work on every platform.
pub const DEFAULT_CHECK_SHORTCUT: &str = "Control+Alt+G";
pub const RIGHT_COMMAND_DICTATION: &str = "RightCommand";
pub const RIGHT_OPTION_DICTATION: &str = "RightOption";
pub const RIGHT_CONTROL_DICTATION: &str = "RightControl";
/// No dictation key at all. Dictation still starts from the menu.
pub const DICTATION_OFF: &str = "Off";
pub const DEFAULT_DICTATION_SHORTCUT: &str =
    if cfg!(target_os = "macos") { RIGHT_COMMAND_DICTATION } else { "Control+Alt+D" };
pub const DEFAULT_DICTATION_MAX_DURATION_MINUTES: u16 = 15;
pub const DICTATION_MAX_DURATION_OPTIONS: [u16; 3] = [5, 15, 30];
pub const EXTENSION_BROWSER_NAMES: &[&str] = &[
    "Chrome",
    "Google Chrome",
    "Google Chrome Beta",
    "Google Chrome Canary",
    "Chromium",
    "Microsoft Edge",
    "Microsoft Edge Beta",
    "Microsoft Edge Dev",
    "Microsoft Edge Canary",
    "Brave",
    "Brave Browser",
    "Vivaldi",
    "Opera",
    "Opera GX",
    "Arc",
];
pub const DEFAULT_DISABLED_PROGRAMS: &[&str] = &[];
/// How long "Turn off in <app> for 1 hour" lasts, in seconds.
pub const SNOOZE_SECONDS: u64 = 3600;

/// Light or dark, for every window of the app and for Practice in the browser.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Appearance {
    /// Whatever macOS uses at the moment.
    #[default]
    System,
    Light,
    Dark,
}

impl Appearance {
    /// What the windows are asked to show; `None` follows the system.
    pub fn theme(self) -> Option<tauri::Theme> {
        match self {
            Self::System => None,
            Self::Light => Some(tauri::Theme::Light),
            Self::Dark => Some(tauri::Theme::Dark),
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::System => "system",
            Self::Light => "light",
            Self::Dark => "dark",
        }
    }
}

/// A value this version does not know follows the system and never costs the
/// person the rest of the settings file.
fn deserialize_appearance<'de, D>(deserializer: D) -> Result<Appearance, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = serde_json::Value::deserialize(deserializer)?;
    Ok(serde_json::from_value(value).unwrap_or_default())
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    /// Current embedded engine origin. The live value is stored in app data;
    /// this field remains for older settings files and frontend compatibility.
    pub server_url: String,
    pub check_shortcut: String,
    pub dictation_shortcut: String,
    /// The key the Dictation switch gives back: the last one that was not
    /// "Off". Empty when none was ever remembered, which means the default.
    #[serde(default, deserialize_with = "deserialize_dictation_key")]
    pub dictation_key: String,
    #[serde(
        default = "default_dictation_max_duration_minutes",
        deserialize_with = "deserialize_dictation_max_duration_minutes"
    )]
    pub dictation_max_duration_minutes: u16,
    /// Check text while the learner types in another app.
    #[serde(default = "default_true")]
    pub check_as_you_type: bool,
    /// Ask GitHub once a day whether a newer version is out.
    #[serde(default = "default_true")]
    pub check_for_updates: bool,
    #[serde(default, deserialize_with = "deserialize_appearance")]
    pub appearance: Appearance,
    /// Display names of programs where automatic checks stay off.
    #[serde(default = "default_disabled_programs")]
    pub disabled_programs: Vec<String>,
    /// Bundle ids of the terminals that were put on the Block list once. The
    /// person may take them off again, and nothing puts them back.
    #[serde(default)]
    pub settled_terminals: Vec<String>,
    /// Display name to epoch seconds: programs switched off for one hour.
    /// An entry counts only while it lies in the future; expired entries are
    /// dropped when settings load or save.
    #[serde(default)]
    pub disabled_until: HashMap<String, u64>,
    /// Where the learner dragged the field badge: a place key (the app's
    /// bundle id, and the website where gloss knows it) to the name of the
    /// anchor point chosen there (`auto_check::badge_anchor::Spot`).
    #[serde(default)]
    pub badge_places: BTreeMap<String, String>,
    /// The step of the first launch the person is at; none once it is over.
    #[serde(default, deserialize_with = "deserialize_first_run_step")]
    pub first_run_step: Option<crate::first_run::Step>,
}

/// A step this version does not know counts as finished and never costs the
/// person the rest of the settings file.
fn deserialize_first_run_step<'de, D>(deserializer: D) -> Result<Option<crate::first_run::Step>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = serde_json::Value::deserialize(deserializer)?;
    Ok(serde_json::from_value(value).unwrap_or_default())
}

/// A damaged value counts as "nothing remembered" and never costs the person
/// the rest of the settings file.
fn deserialize_dictation_key<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = serde_json::Value::deserialize(deserializer)?;
    Ok(value.as_str().map(str::trim).filter(|key| !dictation_key_is_off(key)).unwrap_or_default().to_owned())
}

fn default_true() -> bool {
    true
}

fn default_dictation_max_duration_minutes() -> u16 {
    DEFAULT_DICTATION_MAX_DURATION_MINUTES
}

fn default_disabled_programs() -> Vec<String> {
    DEFAULT_DISABLED_PROGRAMS.iter().map(|program| (*program).to_owned()).collect()
}

fn deserialize_dictation_max_duration_minutes<'de, D>(deserializer: D) -> Result<u16, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = serde_json::Value::deserialize(deserializer)?;
    Ok(value
        .as_u64()
        .and_then(|minutes| u16::try_from(minutes).ok())
        .filter(|minutes| valid_dictation_max_duration(*minutes))
        .unwrap_or(DEFAULT_DICTATION_MAX_DURATION_MINUTES))
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            server_url: DEFAULT_SERVER_URL.to_owned(),
            check_shortcut: DEFAULT_CHECK_SHORTCUT.to_owned(),
            dictation_shortcut: default_dictation_shortcut(),
            dictation_key: String::new(),
            dictation_max_duration_minutes: DEFAULT_DICTATION_MAX_DURATION_MINUTES,
            check_as_you_type: true,
            check_for_updates: true,
            appearance: Appearance::default(),
            disabled_programs: default_disabled_programs(),
            settled_terminals: Vec::new(),
            disabled_until: Default::default(),
            badge_places: Default::default(),
            first_run_step: None,
        }
    }
}

impl Settings {
    /// Takes a new dictation key, or `Off`, and remembers the last real key.
    pub fn with_dictation_shortcut(mut self, shortcut: &str) -> Self {
        let shortcut = shortcut.trim();
        let kept = if dictation_key_is_off(shortcut) { self.dictation_shortcut.as_str() } else { shortcut };
        if !dictation_key_is_off(kept) {
            self.dictation_key = kept.to_owned();
        }
        self.dictation_shortcut = shortcut.to_owned();
        self
    }

    /// Switches the dictation key off, or back to the key it was.
    pub fn with_dictation_enabled(self, enabled: bool) -> Self {
        if enabled != dictation_key_is_off(&self.dictation_shortcut) {
            return self;
        }
        let shortcut = match (enabled, self.dictation_key.is_empty()) {
            (false, _) => DICTATION_OFF.to_owned(),
            (true, true) => default_dictation_shortcut(),
            (true, false) => self.dictation_key.clone(),
        };
        self.with_dictation_shortcut(&shortcut)
    }

    /// The badge place the learner chose for one place key, if any.
    pub fn badge_place(&self, key: &str) -> Option<crate::auto_check::badge_anchor::Spot> {
        self.badge_places.get(key).and_then(|name| crate::auto_check::badge_anchor::Spot::from_name(name))
    }

    /// Saves the chosen badge place for one place key, or forgets it with
    /// `None`. True when the saved places changed. When the list is full a
    /// new key makes room by dropping the first key in sorted order.
    pub fn set_badge_place(&mut self, key: &str, spot: Option<crate::auto_check::badge_anchor::Spot>) -> bool {
        let key = key.trim();
        if key.is_empty() || key.len() > MAX_BADGE_PLACE_KEY {
            return false;
        }
        match spot {
            Some(spot) => {
                if self.badge_places.get(key).map(String::as_str) == Some(spot.name()) {
                    return false;
                }
                if !self.badge_places.contains_key(key)
                    && self.badge_places.len() >= crate::auto_check::badge_anchor::MAX_SAVED_PLACES
                    && let Some(first) = self.badge_places.keys().next().cloned()
                {
                    self.badge_places.remove(&first);
                }
                self.badge_places.insert(key.to_owned(), spot.name().to_owned());
                true
            }
            None => self.badge_places.remove(key).is_some(),
        }
    }
}

/// Longest place key kept: a bundle id plus a website host.
const MAX_BADGE_PLACE_KEY: usize = 512;

/// Drops saved badge places a newer or damaged file left behind: unknown
/// anchor names, empty or oversized keys, and anything past the limit.
fn normalize_badge_places(places: &mut BTreeMap<String, String>) {
    places.retain(|key, name| {
        !key.trim().is_empty()
            && key.len() <= MAX_BADGE_PLACE_KEY
            && crate::auto_check::badge_anchor::Spot::from_name(name).is_some()
    });
    while places.len() > crate::auto_check::badge_anchor::MAX_SAVED_PLACES {
        let Some(first) = places.keys().next().cloned() else { break };
        places.remove(&first);
    }
}

pub fn default_dictation_shortcut() -> String {
    DEFAULT_DICTATION_SHORTCUT.to_owned()
}

/// Whether dictation has no key and starts only from the menu.
pub fn dictation_key_is_off(shortcut: &str) -> bool {
    shortcut.trim().eq_ignore_ascii_case(DICTATION_OFF)
}

pub fn valid_dictation_max_duration(minutes: u16) -> bool {
    DICTATION_MAX_DURATION_OPTIONS.contains(&minutes)
}

/// Accepts an HTTPS origin, or HTTP on this computer only: the session token
/// travels with every request and must not cross a network in clear text.
/// Paths, queries, fragments and embedded credentials are rejected, the same
/// rule the browser extension applies to its editor address.
pub fn parse_server_url(input: &str) -> Result<Url, String> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err("Enter the address of your gloss server.".into());
    }
    let url = Url::parse(trimmed).map_err(|_| "Enter a full address, such as http://localhost:3000.".to_string())?;
    match url.scheme() {
        "https" => {}
        "http" if is_loopback(&url) => {}
        "http" => return Err("Use https:// for a server on another computer.".into()),
        _ => return Err("The address must start with https:// or http://.".into()),
    }
    if url.host().is_none() {
        return Err("The address needs a host name.".into());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("Leave sign-in details out of the address.".into());
    }
    if url.path() != "/" || url.query().is_some() || url.fragment().is_some() {
        return Err("Enter only the server address, without a path.".into());
    }
    // The origin keeps scheme, host and a non-default port only.
    Url::parse(&url.origin().ascii_serialization()).map_err(|_| "That address is not valid.".into())
}

/// The origin string used as the settings value and the credential key.
pub fn origin_string(url: &Url) -> String {
    url.origin().ascii_serialization()
}

fn is_loopback(url: &Url) -> bool {
    match url.host() {
        Some(Host::Domain(domain)) => domain.eq_ignore_ascii_case("localhost"),
        Some(Host::Ipv4(ip)) => ip.is_loopback(),
        Some(Host::Ipv6(ip)) => ip.is_loopback(),
        None => false,
    }
}

pub struct SettingsStore {
    path: PathBuf,
}

impl SettingsStore {
    pub fn new(dir: &Path) -> Self {
        #[cfg(test)]
        assert_test_store_isolated(dir);
        Self { path: dir.join("settings.json") }
    }

    pub fn directory(&self) -> &Path {
        self.path.parent().expect("settings have a config directory")
    }

    /// A missing or unreadable file gives the defaults; a value that no
    /// longer validates falls back to its default rather than blocking start.
    pub fn load(&self) -> Settings {
        #[cfg(test)]
        assert_test_store_isolated(&self.path);
        let existed = self.path.exists();
        let mut settings: Settings =
            fs::read(&self.path).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default();
        match parse_server_url(&settings.server_url) {
            Ok(url) => settings.server_url = origin_string(&url),
            Err(_) => settings.server_url = DEFAULT_SERVER_URL.to_owned(),
        }
        if !valid_dictation_max_duration(settings.dictation_max_duration_minutes) {
            settings.dictation_max_duration_minutes = DEFAULT_DICTATION_MAX_DURATION_MINUTES;
        }
        settings.disabled_programs = normalize_program_names(settings.disabled_programs);
        prune_disabled_until(&mut settings.disabled_until);
        normalize_badge_places(&mut settings.badge_places);
        // The old cross-platform default was only a fallback on macOS; the
        // current native default is Right Command. Preserve other custom keys.
        if cfg!(target_os = "macos") && settings.dictation_shortcut == "Control+Alt+D" {
            settings.dictation_shortcut = RIGHT_COMMAND_DICTATION.to_owned();
        }
        // A pre-engine file can hold the old development server address; the
        // embedded engine now owns the address in every build.
        if existed && !cfg!(debug_assertions) && settings.server_url == "http://localhost:3000" {
            settings.server_url = DEFAULT_SERVER_URL.to_owned();
        }
        settings
    }

    /// Writes a temporary file and renames it, so a crash never leaves half a file.
    pub fn save(&self, settings: &Settings) -> std::io::Result<()> {
        #[cfg(test)]
        assert_test_store_isolated(&self.path);
        if let Some(dir) = self.path.parent() {
            fs::create_dir_all(dir)?;
        }
        let mut persisted = settings.clone();
        prune_disabled_until(&mut persisted.disabled_until);
        let tmp = self.path.with_extension("json.tmp");
        #[cfg(test)]
        assert_test_store_isolated(&tmp);
        {
            let mut file = fs::File::create(&tmp)?;
            persisted.server_url = DEFAULT_SERVER_URL.to_owned();
            file.write_all(&serde_json::to_vec_pretty(&persisted)?)?;
            file.sync_all()?;
        }
        // Loading a damaged file falls back to defaults. Keep the original
        // available for recovery before a later save replaces it.
        match fs::read(&self.path) {
            Ok(bytes) if serde_json::from_slice::<Settings>(&bytes).is_err() => {
                let copy = self.path.with_extension("json.corrupt");
                fs::copy(&self.path, &copy)?;
                fs::File::open(copy)?.sync_all()?;
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
        fs::rename(&tmp, &self.path)
    }
}

/// Trims and de-duplicates program display names before they are saved.
pub fn normalize_program_names(names: Vec<String>) -> Vec<String> {
    let mut normalized: Vec<String> = Vec::new();
    for name in names.into_iter().take(100) {
        let name: String = name.trim().chars().take(120).collect();
        if name.is_empty() || normalized.iter().any(|current| current.eq_ignore_ascii_case(&name)) {
            continue;
        }
        normalized.push(name);
    }
    normalized
}

pub fn program_is_disabled(name: &str, disabled: &[String]) -> bool {
    disabled.iter().any(|program| program.trim().eq_ignore_ascii_case(name.trim()))
}

pub fn is_extension_browser(name: &str) -> bool {
    EXTENSION_BROWSER_NAMES.iter().any(|browser| browser.eq_ignore_ascii_case(name.trim()))
}

/// Seconds since the Unix epoch; used for one-hour snoozes.
pub fn now_epoch() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|age| age.as_secs()).unwrap_or(0)
}

/// Drops one-hour snoozes that already ended.
pub fn prune_disabled_until(until: &mut HashMap<String, u64>) {
    let now = now_epoch();
    until.retain(|_, expires| *expires > now);
}

/// Whether the snooze map switches `name` off at `now` (epoch seconds).
pub fn snoozed_at(name: &str, until: &HashMap<String, u64>, now: u64) -> bool {
    let wanted = name.trim();
    if wanted.is_empty() {
        return false;
    }
    until.iter().any(|(program, expires)| *expires > now && program.trim().eq_ignore_ascii_case(wanted))
}

/// Whether automatic checks stay off in `name`: the person turned it off
/// on the Block list or snoozed it for an hour. A browser name alone does
/// not suppress checks: extension ownership is decided by the marker the
/// reader sees. Explicit Block list rows and snoozes still apply to browsers.
pub fn checking_suppressed(name: &str, settings: &Settings) -> bool {
    checking_suppressed_at(name, settings, now_epoch())
}

pub fn checking_suppressed_at(name: &str, settings: &Settings, now: u64) -> bool {
    let wanted = name.trim();
    if wanted.is_empty() {
        return false;
    }
    program_is_disabled(wanted, &settings.disabled_programs) || snoozed_at(wanted, &settings.disabled_until, now)
}

/// Test isolation guard: fails before any IO when a test store points outside
/// the system temp directory, uses parent traversal, or resolves through a
/// symlink escape. No global HOME reassignment is used. Panics carry no paths.
#[cfg(test)]
pub fn assert_test_store_isolated(dir: &std::path::Path) {
    use std::path::Component;
    if dir.components().any(|part| part == Component::ParentDir) {
        panic!("test store escapes isolation: path traversal");
    }
    let allowed = allowed_test_roots();
    if allowed.is_empty() {
        panic!("test store escapes isolation: no isolated root");
    }
    // The leaf may not exist yet: canonicalize the nearest existing ancestor
    // so a symlink parent is caught before any read or write.
    let mut ancestor = dir;
    let resolved = loop {
        if let Ok(canonical) = std::fs::canonicalize(ancestor) {
            break canonical;
        }
        match ancestor.parent() {
            Some(parent) => ancestor = parent,
            None => panic!("test store escapes isolation: outside the system temp directory"),
        }
    };
    if !allowed.iter().any(|root| resolved.starts_with(root)) {
        panic!("test store escapes isolation: outside the system temp directory");
    }
}

/// Canonical temp roots a test store may live under: the system temp
/// directory plus `/tmp`, which macOS keeps as an alias tests already use.
#[cfg(test)]
fn allowed_test_roots() -> Vec<std::path::PathBuf> {
    let mut roots = Vec::new();
    for candidate in [std::env::temp_dir(), std::path::PathBuf::from("/tmp")] {
        if let Ok(canonical) = std::fs::canonicalize(&candidate) {
            if !roots.iter().any(|root| root == &canonical) {
                roots.push(canonical);
            }
        }
    }
    roots
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_dictation_switch_gives_the_same_key_back_after_a_restart() {
        let dir = std::env::temp_dir().join(format!("gloss-settings-key-{}", uuid::Uuid::new_v4()));
        for key in [RIGHT_OPTION_DICTATION, "Control+Shift+K"] {
            let store = SettingsStore::new(&dir);
            let off = Settings { dictation_shortcut: key.into(), ..Default::default() }.with_dictation_enabled(false);
            assert_eq!(off.dictation_shortcut, DICTATION_OFF);
            store.save(&off).unwrap();
            let restarted = SettingsStore::new(&dir).load();
            assert_eq!(restarted.dictation_shortcut, DICTATION_OFF);
            assert_eq!(restarted.with_dictation_enabled(true).dictation_shortcut, key);
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn off_chosen_in_shortcuts_is_remembered_the_same_way() {
        let off = Settings::default().with_dictation_shortcut(RIGHT_CONTROL_DICTATION).with_dictation_shortcut(" Off ");
        assert_eq!(off.dictation_shortcut, DICTATION_OFF);
        // Off twice must not overwrite the key with "Off".
        let off = off.with_dictation_shortcut(DICTATION_OFF).with_dictation_enabled(false);
        assert_eq!(off.with_dictation_enabled(true).dictation_shortcut, RIGHT_CONTROL_DICTATION);
        let on = Settings::default().with_dictation_shortcut(RIGHT_OPTION_DICTATION);
        assert_eq!(on.clone().with_dictation_enabled(true), on);
    }

    #[test]
    fn a_file_that_was_off_before_the_switch_existed_gets_the_default_key() {
        for file in [
            r#"{"dictationShortcut":"Off"}"#,
            r#"{"dictationShortcut":"Off","dictationKey":"off"}"#,
            r#"{"dictationShortcut":"Off","dictationKey":7,"checkAsYouType":false}"#,
        ] {
            let saved: Settings = serde_json::from_str(file).unwrap();
            assert_eq!(saved.dictation_shortcut, DICTATION_OFF);
            assert_eq!(saved.with_dictation_enabled(true).dictation_shortcut, DEFAULT_DICTATION_SHORTCUT);
        }
    }

    #[test]
    fn automatic_checks_default_on_and_preserve_an_explicit_opt_out() {
        assert!(Settings::default().check_as_you_type);
        assert!(serde_json::from_str::<Settings>("{}").unwrap().check_as_you_type);
        assert_eq!(serde_json::from_str::<Settings>("{}").unwrap().disabled_programs, default_disabled_programs());
        assert!(!serde_json::from_str::<Settings>(r#"{"checkAsYouType":false}"#).unwrap().check_as_you_type);
        assert!(serde_json::from_str::<Settings>("{}").unwrap().check_for_updates);
        assert!(!serde_json::from_str::<Settings>(r#"{"checkForUpdates":false}"#).unwrap().check_for_updates);
        assert_eq!(Settings::default().dictation_max_duration_minutes, 15);
        assert_eq!(
            serde_json::from_str::<Settings>(r#"{"dictationShortcut":"RightOption"}"#)
                .unwrap()
                .dictation_max_duration_minutes,
            15
        );
        let invalid_limit: Settings = serde_json::from_str(
            r#"{"serverUrl":"https://gloss.example","dictationShortcut":"RightOption","dictationMaxDurationMinutes":60}"#,
        )
        .unwrap();
        assert_eq!(invalid_limit.server_url, "https://gloss.example");
        assert_eq!(invalid_limit.dictation_shortcut, "RightOption");
        assert_eq!(invalid_limit.dictation_max_duration_minutes, 15);
        let invalid_type: Settings =
            serde_json::from_str(r#"{"serverUrl":"https://gloss.example","dictationMaxDurationMinutes":"unlimited"}"#)
                .unwrap();
        assert_eq!(invalid_type.server_url, "https://gloss.example");
        assert_eq!(invalid_type.dictation_max_duration_minutes, 15);
        assert!(DICTATION_MAX_DURATION_OPTIONS.into_iter().all(valid_dictation_max_duration));
        assert!(!valid_dictation_max_duration(60));
    }

    #[test]
    fn accepts_https_and_loopback_http() {
        assert_eq!(origin_string(&parse_server_url("http://localhost:3000").unwrap()), "http://localhost:3000");
        assert_eq!(origin_string(&parse_server_url(" http://127.0.0.1:3000/ ").unwrap()), "http://127.0.0.1:3000");
        assert_eq!(origin_string(&parse_server_url("http://[::1]:8080").unwrap()), "http://[::1]:8080");
        assert_eq!(origin_string(&parse_server_url("https://gloss.example").unwrap()), "https://gloss.example");
        assert_eq!(origin_string(&parse_server_url("HTTPS://Gloss.Example:443/").unwrap()), "https://gloss.example");
    }

    #[test]
    fn rejects_unsafe_or_ambiguous_addresses() {
        for input in [
            "",
            "localhost:3000",
            "http://192.168.1.20:3000",
            "http://gloss.example",
            "ftp://gloss.example",
            "https://user:pass@gloss.example",
            "https://gloss.example/app",
            "https://gloss.example/?x=1",
            "https://gloss.example/#text",
            "file:///tmp/gloss",
        ] {
            assert!(parse_server_url(input).is_err(), "accepted {input:?}");
        }
    }

    #[test]
    fn loads_defaults_and_survives_bad_files() {
        let dir = std::env::temp_dir().join(format!("gloss-settings-{}", uuid::Uuid::new_v4()));
        let store = SettingsStore::new(&dir);
        assert_eq!(store.load(), Settings::default());

        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("settings.json"), b"{ not json").unwrap();
        assert_eq!(store.load(), Settings::default());

        fs::write(dir.join("settings.json"), br#"{"serverUrl":"http://evil.example"}"#).unwrap();
        assert_eq!(store.load().server_url, DEFAULT_SERVER_URL);
        // A file from an older build gets the right Option key on macOS.
        fs::write(dir.join("settings.json"), br#"{"dictationShortcut":"Control+Alt+D"}"#).unwrap();
        let migrated = store.load();
        assert_eq!(migrated.dictation_shortcut, DEFAULT_DICTATION_SHORTCUT);
        assert_eq!(migrated.dictation_max_duration_minutes, DEFAULT_DICTATION_MAX_DURATION_MINUTES);

        // The old right Option value is still an explicit supported choice;
        // adding the new duration field must not erase it or other settings.
        fs::write(
            dir.join("settings.json"),
            br#"{"serverUrl":"https://gloss.example","checkShortcut":"Alt+Shift+K","dictationShortcut":"RightOption","checkAsYouType":false}"#,
        )
        .unwrap();
        let migrated = store.load();
        assert_eq!(migrated.server_url, "https://gloss.example");
        assert_eq!(migrated.check_shortcut, "Alt+Shift+K");
        assert_eq!(migrated.dictation_shortcut, "RightOption");
        assert_eq!(migrated.dictation_max_duration_minutes, DEFAULT_DICTATION_MAX_DURATION_MINUTES);
        assert!(!migrated.check_as_you_type);

        let custom = Settings {
            check_for_updates: false,
            appearance: Appearance::Dark,
            server_url: "https://gloss.example".into(),
            check_shortcut: "Alt+Shift+K".into(),
            dictation_shortcut: default_dictation_shortcut(),
            dictation_key: String::new(),
            dictation_max_duration_minutes: DEFAULT_DICTATION_MAX_DURATION_MINUTES,
            check_as_you_type: true,
            disabled_programs: vec!["Notes".into()],
            settled_terminals: vec!["com.apple.Terminal".into()],
            disabled_until: Default::default(),
            badge_places: Default::default(),
            first_run_step: Some(crate::first_run::Step::OtherApp),
        };
        store.save(&custom).unwrap();
        let persisted = store.load();
        assert_eq!(persisted.server_url, DEFAULT_SERVER_URL);
        assert_eq!(persisted.check_shortcut, custom.check_shortcut);
        assert_eq!(persisted.dictation_shortcut, custom.dictation_shortcut);
        assert_eq!(persisted.dictation_max_duration_minutes, custom.dictation_max_duration_minutes);
        assert_eq!(persisted.check_as_you_type, custom.check_as_you_type);
        assert_eq!(persisted.disabled_programs, custom.disabled_programs);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_completely_unparsable_file_loads_defaults_and_save_keeps_its_bytes_in_a_corrupt_copy() {
        let dir = TempStoreDir::new("corrupt-file");
        fs::create_dir_all(dir.path()).unwrap();
        // Bytes that are not JSON at all, including invalid UTF-8, so the
        // preserved copy can only match if it is kept byte for byte.
        let corrupt = b"{ not json \xff\xfe".to_vec();
        fs::write(dir.path().join("settings.json"), &corrupt).unwrap();

        let store = SettingsStore::new(dir.path());
        assert_eq!(store.load(), Settings::default());

        let changed = Settings {
            check_for_updates: false,
            appearance: Appearance::Dark,
            check_shortcut: "Alt+Shift+K".into(),
            ..Default::default()
        };
        store.save(&changed).unwrap();

        assert_eq!(
            fs::read(dir.path().join("settings.json.corrupt")).unwrap(),
            corrupt,
            "the damaged bytes must survive the next save"
        );
        let reloaded = store.load();
        assert_eq!(reloaded.check_shortcut, changed.check_shortcut);
        assert_eq!(reloaded.appearance, Appearance::Dark);
        assert!(!reloaded.check_for_updates);
        assert_eq!(reloaded.server_url, DEFAULT_SERVER_URL);
    }

    #[test]
    fn disabled_program_names_are_persisted_and_normalized() {
        let names = normalize_program_names(vec![" Chrome ".into(), "chrome".into(), "".into(), "Notes".into()]);
        assert_eq!(names, vec!["Chrome", "Notes"]);
        assert!(program_is_disabled("NOTES", &names));
        assert!(!program_is_disabled("Safari", &names));
        assert!(is_extension_browser("Google Chrome"));
        assert!(!is_extension_browser("Firefox"));
    }

    #[test]
    fn block_list_starts_empty_and_suppression_covers_snoozes_and_browsers() {
        assert!(Settings::default().disabled_programs.is_empty());
        assert!(Settings::default().disabled_until.is_empty());
        let mut settings = Settings { disabled_programs: vec!["TextEdit".into()], ..Default::default() };
        assert!(checking_suppressed_at("textedit", &settings, 1_000));
        assert!(!checking_suppressed_at("Notes", &settings, 1_000));
        // Browsers are allowed by default: extension ownership is decided by
        // the marker, so Chrome without the extension still gets checked.
        // An explicit Block list row still switches a browser off.
        for browser in ["Google Chrome", "Dia", "Arc", "Brave Browser", "Microsoft Edge"] {
            assert!(!checking_suppressed_at(browser, &settings, 1_000), "{browser}");
        }
        settings.disabled_programs.push("Google Chrome".into());
        assert!(checking_suppressed_at("google chrome", &settings, 1_000));
        settings.disabled_programs.retain(|name| !is_extension_browser(name));
        // A one-hour snooze switches the app off, then expires by itself.
        settings.disabled_until.insert("Notes".into(), 1_000 + SNOOZE_SECONDS);
        assert!(checking_suppressed_at("Notes", &settings, 1_000));
        assert!(snoozed_at("NOTES", &settings.disabled_until, 1_000 + SNOOZE_SECONDS - 1));
        assert!(!checking_suppressed_at("Notes", &settings, 1_000 + SNOOZE_SECONDS));
        assert!(!checking_suppressed_at("Notes", &settings, 1_000 + SNOOZE_SECONDS + 1));
        assert!(!checking_suppressed_at("", &settings, 1_000));
    }

    #[cfg(unix)]
    #[test]
    fn guard_catches_symlink_parent_escape_before_io() {
        let root = std::env::temp_dir().join(format!("gloss-settings-link-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        std::os::unix::fs::symlink("/", root.join("link")).unwrap();
        let leaf = root.join("link").join("gloss-test-leaf");
        let result = std::panic::catch_unwind(|| assert_test_store_isolated(&leaf));
        assert!(result.is_err(), "symlink parent escape must fail before IO");
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn guard_rechecks_settings_file_symlinks_before_loading() {
        let root = std::env::temp_dir().join(format!("gloss-settings-file-link-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let store = SettingsStore::new(&root);
        std::os::unix::fs::symlink("/", root.join("settings.json")).unwrap();
        let result = std::panic::catch_unwind(|| store.load());
        std::fs::remove_dir_all(root).unwrap();
        assert!(result.is_err(), "the file guard must run before reading a symlink target");
    }

    #[test]
    fn guard_rejects_real_and_traversal_paths_before_io() {
        // Constructors only assign the path, so these probes touch nothing.
        for forbidden in [
            std::path::PathBuf::from("/gloss-test-outside-temp-store"),
            std::path::PathBuf::from("/gloss-test-outside-temp-store").join("settings"),
            std::env::temp_dir().join("..").join("gloss-test-outside-temp-store"),
        ] {
            let result = std::panic::catch_unwind(|| SettingsStore::new(&forbidden));
            assert!(result.is_err(), "constructor guard must fail before IO");
        }
        let dir = std::env::temp_dir().join(format!("gloss-settings-guard-{}", uuid::Uuid::new_v4()));
        assert_test_store_isolated(&dir);
        let _ = SettingsStore::new(&dir);
    }

    /// Removes a test store even when an assertion panics before the end.
    struct TempStoreDir(PathBuf);

    impl TempStoreDir {
        fn new(label: &str) -> Self {
            Self(std::env::temp_dir().join(format!("gloss-settings-{label}-{}", uuid::Uuid::new_v4())))
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempStoreDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn legacy_saved_browser_rows_survive_load_with_their_apps() {
        let dir = TempStoreDir::new("legacy-browsers");
        fs::create_dir_all(dir.path()).unwrap();
        // Every browser the extension owns, saved with surrounding spaces,
        // plus two apps the Mac build keeps on the Block list.
        let mut legacy_names: Vec<String> = EXTENSION_BROWSER_NAMES.iter().map(|name| format!("  {name} ")).collect();
        legacy_names.extend(["Dia".to_owned(), " TextEdit ".to_owned()]);
        let legacy = serde_json::json!({
            "disabledPrograms": legacy_names,
            "disabledUntil": { "Notes": 1u64 },
        });
        fs::write(dir.path().join("settings.json"), serde_json::to_vec(&legacy).unwrap()).unwrap();

        let loaded = SettingsStore::new(dir.path()).load();
        let mut expected: Vec<String> = EXTENSION_BROWSER_NAMES.iter().map(|name| (*name).to_owned()).collect();
        expected.extend(["Dia".to_owned(), "TextEdit".to_owned()]);
        // Rows keep their program and are normalized on load.
        assert_eq!(loaded.disabled_programs, expected);
        // The long-expired snooze is dropped on load.
        assert!(loaded.disabled_until.is_empty());
    }

    #[test]
    #[expect(clippy::field_reassign_with_default, reason = "the saved settings are built step by step")]
    fn saved_block_list_survives_save_and_a_fresh_load() {
        let dir = TempStoreDir::new("reload-browsers");
        let mut saved = Settings::default();
        // Save loose names; a fresh load must normalize and keep every row.
        saved.disabled_programs = EXTENSION_BROWSER_NAMES
            .iter()
            .map(|name| format!("  {name} "))
            .chain([" Dia ".to_owned(), " TextEdit ".to_owned()])
            .collect();
        saved.disabled_until.insert("Expired".to_owned(), 1u64);
        SettingsStore::new(dir.path()).save(&saved).unwrap();

        let loaded = SettingsStore::new(dir.path()).load();
        let mut expected: Vec<String> = EXTENSION_BROWSER_NAMES.iter().map(|name| (*name).to_owned()).collect();
        expected.extend(["Dia".to_owned(), "TextEdit".to_owned()]);
        assert_eq!(loaded.disabled_programs, expected);
        assert!(loaded.disabled_until.is_empty());

        // Each blocked program skips the reader before its field is read,
        // matching with loose case and spaces.
        use std::sync::atomic::{AtomicBool, Ordering};
        for name in EXTENSION_BROWSER_NAMES.iter().copied().chain(["Dia", "TextEdit"]) {
            let called = AtomicBool::new(false);
            let field = crate::auto_check::read_if_enabled(&format!("  {} ", name.to_uppercase()), &loaded, || {
                called.store(true, Ordering::SeqCst);
                "field"
            });
            assert_eq!(field, None, "{name}");
            assert!(!called.load(Ordering::SeqCst), "{name} read the field");
        }

        // An app that is not on the Block list still reaches the reader.
        let allowed_called = AtomicBool::new(false);
        let field = crate::auto_check::read_if_enabled("Notes", &loaded, || {
            allowed_called.store(true, Ordering::SeqCst);
            "field"
        });
        assert_eq!(field, Some("field"));
        assert!(allowed_called.load(Ordering::SeqCst));

        // Saving and loading again keeps the same Block list.
        SettingsStore::new(dir.path()).save(&loaded).unwrap();
        let reloaded = SettingsStore::new(dir.path()).load();
        assert_eq!(reloaded.disabled_programs, expected);
    }

    #[test]
    fn badge_places_survive_a_restart_and_reset_per_app() {
        use crate::auto_check::badge_anchor::Spot;
        let dir = TempStoreDir::new("badge-places");
        let mut saved = Settings::default();
        assert!(saved.set_badge_place("com.apple.TextEdit", Some(Spot::WindowBottomRight)));
        assert!(saved.set_badge_place("com.example.chat", Some(Spot::FieldRight)));
        assert!(!saved.set_badge_place("com.example.chat", Some(Spot::FieldRight)), "the same choice changes nothing");
        SettingsStore::new(dir.path()).save(&saved).unwrap();

        // A fresh load (a restart) keeps each app's place.
        let mut loaded = SettingsStore::new(dir.path()).load();
        assert_eq!(loaded.badge_place("com.apple.TextEdit"), Some(Spot::WindowBottomRight));
        assert_eq!(loaded.badge_place("com.example.chat"), Some(Spot::FieldRight));
        assert_eq!(loaded.badge_place("com.apple.Notes"), None);

        // Reset forgets only the app in front.
        assert!(loaded.set_badge_place("com.example.chat", None));
        assert!(!loaded.set_badge_place("com.example.chat", None));
        SettingsStore::new(dir.path()).save(&loaded).unwrap();
        let reloaded = SettingsStore::new(dir.path()).load();
        assert_eq!(reloaded.badge_place("com.example.chat"), None);
        assert_eq!(reloaded.badge_place("com.apple.TextEdit"), Some(Spot::WindowBottomRight));
    }

    #[test]
    fn older_and_damaged_badge_places_load_without_harm() {
        let dir = TempStoreDir::new("badge-places-old");
        fs::create_dir_all(dir.path()).unwrap();
        // An older file kept drag offsets by app name; they are dropped, and
        // unknown anchor names or empty keys never reach the badge.
        fs::write(
            dir.path().join("settings.json"),
            br#"{"badgeOffsets":{"TextEdit":[12,-4]},"badgePlaces":{"com.apple.TextEdit":"window-top-left","com.example.app":"middle-of-nowhere"," ":"field-right"}}"#,
        )
        .unwrap();
        let loaded = SettingsStore::new(dir.path()).load();
        assert_eq!(loaded.badge_places.len(), 1);
        assert_eq!(
            loaded.badge_place("com.apple.TextEdit"),
            Some(crate::auto_check::badge_anchor::Spot::WindowTopLeft)
        );
    }

    #[test]
    fn badge_places_stay_bounded() {
        use crate::auto_check::badge_anchor::{MAX_SAVED_PLACES, Spot};
        let mut settings = Settings::default();
        for index in 0..MAX_SAVED_PLACES + 5 {
            settings.set_badge_place(&format!("com.example.app{index:04}"), Some(Spot::FieldLeft));
        }
        assert_eq!(settings.badge_places.len(), MAX_SAVED_PLACES);
        assert_eq!(settings.badge_place(&format!("com.example.app{:04}", MAX_SAVED_PLACES + 4)), Some(Spot::FieldLeft));
        assert!(!settings.set_badge_place(&"x".repeat(600), Some(Spot::FieldLeft)));
    }

    #[test]
    fn appearance_is_saved_and_an_unknown_one_follows_the_system() {
        let dir = TempStoreDir::new("appearance");
        let store = SettingsStore::new(dir.path());
        assert_eq!(store.load().appearance, Appearance::System);
        store.save(&Settings { appearance: Appearance::Dark, ..Settings::default() }).unwrap();
        assert_eq!(SettingsStore::new(dir.path()).load().appearance, Appearance::Dark);

        let odd: Settings = serde_json::from_str(r#"{"appearance":"sepia","checkShortcut":"Control+Alt+K"}"#).unwrap();
        assert_eq!(odd.appearance, Appearance::System);
        assert_eq!(odd.check_shortcut, "Control+Alt+K", "the other settings stay");
        assert_eq!(serde_json::to_value(Appearance::Light).unwrap(), Appearance::Light.name());
        assert_eq!(Appearance::System.theme(), None);
        assert_eq!(Appearance::Dark.theme(), Some(tauri::Theme::Dark));
    }

    #[test]
    fn a_dictation_key_that_is_off_stays_off_after_a_restart() {
        let dir = TempStoreDir::new("dictation-off");
        let saved = Settings { dictation_shortcut: DICTATION_OFF.into(), ..Settings::default() };
        SettingsStore::new(dir.path()).save(&saved).unwrap();
        let loaded = SettingsStore::new(dir.path()).load();
        assert!(dictation_key_is_off(&loaded.dictation_shortcut));
        assert!(!dictation_key_is_off(&Settings::default().dictation_shortcut));
    }

    /// The file as the previous build writes it, every choice changed from its
    /// default (see `tests/fixtures/previous-build` in the repository root).
    #[test]
    fn an_update_keeps_every_saved_setting() {
        let dir = TempStoreDir::new("previous-build");
        fs::create_dir_all(dir.path()).unwrap();
        let previous = include_str!("../../../tests/fixtures/previous-build/settings.json");
        fs::write(dir.path().join("settings.json"), previous).unwrap();
        let expected: serde_json::Value = serde_json::from_str(previous).unwrap();
        let defaults = serde_json::to_value(Settings::default()).unwrap();
        for (name, value) in expected.as_object().unwrap() {
            if name != "serverUrl" {
                assert_ne!(value, &defaults[name], "{name} must differ from its default to prove anything");
            }
        }

        let store = SettingsStore::new(dir.path());
        let loaded = store.load();
        let after_load = serde_json::to_value(&loaded).unwrap();
        store.save(&loaded).unwrap();
        let after_save = serde_json::to_value(store.load()).unwrap();
        for (name, value) in expected.as_object().unwrap() {
            assert_eq!(value, &after_load[name], "{name} after the update");
            assert_eq!(value, &after_save[name], "{name} after the next save");
        }
    }
}
