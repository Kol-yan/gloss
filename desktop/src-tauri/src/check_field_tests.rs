//! Regression tests use an isolated loopback API and a synthetic platform;
//! they never inspect the desktop or connect to a model provider.
use super::*;
use crate::platform::{Clipboard, EditKey, Permission, Platform, PlatformError};
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

struct TestPlatform {
    field: Mutex<Option<TextField>>,
    writing: AtomicBool,
    owned_pid: AtomicI32,
}

impl TestPlatform {
    fn allowed() -> Self {
        Self { field: Mutex::new(None), writing: AtomicBool::new(true), owned_pid: AtomicI32::new(0) }
    }
    fn writing_denied() -> Self {
        Self { field: Mutex::new(None), writing: AtomicBool::new(false), owned_pid: AtomicI32::new(0) }
    }
    fn browser_owned(pid: i32) -> Self {
        Self { field: Mutex::new(None), writing: AtomicBool::new(true), owned_pid: AtomicI32::new(pid) }
    }
}

impl Platform for TestPlatform {
    fn read_text_field(&self, field: &TextField) -> Option<TextField> {
        self.field.lock().unwrap().clone().filter(|now| now.token == field.token)
    }
    fn writing_access_allowed(&self) -> bool {
        self.writing.load(Ordering::SeqCst)
    }
    fn focused_app(&self) -> Option<FocusedApp> {
        panic!("must not inspect focused apps")
    }
    fn focused_text_field(&self) -> Option<TextField> {
        panic!("must read the retained target")
    }
    fn writing_app_owned(&self, app: FocusedApp) -> bool {
        self.owned_pid.load(Ordering::SeqCst) == app.pid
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

struct MockApi {
    origin: String,
    calls: Arc<AtomicUsize>,
    empty: Arc<AtomicUsize>,
    proofread_texts: Arc<Mutex<Vec<String>>>,
    proofread_bodies: Arc<Mutex<Vec<serde_json::Value>>>,
    /// The text epoch `/api/me` reports, if any. None means a legacy server
    /// without the field: the epoch stays unknown until a 409 teaches it.
    me_epoch: Arc<Mutex<Option<u64>>>,
    /// When set, every proofread answers `409 texts_forgotten` with this epoch.
    fail_epoch: Arc<AtomicU64>,
    stopped: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
    directory: std::path::PathBuf,
}

impl MockApi {
    fn new() -> Self {
        Self::new_with_timeout_setup(|stream, timeout| stream.set_read_timeout(Some(timeout)))
    }

    fn new_with_timeout_setup<F>(setup: F) -> Self
    where
        F: Fn(&std::net::TcpStream, std::time::Duration) -> std::io::Result<()> + Send + 'static,
    {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let calls = Arc::new(AtomicUsize::new(0));
        let empty = Arc::new(AtomicUsize::new(0));
        let proofread_texts = Arc::new(Mutex::new(Vec::new()));
        let proofread_bodies = Arc::new(Mutex::new(Vec::new()));
        let fail_epoch = Arc::new(AtomicU64::new(0));
        let stopped = Arc::new(AtomicBool::new(false));
        let (count, seen_empty, stop, captured_texts) =
            (calls.clone(), empty.clone(), stopped.clone(), proofread_texts.clone());
        let captured_bodies = proofread_bodies.clone();
        let me_epoch = Arc::new(Mutex::new(None));
        let me_epoch_worker = me_epoch.clone();
        let fail_epoch_worker = fail_epoch.clone();
        let thread = std::thread::spawn(move || {
            while !stop.load(Ordering::Relaxed) {
                let Ok((mut stream, _)) = listener.accept() else {
                    std::thread::sleep(std::time::Duration::from_millis(5));
                    continue;
                };
                // On macOS an accepted socket inherits the listener's
                // non-blocking mode, which would make reads fail at once.
                let _ = stream.set_nonblocking(false);
                if setup(&stream, std::time::Duration::from_secs(2)).is_err() {
                    // A connection whose timeout cannot be configured is dropped
                    // without stopping the accept loop or counting a call.
                    continue;
                }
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
                // A cancelled parallel connection sends zero bytes; acknowledge
                // it without counting a call or asserting on a route.
                if bytes.is_empty() {
                    seen_empty.fetch_add(1, Ordering::SeqCst);
                    continue;
                }
                let request = String::from_utf8(bytes).unwrap();
                let (status, body) = if request.starts_with("POST /api/proofread ") {
                    let n = count.fetch_add(1, Ordering::SeqCst) + 1;
                    std::thread::sleep(std::time::Duration::from_millis(25));
                    let input: serde_json::Value =
                        serde_json::from_str(request.split_once("\r\n\r\n").unwrap().1).unwrap();
                    let text = input["text"].as_str().unwrap();
                    captured_texts.lock().unwrap().push(text.to_owned());
                    captured_bodies.lock().unwrap().push(input.clone());
                    if fail_epoch_worker.load(Ordering::SeqCst) > 0 {
                        let epoch = fail_epoch_worker.load(Ordering::SeqCst);
                        (
                            "409 Conflict",
                            serde_json::json!({
                                "error": {"code": "texts_forgotten", "message": "Gone.", "textEpoch": epoch}
                            })
                            .to_string(),
                        )
                    } else {
                        let start = text.find("go").unwrap();
                        (
                            "200 OK",
                            serde_json::json!({
                                "textHash": format!("{n:064x}"),
                                "quota": {"used": n, "limit": 30},
                                "suggestions": [{
                                    "id": format!("s{n}"), "source": "ai", "category": "error",
                                    "start": start, "end": start + 2, "original": "go", "replacement": "went",
                                    "reason": "Past tense.", "meaningChange": false, "meaning": null
                                }]
                            })
                            .to_string(),
                        )
                    }
                } else {
                    assert!(request.starts_with("GET /api/me "), "unexpected mock request: {request}");
                    let mut me = serde_json::json!({
                        "learner": {"id": "learner-1", "displayName": "Test"},
                        "accessMode": "hosted", "aiEnabled": true, "quotas": {}
                    });
                    if let Some(epoch) = *me_epoch_worker.lock().unwrap() {
                        me["textEpoch"] = serde_json::json!(epoch);
                    }
                    ("200 OK", me.to_string())
                };
                // A disconnected peer must not kill the test server.
                let _ = write!(
                    stream,
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
            }
        });
        let directory = std::path::Path::new("/tmp").join(format!("gloss-field-check-{}", uuid::Uuid::new_v4()));
        Self {
            origin,
            calls,
            empty,
            proofread_texts,
            proofread_bodies,
            me_epoch,
            fail_epoch,
            stopped,
            thread: Some(thread),
            directory,
        }
    }

    fn state(&self, platform: Arc<dyn Platform>) -> AppState {
        let mut state = AppState::new(crate::settings::SettingsStore::new(&self.directory));
        state.engine_ready.store(true, Ordering::Release);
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
fn manual_browser_notice_updates_the_real_panel_for_an_owned_pid_without_reading_text() {
    let api = MockApi::new();
    let source = FocusedApp { pid: 9137 };
    let state = api.state(Arc::new(TestPlatform::browser_owned(source.pid)));
    let generation = crate::check::next_generation(&state, Some(source));

    let notice = crate::check::manual_browser_notice(&state, generation, Some(source))
        .expect("an extension-owned browser gets a handoff notice");
    assert!(matches!(
        notice,
        PanelView::Notice { title, detail, action: None }
            if title == "The browser extension handles checks"
                && detail == "Use the gloss extension to check writing on this page."
    ));
    assert!(matches!(
        crate::check::view(&state),
        PanelView::Notice { ref title, ref detail, action: None }
            if title == "The browser extension handles checks"
                && detail == "Use the gloss extension to check writing on this page."
    ));
    assert_eq!(crate::state::lock(&state.panel).focus, Some(source), "dismissal keeps the source app");
    assert_eq!(api.calls.load(Ordering::SeqCst), 0, "a handoff notice makes no proofread request");
}

#[test]
fn manual_browser_notice_does_not_replace_a_newer_panel_generation() {
    let api = MockApi::new();
    let source = FocusedApp { pid: 9138 };
    let state = api.state(Arc::new(TestPlatform::browser_owned(source.pid)));
    let stale_generation = crate::check::next_generation(&state, Some(source));
    let current_generation = crate::check::next_generation(&state, Some(source));
    assert!(current_generation > stale_generation);
    crate::state::lock(&state.panel).view = PanelView::Checking { preview: "newer check".into() };

    assert!(crate::check::manual_browser_notice(&state, stale_generation, Some(source)).is_none());
    assert!(matches!(crate::check::view(&state), PanelView::Checking { preview } if preview == "newer check"));
    assert_eq!(api.calls.load(Ordering::SeqCst), 0);
}

#[test]
fn manual_browser_notice_leaves_unowned_focus_and_panel_untouched() {
    let api = MockApi::new();
    let source = FocusedApp { pid: 9139 };
    let state = api.state(Arc::new(TestPlatform::allowed()));
    let generation = crate::check::next_generation(&state, Some(source));

    assert!(crate::check::manual_browser_notice(&state, generation, Some(source)).is_none());
    assert!(matches!(crate::check::view(&state), PanelView::Idle));
    assert_eq!(crate::state::lock(&state.panel).focus, Some(source));
    assert_eq!(api.calls.load(Ordering::SeqCst), 0, "an unowned browser is not inspected or sent to the API");
}

#[test]
fn paragraph_for_ai_uses_only_the_caret_paragraph_and_utf16_offsets() {
    let text = "First paragraph.\n\nA 😀 second paragraph.\n\nThird.";
    let second_start = text.encode_utf16().take("First paragraph.\n\n".encode_utf16().count()).count();
    let (paragraph, range) = paragraph_at_caret(text, Some((second_start + 4, 0)));
    assert_eq!(paragraph, "A 😀 second paragraph.");
    assert_eq!(range.start, second_start);
    assert_eq!(range.end, second_start + paragraph.encode_utf16().count());
}

#[test]
fn the_proofread_stub_is_not_called_until_the_panel_opens_and_receives_only_its_paragraph() {
    let api = MockApi::new();
    let state = api.state(Arc::new(TestPlatform::allowed()));
    state.engine_ready.store(true, Ordering::Release);
    let raw = "A quiet first paragraph.\n\nShe go to school.";
    let caret = raw.encode_utf16().count();
    let normalized = text::normalize(raw);
    let (paragraph, _) = paragraph_at_caret(&normalized, Some((normalized_caret(raw, Some((caret, 0))), 0)));

    let automatic = crate::auto_check::request_ai_if_panel_opened(false, || {
        tauri::async_runtime::block_on(proofread_with_session(
            &state,
            paragraph,
            None,
            || true,
            "panel",
            0,
            0,
            true,
            5,
            paragraph,
        ))
    });
    assert!(automatic.is_none());
    assert_eq!(api.calls.load(Ordering::SeqCst), 0, "automatic local checking must not reach proofread");

    let opened = crate::auto_check::request_ai_if_panel_opened(true, || {
        tauri::async_runtime::block_on(proofread_with_session(
            &state,
            paragraph,
            None,
            || true,
            "panel",
            0,
            0,
            true,
            5,
            paragraph,
        ))
    });
    let opened = opened.unwrap();
    assert!(opened.is_ok(), "proofread request failed: {:?}", opened.err());
    assert_eq!(api.proofread_texts.lock().unwrap().as_slice(), &["She go to school."]);
}

#[test]
fn denied_writing_sends_zero_proofread_calls() {
    let api = MockApi::new();
    let state = api.state(Arc::new(TestPlatform::writing_denied()));
    let paragraph = "She go to school.";
    let result = tauri::async_runtime::block_on(proofread_with_session(
        &state,
        paragraph,
        None,
        || true,
        "panel",
        0,
        0,
        true,
        5,
        paragraph,
    ));
    let error = match result {
        Err(error) => error,
        Ok(_) => panic!("denied writing must not dispatch"),
    };
    match error {
        crate::api::ApiError::Server { ref code, .. } => assert_eq!(code, "writing_paused"),
        other => panic!("wrong denial error: {other:?}"),
    }
    assert!(!error.is_unauthorized(), "an ownership denial must not revoke the session");
    assert_eq!(api.calls.load(Ordering::SeqCst), 0, "denied writing must not reach proofread");
    assert!(api.proofread_texts.lock().unwrap().is_empty());
}

#[test]
fn extension_owned_source_sends_zero_proofread_calls_while_another_app_allows_writing() {
    let api = MockApi::new();
    let state = api.state(Arc::new(TestPlatform::allowed()));
    state.engine_ready.store(true, Ordering::Release);
    let result = tauri::async_runtime::block_on(proofread_with_session(
        &state,
        "She go home.",
        None,
        || false,
        "panel",
        0,
        0,
        true,
        0,
        "She go home.",
    ));
    assert!(matches!(result, Err(crate::api::ApiError::Server { code, .. }) if code == "writing_paused"));
    assert_eq!(api.calls.load(Ordering::SeqCst), 0);
}

fn last_body(api: &MockApi) -> serde_json::Value {
    api.proofread_bodies.lock().unwrap().last().cloned().expect("a proofread body")
}

#[test]
fn proofread_reports_known_epoch_and_fresh_only_for_deliberate_checks() {
    let _send_serial = crate::state::lock(&crate::check::AUTOMATIC_SEND_SERIAL);
    crate::check::reset_automatic_sends_for_tests();

    let api = MockApi::new();
    let state = api.state(Arc::new(TestPlatform::allowed()));
    state.engine_ready.store(true, Ordering::Release);
    // Ambient: known epoch zero, no fresh flag.
    let ambient = tauri::async_runtime::block_on(proofread_sentences_with_recovery(
        &state,
        "She go home.",
        &["She go home.".into()],
        || true,
        5,
        "She go home.",
    ));
    assert!(ambient.is_ok(), "ambient proofread failed: {:?}", ambient.err());
    assert_eq!(last_body(&api)["knownEpoch"], serde_json::json!(0));
    assert!(last_body(&api).get("fresh").is_none(), "ambient sends never claim fresh");
    // Deliberate: the panel scope goes out with fresh:true.
    let panel = tauri::async_runtime::block_on(proofread_with_session(
        &state,
        "She go home.",
        None,
        || true,
        "panel",
        0,
        0,
        true,
        5,
        "She go home.",
    ));
    assert!(panel.is_ok(), "panel proofread failed: {:?}", panel.err());
    assert_eq!(last_body(&api)["knownEpoch"], serde_json::json!(0));
    assert_eq!(last_body(&api)["fresh"], serde_json::json!(true));
}

#[test]
fn ambient_waits_for_authorization_at_a_positive_epoch_while_explicit_goes_out() {
    let _send_serial = crate::state::lock(&crate::check::AUTOMATIC_SEND_SERIAL);
    crate::check::reset_automatic_sends_for_tests();
    let api = MockApi::new();
    // The server reports epoch 3, so the first ambient attempt syncs it
    // through `/api/me` and binds the gate to this session. A conflict
    // notice for a session the gate is not bound to is ignored by design.
    *api.me_epoch.lock().unwrap() = Some(3);
    let state = api.state(Arc::new(TestPlatform::allowed()));
    state.engine_ready.store(true, Ordering::Release);
    let session = state.session().expect("stored session");
    // Ambient without authorization: held, zero HTTP attempts.
    let held = tauri::async_runtime::block_on(proofread_sentences_with_recovery(
        &state,
        "She go home.",
        &["She go home.".into()],
        || true,
        5,
        "She go home.",
    ));
    assert!(matches!(held, Err(crate::api::ApiError::Server { code, .. }) if code == "writing_paused"));
    assert_eq!(api.calls.load(Ordering::SeqCst), 0, "a held ambient send makes no attempt");
    // An unrelated sentence is not authorized by the forgotten one.
    crate::text_epoch::authorize_occurrences(&state, &session, 5, &[("We was there.".into(), 0)]);
    let still_held = tauri::async_runtime::block_on(proofread_sentences_with_recovery(
        &state,
        "She go home.",
        &["She go home.".into()],
        || true,
        5,
        "She go home.",
    ));
    assert!(matches!(still_held, Err(crate::api::ApiError::Server { .. })));
    assert_eq!(api.calls.load(Ordering::SeqCst), 0);
    // The deliberate check authorizes its exact scope and reports it.
    let explicit = tauri::async_runtime::block_on(proofread_with_session(
        &state,
        "She go home.",
        None,
        || true,
        "panel",
        0,
        0,
        true,
        5,
        "She go home.",
    ));
    assert!(explicit.is_ok(), "explicit proofread failed: {:?}", explicit.err());
    assert_eq!(last_body(&api)["knownEpoch"], serde_json::json!(3));
    assert_eq!(last_body(&api)["fresh"], serde_json::json!(true));
}

#[test]
fn unknown_epoch_holds_ambient_until_fresh_reconciliation() {
    let _send_serial = crate::state::lock(&crate::check::AUTOMATIC_SEND_SERIAL);
    crate::check::reset_automatic_sends_for_tests();
    let api = MockApi::new();
    *api.me_epoch.lock().unwrap() = Some(4);
    let state = api.state(Arc::new(TestPlatform::allowed()));
    state.engine_ready.store(true, Ordering::Release);
    let session = state.session().expect("stored session");
    // The first ambient attempt reconciles through `/api/me`, learns 4 and
    // holds: no authorization yet, zero proofread attempts.
    let held = tauri::async_runtime::block_on(proofread_sentences_with_recovery(
        &state,
        "She go home.",
        &["She go home.".into()],
        || true,
        5,
        "She go home.",
    ));
    assert!(matches!(held, Err(crate::api::ApiError::Server { .. })));
    assert_eq!(api.calls.load(Ordering::SeqCst), 0);
    assert_eq!(crate::text_epoch::known_epoch(&state, &session), 4);
    // A local forget returns to unknown: the pause survives, explicit checks
    // still go out (reconciling again), ambient waits for authorization.
    crate::text_epoch::reset_unknown(&state, &state.origin());
    let held_again = tauri::async_runtime::block_on(proofread_sentences_with_recovery(
        &state,
        "She go home.",
        &["She go home.".into()],
        || true,
        5,
        "She go home.",
    ));
    assert!(matches!(held_again, Err(crate::api::ApiError::Server { .. })));
    assert_eq!(api.calls.load(Ordering::SeqCst), 0);
    let explicit = tauri::async_runtime::block_on(proofread_with_session(
        &state,
        "She go home.",
        None,
        || true,
        "panel",
        0,
        0,
        true,
        7,
        "She go home.",
    ));
    assert!(explicit.is_ok(), "explicit proofread failed: {:?}", explicit.err());
    assert_eq!(last_body(&api)["knownEpoch"], serde_json::json!(4));
    // A verified edit authorizes occurrence 0 for its field: ambient resumes
    // for exactly that occurrence.
    crate::text_epoch::authorize_occurrences(&state, &session, 5, &[("She go home.".into(), 0)]);
    let resumed = tauri::async_runtime::block_on(proofread_sentences_with_recovery(
        &state,
        "She go home.",
        &["She go home.".into()],
        || true,
        5,
        "She go home.",
    ));
    assert!(resumed.is_ok(), "authorized ambient failed: {:?}", resumed.err());
    assert_eq!(api.calls.load(Ordering::SeqCst), 2);
}

#[test]
fn conflict_advances_the_epoch_and_never_retries_the_interrupted_request() {
    let _send_serial = crate::state::lock(&crate::check::AUTOMATIC_SEND_SERIAL);
    crate::check::reset_automatic_sends_for_tests();

    let api = MockApi::new();
    api.fail_epoch.store(7, Ordering::SeqCst);
    let state = api.state(Arc::new(TestPlatform::allowed()));
    state.engine_ready.store(true, Ordering::Release);
    let conflicted = tauri::async_runtime::block_on(proofread_sentences_with_recovery(
        &state,
        "She go home.",
        &["She go home.".into()],
        || true,
        5,
        "She go home.",
    ));
    assert!(matches!(conflicted, Err(crate::api::ApiError::TextsForgotten { epoch: 7 })));
    assert_eq!(api.calls.load(Ordering::SeqCst), 1, "the interrupted request goes out once");
    let session = state.session().expect("stored session");
    assert_eq!(crate::text_epoch::known_epoch(&state, &session), 7, "the 409 teaches the new epoch");
    // The next ambient send waits for a fresh qualifying action: no retry.
    let held = tauri::async_runtime::block_on(proofread_sentences_with_recovery(
        &state,
        "She go home.",
        &["She go home.".into()],
        || true,
        5,
        "She go home.",
    ));
    assert!(matches!(held, Err(crate::api::ApiError::Server { .. })));
    assert_eq!(api.calls.load(Ordering::SeqCst), 1, "no automatic retry after a 409");
}

#[test]
fn stale_session_mid_flight_is_dropped_instead_of_shown() {
    let _send_serial = crate::state::lock(&crate::check::AUTOMATIC_SEND_SERIAL);
    crate::check::reset_automatic_sends_for_tests();

    let api = MockApi::new();
    let state = api.state(Arc::new(TestPlatform::allowed()));
    state.engine_ready.store(true, Ordering::Release);
    let result = std::thread::scope(|scope| {
        scope.spawn(|| {
            // The mock counts the proofread before its 25ms answer sleep,
            // so swapping on the count always lands mid-flight.
            for _ in 0..10_000 {
                if api.calls.load(Ordering::SeqCst) >= 1 {
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(1));
            }
            // The session is replaced while the request is in flight.
            state.credentials.save(
                &state.origin(),
                &crate::credentials::StoredSession {
                    token: "B".repeat(43),
                    cookie_name: "glossy_session".into(),
                    owned: true,
                },
            );
        });
        tauri::async_runtime::block_on(proofread_sentences_with_recovery(
            &state,
            "She go home.",
            &["She go home.".into()],
            || true,
            5,
            "She go home.",
        ))
    });
    assert!(
        matches!(&result, Err(crate::api::ApiError::Server { code, .. }) if code == "writing_paused"),
        "a stale reply is dropped, got {result:?}"
    );
}

#[test]
fn caret_offsets_survive_nfc_normalization_before_the_changed_paragraph() {
    let raw = "Cafe\u{301} notes.\n\nSecond paragraph.";
    let raw_caret = raw.encode_utf16().take("Cafe\u{301} notes.\n\nSec".encode_utf16().count()).count();
    let normalized = text::normalize(raw);
    let caret = normalized_caret(raw, Some((raw_caret, 0)));
    let (paragraph, range) = paragraph_at_caret(&normalized, Some((caret, 0)));
    assert_eq!(paragraph, "Second paragraph.");
    assert_eq!(range.start, normalized.encode_utf16().take("Café notes.\n\n".encode_utf16().count()).count());
}

#[test]
fn model_suggestion_ranges_are_rebased_from_just_the_opened_paragraph() {
    let mut suggestion = super::tests::suggestion("ai-1", 0, 5, "Thiss", "This");
    suggestion.source = "ai".into();
    let rebased = rebase_suggestions(vec![suggestion], "Thiss paragraph", 12);
    assert_eq!((rebased[0].start, rebased[0].end), (12, 17));
    let invalid = super::tests::suggestion("ai-2", 14, 18, "bad!", "good");
    assert!(rebase_suggestions(vec![invalid], "short text", 12).is_empty());
}

fn read_http_response<R: Read>(mut reader: R) -> std::io::Result<String> {
    let mut response = Vec::new();
    let mut byte = [0u8; 1];
    while !response.ends_with(b"\r\n\r\n") {
        reader.read_exact(&mut byte)?;
        response.push(byte[0]);
    }
    let headers = String::from_utf8_lossy(&response[..response.len() - 4]);
    let length = headers
        .lines()
        .find_map(|line| {
            let (name, value) = line.split_once(':')?;
            name.eq_ignore_ascii_case("content-length").then(|| value.trim().parse::<usize>().ok()).flatten()
        })
        .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidData, "response has no Content-Length"))?;
    let mut body = vec![0u8; length];
    reader.read_exact(&mut body)?;
    response.extend_from_slice(&body);
    String::from_utf8(response)
        .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidData, "response is not UTF-8"))
}

fn raw_get(addr: &str, path: &str) -> String {
    let mut stream = std::net::TcpStream::connect(addr).unwrap();
    // macOS answers EINVAL here when the peer has already closed; the reads
    // below then return what was sent (or the end of the stream), so the
    // timeout is only a safety net and its failure is not a test failure.
    let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(5)));
    write!(stream, "GET {path} HTTP/1.0\r\nHost: test\r\nConnection: close\r\n\r\n").unwrap();
    read_http_response(std::io::BufReader::new(stream))
        .unwrap_or_else(|error| panic!("GET {path} returned an incomplete response: {error}"))
}

