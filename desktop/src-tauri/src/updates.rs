//! Looks for a newer gloss for Mac among the public releases, at most once a
//! day, and only says so: the app never downloads or installs anything. The
//! request goes to GitHub and carries nothing about the person or this app's
//! version. Without a network nothing is shown; the next try comes later.

use std::cmp::Ordering;
use std::sync::atomic::{AtomicBool, Ordering as Atomic};
use std::thread;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::compat::compare_versions;
use crate::settings::now_epoch;
use crate::state::{self, AppState, lock};

const RELEASES_URL: &str = "https://api.github.com/repos/Kol-yan/gloss/releases?per_page=100";
const TAG_PREFIX: &str = "desktop-v";
/// After an answer from GitHub the next question waits a whole day.
const CHECK_EVERY: u64 = 24 * 60 * 60;
/// Without an answer (no network yet after login) gloss tries again sooner.
const RETRY_AFTER: u64 = 60 * 60;
/// The app starts its engine first.
const FIRST_LOOK: Duration = Duration::from_secs(30);
const LOOK_EVERY: Duration = Duration::from_secs(10 * 60);
const MAX_ANSWER: usize = 8 * 1024 * 1024;
const FILE_NAME: &str = "updates.json";

/// What the app remembers between launches, so a restart asks nothing again.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UpdateRecord {
    /// Epoch seconds of the last answer and of the last try.
    answered_at: u64,
    tried_at: u64,
    /// Epoch seconds of the last list that could be read.
    listed_at: u64,
    /// The newest version found, whether or not this app is that new.
    version: Option<String>,
}

impl UpdateRecord {
    pub fn load(directory: &std::path::Path) -> Self {
        std::fs::read(directory.join(FILE_NAME))
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default()
    }

    fn save(&self, directory: &std::path::Path) {
        let saved = serde_json::to_vec(self).ok().map(|bytes| std::fs::write(directory.join(FILE_NAME), bytes));
        if !matches!(saved, Some(Ok(()))) {
            log::warn!("[gloss] update check: the last check could not be saved");
        }
    }

    /// A clock that was set back must not stop the checks for years.
    fn due(&self, now: u64) -> bool {
        let passed = |since: u64, wait: u64| now < since || now - since >= wait;
        passed(self.answered_at, CHECK_EVERY) && passed(self.tried_at, RETRY_AFTER)
    }

    /// Whether "up to date" may be said at `now`.
    pub fn current_at(&self, now: u64) -> bool {
        self.listed_at > 0 && now.saturating_sub(self.listed_at) <= 2 * CHECK_EVERY
    }

    /// The version to offer, compared again with the app that runs now: after
    /// an update the remembered version is no longer news.
    pub fn newer_than(&self, current: &str) -> Option<String> {
        let version = self.version.as_deref().filter(|version| is_release(version))?;
        (compare_versions(current, version) == Some(Ordering::Less)).then(|| version.to_owned())
    }
}

#[derive(Debug, Deserialize)]
struct Release {
    tag_name: String,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    assets: Vec<Asset>,
}

#[derive(Debug, Deserialize)]
struct Asset {
    name: String,
}

/// `1.2.3` or `1.2.3-alpha.4`, the only tags gloss releases have. The version
/// becomes a part of an address, so nothing else passes.
fn is_release(version: &str) -> bool {
    let number = |part: &str| !part.is_empty() && part.len() <= 9 && part.bytes().all(|byte| byte.is_ascii_digit());
    let (numbers, stage) = match version.split_once('-') {
        Some((numbers, stage)) => (numbers, Some(stage)),
        None => (version, None),
    };
    numbers.split('.').count() == 3
        && numbers.split('.').all(number)
        && stage.is_none_or(|stage| {
            stage.split_once('.').is_some_and(|(name, count)| matches!(name, "alpha" | "beta" | "rc") && number(count))
        })
}

/// The newest version worth offering to `current`. A stable version goes
/// before a test version of the next one, and a person on a stable version is
/// never led to a test version. A release without its disk image yet does not
/// count.
fn newest(current: &str, releases: &[Release]) -> Option<String> {
    let newer = releases
        .iter()
        .filter(|release| !release.draft)
        .filter(|release| release.assets.iter().any(|asset| asset.name.to_ascii_lowercase().ends_with(".dmg")))
        .filter_map(|release| release.tag_name.strip_prefix(TAG_PREFIX))
        .filter(|version| is_release(version) && compare_versions(current, version) == Some(Ordering::Less));
    let (test, stable): (Vec<&str>, Vec<&str>) = newer.partition(|version| version.contains('-'));
    let highest = |versions: Vec<&str>| {
        versions.into_iter().max_by(|a, b| compare_versions(a, b).unwrap_or(Ordering::Equal)).map(str::to_owned)
    };
    highest(stable).or_else(|| if current.contains('-') { highest(test) } else { None })
}

