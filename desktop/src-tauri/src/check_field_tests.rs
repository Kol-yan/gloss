//! Regression tests use an isolated loopback API and a synthetic platform;
//! they never inspect the desktop or connect to a model provider.
use super::*;
use crate::platform::{Clipboard, EditKey, Permission, Platform, PlatformError};
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

struct TestPlatform(Mutex<Option<TextField>>);

impl Platform for TestPlatform {
    fn read_text_field(&self, field: &TextField) -> Option<TextField> {
        self.0.lock().unwrap().clone().filter(|now| now.token == field.token)
    }
    fn focused_app(&self) -> Option<FocusedApp> {
        panic!("must not inspect focused apps")
    }
    fn focused_text_field(&self) -> Option<TextField> {
        panic!("must read the retained target")
    }
    fn is_own_app(&self, _: FocusedApp) -> bool {
        false
    }
    fn activate(&self, _: FocusedApp) -> bool {
        panic!("must not activate apps")
    }
    fn selected_text(&self) -> Option<String> {
        panic!("must not read selections")
    }
    fn wait_for_modifier_release(&self) {
        panic!("must not synthesize input")
    }
    fn send_edit_key(&self, _: EditKey) -> Result<(), PlatformError> {
        panic!("must not synthesize input")
    }
    fn clipboard(&self) -> Result<Box<dyn Clipboard>, PlatformError> {
        panic!("must not touch clipboard")
    }
    fn accessibility(&self) -> Permission {
        Permission::Granted
    }
    fn request_accessibility(&self) {
        panic!("must not request permissions")
    }
    fn open_privacy_settings(&self, _: PrivacyPane) -> bool {
        panic!("must not open settings")
    }
}

fn field(value: &str, token: u64) -> TextField {
    TextField {
        value: value.into(),
        selection: None,
        frame: None,
        editable: true,
        token,
        #[cfg(target_os = "macos")]
        lease: None,
    }
}

struct MockApi {
    origin: String,
    calls: Arc<AtomicUsize>,
    stopped: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
    directory: std::path::PathBuf,
}