#[test]
fn empty_connection_is_acknowledged_and_later_requests_still_work() {
    fn wait_for(value: &AtomicUsize, want: usize, what: &str) {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while value.load(Ordering::SeqCst) < want {
            assert!(std::time::Instant::now() < deadline, "timed out waiting for {what}");
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
    }
    let api = MockApi::new();
    let addr = api.origin.trim_start_matches("http://").to_owned();
    // Simulate a cancelled parallel connection: open and close, zero bytes.
    drop(std::net::TcpStream::connect(&addr).unwrap());
    wait_for(&api.empty, 1, "empty connection ack");
    assert_eq!(api.calls.load(Ordering::SeqCst), 0, "empty connection must not count");
    assert!(api.proofread_texts.lock().unwrap().is_empty());

    let response = raw_get(&addr, "/api/me");
    assert!(response.contains("200 OK"), "GET /api/me failed: {response}");
    assert!(response.contains("hosted"), "unexpected /api/me body: {response}");
    assert_eq!(api.calls.load(Ordering::SeqCst), 0);
    assert_eq!(api.empty.load(Ordering::SeqCst), 1);
    drop(api);
}

#[test]
fn parallel_mock_servers_shut_down_cleanly_after_empty_connections() {
    let handles: Vec<_> = (0..2)
        .map(|_| {
            std::thread::spawn(|| {
                let api = MockApi::new();
                let addr = api.origin.trim_start_matches("http://").to_owned();
                drop(std::net::TcpStream::connect(&addr).unwrap());
                let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
                while api.empty.load(Ordering::SeqCst) < 1 {
                    assert!(std::time::Instant::now() < deadline, "timed out waiting for empty ack");
                    std::thread::sleep(std::time::Duration::from_millis(5));
                }
                drop(api);
            })
        })
        .collect();
    for handle in handles {
        handle.join().unwrap();
    }
}

#[test]
fn timeout_setup_error_closes_the_connection_and_later_requests_work() {
    fn wait_for(value: &AtomicUsize, want: usize, what: &str) {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while value.load(Ordering::SeqCst) < want {
            assert!(std::time::Instant::now() < deadline, "timed out waiting for {what}");
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
    }
    // The first accepted connection gets a deterministic EINVAL from the
    // timeout setup; every later connection uses the real setup.
    let attempts = Arc::new(AtomicUsize::new(0));
    let injected = attempts.clone();
    let api = MockApi::new_with_timeout_setup(move |stream, timeout| {
        if injected.fetch_add(1, Ordering::SeqCst) == 0 {
            return Err(std::io::Error::from_raw_os_error(22));
        }
        stream.set_read_timeout(Some(timeout))
    });
    let addr = api.origin.trim_start_matches("http://").to_owned();
    // Hold the first connection until the mock has attempted its setup.
    let first = std::net::TcpStream::connect(&addr).unwrap();
    wait_for(&attempts, 1, "injected timeout setup attempt");
    drop(first);

    let response = raw_get(&addr, "/api/me");
    assert!(response.contains("200 OK"), "GET /api/me failed: {response}");
    assert!(response.contains("hosted"), "unexpected /api/me body: {response}");
    assert_eq!(api.calls.load(Ordering::SeqCst), 0);
    assert_eq!(
        api.empty.load(Ordering::SeqCst),
        0,
        "a connection dropped by a failed timeout setup must not be counted as empty"
    );
    drop(api);
}

#[test]
fn http_response_reader_stops_at_content_length_and_rejects_truncated_bodies() {
    struct ResponseThenReset {
        bytes: Vec<u8>,
        offset: usize,
    }

    impl Read for ResponseThenReset {
        fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
            if self.offset == self.bytes.len() {
                return Err(std::io::Error::from_raw_os_error(54));
            }
            let n = (self.bytes.len() - self.offset).min(buffer.len());
            buffer[..n].copy_from_slice(&self.bytes[self.offset..self.offset + n]);
            self.offset += n;
            Ok(n)
        }
    }

    let body = "{\"accessMode\":\"hosted\"}";
    let complete = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let mut complete_then_reset = ResponseThenReset { bytes: complete.into_bytes(), offset: 0 };
    let response = read_http_response(&mut complete_then_reset)
        .expect("a complete response followed by a reset must still be accepted");
    assert!(response.contains("hosted"), "unexpected body: {response}");

    let truncated = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{}", body.len(), &body[..body.len() - 4]);
    let mut truncated_then_reset = ResponseThenReset { bytes: truncated.into_bytes(), offset: 0 };
    assert!(read_http_response(&mut truncated_then_reset).is_err(), "a truncated body must not be accepted");

    let mut empty = ResponseThenReset { bytes: Vec::new(), offset: 0 };
    assert!(read_http_response(&mut empty).is_err(), "an empty response must not be accepted");
}