/// `Err` when GitHub was not reached. `Ok(None)` is an answer without a
/// usable list, such as its own trouble or limit.
async fn ask(url: &str) -> Result<Option<Vec<Release>>, ()> {
    // A client of its own: the one for the gloss server names the app's
    // version and system in every request.
    let client = reqwest::Client::builder()
        .user_agent("gloss-desktop")
        .timeout(Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(drop)?;
    let mut response = client.get(url).header("Accept", "application/vnd.github+json").send().await.map_err(drop)?;
    if !response.status().is_success() {
        return Ok(None);
    }
    let mut body = Vec::new();
    while let Some(part) = response.chunk().await.map_err(drop)? {
        if body.len() + part.len() > MAX_ANSWER {
            return Ok(None);
        }
        body.extend_from_slice(&part);
    }
    Ok(serde_json::from_slice(&body).ok())
}

/// The record after one try. An answer without a list keeps what was known.
fn after_try(
    mut record: UpdateRecord,
    now: u64,
    current: &str,
    answer: Result<Option<Vec<Release>>, ()>,
) -> UpdateRecord {
    record.tried_at = now;
    if let Ok(list) = answer {
        record.answered_at = now;
        if let Some(releases) = list {
            record.listed_at = now;
            record.version = newest(current, &releases);
        }
    }
    record
}

static ASKING: AtomicBool = AtomicBool::new(false);

/// Asks GitHub when the check is on and a day has passed. Called by the timer
/// and when the person turns the check on.
pub fn look(app: &AppHandle) {
    let state = app.state::<AppState>();
    let due = state.settings().check_for_updates && lock(&state.updates).due(now_epoch());
    // Only the Mac app has releases.
    if !cfg!(target_os = "macos") || !due || ASKING.swap(true, Atomic::SeqCst) {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let answer = ask(RELEASES_URL).await;
        let state = app.state::<AppState>();
        let record = {
            let mut held = lock(&state.updates);
            *held = after_try(held.clone(), now_epoch(), env!("CARGO_PKG_VERSION"), answer);
            held.clone()
        };
        record.save(state.store.directory());
        ASKING.store(false, Atomic::SeqCst);
        state::publish(&app);
    });
}