impl MockApi {
    fn new() -> Self {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let calls = Arc::new(AtomicUsize::new(0));
        let stopped = Arc::new(AtomicBool::new(false));
        let (count, stop) = (calls.clone(), stopped.clone());
        let thread = std::thread::spawn(move || {
            while !stop.load(Ordering::Relaxed) {
                let Ok((mut stream, _)) = listener.accept() else {
                    std::thread::sleep(std::time::Duration::from_millis(5));
                    continue;
                };
                stream.set_read_timeout(Some(std::time::Duration::from_secs(2))).unwrap();
                let mut bytes = Vec::new();
                let mut buffer = [0; 4096];
                loop {
                    let n = stream.read(&mut buffer).unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    bytes.extend_from_slice(&buffer[..n]);
                    if let Some(index) = bytes.windows(4).position(|part| part == b"\r\n\r\n") {
                        let headers = String::from_utf8_lossy(&bytes[..index]);
                        let length: usize = headers
                            .lines()
                            .find_map(|line| {
                                let (name, value) = line.split_once(':')?;
                                name.eq_ignore_ascii_case("content-length").then(|| value.trim().parse().unwrap())
                            })
                            .unwrap_or(0);
                        if bytes.len() >= index + 4 + length {
                            break;
                        }
                    }
                }
                let request = String::from_utf8(bytes).unwrap();
                let body = if request.starts_with("POST /api/proofread ") {
                    let n = count.fetch_add(1, Ordering::SeqCst) + 1;
                    std::thread::sleep(std::time::Duration::from_millis(25));
                    let input: serde_json::Value =
                        serde_json::from_str(request.split_once("\r\n\r\n").unwrap().1).unwrap();
                    let text = input["text"].as_str().unwrap();
                    let start = text.find("go").unwrap();
                    serde_json::json!({
                        "textHash": format!("{n:064x}"),
                        "quota": {"used": n, "limit": 30},
                        "suggestions": [{
                            "id": format!("s{n}"), "source": "ai", "category": "error",
                            "start": start, "end": start + 2, "original": "go", "replacement": "went",
                            "reason": "Past tense.", "meaningChange": false, "meaning": null
                        }]
                    })
                    .to_string()
                } else {
                    assert!(request.starts_with("GET /api/me "));
                    serde_json::json!({
                        "learner": {"displayName": "Test"},
                        "accessMode": "hosted", "aiEnabled": true, "quotas": {}
                    })
                    .to_string()
                };
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
        });
        let directory = std::path::Path::new("/tmp").join(format!("gloss-field-check-{}", uuid::Uuid::new_v4()));
        Self { origin, calls, stopped, thread: Some(thread), directory }
    }

    fn state(&self, platform: Arc<dyn Platform>) -> AppState {
        let mut state = AppState::new(crate::settings::SettingsStore::new(&self.directory));
        state.settings.lock().unwrap().server_url = self.origin.clone();
        state.platform = platform;
        state.credentials.save(
            &self.origin,
            &crate::credentials::StoredSession {
                token: "A".repeat(43),
                cookie_name: "glossy_session".into(),
                owned: true,
            },
        );
        state
    }
}

impl Drop for MockApi {
    fn drop(&mut self) {
        self.stopped.store(true, Ordering::Relaxed);
        self.thread.take().unwrap().join().unwrap();
        if self.directory.exists() {
            std::fs::remove_dir_all(&self.directory).unwrap();
        }
    }
}

#[test]
fn badge_panel_and_apply_reuse_one_result_and_refresh_only_changed_fields() {
    let api = MockApi::new();
    let target = field("She go.", 7);
    let platform = Arc::new(TestPlatform(Mutex::new(Some(target.clone()))));
    let state = api.state(platform.clone());
    tauri::async_runtime::block_on(async {
        let badge = check_field(&state, &target).await.unwrap();
        assert_eq!(badge.fixes(), 1);
        let panel = check_field(&state, &target).await.unwrap().panel_result();
        assert_eq!(panel.response.text_hash, badge.response.text_hash);
        assert_eq!(api.calls.load(Ordering::SeqCst), 1, "opening the panel must not recheck");
        let choices = default_choices(&panel.response.suggestions);
        let ApplyPlan::Ready { corrected } = prepare_apply(platform.as_ref(), &panel, &choices).unwrap() else {
            panic!("unchanged")
        };
        assert_eq!(corrected, "She went.");
        assert_eq!(api.calls.load(Ordering::SeqCst), 1, "preparing real panel Apply must not recheck");

        *platform.0.lock().unwrap() = Some(field("He go.", 7));
        let ApplyPlan::Refresh(current) = prepare_apply(platform.as_ref(), &panel, &choices).unwrap() else {
            panic!("must refresh")
        };
        let fresh = check_field(&state, &current).await.unwrap().panel_result();
        assert_eq!(api.calls.load(Ordering::SeqCst), 2);
        assert_eq!(fresh.text, "He go.");
        assert_ne!(fresh.response.text_hash, panel.response.text_hash);
        assert_eq!(fresh.response.suggestions[0].id, "s2", "show fresh choices instead of applying old ids");
        let ApplyPlan::Ready { corrected } =
            prepare_apply(platform.as_ref(), &fresh, &default_choices(&fresh.response.suggestions)).unwrap()
        else {
            panic!("fresh")
        };
        assert_eq!(corrected, "He went.");

        check_field(&state, &field("He go.", 8)).await.unwrap();
        assert_eq!(api.calls.load(Ordering::SeqCst), 3, "same text in another field has a different identity");
    });
}

#[test]
fn missing_or_different_targets_never_apply_cached_edits() {
    let api = MockApi::new();
    let target = field("She go.", 7);
    let platform = Arc::new(TestPlatform(Mutex::new(Some(target.clone()))));
    let state = api.state(platform.clone());
    let checked = tauri::async_runtime::block_on(check_field(&state, &target)).unwrap();
    let mut other_session = checked.session.clone();
    other_session.token = "B".repeat(43);
    assert!(!checked.matches(&target, &other_session));
    other_session = checked.session.clone();
    other_session.server = url::Url::parse("https://example.com").unwrap();
    assert!(!checked.matches(&target, &other_session));
    *platform.0.lock().unwrap() = Some(field("She go.", 8));
    assert!(prepare_apply(platform.as_ref(), &checked.panel_result(), &["s1".into()]).is_err());
    *platform.0.lock().unwrap() = None;
    assert!(prepare_apply(platform.as_ref(), &checked.panel_result(), &["s1".into()]).is_err());
}

#[test]
fn default_debug_choices_match_panel_overlap_and_meaning_safety() {
    let mut first = super::tests::suggestion("first", 0, 3, "abc", "x");
    let overlap = super::tests::suggestion("overlap", 1, 4, "bcd", "y");
    let mut style = super::tests::suggestion("style", 5, 6, "e", "z");
    style.category = crate::api::SuggestionCategory::Style;
    assert_eq!(default_choices(&[first.clone(), overlap, style]), vec!["first"]);
    first.meaning_change = true;
    assert!(default_choices(&[first]).is_empty());
}

#[test]
fn simultaneous_watcher_and_panel_refresh_share_one_request() {
    let api = MockApi::new();
    let target = field("She go.", 7);
    let platform = Arc::new(TestPlatform(Mutex::new(Some(target.clone()))));
    let state = Arc::new(api.state(platform));
    let barrier = Arc::new(std::sync::Barrier::new(2));
    let consumers: Vec<_> = (0..2)
        .map(|_| {
            let (state, barrier, target) = (state.clone(), barrier.clone(), target.clone());
            std::thread::spawn(move || {
                barrier.wait();
                tauri::async_runtime::block_on(check_field(&state, &target)).unwrap().response.text_hash
            })
        })
        .collect();
    let hashes: Vec<_> = consumers.into_iter().map(|worker| worker.join().unwrap()).collect();
    assert_eq!(hashes[0], hashes[1]);
    assert_eq!(api.calls.load(Ordering::SeqCst), 1);
}

#[test]
fn clipboard_fallback_requires_the_same_complete_field_revision() {
    let checked = field("She go.", 7);
    let mut current = checked.clone();
    current.selection = Some((0, text::utf16_len(&current.value)));
    assert!(automatic_paste_matches(&checked, &current, &checked.value));
    current.selection = Some((0, 0));
    assert!(!automatic_paste_matches(&checked, &current, &checked.value));
    current.selection = Some((0, text::utf16_len(&current.value)));
    current.token = 8;
    assert!(!automatic_paste_matches(&checked, &current, &checked.value));
    current.token = 7;
    current.value = "He go.".into();
    assert!(!automatic_paste_matches(&checked, &current, &checked.value));
}