pub fn start_timer(app: &AppHandle) {
    let app = app.clone();
    thread::spawn(move || {
        thread::sleep(FIRST_LOOK);
        loop {
            look(&app);
            thread::sleep(LOOK_EVERY);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn release(tag: &str, file: &str) -> Release {
        Release { tag_name: tag.into(), draft: false, assets: vec![Asset { name: file.into() }] }
    }

    #[test]
    fn asks_once_a_day_and_after_an_hour_without_an_answer() {
        let day = 1_000_000;
        assert!(UpdateRecord::default().due(day));
        let answered = after_try(UpdateRecord::default(), day, "0.1.0", Ok(None));
        assert!(!answered.due(day + CHECK_EVERY - 1));
        assert!(answered.due(day + CHECK_EVERY));
        let offline = after_try(UpdateRecord::default(), day, "0.1.0", Err(()));
        assert!(!offline.current_at(day));
        assert!(!offline.due(day + RETRY_AFTER - 1));
        assert!(offline.due(day + RETRY_AFTER));
        // No network the day after an answer: still quiet until the day is over.
        assert!(!after_try(answered.clone(), day + RETRY_AFTER, "0.1.0", Err(())).due(day + 3 * RETRY_AFTER));
        assert!(answered.due(day - 1), "a clock set back does not stop the checks");
    }

    #[test]
    fn offers_the_newest_version_that_has_a_file_for_the_mac() {
        let list = [
            release("web-v9.0.0", "gloss.dmg"),
            release("desktop-v0.1.0-alpha.10", "gloss_arm64.dmg"),
            release("desktop-v0.1.0-alpha.9", "gloss_arm64.dmg"),
            release("desktop-v0.1.0-alpha.11", "notes.txt"),
            release("desktop-v0.1.0-alpha.12/../../x", "gloss.dmg"),
            Release { draft: true, ..release("desktop-v0.2.0", "gloss.dmg") },
        ];
        assert_eq!(newest("0.1.0-alpha.2", &list).as_deref(), Some("0.1.0-alpha.10"));
        assert_eq!(newest("0.1.0-alpha.10", &list), None);
        assert_eq!(newest("0.0.9", &list), None, "a stable version is not led to a test version");
    }

    #[test]
    fn a_stable_version_goes_before_a_test_version_of_the_next_one() {
        let list = [release("desktop-v0.2.0-alpha.1", "a.dmg"), release("desktop-v0.1.0", "a.dmg")];
        assert_eq!(newest("0.1.0-alpha.2", &list).as_deref(), Some("0.1.0"));
        assert_eq!(newest("0.1.0", &list), None);
    }

    #[test]
    fn a_remembered_version_is_no_news_after_the_update() {
        let record = UpdateRecord { version: Some("0.1.0-alpha.2".into()), ..UpdateRecord::default() };
        assert_eq!(record.newer_than("0.1.0-alpha.1").as_deref(), Some("0.1.0-alpha.2"));
        assert_eq!(record.newer_than("0.1.0-alpha.2"), None);
        let changed = UpdateRecord { version: Some("9.0.0-a/b".into()), ..UpdateRecord::default() };
        assert_eq!(changed.newer_than("0.1.0"), None);
    }

    #[test]
    fn up_to_date_needs_a_list_that_was_read_lately() {
        let day = 1_000_000;
        let refused = after_try(UpdateRecord::default(), day, "0.1.0", Ok(None));
        assert!(!refused.current_at(day), "GitHub answered, but without a list");
        let read = after_try(UpdateRecord::default(), day, "0.1.0", Ok(Some(Vec::new())));
        assert!(read.current_at(day + CHECK_EVERY));
        assert!(!read.current_at(day + 3 * CHECK_EVERY), "an old answer says nothing about today");
    }

    #[test]
    fn github_trouble_keeps_what_was_known_and_no_network_is_no_answer() {
        let known = UpdateRecord { version: Some("0.2.0".into()), answered_at: 5, tried_at: 5, listed_at: 5 };
        assert_eq!(after_try(known.clone(), 9, "0.1.0", Ok(None)).version.as_deref(), Some("0.2.0"));
        assert_eq!(after_try(known, 9, "0.1.0", Err(())).answered_at, 5);
        // Nothing listens on this port.
        assert!(tauri::async_runtime::block_on(ask("http://127.0.0.1:9/")).is_err());
    }

    #[test]
    fn the_question_carries_nothing_about_the_person_or_this_app() {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = format!("http://{}/releases", listener.local_addr().unwrap());
        let served = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0u8; 4096];
            let read = stream.read(&mut request).unwrap();
            let body = r#"[{"tag_name":"desktop-v0.2.0","draft":false,"assets":[{"name":"gloss.dmg"}]}]"#;
            write!(stream, "HTTP/1.1 200 OK\r\nconnection: close\r\ncontent-length: {}\r\n\r\n{body}", body.len())
                .unwrap();
            String::from_utf8_lossy(&request[..read]).to_lowercase()
        });
        let list = tauri::async_runtime::block_on(ask(&address)).unwrap().unwrap();
        assert_eq!(newest("0.1.0", &list).as_deref(), Some("0.2.0"));
        let request = served.join().unwrap();
        let mut names: Vec<&str> =
            request.lines().skip(1).filter_map(|line| line.split_once(": ").map(|(name, _)| name)).collect();
        names.sort_unstable();
        assert_eq!(names, ["accept", "host", "user-agent"], "{request}");
        assert!(request.contains("user-agent: gloss-desktop\r\n"), "{request}");
    }

    #[test]
    fn a_missing_or_damaged_file_only_means_a_new_check() {
        let directory = std::env::temp_dir().join(format!("gloss-updates-{}", std::process::id()));
        std::fs::create_dir_all(&directory).unwrap();
        assert_eq!(UpdateRecord::load(&directory), UpdateRecord::default());
        let record = UpdateRecord { answered_at: 7, tried_at: 8, listed_at: 7, version: Some("0.2.0".into()) };
        record.save(&directory);
        assert_eq!(UpdateRecord::load(&directory), record);
        std::fs::write(directory.join(FILE_NAME), "{").unwrap();
        assert_eq!(UpdateRecord::load(&directory), UpdateRecord::default());
        std::fs::remove_dir_all(&directory).unwrap();
    }
}
