//! Wires the watcher to macOS. One reader thread makes every Accessibility
//! call; it is woken by events, never by polling the field.
//!
//! The main thread only hands events on: Accessibility notifications of the
//! frontmost app, another app coming to the front, and scroll wheel steps.
//! The reader reads the focused field, probes each app once per version
//! (level A, B or C), runs the local check after a typing pause and measures
//! and draws the underlines. With nothing to underline it waits without a
//! timer, so gloss stays idle at rest.

use std::cell::RefCell;
use std::collections::HashSet;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use tauri::{AppHandle, Emitter, Manager};

use crate::api::{Suggestion, SuggestionCategory};
#[cfg(test)]
use crate::logging::guarded;
use crate::logging::{HideContext, guarded_step};
use crate::platform::observer::{self, Notice, NoticeElement};
use crate::platform::text_geometry::{self as geometry, AppIdentity, Focus};
use crate::platform::{self, TextField, events, overlay};
use crate::state::{AppState, lock};
use crate::windows;

use super::accept;
use super::after_edit::{self, Dismissals};
#[cfg(test)]
use super::ai_schedule::{self, ModelSchedule};
use super::cardview::{CardView, SentenceGroup};
#[cfg(test)]
use super::cardview::{group_dismissal_indices, group_tab, group_tab_counts, sentence_groups};
#[cfg(not(test))]
use super::check_projection::ModelFence as ModelSchedule;
use super::check_projection::{CheckProjection, CheckRow, ResolvedRow};
use super::compact_policy::{self, ActivationKind, CompactHideReason, CompactSnapshot, NoticeKind};
use super::follow::{Follow, Glance, Step};
use super::hover::{Effect as HoverEffect, Hover};
use super::lines::{LineAction, Lines};
use super::positions::PositionMap;
use super::probe::{self, AppKey, Asked, Level, LevelStore, Reading, Verdict};
use super::underlines::{self, Fix, FrameKey, Layout, Rect, Tone};
use super::write_back::Refusal;
use super::{Action, MAX_CHARS, Watcher};

/// What wakes the reader thread.
enum Event {
    /// Some app became frontmost.
    Activated,
    /// An Accessibility notification from the observed process.
    Notice(i32, Notice, Option<NoticeElement>),
    /// A scroll wheel or trackpad step anywhere.
    Scrolled,
    /// The shared pipeline projected this checked field.
    CheckProjection {
        token: u64,
        generation: u64,
        sequence: u64,
        text: String,
        local_suggestions: Vec<Suggestion>,
        suggestions: Vec<Suggestion>,
        projection: Box<CheckProjection>,
    },
    ForgetDismissals,
    CheckReset {
        generation: u64,
    },
    /// `release`: the person pressed "Check with AI", so a large text that
    /// waited for them goes too.
    RetryCheck {
        release: bool,
    },
    /// The settings webview reported on the check that runs there.
    LocalCheckReported(LocalCheckReport),
    #[cfg(test)]
    Answer {
        token: u64,
        text: String,
        suggestions: Vec<Suggestion>,
    },
    #[cfg(test)]
    ModelAnswer {
        token: u64,
        /// Cache generation captured before the request left.
        generation: u64,
        provider_status: ProviderStatus,
    },
    /// A proofread route learned or enforced the shared provider pause.
    ProviderPauseChanged {
        fallback_configured: Option<bool>,
    },
    /// The pointer moved (AppKit screen points, origin bottom-left).
    MouseMoved {
        x: f64,
        y: f64,
    },
    CardPointerMoved {
        x: f64,
        y: f64,
    },
    /// Position-only press signals (no key text): a mouse down or a key
    /// down while a field is retained. The front pid and the capture moment
    /// are taken at the callback moment: a queued event must not be
    /// re-gated against a front that moved on meanwhile, and a queued older
    /// event must never erase a newer press.
    SourcePressed {
        pid: Option<i32>,
        at: Instant,
        /// A mouse press, not a key: it can open a panel that moves the field.
        pointer: bool,
    },
    /// The main thread answered a draw request: `shown` is false when the
    /// native gate refused it and the window stayed off screen. Fenced by
    /// the request's revision and field token, so a stale answer never
    /// revives lines the reader already took down.
    OverlayDrawn {
        token: u64,
        revision: u64,
        shown: bool,
    },
    /// The panel asked to dismiss (parent wires the native hide).
    PanelDismiss,
    /// The extension claimed or released one browser pid. Handled even on
    /// a denied surface: an affected pid resets drawn state before any
    /// further read, a released one resumes with a refresh.
    BrowserOwnershipChanged {
        pid: i32,
    },
    /// The login screen locked or unlocked, or a system security prompt
    /// appeared. Locked clears everything drawn and every pending check.
    SecurityTransition {
        locked: bool,
    },
    /// A card intent arrived from a Tauri command.
    CardIntent(CardIntent),
    #[cfg(debug_assertions)]
    Simulate(String),
    Stop,
}

#[cfg(test)]
enum ProviderStatus {
    Unchanged,
    Paused { until_ms: u64, deadline: Instant, fallback_configured: Option<bool> },
    Resumed,
}

impl Event {
    fn trigger(&self) -> &'static str {
        match self {
            Self::Activated => "app-activated",
            Self::Notice(_, notice, _) => notice.notification_name(),
            Self::Scrolled => "scroll-wheel",
            Self::CheckProjection { .. } => "check-projection",
            Self::ForgetDismissals => "forget-dismissals",
            Self::CheckReset { .. } => "check-reset",
            Self::RetryCheck { .. } => "check-retry",
            Self::LocalCheckReported(_) => "local-check-report",
            #[cfg(test)]
            Self::Answer { .. } => "local-check-answer",
            #[cfg(test)]
            Self::ModelAnswer { .. } => "model-answer",
            Self::ProviderPauseChanged { .. } => "provider-pause-changed",
            Self::MouseMoved { .. } | Self::CardPointerMoved { .. } => "pointer-moved",
            Self::SourcePressed { .. } => "source-pressed",
            Self::OverlayDrawn { .. } => "overlay-drawn",
            Self::PanelDismiss => "panel-dismiss",
            Self::BrowserOwnershipChanged { .. } => "browser-ownership-changed",
            Self::SecurityTransition { locked: true } => "screen-locked",
            Self::SecurityTransition { locked: false } => "screen-unlocked",
            Self::CardIntent(_) => "card-intent",
            #[cfg(debug_assertions)]
            Self::Simulate(_) => "simulate",
            Self::Stop => "stop",
        }
    }

    /// Whether handling this event may observe or read the frontmost surface.
    /// Pointer motion and scrolling read nothing themselves: the pointer only
    /// hit-tests an already drawn layout, and a scroll only moves lines that
    /// were already gated. Anything they show (badge, card, underlines) is
    /// gated where it is drawn, so an idle pointer never asks the gate.
    fn needs_privacy_check(&self) -> bool {
        !matches!(
            self,
            Event::MouseMoved { .. }
                | Event::CardPointerMoved { .. }
                | Event::Scrolled
                | Event::PanelDismiss
                | Event::BrowserOwnershipChanged { .. }
        )
    }
}

static SENDER: Mutex<Option<Sender<Event>>> = Mutex::new(None);

/// A real `log::Log` sink for the four log assertions. The lib tests already
/// install one process-global logger (`api.rs`), so these tests run their
/// body in a child invocation of the same test binary that selects only the
/// one test: the child can install this sink safely, and parallel tests in
/// the parent process never see it.
#[cfg(test)]
mod log_capture {
    use std::sync::{Mutex, Once};

    static LINES: Mutex<Vec<String>> = Mutex::new(Vec::new());
    static INSTALL: Once = Once::new();

    struct Capture;

    impl log::Log for Capture {
        fn enabled(&self, _metadata: &log::Metadata<'_>) -> bool {
            true
        }

        fn log(&self, record: &log::Record<'_>) {
            LINES.lock().unwrap().push(record.args().to_string());
        }

        fn flush(&self) {}
    }

    static CAPTURE: Capture = Capture;

    /// Installs the sink in the isolated child process.
    pub(super) fn install() {
        INSTALL.call_once(|| {
            log::set_logger(&CAPTURE).expect("isolated test logger");
            log::set_max_level(log::LevelFilter::Info);
        });
    }

    pub(super) fn clear() {
        LINES.lock().unwrap().clear();
    }

    /// Records delivered to this sink whose text starts with `prefix`.
    pub(super) fn matching(prefix: &str) -> Vec<String> {
        LINES.lock().unwrap().iter().filter(|line| line.starts_with(prefix)).cloned().collect()
    }
}

/// Set in the child invocation so the same test name runs the body there.
#[cfg(test)]
const LOG_CAPTURE_CHILD: &str = "GLOSS_LOG_CAPTURE_CHILD";

/// Runs `test` in a fresh invocation of this test binary and returns `false`
/// in the parent. In the child it installs the capture sink and returns
/// `true`. The isolation gives each test its own process-global logger
/// without racing the logger another test owns. `debug_rows` is applied to
/// the child's environment only, so parallel tests never share it (an unset
/// value is removed explicitly rather than inherited).
#[cfg(test)]
fn enter_log_capture_with(test: &str, debug_rows: Option<&str>) -> bool {
    if std::env::var_os(LOG_CAPTURE_CHILD).is_some() {
        log_capture::install();
        return true;
    }
    let exe = std::env::current_exe().expect("test executable path");
    let mut command = std::process::Command::new(exe);
    command.args(["--exact", "--nocapture", "--test-threads=1", test]).env(LOG_CAPTURE_CHILD, "1");
    match debug_rows {
        Some(value) => command.env("GLOSS_DEBUG_ROWS", value),
        None => command.env_remove("GLOSS_DEBUG_ROWS"),
    };
    let output = command.output().expect("start isolated log-capture test");
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        output.status.success() && stdout.contains("running 1 test"),
        "isolated log-capture run of {test} failed\nstdout:\n{}\nstderr:\n{}",
        stdout,
        String::from_utf8_lossy(&output.stderr)
    );
    false
}

#[cfg(test)]
fn enter_log_capture(test: &str) -> bool {
    enter_log_capture_with(test, None)
}

/// Whether the compact window is currently open. The reader mirror lives in
/// `Reader::compact_open`; this atomic lets `check::on_blur` return early
/// while the compact is active (a stale panel session must not dismiss it).
static COMPACT_OPEN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// How long a captured badge press stays valid: the async `badge_click`
/// command must arrive inside this window, otherwise the press is treated
/// as aborted (drag, click elsewhere) and the next own activation clears.
const BADGE_PRESS_WINDOW: Duration = Duration::from_millis(1000);

/// True while the compact window is open; the panel blur path returns
/// early then and the source/activation policy owns the closure.
pub fn compact_is_open() -> bool {
    COMPACT_OPEN.load(std::sync::atomic::Ordering::SeqCst)
}

/// Fast handoff for the transport lane (`check.rs` calls this after the
/// ownership registry changed for `pid`). Only wakes the reader loop; the
/// registry itself is updated by the transport. No-op without a reader.
pub(crate) fn browser_ownership_changed(pid: i32) {
    send(Event::BrowserOwnershipChanged { pid });
}
static WATCHER: Mutex<Option<Watcher>> = Mutex::new(None);
/// Keeps the field's element so the panel can apply its fixes later.
static LAST_FIELD: Mutex<Option<TextField>> = Mutex::new(None);
/// The visible part of the field, where the badge goes.
static BADGE_FRAME: Mutex<Option<(f64, f64, f64, f64)>> = Mutex::new(None);
/// What surrounds the badge's field, recorded with the badge frame it was
/// measured for: a stale record never places a badge for another field.
type BadgeAround = ((f64, f64, f64, f64), BadgeSurroundings);
static BADGE_AROUND: Mutex<Option<BadgeAround>> = Mutex::new(None);
/// The app the reader watches: its name as the menu shows it and the key
/// its dragged badge place is saved under.
static FRONT_PLACE: Mutex<Option<(String, String)>> = Mutex::new(None);
/// True while the learner drags the badge: the press protection holds for
/// the whole drag and the hover card stays closed.
static BADGE_DRAGGING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// A completed drag or open suggestions session is waiting for a confirmed
/// click back into its source app.
static BADGE_RETURN_ARMED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// A confirmed source click after a badge interaction can produce transient
/// empty focus reads. The time limit prevents retaining an abandoned field.
static BADGE_FOCUS_RETURN_UNTIL: Mutex<Option<Instant>> = Mutex::new(None);

/// Whether a native draw answer still describes the overlay: it answers the
/// newest draw request, and the field that request drew is still the one
/// in focus.
fn draw_report_current(latest: u64, reported: u64, field_now: Option<u64>, reported_field: u64) -> bool {
    latest == reported && field_now == Some(reported_field)
}
/// Probe results, per app and version, for this run of gloss.
static LEVELS: LazyLock<Mutex<LevelStore>> = LazyLock::new(|| Mutex::new(LevelStore::default()));
/// Field tokens whose parameterized attribute names have been logged after a
/// level-B probe. The names-only diagnostic is useful once per field, not on
/// every subsequent reader wake.
static PARAMETERIZED_ATTRIBUTE_FIELDS: LazyLock<Mutex<HashSet<u64>>> = LazyLock::new(|| Mutex::new(HashSet::new()));
/// When changed sentences last went to the model, per field; fed on every
/// keystroke, read after each local check answered.
static MODEL: LazyLock<Mutex<ModelSchedule>> = LazyLock::new(|| Mutex::new(ModelSchedule::default()));
thread_local! {
    // Main thread only: the AppKit subscriptions of the running reader.
    static SUBSCRIPTIONS: RefCell<Option<events::Subscriptions>> = const { RefCell::new(None) };
}

/// A card-window intent from the webview (via a Tauri command).
#[derive(Debug, Clone)]
enum CardIntent {
    HoverEnter,
    HoverLeave,
    Escape,
    Accept {
        token: u64,
        replacement: Option<String>,
    },
    Dismiss {
        token: u64,
    },
    FixAll {
        field_token: u64,
        ids: Vec<String>,
    },
    /// Take back the last Accept or Dismiss made from the card or the
    /// compact window (the quiet "Undo" link).
    Undo,
    /// The badge was clicked: the window opens on the first suggestion.
    SeeMore,
    /// See more on a card: the whole list, with the same suggestion open.
    SeeInList {
        token: u64,
    },
    /// The learner asked for the corrected sentence on the clipboard after
    /// a refused write ("Copy fix").
    CopyFix {
        token: u64,
    },
    /// The compact window shows another sentence: move the highlight there.
    Preview {
        token: u64,
    },
}

/// What the Undo link takes back: the field text around an accepted fix, or
/// the suggestions of a dismissed sentence (never re-created, restored as
/// they were).
#[derive(Debug, Clone)]
enum Decision {
    Accepted { token: u64, before: String, after: String },
    Dismissed { token: u64, text: String, suggestions: Vec<Suggestion> },
}

/// Payload of the `card-result` event: what the decision (`accept`,
/// `dismiss`, `undo`) really did. The windows show Fixed / Dismissed only
/// for `ok: true`.
fn card_result_json(kind: &str, ok: bool) -> serde_json::Value {
    serde_json::json!({ "kind": kind, "ok": ok })
}

/// Pure decision: which suggestion fixes belong to the card for `token`
/// (a fix index into the current marks/suggestions), and the word rect.
fn card_target(layout: &Layout, suggestions: &[Suggestion], token: u64) -> Option<(usize, Rect)> {
    let line = layout.lines.iter().find(|line| line.fix as u64 == token)?;
    let index = line.fix;
    if index < suggestions.len() { Some((index, line.word)) } else { None }
}

/// The zone the compact window must not cover: the caret's visual line,
/// across the whole visible field. None for an empty or missing answer.
#[expect(clippy::neg_cmp_op_on_partial_ord, reason = "NaN must stay excluded exactly as before")]
fn caret_zone(line: Rect, visible: Option<Rect>) -> Option<Rect> {
    if !(line.height > 0.0) {
        return None;
    }
    Some(match visible {
        Some(field) => Rect { x: field.x, width: field.width, ..line },
        None => line,
    })
}

/// One suggestion as the shared card renderer reads it; with its sentence
/// the renderer draws the "Correct the sentence" layout (label, the marked
/// sentence as the accept button, Dismiss, See more).
#[cfg(test)]
fn suggestion_json(
    suggestions: &[Suggestion],
    suggestion: &Suggestion,
    group: Option<&SentenceGroup>,
    checking: bool,
) -> serde_json::Value {
    let mut model = serde_json::json!({
        "id": suggestion.id,
        "original": suggestion.original,
        "replacement": suggestion.replacement,
        "reason": suggestion.reason,
        "source": suggestion.source,
        "category": format!("{:?}", suggestion.category).to_lowercase(),
        "meaningChange": suggestion.meaning_change,
        // True while the model answer for this sentence is still on its way;
        // the row shows a quiet Checking state instead of a partial fix.
        "checking": checking,
        "includesModelRewrite": false,
    });
    if let Some(group) = group {
        let rewrite = super::cardview::group_is_rewrite(suggestions, group);
        // A sentence with a model answer is ready even while other sentences
        // in the same field are still being checked.
        model["checking"] =
            serde_json::Value::Bool(super::cardview::sentence_checking(checking, group_tab(suggestions, group)));
        let meaning = super::cardview::group_meaning_change(suggestions, group);
        model["includesModelRewrite"] = serde_json::Value::Bool(rewrite);
        // A mixed grammar+style sentence flags the whole row once.
        model["meaningChange"] = serde_json::Value::Bool(suggestion.meaning_change || meaning);
        model["sentenceGroup"] = serde_json::json!({ "start": group.start, "end": group.end, "fixes": group.fixes });
        model["sentenceParts"] = group
            .parts
            .iter()
            .map(|part| serde_json::json!({ "kind": part.kind.as_str(), "text": part.text }))
            .collect();
        model["sentenceCorrected"] = serde_json::Value::String(group.corrected.clone());
    }
    model
}

/// JSON view model the card webview renders (`card-view` event).
/// `checking` is true while the model answer for this sentence is still on
/// its way; the card shows a quiet Checking state over the local fix.
#[cfg(test)]
fn card_json(
    suggestions: &[Suggestion],
    suggestion: &Suggestion,
    token: u64,
    group: Option<&SentenceGroup>,
    checking: bool,
) -> String {
    card_json_with_pause(suggestions, suggestion, token, group, checking, None, None)
}

#[cfg(test)]
fn card_json_with_pause(
    suggestions: &[Suggestion],
    suggestion: &Suggestion,
    token: u64,
    group: Option<&SentenceGroup>,
    checking: bool,
    provider_pause_until_ms: Option<u64>,
    provider_pause_fallback_configured: Option<bool>,
) -> String {
    serde_json::json!({
        "token": token,
        "suggestion": suggestion_json(suggestions, suggestion, group, checking),
        "providerPauseUntil": provider_pause_until_ms,
        "providerPauseFallbackConfigured": provider_pause_fallback_configured,
        "problem": crate::problem::json(),
    })
    .to_string()
}

/// JSON view model the compact window renders (`compact-view` event): one
/// item per actionable sentence, as Grammarly's compact window steps
/// through sentences, and one row per actionable sentence for the full list
/// behind Show more. A mixed on-device/model sentence is an AI row; the
/// Checks and AI counts therefore add up to `total`. Each item and row
/// keeps the group's sentence layout and corrected text, so accepting or
/// dismissing a visible row acts on the same sentence suggestion the compact
/// window shows. `token` is the group's first fix index, which the card
/// intents use. `failed` marks the suggestion whose write the app refused,
/// for the Copy fix notice; `writeRefusal` carries why any refused write
/// did not happen (see `refusal_reason`), and Copy fix is offered only
/// for the `app-refused` case.
#[cfg(test)]
fn compact_json(
    suggestions: &[Suggestion],
    groups: &[SentenceGroup],
    index: usize,
    token: u64,
    failed: Option<&str>,
    model_pending: bool,
) -> String {
    compact_json_with_pause(suggestions, groups, index, token, failed, model_pending, None, None)
}

#[cfg(test)]
#[expect(clippy::too_many_arguments, reason = "test-facing constructor keeps its call shape")]
fn compact_json_with_pause(
    suggestions: &[Suggestion],
    groups: &[SentenceGroup],
    index: usize,
    token: u64,
    failed: Option<&str>,
    model_pending: bool,
    provider_pause_until_ms: Option<u64>,
    provider_pause_fallback_configured: Option<bool>,
) -> String {
    let items: Vec<serde_json::Value> = groups
        .iter()
        .filter_map(|group| {
            let first = *group.fixes.first()?;
            let mut item = suggestion_json(suggestions, &suggestions[first], Some(group), model_pending);
            item["id"] = serde_json::Value::String(format!("sentence-{}", group.start));
            item["token"] = serde_json::json!(first);
            Some(item)
        })
        .collect();
    let rows: Vec<serde_json::Value> = groups
        .iter()
        .filter_map(|group| {
            let first = *group.fixes.first()?;
            let mut row = suggestion_json(suggestions, &suggestions[first], Some(group), model_pending);
            row["id"] = serde_json::Value::String(format!("sentence-{}", group.start));
            row["token"] = serde_json::json!(first);
            row["tab"] = serde_json::Value::String(group_tab(suggestions, group).to_owned());
            Some(row)
        })
        .collect();
    let (checks, ai) = group_tab_counts(suggestions, groups);
    let index = index.min(items.len().saturating_sub(1));
    let mut model = serde_json::json!({
        "token": token,
        "items": items,
        "rows": rows,
        "index": index,
        "total": items.len(),
        "counts": { "checks": checks, "ai": ai, "learning": 0 },
        "providerPauseUntil": provider_pause_until_ms,
        "providerPauseFallbackConfigured": provider_pause_fallback_configured,
        "problem": crate::problem::json(),
    });
    if let Some(failed) = failed {
        model["failed"] = serde_json::Value::String(failed.to_owned());
    }
    model.to_string()
}

/// The reason a refused write did not happen, in the words the window
/// shows. `changed`: the sentence itself moved since the check.
/// `no-source`: the field could not be read again. `unverified`: the
/// result could not be verified (a part of a multi-span write may already
/// be in). `app-refused`: the app took neither write route and the field
/// still read back unchanged, the only case that offers Copy fix.
fn refusal_reason(refusal: Refusal) -> &'static str {
    match refusal {
        Refusal::SentenceChanged => "changed",
        Refusal::FieldGone => "no-source",
        Refusal::Ambiguous | Refusal::Unverified => "unverified",
        Refusal::AppRefused => "app-refused",
    }
}

/// The window model with the refused write's reason attached. A model that
/// cannot be parsed goes out unchanged, as with `open_on_row`.
#[cfg(test)]
fn with_write_refusal(view: String, reason: Option<&str>) -> String {
    let Some(reason) = reason else { return view };
    let Ok(mut model) = serde_json::from_str::<serde_json::Value>(&view) else { return view };
    model["writeRefusal"] = serde_json::Value::String(reason.to_owned());
    model.to_string()
}

/// The window model with the row the person asked to see (`open`). It goes out
/// once, with the opening, so a later update never moves the reader.
fn open_on_row(view: String, row: Option<usize>) -> String {
    let Some(row) = row else { return view };
    let Ok(mut model) = serde_json::from_str::<serde_json::Value>(&view) else { return view };
    let id = model["items"][row]["id"].clone();
    if !id.is_string() {
        return view;
    }
    model["open"] = id;
    model.to_string()
}

/// The watcher, shared by the reader and the commands.
fn with_watcher<T>(change: impl FnOnce(&mut Watcher) -> T) -> T {
    let mut slot = lock(&WATCHER);
    change(slot.get_or_insert_with(Watcher::default))
}

fn send(event: Event) -> bool {
    lock(&SENDER).as_ref().is_some_and(|sender| sender.send(event).is_ok())
}

/// Starts the feature, if the learner has it on and there is a session.
pub fn start(app: &AppHandle) {
    stop_reader(app);
    let state = app.state::<AppState>();
    if !state.settings().check_as_you_type {
        return;
    }
    crate::writing::refresh_words(app);
    if !state.platform.accessibility().works_somewhere() {
        log::info!("[gloss] as-you-type: Accessibility is off, not watching");
        return;
    }
    let (sender, receiver) = mpsc::channel();
    *lock(&SENDER) = Some(sender.clone());
    let activated = sender.clone();
    let scrolled = sender.clone();
    let moved = sender.clone();
    let locked = sender.clone();
    let unlocked = sender.clone();
    let activation_app = app.clone();
    let press_app = app.clone();
    let pressed = sender.clone();
    let type_app = app.clone();
    let typed = sender.clone();
    let _ = app.run_on_main_thread(move || {
        let mut subscriptions = events::subscribe(
            move || {
                if let Some((x, y, number)) = windows::capture_badge_press_at_activation(&activation_app) {
                    events::note_local_press(x, y, number);
                }
                let _ = activated.send(Event::Activated);
            },
            move || {
                let _ = scrolled.send(Event::Scrolled);
            },
            move || {
                let _ = locked.send(Event::SecurityTransition { locked: true });
            },
            move || {
                let _ = unlocked.send(Event::SecurityTransition { locked: false });
            },
        );
        let height = geometry::main_screen_height();
        let monitor = events::subscribe_mouse(move |x, y_bottom| {
            // AppKit origin is bottom-left; underlines use top-left.
            let _ = moved.send(Event::MouseMoved { x, y: height - y_bottom });
        });
        events::attach_mouse(&mut subscriptions, monitor);
        // Global monitors miss our own badge. Capture its native event
        // window identity before the asynchronous command reaches the reader.
        events::attach_local_presses(&mut subscriptions, events::subscribe_local_presses(events::note_local_press));
        // The press callbacks run on the main thread at the press moment, so
        // the front pid and the capture timestamp taken here are the press
        // origin even if the event waits in the reader queue behind an app
        // switch or behind a newer own press.
        events::attach_presses(
            &mut subscriptions,
            events::subscribe_presses(
                move |_, _| {
                    if lock(&LAST_FIELD).is_none() {
                        return;
                    }
                    let at = Instant::now();
                    let pid = press_app
                        .try_state::<AppState>()
                        .and_then(|state| state.platform.focused_app())
                        .map(|frontmost| frontmost.pid);
                    let _ = pressed.send(Event::SourcePressed { pid, at, pointer: true });
                },
                move || {
                    if lock(&LAST_FIELD).is_none() {
                        return;
                    }
                    let at = Instant::now();
                    let pid = type_app
                        .try_state::<AppState>()
                        .and_then(|state| state.platform.focused_app())
                        .map(|frontmost| frontmost.pid);
                    let _ = typed.send(Event::SourcePressed { pid, at, pointer: false });
                },
            ),
        );
        SUBSCRIPTIONS.with(|cell| *cell.borrow_mut() = Some(subscriptions));
    });
    let reader = Reader::new(app.clone(), sender.clone());
    let spawned = std::thread::Builder::new().name("gloss-field-reader".into()).spawn(move || reader.run(receiver));
    if spawned.is_err() {
        log::warn!("[gloss] as-you-type: the field reader could not start");
        return;
    }
    let _ = sender.send(Event::Activated);
    log::info!("[gloss] as-you-type: watching the frontmost text field");
}

/// Builds one bounded request for the changed sentences and caches each
/// sentence's part of the answer. Runs on its own thread, wrapped in
/// `guarded` by the caller.
#[cfg(test)]
fn run_model_queue(app: &AppHandle, field: &TextField, generation: u64, raw: &str, queued: &[ai_schedule::Sentence]) {
    let token = field.token;
    let slices: Vec<String> = queued.iter().map(|sentence| sentence.text.clone()).collect();
    let Some(state) = app.try_state::<AppState>() else { return };
    let current = lock(&MODEL).generation() == generation
        && state.settings().check_as_you_type
        && state.platform.writing_access_allowed()
        && state.platform.writing_target_allowed(field)
        && with_watcher(|watcher| {
            watcher.field.as_ref().is_some_and(|current| current.token == token && current.value == raw)
        });
    if !current {
        lock(&MODEL).mark_landed(&slices);
        return;
    };

    let pause_revision = lock(&MODEL).provider_pause_revision();
    let (result, request_text, request_sentences) = request_model_batch(queued, |text, normalized| {
        tauri::async_runtime::block_on(crate::check::proofread_sentences_with_recovery(
            &state,
            text,
            normalized,
            || state.platform.writing_target_allowed(field),
            field.token,
            raw,
        ))
    });
    let provider_pause = if let Err(crate::api::ApiError::ProviderPaused { retry_at_ms, fallback_configured }) = &result
    {
        let (_, suggested_deadline) = clamp_provider_deadline(*retry_at_ms, Instant::now());
        let deadline = {
            let mut model = lock(&MODEL);
            // A pause from a request that left before a writing key/model
            // change must not park the new context again.
            if model.generation() == generation {
                model.park_after_provider_pause(&slices, suggested_deadline);
            }
            model.provider_pause_until().unwrap_or(suggested_deadline)
        };
        Some(ProviderStatus::Paused {
            until_ms: unix_deadline_for_monotonic(deadline),
            deadline,
            fallback_configured: *fallback_configured,
        })
    } else {
        None
    };
    // Recheck the exact retained source after the answer: ownership can
    // appear while the request was in flight. A released field denies here
    // too, so a stale answer never lands.
    if !state.platform.writing_target_allowed(field) || !state.platform.writing_access_allowed() {
        lock(&MODEL).mark_landed(&slices);
        if let Some(provider_status) = provider_pause {
            send(Event::ModelAnswer { token, generation, provider_status });
        }
        return;
    }

    let mut model = lock(&MODEL);
    if model.generation() != generation {
        drop(model);
        if let Some(provider_status) = provider_pause {
            send(Event::ModelAnswer { token, generation, provider_status });
        }
        return;
    }
    let provider_status = match result {
        Ok(response) => {
            crate::problem::clear();
            if cache_model_batch_response(
                &mut model,
                generation,
                &request_text,
                &request_sentences,
                response.suggestions,
            )
            .is_none()
            {
                return;
            }
            provider_status_after_success(&mut model, pause_revision, Instant::now())
        }
        Err(crate::api::ApiError::ProviderPaused { retry_at_ms, fallback_configured }) => provider_pause
            .unwrap_or_else(|| {
                let (_, deadline) = clamp_provider_deadline(retry_at_ms, Instant::now());
                model.park_after_provider_pause(&slices, deadline);
                let deadline = model.provider_pause_until().unwrap_or(deadline);
                ProviderStatus::Paused {
                    until_ms: unix_deadline_for_monotonic(deadline),
                    deadline,
                    fallback_configured,
                }
            }),
        Err(error) => {
            log::info!("[gloss] as-you-type: model proofread unavailable");
            crate::problem::note(&error);
            for sentence in &slices {
                if !model.finish(generation, sentence, ai_schedule::CachedAnswer::Unavailable) {
                    return;
                }
            }
            ProviderStatus::Unchanged
        }
    };
    drop(model);
    // Includes empty/error outcomes and text edited elsewhere: the reader
    // rebases only exact cached sentence matches.
    send(Event::ModelAnswer { token, generation, provider_status });
}

#[cfg(test)]
fn normalize_model_batch(queued: &[ai_schedule::Sentence]) -> Vec<String> {
    queued.iter().map(|sentence| crate::text::normalize(&sentence.text)).collect()
}

#[cfg(test)]
fn model_batch_text(queued: &[ai_schedule::Sentence]) -> String {
    normalize_model_batch(queued).join(" ")
}

/// The production queue-to-transport boundary: normalize once, then send the
/// exact same sentence sequence represented by the joined request text.
#[cfg(test)]
fn request_model_batch<T>(
    queued: &[ai_schedule::Sentence],
    request: impl FnOnce(&str, &[String]) -> T,
) -> (T, String, Vec<String>) {
    let sentences = normalize_model_batch(queued);
    let text = sentences.join(" ");
    let result = request(&text, &sentences);
    (result, text, sentences)
}

#[cfg(test)]
fn cache_model_batch_response(
    model: &mut ModelSchedule,
    generation: u64,
    text: &str,
    sentences: &[String],
    suggestions: Vec<Suggestion>,
) -> Option<Vec<Vec<ai_schedule::CachedHunk>>> {
    let grouped = group_model_hunks(text, sentences, suggestions);
    for (sentence, hunks) in sentences.iter().zip(grouped.iter()) {
        if !model.finish(generation, sentence, ai_schedule::CachedAnswer::Ready(hunks.clone())) {
            return None;
        }
    }
    Some(grouped)
}

/// A success may release only a pause that was already known when its
/// request left. A late success must preserve a newer pause learned from a
/// second in-flight request.
#[cfg(test)]
fn provider_status_after_success(
    model: &mut ModelSchedule,
    request_pause_revision: u64,
    now: Instant,
) -> ProviderStatus {
    let active_deadline = model.provider_pause_until().filter(|until| now < *until);
    if model.provider_pause_revision() != request_pause_revision
        && let Some(deadline) = active_deadline
    {
        return ProviderStatus::Paused {
            until_ms: unix_deadline_for_monotonic(deadline),
            deadline,
            fallback_configured: None,
        };
    }
    model.clear_provider_pause();
    ProviderStatus::Resumed
}

/// Rebase a combined proofread response into the sentence-local cache. The
/// API's ranges are UTF-16 offsets into the normalized request text.
#[cfg(test)]
fn group_model_hunks(
    text: &str,
    sentences: &[String],
    suggestions: Vec<Suggestion>,
) -> Vec<Vec<ai_schedule::CachedHunk>> {
    debug_assert_eq!(text, sentences.join(" "));
    let mut groups = vec![Vec::new(); sentences.len()];
    let mut base = 0usize;
    let ranges = sentences
        .iter()
        .enumerate()
        .map(|(index, sentence)| {
            let end = base + sentence.encode_utf16().count();
            let range = (index, base, end);
            base = end + usize::from(index + 1 < sentences.len());
            range
        })
        .collect::<Vec<_>>();
    for suggestion in suggestions {
        let Some((index, base, _)) = ranges.iter().copied().find(|(_, base, end)| {
            suggestion.start >= *base && suggestion.end <= *end && suggestion.start <= suggestion.end
        }) else {
            continue;
        };
        groups[index].push(ai_schedule::CachedHunk {
            start: suggestion.start - base,
            end: suggestion.end - base,
            original: suggestion.original,
            replacement: suggestion.replacement,
            reason: suggestion.reason,
            category: format!("{:?}", suggestion.category).to_lowercase(),
            meaning_change: suggestion.meaning_change,
        });
    }
    groups
}

fn clamp_provider_deadline(retry_at_ms: u64, now: Instant) -> (u64, Instant) {
    let unix_now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(u64::MAX as u128) as u64;
    const MAX_PAUSE_MS: u64 = 24 * 60 * 60 * 1000;
    let deadline_ms = retry_at_ms.clamp(unix_now_ms, unix_now_ms.saturating_add(MAX_PAUSE_MS));
    let wait = Duration::from_millis(deadline_ms.saturating_sub(unix_now_ms));
    (deadline_ms, now + wait)
}

fn unix_deadline_for_monotonic(deadline: Instant) -> u64 {
    let unix_now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(u64::MAX as u128) as u64;
    unix_now_ms.saturating_add(deadline.saturating_duration_since(Instant::now()).as_millis() as u64)
}

fn stop_reader(app: &AppHandle) {
    if let Some(sender) = lock(&SENDER).take() {
        let _ = sender.send(Event::Stop);
    }
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        SUBSCRIPTIONS.with(|cell| drop(cell.borrow_mut().take()));
        overlay::hide_with_reason("shutdown");
        windows::hide_card(&handle, "shutdown");
        windows::hide_panel(&handle, "shutdown");
    });
    COMPACT_OPEN.store(false, std::sync::atomic::Ordering::SeqCst);
    with_watcher(|watcher| *watcher = Watcher::default());
    *lock(&LAST_FIELD) = None;
    *lock(&BADGE_FRAME) = None;
}

/// The app whose field is read, and how gloss treats it.
struct FrontApp {
    pid: i32,
    identity: AppIdentity,
    key: AppKey,
}

/// An Electron app is probed again once its accessibility tree is built.
struct SecondProbe {
    at: Instant,
    pid: i32,
    first: Verdict,
    attempt: usize,
}

/// How long after a security clear the reader rechecks the surface through
/// metadata only. The retry itself never reads content while blocked; it
/// restores one refresh once the surface is allowed again.
const PRIVACY_RETRY: Duration = Duration::from_millis(400);

/// While a DOM-backed field is in front, recheck ownership this often so a
/// marker added at idle switches the reader off without waiting for another
/// accessibility notification. Metadata only; never runs for native fields.
const OWNERSHIP_RECHECK: Duration = Duration::from_millis(400);

/// While something is drawn for a field, its source window is rechecked this
/// often. Hiding a window has no observer notification, so the timer is what
/// finds it; the check reads the source window's metadata only.
const SOURCE_RECHECK: Duration = Duration::from_millis(250);
/// A click can move the focus before the window under it reports its final
/// state. The first look then refuses the badge, and nothing drawn means no
/// other timer: these looks bring the badge back without a new event.
const SOURCE_RETRY_DELAYS: [Duration; 6] = [
    Duration::from_millis(60),
    Duration::from_millis(120),
    Duration::from_millis(250),
    Duration::from_millis(500),
    Duration::from_millis(1000),
    Duration::from_millis(2000),
];

/// The badge waits this long after a field was read, so it does not flash
/// while the person passes through apps and fields. A result that is ready
/// sooner shows at once.
const BADGE_SETTLE: Duration = Duration::from_millis(120);
/// The ring stops when the check on this Mac gave no result for this long,
/// and the badge shows the problem dot instead. The browser extension gives
/// up after the same time.
const LOCAL_RESULT_LIMIT: Duration = Duration::from_secs(24);
/// The same for the model. One request takes up to 90 seconds and a long text
/// needs several, so only a check that got lost reaches this.
const MODEL_RESULT_LIMIT: Duration = Duration::from_secs(180);
/// An empty field shows the calm badge, as in the browser extension.
const BADGE_IN_EMPTY_FIELD: bool = true;
/// Smaller empty fields are the invisible ones web editors keep for the
/// keyboard (width, height in points).
const EMPTY_FIELD_MIN: (f64, f64) = (60.0, 16.0);

/// When the badge of the field entered last came, for one log line.
struct BadgeTiming {
    entered: Instant,
    read_ms: u128,
    /// The reader asked for the badge; an order for an older field does not count.
    asked: bool,
    ring_ms: Option<u128>,
}

static BADGE_TIMING: Mutex<Option<BadgeTiming>> = Mutex::new(None);

/// The badge window is on screen now (called where the window is ordered in).
pub fn badge_on_screen() {
    if let Some(timing) = lock(&BADGE_TIMING).as_mut().filter(|timing| timing.asked) {
        timing.ring_ms.get_or_insert(timing.entered.elapsed().as_millis());
    }
}

/// Right after a click the app can answer that nothing has focus. No other
/// notice has to follow, so the focus is read again a few times.
const FOCUS_RETRY_DELAYS: [Duration; 3] =
    [Duration::from_millis(150), Duration::from_millis(500), Duration::from_millis(1500)];

/// An app that has just opened does not accept an observer yet. It is asked
/// again after each of these, then at the steady pace below, for as long as it
/// stays in front.
const OBSERVE_RETRY_DELAYS: [Duration; 4] =
    [Duration::from_millis(200), Duration::from_millis(500), Duration::from_secs(1), Duration::from_secs(2)];
const OBSERVE_RETRY_STEADY: Duration = Duration::from_secs(3);

/// The next attempt to observe the app in front.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ObserveRetry {
    at: Instant,
    pid: i32,
    attempt: usize,
}

impl ObserveRetry {
    fn new(pid: i32, attempt: usize, now: Instant) -> Self {
        let delay = OBSERVE_RETRY_DELAYS.get(attempt).copied().unwrap_or(OBSERVE_RETRY_STEADY);
        Self { at: now + delay, pid, attempt }
    }

    fn next(self, now: Instant) -> Self {
        Self::new(self.pid, self.attempt.saturating_add(1), now)
    }
}

/// The settings webview confirms every check request at once. A request that
/// nobody confirms (the page still loads after a start, or it stopped) is sent
/// again after each of these, then at the pace of the last one.
const LOCAL_ACK_DELAYS: [Duration; 3] = [Duration::from_secs(2), Duration::from_secs(5), Duration::from_secs(10)];
/// This many unconfirmed requests count as a check that does not run.
const LOCAL_ACK_LIMIT: usize = 2;

/// A check request that waits for its confirmation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct LocalAck {
    token: u64,
    at: Instant,
    /// Unconfirmed requests so far.
    missed: usize,
}

impl LocalAck {
    fn new(token: u64, missed: usize, now: Instant) -> Self {
        Self { token, at: now + LOCAL_ACK_DELAYS[missed.min(LOCAL_ACK_DELAYS.len() - 1)], missed }
    }
}

/// Why the check on this Mac did not run. Fixed codes, never text.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LocalCheckFault {
    Load,
    Worker,
    Start,
    Timeout,
}

/// What the settings webview reports about the check that runs there.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(tag = "state", rename_all = "lowercase")]
pub enum LocalCheckReport {
    /// A request arrived. `failing`: the last check could not run.
    Received {
        token: u64,
        failing: bool,
    },
    Retrying {
        attempt: u32,
        reason: LocalCheckFault,
    },
    Failed {
        reason: LocalCheckFault,
    },
    Working,
}

/// The next look for a focus that an app in front did not report.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct FocusRetry {
    at: Instant,
    pid: i32,
    attempt: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct SourceRetry {
    at: Instant,
    fixes: usize,
}

/// Whether a caret notice came with a real scroll. `known_end` is where the
/// text read last ends. A range with the same start that already reached the
/// end of the text only follows an edit there; the edit measures by itself.
fn caret_scrolled(measured: Option<Option<(usize, usize)>>, current: Option<(usize, usize)>, known_end: usize) -> bool {
    match (measured, current) {
        (Some(Some((start, length))), Some((now, _))) if start == now && start + length >= known_end => false,
        (measured, current) => measured != Some(current),
    }
}

/// Pure recheck policy for a denied surface: armed on every security clear,
/// fired once, disarmed by any refresh that runs on an allowed surface.
#[derive(Debug, Default)]
struct PrivacyRetry {
    at: Option<Instant>,
}

impl PrivacyRetry {
    fn blocked(&mut self, now: Instant) {
        self.after(now, PRIVACY_RETRY);
    }

    fn after(&mut self, now: Instant, delay: Duration) {
        self.at = Some(now + delay);
    }

    fn refreshed(&mut self) {
        self.at = None;
    }

    fn due_at(&self) -> Option<Instant> {
        self.at
    }

    fn take_due(&mut self, now: Instant) -> bool {
        if self.at.is_some_and(|at| now >= at) {
            self.at = None;
            true
        } else {
            false
        }
    }
}

/// The privacy verdict of the event currently being handled. It is reset at
/// the start of every dispatch and never carried to the next event, so a lock
/// or a focus change can never reuse a stale "allowed". Within one event,
/// every reader-level guard shares the verdict, so one event checks the gate
/// at most once.
#[derive(Debug, Default)]
struct EventVerdict {
    verdict: Option<bool>,
}

impl EventVerdict {
    fn reset(&mut self) {
        self.verdict = None;
    }

    /// Ask the gate once, then reuse its answer for the rest of the event.
    fn allowed(&mut self, probe: impl FnOnce() -> bool) -> bool {
        match self.verdict {
            Some(allowed) => allowed,
            None => {
                let allowed = probe();
                self.verdict = Some(allowed);
                allowed
            }
        }
    }
}

/// Whether the guard before handling this event must ask the privacy gate.
/// Security transitions and Stop never do (the transition path clears and
/// only re-reads after an unlock); pointer motion and scrolling read nothing.
fn handle_needs_gate(event: &Event) -> bool {
    !matches!(
        event,
        Event::SecurityTransition { .. } | Event::CheckReset { .. } | Event::ForgetDismissals | Event::Stop
    ) && event.needs_privacy_check()
}

/// Whether the timer guard after handling an event must ask the gate: only
/// when some deadline is actually due. The reader loop calls `run_due` after
/// every event, so this is what keeps an idle pointer event free.
fn due_needs_gate(now: Instant, deadline: Option<Instant>) -> bool {
    deadline.is_some_and(|at| at <= now)
}

/// One reader-loop turn: the event guard followed by the timer guard. The
/// production loop makes the same two decisions in `handle` and `run_due`;
/// tests drive this to count probes over a stream of events.
#[cfg(test)]
fn turn_needs_gate(event: &Event, now: Instant, deadline: Option<Instant>) -> bool {
    handle_needs_gate(event) || due_needs_gate(now, deadline)
}

/// Applies the focus policy without touching session answers or dismissals.
/// Kept separate from Accessibility so tests exercise the same mutation as
/// `Reader::take_field`, including clearing and restoring the field.
#[cfg(test)]
fn apply_focus_pause(
    schedule: &mut ai_schedule::ModelSchedule,
    previous_token: Option<u64>,
    same_field: bool,
    text_changed: bool,
    token: u64,
    value: &str,
    now: Instant,
) {
    if !same_field {
        if let Some(previous) = previous_token {
            schedule.detach(previous);
        }
    }
    match ai_schedule::focus_pause(same_field, text_changed, value, MAX_CHARS) {
        ai_schedule::FocusPause::Arm => schedule.typed(token, value, now),
        ai_schedule::FocusPause::Detach => schedule.detach(token),
        ai_schedule::FocusPause::Keep => {}
    }
}

struct Reader {
    hide_context: HideContext,
    /// None in headless tests: every native path below goes through the
    /// `app()` gate, so production keeps the same algorithm and tests drive
    /// the same `take_focus`/`handle` methods with a stub platform instead
    /// of a fake AppHandle.
    app: Option<AppHandle>,
    /// Headless-test AppState (stub platform and settings): consulted by
    /// `with_state` when there is no app. Never set in production.
    #[cfg(test)]
    test_state: Option<std::sync::Arc<AppState>>,
    /// Headless-test override for the own-key signal: the mock app owns no
    /// real windows, so tests force the key-window reading instead.
    #[cfg(test)]
    test_own_key: Option<bool>,
    /// Headless-test override for the suggestion-surface mousedown
    /// interaction seam. The badge and card windows are `focusable: false`,
    /// so neither ever holds the key (the panel does take focus, hence the
    /// own-key signal): the only synchronous signal of a real press on a
    /// suggestion surface is the local mousedown itself,
    /// identified by the event window number matching one of the recorded
    /// suggestion-surface native numbers (compared on the main thread; never
    /// by focus, never by the field frame, which is not the surface).
    /// `Some(true)` means such a press was just captured;
    /// `Some(false)`/None means none was. Never set in production.
    #[cfg(test)]
    test_badge_pressed: Option<bool>,
    #[cfg(test)]
    test_non_suggestion_focused: bool,
    /// Headless-test record of the last compact hide reason, set by
    /// `close_compact` next to the native hide.
    #[cfg(test)]
    last_compact_hide: Option<CompactHideReason>,
    #[cfg(test)]
    last_card_hide: Option<&'static str>,
    /// Headless-test placement for `open_compact`: the whole open path runs
    /// with these scripted values instead of live window reads, while every
    /// state mutation below stays production code.
    #[cfg(test)]
    test_placement: Option<CompactPlacement>,
    /// Headless-test observed source pid: tests never subscribe to the
    /// native observer, so the policy snapshot reads this scripted pid.
    #[cfg(test)]
    test_observed_pid: Option<i32>,
    /// Headless-test answers of the next observation attempts, `true` for an
    /// installed observer. An empty queue accepts, like a running app.
    #[cfg(test)]
    test_observe_answers: std::collections::VecDeque<bool>,
    /// Headless-test focus queue: `read_focus` below serves these scripted
    /// values instead of the live accessibility read.
    #[cfg(test)]
    test_focus_queue: std::collections::VecDeque<Focus>,
    #[cfg(test)]
    test_local_requests: Vec<LocalCheckRequest>,
    sender: Sender<Event>,
    observed: Option<(i32, observer::Observation)>,
    front: Option<FrontApp>,
    /// Electron processes already asked to build their accessibility tree.
    manual: HashSet<i32>,
    second_probe: Option<SecondProbe>,
    /// When the app in front was last asked for positions.
    probed_at: Option<Instant>,
    /// The last missing-lines step written to the log, with its field.
    lines_missing: Option<(u64, &'static str)>,
    field: Option<TextField>,
    /// Marked ranges of `field.value` (raw UTF-16, before the slice offset).
    marks: Vec<Fix>,
    lines: Lines,
    frame_key: Option<FrameKey>,
    /// The layer on screen: the underlines or a sentence highlight. Every
    /// draw sets it through `show_overlay`, so `hide_lines` always takes it down.
    overlay_shown: bool,
    /// Counts every draw request and every takedown. A draw answer carries
    /// the revision it was asked under and only the newest one counts.
    overlay_revision: u64,
    /// Pid of the app that owns the retained field. Only that app's front
    /// keeps the field; another app or no app clears what is drawn.
    field_pid: Option<i32>,
    /// The source window of the retained field, captured when the field was
    /// taken, before anything is drawn for it.
    source_window: Option<windows::windows_source::SourceWindow>,
    /// Next recheck of the source window while something is drawn for it.
    source_watch_at: Option<Instant>,
    /// Where the field was at the last look, and when to look again.
    follow: Follow,
    /// The badge is off screen only because its place is not known now.
    badge_waits_for_place: bool,
    /// The badge of a field whose window could not be verified yet: shown as
    /// soon as a bounded recheck verifies it.
    source_retry: Option<SourceRetry>,
    source_retry_attempts: usize,
    focus_retry: Option<FocusRetry>,
    observe_retry: Option<ObserveRetry>,
    local_ack: Option<LocalAck>,
    /// When the badge of a field just entered shows.
    badge_due_at: Option<Instant>,
    /// The check on this Mac runs for the current text until this moment at
    /// the latest. None once it answered or failed.
    local_wait: Option<Instant>,
    /// The same for the model's part of the shown result.
    model_wait: Option<Instant>,
    /// The problem shown comes only from one of the two limits above, so a
    /// late result ends it.
    result_overdue: bool,
    /// When the reader began the current event or timer turn.
    turn_started: Instant,
    hover: Hover,
    /// The exact visible word under the pointer when the card was armed.
    /// The open card keeps this anchor through content refreshes.
    hover_word: Option<Rect>,
    /// A new hover can start at this point once the open card's grace ends.
    hover_exit_point: Option<(f64, f64)>,
    cards: CardView,
    layout: Layout,
    suggestions: Vec<Suggestion>,
    projection: Option<CheckProjection>,
    projection_sequence: u64,
    check_started: Instant,
    check_trigger: &'static str,
    /// Why the reader asked for the current local check: a real focus or a
    /// text change in the same field. The webview labels model requests
    /// from this instead of guessing from detach state.
    check_origin: CheckOrigin,
    /// The field the badge was last shown for: another one starts its first check.
    badge_field: Option<u64>,
    check_show: Option<windows::WindowShow>,
    overlay_check_show: Option<windows::WindowShow>,
    /// Dismissed suggestions, remembered by content so they do not come
    /// back for the same sentence after edits elsewhere in the field.
    dismissals: Dismissals,
    compact_open: bool,
    /// Source app and field the open compact belongs to: own activations
    /// and late notices from another pid never close it.
    compact_source_pid: Option<i32>,
    compact_source_token: Option<u64>,
    /// The words See more was pressed on (UTF-16 range of the checked text):
    /// the open window keeps off them.
    compact_words: Option<(usize, usize)>,
    /// The words of the suggestion the open window shows, tinted in the field.
    compact_preview: Option<(usize, usize)>,
    /// When the last suggestion-surface press was captured (local mousedown
    /// on a recorded badge, card or panel native window, or the pointer over
    /// the visible badge at an own activation). `None` means no pending
    /// press. Bounded by `BADGE_PRESS_WINDOW`: an aborted press must not
    /// retain the session.
    badge_press_at: Option<Instant>,
    /// One re-read if the source gave us an empty focus during the return.
    badge_return_recheck_at: Option<Instant>,
    /// The last Accept or Dismiss, kept so the Undo link can take it back.
    last_decision: Option<Decision>,
    /// Metadata-only recheck armed while a security surface is frontmost.
    privacy_retry: PrivacyRetry,
    /// Metadata-only recheck armed while a DOM-backed browser field is in
    /// front, so an extension marker added at idle is noticed.
    ownership_retry: PrivacyRetry,
    /// One privacy verdict per reader-loop turn (event guard plus timer guard).
    verdict: EventVerdict,
    /// The safe provider retry deadline displayed in the card and compact
    /// window. Provider details never cross the Rust boundary.
    provider_pause_until_ms: Option<u64>,
    /// Whether the task already has a configured fallback, from safe server metadata.
    provider_pause_fallback_configured: Option<bool>,
    /// A privacy clear already wrote its one line for the current episode.
    /// Per reader (not global): a real allowed surface resets it, so the
    /// next denial logs again. Only the line is gated; clearing always runs.
    privacy_clear_logged: bool,
    /// Monotonic wake-up for the deadline above, including while no field is
    /// active so the notice clears when the provider pause ends.
    provider_pause_deadline: Option<Instant>,
    /// Headless observation of badge visibility; zero fixes keeps the pause
    /// window reachable without inventing a correction.
    #[cfg(test)]
    test_badge_fixes: Option<usize>,
    /// Whether the badge ring runs, as the badge page was last told.
    #[cfg(test)]
    test_badge_checking: bool,
    /// Headless record of overlay draws and takedowns, in call order.
    #[cfg(test)]
    overlay_log: Vec<&'static str>,
    /// Headless sentence highlight frame for `sentence_overlay`.
    #[cfg(test)]
    test_sentence_frame: Option<Rect>,
    /// Headless source-window verdict: Some(true) unchanged and visible,
    /// Some(false) hidden, minimized, moved or gone, None without a snapshot.
    #[cfg(test)]
    test_source_window_valid: Option<bool>,
    /// Headless stand-in for the recorded suggestion-surface window number.
    #[cfg(test)]
    test_suggestion_window: Option<i64>,
    /// Scripted native measurement output; headless tests never query the Mac.
    #[cfg(test)]
    test_measurement: Option<(Rect, Vec<overlay::Line>)>,
    #[cfg(test)]
    test_card_frame: Option<Rect>,
    /// Scripted place of the field: `Some(None)` when the app does not say.
    /// Without a script the field stays where its text was read.
    #[cfg(test)]
    test_place: Option<Option<Glance>>,
    #[cfg(test)]
    test_glances: usize,
    #[cfg(test)]
    test_now: Option<Instant>,
    #[cfg(test)]
    test_compact_moves: Vec<(f64, f64, f64, f64)>,
    #[cfg(test)]
    test_compact_view: Option<String>,
}

/// Native placement inputs for the compact window: the badge anchor, the
/// caret zone and the screen, all in Accessibility points.
#[derive(Debug, Clone, Copy)]
struct CompactPlacement {
    badge: (f64, f64, f64, f64),
    caret: (f64, f64, f64, f64),
    screen: (f64, f64, f64, f64),
}

impl Reader {
    fn new(app: AppHandle, sender: Sender<Event>) -> Self {
        let provider_pause_deadline = lock(&MODEL).provider_pause_until();
        let provider_pause_until_ms = provider_pause_deadline.map(unix_deadline_for_monotonic);
        Self {
            app: Some(app),
            #[cfg(test)]
            test_state: None,
            #[cfg(test)]
            test_own_key: None,
            #[cfg(test)]
            test_badge_pressed: None,
            #[cfg(test)]
            test_non_suggestion_focused: false,
            #[cfg(test)]
            last_compact_hide: None,
            #[cfg(test)]
            last_card_hide: None,
            #[cfg(test)]
            test_placement: None,
            #[cfg(test)]
            test_observed_pid: None,
            #[cfg(test)]
            test_observe_answers: std::collections::VecDeque::new(),
            #[cfg(test)]
            test_focus_queue: std::collections::VecDeque::new(),
            #[cfg(test)]
            test_local_requests: Vec::new(),
            sender,
            hide_context: HideContext::default(),
            observed: None,
            front: None,
            manual: HashSet::new(),
            second_probe: None,
            probed_at: None,
            lines_missing: None,
            field: None,
            marks: Vec::new(),
            lines: Lines::default(),
            frame_key: None,
            overlay_shown: false,
            overlay_revision: 0,
            field_pid: None,
            source_window: None,
            source_watch_at: None,
            follow: Follow::default(),
            badge_waits_for_place: false,
            source_retry: None,
            source_retry_attempts: 0,
            focus_retry: None,
            observe_retry: None,
            local_ack: None,
            badge_due_at: None,
            local_wait: None,
            model_wait: None,
            result_overdue: false,
            turn_started: Instant::now(),
            hover: Hover::default(),
            hover_word: None,
            hover_exit_point: None,
            cards: CardView::default(),
            layout: Layout::default(),
            suggestions: Vec::new(),
            projection: None,
            projection_sequence: 0,
            check_started: Instant::now(),
            check_trigger: "check-start",
            badge_field: None,
            check_origin: CheckOrigin::Focus,
            check_show: None,
            overlay_check_show: None,
            dismissals: Dismissals::default(),
            compact_open: false,
            compact_source_pid: None,
            compact_source_token: None,
            compact_words: None,
            compact_preview: None,
            badge_press_at: None,
            badge_return_recheck_at: None,
            last_decision: None,
            privacy_retry: PrivacyRetry::default(),
            ownership_retry: PrivacyRetry::default(),
            verdict: EventVerdict::default(),
            provider_pause_until_ms,
            provider_pause_fallback_configured: None,
            provider_pause_deadline,
            privacy_clear_logged: false,
            #[cfg(test)]
            test_badge_fixes: None,
            #[cfg(test)]
            test_badge_checking: false,
            #[cfg(test)]
            overlay_log: Vec::new(),
            #[cfg(test)]
            test_sentence_frame: None,
            #[cfg(test)]
            test_source_window_valid: None,
            #[cfg(test)]
            test_suggestion_window: None,
            #[cfg(test)]
            test_measurement: None,
            #[cfg(test)]
            test_card_frame: None,
            #[cfg(test)]
            test_place: None,
            #[cfg(test)]
            test_glances: 0,
            #[cfg(test)]
            test_now: None,
            #[cfg(test)]
            test_compact_moves: Vec::new(),
            #[cfg(test)]
            test_compact_view: None,
        }
    }

    fn test_model_deadline(&self) -> Option<Instant> {
        #[cfg(test)]
        if self.app.is_none() {
            return lock(&MODEL).due_at();
        }
        None
    }

    fn run(mut self, receiver: Receiver<Event>) {
        loop {
            if self.with_state(|_| ()).is_none() {
                break;
            }
            let event = match self.next_deadline() {
                Some(at) => match receiver.recv_timeout(at.saturating_duration_since(Instant::now())) {
                    Ok(event) => Some(event),
                    Err(RecvTimeoutError::Timeout) => None,
                    Err(RecvTimeoutError::Disconnected) => break,
                },
                // Nothing scheduled: sleep until an event arrives.
                None => match receiver.recv() {
                    Ok(event) => Some(event),
                    Err(_) => break,
                },
            };
            // One privacy verdict per loop turn: the event guard and the timer
            // guard share it, so a turn with a due timer probes at most once.
            // Timeout-only turns reset too, so the retry path never reuses an
            // old verdict. Nested platform read/show guards stay independent.
            self.verdict.reset();
            // A panic while handling one event costs that event only: the
            // hook has already logged where, and the reader clears its state
            // and re-reads the frontmost field on the privacy recheck timer.
            match event {
                Some(Event::Stop) => break,
                Some(event) => {
                    guarded_step(&mut self, "as-you-type: event", |reader| reader.handle(event), Reader::recover);
                }
                None => {}
            }
            guarded_step(&mut self, "as-you-type: timers", |reader| reader.run_due(Instant::now()), Reader::recover);
        }
        self.shutdown();
    }

    /// After a panic the reader state may be half updated: drop all of it and
    /// let the recheck timer read the frontmost field again from scratch.
    fn recover(&mut self) {
        // Armed first, so the reader resumes even if the clearing panics too.
        self.privacy_retry.blocked(Instant::now());
        self.check_show = None;
        self.security_clear();
    }

    fn next_deadline(&self) -> Option<Instant> {
        [
            with_watcher(|watcher| watcher.due_at()),
            self.lines.next_deadline(),
            self.second_probe.as_ref().map(|p| p.at),
            self.hover.due_at(),
            self.privacy_retry.due_at(),
            self.ownership_retry.due_at(),
            self.provider_pause_deadline,
            self.test_model_deadline(),
            self.source_watch_at,
            self.follow.due_at(),
            self.source_retry.map(|retry| retry.at),
            self.focus_retry.map(|retry| retry.at),
            self.observe_retry.map(|retry| retry.at),
            self.local_ack.map(|ack| ack.at),
            self.badge_due_at,
            self.local_wait,
            self.model_wait,
            self.badge_return_recheck_at,
        ]
        .into_iter()
        .flatten()
        .min()
    }

    /// The privacy verdict for this event: asked at most once and shared by
    /// every guard in the same dispatch. Nested content reads still consult
    /// the platform gate again where they actually read or draw.
    /// Resolves the app state without borrowing the reader: the event verdict
    /// below takes `&mut`, so the gate inputs are snapshotted as owned data
    /// first and the state is read through them, never through `&self`.
    fn gate_inputs(&self) -> (Option<AppHandle>, Option<String>, Option<i32>) {
        (self.app(), self.front.as_ref().map(|front| front.identity.name.clone()), self.field_pid)
    }

    fn writing_access_allowed(&mut self) -> bool {
        // The general event gate covers the retained source too: while
        // gloss's own window holds the key the frontmost app is still the
        // source, so the gate checks the retained source name and only falls
        // back to the current front elsewhere. A source switched off
        // meanwhile clears on the next event instead of waiting for a focus
        // read. No frontmost app means there is no reading target.
        let (app, retained_name, retained_pid) = self.gate_inputs();
        #[cfg(test)]
        let test_state = self.test_state.clone();
        self.verdict.allowed(move || {
            #[cfg(test)]
            if let Some(state) = test_state.as_ref() {
                return Self::event_gate(state, &retained_name, retained_pid);
            }
            let Some(app) = app.as_ref() else { return false };
            let Some(state) = app.try_state::<AppState>() else { return false };
            Self::event_gate(&state, &retained_name, retained_pid)
        })
    }

    /// The per-event surface gate: the retained source name while gloss owns
    /// the front, otherwise the current frontmost app name. Metadata only.
    /// While gloss's own window holds the key, an extension-owned retained
    /// browser denies even though the frontmost pid is gloss itself.
    fn event_gate(state: &AppState, retained_name: &Option<String>, retained_pid: Option<i32>) -> bool {
        let Some(frontmost) = state.platform.focused_app() else {
            return false;
        };
        if state.platform.is_own_app(frontmost) {
            if retained_pid.is_some_and(|pid| state.platform.writing_app_owned(platform::FocusedApp { pid })) {
                return false;
            }
            let name = retained_name.clone().unwrap_or_default();
            if name.is_empty() {
                return false;
            }
            return Self::surface_allowed(state, &name);
        }
        let name = state.platform.app_name(frontmost).unwrap_or_default();
        Self::surface_allowed(state, &name)
    }

    /// Shared surface gate for every reader path: a switched-off check, a
    /// revoked Accessibility permission, a switched-off (or denied) source
    /// app and the platform's own writing verdict must all allow. Metadata
    /// only, never the retained text.
    fn surface_allowed(state: &AppState, app_name: &str) -> bool {
        let settings = state.settings();
        if !settings.check_as_you_type {
            return false;
        }
        if !state.platform.accessibility().works_somewhere() {
            return false;
        }
        if super::read_if_enabled(app_name, &settings, || ()).is_none() {
            return false;
        }
        state.platform.writing_access_allowed()
    }

    /// True when the frontmost surface may not be observed or read: a lock
    /// screen, a system security prompt, an unconfirmed app or a browser
    /// field the gloss extension owns.
    fn reading_is_blocked(&mut self) -> bool {
        !self.writing_access_allowed()
    }

    /// A missing frontmost app gives us no target. Keep the sentence cache
    /// unless a separate protection (such as secure input) actually denies.
    fn clear_blocked_surface(&mut self, now: Instant) {
        let no_target = self
            .with_state(|state| state.platform.focused_app().is_none() && Self::surface_allowed(state, ""))
            .unwrap_or(false);
        if no_target {
            self.privacy_retry.refreshed();
            let next = match (self.field.as_ref().and(self.field_pid), self.focus_retry) {
                (Some(pid), _) => Some((pid, 0)),
                (None, Some(retry)) if now >= retry.at => Some((retry.pid, retry.attempt + 1)),
                _ => None,
            };
            self.clear_drawn(CompactHideReason::FocusLost);
            if let Some((pid, attempt)) = next {
                self.arm_focus_retry(pid, attempt, now);
            }
            // An attempt that is already due must not wake the loop at once.
            if let Some(retry) = self.observe_retry.filter(|retry| now >= retry.at) {
                self.observe_retry = Some(retry.next(now));
            }
            // Right after the start (or a cleared lock) macOS may name no app
            // yet, and its later activation can be missed: look again.
            if self.front.is_none() {
                self.privacy_retry.after(now, OBSERVE_RETRY_STEADY);
            }
        } else {
            self.denied_clear();
        }
    }

    /// A lock or a system security surface appeared: everything drawn and
    /// every pending check goes, without reading anything further. An unlock
    /// only re-reads the frontmost app through the normal refresh.
    fn security_transition(&mut self, locked: bool) {
        self.security_clear();
        if !locked {
            self.refresh();
        }
    }

    /// React to an ownership change for one browser pid. When the pid is the
    /// observed, frontmost, retained or compact source, drawn state is reset
    /// before any further read; when the surface is allowed again (ownership
    /// released) the reader refreshes at once, otherwise the recheck timer
    /// armed by the clear resumes it. An unrelated pid is a no-op.
    fn on_browser_ownership_changed(&mut self, pid: i32) {
        let app = platform::FocusedApp { pid };
        let (frontmost, owned) = self
            .with_state(|state| (state.platform.focused_app(), state.platform.writing_app_owned(app)))
            .unwrap_or_default();
        let affected = frontmost == Some(app)
            || self.observed_pid() == Some(pid)
            || self.front.as_ref().is_some_and(|front| front.pid == pid)
            || self.field_pid == Some(pid)
            || self.compact_source_pid == Some(pid);
        if !affected {
            return;
        }
        if owned {
            // The extension claimed the observed page: stop observing it,
            // hide what is drawn, but keep the session memory. The ownership
            // release refreshes at once through the normal path below.
            if self.observed.as_ref().is_some_and(|(observed, _)| *observed == pid)
                && let Some((_, old)) = self.observed.take()
                && let Some(app) = self.app()
            {
                drop_on_main(&app, old);
            }
            self.soft_detach();
        } else {
            self.refresh();
        }
    }

    /// Clears the badge, the underlines, the card, the pending reader state
    /// and the stale answers. Hides only; never re-reads or re-measures.
    /// Arms the metadata-only recheck so the reader resumes on its own once
    /// the surface is allowed again.
    fn security_clear(&mut self) {
        self.close_compact(CompactHideReason::Privacy);
        self.clear_app(CompactHideReason::Privacy);
        self.second_probe = None;
        self.suggestions.clear();
        self.projection = None;
        self.projection_sequence = 0;
        self.layout = Layout::default();
        self.cards = CardView::default();
        // Hard privacy boundary (lock, secure prompt, denied surface):
        // no sentence text, answer, undo or in-flight request survives.
        // Local dismissal keys carry no text and keep the person's decision.
        self.last_decision = None;
        with_watcher(|watcher| *watcher = Watcher::default());
        self.privacy_retry.blocked(Instant::now());
        self.ownership_retry = PrivacyRetry::default();
    }

    /// A denied surface that keeps the sentence memory: an extension-owned
    /// browser field, or an app the learner switched off. Drawing stops, the
    /// field detaches (the webview is told, its timers stop, its session
    /// answers stay), but nothing invalidates the session: returning to
    /// unchanged text needs no model request. Locks, secure prompts, a
    /// revoked permission and unknown targets keep the hard `security_clear`
    /// path: nothing cached survives those.
    fn soft_detach(&mut self) {
        self.close_compact(CompactHideReason::Privacy);
        self.clear_current_field(CompactHideReason::Privacy);
        self.second_probe = None;
        self.suggestions.clear();
        self.projection = None;
        self.projection_sequence = 0;
        self.layout = Layout::default();
        self.cards = CardView::default();
        self.privacy_retry.blocked(Instant::now());
        self.ownership_retry = PrivacyRetry::default();
    }

    /// Clears for a denied surface, keeping the sentence memory when the
    /// denial is an extension-owned or learner-disabled surface, and taking
    /// the hard path otherwise. Metadata only, never the retained text.
    fn denied_clear(&mut self) {
        let soft = self
            .with_state(|state| {
                // A lock screen, a secure prompt or secure input denies at the
                // platform: hard, whatever app is in front.
                if !state.platform.writing_access_allowed() {
                    return false;
                }
                if !state.platform.accessibility().works_somewhere() {
                    return false;
                }
                let settings = state.settings();
                let suppressed = |name: &str| {
                    !name.is_empty()
                        && (crate::settings::checking_suppressed(name, &settings) || !settings.check_as_you_type)
                };
                let Some(frontmost) = state.platform.focused_app() else {
                    return false;
                };
                if state.platform.is_own_app(frontmost) {
                    // Gloss in front: the retained source decides. An
                    // extension-owned retained pid denies softly even though the
                    // frontmost pid is gloss itself.
                    if self.field_pid.is_some_and(|pid| state.platform.writing_app_owned(platform::FocusedApp { pid }))
                    {
                        return true;
                    }
                    return self.front.as_ref().is_some_and(|front| suppressed(&front.identity.name));
                }
                state.platform.writing_app_owned(frontmost)
                    || state.platform.app_name(frontmost).is_some_and(|name| suppressed(&name))
            })
            .unwrap_or(false);
        self.focus_retry = None;
        self.observe_retry = None;
        if soft {
            self.soft_detach();
        } else {
            self.security_clear();
        }
    }

    fn handle(&mut self, event: Event) {
        self.turn_started = Instant::now();
        self.hide_context = HideContext::at(event.trigger());
        if let (Event::Notice(_, _, Some(element)), Some(field)) = (&event, self.field.as_ref()) {
            self.hide_context.same_element = element.matches_field(field.token);
        }
        self.handle_event(event);
        self.hide_context = HideContext::default();
    }

    fn handle_event(&mut self, event: Event) {
        let now = Instant::now();
        // Pointer and wheel events skip this guard: they read nothing and
        // their show paths gate themselves, so an idle mouse move costs no
        // privacy check.
        if handle_needs_gate(&event) && self.reading_is_blocked() {
            self.clear_blocked_surface(now);
            return;
        }
        if self.sync_provider_pause(now) {
            self.refresh_pause_notices();
        }
        match event {
            Event::SecurityTransition { locked } => self.security_transition(locked),
            Event::Stop => {}
            Event::Activated => self.activated(),
            Event::Notice(pid, notice, _) => {
                if self.observed_pid() != Some(pid) {
                    return;
                }
                match notice {
                    Notice::FocusChanged | Notice::ValueChanged => self.notice_field(pid, notice),
                    Notice::SelectionChanged => self.notice_selection(pid, now),
                    Notice::ElementDestroyed | Notice::WindowMoved | Notice::WindowResized => {
                        self.source_geometry_changed(notice, now);
                    }
                    Notice::AppDeactivated => {
                        // The badge press that brought gloss forward posts
                        // this for the source app: a validated press keeps
                        // the lines, anything else steps them down.
                        let keep = self.validated_badge_press(now)
                            || self.preserve_missing_focus()
                            || self.badge_return_deadline(now).is_some();
                        if !keep {
                            let fx = self.hover.app_deactivated();
                            self.apply_hover_with_reason(&fx, "app-deactivated");
                            let actions = self.lines.left();
                            self.apply(actions, "app-deactivated");
                        }
                        // Never closes the compact here: own badge/panel
                        // activation posts this for the source app, and a
                        // real switch away closes through the activation
                        // path with `other-app`. The same production policy
                        // helper decides (always None for deactivation).
                        let snap = self.compact_snapshot(pid);
                        debug_assert!(compact_policy::notice_closes(NoticeKind::AppDeactivated, snap).is_none());
                    }
                }
            }
            Event::SourcePressed { pid, at, pointer } => {
                if pointer {
                    self.follow.expect_move(now);
                }
                self.source_pressed(pid, at);
            }
            Event::BrowserOwnershipChanged { pid } => self.on_browser_ownership_changed(pid),
            Event::OverlayDrawn { token, revision, shown } => self.overlay_drawn(token, revision, shown, now),
            Event::PanelDismiss => self.close_compact(CompactHideReason::PanelDismiss),
            Event::Scrolled => {
                if self.lines.wants_scroll() {
                    let actions = self.lines.scrolled(now);
                    self.apply(actions, "source-scrolled");
                }
            }
            Event::CheckProjection {
                token,
                generation,
                sequence,
                text,
                local_suggestions,
                suggestions,
                projection,
            } => {
                self.project_check(token, generation, sequence, &text, local_suggestions, suggestions, *projection);
            }
            Event::ForgetDismissals => self.dismissals = Dismissals::default(),
            Event::CheckReset { generation } => {
                if lock(&MODEL).generation() == generation {
                    if let Some(app) = self.app() {
                        emit_check_reset(&app, generation);
                    }
                    self.projection = None;
                    self.projection_sequence = 0;
                    self.check_started = now;
                    self.check_trigger = "check-reset";
                    self.overlay_check_show = None;
                    self.refresh_current_check();
                }
            }
            Event::RetryCheck { release } => {
                // `retry_after_problem` already lifted the shared pause; mirror
                // that here so the very next notice refresh agrees.
                self.sync_provider_pause(now);
                if let (Some(app), Some(field)) = (self.app(), self.field.as_ref()) {
                    if release {
                        let _ = app.emit_to("settings", "automatic-check-release", field.token);
                    }
                    let _ = app.emit_to(
                        "settings",
                        "automatic-check-retry",
                        serde_json::json!({ "token": field.token, "retryProvider": !release }),
                    );
                }
                self.refresh_pause_notices();
            }
            Event::LocalCheckReported(report) => self.local_check_reported(report),
            #[cfg(test)]
            Event::Answer { token, text, suggestions } => self.answered(token, &text, suggestions),
            #[cfg(test)]
            Event::ModelAnswer { token, generation, provider_status } => {
                self.model_answered(token, generation, provider_status)
            }
            Event::ProviderPauseChanged { fallback_configured } => {
                if fallback_configured.is_some() {
                    self.provider_pause_fallback_configured = fallback_configured;
                }
                self.refresh_pause_notices();
            }
            Event::MouseMoved { x, y } => self.pointer_moved(x, y),
            Event::CardPointerMoved { x, y } => {
                if self.hover.open_token().is_some() {
                    self.pointer_moved(x, y);
                }
            }
            Event::CardIntent(intent) => self.card_intent(intent),
            #[cfg(debug_assertions)]
            Event::Simulate(text) => self.simulate(&text),
        }
    }

    fn run_due(&mut self, now: Instant) {
        self.turn_started = Instant::now();
        self.hide_context = HideContext::at("reader-timer");
        self.run_due_tasks(now);
        self.hide_context = HideContext::default();
    }

    fn run_due_tasks(&mut self, now: Instant) {
        // The source recheck follows what is drawn; it is armed or disarmed
        // before the due check below, so a drawn field always has its deadline.
        self.sync_source_watch(now);
        self.sync_follow(now);
        // Expire the service-only pause before the privacy gate. It carries no
        // learner text, so clearing it is safe on a denied surface and keeps
        // a past pause deadline from becoming a zero-timeout loop.
        let pause_changed = self.sync_provider_pause(now);
        // Nothing due means nothing to draw or measure, so no privacy verdict
        // is asked. This is what keeps an idle pointer event free: the loop
        // calls run_due after every event, but with no timer due it returns
        // here before touching the gate.
        if !due_needs_gate(now, self.next_deadline()) && !pause_changed {
            return;
        }
        // A security transition switches the reader off until the surface is
        // allowed again; no timer may draw or measure in between.
        if self.reading_is_blocked() {
            self.clear_blocked_surface(now);
            return;
        }
        if pause_changed {
            self.refresh_pause_notices();
        }
        // The metadata-only recheck fired: one refresh, which disarms itself
        // on an allowed surface or re-arms through the blocked guard above.
        if self.privacy_retry.take_due(now) {
            self.refresh();
        }
        // A DOM-backed field in front stays on a quiet metadata recheck so
        // ownership gained at idle is noticed; when the guard now denies,
        // everything drawn and pending is cleared at once instead of
        // waiting for the next focus event. Reads nothing by itself.
        if self.ownership_retry.take_due(now) {
            if self.field.as_ref().is_some_and(|field| field.dom_backed) {
                self.ownership_retry.after(now, OWNERSHIP_RECHECK);
            }
            if self.field.is_some() && self.reading_is_blocked() {
                self.denied_clear();
            }
        }
        let window_is_due = self.source_watch_at.is_some_and(|at| now >= at);
        if window_is_due || self.follow.due_at().is_some_and(|at| now >= at) {
            self.look_at_place(now);
        }
        // A look that found the window on its way leaves nothing to check yet.
        if window_is_due && self.source_watch_at.is_some() {
            self.check_source_window(now);
        }
        if self.source_retry.is_some_and(|retry| now >= retry.at) {
            self.retry_source_window(now);
        }
        if self.focus_retry.is_some_and(|retry| now >= retry.at) {
            self.retry_focus(now);
        }
        if self.observe_retry.is_some_and(|retry| now >= retry.at) {
            self.retry_observe(now);
        }
        if self.local_ack.is_some_and(|ack| now >= ack.at) {
            self.local_check_unconfirmed(now);
        }
        if self.badge_due_at.is_some_and(|at| now >= at) {
            self.badge_due_at = None;
            self.show_badge_state("field-entered");
        }
        if [self.local_wait, self.model_wait].into_iter().flatten().any(|at| now >= at) {
            self.result_is_overdue();
        }
        if self.badge_return_recheck_at.is_some_and(|at| now >= at) {
            self.badge_return_recheck_at = None;
            if badge_focus_return_until().is_some_and(|at| now >= at) {
                set_badge_focus_return(None);
            }
            self.refresh();
        }
        self.poll_hover(now);
        if with_watcher(|watcher| watcher.due(now)) {
            if self.own_key_now() {
                // Keep the check pending, without marking the text checked
                // or touching the source behind the gloss window.
                with_watcher(|watcher| watcher.postpone(now + super::DEBOUNCE));
            } else if let Some(action) = with_watcher(|watcher| watcher.take_due(now)) {
                self.run_action(action);
            }
        }
        // The model pause is a real deadline in the event loop: once the
        // local check already answered for the current text, changed
        // sentences go to the same AI proofread the panel uses even when no
        // further local answer arrives. Cached hunks for the current text
        // apply without any re-send.
        #[cfg(test)]
        if self.app.is_none() && lock(&MODEL).due(now) {
            let current = with_watcher(|watcher| {
                watcher
                    .field
                    .as_ref()
                    .filter(|field| field.checked.as_deref() == Some(field.value.as_str()))
                    .map(|field| (field.token, field.value.clone()))
            });
            // Never hold the MODEL guard across `run_action`: the temporary
            // would live for the whole `if let` body and deadlock.
            let has_current = current.is_some();
            let due_request = current.and_then(|(token, raw)| {
                lock(&MODEL).after_local_check(token, &raw, now).map(|sentences| (token, sentences))
            });
            if let Some((token, sentences)) = due_request {
                self.run_action(Action::CheckModel { token, sentences });
            } else {
                // The local debounce fires before the model
                // pause (800ms) and marks the checked text at dispatch, so an
                // expired pause with no current checked text and no local
                // debounce armed can never send: disarm it.
                let local_due = with_watcher(|watcher| watcher.due_at().is_some());
                if ai_schedule::disarm_expired_model_wait(has_current, local_due) {
                    lock(&MODEL).expire(now);
                }
            }
        }
        let actions = self.lines.tick(now);
        self.apply(actions, "timer");
        if self.second_probe.as_ref().is_some_and(|pending| now >= pending.at) {
            self.finish_second_probe();
        }
    }

    /// Reads the frontmost app's focus after a focus, text or app change.
    fn refresh(&mut self) {
        self.refresh_with_probe(false);
    }

    fn refresh_with_probe(&mut self, activated: bool) {
        // The metadata gates run through `with_state`, so headless tests take
        // the same branches as the app. Only the tray refresh needs the app.
        let Some(granted) = self.with_state(|state| state.platform.accessibility().works_somewhere()) else {
            return;
        };
        if !granted {
            self.forget_app(CompactHideReason::Privacy);
            return;
        }
        // Never observe, probe or read a protected surface.
        if !self.writing_access_allowed() {
            self.clear_blocked_surface(Instant::now());
            return;
        }
        self.privacy_retry.refreshed();
        // No front app: nothing stays drawn, whatever the own key says.
        let Some(frontmost) = self.with_state(|state| state.platform.focused_app()).flatten() else {
            self.clear_drawn(CompactHideReason::FocusLost);
            return;
        };
        let Some((own, app_name)) = self.with_state(|state| {
            (state.platform.is_own_app(frontmost), state.platform.app_name(frontmost).unwrap_or_default())
        }) else {
            return;
        };
        if own {
            // gloss's own window is in front: a validated badge press keeps
            // the badge and underlines until the async command arrives (the
            // badge never takes focus, so the key session alone cannot see
            // it). Settings and dictation windows always clear instead.
            // Otherwise the underlines step back, and the field, badge and
            // card stay only while gloss's suggestion key window holds focus
            // on the retained session; the source is read again on return.
            if !self.validated_badge_press(Instant::now()) && !self.preserve_missing_focus() {
                self.clear_drawn(CompactHideReason::FocusLost);
            }
            return;
        }
        // Another app in front: what is drawn belongs to the field's app only,
        // so a stale own key never keeps another app's field.
        if self.field_pid != Some(frontmost.pid) {
            self.clear_drawn(CompactHideReason::OtherApp);
        }
        // The menu bar menu and the settings Block list show this app.
        if !app_name.trim().is_empty() {
            let changed = self
                .with_state(|state| {
                    let changed = lock(&state.current_program).clone() != Some(app_name.clone());
                    *lock(&state.current_program) = Some(app_name.clone());
                    changed
                })
                .unwrap_or(false);
            if changed && let Some(app) = self.app() {
                crate::tray::refresh(&app);
            }
        }
        // A terminal starts switched off, also one installed a minute ago.
        #[cfg(target_os = "macos")]
        if let Some(bundle) = crate::platform::bundle_id(frontmost.pid)
            && self.with_state(|state| crate::terminals::settle_front(state, &bundle, &app_name)).unwrap_or(false)
            && let Some(app) = self.app()
        {
            crate::tray::refresh(&app);
            crate::state::publish(&app);
        }
        let enabled = self
            .with_state(|state| super::read_if_enabled(&app_name, &state.settings(), || ()).is_some())
            .unwrap_or(false);
        if !enabled {
            if self.observed.is_some() || self.field.is_some() {
                log::info!("[gloss] as-you-type: skipped switched-off program {app_name:?}");
            }
            self.forget_app(CompactHideReason::Privacy);
            return;
        }
        // macOS keeps gloss out of this app: every read would fail and leave a
        // grey badge. The menu bar and the check shortcut say why instead.
        if self.with_state(|state| state.platform.app_blocked(frontmost)).unwrap_or(false) {
            self.forget_app(CompactHideReason::Privacy);
            return;
        }
        let newly_watched = self.observed_pid() != Some(frontmost.pid);
        if newly_watched {
            self.watch_app(frontmost.pid);
        }
        let started = Instant::now();
        let focus = self.read_focus();
        let read_time = started.elapsed();
        let had_lines = self.level() == Some(Level::A);
        self.maybe_probe(&focus, read_time, activated);
        // The focus may have settled between the read and the subscription, and
        // then no notice follows. An app without an observer is read again with
        // its next observation attempt instead.
        let look_again = newly_watched
            && matches!(focus, Focus::Nothing)
            && self.field.is_none()
            && self.observed_pid() == Some(frontmost.pid);
        self.take_focus(focus, &app_name);
        if !had_lines {
            self.draw_known_marks();
        }
        if look_again && self.focus_retry.is_none() {
            self.arm_focus_retry(frontmost.pid, 0, Instant::now());
        }
    }

    /// The app for native paths that stay unchanged: empty in headless
    /// tests, where those paths no-op instead of touching windows.
    fn app(&self) -> Option<AppHandle> {
        self.app.clone()
    }

    /// Reads the AppState without holding a borrow of the reader: production
    /// resolves it through the managed app, headless tests through the
    /// injected stub. The closure only reads; mutations happen after it
    /// returns, so the reader stays mutable throughout.
    fn with_state<R>(&self, read: impl FnOnce(&AppState) -> R) -> Option<R> {
        #[cfg(test)]
        if let Some(state) = self.test_state.clone() {
            return Some(read(&state));
        }
        let app = self.app()?;
        let state = app.try_state::<AppState>()?;
        Some(read(&state))
    }

    /// Runs a main-thread closure only when there is a real app: headless
    /// tests record the boundary instead (see `close_compact`).
    fn run_on_main(&self, task: impl FnOnce() + Send + 'static) {
        if let Some(app) = self.app() {
            let _ = app.run_on_main_thread(task);
        }
    }

    /// True while gloss's own suggestion window (panel or card) holds the
    /// key. A nonactivating panel never moves the frontmost app, so the key
    /// window is the only signal that clicks or typing inside gloss must not
    /// close the compact.
    fn own_key_now(&self) -> bool {
        #[cfg(test)]
        if let Some(forced) = self.test_own_key {
            return forced;
        }
        self.app().is_some_and(|app| windows::suggestion_window_focused(&app))
    }

    /// Whether a local suggestion-surface press is pending right now: the
    /// badge and card windows are `focusable: false` (the panel takes focus,
    /// hence the own-key signal), so a press on a suggestion surface is
    /// identified by the event window number matching one of the recorded
    /// suggestion-surface native numbers (never by focus,
    /// never by the field frame, which is not the surface). The main-thread
    /// activation callback captures the same native identity if activation
    /// precedes the local monitor. Consumes the monitor record on a hit.
    /// Bounded by `BADGE_PRESS_WINDOW`: an aborted press (drag, click
    /// elsewhere) expires instead of retaining the session.
    fn badge_press_pending(&mut self, now: Instant) -> bool {
        #[cfg(test)]
        if self.test_badge_pressed == Some(true) {
            self.badge_press_at = Some(now);
            return true;
        }
        // A drag holds the press for as long as it runs, and for the usual
        // press window after the release.
        if badge_dragging() {
            self.badge_press_at = Some(now);
            return true;
        }
        // The native record is read before the cached press is trusted: a
        // newer suggestion-surface press supersedes an older cached one.
        self.adopt_native_badge_press(now);
        if self.badge_press_at.is_some_and(|at| now.saturating_duration_since(at) <= BADGE_PRESS_WINDOW) {
            return true;
        }
        self.badge_press_at = None;
        false
    }

    /// Adopts a fresh native press only on a recorded suggestion surface.
    /// Discard through its capture time so a newer local press can still
    /// arrive between the snapshot and the window identity check.
    fn adopt_native_badge_press(&mut self, now: Instant) {
        let Some((at, _, _, number)) = events::local_press() else { return };
        let fresh = now.saturating_duration_since(at) <= BADGE_PRESS_WINDOW;
        let newer = self.badge_press_at.is_none_or(|cached| at > cached);
        if fresh && number != 0 && newer && self.is_suggestion_press(number) {
            self.badge_press_at = Some(at);
            events::discard_local_press_through(at);
        }
    }

    /// Whether a native window number belongs to a recorded suggestion
    /// surface. Headless tests answer for their own scripted number only.
    fn is_suggestion_press(&self, number: i64) -> bool {
        #[cfg(test)]
        if let Some(known) = self.test_suggestion_window {
            return number != 0 && known == number;
        }
        windows::is_suggestion_window_number(number)
    }

    /// Whether the own activation carries a validated badge press: the press
    /// is pending, the field and its badge are drawn, the source window is
    /// verified right now, and no own non-suggestion window (settings,
    /// dictation) is focused. Metadata only, never field text.
    fn validated_badge_press(&mut self, now: Instant) -> bool {
        if !self.badge_press_pending(now) {
            return false;
        }
        if self.field.is_none() || lock(&BADGE_FRAME).is_none() {
            return false;
        }
        if self.source_check() != Some(true) {
            return false;
        }
        if self.non_suggestion_focused() {
            return false;
        }
        self.with_state(|state| {
            state
                .platform
                .focused_app()
                .is_some_and(|app| state.platform.is_own_app(app) || self.field_pid == Some(app.pid))
        })
        .unwrap_or(false)
    }

    fn non_suggestion_focused(&self) -> bool {
        #[cfg(test)]
        if self.test_non_suggestion_focused {
            return true;
        }
        self.app().is_some_and(|app| windows::own_non_suggestion_window_focused(&app))
    }

    /// Native placement inputs for the compact window, kept in one seam so
    /// headless tests can run the whole open path with scripted values: the
    /// state mutation in `open_compact` stays production code, only these
    /// live window reads are replaced.
    fn compact_placement(&self, field_frame: (f64, f64, f64, f64)) -> CompactPlacement {
        #[cfg(test)]
        if let Some(placed) = self.test_placement {
            return placed;
        }
        #[cfg(test)]
        assert!(self.app.is_some(), "headless placement must be scripted");
        let badge = self.app().and_then(|app| windows::badge_dot_rect(&app)).unwrap_or(field_frame);
        let visible = self.field.as_ref().and_then(geometry::geometry).and_then(|current| current.visible);
        let asked = self.compact_words.and_then(|(start, end)| self.words_zone(start, end));
        let caret = self
            .field
            .as_ref()
            .filter(|_| asked.is_none())
            .and_then(|field| {
                let index = field.selection.map(|(location, length)| location + length)?;
                let line = geometry::line_for_index(field, index)?;
                let (start, length) = geometry::range_for_line(field, line)?;
                geometry::bounds_for_range(field, start, length.max(1))
            })
            .and_then(|line| caret_zone(line, visible))
            .or(asked)
            .or_else(|| visible.map(|rect| Rect { height: 20.0, ..rect }))
            .map(|rect| (rect.x, rect.y, rect.width, rect.height))
            .unwrap_or(badge);
        let screen =
            geometry::screens().into_iter().next().unwrap_or(Rect { x: 0.0, y: 0.0, width: 1440.0, height: 900.0 });
        CompactPlacement { badge, caret, screen: (screen.x, screen.y, screen.width, screen.height) }
    }

    /// The box around the words from `start` to `end` of the checked text, over
    /// all their lines on screen.
    fn words_zone(&self, start: usize, end: usize) -> Option<Rect> {
        let field = self.field.as_ref()?;
        let (start, end) = PositionMap::new(&field.value).raw_range(start, end)?;
        let offset = field.slice.unwrap_or(0);
        geometry::Pass::new(field)
            .lines(start + offset, end + offset)
            .into_iter()
            .filter(|rect| rect.width > 0.0 && rect.height > 0.0)
            .reduce(|a, b| {
                let (x, y) = (a.x.min(b.x), a.y.min(b.y));
                Rect {
                    x,
                    y,
                    width: (a.x + a.width).max(b.x + b.width) - x,
                    height: (a.y + a.height).max(b.y + b.height) - y,
                }
            })
    }

    /// Scripted focus input for headless tests, the live accessibility read
    /// in production. Lets tests drive the real `finish_second_probe` and
    /// `check_locally` reads without touching the system.
    fn read_focus(&mut self) -> Focus {
        #[cfg(test)]
        if self.app.is_none() {
            return self.test_focus_queue.pop_front().expect("headless focus must be scripted");
        }
        geometry::read_focus()
    }

    /// The observed source pid: the live observer subscription in production,
    /// a scripted pid in headless tests (which never subscribe to the native
    /// observer).
    fn observed_pid(&self) -> Option<i32> {
        #[cfg(test)]
        if let Some(pid) = self.test_observed_pid {
            return Some(pid);
        }
        self.observed.as_ref().map(|(pid, _)| *pid)
    }

    /// Fresh metadata gate for a missing focus: asked directly, never through
    /// the per-event cached verdict, so a Nothing read after an allowed
    /// event cannot bypass a password, a lock, a revoked permission, a
    /// switched-off check or a switched-off source app. Reads metadata only,
    /// never the retained text.
    fn fresh_writing_allowed(&self, app_name: &str) -> bool {
        self.with_state(|state| Self::surface_allowed(state, app_name)).unwrap_or(false)
    }

    /// Whether an empty, unreadable or nil focus must keep the saved field,
    /// panel and card: gloss's own window holds the key, a real suggestion
    /// session was retained before, and the front is still the confirmed
    /// source app or gloss itself. A bounded pending suggestion-surface press
    /// also keeps a source front (our own click reads back as an empty source
    /// focus before the async command arrives). A merely open flag without
    /// the key never preserves, and an unconfirmed or third-party front never
    /// does either.
    fn preserve_missing_focus(&self) -> bool {
        if self.field.is_none() || self.source_check() != Some(true) || self.non_suggestion_focused() {
            return false;
        }
        let session = self.compact_open || self.hover.open_token().is_some() || self.cards.open_token().is_some();
        let pending = badge_dragging() || self.badge_press_at.is_some_and(|at| at.elapsed() <= BADGE_PRESS_WINDOW);
        self.with_state(|state| {
            let Some(frontmost) = state.platform.focused_app() else { return false };
            let own_front = state.platform.is_own_app(frontmost);
            let source_front = self.field_pid == Some(frontmost.pid);
            (own_front || source_front)
                && ((self.own_key_now() && session)
                    || (own_front && (self.compact_open || pending))
                    || (source_front && pending))
        })
        .unwrap_or(false)
    }

    /// Whether a source-side empty focus is the transient read after a badge
    /// interaction. This is deliberately narrower than the general session
    /// preservation path: it never keeps a known unreadable target, an
    /// unverified source, or a different frontmost app.
    fn badge_return_deadline(&self, now: Instant) -> Option<Instant> {
        let until = badge_focus_return_until().filter(|until| now < *until)?;
        if self.field.is_none() || self.source_check() != Some(true) || self.non_suggestion_focused() {
            return None;
        }
        self.with_state(|state| {
            let frontmost = state.platform.focused_app()?;
            (!state.platform.is_own_app(frontmost) && self.field_pid == Some(frontmost.pid)).then_some(until)
        })
        .flatten()
    }

    fn take_focus(&mut self, focus: Focus, app_name: &str) {
        match focus {
            Focus::Field(field) => self.take_field(field, app_name),
            Focus::Unreadable { frame, text_role } => self.take_missing_focus(app_name, Some((frame, text_role))),
            Focus::Nothing => self.take_missing_focus(app_name, None),
        }
    }

    /// The frontmost app reports an empty, unreadable or nil focus behind a
    /// browser (or nowhere at all). The fresh metadata gate runs first: a
    /// denied surface is a hard privacy boundary and clears everything
    /// through the security path (no badge may survive on it). An allowed
    /// plain loss hides with `focus-lost` but keeps session sentence memory;
    /// an allowed loss while gloss's own window holds the key keeps the saved
    /// field, panel and card untouched.
    fn take_missing_focus(&mut self, app_name: &str, unreadable: Option<(Option<Rect>, bool)>) {
        if !self.fresh_writing_allowed(app_name) {
            // Unreadable covers a known non-text target or a refused field
            // fallback; secure fields still return Nothing and are never
            // read. A hard denial clears everything, including the observed
            // app, the front record and every pending check; an
            // extension-owned or learner-disabled surface only detaches,
            // keeping the session memory.
            self.denied_clear();
            return;
        }
        // Our own press on a suggestion surface (badge, card, panel) reads
        // back as an empty source focus before the async command arrives: a
        // validated press keeps the field, frame and compact, and the native
        // identity check (never focus, never coordinates) tells it apart
        // from a real focus loss.
        if self.validated_badge_press(Instant::now()) {
            return;
        }
        if self.preserve_missing_focus() {
            return;
        }
        if unreadable.is_none()
            && let Some(until) = self.badge_return_deadline(Instant::now())
        {
            self.badge_return_recheck_at = Some(until);
            return;
        }
        // The fresh metadata gate allowed this ordinary focus loss. Detach
        // the field below, but retain text-keyed session answers and
        // dismissals so returning to unchanged text needs no model request.
        // Denied and secure surfaces take the hard `security_clear` path.
        let (frame, text_role) = unreadable.unwrap_or((None, false));
        let lost = self.field.is_some().then_some(self.field_pid).flatten();
        self.clear_current_field(CompactHideReason::FocusLost);
        let front = self.with_state(|state| state.platform.focused_app().map(|app| app.pid)).flatten();
        if let Some(pid) = lost.filter(|pid| unreadable.is_none() && front == Some(*pid)) {
            self.arm_focus_retry(pid, 0, Instant::now());
        }
        if text_role && self.level() == Some(Level::C) {
            self.show_unavailable(frame);
        }
    }

    /// Installs the observer for `pid`. False while the app does not accept it.
    fn observe_app(&mut self, pid: i32) -> bool {
        #[cfg(test)]
        if self.app.is_none() {
            let accepted = self.test_observe_answers.pop_front().unwrap_or(true);
            self.test_observed_pid = accepted.then_some(pid);
            return accepted;
        }
        if let Some((_, old)) = self.observed.take()
            && let Some(app) = self.app()
        {
            drop_on_main(&app, old);
        }
        let sender = self.sender.clone();
        let source_app = self.app();
        self.observed = observer::observe(pid, move |notice, element| {
            if matches!(notice, Notice::AppDeactivated | Notice::FocusChanged)
                && let Some(app) = source_app.as_ref()
                && let Some((x, y, number)) = windows::capture_badge_press_at_activation(app)
            {
                events::note_local_press(x, y, number);
            }
            let _ = sender.send(Event::Notice(pid, notice, Some(element)));
        })
        .map(|observation| (pid, observation));
        self.observed.is_some()
    }

    fn watch_app(&mut self, pid: i32) {
        // Security surfaces are never observed, even when asked directly.
        // Owned or disabled surfaces only detach, keeping session memory.
        if self.reading_is_blocked() {
            self.denied_clear();
            return;
        }
        let waiting = self.observe_retry.take().filter(|retry| retry.pid == pid);
        if self.observe_app(pid) {
            let name = self.with_state(|state| state.platform.app_name(platform::FocusedApp { pid })).flatten();
            log::info!("[gloss] as-you-type: observing pid {pid} program={:?}", name.unwrap_or_default());
        } else {
            if waiting.is_none() {
                let name = self.with_state(|state| state.platform.app_name(platform::FocusedApp { pid })).flatten();
                log::warn!(
                    "[gloss] as-you-type: waiting for pid {pid} program={:?}, it does not accept an observer yet",
                    name.unwrap_or_default()
                );
            }
            self.observe_retry = Some(waiting.unwrap_or_else(|| ObserveRetry::new(pid, 0, Instant::now())));
        }
        let same_app = self.front.as_ref().is_some_and(|front| front.pid == pid);
        let identity = self.identify_app(pid);
        // Electron builds its accessibility tree only when an assistive app
        // asks for it, as its documentation describes. An app that is still
        // starting may refuse, so it is asked until it agrees.
        if identity.electron && !self.manual.contains(&pid) {
            let accepted = geometry::enable_manual_accessibility(pid);
            if accepted {
                self.manual.insert(pid);
            }
            if accepted || !same_app {
                log::info!("[gloss] as-you-type: asked {} for its accessibility tree ({accepted})", identity.name);
            }
        }
        let key = AppKey { bundle: identity.bundle.clone(), version: identity.version.clone() };
        self.note_front_place(&identity);
        // Another attempt for the same app keeps its running warmup.
        if !same_app {
            self.second_probe = None;
            self.probed_at = None;
        }
        self.front = Some(FrontApp { pid, identity, key });
    }

    /// Another attempt to observe an app that was not ready. Only the app in
    /// front is asked; one that left or quit ends the attempts, and its next
    /// activation starts them again.
    fn retry_observe(&mut self, now: Instant) {
        let Some(retry) = self.observe_retry.take() else { return };
        let front = self.with_state(|state| state.platform.focused_app().map(|app| app.pid)).flatten();
        if front != Some(retry.pid) || self.observed_pid() == Some(retry.pid) {
            return;
        }
        // Armed before the refresh, which clears it once the observer is in.
        self.observe_retry = Some(retry.next(now));
        self.refresh();
    }

    /// Headless tests name the app from the stub platform.
    fn identify_app(&self, pid: i32) -> AppIdentity {
        #[cfg(test)]
        if self.app.is_none() {
            let name = self
                .with_state(|state| state.platform.app_name(crate::platform::FocusedApp { pid }))
                .flatten()
                .unwrap_or_default();
            return AppIdentity { name, bundle: format!("test.{pid}"), version: "1".into(), electron: false };
        }
        geometry::app_identity(pid)
    }

    /// Remembers the watched app's badge place key, and refreshes the menu
    /// bar menu when it changed (its "Reset badge position" row follows the
    /// app). Browsers are keyed per app: the reader does not read the page
    /// address, so no site is known here.
    fn note_front_place(&self, identity: &AppIdentity) {
        let place = super::badge_anchor::place_key(&identity.bundle, None).map(|key| (identity.name.clone(), key));
        let changed = {
            let mut front = lock(&FRONT_PLACE);
            let changed = *front != place;
            *front = place;
            changed
        };
        if changed && let Some(app) = self.app() {
            crate::tray::refresh(&app);
        }
    }

    fn level(&self) -> Option<Level> {
        let front = self.front.as_ref()?;
        lock(&LEVELS).get(&front.key)
    }

    /// Probes the app at its first focus (and after its update, which is a
    /// new version key). An app on level C is probed again once a field of it
    /// can be read.
    fn maybe_probe(&mut self, focus: &Focus, read_time: Duration, activated: bool) {
        if self.reading_is_blocked() {
            self.denied_clear();
            return;
        }
        let Some(front) = self.front.as_ref() else { return };
        let stored = lock(&LEVELS).get(&front.key);
        let due = (activated && front.identity.electron)
            || match stored {
                None => true,
                Some(Level::C) => matches!(focus, Focus::Field(_)),
                // Asked again now and then: the field that had no positions
                // is often not the one in use now.
                Some(Level::B) => {
                    matches!(focus, Focus::Field(_))
                        && self.probed_at.is_none_or(|at| at.elapsed() >= probe::NO_LINES_RECHECK)
                }
                Some(Level::A) => false,
            };
        if !due || self.second_probe.as_ref().is_some_and(|pending| pending.pid == front.pid) {
            return;
        }
        self.probed_at = Some(Instant::now());
        let (verdict, timings) = probe_focus(focus, read_time);
        // A saved A seeds the activation series: the seeded first verdict
        // keeps the store at A through every later combine, so an early
        // empty or unreadable tree never lowers it. Without a saved A the
        // read is used as is, so bounded retries and garbage demotion keep
        // working. A stored A is only probed on activation, so the seed is
        // inherently activation-scoped.
        let recorded = probe::warmup_verdict(probe::warmup_floor(stored), verdict);
        self.record(recorded, &timings);
        // A blank text of a built field is no delay: the first letter brings
        // the next read.
        let only_blank = !activated && matches!(focus, Focus::Field(field) if is_blank_editor(&field.value));
        if !only_blank && probe::warmup_needs_retry(verdict, front.identity.electron, true, 0) {
            self.second_probe = Some(SecondProbe {
                at: Instant::now() + probe::warmup_retry_delay(0).expect("first warmup delay"),
                pid: front.pid,
                first: recorded,
                attempt: 0,
            });
        }
    }

    fn finish_second_probe(&mut self) {
        let Some(pending) = self.second_probe.take() else { return };
        if self.reading_is_blocked() {
            self.denied_clear();
            return;
        }
        // Reader history does not establish current focus. A timer must
        // never read gloss's own window or a different foreground app.
        let current_pid = self.with_state(|state| state.platform.focused_app().map(|app| app.pid)).flatten();
        if self.front.as_ref().map(|front| front.pid) != Some(pending.pid) || current_pid != Some(pending.pid) {
            return;
        }
        let started = Instant::now();
        let focus = self.read_focus();
        let (second, timings) = probe_focus(&focus, started.elapsed());
        let combined = probe::combine(pending.first, second);
        self.record(combined, &timings);
        let name = self.front.as_ref().map(|front| front.identity.name.clone()).unwrap_or_default();
        let attempt = pending.attempt + 1;
        if probe::warmup_needs_retry(second, true, true, attempt) {
            self.second_probe = Some(SecondProbe {
                at: Instant::now() + probe::warmup_retry_delay(attempt).expect("bounded warmup delay"),
                pid: pending.pid,
                first: combined,
                attempt,
            });
        } else if matches!(focus, Focus::Nothing) && probe::empty_focus_has_no_target(true, attempt) {
            log::info!("[gloss] probe-warmup result=no-focused-target");
        }
        self.take_focus(focus, &name);
        // An empty field had no badge while the app still built its text.
        if self.field.as_ref().is_some_and(|field| field.value.trim().is_empty()) {
            self.show_badge_state("probe-level");
        }
        self.draw_known_marks();
    }

    /// Draws the marks that were found while the app had no lines yet.
    fn draw_known_marks(&mut self) {
        if self.level() == Some(Level::A) && !self.marks.is_empty() && !self.lines.has_marks() {
            let actions = self.lines.counted(true);
            self.apply(actions, "probe-level");
        }
    }

    fn record(&self, verdict: Verdict, timings: &[(&'static str, Duration)]) {
        let Some(front) = self.front.as_ref() else { return };
        match verdict {
            Verdict::Level(level) => {
                lock(&LEVELS).record(front.key.clone(), level);
                log::info!("{}", probe::log_line(&front.identity.name, &front.identity.version, level, timings));
            }
            Verdict::Retry => {}
        }
    }

    fn take_field(&mut self, field: TextField, app_name: &str) {
        if !self.writing_access_allowed() {
            self.denied_clear();
            return;
        }
        // Settings come through the reader's state seam, so headless tests run
        // this same body instead of returning before the return latch logic.
        let Some(settings) = self.with_state(|state| state.settings()) else { return };
        self.privacy_clear_logged = false;
        let now = Instant::now();
        self.badge_return_recheck_at = None;
        let same_element = self.field.as_ref().and_then(|current| same_field_element(current, &field));
        let same_field = same_element == Some(true);
        let editable_changed =
            same_field && self.field.as_ref().is_some_and(|current| current.editable != field.editable);
        let check_focus_changed = !same_field || editable_changed;
        self.hide_context.same_element = same_element;
        // The watcher holds the text it last checked; before any record exists
        // the retained field is the text the learner left, so an edit is still
        // seen on the first read after a return.
        let previous =
            self.field.as_ref().filter(|_| same_field && field.editable && !editable_changed).map(|current| {
                with_watcher(|watcher| {
                    watcher
                        .field
                        .as_ref()
                        .filter(|watched| watched.token == current.token)
                        .map(|watched| watched.value.clone())
                })
                .unwrap_or_else(|| current.value.clone())
            });
        let text_changed = previous.as_ref().is_some_and(|previous| previous != &field.value);
        // A read of the same, unchanged field is not a change: the badge
        // return must survive it, because the source's own activation read
        // can land before or after the confirmed source press.
        if check_focus_changed || text_changed {
            BADGE_RETURN_ARMED.store(false, std::sync::atomic::Ordering::SeqCst);
            set_badge_focus_return(None);
        }
        if !same_field {
            log::info!(
                "[gloss] as-you-type: focus on a text field ({} chars, editable {}, part of a long text {})",
                field.value.chars().count(),
                field.editable,
                field.slice.is_some()
            );
        }
        let actions = with_watcher(|watcher| {
            update_focus(watcher, field.editable.then(|| (field.value.clone(), field.token)), now)
        });
        // Every keystroke restarts the model pause; the schedule answers
        // after the local check for the same text completes. A fresh focus
        // on a nonempty field arms the model too, so the first text never
        // waits for a keystroke that never comes. Focus changes and clears
        // only detach the pause: answers and requests in session memory stay.
        #[cfg(test)]
        if self.app.is_none() {
            let mut schedule = lock(&MODEL);
            let previous_token = self.field.as_ref().map(|field| field.token);
            if field.editable {
                apply_focus_pause(
                    &mut schedule,
                    previous_token.filter(|_| check_focus_changed),
                    !check_focus_changed,
                    text_changed,
                    field.token,
                    &field.value,
                    now,
                );
            } else if let Some(token) = previous_token {
                schedule.detach(token);
            }
        }
        let lease_changed = self.field.as_ref().is_some_and(|current| current.token != field.token);
        if check_focus_changed || text_changed || lease_changed {
            self.with_state(crate::text_epoch::clear_authorizations);
            if let (Some(app), Some(current)) = (self.app(), self.field.as_ref()) {
                let _ = app.emit_to("settings", "automatic-check-detach", current.token);
            }
            self.check_started = now;
            self.check_trigger = self.hide_context.trigger.unwrap_or("field-read");
            self.check_origin = if text_changed { CheckOrigin::Typing } else { CheckOrigin::Focus };
            self.projection_sequence = 0;
            self.overlay_check_show = None;
        }
        if check_focus_changed {
            self.projection = None;
            self.local_wait = None;
            self.model_wait = None;
            *lock(&BADGE_TIMING) = None;
        }
        if let Some(previous) = previous.as_ref().filter(|_| text_changed) {
            let can_rebase = self.field.as_ref().is_some_and(|current| current.slice == field.slice)
                && !field.value.trim().is_empty()
                && field.value.chars().count() <= MAX_CHARS;
            if let Some(projection) = self.projection.as_mut().filter(|_| can_rebase) {
                projection.retain_after_edit(
                    &crate::text::normalize(previous),
                    &crate::text::normalize(&field.value),
                    &mut self.suggestions,
                );
                // Bulk verification belongs to the full previous document.
                projection.fixable_ids.clear();
            } else {
                self.projection = None;
                self.suggestions.clear();
            }
        }
        // A slice that moved with scrolling is not an edit by the learner.
        if let Some(previous) = previous.filter(|previous| previous != &field.value)
            && field.slice.is_none()
        {
            crate::writing::observe_text_change(field.token, &previous, &field.value, app_name, &settings);
        }
        if let Some((_, observation)) = self.observed.as_mut() {
            observation.set_value_target(Some(field.token));
        }
        keep_field(&field);
        self.focus_retry = None;
        self.field = Some(field);
        self.field_pid = self.front.as_ref().map(|front| front.pid);
        // A new field captures its source window before anything is drawn.
        if !same_field {
            self.source_retry_attempts = 0;
            self.source_window = self.front.as_ref().and_then(|front| self.capture_source(front.pid));
        }
        if self.field.as_ref().is_some_and(|field| field.dom_backed) {
            self.ownership_retry.after(now, OWNERSHIP_RECHECK);
        } else {
            self.ownership_retry = PrivacyRetry::default();
        }
        let line_actions = if check_focus_changed {
            self.marks.clear();
            self.suggestions.clear();
            self.layout = Layout::default();
            self.frame_key = None;
            self.close_card_state(CompactHideReason::SourceFieldChanged);
            self.lines.focused()
        } else if text_changed {
            self.marks = marks_for(&self.field.as_ref().expect("retained field").value, &self.suggestions);
            self.layout = Layout::default();
            {
                let fx = self.hover.typed();
                self.apply_hover_with_reason(&fx, "source-edited");
            }
            self.close_card_state(CompactHideReason::SourceEdited);
            if !self.lines.is_front() {
                let _ = self.lines.back();
            }
            self.lines.counted(self.level() == Some(Level::A) && !self.marks.is_empty())
        } else if !self.lines.is_front() {
            self.lines.back()
        } else {
            // The same, unchanged text: nothing is taken down. Marks that are
            // not on screen (a refused draw) are measured again right away.
            self.lines.refocused()
        };
        self.apply(line_actions, if text_changed { "source-edited" } else { "source-field-changed" });
        if self.field.as_ref().is_some_and(|field| field.value.trim().is_empty()) {
            self.local_wait = None;
            self.model_wait = None;
        } else if self.projection.is_none() && with_watcher(|watcher| watcher.due_at()).is_some() {
            // Nothing is known about this text yet: the ring runs from now on.
            self.local_wait = Some(now + LOCAL_RESULT_LIMIT);
        }
        if check_focus_changed {
            self.badge_due_at = Some(now + BADGE_SETTLE);
            if self.local_wait.is_some() {
                *lock(&BADGE_TIMING) = Some(BadgeTiming {
                    entered: self.turn_started,
                    read_ms: self.turn_started.elapsed().as_millis(),
                    asked: false,
                    ring_ms: None,
                });
            }
        }
        for action in actions {
            if action != Action::HideBadge {
                self.run_action(action);
            } else if check_focus_changed {
                // The badge of the field before; the new one is due soon.
                self.set_badge(None, "source-field-changed");
            } else {
                self.show_badge_state("source-edited");
            }
        }
    }

    /// Global pointer motion and local webview boundary events enter here.
    fn pointer_moved(&mut self, x: f64, y: f64) {
        self.pointer_moved_at(x, y, Instant::now());
    }

    fn pointer_moved_at(&mut self, x: f64, y: f64, now: Instant) {
        if badge_dragging() {
            return;
        }
        let effects = if self.hover.open_token().is_some() {
            let inside = self.hover_word.is_some_and(|word| {
                underlines::word_contains(word, x, y)
                    || self
                        .visible_card_frame(word)
                        .is_some_and(|card| super::hover::over_card_or_gap(word, card, x, y))
            });
            if inside {
                self.hover_exit_point = None;
                self.hover.pointer_entered_card()
            } else {
                self.hover_exit_point = Some((x, y));
                self.hover.pointer_moved(None, now)
            }
        } else {
            let target = underlines::hit_test(&self.layout, x, y).filter(|line| line.fix < self.suggestions.len());
            self.hover_word = target.map(|line| line.word);
            self.hover.pointer_moved(target.map(|line| line.fix as u64), now)
        };
        self.apply_hover(&effects);
    }

    fn visible_card_frame(&self, word: Rect) -> Option<Rect> {
        #[cfg(test)]
        if self.app.is_none() {
            return self.test_card_frame;
        }
        windows::card_pointer_frame(word)
    }

    fn apply_hover(&mut self, effects: &[HoverEffect]) {
        self.apply_hover_with_reason(effects, "hover-exit");
    }

    fn poll_hover(&mut self, now: Instant) {
        if let Some(effect) = self.hover.poll(now) {
            let next = self.hover_exit_point;
            self.apply_hover(&[effect]);
            if effect == HoverEffect::CloseCard
                && let Some((x, y)) = next
            {
                self.pointer_moved_at(x, y, now);
            }
        }
    }

    fn apply_hover_with_reason(&mut self, effects: &[HoverEffect], reason: &'static str) {
        for effect in effects {
            match effect {
                HoverEffect::OpenCard(token) => self.open_card(*token),
                HoverEffect::CloseCard => self.close_card(reason),
                HoverEffect::StartOpenTimer(_) | HoverEffect::StartCloseTimer(_) | HoverEffect::CancelTimer => {}
            }
        }
    }

    fn open_card(&mut self, token: u64) {
        // The card points at a word of a window that is not verified: no card.
        if self.source_check() != Some(true) {
            self.close_card("unverified-source");
            return;
        }
        let Some((index, measured_word)) = card_target(&self.layout, &self.suggestions, token) else {
            self.close_card("missing-anchor");
            return;
        };
        let word = self.hover_word.unwrap_or(measured_word);
        let Some(view) = self.card_model(index, token) else {
            self.close_card("missing-row");
            return;
        };
        for effect in self.cards.opened(token) {
            let _ = effect;
        }
        let groups = self.sentence_groups();
        let highlight =
            groups.iter().find(|group| group.fixes.contains(&index)).and_then(|group| self.sentence_overlay(group));
        if let Some(app) = self.app() {
            let screens = geometry::screens();
            let screen = screens
                .iter()
                .copied()
                .find(|screen| {
                    let x = word.x + word.width / 2.0;
                    let y = word.y + word.height / 2.0;
                    x >= screen.x && x < screen.x + screen.width && y >= screen.y && y < screen.y + screen.height
                })
                .or_else(|| screens.first().copied())
                .unwrap_or(Rect { x: 0.0, y: 0.0, width: 1440.0, height: 900.0 });
            let show = self.window_show("card-open");
            self.run_on_main(move || {
                windows::show_card(
                    &app,
                    &view,
                    (word.x, word.y, word.width, word.height),
                    (screen.x, screen.y, screen.width, screen.height),
                    show,
                );
            });
        }
        // The hovered words get a soft background in the colour of their line;
        // the underlines stay drawn on top of it. Drawn through the shared seam so a later
        // takedown always reaches it.
        if let Some((frame, highlights, lines)) = highlight {
            self.show_overlay(frame, highlights, lines);
        }
    }

    /// The current suggestions grouped by sentence over the checked
    /// (normalized) text, without the dismissed ones.
    fn sentence_groups(&self) -> Vec<SentenceGroup> {
        if self.projection.is_some() {
            return self
                .resolved_rows()
                .into_iter()
                .map(|row| SentenceGroup {
                    start: row.start,
                    end: row.end,
                    fixes: row.members,
                    #[cfg(test)]
                    parts: Vec::new(),
                    corrected: row.row.suggestion["sentenceCorrected"]
                        .as_str()
                        .or_else(|| row.row.suggestion["replacement"].as_str())
                        .unwrap_or("")
                        .to_owned(),
                })
                .collect();
        }
        #[cfg(test)]
        if self.app.is_none() {
            if let Some(field) = self.field.as_ref() {
                let text = crate::text::normalize(&field.value);
                return sentence_groups(&text, &self.suggestions, |suggestion| self.cards.is_dismissed(&suggestion.id));
            }
        }
        Vec::new()
    }

    fn resolved_rows(&self) -> Vec<ResolvedRow<'_>> {
        let (Some(field), Some(projection)) = (self.field.as_ref(), self.projection.as_ref()) else {
            return Vec::new();
        };
        let text = crate::text::normalize(&field.value);
        projection
            .resolve(&text, &self.suggestions)
            .into_iter()
            .filter(|row| row.members.iter().all(|index| !self.cards.is_dismissed(&self.suggestions[*index].id)))
            .collect()
    }

    fn check_pending(&self) -> bool {
        if let Some(projection) = self.projection.as_ref() {
            return projection.pending;
        }
        #[cfg(test)]
        if self.app.is_none() {
            return self.field.as_ref().is_some_and(|field| lock(&MODEL).pending_for(field.token, &field.value));
        }
        false
    }

    /// Whether any part of the check still runs: the ring of the badge, and
    /// the window that must not call an unchecked text good.
    fn still_checking(&self) -> bool {
        self.local_wait.is_some() || self.check_pending()
    }

    fn card_model(&self, index: usize, token: u64) -> Option<String> {
        if let Some(row) = self.resolved_rows().into_iter().find(|row| row.members.contains(&index)) {
            return Some(
                serde_json::json!({
                    "token": token,
                    "suggestion": row.view(index),
                    "providerPauseUntil": self.provider_pause_until_ms,
                    "providerPauseFallbackConfigured": self.provider_pause_fallback_configured,
                    "problem": crate::problem::json(),
                })
                .to_string(),
            );
        }
        #[cfg(test)]
        if self.app.is_none() && self.projection.is_none() {
            let groups = self.sentence_groups();
            let group = groups.iter().find(|group| group.fixes.contains(&index));
            return Some(card_json_with_pause(
                &self.suggestions,
                self.suggestions.get(index)?,
                token,
                group,
                self.check_pending(),
                self.provider_pause_until_ms,
                self.provider_pause_fallback_configured,
            ));
        }
        None
    }

    /// One info line per accepted published list, including an empty one.
    /// `titles` names only the fixed row types. The raw field text, provider
    /// reasons, context and replacement values are never logged, also with
    /// `GLOSS_DEBUG_ROWS=1`.
    fn log_published_suggestions(&self, rows: &[ResolvedRow<'_>]) {
        let fix_all = self.fixable_row_ids(rows).len();
        let titles: Vec<_> = rows.iter().map(|row| published_row_title(row.row)).collect();
        let titles = serde_json::json!(titles);
        let count = rows.len();
        log::info!("[gloss] suggestions-published rows={count} fix_all={fix_all} titles={titles}");
    }

    /// The fixable projection ids that still resolve to a visible, not
    /// checking row. The compact list and the publish log share this exact
    /// predicate so their `fix_all` never disagree.
    fn fixable_row_ids(&self, rows: &[ResolvedRow<'_>]) -> Vec<&String> {
        self.projection
            .iter()
            .flat_map(|projection| projection.fixable_ids.iter())
            .filter(|id| rows.iter().any(|row| row.row.id == **id && !row.checking()))
            .collect()
    }

    fn compact_model(&self, failed: Option<&str>, write_refusal: Option<&str>) -> String {
        let token = self.field.as_ref().map_or(0, |field| field.token);
        #[cfg(test)]
        if self.app.is_none() && self.projection.is_none() {
            return with_write_refusal(
                compact_json_with_pause(
                    &self.suggestions,
                    &self.sentence_groups(),
                    0,
                    token,
                    failed,
                    self.still_checking(),
                    self.provider_pause_until_ms,
                    self.provider_pause_fallback_configured,
                ),
                write_refusal,
            );
        }
        let rows = self.resolved_rows();
        let items: Vec<_> = rows.iter().filter_map(|row| row.members.first().map(|&index| row.view(index))).collect();
        let fix_all = self.fixable_row_ids(&rows);
        serde_json::json!({
            "token": token,
            "items": items,
            "index": 0,
            "total": items.len(),
            "fixAll": fix_all,
            "failed": failed,
            "writeRefusal": write_refusal,
            "checking": self.still_checking(),
            "aiWaits": self.projection.as_ref().is_some_and(|projection| projection.ai_waits),
            "notChecked": self.projection.as_ref().and_then(|projection| projection.not_checked.as_deref()),
            "heldBack": self.projection.as_ref().is_some_and(|projection| projection.held_back),
            "providerPauseUntil": self.provider_pause_until_ms,
            "providerPauseFallbackConfigured": self.provider_pause_fallback_configured,
            "problem": crate::problem::json(),
        })
        .to_string()
    }

    /// The overlay frame, the tinted rectangles of `group`'s sentence (one per
    /// visual line, asked the same way as the underlines) and the current
    /// underlines, all in the overlay window's own coordinates.
    fn sentence_overlay(&self, group: &SentenceGroup) -> Option<(Rect, Vec<overlay::Highlight>, Vec<overlay::Line>)> {
        #[cfg(test)]
        if let Some(frame) = self.test_sentence_frame {
            return Some((frame, vec![overlay::Highlight { rect: frame, tone: self.group_tone(group) }], Vec::new()));
        }
        let field = self.field.as_ref()?;
        let window = geometry::geometry(field)?.visible?;
        let (start, end) = PositionMap::new(&field.value).raw_range(group.start, group.end)?;
        let offset = field.slice.unwrap_or(0);
        let tone = self.group_tone(group);
        let highlights = geometry::Pass::new(field)
            .lines(start + offset, end + offset)
            .into_iter()
            .filter(|rect| rect.width > 0.0 && rect.height > 0.0)
            .map(|rect| overlay::Highlight { rect: underlines::in_window(window, rect), tone })
            .collect();
        let lines = self
            .layout
            .lines
            .iter()
            .map(|line| overlay::Line { rect: underlines::in_window(window, line.rect), tone: line.tone })
            .collect();
        Some((underlines::to_appkit(window, geometry::main_screen_height()), highlights, lines))
    }

    /// Hides the hover card with a cause-specific static code. The native
    /// helper logs the actual hide once, so this path logs nothing itself.
    fn close_card(&mut self, reason: &'static str) {
        self.hover = Hover::default();
        self.hover_word = None;
        self.hover_exit_point = None;
        #[cfg(test)]
        {
            self.last_card_hide = Some(reason);
        }
        for effect in self.cards.closed() {
            let _ = effect;
        }
        let app = self.app();
        let hide = self.hide_context.reason(reason);
        self.run_on_main(move || {
            let Some(app) = app else { return };
            windows::hide_card(&app, hide);
            let _ = app.emit_to("card", "card-hide", ());
        });
        // A privacy clear takes everything down without remeasuring the
        // retained source. Other card closes redraw the plain underlines.
        if reason != CompactHideReason::Privacy.as_str() {
            self.measure();
        }
    }

    /// App activation: own badge/panel activation never closes; a real
    /// switch to another app closes with `other-app`; returning to the source
    /// closes as a return to editing. A nonactivating panel keeps the source
    /// frontmost, so an own key window counts as own activation too.
    fn activated(&mut self) {
        if !self.compact_open {
            self.refresh_with_probe(true);
            return;
        }
        let own_key = self.own_key_now();
        let Some((frontmost, own_app)) = self
            .with_state(|state| {
                state.platform.focused_app().map(|frontmost| (frontmost, state.platform.is_own_app(frontmost)))
            })
            .flatten()
        else {
            return;
        };
        // An own key window counts as own activation only while the front is
        // still the confirmed source (or gloss itself, covered above): a
        // third-party front must close even with a stale key signal.
        let kind = if own_app || (own_key && self.compact_source_pid == Some(frontmost.pid)) {
            ActivationKind::OwnFront
        } else if self.compact_source_pid == Some(frontmost.pid) {
            ActivationKind::SourceFront
        } else {
            ActivationKind::OtherFront
        };
        if let Some(reason) = compact_policy::activation_closes(kind, self.compact_open) {
            self.close_compact(reason);
            self.refresh_with_probe(true);
        } else if matches!(kind, ActivationKind::OwnFront) {
            if !self.preserve_missing_focus() {
                self.clear_drawn(CompactHideReason::FocusLost);
            }
        } else {
            self.refresh_with_probe(true);
        }
    }

    /// Own app front right now (badge/panel activation): refresh-triggered
    /// caret closes are skipped while gloss is front. An own key window
    /// counts as front too: the nonactivating panel never moves the
    /// frontmost app away from the source.
    fn own_front_now(&self) -> bool {
        if self.own_key_now() {
            return true;
        }
        self.with_state(|state| {
            state.platform.focused_app().is_some_and(|frontmost| state.platform.is_own_app(frontmost))
        })
        .unwrap_or(false)
    }

    /// Snapshot the production policy decides on: front pid observed now,
    /// own pid excluded by the front gate (own front never equals the
    /// observed source), delayed events from an old source fail the gate.
    fn compact_snapshot(&self, _event_pid: i32) -> CompactSnapshot {
        CompactSnapshot {
            compact_open: self.compact_open,
            observed_pid: self.observed_pid(),
            front_pid: self.with_state(|state| state.platform.focused_app().map(|frontmost| frontmost.pid)).flatten(),
            own_pid: None,
            source_token: self.compact_source_token.or_else(|| self.field.as_ref().map(|field| field.token)),
            event_token: self.field.as_ref().map(|field| field.token),
            text_changed: false,
        }
    }

    /// Focus/value/element notices through the production policy helper, so
    /// tests exercise the same decision the reader runs. Own activation and
    /// stale delayed notices never close; a real source edit closes and
    /// refreshes.
    fn notice_field(&mut self, pid: i32, notice: Notice) {
        if !matches!(notice, Notice::FocusChanged | Notice::ValueChanged) {
            return;
        }
        let snap = self.compact_snapshot(pid);
        if self.compact_open && snap.front_pid != snap.observed_pid {
            return;
        }
        // Late source notices arriving while gloss's own window holds the key
        // (a click or typing inside the panel) never close the compact.
        if self.compact_open && self.own_key_now() {
            return;
        }
        // Focus/value notifications can repeat without an edit. The read in
        // refresh compares the actual token/value before closing the window.
        self.refresh();
    }

    /// Destroyed, moved or resized source geometry: the drawn underlines,
    /// hover card, badge, compact window and field describe a position that
    /// is gone, so they are cleared even while gloss's own key window holds
    /// focus. Delayed value and selection notices keep their own rules.
    fn source_geometry_changed(&mut self, notice: Notice, now: Instant) {
        let kind = match notice {
            Notice::ElementDestroyed => NoticeKind::ElementDestroyed,
            Notice::WindowMoved => NoticeKind::WindowMoved,
            Notice::WindowResized => NoticeKind::WindowResized,
            _ => return,
        };
        let Some(reason) = compact_policy::geometry_closes(kind) else { return };
        if !self.has_drawn_state() {
            return;
        }
        match kind {
            // An app-level subscription also receives destruction of other
            // elements. Only the retained field can close this session.
            // The source window watch covers a closed or replaced window.
            NoticeKind::ElementDestroyed if self.hide_context.same_element != Some(true) => return,
            // An unchanged source window still owns the drawn geometry.
            NoticeKind::WindowMoved | NoticeKind::WindowResized => {
                if self.source_check() != Some(false) {
                    return;
                }
                let actions = self.lines.moved(now);
                self.apply(actions, reason.as_str());
            }
            _ => {}
        }
        self.clear_current_field(reason);
        // Without the key window the source is read again at its new place;
        // with the key held, the next focus or activation picks it up.
        if !self.own_key_now() {
            self.refresh();
        }
    }

    /// Something is drawn or retained for the current field: the field, the
    /// compact window, the underlines or the hover card.
    fn has_drawn_state(&self) -> bool {
        self.field.is_some()
            || self.compact_open
            || self.overlay_shown
            || self.hover.open_token().is_some()
            || self.cards.open_token().is_some()
            || lock(&BADGE_FRAME).is_some()
    }

    /// The source window for `pid`: the native capture in production. Headless
    /// tests have no window to capture; their verdict seam stands in for it.
    fn capture_source(&self, pid: i32) -> Option<windows::windows_source::SourceWindow> {
        #[cfg(test)]
        self.app.as_ref()?;
        windows::windows_source::SourceWindow::capture(pid)
    }

    /// Clears what is drawn when the field is no longer the one in front.
    /// Cache-neutral: the session memory is only detached, never invalidated.
    fn clear_drawn(&mut self, reason: CompactHideReason) {
        if self.has_drawn_state() {
            self.clear_current_field(reason);
        }
    }

    /// The retained source window now: Some(true) unchanged and visible,
    /// Some(false) hidden, minimized, moved or gone, None when no window was
    /// captured for the field (not verified). Reads the source's metadata only.
    fn source_check(&self) -> Option<bool> {
        #[cfg(test)]
        if let Some(valid) = self.test_source_window_valid {
            return Some(valid);
        }
        self.source_window.as_ref().map(|window| window.unchanged_and_visible())
    }

    /// Whether a source snapshot exists for the field (or a headless verdict).
    fn has_source_snapshot(&self) -> bool {
        #[cfg(test)]
        if self.test_source_window_valid.is_some() {
            return true;
        }
        self.source_window.is_some()
    }

    /// Arms the source recheck while something is drawn for the field: the
    /// badge, the card, the compact window or the underlines. Disarms it at
    /// once when nothing is drawn or no snapshot exists.
    fn sync_source_watch(&mut self, now: Instant) {
        let drawn = self.overlay_shown
            || self.compact_open
            || self.hover.open_token().is_some()
            || self.cards.open_token().is_some()
            || lock(&BADGE_FRAME).is_some();
        if !drawn || !self.has_source_snapshot() {
            self.source_watch_at = None;
        } else if self.source_watch_at.is_none() {
            self.source_watch_at = Some(now + SOURCE_RECHECK);
        }
    }

    /// Follows the field while something is drawn for it, or while its badge
    /// waits for a known place.
    fn sync_follow(&mut self, now: Instant) {
        let Some((token, frame)) = self.field.as_ref().map(|field| (field.token, field.frame)) else {
            self.badge_waits_for_place = false;
            self.follow.stop();
            return;
        };
        if self.source_watch_at.is_none() && !self.badge_waits_for_place {
            self.follow.stop();
            return;
        }
        let frame = frame.map(|(x, y, width, height)| Rect { x, y, width, height });
        self.follow.field(token, frame, now);
        if self.badge_waits_for_place {
            self.follow.keep_looking(now);
        }
    }

    fn glance(&mut self, field: &TextField) -> Option<Glance> {
        #[cfg(test)]
        if self.app.is_none() {
            self.test_glances += 1;
            let read = field.frame.map(|(x, y, width, height)| Rect { x, y, width, height });
            return self.test_place.unwrap_or(read.map(|frame| Glance { frame, top: None }));
        }
        geometry::glance(field)
    }

    /// Looks where the field is and brings everything drawn for it along.
    fn look_at_place(&mut self, now: Instant) {
        // A badge in the person's hand stays there; the look comes after it.
        if badge_dragging() {
            self.follow.expect_move(now);
            return;
        }
        let Some(field) = self.field.clone() else { return };
        let seen = self.glance(&field);
        match self.follow.look(seen, now) {
            Step::Same if !self.badge_waits_for_place => return,
            Step::Same => {}
            Step::Scrolled => {
                let actions = self.lines.scrolled(now);
                self.apply(actions, "source-scrolled");
                return;
            }
            Step::Moved => self.leave_old_place(now),
            Step::Lost => {
                self.leave_old_place(now);
                self.hide_badge_until_placed();
                return;
            }
        }
        // The whole window moves: its field is read again once it is still.
        // Until then no place is right for long.
        if self.source_check() == Some(false) {
            self.hide_badge_until_placed();
            if self.badge_waits_for_place && !self.follow.is_moving() {
                self.clear_drawn(CompactHideReason::SourceMoved);
                if !self.own_key_now() {
                    self.refresh();
                }
            }
            return;
        }
        if self.badge_waits_for_place {
            if self.place_badge() {
                self.show_badge_state("field-placed");
            }
        } else if lock(&BADGE_FRAME).is_some() {
            if !self.place_badge() {
                self.wait_for_place();
            } else if let Some(app) = self.app() {
                windows::move_badge(&app);
            }
        }
        self.move_compact();
    }

    /// The field left the place its lines and its hover card were drawn for.
    fn leave_old_place(&mut self, now: Instant) {
        let fx = self.hover.typed();
        self.apply_hover_with_reason(&fx, "field-moved");
        let actions = self.lines.moved(now);
        self.apply(actions, "field-moved");
    }

    /// Better no badge than one on the text. The looks go on and bring it back.
    fn hide_badge_until_placed(&mut self) {
        if lock(&BADGE_FRAME).is_some() {
            self.wait_for_place();
        }
    }

    fn wait_for_place(&mut self) {
        self.set_badge(None, "place-unknown");
        self.badge_waits_for_place = true;
        // Armed again on the next turn if anything else is still drawn.
        self.source_watch_at = None;
    }

    /// The open window with the suggestions stays at its badge.
    fn move_compact(&mut self) {
        let Some(frame) = *lock(&BADGE_FRAME) else { return };
        if !self.compact_open {
            return;
        }
        #[cfg(test)]
        if self.app.is_none() {
            self.test_compact_moves.push(frame);
            return;
        }
        let placed = self.compact_placement(frame);
        let app = self.app();
        self.run_on_main(move || {
            let Some(app) = app else { return };
            windows::move_compact(&app, placed.badge, placed.caret, placed.screen);
        });
    }

    /// The timer's source check. A hidden, minimized, moved or gone source
    /// clears everything drawn for the field; a valid one re-arms the check.
    /// Without a snapshot there is nothing to recheck.
    fn check_source_window(&mut self, now: Instant) {
        self.source_watch_at = None;
        // The drawn field must still belong to the front: a missed activation
        // must not leave a badge or underlines over another app. Only the
        // front's metadata is read, never gloss's own accessibility tree.
        let front = self
            .with_state(|state| state.platform.focused_app().map(|app| (app.pid, state.platform.is_own_app(app))))
            .flatten();
        let left_behind = match front {
            Some((pid, false)) if self.field_pid != Some(pid) => Some(CompactHideReason::OtherApp),
            Some((_, true)) => {
                // Discover a fresh native local press before deciding: the
                // timer must not race the local monitor event behind it.
                self.badge_press_pending(now);
                if !self.preserve_missing_focus() { Some(CompactHideReason::FocusLost) } else { None }
            }
            None => Some(CompactHideReason::FocusLost),
            _ => None,
        };
        if let Some(reason) = left_behind {
            self.clear_drawn(reason);
            return;
        }
        match self.source_check() {
            Some(true) => {
                self.source_watch_at = Some(now + SOURCE_RECHECK);
                if self.app.is_some()
                    && let Some(pid) = self.field_pid
                {
                    crate::platform::window_list::log_covered_surfaces(pid);
                }
            }
            Some(false) => {
                self.clear_drawn(CompactHideReason::SourceChanged);
                if matches!(front, Some((_, false))) && !self.own_key_now() {
                    self.refresh();
                }
            }
            None => {}
        }
    }

    /// Looks again at a window that could not be verified when its badge was
    /// due. The focus is read again first, so the badge only comes back for
    /// the field that is still in front.
    fn retry_source_window(&mut self, now: Instant) {
        let Some(retry) = self.source_retry.take() else { return };
        let Some(token) = self.field.as_ref().map(|field| field.token) else { return };
        let front = self.with_state(|state| state.platform.focused_app().map(|app| app.pid)).flatten();
        if front.is_none() || front != self.field_pid {
            // Between two windows gloss itself can be in front for a moment.
            // The field is kept, so the next look may find it.
            self.arm_source_retry(retry.fixes, now);
            return;
        }
        self.refresh();
        if self.field.as_ref().map(|field| field.token) != Some(token) {
            return;
        }
        if let Some(window) = front.and_then(|pid| self.capture_source(pid)) {
            self.source_window = Some(window);
        }
        if self.source_check() != Some(true) {
            self.arm_source_retry(retry.fixes, now);
            return;
        }
        self.set_badge(Some(retry.fixes), "source-verified");
        let actions = self.lines.counted(self.level() == Some(Level::A) && !self.marks.is_empty());
        self.apply(actions, "source-verified");
    }

    /// Reads the focus again after an empty answer of the app in front. Only
    /// that app is asked, and any field that was found meanwhile ends it.
    fn retry_focus(&mut self, now: Instant) {
        let Some(retry) = self.focus_retry.take() else { return };
        let front = self.with_state(|state| state.platform.focused_app().map(|app| app.pid)).flatten();
        if self.field.is_some() || front != Some(retry.pid) {
            return;
        }
        self.refresh();
        if self.field.is_none() {
            self.arm_focus_retry(retry.pid, retry.attempt + 1, now);
        }
    }

    fn arm_focus_retry(&mut self, pid: i32, attempt: usize, now: Instant) {
        self.focus_retry = FOCUS_RETRY_DELAYS.get(attempt).map(|delay| FocusRetry { at: now + *delay, pid, attempt });
    }

    fn arm_source_retry(&mut self, fixes: usize, now: Instant) {
        self.source_retry =
            SOURCE_RETRY_DELAYS.get(self.source_retry_attempts).map(|delay| SourceRetry { at: now + *delay, fixes });
        if self.source_retry.is_some() {
            self.source_retry_attempts += 1;
        } else {
            log::info!("[gloss] window-show-refused surface=badge reason=unverified-source");
        }
    }

    /// Selection notice: same-field refresh with no new text never closes
    /// the compact (Chromium reposts selection on focus return); a real
    /// edit closes with `source-edited`.
    fn notice_selection(&mut self, pid: i32, now: Instant) {
        let snap = self.compact_snapshot(pid);
        if self.compact_open && snap.front_pid != snap.observed_pid {
            return;
        }
        // Same as `notice_field`: typing inside the key window never closes.
        if self.compact_open && self.own_key_now() {
            return;
        }
        if compact_policy::notice_closes(NoticeKind::SelectionChanged, snap).is_some() {
            let _ = pid;
            self.close_card_state(CompactHideReason::SourceEdited);
        } else if self.own_front_now() {
            return;
        }
        if !self.lines.wants_scroll() {
            return;
        }
        let Some(field) = self.field.as_ref() else { return };
        let Some(current) = geometry::geometry(field) else { return };
        let known_end = field.slice.unwrap_or(0) + field.value.encode_utf16().count();
        if caret_scrolled(self.frame_key.map(|key| key.visible_range), current.visible_range, known_end) {
            let actions = self.lines.scrolled(now);
            self.apply(actions, "source-scrolled");
        }
    }

    /// Position-only click/typing signal through the production policy
    /// helper (`press_closes`, same as the tests): the origin pid captured
    /// at the callback moment AND the still-current front pid must both be
    /// the source, and the capture timestamp orders the event against the
    /// pending press and the raw local record. A queued source press
    /// arriving after own activation (or any switch) never closes the wrong
    /// surface. Own-window presses never close; no field or key content is
    /// read.
    fn source_pressed(&mut self, origin_pid: Option<i32>, at: Instant) {
        // A newer native press can still be waiting behind this source event.
        self.adopt_native_badge_press(Instant::now());
        // Global monitors only report foreign-window events. A stale own
        // key flag cannot turn a captured source press into a panel press.
        let Some((current_pid, current_is_own)) = self.with_state(|state| {
            let current = state.platform.focused_app();
            (
                current.map(|frontmost| frontmost.pid),
                current.is_some_and(|frontmost| state.platform.is_own_app(frontmost)),
            )
        }) else {
            return;
        };
        // A confirmed real input on the field's app ends the bounded press
        // protection even with no compact open: the origin captured at the
        // callback moment and the still-current front agree on the field's
        // pid. Only protection not newer than the input itself is ended,
        // and only the raw record not newer than the input is discarded:
        // a real click can never revive an older own press, and a queued
        // older source event can never erase a newer own interaction.
        let confirmed_source_input = !current_is_own
            && self.field_pid.is_some()
            && origin_pid == self.field_pid
            && self.field_pid == current_pid;
        // A press captured before the newest validated badge press belongs to
        // the interaction before it. Queued late, it must neither close the
        // compact that the badge press just opened nor count as a return.
        if self.badge_press_at.is_some_and(|press| at < press) {
            return;
        }
        if confirmed_source_input {
            let drag_return_armed = BADGE_RETURN_ARMED.swap(false, std::sync::atomic::Ordering::SeqCst);
            if drag_return_armed {
                set_badge_focus_return(Some(at));
            }
            if self.badge_press_at.is_some_and(|pending_at| pending_at <= at) {
                self.badge_press_at = None;
            }
            events::discard_local_press_through(at);
        }
        if !self.compact_open {
            return;
        }
        let snap = compact_policy::PressSnapshot {
            compact_open: true,
            source_pid: self.compact_source_pid,
            observed_pid: self.observed_pid(),
            origin_pid,
            current_pid,
            current_is_own,
        };
        if compact_policy::press_closes(snap).is_some() {
            self.close_compact(CompactHideReason::SourceClickedOrTyped);
        }
    }

    fn close_card_state(&mut self, reason: CompactHideReason) {
        // Hover card closes on every focus/text change; the compact only
        // through the typed reason path (hover behaviour stays separate).
        let effects = if self.hover.open_token().is_some() || self.cards.open_token().is_some() {
            vec![HoverEffect::CloseCard]
        } else {
            self.hover.escaped()
        };
        self.apply_hover_with_reason(&effects, reason.as_str());
        let _ = self.cards.text_changed();
        self.close_compact(reason);
    }

    /// Closes the retained compact session; the native hide logs its reason.
    fn close_compact(&mut self, reason: CompactHideReason) {
        if !self.compact_open {
            return;
        }
        self.compact_open = false;
        self.compact_words = None;
        self.compact_preview = None;
        self.compact_source_pid = None;
        self.compact_source_token = None;
        // Closing because the person went back into the source arms the
        // return window here too: the source's activation can close the
        // suggestions before the confirmed source press is handled.
        if reason == CompactHideReason::SourceClickedOrTyped {
            set_badge_focus_return(Some(Instant::now()));
        }
        COMPACT_OPEN.store(false, std::sync::atomic::Ordering::SeqCst);
        for effect in self.cards.compact_closed() {
            let _ = effect;
        }
        let code = self.hide_context.reason(reason.as_str());
        #[cfg(test)]
        {
            self.last_compact_hide = Some(reason);
        }
        let app = self.app();
        self.run_on_main(move || {
            let Some(app) = app else { return };
            windows::hide_panel(&app, code);
            let _ = app.emit_to("panel", "compact-hide", ());
        });
    }

    fn card_intent(&mut self, intent: CardIntent) {
        match intent {
            CardIntent::HoverEnter | CardIntent::HoverLeave => {
                if self.hover.open_token().is_some() {
                    // Global motion skips our webview. Its boundary events ask
                    // for a fresh native sample so delayed DOM events cannot
                    // override the actual pointer position.
                    let sender = self.sender.clone();
                    self.run_on_main(move || {
                        let (x, y) = events::mouse_position();
                        let y = geometry::main_screen_height() - y;
                        let _ = sender.send(Event::CardPointerMoved { x, y });
                    });
                }
            }
            CardIntent::Escape => {
                if self.hover.due_at().is_some()
                    || self.hover.open_token().is_some()
                    || self.cards.open_token().is_some()
                {
                    self.close_card("escape");
                }
                // Explicit Escape in the compact closes it too.
                self.close_compact(CompactHideReason::Escape);
            }
            CardIntent::Accept { token, replacement } => {
                let ok = self.accept_card(token as usize, replacement.as_deref());
                self.emit_card_result("accept", ok);
            }
            CardIntent::Dismiss { token } => {
                let ok = self.dismiss_card(token as usize);
                self.emit_card_result("dismiss", ok);
            }
            CardIntent::FixAll { field_token, ids } => {
                let ok = self.fix_all(field_token, &ids);
                self.emit_card_result("accept", ok);
            }
            CardIntent::Undo => {
                let ok = self.undo_decision();
                self.emit_card_result("undo", ok);
            }
            CardIntent::CopyFix { token } => {
                self.copy_fix(token as usize);
            }
            CardIntent::Preview { token } => {
                self.preview_sentence(token as usize);
            }
            CardIntent::SeeMore => self.open_compact(None),
            CardIntent::SeeInList { token } => {
                // First, so that the highlight the window asks for stays.
                self.close_card("see-more");
                self.open_compact(Some(token as usize));
            }
        }
    }

    /// The learner clicked the corrected sentence (card) or Accept
    /// (compact): writes the sentence fix back into the field (design 3.5),
    /// records it as assisted, and moves the state with the edit.
    fn accept_card(&mut self, index: usize, replacement: Option<&str>) -> bool {
        let Some(field) = self.field.clone() else {
            self.show_write_refusal("no-source", None);
            return false;
        };
        let Some(pending) = self.pending_row_write(&field, index, replacement) else {
            let checking = self.resolved_rows().into_iter().any(|row| row.members.contains(&index) && row.checking());
            self.show_write_refusal(if checking { "checking" } else { "stale" }, None);
            return false;
        };
        self.write_pending(field, pending, Some(index))
    }

    fn pending_row_write(
        &self,
        field: &TextField,
        index: usize,
        replacement: Option<&str>,
    ) -> Option<accept::PendingAccept> {
        if let Some(row) = self.resolved_rows().into_iter().find(|row| row.members.contains(&index)) {
            if row.checking() {
                return None;
            }
            let corrected = row.row.suggestion["sentenceCorrected"]
                .as_str()
                .or_else(|| row.row.suggestion["replacement"].as_str())?
                .to_owned();
            let alternate = replacement.filter(|value| *value != corrected);
            if let Some(value) = alternate {
                let candidates = row.row.suggestion["candidates"].as_array()?;
                if row.row.group
                    || row.members.len() != 1
                    || !candidates.iter().any(|candidate| candidate.as_str() == Some(value))
                {
                    return None;
                }
            }
            let mut pending = accept::request_for_members(
                &field.value,
                &self.suggestions,
                row.members,
                (row.start, row.end),
                corrected,
            )?;
            if let Some(value) = alternate {
                pending.request.fixes[0].replacement = value.to_owned();
                pending.replacements[0] = value.to_owned();
                pending.corrected = value.to_owned();
            }
            return Some(pending);
        }
        #[cfg(test)]
        if self.app.is_none() && self.projection.is_none() {
            let groups = self.sentence_groups();
            let group = groups.iter().find(|group| group.fixes.contains(&index))?;
            if super::cardview::sentence_checking(self.check_pending(), group_tab(&self.suggestions, group)) {
                return None;
            }
            return accept::request_for(&field.value, &self.suggestions, index, |suggestion| {
                self.cards.is_dismissed(&suggestion.id)
            });
        }
        None
    }

    fn fix_all(&mut self, field_token: u64, ids: &[String]) -> bool {
        let Some(field) = self.field.clone().filter(|field| field.token == field_token) else {
            self.show_write_refusal("no-source", None);
            return false;
        };
        let Some(pending) = self.pending_fix_all(&field, ids) else {
            self.show_write_refusal("stale", None);
            return false;
        };
        self.write_pending(field, pending, None)
    }

    fn pending_fix_all(&self, field: &TextField, ids: &[String]) -> Option<accept::PendingAccept> {
        let projection = self.projection.as_ref()?;
        let rows = self.resolved_rows();
        let mut members = Vec::new();
        for id in ids {
            if !projection.fixable_ids.contains(id) {
                return None;
            }
            let row = rows.iter().find(|row| row.row.id == *id && !row.checking())?;
            let [index] = row.members.as_slice() else { return None };
            let suggestion = &self.suggestions[*index];
            if suggestion.source != "local" || suggestion.meaning_change || members.contains(index) {
                return None;
            }
            members.push(*index);
        }
        members.sort_by_key(|index| self.suggestions[*index].start);
        let (first, last) = (members.first()?, members.last()?);
        let scope = (self.suggestions[*first].start, self.suggestions[*last].end);
        accept::request_for_members(&field.value, &self.suggestions, members, scope, String::new())
    }

    fn write_pending(
        &mut self,
        field: TextField,
        pending: accept::PendingAccept,
        refused_index: Option<usize>,
    ) -> bool {
        let Some(platform) = self.with_state(|state| state.platform.clone()) else {
            self.show_write_refusal("no-source", None);
            return false;
        };
        let program = self.front.as_ref().map(|front| front.identity.name.clone()).unwrap_or_default();
        match accept::apply(platform.as_ref(), &field, &pending) {
            accept::Applied::Written { text, before: live_before, replacements, .. } => {
                log::info!("[gloss] as-you-type: accepted fix written into the field");
                if let Some(app) = self.app() {
                    crate::writing::record_assisted(&app, &replacements, &program);
                }
                self.last_decision =
                    Some(Decision::Accepted { token: field.token, before: live_before, after: text.clone() });
                let before = crate::text::normalize(&field.value);
                let after = crate::text::normalize(&text);
                // The exact applied edits (UTF-16 units into `before`): the
                // server stores the derived answer per sentence after this
                // verified write, and the webview derives its session answers
                // from them instead of arming a model dispatch.
                let mut applied_edits: Vec<crate::api::CheckMemoryAppliedEdit> = pending
                    .indices
                    .iter()
                    .filter_map(|index| self.suggestions.get(*index))
                    .map(|suggestion| crate::api::CheckMemoryAppliedEdit {
                        start: suggestion.start,
                        end: suggestion.end,
                        replacement: suggestion.replacement.clone(),
                    })
                    .collect();
                applied_edits.sort_by_key(|edit| edit.start);
                let mut settled = pending.indices;
                if let Some(index) = refused_index
                    && let Some(row) = self.resolved_rows().into_iter().find(|row| row.members.contains(&index))
                    && row.row.suggestion["clarityRewrite"].as_bool() == Some(true)
                {
                    settled.extend(
                        self.suggestions
                            .iter()
                            .enumerate()
                            .filter_map(|(index, fix)| (row.start <= fix.start && fix.end <= row.end).then_some(index)),
                    );
                }
                self.suggestions = after_edit::shift_after_write(&before, &after, &self.suggestions, &settled);
                if let Some(current) = self.field.as_mut() {
                    current.value = text.clone();
                }
                *lock(&LAST_FIELD) = self.field.clone();
                self.marks = marks_for(&text, &self.suggestions);
                self.refresh_after_edit();
                if let Some(app) = self.app() {
                    // Bound at the proven write: session, epoch, revision,
                    // generation and this field's grants. At a positive epoch
                    // only exact authorized occurrences are posted (the
                    // thread re-checks); twins are enumerated by occurrence.
                    let mut per_sentence: Vec<(String, u32, Vec<crate::api::CheckMemoryAppliedEdit>)> = Vec::new();
                    let mut occurrences: std::collections::HashMap<String, u32> = std::collections::HashMap::new();
                    for sentence in super::ai_schedule::split_sentences(&before) {
                        let occurrence = {
                            let entry = occurrences.entry(sentence.text.clone()).or_insert(0);
                            let value = *entry;
                            *entry += 1;
                            value
                        };
                        let sentence_start = utf16_offset(&before, sentence.start);
                        let sentence_end = utf16_offset(&before, sentence.end);
                        let edits: Vec<crate::api::CheckMemoryAppliedEdit> = applied_edits
                            .iter()
                            .filter(|edit| edit.start >= sentence_start && edit.end <= sentence_end)
                            .map(|edit| crate::api::CheckMemoryAppliedEdit {
                                start: edit.start - sentence_start,
                                end: edit.end - sentence_start,
                                replacement: edit.replacement.clone(),
                            })
                            .collect();
                        if !edits.is_empty() {
                            per_sentence.push((sentence.text.clone(), occurrence, edits));
                        }
                    }
                    if let Some(bound) = capture_bound_check_memory_posts(&app, field.token) {
                        spawn_check_memory_posts(app.clone(), bound, per_sentence, Vec::new());
                    }
                    if let Some(current) = self.field.as_ref() {
                        dispatch_local_check_with_applied(
                            &app,
                            current,
                            self.check_started.elapsed(),
                            LocalCheckApplied { before: before.clone(), edits: applied_edits },
                        );
                    }
                }
                true
            }
            accept::Applied::Refused(refusal) => {
                log::info!("[gloss] as-you-type: accepted fix refused ({refusal:?})");
                // Every refusal now says why on the existing status place.
                // Only an app that took neither the Accessibility write nor
                // the clipboard paste (field re-read unchanged) also gets
                // Copy fix, and only for the one accepted fix the person
                // asked for: Fix all refused as a whole gets the reason
                // anchored at its first fix, with nothing to copy.
                let copy = refused_index.filter(|_| refusal == Refusal::AppRefused);
                self.show_write_refusal(refusal_reason(refusal), copy);
                false
            }
        }
    }

    /// The learner dismissed an actionable sentence: every fix in the group
    /// behind the compact row leaves the badge, the lines and the card, and
    /// never comes back for the same sentence.
    fn dismiss_card(&mut self, index: usize) -> bool {
        let dismissed: Vec<Suggestion> = self
            .sentence_groups()
            .into_iter()
            .find(|row| row.fixes.contains(&index))
            .map(|row| row.fixes.into_iter().filter_map(|fix| self.suggestions.get(fix).cloned()).collect())
            .unwrap_or_default();
        let did = !dismissed.is_empty();
        if did {
            if let Some(field) = self.field.as_ref() {
                self.last_decision = Some(Decision::Dismissed {
                    token: field.token,
                    text: field.value.clone(),
                    suggestions: dismissed.clone(),
                });
                let text = crate::text::normalize(&field.value);
                #[cfg(test)]
                let units: Vec<u16> = text.encode_utf16().collect();
                #[cfg(test)]
                let sentence_of = |start: usize| {
                    ModelSchedule::sentence_text_at(&text, start).or_else(|| {
                        // Fallback: slice the normalized text directly.
                        let end = units.len();
                        (start <= end)
                            .then(|| String::from_utf16_lossy(&units[start..end]))
                            .map(|slice| slice.trim().to_owned())
                            .filter(|slice| !slice.is_empty())
                    })
                };
                for suggestion in &dismissed {
                    for effect in self.cards.dismissed(&suggestion.id) {
                        let _ = effect;
                    }
                    self.dismissals.dismiss(&text, suggestion);
                    // Text-keyed: a model answer landing later carries new
                    // ids, so only the sentence text suppresses it.
                    #[cfg(test)]
                    if self.projection.is_none()
                        && let Some(sentence) = sentence_of(suggestion.start)
                    {
                        lock(&MODEL).dismiss_sentence(&sentence);
                    }
                }
            } else {
                for suggestion in &dismissed {
                    for effect in self.cards.dismissed(&suggestion.id) {
                        let _ = effect;
                    }
                }
            }
            // Remember the dismissals server-side too (by decision key only),
            // so the same fixes stay hidden in every client. Fire-and-forget:
            // the local dismissal above already stands on its own.
            let keys: Vec<String> = dismissed.iter().filter_map(|suggestion| suggestion.decision_key.clone()).collect();
            if !keys.is_empty()
                && let (Some(app), Some(field)) = (self.app(), self.field.as_ref())
                && let Some(bound) = capture_bound_check_memory_posts(&app, field.token)
            {
                spawn_check_memory_posts(app, bound, Vec::new(), keys);
            }
            log::info!("[gloss] as-you-type: card dismissed {} fixes in group {index}", dismissed.len());
        }
        self.refresh_after_edit();
        if did && let (Some(app), Some(field)) = (self.app(), self.field.as_ref()) {
            emit_dismissed_fixes(&app, field, &dismissed, false);
        }
        did
    }

    /// Takes back the last Accept or Dismiss through the same verified write
    /// (Accept) or by restoring the suggestions (Dismiss). Refuses, without
    /// changing anything, once the text moved on.
    fn undo_decision(&mut self) -> bool {
        let Some(decision) = self.last_decision.take() else { return false };
        let Some(field) = self.field.clone() else { return false };
        match decision {
            Decision::Accepted { token, before, after } => {
                if token != field.token {
                    return false;
                }
                let Some(pending) = accept::undo_request(&before, &after) else { return false };
                let Some(platform) = self.with_state(|state| state.platform.clone()) else {
                    return false;
                };
                let before_undo = crate::text::normalize(&field.value);
                match accept::apply(platform.as_ref(), &field, &pending) {
                    accept::Applied::Written { text, .. } => {
                        log::info!("[gloss] as-you-type: accepted fix taken back");
                        let after_undo = crate::text::normalize(&text);
                        let edits = diff_edit(&before_undo, &after_undo);
                        if let Some(current) = self.field.as_mut() {
                            current.value = text;
                        }
                        *lock(&LAST_FIELD) = self.field.clone();
                        // Undo derives like an apply: the restored
                        // sentence answer is already known, so no dispatch
                        // goes to the model for it and no applied post goes
                        // to the server (its source is already known there).
                        // Local checks still run.
                        if let Some(app) = self.app() {
                            if let Some(current) = self.field.as_ref() {
                                dispatch_local_check_with_applied(
                                    &app,
                                    current,
                                    self.check_started.elapsed(),
                                    LocalCheckApplied { before: before_undo, edits },
                                );
                            }
                        } else {
                            self.refresh();
                        }
                        true
                    }
                    accept::Applied::Refused(refusal) => {
                        log::info!("[gloss] as-you-type: undo of the accepted fix refused ({refusal:?})");
                        false
                    }
                }
            }
            Decision::Dismissed { token, text, suggestions } => {
                if token != field.token || text != field.value {
                    return false;
                }
                let normalized = crate::text::normalize(&field.value);
                for suggestion in &suggestions {
                    self.cards.undismissed(&suggestion.id);
                    self.dismissals.forget(&normalized, suggestion);
                    #[cfg(test)]
                    if self.projection.is_none()
                        && let Some(sentence) = ModelSchedule::sentence_text_at(&normalized, suggestion.start)
                    {
                        lock(&MODEL).undismiss_sentence(&sentence);
                    }
                }
                if let Some(app) = self.app() {
                    emit_dismissed_fixes(&app, &field, &suggestions, true);
                }
                self.suggestions.extend(suggestions);
                self.suggestions.sort_by_key(|suggestion| (suggestion.start, suggestion.end));
                self.marks = marks_for(&field.value, &self.suggestions);
                self.refresh_after_edit();
                true
            }
        }
    }

    /// Tells the windows what the last decision really did.
    fn emit_card_result(&self, kind: &str, ok: bool) {
        let Some(app) = self.app() else { return };
        for label in ["panel", "card"] {
            let _ = app.emit_to(label, "card-result", card_result_json(kind, ok));
        }
    }

    /// Tells the badge whether a check is still on its way.
    fn emit_badge_checking(&mut self) {
        let checking = self.still_checking();
        #[cfg(test)]
        {
            self.test_badge_checking = checking;
        }
        if let Some(app) = self.app() {
            let _ = app.emit_to("badge", "badge-checking", checking);
        }
    }

    /// Copies the corrected sentence to the clipboard after a refused
    /// write ("Copy fix"). The text stays for pasting; nothing is changed.
    fn copy_fix(&mut self, index: usize) {
        let Some(field) = self.field.clone() else { return };
        let pending = self.pending_row_write(&field, index, None);
        let Some(pending) = pending else { return };
        let Some(platform) = self.with_state(|state| state.platform.clone()) else { return };
        let copied = platform.clipboard().map(|mut board| board.write_text(&pending.corrected, false)).unwrap_or(false);
        log::info!("[gloss] as-you-type: copy fix {}", if copied { "copied" } else { "failed" });
    }

    /// The tint of the sentence the open window shows. Lines drawn again,
    /// after a scroll or a new answer, keep it.
    fn preview_highlights(&self) -> Vec<overlay::Highlight> {
        let Some(shown) = self.compact_preview.filter(|_| self.compact_open) else { return Vec::new() };
        self.sentence_groups()
            .iter()
            .find(|group| (group.start, group.end) == shown)
            .and_then(|group| self.sentence_overlay(group))
            .map(|(_, highlights, _)| highlights)
            .unwrap_or_default()
    }

    /// The compact window shows another sentence: the highlight follows
    /// it in the field, as in the Windows reference.
    fn preview_sentence(&mut self, index: usize) {
        if self.source_check() != Some(true) {
            return;
        }
        let groups = self.sentence_groups();
        let Some(group) = groups.iter().find(|group| group.fixes.contains(&index)) else { return };
        self.compact_preview = self.compact_open.then_some((group.start, group.end));
        if let Some((frame, highlights, lines)) = self.sentence_overlay(group) {
            self.show_overlay(frame, highlights, lines);
        }
    }

    /// After an accept or a dismiss: the line is gone, the badge count
    /// drops, and the highlight moves to the next sentence.
    fn refresh_after_edit(&mut self) {
        let current = self.field.as_ref().map(|field| (field.token, field.value.clone()));
        if let Some(field) = self.field.as_ref() {
            let text = crate::text::normalize(&field.value);
            let kept = std::mem::take(&mut self.suggestions);
            self.suggestions = self.dismissals.keep(&text, kept);
            self.marks = marks_for(&field.value, &self.suggestions);
        } else {
            self.marks.clear();
            self.suggestions.clear();
        }
        let remaining = self.sentence_groups().len();
        if let Some((token, raw)) = current {
            let badge_actions = with_watcher(|watcher| refresh_watcher_after_write(watcher, token, &raw, remaining));
            for action in badge_actions {
                self.run_action(action);
            }
        }
        let underlined = self.level() == Some(Level::A) && !self.marks.is_empty();
        let actions = self.lines.counted(underlined);
        self.apply(actions, "check-result");
        self.close_card("accept-dismiss-applied");
        // The highlight moves to the next sentence left, as after Accept in
        // the Windows reference; with nothing left the plain lines stay.
        let next = self.sentence_groups().into_iter().next().and_then(|group| group.fixes.into_iter().next());
        if let Some(index) = next {
            self.preview_sentence(index);
        }
        if self.compact_open {
            self.refresh_compact(None, None);
        }
    }

    /// Re-renders the open compact window: new count, new index, and the
    /// refusal line when a write was refused.
    fn refresh_compact(&mut self, failed: Option<String>, write_refusal: Option<&str>) {
        let view = self.compact_model(failed.as_deref(), write_refusal);
        #[cfg(test)]
        {
            self.test_compact_view = Some(view.clone());
        }
        if let Some(app) = self.app() {
            let _ = app.emit_to("panel", "compact-view", view);
        }
    }

    /// Reuse the compact status line. Only an unchanged field whose app
    /// refused both write routes may still offer to copy a single fix.
    fn show_write_refusal(&mut self, reason: &'static str, copy: Option<usize>) {
        log::info!("[gloss] as-you-type: compact refusal shown reason={reason}");
        self.close_card("refused-write");
        if !self.compact_open {
            self.open_compact(copy);
        }
        let failed = copy.and_then(|index| self.failed_row_id(index));
        self.refresh_compact(failed, Some(reason));
    }

    /// The id the window carries for `index`'s row: the projection row id
    /// in production, the sentence id in the test model, so the Copy fix
    /// line lands on the row the person accepted.
    fn failed_row_id(&self, index: usize) -> Option<String> {
        if let Some(row) = self.resolved_rows().into_iter().find(|row| row.members.contains(&index)) {
            return Some(row.row.id.clone());
        }
        if let Some(group) = self.sentence_groups().into_iter().find(|group| group.fixes.contains(&index)) {
            return Some(format!("sentence-{}", group.start));
        }
        self.suggestions.get(index).map(|suggestion| suggestion.id.clone())
    }

    /// `asked` is the fix whose card sent the person here: the window opens
    /// as the list on its row and keeps off its words.
    fn open_compact(&mut self, asked: Option<usize>) {
        // A field session opens its compact window only on a verified source.
        if self.field.is_some() && self.source_check() != Some(true) {
            log::info!("[gloss] window-open-refused surface=compact reason=unverified-source");
            return;
        }
        let Some(field_frame) = badge_frame() else {
            log::info!("[gloss] window-open-refused surface=compact reason=no-field-frame");
            return;
        };
        // The compact window opens over the round badge itself, not over the
        // whole field, and keeps off the line the caret is on.
        // The press that opened the compact may still be the newest native
        // record: it becomes the pending badge press before any queued source
        // press is compared with it.
        self.adopt_native_badge_press(Instant::now());
        let groups = self.sentence_groups();
        let row = asked.and_then(|index| groups.iter().position(|group| group.fixes.contains(&index)));
        self.compact_words = row.map(|row| (groups[row].start, groups[row].end));
        let placed = self.compact_placement(field_frame);
        let (badge, caret, screen) = (placed.badge, placed.caret, placed.screen);
        for effect in self.cards.compact_opened(groups.len()) {
            let _ = effect;
        }
        let view = open_on_row(self.compact_model(None, None), row);
        #[cfg(test)]
        {
            self.test_compact_view = Some(view.clone());
        }
        self.compact_open = true;
        COMPACT_OPEN.store(true, std::sync::atomic::Ordering::SeqCst);
        BADGE_RETURN_ARMED.store(true, std::sync::atomic::Ordering::SeqCst);
        set_badge_focus_return(None);
        self.badge_return_recheck_at = None;
        // The press stays pending through the post-open focus reads: the
        // source posts FocusChanged with an empty focus after our own click,
        // and that late notice must still recognise the click provenance.
        // The bounded window still expires an aborted press on its own.
        log::info!("[gloss] as-you-type: compact opened reason=badge-open");
        self.compact_source_pid = self.observed_pid();
        self.compact_source_token = self.field.as_ref().map(|field| field.token);
        let app = self.app();
        self.run_on_main(move || {
            let Some(app) = app else { return };
            windows::show_compact(&app, &view, badge, caret, screen);
        });
    }

    #[expect(clippy::too_many_arguments, reason = "internal helper keeps its call shape")]
    fn project_check(
        &mut self,
        token: u64,
        generation: u64,
        sequence: u64,
        text: &str,
        locals: Vec<Suggestion>,
        suggestions: Vec<Suggestion>,
        projection: CheckProjection,
    ) {
        if lock(&MODEL).generation() != generation || sequence <= self.projection_sequence {
            return;
        }
        let Some(field) = self.field.clone().filter(|field| field.token == token) else { return };
        if crate::text::normalize(&field.value) != text || !watched_text_is(token, text) {
            return;
        }
        if self.projection_sequence == 0
            && let Some(app) = self.app()
        {
            if let Some(state) = app.try_state::<AppState>() {
                crate::check::remember_local_field(&field, text, locals.clone(), &state);
            }
            crate::writing::complete_local_check(&app, token, text, &locals, &projection.skipped);
        }
        let open_anchor = self.cards.open_token().and_then(|open| {
            let suggestion = self.suggestions.get(open as usize)?;
            Some((suggestion.start, suggestion.end))
        });
        self.projection_sequence = sequence;
        self.badge_due_at = None;
        self.local_wait = None;
        self.model_wait = projection.pending.then(|| Instant::now() + MODEL_RESULT_LIMIT);
        if std::mem::take(&mut self.result_overdue) {
            crate::problem::set_local_failed(false);
        }
        if self.source_retry.is_none() {
            self.source_retry_attempts = 0;
        }
        self.projection = Some(projection);
        self.suggestions = self.dismissals.keep(text, suggestions);
        self.marks = marks_for(&field.value, &self.suggestions);
        let rows = self.resolved_rows();
        self.log_published_suggestions(&rows);
        let total = rows.len();
        self.check_show = Some(windows::WindowShow {
            trigger: self.check_trigger,
            check: Some((sequence, field.value.chars().count())),
        });
        self.overlay_check_show = self.check_show;
        for action in with_watcher(|watcher| answer_field(watcher, token, &field.value, total)) {
            self.run_action(action);
        }
        let actions = self.lines.counted(self.level() == Some(Level::A) && !self.marks.is_empty());
        self.apply(actions, "check-result");
        if let Some((start, end)) = open_anchor {
            if let Some(index) =
                self.suggestions.iter().position(|suggestion| suggestion.start == start && suggestion.end == end)
            {
                self.open_card(index as u64);
            } else {
                self.close_card("check-rebased");
            }
        }
        if self.compact_open {
            self.refresh_compact(None, None);
        }
        self.sync_problem_dot();
        self.emit_badge_checking();
        self.check_show = None;
        self.log_badge_timing("ready", total);
    }

    /// One line per entered field, numbers only: how long until its text was
    /// read, until the ring was on screen and until the first result.
    fn log_badge_timing(&self, result: &'static str, fixes: usize) {
        let Some(timing) = lock(&BADGE_TIMING).take() else { return };
        let ring = timing.ring_ms.map_or_else(|| "none".to_owned(), |ms| ms.to_string());
        let chars = self.field.as_ref().map_or(0, |field| field.value.chars().count());
        log::info!(
            "[gloss] badge-timing read_ms={} ring_ms={ring} result_ms={} result={result} fixes={fixes} chars={chars}",
            timing.read_ms,
            timing.entered.elapsed().as_millis(),
        );
    }

    /// The check ended without a result: the ring stops, and the problem dot
    /// says that this is not a text without mistakes.
    fn check_failed(&mut self) {
        self.local_wait = None;
        self.model_wait = None;
        if let Some(projection) = self.projection.as_mut() {
            projection.pending = false;
        }
        self.log_badge_timing("failed", 0);
        self.refresh_pause_notices();
        self.emit_badge_checking();
    }

    fn result_is_overdue(&mut self) {
        let part = if self.local_wait.is_some() { "device" } else { "model" };
        log::warn!("[gloss] as-you-type: check gave no result in time part={part}");
        self.result_overdue = true;
        crate::problem::set_local_failed(true);
        self.check_failed();
    }

    fn refresh_current_check(&mut self) {
        if !self.writing_access_allowed() {
            return;
        }
        if let (Some(app), Some(field)) = (self.app(), self.field.as_ref()) {
            dispatch_local_check(&app, field, self.check_started.elapsed(), self.check_origin);
            self.local_ack = Some(LocalAck::new(field.token, 0, Instant::now()));
            self.local_wait = Some(Instant::now() + LOCAL_RESULT_LIMIT);
            self.emit_badge_checking();
        }
    }

    /// Nobody confirmed the last request: send it again. After a few of these
    /// the person sees that the check does not run, and a hidden settings
    /// page, where it runs, is loaded anew.
    fn local_check_unconfirmed(&mut self, now: Instant) {
        let Some(ack) = self.local_ack.take() else { return };
        let Some(field) = self.field.clone().filter(|field| field.token == ack.token) else { return };
        let missed = ack.missed + 1;
        if missed == LOCAL_ACK_LIMIT {
            log::warn!("[gloss] as-you-type: check unavailable reason=no-answer");
            crate::problem::set_local_failed(true);
            self.check_failed();
            if let Some(app) = self.app() {
                windows::reload_hidden_settings(&app);
            }
        }
        if let Some(app) = self.app() {
            dispatch_local_check(&app, &field, self.check_started.elapsed(), self.check_origin);
        }
        #[cfg(test)]
        if self.app.is_none() {
            self.test_local_requests.extend(headless_local_check_request(
                &field,
                self.check_started.elapsed(),
                self.check_origin,
            ));
        }
        self.local_ack = Some(LocalAck::new(ack.token, missed, now));
    }

    fn local_check_reported(&mut self, report: LocalCheckReport) {
        match report {
            LocalCheckReport::Received { token, .. } => {
                if self.local_ack.is_some_and(|ack| ack.token == token) {
                    self.local_ack = None;
                    // It runs after all, though the ring had stopped.
                    if self.projection.is_none() && self.local_wait.is_none() {
                        self.local_wait = Some(Instant::now() + LOCAL_RESULT_LIMIT);
                    }
                }
                if crate::problem::needs_dot() != crate::problem::dot() {
                    self.refresh_pause_notices();
                }
            }
            LocalCheckReport::Retrying { .. } => {}
            LocalCheckReport::Failed { .. } => {
                self.result_overdue = false;
                self.check_failed();
            }
            LocalCheckReport::Working => self.refresh_pause_notices(),
        }
    }

    #[cfg(test)]
    fn answered(&mut self, token: u64, text: &str, suggestions: Vec<Suggestion>) {
        // A stale answer that arrives after a security transition is dropped
        // before touching the badge, the lines or the card.
        if !self.writing_access_allowed() {
            self.security_clear();
            return;
        }
        let Some(app) = self.app() else { return };
        let Some(state) = app.try_state::<AppState>() else { return };
        if !state.settings().check_as_you_type {
            return;
        }
        let raw_text = with_watcher(|watcher| {
            watcher
                .field
                .as_ref()
                .filter(|field| field.token == token && crate::text::normalize(&field.value) == text)
                .map(|field| field.value.clone())
        });
        let Some(raw_text) = raw_text else { return };
        let Some(field) = last_field().filter(|field| field.token == token) else { return };
        crate::check::remember_local_field(&field, text, suggestions.clone(), &state);
        crate::writing::complete_local_check(&app, token, text, &suggestions, &[]);
        if self.field.as_ref().map(|field| field.token) != Some(token) {
            return;
        }
        // Reapply cached sentence answers over every local response. Ranges
        // are recomputed for the current normalized text, so edits elsewhere
        // never restore a superseded local guess.
        let cached = lock(&MODEL).cached_suggestions(&raw_text);
        let merged = super::cardview::merge_model_answer(&suggestions, &cached);
        self.suggestions = lock(&MODEL).filter_dismissed(&raw_text, merged);
        self.marks = marks_for(&raw_text, &self.suggestions);
        let total = self.sentence_groups().len();
        let actions = with_watcher(|watcher| answer_field(watcher, token, &raw_text, total));
        for action in actions {
            self.run_action(action);
        }
        // The local check answered after the model pause: changed sentences
        // go to the same AI proofread the panel uses. The guard is dropped
        // before `run_action` runs (see above).
        let model = lock(&MODEL).after_local_check(token, &raw_text, Instant::now());
        if let Some(sentences) = model {
            self.run_action(Action::CheckModel { token, sentences });
        }
        if self.compact_open {
            self.refresh_compact(None, None);
        }
        let underlined = self.level() == Some(Level::A) && !self.marks.is_empty();
        let actions = self.lines.counted(underlined);
        self.apply(actions, "check-result");
    }

    fn apply(&mut self, actions: Vec<LineAction>, reason: &'static str) {
        for action in actions {
            match action {
                LineAction::Hide => self.hide_lines(reason),
                LineAction::Measure => self.measure(),
                LineAction::Check => self.check(),
            }
        }
    }

    fn window_show(&self, fallback: &'static str) -> windows::WindowShow {
        self.check_show
            .unwrap_or(windows::WindowShow { trigger: self.hide_context.trigger.unwrap_or(fallback), check: None })
    }

    /// The single way the underlines and sentence highlights reach the
    /// screen. The shown flag is set here, before the main-thread draw, so
    /// every later takedown (own front, lock, focus loss, field change)
    /// removes the layer whichever path drew it.
    fn show_overlay(&mut self, frame: Rect, highlights: Vec<overlay::Highlight>, lines: Vec<overlay::Line>) {
        self.overlay_shown = true;
        self.overlay_revision = self.overlay_revision.wrapping_add(1);
        let revision = self.overlay_revision;
        let token = self.field.as_ref().map(|field| field.token).unwrap_or_default();
        #[cfg(test)]
        {
            self.overlay_log.push("show");
        }
        // The native gate runs again on the main thread; its answer comes
        // back as an event, so a refused draw can never be taken for shown.
        let sender = self.sender.clone();
        let context = self.hide_context;
        let show = self.overlay_check_show.unwrap_or_else(|| self.window_show("overlay-draw"));
        self.run_on_main(move || {
            let shown = overlay::show_with_context(frame, &highlights, &lines, context, show);
            let _ = sender.send(Event::OverlayDrawn { token, revision, shown });
        });
    }

    /// The main-thread draw answered. A report for an older request, or for
    /// a field that is no longer the one drawn, changes nothing. A refused
    /// draw left the window off screen: the reader stops believing the
    /// lines are shown and forgets the measured frame, so the next safety
    /// check measures again. That check is a timer, and timers pass the
    /// fresh privacy gate before they run.
    fn overlay_drawn(&mut self, token: u64, revision: u64, shown: bool, now: Instant) {
        let field_now = self.field.as_ref().map(|field| field.token);
        if !draw_report_current(self.overlay_revision, revision, field_now, token) {
            return;
        }
        if shown {
            self.overlay_check_show = None;
            self.lines.accepted();
            return;
        }
        self.overlay_shown = false;
        // The measured frame goes too, so a later safety check measures again
        // even when the text and the window are unchanged.
        self.frame_key = None;
        self.lines.refused(now);
        #[cfg(test)]
        {
            self.overlay_log.push("refused");
        }
    }

    /// Takes the underlines down, logging one static reason code and no
    /// content. Every takedown path passes its own code.
    fn hide_lines(&mut self, reason: &'static str) {
        if self.overlay_shown {
            self.overlay_shown = false;
            // A draw answer still on its way describes a window this hide
            // takes down, so it is stale from here on.
            self.overlay_revision = self.overlay_revision.wrapping_add(1);
            #[cfg(test)]
            {
                self.overlay_log.push("hide");
            }
            let hide = self.hide_context.reason(reason);
            self.run_on_main(move || overlay::hide_with_reason(hide));
        }
    }

    /// The present moment; tests move it by hand.
    fn clock(&self) -> Instant {
        #[cfg(test)]
        if let Some(now) = self.test_now {
            return now;
        }
        Instant::now()
    }

    /// Asks the app where the marked words are and draws the lines.
    fn measure(&mut self) {
        let now = self.clock();
        let Some(field) = self.field.clone() else {
            self.hide_lines("no-field");
            return;
        };
        if self.level() != Some(Level::A) || !self.lines.is_front() {
            self.hide_lines("not-level-a");
            self.lines.drawn(0, now);
            return;
        }
        // Underlines are only drawn on a source window verified right now:
        // no snapshot, a hidden or minimized window, or a moved one draws none.
        if self.source_check() != Some(true) {
            self.hide_lines("unverified-source");
            self.lines.drawn(0, now);
            return;
        }
        #[cfg(test)]
        if self.app.is_none() {
            if let Some((frame, lines)) = self.test_measurement.clone() {
                let count = lines.len();
                self.frame_key = self.geometry_of(&field).map(|current| frame_key(&field, &current));
                self.show_overlay(frame, Vec::new(), lines);
                self.lines.drawn(count, now);
            } else {
                self.hide_lines("no-geometry");
                self.lines.drawn(0, now);
            }
            return;
        }
        let Some(current) = geometry::geometry(&field) else {
            self.hide_lines("no-geometry");
            self.lines.drawn(0, now);
            return;
        };
        let offset = field.slice.unwrap_or(0);
        let units = offset + field.value.encode_utf16().count();
        let mut fixes = visible_fixes(&self.marks, offset, current.visible_range, units);
        fixes.truncate(underlines::MAX_FIXES);
        let _ = geometry::take_failed_step();
        let mut pass = geometry::Pass::new(&field);
        let layout = underlines::layout(&fixes, units, current.visible, |fix| {
            let rects = pass.lines(fix.start, fix.end);
            // No answer counts like a wrong answer.
            if rects.is_empty() { vec![Rect { x: 0.0, y: 0.0, width: 0.0, height: 0.0 }] } else { rects }
        });
        let requests = pass.asked();
        let step = geometry::take_failed_step();
        if layout.lines.is_empty() && layout.rejected > 0 && !pass.is_refused() {
            let missing = (field.token, step.unwrap_or("rectangle-out-of-place"));
            if self.lines_missing.replace(missing) != Some(missing) {
                log::info!("[gloss] lines-missing step={} mode=badge-only", missing.1);
            }
        }
        if pass.is_conclusive() {
            self.judge_answers(&layout);
        }
        self.layout = layout.clone();
        let lines: Vec<overlay::Line> = match current.visible {
            Some(window) if self.level() == Some(Level::A) => layout
                .lines
                .iter()
                .map(|line| overlay::Line { rect: underlines::in_window(window, line.rect), tone: line.tone })
                .collect(),
            _ => Vec::new(),
        };
        self.frame_key = Some(frame_key(&field, &current));
        let count = lines.len();
        match (count, current.visible) {
            (0, _) | (_, None) => self.hide_lines("nothing-visible"),
            (_, Some(window)) => {
                let frame = underlines::to_appkit(window, geometry::main_screen_height());
                self.show_overlay(frame, self.preview_highlights(), lines);
            }
        }
        log::debug!("[gloss] lines: {count} drawn after {requests} requests");
        self.lines.drawn(count, now);
    }

    /// An app that keeps answering nonsense drops to level B.
    fn judge_answers(&self, layout: &underlines::Layout) {
        let Some(front) = self.front.as_ref() else { return };
        let mut levels = lock(&LEVELS);
        if layout.lines.is_empty() && layout.rejected > 0 {
            if let Some(level) = levels.garbage(&front.key) {
                log::info!(
                    "{} (unusable positions while drawing)",
                    probe::log_line(&front.identity.name, &front.identity.version, level, &[])
                );
            }
        } else if !layout.lines.is_empty() {
            levels.good(&front.key);
        }
    }

    /// The once-a-second safety check: two cheap attributes, compared with
    /// the last measurement.
    fn check(&mut self) {
        let now = self.clock();
        let Some(field) = self.field.clone() else {
            let actions = self.lines.checked(false, now);
            self.apply(actions, "geometry-changed");
            return;
        };
        let Some(current) = self.geometry_of(&field) else {
            // The field no longer answers: nothing may stay drawn over it.
            self.hide_lines("no-geometry");
            let actions = self.lines.checked(false, now);
            self.apply(actions, "geometry-changed");
            return;
        };
        // A long text read in part is read again once its slice scrolled out.
        if let Some(start) = field.slice
            && !slice_covers(start, field.value.encode_utf16().count(), current.visible_range)
        {
            self.refresh();
            return;
        }
        let changed = self.frame_key != Some(frame_key(&field, &current));
        let actions = self.lines.checked(changed, now);
        self.apply(actions, "geometry-changed");
    }

    fn run_action(&mut self, action: Action) {
        match action {
            Action::HideBadge => self.show_badge_state("no-fixes"),
            Action::ShowBadge { fixes, .. } => self.set_badge(Some(fixes), "badge-refresh"),
            Action::Arm(_) => log::debug!("[gloss] as-you-type: check armed"),
            Action::CheckLocally => self.check_locally(),
            #[cfg(test)]
            Action::CheckModel { token, sentences } => {
                self.dispatch_model_check(token, &sentences);
                self.emit_badge_checking();
            }
        }
    }

    fn pause_notice_badge_should_show(&self) -> bool {
        self.field.as_ref().is_some_and(|field| field.editable)
            && (self.provider_pause_deadline.is_some() || crate::problem::active())
    }

    /// Whether a badge without a count belongs beside the field: the ring
    /// while its text is checked, the calm badge once nothing was found, and
    /// the same calm badge in an empty field. Text that gloss does not check
    /// (too long, only read) has none.
    fn quiet_badge_should_show(&self) -> bool {
        if self.pause_notice_badge_should_show() {
            return true;
        }
        let Some(field) = self.field.as_ref().filter(|field| field.editable) else { return false };
        if field.value.trim().is_empty() {
            // An app that never showed gloss its text, or still builds it,
            // reports a full field as empty as well.
            return BADGE_IN_EMPTY_FIELD
                && self.second_probe.is_none()
                && (matches!(self.level(), Some(Level::A | Level::B))
                    || (self.level().is_none() && is_blank_editor(&field.value)))
                && field
                    .frame
                    .is_some_and(|(_, _, width, height)| width >= EMPTY_FIELD_MIN.0 && height >= EMPTY_FIELD_MIN.1);
        }
        self.local_wait.is_some() || (self.projection.is_some() && field.value.chars().count() <= MAX_CHARS)
    }

    /// Brings the badge to what is known now. A field just entered waits for
    /// its moment first.
    fn show_badge_state(&mut self, reason: &'static str) {
        if self.badge_due_at.is_some() {
            return;
        }
        let fixes = self.sentence_groups().len();
        if fixes > 0 || self.quiet_badge_should_show() {
            self.set_badge(Some(fixes), reason);
        } else {
            self.set_badge(None, "no-fixes");
        }
    }

    /// Shows or hides the problem dot on the badge and the menu bar icon.
    /// It stays while a pause or a lasting problem lasts and goes with it.
    fn sync_problem_dot(&self) {
        let on = crate::problem::needs_dot() || self.provider_pause_deadline.is_some();
        let changed = crate::problem::set_dot(on);
        let Some(app) = self.app() else { return };
        if changed || on {
            let _ = app.emit_to("badge", "badge-problem", self.badge_problem(on));
        }
        if changed {
            crate::tray::set_problem(&app, on);
        }
    }

    /// What the badge says in words while something is wrong: the same fields
    /// the card and the window read, or false when nothing is.
    fn badge_problem(&self, on: bool) -> serde_json::Value {
        if !on {
            return serde_json::Value::Bool(false);
        }
        serde_json::json!({
            "problem": crate::problem::json(),
            "providerPauseUntil": self.provider_pause_until_ms,
            "providerPauseFallbackConfigured": self.provider_pause_fallback_configured,
        })
    }

    /// What the badge draws for `total` open rows: `fixes` are mistakes, the
    /// only red number; `hints` is everything else, a calm badge with a dot.
    fn badge_counts(&self, total: usize) -> serde_json::Value {
        let mistakes =
            self.sentence_groups().iter().filter(|group| self.group_tone(group) == Tone::Error).count().min(total);
        serde_json::json!({ "fixes": mistakes, "hints": total - mistakes })
    }

    fn group_tone(&self, group: &SentenceGroup) -> Tone {
        let member = group.fixes.first().and_then(|&index| self.suggestions.get(index));
        member.map_or(Tone::Error, tone_of)
    }

    /// Shows or hides the field badge, logging one static reason code on
    /// every hide and no content.
    fn set_badge(&mut self, fixes: Option<usize>, reason: &'static str) {
        // A field session shows its badge only on a verified source window;
        // without one the badge is hidden. The unavailable badge for a field
        // with no text role does not go through here.
        let verified = fixes.is_none() || self.field.is_none() || self.source_check() == Some(true);
        let reason = if fixes.is_some() && !verified { "unverified-source" } else { reason };
        match fixes {
            Some(fixes) if !verified => match self.source_retry.as_mut() {
                // The look for the ring brings the count that came meanwhile.
                Some(retry) => retry.fixes = fixes,
                None => self.arm_source_retry(fixes, Instant::now()),
            },
            Some(_) => {
                self.source_retry = None;
                self.source_retry_attempts = 0;
            }
            None => self.source_retry = None,
        }
        let fixes = fixes.filter(|_| verified);
        // A field that is out of sight has no place for a badge.
        let placed = fixes.is_none() || self.place_badge();
        self.badge_waits_for_place = !placed;
        let reason = if placed { reason } else { "place-unknown" };
        let fixes = fixes.filter(|_| placed);
        #[cfg(test)]
        {
            self.test_badge_fixes = fixes;
        }
        // A hidden badge is no longer drawn: its frame goes with it, so the
        // source recheck disarms instead of polling for a badge nobody sees.
        if fixes.is_none() {
            *lock(&BADGE_FRAME) = None;
            BADGE_RETURN_ARMED.store(false, std::sync::atomic::Ordering::SeqCst);
            set_badge_focus_return(None);
            self.badge_return_recheck_at = None;
        }
        if fixes.is_some()
            && let Some(timing) = lock(&BADGE_TIMING).as_mut()
        {
            timing.asked = true;
        }
        // Another field forgets the ring of the one before, so the page hears
        // about it first: after the checking state it would stop the new ring.
        let field = self.field.as_ref().map(|field| field.token);
        if fixes.is_some() && field.is_some() && self.badge_field != field {
            self.badge_field = field;
            if let Some(app) = self.app() {
                let _ = app.emit_to("badge", "badge-field", ());
            }
        }
        // The page draws the new state before the window comes on screen.
        self.emit_badge_checking();
        #[cfg(test)]
        if self.app.is_none() && fixes.is_some() {
            badge_on_screen();
        }
        let Some(app) = self.app() else { return };
        match fixes {
            Some(fixes) => {
                let _ = app.emit_to("badge", "badge-problem", self.badge_problem(crate::problem::dot()));
                let _ = app.emit_to("badge", "badge", self.badge_counts(fixes));
                windows::show_badge(&app, fixes, self.window_show(reason));
            }
            None => windows::hide_badge_with(&app, self.hide_context.reason(reason)),
        }
    }

    /// Sends only the changed sentences to the same AI proofread the panel
    /// uses, then merges the answers into the marks. Never the whole
    /// document: `sentences` is already bounded by `ai_schedule`. The
    /// compact window is a panel webview itself, so no `panel_visible`
    /// suppression: the automatic path and the compact/AI path share one
    /// result through the scheduler cache. Skipped whenever the text moved
    /// on meanwhile.
    #[cfg(test)]
    fn dispatch_model_check(&self, token: u64, sentences: &[ai_schedule::Sentence]) {
        let Some(field) = self.field.as_ref().filter(|field| field.token == token).cloned() else { return };
        let Some(raw) = with_watcher(|watcher| {
            watcher.field.as_ref().filter(|field| field.token == token).map(|field| field.value.clone())
        }) else {
            return;
        };
        let generation = lock(&MODEL).generation();
        let Some(app) = self.app() else { return };
        let sentences = sentences.to_vec();
        let spawned = std::thread::Builder::new().name("gloss-model-check".into()).spawn(move || {
            // A panic ends this run only; the in-flight sentences are released
            // by dropping the generation, so the next pause sends them again.
            if guarded("as-you-type: model check", move || run_model_queue(&app, &field, generation, &raw, &sentences))
                .is_none()
            {
                lock(&MODEL).invalidate();
            }
        });
        if spawned.is_err() {
            log::warn!("[gloss] as-you-type: the model check could not start");
        }
    }

    /// Every surface reads the same cached sentence results. A response for
    /// an older document can still update an unchanged sentence, while a
    /// changed sentence and a cleared generation cannot receive its edits. A
    /// completion for a stale token still refreshes the current field when it
    /// carries the same sentences: the cache is text-keyed, so only exact
    /// text matches reach the marks.
    #[cfg(test)]
    fn model_answered(&mut self, _token: u64, generation: u64, provider_status: ProviderStatus) {
        match provider_status {
            ProviderStatus::Paused { until_ms, deadline, fallback_configured } => {
                self.provider_pause_until_ms = Some(until_ms);
                self.provider_pause_deadline = Some(deadline);
                if let Some(fallback_configured) = fallback_configured {
                    self.provider_pause_fallback_configured = Some(fallback_configured);
                }
            }
            ProviderStatus::Resumed => {
                self.provider_pause_until_ms = None;
                self.provider_pause_deadline = None;
                self.provider_pause_fallback_configured = None;
            }
            ProviderStatus::Unchanged => {}
        }
        if self.reading_is_blocked() {
            self.security_clear();
            return;
        }
        let current = with_watcher(|watcher| {
            watcher
                .field
                .as_ref()
                .filter(|field| self.field.as_ref().map(|current| current.token) == Some(field.token))
                .map(|field| (field.token, field.value.clone()))
        });
        let Some((current_token, raw)) = current else {
            self.refresh_pause_notices();
            return;
        };
        let cached = {
            let mut model = lock(&MODEL);
            if model.generation() != generation {
                drop(model);
                self.refresh_pause_notices();
                return;
            }
            model.resume_pending(current_token, &raw, Instant::now());
            model.cached_suggestions(&raw)
        };
        let open_sentence = self.cards.open_token().and_then(|open| {
            self.sentence_groups()
                .into_iter()
                .find(|group| group.fixes.contains(&(open as usize)))
                .map(|group| (group.start, group.end))
        });
        let local =
            self.suggestions.iter().filter(|suggestion| suggestion.source == "local").cloned().collect::<Vec<_>>();
        self.suggestions = super::cardview::merge_model_answer(&local, &cached);
        self.marks = marks_for(&raw, &self.suggestions);
        let total = self.sentence_groups().len();
        let actions = with_watcher(|watcher| answer_field(watcher, current_token, &raw, total));
        for action in actions {
            self.run_action(action);
        }
        let underlined = self.level() == Some(Level::A) && !self.marks.is_empty();
        let actions = self.lines.counted(underlined);
        self.apply(actions, "check-result");
        if let Some((start, end)) = open_sentence {
            let groups = self.sentence_groups();
            if let Some(group) = groups.iter().find(|group| group.start == start && group.end == end)
                && let Some(&first) = group.fixes.first()
            {
                self.open_card(first as u64);
            } else {
                self.close_card("model-rebased");
            }
        }
        if self.compact_open {
            self.refresh_compact(None, None);
        }
        self.refresh_pause_notices();
        self.emit_badge_checking();
    }

    fn refresh_pause_notices(&mut self) {
        self.sync_problem_dot();
        if self.pause_notice_badge_should_show() || self.suggestions.is_empty() {
            self.show_badge_state("pause-notice");
        }
        if let Some(token) = self.cards.open_token() {
            self.open_card(token);
        }
        if self.compact_open {
            self.refresh_compact(None, None);
        }
    }

    /// Mirrors the shared scheduler pause into the card and compact view
    /// models. A stale request can teach the pause after a focus or privacy
    /// transition, so every allowed event and deadline turn resynchronizes it.
    fn sync_provider_pause(&mut self, now: Instant) -> bool {
        let deadline = {
            let mut model = lock(&MODEL);
            match model.provider_pause_until() {
                Some(until) if now >= until => {
                    model.clear_provider_pause();
                    None
                }
                other => other,
            }
        };
        let until_ms = deadline.map(unix_deadline_for_monotonic);
        let changed = self.provider_pause_deadline != deadline || self.provider_pause_until_ms != until_ms;
        self.provider_pause_deadline = deadline;
        self.provider_pause_until_ms = until_ms;
        if deadline.is_none() {
            self.provider_pause_fallback_configured = None;
        }
        changed
    }

    /// The badge goes beside the visible part of the field. Its window, the
    /// extent of its text and the app's place key are recorded with it. False
    /// when the field is out of sight, or its place is still not known.
    fn place_badge(&self) -> bool {
        let current = self.field.as_ref().and_then(|field| self.geometry_of(field));
        let unknown = current.is_none() && self.badge_waits_for_place;
        let frame = match current {
            Some(current) => current.visible.map(|rect| (rect.x, rect.y, rect.width, rect.height)),
            None if unknown => None,
            // No answer just now: the place it had when its text was read.
            None => self.field.as_ref().and_then(|field| field.frame),
        };
        *lock(&BADGE_FRAME) = frame;
        let Some(frame) = frame else { return current.is_none() && !unknown };
        let field_rect = Rect { x: frame.0, y: frame.1, width: frame.2, height: frame.3 };
        let text = self.field.as_ref().and_then(|field| {
            let range = super::badge_anchor::text_range(
                &field.value,
                field.slice,
                current.and_then(|current| current.visible_range),
            );
            let bounds = range.and_then(|(start, length)| geometry::bounds_for_range(field, start, length));
            super::badge_anchor::text_extent(bounds, range.is_some(), field_rect)
        });
        self.note_badge_surroundings(frame, text);
        true
    }

    fn geometry_of(&self, field: &TextField) -> Option<geometry::FieldGeometry> {
        #[cfg(test)]
        if self.app.is_none() {
            let seen = self.test_place.flatten()?;
            // The scripted screen ends at 900 points.
            let visible = Some(seen.frame).filter(|frame| frame.y < 900.0);
            return Some(geometry::FieldGeometry { visible, visible_range: None });
        }
        geometry::geometry(field)
    }

    /// Records what surrounds the badge drawn at `frame`.
    fn note_badge_surroundings(&self, frame: (f64, f64, f64, f64), text: Option<Rect>) {
        let window = self.source_window.as_ref().map(|window| {
            let (x, y, width, height) = window.frame();
            Rect { x, y, width, height }
        });
        let key = self.front.as_ref().and_then(|front| super::badge_anchor::place_key(&front.identity.bundle, None));
        *lock(&BADGE_AROUND) = Some((frame, BadgeSurroundings { window, text, key }));
    }

    /// The grey badge for a text role without a readable field. It keeps the
    /// front app as its field owner and its source window, and it is shown
    /// only while that source window is verified; otherwise it stays hidden.
    fn show_unavailable(&mut self, frame: Option<Rect>) {
        let Some(frame) = frame else { return };
        self.field_pid = self.front.as_ref().map(|front| front.pid);
        self.source_window = self.field_pid.and_then(|pid| self.capture_source(pid));
        if self.source_check() != Some(true) {
            return;
        }
        *lock(&BADGE_FRAME) = Some((frame.x, frame.y, frame.width, frame.height));
        // The grey badge's text cannot be read, so it may fill the field:
        // a multi-line field keeps the badge off it where there is room.
        let text = super::badge_anchor::text_extent(None, true, frame);
        self.note_badge_surroundings((frame.x, frame.y, frame.width, frame.height), text);
        if let Some(app) = self.app() {
            windows::show_unavailable_badge(&app, self.window_show("no-readable-text"));
        }
    }

    /// Checks the current field text in the background. Only the focused
    /// field of the app in front is read: a stale retained field must not
    /// make a password field or a new app look like the previous target.
    fn check_locally(&mut self) {
        if self.send_local_check() {
            self.local_wait = Some(Instant::now() + LOCAL_RESULT_LIMIT);
            if lock(&BADGE_FRAME).is_some() {
                self.emit_badge_checking();
            } else {
                self.show_badge_state("check-started");
            }
        } else if self.local_wait.is_some() && with_watcher(|watcher| watcher.due_at()).is_none() {
            // Nothing was sent and nothing is planned: no answer will come.
            self.local_wait = None;
            self.show_badge_state("check-not-sent");
        }
    }

    /// True when the request for the current text went out.
    fn send_local_check(&mut self) -> bool {
        if !self.writing_access_allowed() {
            self.denied_clear();
            return false;
        }
        // The pending check timer must not read the source while gloss's own
        // key window sits on it: same guard as the activation path, before
        // any app handle or focus read.
        if self.own_key_now() || self.field.as_ref().is_some_and(|field| !field.editable) {
            return false;
        }
        let Some((pid, own_front, app_name, settings)) = self
            .with_state(|state| {
                let frontmost = state.platform.focused_app()?;
                Some((
                    frontmost.pid,
                    state.platform.is_own_app(frontmost),
                    state.platform.app_name(frontmost).unwrap_or_default(),
                    state.settings(),
                ))
            })
            .flatten()
        else {
            return false;
        };
        if own_front {
            return false;
        }
        if self.front.as_ref().map(|front| front.pid) != Some(pid) {
            self.refresh();
            return false;
        }
        let focus = super::read_if_enabled(&app_name, &settings, || self.read_focus());
        let Some(Focus::Field(field)) = focus else {
            log::info!("[gloss] as-you-type: no field to check");
            self.take_check_missing_focus(focus, &app_name);
            return false;
        };
        // A second edit can land after the notice but before this read. Move
        // the reader and watcher to the new capture instead of emitting a
        // request the watcher would silently discard as stale.
        if !with_watcher(|watcher| {
            watcher.field.as_ref().is_some_and(|watched| watched.token == field.token && watched.value == field.value)
        }) {
            self.take_field(field, &app_name);
            return false;
        }
        let computed = self
            .app()
            .and_then(|app| local_check_request(&app, &field, self.check_started.elapsed(), self.check_origin));
        // Headless tests run without an app: same request with no
        // synced epoch, so the dispatch shape stays covered.
        #[cfg(test)]
        let computed = computed.or_else(|| {
            if self.app.is_none() {
                headless_local_check_request(&field, self.check_started.elapsed(), self.check_origin)
            } else {
                None
            }
        });
        let Some(request) = computed else {
            return false;
        };
        #[cfg(test)]
        if self.app.is_none() {
            self.test_local_requests.push(request);
            self.local_ack = Some(LocalAck::new(field.token, 0, Instant::now()));
            return true;
        }
        let Some(app) = self.app() else { return false };
        emit_local_check(&app, &field, request);
        self.local_ack = Some(LocalAck::new(field.token, 0, Instant::now()));
        true
    }

    /// A missing or unreadable focus on the check timer goes through the
    /// same missing-focus path as the reader: `focus-lost` for a plain loss,
    /// the privacy path for a denied surface, preservation under the own key.
    fn take_check_missing_focus(&mut self, focus: Option<Focus>, app_name: &str) {
        match focus {
            Some(Focus::Field(_)) => {}
            Some(focus @ (Focus::Nothing | Focus::Unreadable { .. })) => self.take_focus(focus, app_name),
            None => self.take_focus(Focus::Nothing, app_name),
        }
    }

    fn clear_current_field(&mut self, reason: CompactHideReason) {
        self.badge_due_at = None;
        self.local_wait = None;
        self.model_wait = None;
        *lock(&BADGE_TIMING) = None;
        self.with_state(crate::text_epoch::clear_authorizations);
        // The clearing below is unconditional: a lock screen, a secure
        // prompt or a switched-off app always drops text, answers and
        // in-flight requests. Only the log line is gated: with nothing
        // drawn or open there is nothing to report, so a locked screen
        // ticking every few hundred milliseconds stays silent.
        if reason != CompactHideReason::Privacy {
            self.privacy_clear_logged = false;
        }
        if self.has_drawn_state() {
            // Privacy clears repeat while a secure surface stays frontmost;
            // one line per episode keeps the log bounded. The flag lives on
            // the reader and resets on an allowed field or non-privacy clear. Dispatch and
            // privacy behaviour are unchanged: only the line is gated.
            if reason == CompactHideReason::Privacy {
                if !self.privacy_clear_logged {
                    self.privacy_clear_logged = true;
                    let reason = self.hide_context.reason(reason.as_str());
                    log::info!("[gloss] overlay-clear reason={reason}");
                }
            } else {
                let reason = self.hide_context.reason(reason.as_str());
                log::info!("[gloss] overlay-clear reason={reason}");
            }
        }
        {
            let fx = self.hover.escaped();
            self.apply_hover_with_reason(&fx, reason.as_str());
        }
        self.close_card_state(reason);
        // No field, no model wait: an expired pause with no text to check
        // would otherwise spin the event loop on privacy checks.
        #[cfg(test)]
        if let Some(field) = self.field.as_ref() {
            lock(&MODEL).detach(field.token);
        } else {
            lock(&MODEL).suspend();
        }
        if let (Some(app), Some(field)) = (self.app(), self.field.as_ref()) {
            let _ = app.emit_to("settings", "automatic-check-detach", field.token);
        }
        let _ = self.with_state(|state| {
            *lock(&state.local_field_check) = None;
        });
        *lock(&LAST_FIELD) = None;
        *lock(&BADGE_FRAME) = None;
        // Hidden explicitly, whatever the watcher reports: a grey badge
        // without a field has no watcher action that would hide it.
        self.set_badge(None, reason.as_str());
        crate::writing::clear_observations();
        if let Some((_, observation)) = self.observed.as_mut() {
            observation.set_value_target(None);
        }
        self.field = None;
        self.badge_press_at = None;
        BADGE_RETURN_ARMED.store(false, std::sync::atomic::Ordering::SeqCst);
        set_badge_focus_return(None);
        self.badge_return_recheck_at = None;
        self.field_pid = None;
        self.local_ack = None;
        geometry::forget_runs();
        self.focus_retry = None;
        self.source_window = None;
        self.source_watch_at = None;
        self.marks.clear();
        // Textual state and open-card layout go with the field. Sentence
        // answers and dismissals live at session scope; callers choose
        // whether to retain or invalidate that memory.
        self.suggestions.clear();
        self.projection = None;
        self.projection_sequence = 0;
        self.overlay_check_show = None;
        self.layout = Layout::default();
        self.cards = CardView::default();
        self.frame_key = None;
        let line_actions = self.lines.cleared();
        self.apply(line_actions, reason.as_str());
        let actions = with_watcher(|watcher| watcher.focus(None, Instant::now()));
        for action in actions {
            self.run_action(action);
        }
    }

    /// The app is out of reach: switched off, permission lost or a security
    /// clear. Callers supply the boundary reason for every surface.
    /// The reason propagates to the card and the panel: a real privacy
    /// boundary never logs `other-app`. Either way the shared sentence
    /// cache, dismissals and in-flight requests are erased and late
    /// responses fenced, on top of the ordinary field clear; ordinary field
    /// focus and clears keep memory.
    fn forget_app(&mut self, reason: CompactHideReason) {
        self.dismissals = Dismissals::default();
        self.clear_app(reason);
    }

    fn clear_app(&mut self, reason: CompactHideReason) {
        self.clear_current_field(reason);
        lock(&MODEL).invalidate();
        if let Some(app) = self.app() {
            emit_check_reset(&app, lock(&MODEL).generation());
        }
        if let Some((_, old)) = self.observed.take()
            && let Some(app) = self.app()
        {
            drop_on_main(&app, old);
        }
        self.front = None;
        self.second_probe = None;
        self.observe_retry = None;
    }

    #[cfg(debug_assertions)]
    fn simulate(&mut self, text: &str) {
        if self.reading_is_blocked() {
            self.security_clear();
            return;
        }
        // The test uses the field the watcher last saw when the focused one is
        // gloss's own window.
        let focused = match geometry::read_focus() {
            Focus::Field(field) => Some(field),
            _ => None,
        };
        let Some(field) = focused.or_else(last_field) else {
            log::info!("[gloss] as-you-type: no focused text field to test");
            return;
        };
        log::info!("[gloss] as-you-type: test input of {} characters", text.chars().count());
        let actions = with_watcher(|watcher| watcher.focused_for_test(text, &field, Instant::now()));
        if self.field.as_ref().map(|current| current.token) != Some(field.token) {
            let line_actions = self.lines.focused();
            self.apply(line_actions, "test-field-changed");
        }
        self.field = Some(field.clone());
        if let Some(app) = self.app() {
            dispatch_local_check(&app, &field, self.check_started.elapsed(), self.check_origin);
        }
        keep_field(&field);
        for action in actions {
            self.run_action(action);
        }
    }

    fn shutdown(&mut self) {
        self.hide_lines("shutdown");
        self.compact_open = false;
        COMPACT_OPEN.store(false, std::sync::atomic::Ordering::SeqCst);
        let app = self.app();
        self.run_on_main(move || {
            let Some(app) = app else { return };
            windows::hide_card(&app, "shutdown");
            windows::hide_panel(&app, "shutdown");
        });
        if let Some((_, old)) = self.observed.take()
            && let Some(app) = self.app()
        {
            drop_on_main(&app, old);
        }
    }
}

/// The observer's callback runs on the main thread; it is removed there so
/// its context is never freed during a call.
fn drop_on_main(app: &AppHandle, observation: observer::Observation) {
    let _ = app.run_on_main_thread(move || drop(observation));
}

/// What the probe sees in the focused element: the text, the bounds of the
/// character at the caret and of the first visible word, with timings.
fn probe_focus(focus: &Focus, read_time: Duration) -> (Verdict, Vec<(&'static str, Duration)>) {
    let mut timings = vec![("text", read_time)];
    let _ = geometry::take_failed_step();
    let reading = match focus {
        Focus::Nothing => Reading {
            text_role: false,
            text_units: None,
            visible: None,
            caret: Asked::NotAsked,
            word: Asked::NotAsked,
            screens: Vec::new(),
        },
        Focus::Unreadable { text_role, .. } => Reading {
            text_role: *text_role,
            text_units: None,
            visible: None,
            caret: Asked::NotAsked,
            word: Asked::NotAsked,
            screens: Vec::new(),
        },
        Focus::Field(field) => {
            let offset = field.slice.unwrap_or(0);
            let units = field.value.encode_utf16().count();
            let current = geometry::geometry(field);
            let visible_range = current.and_then(|current| current.visible_range);
            // Local (slice) bounds of the text on screen.
            let (from, to) = visible_range
                .map(|(start, length)| (start.saturating_sub(offset), (start + length).saturating_sub(offset)))
                .unwrap_or((0, units));
            let mut ask = |what: &'static str, range: Option<(usize, usize)>| match range {
                None => Asked::NotAsked,
                Some((start, end)) => {
                    let started = Instant::now();
                    let answer = geometry::bounds_for_range(field, start + offset, end - start);
                    timings.push((what, started.elapsed()));
                    answer.map_or(Asked::Missing, Asked::Got)
                }
            };
            // The caret is measured only while it is on screen.
            let caret_range = field
                .selection
                .and_then(|(caret, _)| caret.checked_sub(offset))
                .filter(|caret| visible_range.is_none() || (*caret >= from && *caret <= to))
                .and_then(|caret| probe::caret_probe_range(&field.value, caret));
            let caret = ask("caret", caret_range);
            let near = field.selection.and_then(|(caret, _)| caret.checked_sub(offset)).filter(|caret| *caret <= to);
            let word = ask("word", probe::probe_word(&field.value, near, from, to));
            Reading {
                text_role: true,
                text_units: Some(units),
                visible: current.and_then(|current| current.visible),
                caret,
                word,
                screens: geometry::screens(),
            }
        }
    };
    let step = geometry::take_failed_step();
    let verdict = probe::judge(&reading);
    if verdict == Verdict::Level(Level::B)
        && let Focus::Field(field) = focus
        && geometry::text_refusal(field).is_some()
    {
        // This text gets no lines; the next field of the app still may.
        return (Verdict::Retry, timings);
    }
    if let Some(code) = probe::reason_for(&reading) {
        log::info!("[gloss] probe-reading {code} step={}", step.unwrap_or("rectangle-out-of-place"));
        if let Focus::Field(field) = focus {
            let already_reported = lock(&PARAMETERIZED_ATTRIBUTE_FIELDS).contains(&field.token);
            if !already_reported && let Some(names) = geometry::parameterized_attribute_names(field) {
                log_parameterized_attribute_names_once(field.token, &names);
            }
        }
    }
    (verdict, timings)
}

/// Emits the diagnostic once per retained field token. `names` is the only
/// content this log path accepts; the formatter applies the AX-name allowlist.
fn log_parameterized_attribute_names_once(token: u64, names: &[String]) {
    let claimed = probe::should_log_parameterized_names_once(&mut lock(&PARAMETERIZED_ATTRIBUTE_FIELDS), token);
    if claimed {
        log::info!("{}", probe::parameterized_attribute_names_line(names));
    }
}

/// The kind a suggestion is shown as: a mistake, a clearer sentence or a word
/// to learn, as `suggestionKind` in the shared `kinds.ts`.
fn tone_of(suggestion: &Suggestion) -> Tone {
    match suggestion.origin.as_deref() {
        Some("learning") => Tone::Word,
        _ if suggestion.source != "local" && suggestion.category != SuggestionCategory::Error => Tone::Style,
        _ => Tone::Error,
    }
}

/// The marks of a local check, moved from the normalized text the checker
/// saw to the raw text of the field, with the extension's colours: blue for AI
/// wording, red for every correction, whoever found it.
fn marks_for(raw_text: &str, suggestions: &[Suggestion]) -> Vec<Fix> {
    let map = PositionMap::new(raw_text);
    suggestions
        .iter()
        .enumerate()
        .filter(|(_, suggestion)| !suggestion.quiet)
        .filter_map(|(index, suggestion)| {
            let (start, end) = map.raw_range(suggestion.start, suggestion.end)?;
            Fix::new(start, end).map(|fix| fix.with_tone(tone_of(suggestion)).of(index))
        })
        .collect()
}

/// Marks shifted to field offsets and limited to the text on screen.
fn visible_fixes(marks: &[Fix], offset: usize, visible_range: Option<(usize, usize)>, units: usize) -> Vec<Fix> {
    let (from, to) = visible_range.map(|(start, length)| (start, start + length)).unwrap_or((0, units));
    marks
        .iter()
        .map(|fix| Fix { start: fix.start + offset, end: fix.end + offset, ..*fix })
        .filter(|fix| fix.end > from && fix.start < to)
        .collect()
}

/// What the lines are drawn for: this text at this place.
fn frame_key(field: &TextField, current: &geometry::FieldGeometry) -> FrameKey {
    FrameKey {
        field_token: field.token,
        visible: current.visible.map(|rect| (rect.x, rect.y, rect.width, rect.height)),
        visible_range: current.visible_range,
        text_hash: underlines::text_hash(&field.value),
    }
}

/// Whether a slice read at `start` still holds the text on screen.
fn slice_covers(start: usize, length: usize, visible_range: Option<(usize, usize)>) -> bool {
    visible_range.is_none_or(|(location, visible)| location >= start && location + visible <= start + length)
}

/// An empty rich editor: its text is there and holds nothing but the line
/// break of the empty paragraph.
fn is_blank_editor(text: &str) -> bool {
    !text.is_empty() && text.trim().is_empty()
}

fn keep_field(field: &TextField) {
    *lock(&LAST_FIELD) = Some(field.clone());
}

/// Drops the current cloud work before a "forget my texts" POST from Mac
/// settings: the in-flight automatic pipeline (the generation bump also
/// tells the settings webview to drop its session answers) and automatic
/// panel results. The dispatch hold is installed before invalidating either
/// surface and stays in place until the erase request returns.
pub fn forget_cloud_work(app: &AppHandle) {
    let state = app.state::<AppState>();
    let generation = {
        let mut model = lock(&MODEL);
        model.invalidate();
        model.generation()
    };
    emit_check_reset(app, generation);
    send(Event::ForgetDismissals);
    crate::check::clear_forgotten_result(app, &state);
}

fn same_field_element(current: &TextField, next: &TextField) -> Option<bool> {
    #[cfg(test)]
    if current.lease.is_none() && next.lease.is_none() {
        return Some(current.token == next.token);
    }
    observer::same_field_element(current.token, next.token)
}

fn watched_text_is(token: u64, normalized: &str) -> bool {
    with_watcher(|watcher| {
        watcher
            .field
            .as_ref()
            .is_some_and(|field| field.token == token && crate::text::normalize(&field.value) == normalized)
    })
}

/// The fixed public name of one published row type. The projection carries no
/// title of its own, so this maps only its `tab` and `group` flags.
fn published_row_title(row: &CheckRow) -> &'static str {
    if row.group {
        return "Sentence rewrite";
    }
    match row.tab.as_str() {
        "learning" => "Word to learn",
        "ai" => "AI suggestion",
        _ => "Correction",
    }
}

/// Tells the check page which fixes the person dismissed or took back: AI
/// wording waits for the corrections of its sentence, so the rows may change.
fn emit_dismissed_fixes(app: &AppHandle, field: &TextField, suggestions: &[Suggestion], restored: bool) {
    let fixes: Vec<serde_json::Value> = suggestions
        .iter()
        .map(|fix| {
            serde_json::json!({
                "start": fix.start, "end": fix.end, "original": fix.original, "replacement": fix.replacement,
            })
        })
        .collect();
    let _ = app.emit_to(
        "settings",
        "automatic-check-dismissed",
        serde_json::json!({
            "token": field.token,
            "text": crate::text::normalize(&field.value),
            "restored": restored,
            "fixes": fixes,
        }),
    );
}

fn emit_check_reset(app: &AppHandle, generation: u64) {
    let _ = app.emit_to("settings", "automatic-check-reset", generation);
}

/// Sentence memory lives in the webview; the reader still decides whether
/// this exact capture may reach the server, and reads the caret of the
/// captured field itself to mark an unfinished sentence under the cursor.
/// The webview never sends text for accounting, only counts; the sent text
/// travels in this call's own arguments.
/// The exact reason the webview asked for this batch: typing, focus,
/// retry or resume. Anything else is untrusted input and counts as unknown.
fn canonical_auto_reason(raw: Option<&str>) -> &'static str {
    match raw {
        Some("typing") => "typing",
        Some("focus") => "focus",
        Some("retry") => "retry",
        Some("user-retry") => "user-retry",
        Some("resume") => "resume",
        _ => "unknown",
    }
}

const MAX_AUTO_CHECK_SENTENCES: usize = 8;
const MAX_MEMORY_ONLY_SENTENCES: usize = 256;

#[expect(clippy::too_many_arguments, reason = "internal helper keeps its call shape")]
pub async fn proofread_auto_check(
    state: &AppState,
    token: u64,
    generation: u64,
    text: &str,
    batch_text: &str,
    sentences: &[String],
    reason: Option<&str>,
    cache_hits: u32,
    known_epoch: u64,
    fresh: bool,
    memory_only: bool,
    last_attempt: bool,
) -> serde_json::Value {
    let deferred = || serde_json::json!({ "status": "deferred" });
    let reason = canonical_auto_reason(reason);
    let max_sentences = if memory_only { MAX_MEMORY_ONLY_SENTENCES } else { MAX_AUTO_CHECK_SENTENCES };
    if sentences.is_empty()
        || sentences.len() > max_sentences
        || batch_text.encode_utf16().count() > 6000
        || batch_text != sentences.join(" ")
        || sentences
            .iter()
            .any(|sentence| sentence.is_empty() || sentence.trim() != sentence || !text.contains(sentence))
    {
        return serde_json::json!({ "status": "failed" });
    }
    let Some(field) = last_field().filter(|field| field.token == token && field.editable) else { return deferred() };
    let same_session = || lock(&MODEL).generation() == generation && state.settings().check_as_you_type;
    let allowed =
        || same_session() && state.platform.writing_access_allowed() && state.platform.writing_target_allowed(&field);
    let current = || allowed() && watched_text_is(token, text);
    if !current() {
        return deferred();
    }
    if let Some(session) = state.session() {
        // Bootstrap before checking the webview's epoch. A restart starts
        // with no grants, and passes a newer epoch back without a text send.
        if let Some(epoch) = crate::text_epoch::sync_epoch(state, &session).await
            && known_epoch != epoch
        {
            return serde_json::json!({ "status": "failed", "epoch": epoch });
        }
    }
    let caret = if memory_only {
        None
    } else {
        (crate::text::normalize(&field.value) == text)
            .then(|| crate::check::normalized_insertion_point(&field))
            .flatten()
    };
    let unfinished = if memory_only { 0 } else { crate::check::unfinished_in_batch_at_caret(text, sentences, caret) };
    let model_generation = lock(&MODEL).generation();
    let sent_session = state.session().map(|session| (session.token, session.cookie_name));
    let result = if memory_only {
        crate::check::proofread_memory_sentences_with_trigger(
            state, batch_text, sentences, current, reason, cache_hits, token, text,
        )
        .await
    } else {
        // A retry authorizes its exact scope like a deliberate check, but
        // the fresh flag is reserved for explicit actions that request it.
        let deliberate = fresh || matches!(reason, "retry" | "user-retry");
        crate::check::proofread_sentences_with_trigger(
            state, batch_text, sentences, current, reason, unfinished, cache_hits, deliberate, token, text,
        )
        .await
    };
    // No stale replies, even on a 409: the session may have been replaced
    // while the request was in flight, and a conflict for another session
    // must not teach this one a new epoch.
    if state.session().map(|session| (session.token, session.cookie_name)) != sent_session {
        return deferred();
    }
    // The epoch or the session may have moved while the request was in
    // flight (forget, sign-out, origin switch): a stale answer is dropped,
    // never shown or cached.
    if lock(&MODEL).generation() != model_generation {
        return deferred();
    }
    if !allowed() {
        return deferred();
    }
    match result {
        Ok(mut response) => {
            // Check-memory revisions ride on every ready reply when the
            // server sends them: the webview adopts the epoch and settings
            // revision, and learns the dismissal revision without a poll.
            let revisions =
                (response.text_epoch.take(), response.decisions_revision.take(), response.settings_revision.take());
            let with_revisions = |mut value: serde_json::Value| {
                if let Some(epoch) = revisions.0 {
                    value["textEpoch"] = serde_json::json!(epoch);
                }
                if let Some(revision) = revisions.1 {
                    value["decisionsRevision"] = serde_json::json!(revision);
                }
                if let Some(revision) = &revisions.2 {
                    value["settingsRevision"] = serde_json::json!(revision);
                }
                value
            };
            if memory_only {
                crate::problem::clear_offline();
                let Some(unknown) = response.unknown.as_ref() else {
                    log::info!("[gloss] as-you-type: memory lookup answer missing unknown");
                    return serde_json::json!({ "status": "failed" });
                };
                if unknown.iter().any(|&index| index >= sentences.len()) {
                    log::info!("[gloss] as-you-type: memory lookup answer out of range");
                    return serde_json::json!({ "status": "failed" });
                }
                with_revisions(serde_json::json!({
                    "status": "ready",
                    "suggestions": response.suggestions,
                    "textHash": response.text_hash,
                    "unknown": unknown,
                    "outdated": response.outdated.unwrap_or_default(),
                }))
            } else {
                crate::problem::clear();
                with_revisions(
                    serde_json::json!({ "status": "ready", "suggestions": response.suggestions, "textHash": response.text_hash }),
                )
            }
        }
        Err(crate::api::ApiError::TextsForgotten { epoch }) => {
            serde_json::json!({ "status": "failed", "epoch": epoch })
        }
        Err(crate::api::ApiError::ProviderPaused { retry_at_ms, .. }) => paused_answer(retry_at_ms, last_attempt),
        Err(crate::api::ApiError::Server { code, .. }) if code == "writing_paused" => {
            // Held because the server never told its text epoch: it did not
            // answer, and the window must not call this text good.
            if state.session().is_some_and(|session| crate::text_epoch::unreachable(state, &session)) {
                crate::problem::note(&crate::api::ApiError::Network);
            }
            deferred()
        }
        Err(error) => {
            if memory_only {
                log::info!("[gloss] as-you-type: memory lookup unavailable");
                // The lookup asks no provider, so only the connection counts.
                if matches!(error, crate::api::ApiError::Network | crate::api::ApiError::Unauthorized) {
                    crate::problem::note(&error);
                }
            } else {
                log::info!("[gloss] as-you-type: model proofread unavailable");
                crate::problem::note(&error);
                // No problem to repair, but the window must not call the text good.
                if matches!(&error, crate::api::ApiError::Server { code, .. } if code == "ai_disabled") {
                    return serde_json::json!({ "status": "failed", "aiOff": true });
                }
            }
            serde_json::json!({ "status": "failed" })
        }
    }
}

/// The answer to a check the provider asked to repeat later. After the last
/// automatic attempt the window asks no more by itself, and an unchecked text
/// must not look like a good one once the pause is over.
fn paused_answer(retry_at_ms: u64, last_attempt: bool) -> serde_json::Value {
    if last_attempt {
        crate::problem::note(&crate::api::ApiError::BadResponse);
    }
    serde_json::json!({ "status": "deferred", "retryAtMs": retry_at_ms })
}

/// A full cache hit serves a new capture without any HTTP attempt. The
/// webview calls once per capture text; a stale call for another field or
/// session stays silent. Counts only, never text.
pub fn note_auto_cache_hit(token: u64, generation: u64, hits: u32) {
    let hits = hits.min(1_000_000);
    if hits == 0 {
        return;
    }
    let current = lock(&MODEL).generation() == generation && last_field().is_some_and(|field| field.token == token);
    if !current {
        return;
    }
    log::info!("[gloss] cache hits={hits} sent=0");
}

fn dispatch_local_check(app: &AppHandle, field: &TextField, elapsed: Duration, origin: CheckOrigin) {
    if let Some(request) = local_check_request(app, field, elapsed, origin) {
        emit_local_check(app, field, request);
    }
}

/// The post-write-back twin: the local check runs as on a focus request (it
/// never arms a model dispatch by itself) and carries the applied edits so
/// the webview derives the changed sentences instead of re-checking them.
fn dispatch_local_check_with_applied(
    app: &AppHandle,
    field: &TextField,
    elapsed: Duration,
    applied: LocalCheckApplied,
) {
    if let Some(mut request) = local_check_request(app, field, elapsed, CheckOrigin::Focus) {
        request.applied = Some(applied);
        emit_local_check(app, field, request);
    }
}

/// UTF-16 offset of a byte offset inside `text` (the unit every range on the
/// wire uses, like the webview and the server).
fn utf16_offset(text: &str, byte_offset: usize) -> usize {
    text[..byte_offset.min(text.len())].encode_utf16().count()
}

/// The single edit that turns `before` into `after` (common prefix/suffix),
/// in UTF-16 units into `before`; empty when the texts are equal. Used for
/// undo, where the exact applied span is one changed region.
fn diff_edit(before: &str, after: &str) -> Vec<crate::api::CheckMemoryAppliedEdit> {
    if before == after {
        return Vec::new();
    }
    let before_chars: Vec<(usize, char)> = before.char_indices().collect();
    let after_chars: Vec<(usize, char)> = after.char_indices().collect();
    let mut prefix = 0;
    while prefix < before_chars.len() && prefix < after_chars.len() && before_chars[prefix].1 == after_chars[prefix].1 {
        prefix += 1;
    }
    let mut suffix = 0;
    while suffix < before_chars.len() - prefix
        && suffix < after_chars.len() - prefix
        && before_chars[before_chars.len() - 1 - suffix].1 == after_chars[after_chars.len() - 1 - suffix].1
    {
        suffix += 1;
    }
    let start_byte = before_chars.get(prefix).map(|(at, _)| *at).unwrap_or(before.len());
    let end_byte = before_chars.get(before_chars.len() - suffix).map(|(at, _)| *at).unwrap_or(before.len());
    let replacement_end_byte = after_chars.get(after_chars.len() - suffix).map(|(at, _)| *at).unwrap_or(after.len());
    vec![crate::api::CheckMemoryAppliedEdit {
        start: utf16_offset(before, start_byte),
        end: utf16_offset(before, end_byte),
        replacement: after[start_byte.min(after.len())..replacement_end_byte].to_string(),
    }]
}

/// Identity and epoch fenced at the proven action (successful write-back or
/// dismissal): the exact session, its epoch and gate revision, the model
/// generation, and the field token the grants were captured for. The post
/// thread re-verifies all of it before sending anything, so a forget, a
/// sign-out or a learner switch between capture and thread start drops the
/// posts instead of uploading pre-forget text under the new identity.
struct BoundCheckMemoryPosts {
    session: crate::api::Session,
    epoch: u64,
    revision: u64,
    generation: u64,
    field_token: u64,
}

fn capture_bound_check_memory_posts(app: &AppHandle, field_token: u64) -> Option<BoundCheckMemoryPosts> {
    let state = app.state::<AppState>();
    let session = state.session()?;
    if !crate::text_epoch::session_is_current(&state, &session) {
        return None;
    }
    let (epoch, _authorized, revision) = crate::text_epoch::bound_view(&state, &session, field_token)?;
    Some(BoundCheckMemoryPosts { session, epoch, revision, generation: lock(&MODEL).generation(), field_token })
}

/// Fire-and-forget check-memory posts (applied/dismissed) on a named thread.
/// `bound` was captured at the proven action; the thread aborts unless the
/// live session, epoch, gate revision and generation all still match, and
/// re-checks each applied occurrence against the live grants at a positive
/// epoch. Failures are logged by counts only.
fn spawn_check_memory_posts(
    app: AppHandle,
    bound: BoundCheckMemoryPosts,
    applied: Vec<(String, u32, Vec<crate::api::CheckMemoryAppliedEdit>)>,
    dismissed_keys: Vec<String>,
) {
    if applied.is_empty() && dismissed_keys.is_empty() {
        return;
    }
    let spawned = std::thread::Builder::new().name("gloss-check-memory".into()).spawn(move || {
        let state = app.state::<AppState>();
        if !crate::text_epoch::session_is_current(&state, &bound.session) {
            return;
        }
        if lock(&MODEL).generation() != bound.generation {
            return;
        }
        let Some((epoch, _authorized, revision)) =
            crate::text_epoch::bound_view(&state, &bound.session, bound.field_token)
        else {
            return;
        };
        if epoch != bound.epoch || revision != bound.revision {
            return;
        }
        let mut derived = 0u32;
        for (before, _occurrence, edits) in &applied {
            if tauri::async_runtime::block_on(state.client.post_check_memory_applied(
                &bound.session,
                epoch,
                None,
                before,
                edits,
            ))
            .unwrap_or(false)
            {
                derived += 1;
            }
        }
        let mut posted = 0u32;
        for key in &dismissed_keys {
            if tauri::async_runtime::block_on(state.client.post_check_memory_dismissed(&bound.session, epoch, key))
                .is_ok()
            {
                posted += 1;
            }
        }
        if derived > 0 || posted > 0 {
            log::info!("[gloss] check memory: applied derived={derived} dismissed posted={posted}");
        }
    });
    if spawned.is_err() {
        log::warn!("[gloss] check memory: post thread could not start");
    }
}

fn local_check_request(
    app: &AppHandle,
    field: &TextField,
    elapsed: Duration,
    origin: CheckOrigin,
) -> Option<LocalCheckRequest> {
    if !field.editable {
        return None;
    }
    let text = &field.value;
    if text.trim().is_empty() || text.chars().count() > MAX_CHARS {
        return None;
    }
    let is_armed = with_watcher(|watcher| {
        watcher.field.as_ref().is_some_and(|watched| watched.token == field.token && &watched.value == text)
    });
    if !is_armed {
        return None;
    }
    let normalized = crate::text::normalize(text);
    let (text_epoch, authorized) = app
        .try_state::<AppState>()
        .and_then(|state| state.session().map(|session| (state, session)))
        .map(|(state, session)| crate::text_epoch::request_view(&state, &session, field.token))
        .unwrap_or((0, Vec::new()));
    Some(LocalCheckRequest {
        token: field.token,
        generation: lock(&MODEL).generation(),
        text: normalized,
        elapsed_ms: elapsed.as_millis().min(u64::MAX as u128) as u64,
        caret: crate::check::normalized_insertion_point(field),
        text_epoch,
        authorized,
        origin,
        applied: None,
        spoken: crate::dictation::just_spoken(),
    })
}

/// The headless-test twin of `local_check_request`: no app state to sync
/// the epoch from, so the epoch travels as zero with no authorizations.
#[cfg(test)]
fn headless_local_check_request(
    field: &TextField,
    elapsed: Duration,
    origin: CheckOrigin,
) -> Option<LocalCheckRequest> {
    if !field.editable {
        return None;
    }
    let text = &field.value;
    if text.trim().is_empty() || text.chars().count() > MAX_CHARS {
        return None;
    }
    let is_armed = with_watcher(|watcher| {
        watcher.field.as_ref().is_some_and(|watched| watched.token == field.token && &watched.value == text)
    });
    if !is_armed {
        return None;
    }
    Some(LocalCheckRequest {
        token: field.token,
        generation: lock(&MODEL).generation(),
        text: crate::text::normalize(text),
        elapsed_ms: elapsed.as_millis().min(u64::MAX as u128) as u64,
        caret: crate::check::normalized_insertion_point(field),
        text_epoch: 0,
        authorized: Vec::new(),
        origin,
        applied: None,
        spoken: None,
    })
}

fn emit_local_check(app: &AppHandle, field: &TextField, request: LocalCheckRequest) {
    keep_field(field);
    log::info!("[gloss] as-you-type: local check for {} characters", field.value.chars().count());
    if app.emit_to("settings", "automatic-local-check", request).is_err() {
        log::info!("[gloss] as-you-type: local checker is unavailable");
    }
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct LocalCheckRequest {
    token: u64,
    generation: u64,
    text: String,
    elapsed_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    caret: Option<usize>,
    /// The text epoch the reader synced for this origin (0 while unknown or
    /// nothing forgotten). The webview blocks ambient batches at a positive
    /// epoch unless their sentences are authorized; the reader enforces the
    /// same rule again before any HTTP attempt.
    text_epoch: u64,
    /// The authorized occurrences of this field for the epoch: exact
    /// normalized sentences with their index among the identical sentences.
    /// The scope of a deliberate check, or sentences a verified human edit
    /// produced here. Bounded, so the event stays small.
    authorized: Vec<crate::text_epoch::AuthorizedSentence>,
    /// Why this check was asked for, as decided by the reader that knows
    /// whether the field or its text changed.
    origin: CheckOrigin,
    /// Present only right after a verified write-back (accept or undo): the
    /// exact normalized text before the write and the applied edits in
    /// document coordinates, so the webview derives its session answers
    /// instead of arming a new model dispatch. Local checks still run.
    #[serde(skip_serializing_if = "Option::is_none")]
    applied: Option<LocalCheckApplied>,
    /// What was dictated in the last moments: the person's own words, however
    /// many of them appear in the field at once.
    #[serde(skip_serializing_if = "Option::is_none")]
    spoken: Option<String>,
}

/// The write-back behind a local check request: `before` is the whole
/// normalized field text before the write; edits are in UTF-16 units into it.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct LocalCheckApplied {
    before: String,
    edits: Vec<crate::api::CheckMemoryAppliedEdit>,
}

/// Why a local check was requested. Serialized in the wire labels the
/// webview uses for model requests.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
enum CheckOrigin {
    Focus,
    Typing,
}

/// Records what the webview says about its check. The problem and the log line
/// do not wait for the reader, which may be on a denied surface.
pub fn local_check_reported(report: LocalCheckReport) {
    match report {
        // The page says how its check is, so a problem that came only from
        // unconfirmed requests ends with the first confirmed one.
        LocalCheckReport::Received { failing, .. } => {
            if crate::problem::set_local_failed(failing) && !failing {
                log::info!("[gloss] as-you-type: check available again");
            }
        }
        LocalCheckReport::Retrying { attempt, reason } => {
            log::warn!("[gloss] as-you-type: check failed reason={reason:?} attempt={attempt}, trying again");
        }
        LocalCheckReport::Failed { reason } => {
            log::warn!("[gloss] as-you-type: check unavailable reason={reason:?}");
            crate::problem::set_local_failed(true);
        }
        LocalCheckReport::Working => {
            if crate::problem::set_local_failed(false) {
                log::info!("[gloss] as-you-type: check available again");
            }
        }
    }
    send(Event::LocalCheckReported(report));
}

pub fn complete_check_projection(
    token: u64,
    generation: u64,
    sequence: u64,
    text: String,
    local_suggestions: Vec<Suggestion>,
    suggestions: Vec<Suggestion>,
    projection: CheckProjection,
) {
    send(Event::CheckProjection {
        token,
        generation,
        sequence,
        text,
        local_suggestions,
        suggestions,
        projection: Box::new(projection),
    });
}

// Reading the same AX element again must preserve both the pending debounce
// and the checked result. Only changed text restarts the wait.
fn update_focus(watcher: &mut Watcher, value: Option<(String, u64)>, now: Instant) -> Vec<Action> {
    let same = match (&value, watcher.field.as_ref()) {
        (Some((_, token)), Some(field)) => field.token == *token,
        (None, None) => true,
        _ => false,
    };
    if !same {
        watcher.focus(value, now)
    } else if let Some((text, _)) = value {
        watcher.typed(text, now)
    } else {
        Vec::new()
    }
}

fn answer_field(watcher: &mut Watcher, token: u64, text: &str, fixes: usize) -> Vec<Action> {
    if !watcher.shows(token) {
        return Vec::new();
    }
    watcher.answered(text, fixes)
}

/// A program write changed the field without an Accessibility notice yet.
/// Bring the same field token up to the written text before reporting the
/// remaining actionable sentences. `typed` would hide the badge and arm a
/// new check; this keeps the existing debounce and only resynchronizes the
/// value the real `answered` call needs.
fn refresh_watcher_after_write(watcher: &mut Watcher, token: u64, text: &str, remaining: usize) -> Vec<Action> {
    if watcher.field.as_ref().is_some_and(|field| field.token == token) {
        if let Some(field) = watcher.field.as_mut() {
            field.value = text.to_owned();
        }
    }
    answer_field(watcher, token, text, remaining)
}

/// Manual test hook: treats `text` as the typed value of the frontmost text
/// field, the same way a value notification does. Used by the owner check and
/// the documentation; the normal path never calls it.
#[cfg(debug_assertions)]
pub fn simulate_typing(_app: &AppHandle, text: &str) {
    if !send(Event::Simulate(text.to_owned())) {
        log::info!("[gloss] as-you-type: the field reader is not running");
    }
}

/// The learner clicked the badge: open the compact window with the current fixes.
/// The badge stays visible while the reader opens and retains the window.
pub fn badge_click(app: &AppHandle) {
    let Some(field) = last_field() else {
        log::info!("[gloss] window-open-refused surface=compact reason=no-field");
        return;
    };
    log::info!("[gloss] as-you-type: badge click dispatched reason=badge-click");
    if !send(Event::CardIntent(CardIntent::SeeMore)) {
        crate::check::open_field(app, field);
    }
}

/// Card intents from the card/compact webviews (Tauri commands).
pub fn card_hover_enter() {
    send(Event::CardIntent(CardIntent::HoverEnter));
}

/// The pointer left the card window.
pub fn card_hover_leave() {
    send(Event::CardIntent(CardIntent::HoverLeave));
}

/// Escape was pressed in the card window.
pub fn card_escape() {
    send(Event::CardIntent(CardIntent::Escape));
}

/// The learner accepted the suggestion shown for `token`.
pub fn card_accept(token: u64, replacement: Option<String>) {
    send(Event::CardIntent(CardIntent::Accept { token, replacement }));
}

/// The learner dismissed the suggestion shown for `token`.
pub fn card_dismiss(token: u64) {
    send(Event::CardIntent(CardIntent::Dismiss { token }));
}

pub fn card_fix_all(field_token: u64, ids: Vec<String>) {
    send(Event::CardIntent(CardIntent::FixAll { field_token, ids }));
}

/// The learner took back the last Accept or Dismiss (Undo link).
pub fn card_undo() {
    send(Event::CardIntent(CardIntent::Undo));
}

/// The learner asked for the full list behind the card.
pub fn card_see_more(token: u64) {
    send(Event::CardIntent(CardIntent::SeeInList { token }));
}

pub async fn card_proofread_details(state: &AppState, original: &str, corrected: &str) -> Option<serde_json::Value> {
    if original.is_empty()
        || original == corrected
        || crate::text::utf16_len(original) > 660
        || crate::text::utf16_len(corrected) > 660
    {
        return None;
    }
    let field = last_field()?;
    let text = crate::text::normalize(&field.value);
    if !text.contains(original) {
        return None;
    }
    let session = state.session()?;
    let generation = lock(&MODEL).generation();
    let allowed = || {
        lock(&MODEL).generation() == generation
            && state.settings().check_as_you_type
            && state.platform.writing_access_allowed()
            && state.platform.writing_target_allowed(&field)
            && watched_text_is(field.token, &text)
            && crate::text_epoch::session_is_current(state, &session)
    };
    let (epoch, authorized, revision) = crate::text_epoch::bound_view(state, &session, field.token)?;
    if !allowed() || epoch > 0 && !authorized.iter().any(|item| item.sentence == original) {
        return None;
    }
    let answer = state.client.proofread_details(&session, original, corrected, epoch).await.ok()?;
    let (current_epoch, _, current_revision) = crate::text_epoch::bound_view(state, &session, field.token)?;
    (allowed() && current_epoch == epoch && current_revision == revision).then_some(answer)
}

/// The learner asked for the corrected sentence on the clipboard after a
/// refused write ("Copy fix" in the compact window).
pub fn card_copy_fix(token: u64) {
    send(Event::CardIntent(CardIntent::CopyFix { token }));
}

/// The compact window shows another sentence: move the highlight there.
pub fn compact_preview(token: u64) {
    send(Event::CardIntent(CardIntent::Preview { token }));
}

/// The panel asked to dismiss (parent wires the native hide in check.rs /
/// windows.rs): sends the intent; the reader closes with `panel-dismiss`.
pub fn dismiss_compact() {
    send(Event::PanelDismiss);
}

pub fn last_field() -> Option<TextField> {
    lock(&LAST_FIELD).clone()
}

/// Checks only the retained field's process, from the native window order.
pub(crate) fn last_field_app_owned(platform: &dyn platform::Platform) -> bool {
    lock(&LAST_FIELD).as_ref().is_some_and(|field| platform.writing_field_app_owned(field))
}

/// What surrounds the field the badge belongs to: the window that holds it,
/// the part of the field its text covers and the key the dragged place is
/// saved under. Rectangles and an app id only, never the text itself.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct BadgeSurroundings {
    pub window: Option<Rect>,
    pub text: Option<Rect>,
    pub key: Option<String>,
}

/// The surroundings of the badge's current field. Unknown parts are None;
/// the key falls back to the app the reader watches.
pub fn badge_surroundings() -> BadgeSurroundings {
    let frame = badge_frame();
    let recorded = lock(&BADGE_AROUND).as_ref().filter(|(at, _)| Some(*at) == frame).map(|(_, around)| around.clone());
    let mut around = recorded.unwrap_or_default();
    if around.key.is_none() {
        around.key = lock(&FRONT_PLACE).as_ref().map(|(_, key)| key.clone());
    }
    around
}

/// The app the reader watches: (its name as the menu shows it, its place key).
pub fn front_place_key() -> Option<(String, String)> {
    lock(&FRONT_PLACE).clone()
}

/// The badge drag started or ended (see `windows::begin_badge_drag`).
pub fn badge_drag_changed(running: bool) {
    let was_running = BADGE_DRAGGING.swap(running, std::sync::atomic::Ordering::SeqCst);
    if running {
        BADGE_RETURN_ARMED.store(false, std::sync::atomic::Ordering::SeqCst);
        set_badge_focus_return(None);
    } else if was_running {
        BADGE_RETURN_ARMED.store(true, std::sync::atomic::Ordering::SeqCst);
    }
}

fn badge_dragging() -> bool {
    BADGE_DRAGGING.load(std::sync::atomic::Ordering::SeqCst)
}

fn set_badge_focus_return(at: Option<Instant>) {
    *lock(&BADGE_FOCUS_RETURN_UNTIL) = at.map(|at| at + BADGE_PRESS_WINDOW);
}

fn badge_focus_return_until() -> Option<Instant> {
    *lock(&BADGE_FOCUS_RETURN_UNTIL)
}

/// The visible part of the field the badge belongs to, in Accessibility points.
pub fn badge_frame() -> Option<(f64, f64, f64, f64)> {
    lock(&BADGE_FRAME).or_else(|| last_field().and_then(|field| field.frame))
}

/// A successful writing-model or provider-key write changes what the model
/// answers: empty the session sentence cache and fence older responses. The
/// desktop writing context is English-only and has no language setting.
pub fn invalidate_model_cache() {
    let generation = {
        let mut model = lock(&MODEL);
        model.invalidate();
        model.generation()
    };
    send(Event::CheckReset { generation });
}

/// A successful writing-model or provider-key write (`writing_context_changed`
/// in `commands.rs`): like [`invalidate_model_cache`], plus the provider
/// pause is lifted, because it belonged to the old key or model. Generic
/// invalidation (privacy boundaries, disabled programs) keeps its pause.
pub fn invalidate_model_cache_for_writing_context() {
    let generation = {
        let mut model = lock(&MODEL);
        model.invalidate();
        model.clear_provider_pause();
        model.generation()
    };
    send(Event::CheckReset { generation });
}

/// The proofread client checks this immediately before its HTTP request so a
/// queued or manually opened proofread cannot bypass the scheduler pause.
pub fn provider_pause_retry_at_ms() -> Option<u64> {
    let now = Instant::now();
    let mut model = lock(&MODEL);
    match model.provider_pause_until() {
        Some(until) if now < until => Some(unix_deadline_for_monotonic(until)),
        Some(_) => {
            model.clear_provider_pause();
            None
        }
        None => None,
    }
}

/// The context fence a proofread request carries while it is out: the model
/// generation and the provider-pause clear epoch. Either changes when the
/// writing key or model changes (`invalidate_model_cache_for_writing_context`),
/// and the epoch also changes when the person presses "Try again".
pub fn provider_pause_fence() -> (u64, u64) {
    let model = lock(&MODEL);
    (model.generation(), model.provider_pause_epoch())
}

/// Record a provider pause learned by any proofread path and refresh an open
/// card or compact window, unless the context fence has moved since the
/// request left (a late pause answer from the old key or model is dropped).
/// The server-provided timestamp is safe; no provider response body crosses
/// this boundary. Returns the pause deadline in unix ms, or None when fenced.
pub fn note_provider_pause_at_fence(
    retry_at_ms: u64,
    fallback_configured: Option<bool>,
    fence: (u64, u64),
) -> Option<u64> {
    let (_, suggested_deadline) = clamp_provider_deadline(retry_at_ms, Instant::now());
    let deadline = {
        let mut model = lock(&MODEL);
        if (model.generation(), model.provider_pause_epoch()) != fence {
            return None;
        }
        model.pause_provider_until(suggested_deadline);
        model.provider_pause_until().unwrap_or(suggested_deadline)
    };
    let until_ms = unix_deadline_for_monotonic(deadline);
    send(Event::ProviderPauseChanged { fallback_configured });
    Some(until_ms)
}

/// "Try again" on a lasting problem: forget it and check the field again.
/// "Check with AI" does the same with `release`, for a text that waited.
/// A provider pause is lifted first, so the retry that follows is a real
/// request; the automatic-send limit is untouched (a deliberate retry is
/// already exempt there, as before).
pub fn retry_after_problem(release: bool) {
    crate::problem::clear();
    if !release {
        lock(&MODEL).clear_provider_pause();
    }
    send(Event::RetryCheck { release });
}

/// Re-reads the setting after it changed in the settings window.
pub fn settings_changed(app: &AppHandle) {
    let state = app.state::<AppState>();
    if state.settings().check_as_you_type {
        start(app);
    } else {
        *lock(&state.local_field_check) = None;
        stop_reader(app);
        // Checking switched off: no sentence text or answer stays cached.
        lock(&MODEL).invalidate();
        emit_check_reset(app, lock(&MODEL).generation());
        windows::hide_badge_with(app, "checking-disabled");
    }
}

/// Stops Accessibility reads and removes the badge after permission is revoked.
pub fn stop_for_permission(app: &AppHandle) {
    stop_reader(app);
    // Accessibility revoked: erase every cached sentence text and answer.
    lock(&MODEL).invalidate();
    emit_check_reset(app, lock(&MODEL).generation());
    *lock(&app.state::<AppState>().local_field_check) = None;
    crate::writing::clear_observations();
    windows::hide_badge_with(app, "permission-revoked");
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auto_check::DEBOUNCE;

    fn answered_hunk() -> ai_schedule::CachedHunk {
        ai_schedule::CachedHunk {
            start: 4,
            end: 6,
            original: "go".into(),
            replacement: "went".into(),
            reason: "Past simple.".into(),
            category: "error".into(),
            meaning_change: false,
        }
    }

    #[test]
    fn three_sentence_edit_uses_one_request_and_rebases_recorded_hunks() {
        let fixture: serde_json::Value =
            serde_json::from_str(include_str!("../../../../tests/fixtures/sentence-proofread-response.json"))
                .expect("recorded sentence fixture parses");
        let sentences = fixture["sentences"].as_array().expect("recorded sentences");
        let text = fixture["text"].as_str().expect("recorded text");
        let mut schedule = ModelSchedule::default();
        let start = Instant::now();
        schedule.typed(7, text, start - ai_schedule::MODEL_PAUSE - Duration::from_millis(10));
        let queued = schedule.after_local_check(7, text, start).expect("production scheduler queues the edit");
        let slices: Vec<String> = queued.iter().map(|sentence| sentence.text.clone()).collect();
        assert_eq!(slices.len(), 3, "fixture is one field edit with three changed sentences");

        // Replay the previous per-sentence dispatch policy against these same
        // recorded sentences: it performs one transport call for each one.
        let mut baseline_calls = 0;
        for sentence in &queued {
            let _ = request_model_batch(std::slice::from_ref(sentence), |_, _| {
                baseline_calls += 1;
            });
        }
        assert_eq!(baseline_calls, 3, "the pre-batch policy issues three requests");

        let mut recorded = Vec::new();
        for (sentence_index, sentence) in sentences.iter().enumerate() {
            for hunk in sentence["model"].as_array().expect("recorded model hunks") {
                let category = match hunk["category"].as_str().unwrap_or("error") {
                    "style" => SuggestionCategory::Style,
                    "expression" => SuggestionCategory::Expression,
                    _ => SuggestionCategory::Error,
                };
                recorded.push(Suggestion {
                    id: format!("recorded-{sentence_index}-{}", recorded.len()),
                    source: "model".into(),
                    category,
                    start: hunk["start"].as_u64().expect("UTF-16 start") as usize,
                    end: hunk["end"].as_u64().expect("UTF-16 end") as usize,
                    original: hunk["original"].as_str().expect("original").into(),
                    replacement: hunk["replacement"].as_str().expect("replacement").into(),
                    reason: hunk["reason"].as_str().expect("reason").into(),
                    meaning_change: hunk["meaningChange"].as_bool().unwrap_or(false),
                    meaning: None,
                    decision_key: None,
                    ipa: None,
                    origin: None,
                    word: None,
                    quiet: false,
                });
            }
        }

        let mut calls = 0;
        let (response, request_text, normalized) = request_model_batch(&queued, |request_text, request_sentences| {
            calls += 1;
            assert_eq!(request_text, text);
            assert_eq!(request_sentences, slices);
            recorded
        });
        let generation = schedule.generation();
        let grouped = cache_model_batch_response(&mut schedule, generation, &request_text, &normalized, response)
            .expect("the recorded answer lands in the production sentence cache");

        assert_eq!(calls, 1, "one three-sentence edit makes one proofread request");
        assert_eq!(baseline_calls, 3);
        assert_eq!(grouped.len(), 3);
        assert_eq!(grouped.iter().map(Vec::len).collect::<Vec<_>>(), [2, 1, 2]);
        assert_eq!(grouped[0][0].original, "go");
        assert_eq!(grouped[1][0].original, "you the situation");
        assert_eq!(grouped[2][0].original, "Their is");
        assert_eq!(grouped[1][0].start, 18, "second sentence ranges are sentence-local in cache");
        assert_eq!(schedule.cached_suggestions(text).len(), 5, "all recorded ranges remain applicable");
    }

    #[test]
    fn batch_answer_uses_exact_sentence_boundaries_with_abbreviations() {
        let slices = vec!["For example, e.g. this case.".to_owned(), "We has a dog.".to_owned()];
        let queued = slices
            .iter()
            .scan(0usize, |start, sentence| {
                let item = ai_schedule::Sentence {
                    text: sentence.clone(),
                    start: *start,
                    end: *start + sentence.len(),
                    hash: 0,
                };
                *start = item.end + 1;
                Some(item)
            })
            .collect::<Vec<_>>();
        let text = model_batch_text(&queued);
        let start = text.find("has").expect("second sentence has correction");
        let base = text[..start].encode_utf16().count();
        let response = vec![suggestion(base, base + 3, SuggestionCategory::Error)];

        let grouped = group_model_hunks(&text, &slices, response);

        assert_eq!(grouped.len(), 2);
        assert!(grouped[0].is_empty());
        assert_eq!(grouped[1].len(), 1, "heuristic abbreviation splitting cannot shift the second sentence");
        assert_eq!(grouped[1][0].start, 3);
        assert_eq!(grouped[1][0].end, 6);
    }

    #[test]
    fn request_text_and_sentences_share_nfc_crlf_normalization_and_utf16_ranges() {
        let raw = "Cafe\u{301} has a dog.\r\nWe has a dog.";
        let queued = ai_schedule::split_sentences(raw);
        let mut observed = None;
        let (_response, text, sentences) = request_model_batch(&queued, |request_text, request_sentences| {
            observed = Some((request_text.to_owned(), request_sentences.to_vec()));
            Vec::<Suggestion>::new()
        });

        assert_eq!(text, "Café has a dog. We has a dog.");
        assert_eq!(sentences, ["Café has a dog.", "We has a dog."]);
        assert_eq!(observed, Some((text.clone(), sentences.clone())));
        let byte = text.rfind("has").expect("second sentence has the recorded correction");
        let start = crate::text::utf16_len(&text[..byte]);
        let grouped =
            group_model_hunks(&text, &sentences, vec![suggestion(start, start + 3, SuggestionCategory::Error)]);
        assert_eq!(grouped[1][0].start, 3);
        assert_eq!(grouped[1][0].end, 6);
    }

    #[test]
    fn a_three_sentence_batch_makes_no_transport_calls_during_a_long_pause() {
        let text = "She go. He go. They go.";
        let mut schedule = ModelSchedule::default();
        let start = Instant::now();
        schedule.typed(7, text, start - ai_schedule::MODEL_PAUSE - Duration::from_millis(10));
        let first = schedule.after_local_check(7, text, start).expect("initial fixture request is due");
        let queued = first.iter().map(|sentence| sentence.text.clone()).collect::<Vec<_>>();
        let until = start + Duration::from_secs(24 * 60 * 60);
        schedule.park_after_provider_pause(&queued, until);
        let mut transport_calls = 0;

        for now in [start + Duration::from_secs(1), until - Duration::from_millis(1)] {
            if let Some(batch) = schedule.after_local_check(7, text, now) {
                let _ = request_model_batch(&batch, |_, _| transport_calls += 1);
            }
        }
        assert_eq!(transport_calls, 0, "daily Retry-After blocks external proofread dispatch");

        let resumed = schedule.after_local_check(7, text, until).expect("the same batch wakes at expiry");
        let _ = request_model_batch(&resumed, |_, _| transport_calls += 1);
        assert_eq!(transport_calls, 1, "one recorded transport call resumes the batch");
    }

    #[test]
    fn older_success_does_not_clear_a_newer_provider_pause_or_hide_its_notice() {
        let mut model = ModelSchedule::default();
        let start = Instant::now();
        model.typed(7, "She go.", start - ai_schedule::MODEL_PAUSE - Duration::from_millis(10));
        let first = model.after_local_check(7, "She go.", start).expect("request A dispatches");
        let request_revision = model.provider_pause_revision();
        let next_text = "She go. We has a dog.";
        model.typed(7, next_text, start + Duration::from_millis(1));
        let second = model
            .after_local_check(7, next_text, start + Duration::from_secs(1))
            .expect("request B dispatches while A remains in flight");
        assert_eq!(second.len(), 1);
        let deadline = start + Duration::from_secs(60 * 60);
        let second_text = second.iter().map(|sentence| sentence.text.clone()).collect::<Vec<_>>();
        model.park_after_provider_pause(&second_text, deadline);

        let status = provider_status_after_success(&mut model, request_revision, start + Duration::from_secs(2));
        assert!(matches!(status, ProviderStatus::Paused { deadline: until, .. } if until == deadline));
        assert_eq!(model.provider_pause_until(), Some(deadline));
        assert!(model.after_local_check(7, next_text, start + Duration::from_secs(3)).is_none());
        assert_eq!(first.len(), 1, "the original successful request stays distinct from B");
    }

    #[test]
    fn provider_pause_notice_state_is_carried_for_card_and_compact_views() {
        let suggestions = vec![suggestion(4, 6, SuggestionCategory::Error)];
        let groups = sentence_groups("She go to school.", &suggestions, |_| false);
        let until = 1_796_500_000_000_u64;
        let card: serde_json::Value = serde_json::from_str(&card_json_with_pause(
            &suggestions,
            &suggestions[0],
            0,
            groups.first(),
            false,
            Some(until),
            Some(false),
        ))
        .unwrap();
        let cleared_card: serde_json::Value = serde_json::from_str(&card_json_with_pause(
            &suggestions,
            &suggestions[0],
            0,
            groups.first(),
            false,
            None,
            None,
        ))
        .unwrap();
        let compact: serde_json::Value = serde_json::from_str(&compact_json_with_pause(
            &suggestions,
            &groups,
            0,
            1,
            None,
            false,
            Some(until),
            Some(false),
        ))
        .unwrap();
        let cleared_compact: serde_json::Value =
            serde_json::from_str(&compact_json_with_pause(&suggestions, &groups, 0, 1, None, false, None, None))
                .unwrap();
        assert_eq!(card["providerPauseUntil"], until);
        assert_eq!(card["providerPauseFallbackConfigured"], false);
        assert_eq!(compact["providerPauseUntil"], until);
        assert_eq!(compact["providerPauseFallbackConfigured"], false);
        assert!(cleared_card["providerPauseUntil"].is_null());
        assert!(cleared_card["providerPauseFallbackConfigured"].is_null());
        assert!(cleared_compact["providerPauseUntil"].is_null());
        assert!(cleared_compact["providerPauseFallbackConfigured"].is_null());
    }

    /// The real focus mutation, not the pause helper alone: uncheckable text
    /// (empty, blanks, too long) leaves no deadline while recorded answers
    /// and dismissals stay in session memory.
    #[test]
    fn focus_mutation_detaches_uncheckable_text_and_keeps_session_memory() {
        let uncheckable = ["".to_owned(), "   \n\t".to_owned(), "a".repeat(MAX_CHARS + 1)];
        for value in uncheckable {
            let mut schedule = ai_schedule::ModelSchedule::default();
            schedule.cache.insert("She go to school.", ai_schedule::CachedAnswer::Ready(vec![answered_hunk()]));
            schedule.dismiss_sentence("Dogs are friendly.");
            let start = Instant::now();
            schedule.typed(7, "She go to school.", start);
            assert!(schedule.due_at().is_some());
            apply_focus_pause(&mut schedule, None, true, true, 7, &value, start);
            assert_eq!(schedule.due_at(), None, "nothing to ask the model");
            assert!(schedule.cache.get("She go to school.").is_some(), "answers stay");
            assert!(schedule.is_dismissed("Dogs are friendly."), "dismissals stay");
        }
    }

    /// Restored or new-token text rearms the pause, but the recorded session
    /// answers mean the dispatch sends nothing: the counter stays at zero.
    #[test]
    fn focus_mutation_rearms_restored_text_without_resending() {
        let text = "She go to school. Dogs are friendly.";
        let mut schedule = ai_schedule::ModelSchedule::default();
        for sentence in ["She go to school.", "Dogs are friendly."] {
            schedule.cache.insert(sentence, ai_schedule::CachedAnswer::Ready(vec![]));
        }
        let now = Instant::now();
        apply_focus_pause(&mut schedule, Some(7), false, false, 8, text, now);
        assert_eq!(schedule.due_at(), Some(now + ai_schedule::MODEL_PAUSE), "restored text rearms");
        let mut calls = 0;
        let later = now + ai_schedule::MODEL_PAUSE + Duration::from_millis(10);
        if let Some(picked) = schedule.after_local_check(8, text, later) {
            calls += picked.len();
            schedule.mark_landed(&picked.iter().map(|sentence| sentence.text.clone()).collect::<Vec<_>>());
        }
        assert_eq!(calls, 0, "no resend for unchanged cached sentences");
        assert_eq!(schedule.due_at(), None, "the pause is consumed");
    }

    /// Hard privacy boundaries (app off, secure field, lock, permission,
    /// account/model change) share one helper: `invalidate` empties cached
    /// texts, answers, dismissals and in-flight requests, and a late worker
    /// response from before the boundary cannot repopulate the cache.
    /// Recorded fixture answers (no live model), not constructed hunks.
    #[test]
    fn hard_boundary_invalidate_empties_session_and_fences_late_answers() {
        const SENTENCE_FIXTURE: &str = include_str!("../../../../tests/fixtures/sentence-proofread-response.json");
        let fixture: serde_json::Value = serde_json::from_str(SENTENCE_FIXTURE).expect("fixture parses");
        let entry = fixture["sentences"].as_array().expect("fixture sentences")[0].clone();
        let sentence = entry["sentence"].as_str().expect("fixture sentence").to_owned();
        let hunks: Vec<ai_schedule::CachedHunk> = entry["model"]
            .as_array()
            .expect("model hunks")
            .iter()
            .map(|hunk| ai_schedule::CachedHunk {
                start: hunk["start"].as_u64().expect("hunk start") as usize,
                end: hunk["end"].as_u64().expect("hunk end") as usize,
                original: hunk["original"].as_str().expect("original").to_owned(),
                replacement: hunk["replacement"].as_str().expect("replacement").to_owned(),
                reason: hunk["reason"].as_str().unwrap_or("").to_owned(),
                category: hunk["category"].as_str().unwrap_or("").to_owned(),
                meaning_change: hunk["meaningChange"].as_bool().unwrap_or(false),
            })
            .collect();
        assert!(!hunks.is_empty(), "recorded model answer");
        let mut schedule = ai_schedule::ModelSchedule::default();
        schedule.cache.insert(&sentence, ai_schedule::CachedAnswer::Ready(hunks.clone()));
        schedule.dismiss_sentence("Dogs are friendly.");
        schedule.typed(7, &sentence, Instant::now());
        schedule.mark_in_flight(&[ai_schedule::Sentence {
            text: sentence.clone(),
            start: 0,
            end: sentence.encode_utf16().count(),
            hash: ai_schedule::sentence_hash(&sentence),
        }]);
        let before = schedule.generation();
        schedule.invalidate();
        assert!(schedule.cache.get(&sentence).is_none(), "texts and answers are erased");
        assert!(!schedule.is_dismissed("Dogs are friendly."), "dismissals are erased");
        assert!(!schedule.pending_for(7, &sentence), "in-flight and pause are gone");
        assert!(
            !schedule.finish(before, &sentence, ai_schedule::CachedAnswer::Ready(hunks)),
            "late response fenced by the generation"
        );
        assert!(schedule.cache.get(&sentence).is_none(), "late response cannot repopulate");
        // Ordinary focus keeps session memory: covered by
        // `focus_mutation_detaches_uncheckable_text_and_keeps_session_memory`
        // and `focus_mutation_rearms_restored_text_without_resending`.
    }

    #[test]
    fn privacy_retry_wakes_once_after_the_surface_is_allowed() {
        let start = Instant::now();
        let mut retry = PrivacyRetry::default();
        assert!(!retry.take_due(start), "nothing armed, nothing fires");
        // A security clear arms the metadata-only recheck.
        retry.blocked(start);
        assert_eq!(retry.due_at(), Some(start + PRIVACY_RETRY));
        assert!(!retry.take_due(start), "fires only after the delay");
        // Still blocked at the deadline: the recheck re-arms instead of
        // reading, and the production gate keeps denying reads and probes.
        assert!(retry.take_due(start + PRIVACY_RETRY));
        let denied = crate::platform::privacy_gate::decide(None, true, || false);
        assert!(matches!(denied, crate::platform::privacy_gate::Gate::Denied(_)));
        retry.blocked(start + PRIVACY_RETRY);
        assert!(!retry.take_due(start + PRIVACY_RETRY));
        // Allowed: the recheck fires once and disarms; the gate allows.
        assert!(retry.take_due(start + 2 * PRIVACY_RETRY));
        retry.refreshed();
        assert_eq!(retry.due_at(), None);
        let allowed = crate::platform::privacy_gate::decide(
            Some(&crate::platform::privacy_gate::ProcessIdentity { process_name: "TextEdit".into(), bundle_id: None }),
            false,
            || false,
        );
        assert_eq!(allowed, crate::platform::privacy_gate::Gate::Allowed);
    }

    fn suggestion(start: usize, end: usize, category: SuggestionCategory) -> Suggestion {
        Suggestion {
            id: format!("{start}"),
            source: "local".into(),
            category,
            start,
            end,
            original: String::new(),
            replacement: String::new(),
            reason: String::new(),
            meaning_change: false,
            meaning: None,
            decision_key: None,
            ipa: None,
            origin: None,
            word: None,
            quiet: false,
        }
    }

    #[test]
    fn marks_move_from_normalized_to_raw_text_with_the_extension_colours() {
        // The app holds Windows line endings; the checker saw "\n" only.
        let raw = "Hi.\r\n\r\nShe go to work. Their is time.";
        let normalized = crate::text::normalize(raw);
        let go = normalized.find("go").unwrap();
        let their = normalized.find("Their is").unwrap();
        let from_ai = |category| Suggestion { source: "ai".into(), ..suggestion(their, their + 8, category) };
        let marks =
            marks_for(raw, &[suggestion(go, go + 2, SuggestionCategory::Error), from_ai(SuggestionCategory::Style)]);
        let raw_go = raw.find("go").unwrap();
        let raw_their = raw.find("Their is").unwrap();
        assert_eq!(
            marks,
            vec![
                Fix { start: raw_go, end: raw_go + 2, tone: Tone::Error, suggestion: Some(0) },
                Fix { start: raw_their, end: raw_their + 8, tone: Tone::Style, suggestion: Some(1) },
            ]
        );
        // AI wording is never red, and a correction always is.
        let tone = |suggestion: Suggestion| marks_for(raw, &[suggestion])[0].tone;
        assert_eq!(tone(from_ai(SuggestionCategory::Expression)), Tone::Style);
        assert_eq!(tone(from_ai(SuggestionCategory::Error)), Tone::Error);
        assert_eq!(tone(suggestion(their, their + 8, SuggestionCategory::Style)), Tone::Error);
    }

    #[test]
    fn a_word_is_dotted_a_quiet_hint_has_no_line_and_each_line_knows_its_suggestion() {
        let text = "She go home. We move it to later. It is big.";
        let at = |part: &str| (text.find(part).unwrap(), text.find(part).unwrap() + part.len());
        let ai = |part: &str, category| {
            let (start, end) = at(part);
            Suggestion { source: "ai".into(), ..suggestion(start, end, category) }
        };
        let word =
            Suggestion { origin: Some("learning".into()), ..ai("move it to later", SuggestionCategory::Expression) };
        let list = [
            Suggestion { quiet: true, ..ai("home", SuggestionCategory::Expression) },
            ai("go", SuggestionCategory::Error),
            word,
        ];
        let marks = marks_for(text, &list);
        assert_eq!(marks.iter().map(|fix| fix.tone).collect::<Vec<_>>(), vec![Tone::Error, Tone::Word]);
        // Only the second sentence is on screen: its line still opens the
        // word, not the first suggestion of the list.
        let shown = visible_fixes(&marks, 0, Some((at("We").0, 21)), text.len());
        let frame = Rect { x: 0.0, y: 0.0, width: 200.0, height: 40.0 };
        let layout = underlines::layout(&shown, text.len(), Some(frame), |_| {
            vec![Rect { x: 10.0, y: 4.0, width: 60.0, height: 16.0 }]
        });
        assert_eq!(card_target(&layout, &list, 2).map(|(index, _)| index), Some(2));
        assert_eq!(layout.lines.len(), 1);
    }

    #[test]
    fn marks_off_screen_are_not_measured() {
        let marks = [Fix::new(3, 5).unwrap(), Fix::new(400, 410).unwrap(), Fix::new(900, 905).unwrap()];
        // A slice starting at 10 000; the screen shows 10 350..10 700.
        let visible = visible_fixes(&marks, 10_000, Some((10_350, 350)), 11_000);
        assert_eq!(visible, vec![Fix { start: 10_400, end: 10_410, tone: Tone::Error, suggestion: None }]);
        // Without a visible range every mark is a candidate.
        assert_eq!(visible_fixes(&marks, 0, None, 1_000).len(), 3);
    }

    #[test]
    fn a_slice_is_read_again_once_the_screen_leaves_it() {
        assert!(slice_covers(10_000, 6_000, Some((11_000, 3_000))));
        assert!(!slice_covers(10_000, 6_000, Some((15_000, 3_000))));
        assert!(!slice_covers(10_000, 6_000, Some((9_000, 500))));
        assert!(slice_covers(10_000, 6_000, None));
    }

    #[test]
    fn late_responses_never_relabel_another_field_or_newer_text() {
        let mut watcher = Watcher::default();
        let now = Instant::now();
        watcher.focus(Some(("He go.".into(), 8)), now);
        assert!(answer_field(&mut watcher, 7, "He go.", 2).is_empty());
        assert_eq!(watcher.badge_text(), None);
        watcher.typed("He went.".into(), now);
        assert!(answer_field(&mut watcher, 8, "He go.", 2).is_empty());
        assert_eq!(watcher.badge_text(), None);
    }

    #[test]
    fn a_program_write_syncs_the_watcher_before_reporting_the_count() {
        let mut watcher = Watcher::default();
        let now = Instant::now();
        let old = "I go to school yesterday and buyed a apple.";
        let new = "I went to school yesterday and bought an apple.";
        update_focus(&mut watcher, Some((old.into(), 7)), now);
        assert!(watcher.due(now + DEBOUNCE), "the pending check is armed");
        assert!(
            answer_field(&mut watcher, 7, new, 0).is_empty(),
            "the stale watcher text rejects the post-write count"
        );
        let actions = refresh_watcher_after_write(&mut watcher, 7, new, 2);
        assert_eq!(actions, vec![Action::ShowBadge { fixes: 2, token: 7 }]);
        assert_eq!(watcher.badge_text().as_deref(), Some("2"));
        assert!(watcher.due(now + DEBOUNCE), "syncing is not a learner edit");
        assert!(refresh_watcher_after_write(&mut watcher, 8, new, 2).is_empty(), "another field is never relabeled");
        assert_eq!(watcher.badge_text().as_deref(), Some("2"));
    }

    #[test]
    fn repeated_focus_reads_preserve_the_debounce_and_finished_badge() {
        let mut watcher = Watcher::default();
        let t0 = Instant::now();
        let field = || Some(("He go home.".to_owned(), 7));
        update_focus(&mut watcher, field(), t0);
        assert!(update_focus(&mut watcher, field(), t0 + Duration::from_millis(100)).is_empty());
        assert!(update_focus(&mut watcher, field(), t0 + DEBOUNCE).is_empty());
        assert_eq!(watcher.take_due(t0 + DEBOUNCE), Some(Action::CheckLocally));
        watcher.answered("He go home.", 1);
        assert!(update_focus(&mut watcher, field(), t0 + Duration::from_secs(2)).is_empty());
        assert_eq!(watcher.badge_text().as_deref(), Some("1"));
        assert_eq!(watcher.take_due(t0 + Duration::from_secs(5)), None);
    }

    #[test]
    fn card_target_resolves_a_fix_index_to_its_word_rect() {
        let layout = underlines::Layout {
            lines: vec![
                crate::auto_check::underlines::Line {
                    fix: 0,
                    tone: Tone::Error,
                    rect: Rect { x: 10.0, y: 20.0, width: 30.0, height: 2.0 },
                    word: Rect { x: 10.0, y: 4.0, width: 30.0, height: 18.0 },
                },
                crate::auto_check::underlines::Line {
                    fix: 1,
                    tone: Tone::Style,
                    rect: Rect { x: 50.0, y: 20.0, width: 30.0, height: 2.0 },
                    word: Rect { x: 50.0, y: 4.0, width: 30.0, height: 18.0 },
                },
            ],
            bounds: None,
            rejected: 0,
        };
        let suggestions =
            vec![suggestion(0, 2, SuggestionCategory::Error), suggestion(3, 5, SuggestionCategory::Style)];
        let (index, rect) = card_target(&layout, &suggestions, 1).expect("second fix resolves");
        assert_eq!(index, 1);
        assert_eq!(rect.x, 50.0);
        assert_eq!(card_target(&layout, &suggestions, 9), None, "unknown token opens nothing");
        assert_eq!(card_target(&Layout::default(), &suggestions, 0), None, "no layout opens nothing");
    }

    #[test]
    fn card_and_compact_models_carry_token_and_text() {
        let made = suggestion(0, 2, SuggestionCategory::Error);
        let made_list = [made.clone()];
        let view: serde_json::Value =
            serde_json::from_str(&card_json(&made_list, &made, 4, None, false)).expect("card model is JSON");
        assert_eq!(view["token"], 4);
        assert_eq!(view["suggestion"]["original"], made.original.as_str());
        assert!(view["suggestion"].get("sentenceParts").is_none(), "no sentence, no sentence layout");
    }

    /// The card view models the Rust code really produces, for the desktop
    /// card harness: `card_json_with_pause` over the real `sentence_groups`.
    /// The schema is asserted on every run; the card JSON files are written
    /// only when GLOSS_CARD_FIXTURE_DIR is set. No model call, no window.
    #[test]
    fn card_fixtures_export_the_real_card_json_when_requested() {
        let dir = std::env::var_os("GLOSS_CARD_FIXTURE_DIR").map(std::path::PathBuf::from);
        if let Some(dir) = &dir {
            std::fs::create_dir_all(dir).expect("fixture directory");
        }
        // Far-future pause so the fixture stays valid for the harness.
        const PAUSE_UNTIL_MS: u64 = 4_102_444_800_000;

        fn assert_card_schema(view: &serde_json::Value) {
            assert!(view["token"].is_u64(), "token is a fix index");
            let suggestion = &view["suggestion"];
            for key in ["id", "source", "category", "original", "replacement", "reason"] {
                assert!(suggestion[key].is_string(), "{key} is a string");
            }
            for key in ["meaningChange", "checking", "includesModelRewrite"] {
                assert!(suggestion[key].is_boolean(), "{key} is a boolean");
            }
            assert!(view["providerPauseUntil"].is_null() || view["providerPauseUntil"].is_u64());
            assert!(
                view["providerPauseFallbackConfigured"].is_null()
                    || view["providerPauseFallbackConfigured"].is_boolean()
            );
        }

        let export = |name: &str,
                      text: &str,
                      suggestions: &[Suggestion],
                      checking: bool,
                      pause: Option<u64>,
                      fallback_configured: Option<bool>| {
            let text = crate::text::normalize(text);
            let groups = sentence_groups(&text, suggestions, |_| false);
            let group = groups.iter().find(|group| group.fixes.contains(&0));
            let json =
                card_json_with_pause(suggestions, &suggestions[0], 0, group, checking, pause, fallback_configured);
            let view: serde_json::Value = serde_json::from_str(&json).expect("card model is JSON");
            assert_card_schema(&view);
            if let Some(dir) = &dir {
                std::fs::write(dir.join(name), &json).expect("write card fixture");
            }
            view
        };

        let ready_text = "She go to work yesterday.";
        let local = vec![fix_source(ready_text, "go", "went", "local")];
        let ready = export("ready.json", ready_text, &local, false, None, None);
        assert_eq!(ready["suggestion"]["checking"], false);
        assert_eq!(ready["providerPauseUntil"], serde_json::Value::Null);

        let checking = export("checking.json", ready_text, &local, true, None, None);
        assert_eq!(checking["suggestion"]["checking"], true, "a local-only sentence waits for the model");

        let rewrite_text = "Their is many reasons.";
        let mut rewrite = fix_source(rewrite_text, "Their is", "There are", "ai");
        rewrite.category = SuggestionCategory::Style;
        let model = export("model-rewrite.json", rewrite_text, &[rewrite], false, None, None);
        assert_eq!(model["suggestion"]["includesModelRewrite"], true);
        assert_eq!(model["suggestion"]["checking"], false, "a sentence with a model fix is not checking");

        let fallback_text = "She go to school today.";
        let fallback_fix = fix_source(fallback_text, "go", "went", "ai");
        let fallback_served = export("fallback-served.json", fallback_text, &[fallback_fix], false, None, None);
        assert_eq!(fallback_served["suggestion"]["source"], "ai");
        assert_eq!(fallback_served["providerPauseUntil"], serde_json::Value::Null);
        assert_eq!(fallback_served["providerPauseFallbackConfigured"], serde_json::Value::Null);

        let paused = export("paused.json", ready_text, &local, false, Some(PAUSE_UNTIL_MS), Some(false));
        assert_eq!(paused["providerPauseUntil"], PAUSE_UNTIL_MS);
        assert_eq!(paused["providerPauseFallbackConfigured"], false);

        // One sentence of about 600 characters, so the card's scroll region is
        // really exercised by the harness.
        let long_text = format!(
            "I go to school yesterday and buyed a apple and we should of known that it was a problem{}.",
            ", and the whole class kept talking about the long day at school".repeat(8)
        );
        assert!(long_text.chars().count() >= 500, "long fixture is long enough");
        let long_text = long_text.as_str();
        let long = vec![
            fix_source(long_text, "go", "went", "local"),
            fix_source(long_text, "buyed a", "bought an", "local"),
            fix_source(long_text, "should of", "should have", "local"),
        ];
        let long_view = export("long.json", long_text, &long, false, None, None);
        assert_eq!(long_view["suggestion"]["sentenceGroup"]["fixes"], serde_json::json!([0, 1, 2]));
        assert!(long_view["suggestion"]["sentenceParts"].as_array().is_some_and(|parts| !parts.is_empty()));
    }

    fn fix_at(text: &str, original: &str, replacement: &str, source: &str) -> Suggestion {
        fix_source(text, original, replacement, source)
    }

    fn fix_source(text: &str, original: &str, replacement: &str, source: &str) -> Suggestion {
        let byte = text.find(original).expect("fragment in the test text");
        let start = crate::text::utf16_len(&text[..byte]);
        Suggestion {
            id: format!("{original}-{source}"),
            source: source.into(),
            category: SuggestionCategory::Error,
            start,
            end: start + crate::text::utf16_len(original),
            original: original.into(),
            replacement: replacement.into(),
            reason: "Correct the sentence".into(),
            meaning_change: false,
            meaning: None,
            decision_key: None,
            ipa: None,
            origin: None,
            word: None,
            quiet: false,
        }
    }

    #[test]
    fn the_caret_zone_spans_the_field_on_the_caret_line() {
        let field = Rect { x: 100.0, y: 200.0, width: 600.0, height: 400.0 };
        let line = Rect { x: 140.0, y: 260.0, width: 80.0, height: 15.0 };
        assert_eq!(caret_zone(line, Some(field)), Some(Rect { x: 100.0, y: 260.0, width: 600.0, height: 15.0 }));
        assert_eq!(caret_zone(line, None), Some(line));
        assert_eq!(caret_zone(Rect { height: 0.0, ..line }, Some(field)), None, "no answer, no zone");
    }

    #[test]
    fn the_card_shows_the_whole_sentence_of_the_hovered_word() {
        let text = "She go to work yesterday and buyed a apple. Their is many reasons.";
        let suggestions = vec![
            fix_at(text, "go", "went", "local"),
            fix_at(text, "buyed a", "bought an", "local"),
            fix_at(text, "Their is", "There are", "ai"),
        ];
        let groups = sentence_groups(text, &suggestions, |_| false);
        let group = groups.iter().find(|group| group.fixes.contains(&0));
        let view: serde_json::Value = serde_json::from_str(&card_json(&suggestions, &suggestions[0], 0, group, false))
            .expect("card model is JSON");
        let card = &view["suggestion"];
        assert_eq!(card["sentenceCorrected"], "She went to work yesterday and bought an apple.");
        assert_eq!(card["sentenceGroup"]["fixes"], serde_json::json!([0, 1]));
        let kinds: Vec<&str> = card["sentenceParts"]
            .as_array()
            .expect("parts")
            .iter()
            .map(|part| part["kind"].as_str().unwrap_or(""))
            .collect();
        assert_eq!(kinds, ["same", "removed", "inserted", "same", "removed", "inserted", "same"]);
    }

    #[test]
    fn the_compact_window_steps_through_sentences_and_lists_each_sentence_once() {
        let text = "I go to school yesterday and buyed a apple. Their is a problem. We should of known.";
        let suggestions = vec![
            fix_source(text, "should of", "should have", "local"),
            fix_source(text, "Their", "There", "local"),
            fix_source(text, "a problem", "an issue", "model"),
            fix_source(text, "go", "went", "local"),
            fix_source(text, "buyed a", "bought an", "local"),
        ];
        let groups = sentence_groups(text, &suggestions, |_| false);
        assert_eq!(groups.len(), 3, "five fixes are three actionable sentences");
        let mut watcher = Watcher::default();
        watcher.focus(Some((text.into(), 7)), Instant::now());
        assert_eq!(answer_field(&mut watcher, 7, text, groups.len()), vec![Action::ShowBadge { fixes: 3, token: 7 }]);
        assert_eq!(watcher.badge_text().as_deref(), Some("3"));

        let full: serde_json::Value =
            serde_json::from_str(&compact_json(&suggestions, &groups, 9, 7, Some("buyed a-local"), false))
                .expect("compact model is JSON");
        assert_eq!(full["token"], 7);
        assert_eq!(full["total"], 3, "badge, header and list agree on three actions");
        assert_eq!(full["index"], 2, "an index past the end stays on the last item");
        assert_eq!(full["items"][0]["token"], 3, "the first fix of the sentence in text order");
        assert_eq!(full["items"][1]["sentenceCorrected"], "There is an issue.");
        let rows = full["rows"].as_array().expect("rows");
        assert_eq!(rows.len(), 3, "the full list keeps one actionable row per sentence");
        let tabs: Vec<(&str, &str)> =
            rows.iter().map(|row| (row["id"].as_str().unwrap_or(""), row["tab"].as_str().unwrap_or(""))).collect();
        assert_eq!(
            tabs,
            [("sentence-0", "checks"), ("sentence-44", "ai"), ("sentence-64", "checks"),],
            "a mixed local/model sentence is an AI suggestion, counted once"
        );
        assert_eq!(full["counts"], serde_json::json!({ "checks": 2, "ai": 1, "learning": 0 }));
        let local: Vec<Suggestion> = suggestions
            .iter()
            .cloned()
            .map(|mut suggestion| {
                suggestion.source = "local".into();
                suggestion
            })
            .collect();
        let local_groups = sentence_groups(text, &local, |_| false);
        let local_model: serde_json::Value =
            serde_json::from_str(&compact_json(&local, &local_groups, 0, 7, None, true)).unwrap();
        assert_eq!(local_model["rows"][0]["checking"], true, "local-only rows show Checking while the model is due");
        assert_eq!(local_model["total"], 3);
        assert_eq!(local_model["counts"], serde_json::json!({ "checks": 3, "ai": 0, "learning": 0 }));
        assert_eq!(
            watcher.badge_text().as_deref(),
            Some("3"),
            "the local-only badge, header and Checks tab all show 3"
        );

        assert_eq!(full["failed"], "buyed a-local", "the refused suggestion carries the Copy fix notice");
    }

    /// The three-sentence check text shared with the recorded fixture and
    /// the shared UI tests.
    const CHECK_TEXT: &str = "She go to work yesterday and buyed a apple. I want to explain you the situation. \
Their is many reasons why we should of left earlier.";

    #[test]
    fn card_result_names_the_decision_and_whether_it_happened() {
        assert_eq!(card_result_json("accept", true), serde_json::json!({ "kind": "accept", "ok": true }));
        assert_eq!(card_result_json("undo", false)["ok"], false);
    }

    #[test]
    fn suggestion_rows_carry_checking_and_rewrite_flags() {
        let local = fix_source(CHECK_TEXT, "go", "went", "local");
        let local_list = [local.clone()];
        let groups = sentence_groups(CHECK_TEXT, &local_list, |_| false);
        let group = groups.iter().find(|group| group.fixes.contains(&0)).expect("local group");
        let waiting: serde_json::Value =
            serde_json::from_str(&card_json(&local_list, &local, 0, Some(group), true)).expect("card model is JSON");
        assert_eq!(waiting["suggestion"]["checking"], true, "local-only rows show Checking while due");
        assert_eq!(waiting["suggestion"]["includesModelRewrite"], false, "a plain local fix is no rewrite");
        let answered: serde_json::Value =
            serde_json::from_str(&card_json(&local_list, &local, 0, Some(group), false)).expect("card model is JSON");
        assert_eq!(answered["suggestion"]["checking"], false, "nothing pending, nothing checking");
    }

    #[test]
    fn a_mixed_local_sentence_is_no_model_rewrite() {
        let text = "Their is many reasons.";
        let mut grammar = fix_source(text, "Their is", "There are", "local");
        grammar.meaning_change = false;
        let mut style = fix_source(text, "many reasons", "numerous reasons", "local");
        style.category = SuggestionCategory::Style;
        style.meaning_change = true;
        let suggestions = [grammar, style];
        let groups = sentence_groups(text, &suggestions, |_| false);
        assert_eq!(groups.len(), 1, "one actionable sentence, not two rows");
        let row: serde_json::Value = serde_json::from_str(&compact_json(&suggestions, &groups, 0, 7, None, false))
            .expect("compact model is JSON");
        assert_eq!(row["rows"][0]["includesModelRewrite"], false, "local style is no model rewrite");
        assert_eq!(row["rows"][0]["meaningChange"], true, "one meaning-changing fix flags the row");
        assert_eq!(row["rows"][0]["tab"], "checks", "local fixes stay in Checks");
        assert_eq!(row["total"], 1, "the row never splits or flickers");
    }

    #[test]
    fn a_failed_model_check_keeps_the_local_fix_quietly() {
        // No model configured, no key, or a model error: the atomically
        // merged local fix stays, and the visible copy says nothing
        // technical. Only the learner-facing prose fields are checked, never
        // the serialized `category` key.
        let local = fix_source(CHECK_TEXT, "go", "went", "local");
        let existing = [local.clone()];
        let merged = crate::auto_check::cardview::merge_model_answer(&existing, &[]);
        assert_eq!(merged.len(), existing.len(), "the local fix remains");
        assert_eq!(merged[0].replacement, existing[0].replacement, "an empty model answer keeps the local fix");
        let groups = sentence_groups(CHECK_TEXT, &merged, |_| false);
        let compact: serde_json::Value =
            serde_json::from_str(&compact_json(&merged, &groups, 0, 7, None, false)).expect("compact model is JSON");
        let rows = compact["rows"].as_array().expect("rows");
        assert!(!rows.is_empty(), "the local fix stays without a model");
        for row in rows {
            for field in ["original", "replacement", "reason"] {
                let prose = row[field].as_str().unwrap_or("");
                assert!(
                    !prose.to_lowercase().contains("api")
                        && !prose.to_lowercase().contains("unauthorized")
                        && !prose.to_lowercase().contains("fetch"),
                    "no technical wording in {field}, got {prose}"
                );
            }
        }
    }

    #[test]
    fn a_compact_dismiss_selects_the_whole_actionable_sentence() {
        let text = "I go to school yesterday and buyed a apple. Their is a problem. We should of known.";
        let suggestions = vec![
            fix_source(text, "should of", "should have", "local"),
            fix_source(text, "Their", "There", "local"),
            fix_source(text, "a problem", "an issue", "model"),
            fix_source(text, "go", "went", "local"),
            fix_source(text, "buyed a", "bought an", "local"),
        ];
        let groups = sentence_groups(text, &suggestions, |_| false);
        // Dismissing the compact row for "go" also dismisses "buyed a": the
        // row represents their shared sentence, not one underline.
        assert_eq!(group_dismissal_indices(&suggestions, &groups, 3), vec![3, 4]);
        assert!(group_dismissal_indices(&suggestions, &groups, 99).is_empty(), "a stale fix dismisses nothing");
    }

    #[test]
    fn hover_close_effects_also_close_the_card_view() {
        let mut hover = super::super::hover::Hover::default();
        let start = Instant::now();
        hover.pointer_moved(Some(3), start);
        assert_eq!(hover.poll(start + super::super::hover::OPEN_DELAY), Some(super::super::hover::Effect::OpenCard(3)));
        assert_eq!(hover.open_token(), Some(3));
    }

    #[test]
    fn changed_text_from_a_focus_read_restarts_the_debounce() {
        let mut watcher = Watcher::default();
        let t0 = Instant::now();
        update_focus(&mut watcher, Some(("He go".into(), 7)), t0);
        let later = t0 + Duration::from_millis(200);
        let actions = update_focus(&mut watcher, Some(("He go home.".into(), 7)), later);
        assert_eq!(actions, vec![Action::HideBadge, Action::Arm(DEBOUNCE)]);
        assert!(!watcher.due(t0 + DEBOUNCE));
        assert_eq!(watcher.take_due(later + DEBOUNCE), Some(Action::CheckLocally));
    }

    #[test]
    fn pointer_and_scroll_events_never_ask_the_privacy_gate() {
        for event in [Event::MouseMoved { x: 1.0, y: 2.0 }, Event::Scrolled] {
            assert!(!event.needs_privacy_check(), "the event reads nothing itself");
            assert!(!handle_needs_gate(&event), "the event guard is skipped");
        }
        for event in [
            Event::Activated,
            Event::Notice(7, Notice::FocusChanged, None),
            Event::Notice(7, Notice::AppDeactivated, None),
            Event::Answer { token: 1, text: "He go.".into(), suggestions: Vec::new() },
        ] {
            assert!(event.needs_privacy_check());
            assert!(handle_needs_gate(&event), "every other event keeps the guard");
        }
        // A lock or unlock and Stop clear or stop without a gate; an unlock
        // re-reads through refresh, which asks its own verdict.
        for event in
            [Event::SecurityTransition { locked: true }, Event::SecurityTransition { locked: false }, Event::Stop]
        {
            assert!(!handle_needs_gate(&event));
        }
    }

    /// The measured count: one turn is the production sequence `handle(event)`
    /// then `run_due(now)`, driven through the same gate decisions the reader
    /// loop uses. No GUI, AppHandle or Accessibility call is involved; a
    /// "privacy check" here is one call to the platform verdict probe.
    #[test]
    fn a_hundred_idle_mouse_moves_make_zero_privacy_checks() {
        let mut verdict = EventVerdict::default();
        let now = Instant::now();
        let mut checks = 0;
        for _ in 0..100 {
            // No suggestions, no underlines and nothing armed: next_deadline
            // is None, exactly as with an idle pointer.
            verdict.reset();
            if turn_needs_gate(&Event::MouseMoved { x: 10.0, y: 20.0 }, now, None) {
                verdict.allowed(|| {
                    checks += 1;
                    true
                });
            }
            if due_needs_gate(now, None) {
                checks += 1;
            }
        }
        assert_eq!(checks, 0, "an idle pointer must not read the surface");
    }

    #[test]
    fn an_idle_pointer_turn_does_not_gate_but_a_due_timer_does() {
        let now = Instant::now();
        let moved = Event::MouseMoved { x: 0.0, y: 0.0 };
        assert!(!turn_needs_gate(&moved, now, None), "idle: neither guard asks");
        assert!(!turn_needs_gate(&moved, now, Some(now + Duration::from_millis(1))), "not due yet");
        assert!(turn_needs_gate(&moved, now, Some(now)), "a due timer must still check the surface");
    }

    #[test]
    fn the_security_retry_deadline_still_gates_pointer_events() {
        // A security clear arms the metadata-only retry; a pointer event whose
        // turn is at that deadline must resume through the normal guard.
        let now = Instant::now();
        let mut retry = PrivacyRetry::default();
        retry.blocked(now);
        let moved = Event::MouseMoved { x: 0.0, y: 0.0 };
        assert!(!turn_needs_gate(&moved, now, retry.due_at()), "not due before the retry");
        assert!(turn_needs_gate(&moved, now + PRIVACY_RETRY, retry.due_at()), "the retry wakes the guard");
        assert!(retry.take_due(now + PRIVACY_RETRY));
    }

    #[test]
    fn one_event_asks_the_gate_once_and_a_new_event_asks_again() {
        let mut verdict = EventVerdict::default();
        let mut checks = 0;
        verdict.reset();
        assert!(verdict.allowed(|| {
            checks += 1;
            true
        }));
        // refresh and take_field run inside the same event and reuse it.
        assert!(verdict.allowed(|| {
            checks += 1;
            true
        }));
        assert_eq!(checks, 1, "one event, one verdict");
        // Activation, a focus change or a lock/unlock starts a new event.
        verdict.reset();
        assert!(verdict.allowed(|| {
            checks += 1;
            true
        }));
        assert_eq!(checks, 2, "no verdict survives into the next event");
    }

    #[test]
    fn same_turn_event_and_timer_guards_share_one_verdict() {
        // Mirrors the production loop: handle(event) then run_due(now) with a
        // single verdict reset at the start of the turn.
        let now = Instant::now();
        let mut verdict = EventVerdict::default();
        let mut checks = 0;
        let event = Event::Activated;
        verdict.reset();
        if handle_needs_gate(&event) {
            assert!(verdict.allowed(|| {
                checks += 1;
                true
            }));
        }
        let deadline = Some(now); // a timer is due in the same turn
        if due_needs_gate(now, deadline) {
            assert!(verdict.allowed(|| {
                checks += 1;
                true
            }));
        }
        assert_eq!(checks, 1, "same turn, one verdict, one probe");
    }

    #[test]
    fn the_next_turn_starts_fresh_and_denies_again() {
        let mut verdict = EventVerdict::default();
        let mut checks = 0;
        verdict.reset(); // first turn: allowed
        assert!(verdict.allowed(|| {
            checks += 1;
            true
        }));
        verdict.reset(); // next turn, e.g. after lock: denied, not reused
        assert!(!verdict.allowed(|| {
            checks += 1;
            false
        }));
        assert_eq!(checks, 2, "a new turn probes again, never reuses");
    }

    #[test]
    fn a_denied_verdict_is_reused_without_a_second_probe() {
        let mut verdict = EventVerdict::default();
        let mut checks = 0;
        assert!(!verdict.allowed(|| {
            checks += 1;
            false
        }));
        // A nested guard in the same event must not turn a denial into a
        // second system check; the event is dropped as blocked either way.
        assert!(!verdict.allowed(|| {
            checks += 1;
            true
        }));
        assert_eq!(checks, 1);
    }
}

/// Headless Reader tests for the key-window focus rules.
/// A real `Reader` is driven through the production methods (`take_focus`,
/// `activated`, `source_pressed`, `notice_field`, `notice_selection`,
/// `maybe_probe`); only the app handle is absent. State comes from a fresh
/// isolated `SettingsStore` plus a stub platform, never from the owner's
/// store or keys. No test below touches a real window, the native observer,
/// the overlay, or any `geometry`/screen read: the compact is opened by
/// setting the same flags `open_compact` sets, and any unexpected native
/// call panics in the stub. The global reader singletons are serialized and
/// reset by the fixture, so parallel tests never leak into each other.
#[cfg(test)]
mod reader_key_window_tests {
    use super::*;
    use crate::platform::{Clipboard, EditKey, FocusedApp, Permission, Platform, PlatformError, PrivacyPane};
    use std::collections::HashMap;
    use std::path::PathBuf;
    use std::sync::MutexGuard;
    use std::sync::atomic::{AtomicBool, Ordering};

    static SERIAL: Mutex<()> = Mutex::new(());

    /// Stub platform: answers focus, names, ownership and the writing gate
    /// from scripted values. Everything that would touch the system panics,
    /// so a stray native call fails the test instead of reaching the Mac.
    struct StubPlatform {
        front: Mutex<Option<i32>>,
        own_pid: i32,
        allowed: AtomicBool,
        secure: AtomicBool,
        secure_input: AtomicBool,
        permission: AtomicBool,
        /// Access to some apps only, and not to the one in front.
        blocked: AtomicBool,
        names: Mutex<HashMap<i32, String>>,
        /// Browser pids the extension currently owns. The writing gate and
        /// the ownership event read this instead of a native registry, so
        /// headless tests drive the production paths without Accessibility.
        owned: Mutex<HashSet<i32>>,
        /// Opt-in fake field store for the Accept/Dismiss regressions: until
        /// a test seeds text the stub refuses every selection read and
        /// write, exactly as before.
        fake_text: Mutex<Option<String>>,
        fake_selection: Mutex<Option<(usize, usize)>>,
        fake_writes: Mutex<Vec<String>>,
    }

    impl StubPlatform {
        fn dia(own_pid: i32) -> Self {
            Self {
                front: Mutex::new(Some(100)),
                own_pid,
                allowed: AtomicBool::new(true),
                secure: AtomicBool::new(false),
                secure_input: AtomicBool::new(false),
                permission: AtomicBool::new(true),
                blocked: AtomicBool::new(false),
                names: Mutex::new(HashMap::from([(100, "Dia".to_owned()), (300, "Other".to_owned())])),
                owned: Mutex::new(HashSet::new()),
                fake_text: Mutex::new(None),
                fake_selection: Mutex::new(None),
                fake_writes: Mutex::new(Vec::new()),
            }
        }

        /// Seeds the fake field store for one test. Until this is called the
        /// stub refuses every selection read and write, as before.
        fn seed_fake_text(&self, text: &str) {
            *self.fake_text.lock().unwrap() = Some(text.to_owned());
            *self.fake_selection.lock().unwrap() = None;
            self.fake_writes.lock().unwrap().clear();
        }

        /// Every verified mock write since the seed, in order.
        fn fake_writes(&self) -> Vec<String> {
            self.fake_writes.lock().unwrap().clone()
        }
    }

    impl Platform for StubPlatform {
        fn focused_app(&self) -> Option<FocusedApp> {
            self.front.lock().unwrap().map(|pid| FocusedApp { pid })
        }
        fn app_name(&self, app: FocusedApp) -> Option<String> {
            self.names.lock().unwrap().get(&app.pid).cloned()
        }
        fn is_own_app(&self, app: FocusedApp) -> bool {
            app.pid == self.own_pid
        }
        fn writing_access_allowed(&self) -> bool {
            use crate::platform::privacy_gate::{self, Gate, ProcessIdentity};
            let identity = self
                .focused_app()
                .and_then(|app| self.app_name(app))
                .map(|process_name| ProcessIdentity { process_name, bundle_id: None });
            self.allowed.load(Ordering::SeqCst)
                && privacy_gate::decide(identity.as_ref(), self.secure_input.load(Ordering::SeqCst), || {
                    self.secure.load(Ordering::SeqCst)
                }) == Gate::Allowed
        }
        fn writing_app_owned(&self, app: FocusedApp) -> bool {
            self.owned.lock().unwrap().contains(&app.pid)
        }
        fn activate(&self, app: FocusedApp) -> bool {
            let _ = app;
            panic!("must not activate apps")
        }
        fn app_blocked(&self, _: FocusedApp) -> bool {
            self.blocked.load(Ordering::SeqCst)
        }
        fn accessibility(&self) -> Permission {
            if self.blocked.load(Ordering::SeqCst) {
                return Permission::Partial;
            }
            if self.permission.load(Ordering::SeqCst) { Permission::Granted } else { Permission::Missing }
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
            panic!("must not touch the clipboard")
        }
        fn request_accessibility(&self) {
            panic!("must not request permissions")
        }
        fn open_privacy_settings(&self, _: PrivacyPane) -> bool {
            panic!("must not open settings")
        }
        /// Opt-in fake selection write: only a seeded stub selects, so no
        /// other fixture observes a new behaviour.
        fn select_field_range(&self, _field: &TextField, start: usize, length: usize) -> bool {
            if self.fake_text.lock().unwrap().is_none() {
                return false;
            }
            *self.fake_selection.lock().unwrap() = Some((start, length));
            true
        }
        /// Opt-in fake write: splices the seeded text at the current fake
        /// selection (UTF-16 units) and records the verified mock write.
        fn replace_field_selection(&self, _field: &TextField, text: &str) -> bool {
            let current = self.fake_text.lock().unwrap().clone();
            let Some(current) = current else {
                return false;
            };
            let Some((start, length)) = *self.fake_selection.lock().unwrap() else {
                return false;
            };
            let mut units: Vec<u16> = current.encode_utf16().collect();
            if start > units.len() || start + length > units.len() {
                return false;
            }
            units.splice(start..start + length, text.encode_utf16());
            let next = String::from_utf16_lossy(&units);
            *self.fake_text.lock().unwrap() = Some(next.clone());
            *self.fake_selection.lock().unwrap() = Some((start, text.encode_utf16().count()));
            self.fake_writes.lock().unwrap().push(next);
            true
        }
        /// Opt-in fake re-read: only a seeded stub reports text, otherwise
        /// the previous answer (nothing readable) is kept.
        fn reread_text_field(&self, field: &TextField) -> Option<(String, Option<(usize, usize)>)> {
            let text = self.fake_text.lock().unwrap().clone();
            match text {
                Some(text) => {
                    let selection = *self.fake_selection.lock().unwrap();
                    Some((text, selection))
                }
                None => self.read_text_field(field).map(|read| (read.value, read.selection)),
            }
        }
    }

    struct Fixture {
        _serial: MutexGuard<'static, ()>,
        reader: Reader,
        stub: std::sync::Arc<StubPlatform>,
        state: std::sync::Arc<AppState>,
        _dir: PathBuf,
        key: AppKey,
        generation: u64,
    }

    impl Fixture {
        /// Serialized fixture with a fresh isolated store, a stub platform
        /// and a Reader holding a live Dia session. Pass true for the
        /// badge-click compact session, false for a card-only session (the
        /// hover card behind it stands in for the native card open, whose
        /// effect is skipped headless).
        fn session(open_compact: bool) -> Self {
            let serial = lock(&SERIAL);
            *lock(&WATCHER) = None;
            *lock(&MODEL) = ModelSchedule::default();
            COMPACT_OPEN.store(false, std::sync::atomic::Ordering::SeqCst);
            BADGE_DRAGGING.store(false, std::sync::atomic::Ordering::SeqCst);
            BADGE_RETURN_ARMED.store(false, std::sync::atomic::Ordering::SeqCst);
            set_badge_focus_return(None);
            *lock(&LAST_FIELD) = None;
            *lock(&BADGE_FRAME) = None;
            *lock(&LEVELS) = LevelStore::default();
            let dir = std::env::temp_dir().join(format!("gloss-key-window-{}", uuid::Uuid::new_v4()));
            let mut state = AppState::new(crate::settings::SettingsStore::new(&dir));
            let stub = std::sync::Arc::new(StubPlatform::dia(999));
            state.platform = stub.clone();
            let state = std::sync::Arc::new(state);
            let (_sender, _receiver) = std::sync::mpsc::channel();
            let key = AppKey { bundle: "com.dia".into(), version: "1".into() };
            let mut reader = Reader {
                app: None,
                test_state: Some(state.clone()),
                test_own_key: None,
                test_badge_pressed: None,
                test_non_suggestion_focused: false,
                last_compact_hide: None,
                last_card_hide: None,
                test_placement: None,
                test_observed_pid: None,
                test_observe_answers: std::collections::VecDeque::new(),
                test_focus_queue: std::collections::VecDeque::new(),
                test_local_requests: Vec::new(),
                sender: _sender,
                observed: None,
                front: Some(FrontApp {
                    pid: 100,
                    identity: AppIdentity {
                        name: "Dia".into(),
                        bundle: "com.dia".into(),
                        version: "1".into(),
                        electron: false,
                    },
                    key: key.clone(),
                }),
                manual: HashSet::new(),
                second_probe: None,
                probed_at: None,
                lines_missing: None,
                hide_context: HideContext::default(),
                field: None,
                marks: Vec::new(),
                lines: Lines::default(),
                frame_key: None,
                overlay_shown: false,
                overlay_revision: 0,
                field_pid: Some(100),
                source_window: None,
                source_watch_at: None,
                follow: Follow::default(),
                badge_waits_for_place: false,
                source_retry: None,
                source_retry_attempts: 0,
                focus_retry: None,
                observe_retry: None,
                local_ack: None,
                badge_due_at: None,
                local_wait: None,
                model_wait: None,
                result_overdue: false,
                turn_started: Instant::now(),
                hover: Hover::default(),
                hover_word: None,
                hover_exit_point: None,
                cards: CardView::default(),
                layout: Layout::default(),
                suggestions: Vec::new(),
                projection: None,
                projection_sequence: 0,
                check_started: Instant::now(),
                check_trigger: "check-start",
                badge_field: None,
                check_origin: CheckOrigin::Focus,
                check_show: None,
                overlay_check_show: None,
                dismissals: Dismissals::default(),
                compact_open: false,
                compact_source_pid: None,
                compact_source_token: None,
                compact_words: None,
                compact_preview: None,
                badge_press_at: None,
                badge_return_recheck_at: None,
                last_decision: None,
                privacy_retry: PrivacyRetry::default(),
                ownership_retry: PrivacyRetry::default(),
                verdict: EventVerdict::default(),
                provider_pause_until_ms: None,
                provider_pause_fallback_configured: None,
                privacy_clear_logged: false,
                provider_pause_deadline: None,
                test_badge_fixes: None,
                #[cfg(test)]
                test_badge_checking: false,
                overlay_log: Vec::new(),
                test_sentence_frame: None,
                test_source_window_valid: Some(true),
                test_suggestion_window: None,
                test_measurement: None,
                test_card_frame: None,
                test_place: None,
                test_glances: 0,
                test_now: None,
                test_compact_moves: Vec::new(),
                test_compact_view: None,
            };
            let field = TextField {
                value: "She go to school.".into(),
                selection: None,
                frame: Some((10.0, 10.0, 400.0, 40.0)),
                editable: true,
                token: 7,
                slice: None,
                dom_backed: true,
                #[cfg(target_os = "macos")]
                lease: None,
            };
            let suggestion = Suggestion {
                id: "go-local".into(),
                source: "local".into(),
                category: SuggestionCategory::Error,
                start: 4,
                end: 6,
                original: "go".into(),
                replacement: "went".into(),
                reason: "Past simple.".into(),
                meaning_change: false,
                meaning: None,
                decision_key: None,
                ipa: None,
                origin: None,
                word: None,
                quiet: false,
            };
            reader.field = Some(field.clone());
            reader.suggestions = vec![suggestion];
            lock(&MODEL).cache.insert(&field.value, ai_schedule::CachedAnswer::Ready(vec![]));
            *lock(&LAST_FIELD) = Some(field);
            *lock(&BADGE_FRAME) = Some((10.0, 10.0, 400.0, 40.0));
            lock(&LEVELS).record(key.clone(), Level::A);
            reader.test_observed_pid = Some(100);
            if open_compact {
                // The real open path through the badge-click intent: scripted
                // placement replaces only the live window reads, while every
                // flag below is set by the production `open_compact`.
                reader.test_placement = Some(CompactPlacement {
                    badge: (10.0, 10.0, 64.0, 40.0),
                    caret: (10.0, 60.0, 400.0, 15.0),
                    screen: (0.0, 0.0, 1440.0, 900.0),
                });
                reader.card_intent(CardIntent::SeeMore);
                assert!(reader.compact_open && compact_is_open());
                assert_eq!(reader.compact_source_pid, Some(100));
                assert_eq!(reader.compact_source_token, Some(7));
            } else {
                for effect in reader.cards.opened(3) {
                    let _ = effect;
                }
                assert!(!reader.compact_open);
            }
            let generation = lock(&MODEL).generation();
            Fixture { _serial: serial, reader, stub, state, _dir: dir, key, generation }
        }

        fn open_compact_session() -> Self {
            Self::session(true)
        }

        fn checked_watcher(&self) {
            let field = self.reader.field.as_ref().expect("the session has a field");
            let now = Instant::now();
            with_watcher(|watcher| {
                watcher.focus(Some((field.value.clone(), field.token)), now);
                watcher.take_due(now + Duration::from_secs(1));
                watcher.answered(&field.value, self.reader.suggestions.len());
            });
        }

        fn nothing(&mut self) {
            self.reader.take_focus(Focus::Nothing, "Dia");
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            *lock(&WATCHER) = None;
            *lock(&MODEL) = ModelSchedule::default();
            COMPACT_OPEN.store(false, std::sync::atomic::Ordering::SeqCst);
            BADGE_DRAGGING.store(false, std::sync::atomic::Ordering::SeqCst);
            BADGE_RETURN_ARMED.store(false, std::sync::atomic::Ordering::SeqCst);
            set_badge_focus_return(None);
            *lock(&LAST_FIELD) = None;
            *lock(&BADGE_FRAME) = None;
            *lock(&LEVELS) = LevelStore::default();
            let _ = std::fs::remove_dir_all(&self._dir);
        }
    }

    fn open_replayed_hover(fix: &mut Fixture, start: Instant) -> Rect {
        let word = Rect { x: 120.0, y: 200.0, width: 36.0, height: 18.0 };
        let screen = Rect { x: 0.0, y: 0.0, width: 1440.0, height: 900.0 };
        fix.reader.cards = CardView::default();
        fix.reader.layout = underlines::layout(&[Fix::new(4, 6).unwrap()], 16, Some(screen), |_| vec![word]);
        fix.reader.test_sentence_frame = Some(screen);
        fix.reader.test_card_frame = Some(super::super::place::card_frame_on_side(
            word,
            (320.0, 146.0),
            super::super::place::CardSide::Below,
            screen,
        ));
        fix.reader.pointer_moved_at(136.0, 208.0, start);
        fix.reader.poll_hover(start + Duration::from_millis(299));
        assert_eq!(fix.reader.cards.open_token(), None);
        fix.reader.poll_hover(start + Duration::from_millis(300));
        assert_eq!(fix.reader.cards.open_token(), Some(0));
        word
    }

    /// See more on a card opens the whole list on the same suggestion, and the
    /// sentence stays tinted when the lines are drawn again.
    #[test]
    fn see_more_opens_the_list_on_the_suggestion_of_the_card() {
        let mut fix = Fixture::session(false);
        let text = "She go to school. He have a dog.";
        fix.reader.field.as_mut().unwrap().value = text.into();
        lock(&MODEL).cache.insert(text, ai_schedule::CachedAnswer::Ready(vec![]));
        let mut second = fix.reader.suggestions[0].clone();
        second.id = "have-local".into();
        (second.start, second.end) = (21, 25);
        (second.original, second.replacement) = ("have".into(), "has".into());
        fix.reader.suggestions.push(second);
        fix.reader.test_sentence_frame = Some(Rect { x: 0.0, y: 0.0, width: 1440.0, height: 900.0 });
        fix.reader.test_placement = Some(CompactPlacement {
            badge: (10.0, 10.0, 64.0, 40.0),
            caret: (10.0, 60.0, 400.0, 15.0),
            screen: (0.0, 0.0, 1440.0, 900.0),
        });

        fix.reader.card_intent(CardIntent::SeeInList { token: 1 });
        assert!(fix.reader.compact_open);
        assert_eq!(fix.reader.last_card_hide, Some("see-more"), "the card gives way to the list");
        let sent = |fix: &Fixture| -> serde_json::Value {
            serde_json::from_str(fix.reader.test_compact_view.as_deref().expect("a window model")).unwrap()
        };
        let model = sent(&fix);
        assert_eq!(model["open"], model["items"][1]["id"]);
        assert_eq!(model["items"][1]["original"], "have");
        assert_eq!(fix.reader.compact_words, Some((18, 32)), "the window keeps off the whole sentence");
        assert!(!fix.reader.compact_model(None, None).contains("\"open\""), "an update never moves the reader");

        assert!(fix.reader.preview_highlights().is_empty());
        fix.reader.preview_sentence(1);
        assert_eq!(fix.reader.preview_highlights().len(), 1, "lines drawn again keep the tint");
        fix.reader.close_compact(CompactHideReason::Escape);
        assert!(fix.reader.preview_highlights().is_empty());

        fix.reader.card_intent(CardIntent::SeeMore);
        assert!(sent(&fix)["open"].is_null(), "the badge opens the small window");
        assert_eq!(fix.reader.compact_words, None);
    }

    #[test]
    fn hover_replay_keeps_one_card_on_slow_diagonal_crossing_and_closes_after_exit() {
        let mut fix = Fixture::session(false);
        let start = Instant::now();
        open_replayed_hover(&mut fix, start);
        // From the word to the right side of the card, pausing in the gap
        // longer than the close deadline and then moving over its controls.
        for (ms, x, y) in [(340, 150.0, 220.0), (550, 220.0, 222.0), (620, 285.0, 240.0), (880, 340.0, 312.0)] {
            let now = start + Duration::from_millis(ms);
            fix.reader.pointer_moved_at(x, y, now);
            fix.reader.poll_hover(now);
            assert_eq!(fix.reader.cards.open_token(), Some(0), "card at {ms} ms");
        }
        assert_eq!(fix.reader.overlay_log, ["show"], "pointer travel draws one highlight");
        let outside = start + Duration::from_millis(910);
        fix.reader.pointer_moved_at(490.0, 318.0, outside);
        fix.reader.poll_hover(outside + Duration::from_millis(199));
        assert_eq!(fix.reader.cards.open_token(), Some(0));
        fix.reader.poll_hover(outside + Duration::from_millis(200));
        assert_eq!(fix.reader.cards.open_token(), None);
        assert_eq!(fix.reader.last_card_hide, Some("hover-exit"));
    }

    #[test]
    fn hover_replay_keeps_card_for_selection_and_closes_on_escape_or_edit() {
        let mut fix = Fixture::session(false);
        let start = Instant::now();
        open_replayed_hover(&mut fix, start);
        fix.reader.handle(Event::CardPointerMoved { x: 310.0, y: 255.0 });
        fix.reader.notice_selection(100, start + Duration::from_millis(400));
        assert_eq!(fix.reader.cards.open_token(), Some(0), "a selection notice is not an edit");
        fix.reader.handle(Event::CardIntent(CardIntent::Escape));
        assert_eq!(fix.reader.last_card_hide, Some("escape"));
        fix.reader.handle(Event::CardPointerMoved { x: 136.0, y: 208.0 });
        assert!(fix.reader.hover.due_at().is_none(), "a late webview sample cannot rearm the card");

        open_replayed_hover(&mut fix, start + Duration::from_secs(1));
        let mut edited = fix.reader.field.clone().unwrap();
        edited.value.push('!');
        fix.reader.handle(Event::CardPointerMoved { x: 310.0, y: 255.0 });
        fix.reader.take_field(edited, "Dia");
        assert_eq!(fix.reader.last_card_hide, Some("source-edited"));
        assert!(fix.reader.cards.open_token().is_none());
        assert!(fix.reader.hover.due_at().is_none());
    }

    /// Opens the first of two corrections by replaying the pointer path.
    fn two_sentence_session() -> Fixture {
        const TEXT: &str = "She go to school. I seen it.";
        let mut fix = Fixture::session(false);
        fix.reader.field.as_mut().expect("the session has a field").value = TEXT.to_owned();
        fix.reader.suggestions = vec![
            Suggestion {
                id: "go-local".into(),
                source: "local".into(),
                category: SuggestionCategory::Error,
                start: 4,
                end: 6,
                original: "go".into(),
                replacement: "went".into(),
                reason: "Past simple.".into(),
                meaning_change: false,
                meaning: None,
                decision_key: None,
                ipa: None,
                origin: None,
                word: None,
                quiet: false,
            },
            Suggestion {
                id: "seen-local".into(),
                source: "local".into(),
                category: SuggestionCategory::Error,
                start: 20,
                end: 24,
                original: "seen".into(),
                replacement: "saw".into(),
                reason: "Past simple.".into(),
                meaning_change: false,
                meaning: None,
                decision_key: None,
                ipa: None,
                origin: None,
                word: None,
                quiet: false,
            },
        ];
        fix.stub.seed_fake_text(TEXT);
        fix.checked_watcher();
        let start = Instant::now();
        open_replayed_hover(&mut fix, start);
        fix.reader.pointer_moved_at(250.0, 236.0, start + Duration::from_millis(540));
        fix.reader.poll_hover(start + Duration::from_millis(760));
        assert_eq!(fix.reader.cards.open_token(), Some(0));
        fix
    }

    #[test]
    fn a_live_sentence_change_is_reported_without_a_write_or_copy() {
        let mut fix = two_sentence_session();
        fix.reader.test_placement = Some(CompactPlacement {
            badge: (10.0, 10.0, 64.0, 40.0),
            caret: (10.0, 60.0, 400.0, 15.0),
            screen: (0.0, 0.0, 1440.0, 900.0),
        });
        fix.stub.seed_fake_text("She goes to school. I seen it.");
        fix.reader.handle(Event::CardIntent(CardIntent::Accept { token: 0, replacement: Some("went".into()) }));
        assert!(fix.stub.fake_writes().is_empty());
        let view: serde_json::Value =
            serde_json::from_str(fix.reader.test_compact_view.as_deref().expect("a visible explanation")).unwrap();
        assert_eq!(view["writeRefusal"], "changed");
        assert!(view["failed"].is_null());
    }

    /// Accept on the hover card routes through `Event::CardIntent`, writes only
    /// the mock field, clears the accepted sentence and leaves the other
    /// sentence's semantic red underline and the badge count intact.
    #[test]
    fn hover_card_accept_writes_mock_text_and_keeps_remaining_red_underline() {
        let mut fix = two_sentence_session();
        fix.reader.handle(Event::CardIntent(CardIntent::Accept { token: 0, replacement: Some("went".into()) }));
        assert_eq!(
            fix.stub.fake_writes(),
            vec!["She went to school. I seen it.".to_owned()],
            "only one verified mock write happens for the accepted sentence"
        );
        assert_eq!(fix.reader.field.as_ref().expect("the session has a field").value, "She went to school. I seen it.");
        assert_eq!(fix.reader.marks.len(), 1, "the accepted sentence loses its underline");
        assert_eq!(
            (fix.reader.marks[0].start, fix.reader.marks[0].end),
            (22, 26),
            "the other sentence's underline moves with the accepted edit"
        );
        assert_eq!(fix.reader.marks[0].tone, Tone::Error, "an error keeps its semantic red");
        assert_eq!(fix.reader.test_badge_fixes, Some(1), "the badge counts the remaining sentence");
        assert_eq!(fix.reader.cards.open_token(), None, "the card closed cleanly");
        assert_eq!(fix.reader.last_card_hide, Some("accept-dismiss-applied"), "the applied reason is recorded");
    }

    /// Accept changes one sentence in a long field and leaves both distant
    /// sections intact.
    #[test]
    fn accepting_a_fix_inside_a_long_text_slice_keeps_surrounding_text() {
        let mut fix = two_sentence_session();
        let local = fix.reader.field.as_ref().expect("the session has a field").value.clone();
        let prefix = "The opening section remains unchanged. ".repeat(800);
        let suffix = "\nThe ending section remains unchanged.";
        let offset = crate::text::utf16_len(&prefix);
        assert!(prefix.chars().count() > 20_000);

        let full = format!("{prefix}{local}{suffix}");
        fix.stub.seed_fake_text(&full);
        let field = fix.reader.field.as_mut().expect("the session has a field");
        field.slice = Some(offset);
        *lock(&LAST_FIELD) = Some(field.clone());

        assert!(fix.reader.accept_card(0, None), "the long-text sentence fix should be verified");

        let expected = format!("{prefix}She went to school. I seen it.{suffix}");
        assert_eq!(fix.stub.fake_writes(), vec![expected.clone()]);
        assert_eq!(fix.reader.field.as_ref().unwrap().value, "She went to school. I seen it.");
        assert_eq!(fix.reader.field.as_ref().unwrap().slice, Some(offset));

        let mut restored = fix.reader.field.clone().expect("the slice is retained");
        restored.value = local.clone();
        fix.reader.test_focus_queue.push_back(Focus::Field(restored));
        assert!(fix.reader.undo_decision(), "Undo should use the same captured slice coordinates");
        assert_eq!(fix.stub.fake_writes(), vec![expected, full]);
        assert_eq!(fix.reader.field.as_ref().unwrap().value, local);
        assert_eq!(fix.reader.field.as_ref().unwrap().slice, Some(offset));
    }

    /// Dismiss on the hover card routes through `Event::CardIntent`, never
    /// writes the field, still clears the dismissed sentence and leaves the
    /// other sentence's semantic red underline and the badge count intact.
    #[test]
    fn hover_card_dismiss_keeps_text_and_remaining_red_underline() {
        let mut fix = two_sentence_session();
        fix.reader.handle(Event::CardIntent(CardIntent::Dismiss { token: 0 }));
        assert!(fix.stub.fake_writes().is_empty(), "a dismiss never writes the field");
        assert_eq!(fix.reader.field.as_ref().expect("the session has a field").value, "She go to school. I seen it.");
        assert_eq!(fix.reader.marks.len(), 1, "the dismissed sentence loses its underline");
        assert_eq!(
            (fix.reader.marks[0].start, fix.reader.marks[0].end),
            (20, 24),
            "the other sentence's underline stays"
        );
        assert_eq!(fix.reader.marks[0].tone, Tone::Error, "an error keeps its semantic red");
        assert_eq!(fix.reader.test_badge_fixes, Some(1), "the badge counts the remaining sentence");
        assert_eq!(fix.reader.cards.open_token(), None, "the card closed cleanly");
        assert_eq!(fix.reader.last_card_hide, Some("accept-dismiss-applied"), "the applied reason is recorded");
    }

    #[test]
    fn ordinary_app_focus_loss_reuses_recorded_sentence_answer() {
        const SENTENCE_FIXTURE: &str = include_str!("../../../../tests/fixtures/sentence-proofread-response.json");
        let fixture: serde_json::Value =
            serde_json::from_str(SENTENCE_FIXTURE).expect("recorded sentence fixture parses");
        let entry = fixture["sentences"].as_array().expect("recorded sentences")[0].clone();
        let text = entry["sentence"].as_str().expect("recorded sentence").to_owned();
        let hunks: Vec<ai_schedule::CachedHunk> = entry["model"]
            .as_array()
            .expect("recorded model hunks")
            .iter()
            .map(|hunk| ai_schedule::CachedHunk {
                start: hunk["start"].as_u64().expect("hunk start") as usize,
                end: hunk["end"].as_u64().expect("hunk end") as usize,
                original: hunk["original"].as_str().expect("original").to_owned(),
                replacement: hunk["replacement"].as_str().expect("replacement").to_owned(),
                reason: hunk["reason"].as_str().unwrap_or("").to_owned(),
                category: hunk["category"].as_str().unwrap_or("").to_owned(),
                meaning_change: hunk["meaningChange"].as_bool().unwrap_or(false),
            })
            .collect();
        assert!(!hunks.is_empty(), "fixture contains a recorded model answer");

        let mut fix = Fixture::session(false);
        let mut field = fix.reader.field.clone().expect("session field");
        field.value = text.clone();
        fix.reader.field = Some(field.clone());
        keep_field(&field);
        *lock(&LAST_FIELD) = Some(field);
        let dismissible = Suggestion {
            id: "recorded-dismissal".into(),
            source: "ai".into(),
            category: SuggestionCategory::Error,
            start: hunks[0].start,
            end: hunks[0].end,
            original: hunks[0].original.clone(),
            replacement: hunks[0].replacement.clone(),
            reason: hunks[0].reason.clone(),
            meaning_change: hunks[0].meaning_change,
            meaning: None,
            decision_key: None,
            ipa: None,
            origin: None,
            word: None,
            quiet: false,
        };
        fix.reader.dismissals.dismiss(&text, &dismissible);

        let typed_at = Instant::now();
        let (generation, queued) = {
            let mut schedule = lock(&MODEL);
            schedule.cache.clear();
            schedule.typed(7, &text, typed_at - ai_schedule::MODEL_PAUSE - Duration::from_millis(10));
            let queued =
                schedule.after_local_check(7, &text, typed_at).expect("the first focus sends the changed sentence");
            (schedule.generation(), queued)
        };
        let mut calls = 0;
        let (_, _, request_sentences) = request_model_batch(&queued, |_, sentences| {
            calls += sentences.len();
        });
        assert_eq!(calls, 1, "the recorded provider request contains one changed sentence");
        {
            let mut schedule = lock(&MODEL);
            for sentence in &request_sentences {
                assert!(schedule.finish(generation, sentence, ai_schedule::CachedAnswer::Ready(hunks.clone()),));
            }
            schedule.dismiss_sentence("Dogs are friendly.");
        }

        // Focus leaves for another allowed app, then returns under a new field
        // token with the same sentence text.
        fix.nothing();
        assert!(fix.reader.dismissals.is_dismissed(&text, &dismissible), "ordinary app focus loss keeps UI dismissals");
        {
            let mut schedule = lock(&MODEL);
            assert!(schedule.cache.get(&text).is_some(), "ordinary app focus loss keeps the answer");
            assert!(schedule.is_dismissed("Dogs are friendly."), "ordinary app focus loss keeps dismissals");
            let returned_at = Instant::now();
            apply_focus_pause(&mut schedule, Some(7), false, false, 8, &text, returned_at);
            if let Some(queued) =
                schedule.after_local_check(8, &text, returned_at + ai_schedule::MODEL_PAUSE + Duration::from_millis(10))
            {
                let (_, _, requested) = request_model_batch(&queued, |_, sentences| {
                    calls += sentences.len();
                });
                for sentence in requested {
                    assert!(schedule.finish(generation, &sentence, ai_schedule::CachedAnswer::Ready(hunks.clone()),));
                }
            }
        }
        assert_eq!(calls, 1, "returning to unchanged text makes no second model call");
    }

    #[test]
    fn zero_suggestion_pause_keeps_the_badge_openable_and_clears_after_resume() {
        let mut fix = Fixture::session(false);
        fix.reader.suggestions.clear();
        let now = Instant::now();
        let until = now + Duration::from_secs(60 * 60);
        lock(&MODEL).pause_provider_until(until);
        assert!(fix.reader.sync_provider_pause(now));
        fix.reader.refresh_pause_notices();

        assert_eq!(fix.reader.test_badge_fixes, Some(0), "the zero-fix badge makes the notice reachable");
        let paused: serde_json::Value = serde_json::from_str(&compact_json_with_pause(
            &[],
            &[],
            0,
            7,
            None,
            false,
            Some(unix_deadline_for_monotonic(until)),
            Some(false),
        ))
        .unwrap();
        assert_eq!(paused["total"], 0, "the notice does not fabricate a correction");
        assert!(paused["providerPauseUntil"].as_u64().is_some());

        fix.reader.test_placement = Some(CompactPlacement {
            badge: (10.0, 10.0, 64.0, 40.0),
            caret: (10.0, 60.0, 400.0, 15.0),
            screen: (0.0, 0.0, 1440.0, 900.0),
        });
        fix.reader.open_compact(None);
        assert!(fix.reader.compact_open, "the badge opens the shared notice window with no fixes");

        assert!(fix.reader.sync_provider_pause(until + Duration::from_millis(1)));
        fix.reader.refresh_pause_notices();
        assert_eq!(fix.reader.test_badge_fixes, None, "the pause badge disappears when checks resume");
        let cleared: serde_json::Value =
            serde_json::from_str(&compact_json_with_pause(&[], &[], 0, 7, None, false, None, None)).unwrap();
        assert!(cleared["providerPauseUntil"].is_null());
    }

    #[test]
    fn expired_pause_on_a_denied_surface_does_not_leave_a_due_timer() {
        let mut fix = Fixture::session(false);
        let expired = Instant::now() - Duration::from_millis(1);
        lock(&MODEL).pause_provider_until(expired);
        fix.reader.provider_pause_deadline = Some(expired);
        fix.reader.provider_pause_until_ms = Some(unix_deadline_for_monotonic(expired));
        fix.stub.allowed.store(false, Ordering::SeqCst);

        let now = Instant::now();
        fix.reader.run_due(now);

        assert_eq!(lock(&MODEL).provider_pause_until(), None, "the expired service deadline is cleared before denial");
        assert_eq!(fix.reader.provider_pause_deadline, None);
        assert_eq!(fix.reader.provider_pause_until_ms, None);
        assert!(fix.reader.field.is_none(), "the privacy boundary still clears the field");
        assert!(
            fix.reader.next_deadline().is_none_or(|deadline| deadline > now),
            "only a future metadata retry remains"
        );
    }

    /// The Dia sequence from the live log: the panel holds the key while the
    /// browser reports empty focus again and again. Everything stays: the
    /// field, the panel, the suggestions and the session generation. Then a
    /// password gate hides with `privacy`, never `focus-lost`.
    #[test]
    fn own_key_survives_repeated_nothing_then_password_hides_with_privacy() {
        let mut fix = Fixture::open_compact_session();
        fix.reader.test_own_key = Some(true);
        fix.reader.handle(Event::Activated);
        for _ in 0..3 {
            fix.nothing();
            fix.reader.take_focus(Focus::Unreadable { frame: None, text_role: false }, "Dia");
        }
        assert_eq!(fix.reader.field.as_ref().map(|field| field.token), Some(7));
        assert_eq!(fix.reader.suggestions.len(), 1);
        assert!(fix.reader.compact_open && compact_is_open());
        assert_eq!(fix.reader.last_compact_hide, None);
        assert_eq!(lock(&MODEL).generation(), fix.generation);
        assert!(lock(&MODEL).cache.get("She go to school.").is_some());
        assert_eq!(*lock(&LAST_FIELD), fix.reader.field);
        // The gate denies (a password behind the key window): the security
        // path clears everything with `privacy`.
        assert!(fix.reader.writing_access_allowed(), "prime the event's allowed verdict");
        fix.stub.secure.store(true, Ordering::SeqCst);
        fix.nothing();
        assert!(!fix.reader.compact_open && !compact_is_open());
        assert_eq!(fix.reader.last_compact_hide, Some(CompactHideReason::Privacy));
        assert!(fix.reader.field.is_none());
        assert!(lock(&LAST_FIELD).is_none());
        assert!(fix.reader.front.is_none() && fix.reader.observed.is_none());
        assert_ne!(lock(&MODEL).generation(), fix.generation);
        assert!(lock(&MODEL).cache.get("She go to school.").is_none());
        assert!(!lock(&MODEL).finish(fix.generation, "She go to school.", ai_schedule::CachedAnswer::Ready(vec![]),));
    }

    /// A plain loss with the key elsewhere hides with `focus-lost` while
    /// preserving session memory, even though the field itself is detached.
    #[test]
    fn plain_loss_without_key_hides_with_focus_lost_and_keeps_session_memory() {
        let mut fix = Fixture::open_compact_session();
        fix.reader.test_own_key = Some(false);
        fix.nothing();
        assert!(!fix.reader.compact_open);
        assert_eq!(fix.reader.last_compact_hide, Some(CompactHideReason::FocusLost));
        assert!(fix.reader.field.is_none());
        let schedule = lock(&MODEL);
        assert_eq!(schedule.generation(), fix.generation);
        assert!(schedule.cache.get("She go to school.").is_some());
    }

    /// An open flag alone never preserves: no key window, no session kept.
    #[test]
    fn open_flag_without_key_never_preserves() {
        let mut fix = Fixture::open_compact_session();
        assert!(fix.reader.compact_open);
        fix.nothing();
        assert_eq!(fix.reader.last_compact_hide, Some(CompactHideReason::FocusLost));
        assert!(fix.reader.field.is_none());
    }

    /// A lock clears at once with `privacy`: card and panel share the reason.
    #[test]
    fn lock_clears_immediately_with_privacy() {
        let mut fix = Fixture::open_compact_session();
        fix.reader.test_own_key = Some(true);
        fix.reader.security_transition(true);
        assert!(!fix.reader.compact_open);
        assert_eq!(fix.reader.last_compact_hide, Some(CompactHideReason::Privacy));
        assert!(fix.reader.field.is_none() && lock(&LAST_FIELD).is_none());
    }

    /// A switched-off source is a privacy boundary for a missing focus.
    #[test]
    fn disabled_source_hides_with_privacy() {
        let mut fix = Fixture::open_compact_session();
        fix.reader.test_own_key = Some(true);
        lock(&fix.state.settings).disabled_programs.push("Dia".into());
        fix.nothing();
        assert_eq!(fix.reader.last_compact_hide, Some(CompactHideReason::Privacy));
        assert!(fix.reader.field.is_none());
    }

    #[test]
    fn disabled_focus_detaches_but_keeps_the_session_memory() {
        let mut fix = Fixture::session(false);
        let before = lock(&MODEL).generation();
        lock(&fix.state.settings).disabled_programs.push("Dia".into());
        fix.nothing();
        assert!(fix.reader.field.is_none(), "the field is detached");
        assert_eq!(lock(&MODEL).generation(), before, "no hard reset on a disabled focus");
    }

    #[test]
    fn secure_input_still_takes_the_hard_reset() {
        let mut fix = Fixture::session(false);
        let before = lock(&MODEL).generation();
        fix.stub.secure_input.store(true, Ordering::SeqCst);
        fix.nothing();
        assert!(fix.reader.field.is_none());
        assert_ne!(lock(&MODEL).generation(), before, "a lock-class denial resets the session");
    }

    #[test]
    fn disabled_source_hides_on_an_event_while_gloss_is_front() {
        let mut fix = Fixture::open_compact_session();
        fix.reader.test_own_key = Some(true);
        *lock(&fix.stub.front) = Some(999);
        lock(&fix.state.settings).disabled_programs.push("Dia".into());
        fix.reader.handle(Event::CardIntent(CardIntent::HoverEnter));
        assert_eq!(fix.reader.last_compact_hide, Some(CompactHideReason::Privacy));
        assert!(fix.reader.field.is_none());
    }

    #[test]
    fn disabled_check_hides_before_handling_an_own_window_event() {
        let mut fix = Fixture::open_compact_session();
        fix.reader.test_own_key = Some(true);
        lock(&fix.state.settings).check_as_you_type = false;
        fix.reader.handle(Event::CardIntent(CardIntent::HoverEnter));
        assert_eq!(fix.reader.last_compact_hide, Some(CompactHideReason::Privacy));
        assert!(fix.reader.field.is_none());
    }

    #[test]
    fn revoked_permission_overrides_the_cached_event_verdict() {
        let mut fix = Fixture::open_compact_session();
        fix.reader.test_own_key = Some(true);
        assert!(fix.reader.writing_access_allowed());
        fix.stub.permission.store(false, Ordering::SeqCst);
        fix.nothing();
        assert_eq!(fix.reader.last_compact_hide, Some(CompactHideReason::Privacy));
        assert!(fix.reader.field.is_none());
    }

    #[test]
    fn an_app_macos_keeps_gloss_out_of_shows_nothing_but_is_named_in_the_menu() {
        let mut fix = Fixture::session(false);
        fix.stub.blocked.store(true, Ordering::SeqCst);
        fix.reader.refresh();
        assert!(fix.reader.field.is_none(), "no badge and no grey badge there");
        assert!(fix.reader.front.is_none());
        assert_eq!(lock(&fix.state.current_program).as_deref(), Some("Dia"));
        // An allowed app keeps working with the same partial access.
        assert!(Reader::surface_allowed(&fix.state, "Dia"));
    }

    /// A reported owned browser holds without any DOM field marker: the
    /// field detaches and nothing is read, measured or drawn for the owned
    /// source, while the session memory survives: returning to unchanged
    /// text needs no model request. Only locks, secure prompts, revoked
    /// permission and unknown targets take the hard generation reset.
    #[test]
    fn reported_owned_browser_holds_without_capture_or_render() {
        let mut fix = Fixture::session(false);
        fix.stub.owned.lock().unwrap().insert(100);
        fix.reader.field.as_mut().unwrap().dom_backed = false;
        fix.reader.overlay_shown = true;
        fix.reader.overlay_log.push("show");
        fix.reader.verdict.reset();
        fix.reader.handle(Event::BrowserOwnershipChanged { pid: 100 });
        assert!(fix.reader.field.is_none(), "the retained field is dropped");
        assert!(fix.reader.suggestions.is_empty());
        assert!(!fix.reader.overlay_shown);
        assert_eq!(fix.reader.overlay_log, vec!["show", "hide"], "taken down, never drawn again");
        assert!(fix.reader.source_window.is_none(), "no source captured");
        assert!(fix.reader.source_watch_at.is_none());
        assert_eq!(lock(&MODEL).generation(), fix.generation, "session memory survives an owned focus");
    }

    /// A retained owned browser with gloss's own UI in front resets
    /// visibility at once, while a second pid stays allowed.
    #[test]
    fn retained_owned_source_under_own_ui_resets_visibility() {
        {
            let mut fix = Fixture::session(false);
            *lock(&fix.stub.front) = Some(999);
            fix.stub.owned.lock().unwrap().insert(100);
            fix.reader.overlay_shown = true;
            fix.reader.overlay_log.push("show");
            fix.reader.verdict.reset();
            fix.reader.handle(Event::BrowserOwnershipChanged { pid: 100 });
            assert!(fix.reader.field.is_none());
            assert!(!fix.reader.overlay_shown);
            assert_eq!(fix.reader.overlay_log, vec!["show", "hide"]);
        }
        // An unrelated pid is a no-op and stays allowed.
        let mut fix = Fixture::session(false);
        assert!(!fix.stub.writing_app_owned(FocusedApp { pid: 300 }));
        fix.reader.verdict.reset();
        fix.reader.handle(Event::BrowserOwnershipChanged { pid: 300 });
        assert_eq!(fix.reader.field.as_ref().map(|field| field.token), Some(7));
        assert!(fix.reader.overlay_log.is_empty(), "nothing drawn or taken down");
    }

    /// Releasing ownership resumes with a refresh instead of waiting for
    /// the recheck timer.
    #[test]
    fn ownership_release_resumes_with_refresh() {
        let mut fix = Fixture::session(false);
        fix.stub.owned.lock().unwrap().insert(100);
        fix.stub.allowed.store(false, Ordering::SeqCst);
        fix.reader.verdict.reset();
        fix.reader.handle(Event::BrowserOwnershipChanged { pid: 100 });
        assert!(fix.reader.privacy_retry.due_at().is_some(), "the clear arms the recheck");
        fix.stub.owned.lock().unwrap().remove(&100);
        fix.stub.allowed.store(true, Ordering::SeqCst);
        fix.reader.test_focus_queue.push_back(Focus::Nothing);
        fix.reader.verdict.reset();
        fix.reader.handle(Event::BrowserOwnershipChanged { pid: 100 });
        assert!(fix.reader.privacy_retry.due_at().is_none(), "release refreshes at once");
    }

    #[test]
    fn caret_notices_and_source_clicks_keep_an_allowed_rich_editor() {
        let mut fix = Fixture::session(false);
        for _ in 0..3 {
            fix.reader.verdict.reset();
            fix.reader.handle(Event::Notice(100, Notice::SelectionChanged, None));
            fix.reader.verdict.reset();
            fix.reader.handle(Event::SourcePressed { pid: Some(100), at: Instant::now(), pointer: true });
            fix.reader.verdict.reset();
            fix.reader.run_due(Instant::now());
        }
        assert_eq!(fix.reader.field.as_ref().map(|field| field.token), Some(7), "the field stays");
        assert_eq!(fix.reader.suggestions.len(), 1, "the underlines stay");
        assert_eq!(fix.reader.last_card_hide, None);
        assert_eq!(fix.reader.last_compact_hide, None);
        assert_eq!(lock(&MODEL).generation(), fix.generation, "no hard clear happened");
        assert!(fix.reader.privacy_retry.due_at().is_none(), "no recheck was armed");
    }

    #[test]
    fn a_click_in_a_password_field_clears_with_privacy() {
        let mut fix = Fixture::open_compact_session();
        assert!(fix.reader.writing_access_allowed());
        fix.stub.secure.store(true, Ordering::SeqCst);
        fix.reader.verdict.reset();
        fix.reader.handle(Event::Notice(100, Notice::SelectionChanged, None));
        assert_eq!(fix.reader.last_compact_hide, Some(CompactHideReason::Privacy));
        assert!(fix.reader.field.is_none());
        assert!(fix.reader.suggestions.is_empty());
        assert_ne!(lock(&MODEL).generation(), fix.generation);
    }

    #[test]
    fn secure_input_clears_even_without_a_secure_ax_role() {
        let mut fix = Fixture::session(false);
        assert!(fix.reader.writing_access_allowed());
        fix.stub.secure_input.store(true, Ordering::SeqCst);
        fix.reader.verdict.reset();
        fix.reader.handle(Event::Notice(100, Notice::FocusChanged, None));
        assert!(fix.reader.field.is_none());
        assert_eq!(fix.reader.last_card_hide, Some("privacy"));
        assert!(fix.reader.privacy_retry.due_at().is_some());
    }

    #[test]
    fn secure_field_hides_a_card_only_session_with_privacy() {
        let mut fix = Fixture::session(false);
        fix.reader.test_own_key = Some(true);
        fix.stub.secure.store(true, Ordering::SeqCst);
        fix.nothing();
        assert_eq!(fix.reader.last_card_hide, Some("privacy"));
        assert_eq!(fix.reader.cards.open_token(), None);
        assert!(fix.reader.field.is_none());
    }

    /// A denied gate never leaves the stale unavailable badge behind: the
    /// security path clears the frame too.
    #[test]
    fn denied_unreadable_clears_without_unavailable_badge() {
        let mut fix = Fixture::open_compact_session();
        fix.reader.test_own_key = Some(true);
        fix.stub.allowed.store(false, Ordering::SeqCst);
        fix.reader.take_focus(
            Focus::Unreadable { frame: Some(Rect { x: 1.0, y: 2.0, width: 3.0, height: 4.0 }), text_role: true },
            "Dia",
        );
        assert_eq!(fix.reader.last_compact_hide, Some(CompactHideReason::Privacy));
        assert!(fix.reader.field.is_none());
        assert!(lock(&BADGE_FRAME).is_none());
    }

    /// A captured foreign source press closes even if the key signal lags.
    #[test]
    fn source_click_closes_even_with_a_stale_own_key() {
        let mut fix = Fixture::open_compact_session();
        fix.reader.test_own_key = Some(true);
        fix.reader.source_pressed(Some(100), Instant::now());
        assert!(!fix.reader.compact_open);
        assert_eq!(fix.reader.last_compact_hide, Some(CompactHideReason::SourceClickedOrTyped));
    }

    /// A third-party front never preserves, even with a stale key signal.
    #[test]
    fn third_party_front_never_preserves() {
        let mut fix = Fixture::open_compact_session();
        fix.reader.test_own_key = Some(true);
        *fix.stub.front.lock().unwrap() = Some(300);
        fix.nothing();
        assert!(!fix.reader.compact_open);
        assert_eq!(fix.reader.last_compact_hide, Some(CompactHideReason::FocusLost));
        assert!(fix.reader.field.is_none());
    }

    /// Late source notices arriving while gloss holds the key never close;
    /// returning to the source with the key elsewhere still closes.
    #[test]
    fn late_notices_inside_key_window_do_not_close() {
        let mut fix = Fixture::open_compact_session();
        fix.reader.test_own_key = Some(true);
        fix.reader.notice_field(100, Notice::ValueChanged);
        fix.reader.notice_selection(100, Instant::now());
        assert!(fix.reader.compact_open);
        fix.reader.test_own_key = Some(false);
        fix.reader.test_focus_queue.push_back(Focus::Nothing);
        fix.reader.activated();
        assert!(!fix.reader.compact_open);
        assert_eq!(fix.reader.last_compact_hide, Some(CompactHideReason::SourceClickedOrTyped));
    }

    /// An own key with a third-party front still closes on activation: the
    /// key signal never overrides a real switch away.
    #[test]
    fn activation_to_other_app_closes_despite_stale_key() {
        let mut fix = Fixture::open_compact_session();
        fix.reader.test_own_key = Some(true);
        *fix.stub.front.lock().unwrap() = Some(300);
        fix.reader.test_focus_queue.push_back(Focus::Nothing);
        fix.reader.activated();
        assert!(!fix.reader.compact_open);
        assert_eq!(fix.reader.last_compact_hide, Some(CompactHideReason::OtherApp));
    }

    /// A card-only session (no compact pid) is preserved by the key window
    /// while the retained source stays frontmost.
    #[test]
    fn card_only_session_preserves_on_key() {
        let mut fix = Fixture::session(false);
        fix.reader.test_own_key = Some(true);
        fix.reader.handle(Event::Notice(100, Notice::AppDeactivated, None));
        fix.nothing();
        assert_eq!(fix.reader.field.as_ref().map(|field| field.token), Some(7));
        assert_eq!(lock(&MODEL).generation(), fix.generation);
        assert_eq!(fix.reader.last_compact_hide, None);
        assert_eq!(fix.reader.cards.open_token(), Some(3));
        assert_eq!(fix.reader.last_card_hide, None);
    }

    /// The pending check timer never reads the source while gloss's own key
    /// window sits on it: no hide, no field clear, no native read.
    #[test]
    fn check_timer_skips_the_source_under_the_own_key() {
        let mut fix = Fixture::open_compact_session();
        fix.reader.test_own_key = Some(true);
        fix.reader.check_locally();
        assert!(fix.reader.compact_open);
        assert_eq!(fix.reader.field.as_ref().map(|field| field.token), Some(7));
        assert_eq!(fix.reader.last_compact_hide, None);
        assert_eq!(lock(&MODEL).generation(), fix.generation);
    }

    #[test]
    fn a_local_check_due_under_our_key_resumes_for_the_same_text() {
        let mut fix = Fixture::open_compact_session();
        let field = fix.reader.field.clone().expect("the source is retained");
        let start = Instant::now();
        with_watcher(|watcher| {
            *watcher = Watcher::default();
            watcher.focus(Some((field.value.clone(), field.token)), start);
        });
        fix.reader.test_own_key = Some(true);
        run_timers(&mut fix, &field, start, Duration::from_millis(300));
        assert!(fix.reader.test_local_requests.is_empty(), "the source isn't read under the gloss window");
        fix.reader.test_own_key = Some(false);
        run_timers(&mut fix, &field, start + Duration::from_millis(300), Duration::from_secs(1));
        assert_eq!(fix.reader.test_local_requests.len(), 1, "the same text is checked without another edit");
    }

    #[test]
    fn a_screen_lock_keeps_only_the_local_dismissal_keys() {
        let mut fix = Fixture::open_compact_session();
        let raw = fix.reader.field.as_ref().expect("source field").value.clone();
        let suggestion = fix.reader.suggestions[0].clone();
        assert!(fix.reader.dismiss_card(0));
        assert!(fix.reader.dismissals.is_dismissed(&raw, &suggestion));
        fix.reader.security_transition(true);
        assert!(fix.reader.field.is_none());
        assert!(fix.reader.suggestions.is_empty());
        assert_ne!(lock(&MODEL).generation(), fix.generation);
        assert!(fix.reader.dismissals.keep(&raw, vec![suggestion]).is_empty());
    }

    /// The warmup contract on the production probe path: a saved A for
    /// an Electron app survives a fresh unreadable (text-role) read, and the
    /// real series end — repeated production `finish_second_probe` reads —
    /// keeps A through every bounded retry. A text-role C would lower a
    /// stored A without the floor, so this test is red on the baseline.
    #[test]
    fn warmup_series_keeps_saved_level_a_to_the_final_read() {
        let mut fix = Fixture::open_compact_session();
        fix.reader.front.as_mut().unwrap().identity.electron = true;
        fix.reader.test_own_key = Some(true);
        let unreadable_c = Focus::Unreadable { frame: None, text_role: true };
        fix.reader.maybe_probe(&unreadable_c, Duration::from_millis(1), true);
        assert_eq!(lock(&LEVELS).get(&fix.key), Some(Level::A));
        {
            let pending = fix.reader.second_probe.as_ref().expect("electron warmup retries");
            assert_eq!(pending.attempt, 0);
            assert!(pending.at <= Instant::now() + Duration::from_secs(30));
            assert_eq!(pending.first, Verdict::Level(Level::A));
            assert_eq!(probe::combine(pending.first, Verdict::Level(Level::C)), Verdict::Level(Level::A),);
        }
        // The honest end of the series: scripted C, Nothing and C reads
        // through the real finish path until the bounded retries stop.
        fix.reader.test_focus_queue.extend([
            Focus::Unreadable { frame: None, text_role: true },
            Focus::Nothing,
            Focus::Unreadable { frame: None, text_role: true },
        ]);
        for _ in 0..5 {
            if fix.reader.second_probe.is_none() {
                break;
            }
            fix.reader.finish_second_probe();
            assert_eq!(lock(&LEVELS).get(&fix.key), Some(Level::A), "every series read keeps A");
        }
        assert!(fix.reader.second_probe.is_none(), "the series ends bounded");
        assert_eq!(lock(&LEVELS).get(&fix.key), Some(Level::A));
        // The compact opened from the badge survived the whole series.
        assert!(fix.reader.compact_open);
    }

    /// An empty rich editor holds one line break. It must not switch the lines
    /// of the whole app off, and it keeps its calm badge while the app is new.
    #[test]
    fn an_empty_rich_editor_does_not_decide_for_the_app() {
        let mut fix = Fixture::open_compact_session();
        fix.reader.front.as_mut().unwrap().identity.electron = true;
        let new_app = AppKey { bundle: "com.example.chat".into(), version: "1".into() };
        fix.reader.front.as_mut().unwrap().key = new_app.clone();
        let mut field = fix.reader.field.clone().expect("a field");
        field.value = "\n".into();
        field.selection = Some((0, 0));
        field.editable = true;
        field.frame = Some((900.0, 1000.0, 654.0, 21.0));
        fix.reader.maybe_probe(&Focus::Field(field.clone()), Duration::from_millis(1), false);
        assert_eq!(lock(&LEVELS).get(&new_app), None, "nothing was measured");
        assert!(fix.reader.second_probe.is_none(), "the next letter brings the next read");
        fix.reader.field = Some(field);
        assert!(fix.reader.quiet_badge_should_show());
    }

    /// One field without positions is not the last word on its app.
    #[test]
    fn an_app_without_lines_is_asked_again_after_a_while() {
        let mut fix = Fixture::open_compact_session();
        lock(&LEVELS).record(fix.key.clone(), Level::B);
        let focus = Focus::Field(fix.reader.field.clone().expect("a field"));
        let just_now = Instant::now();
        fix.reader.probed_at = Some(just_now);
        fix.reader.maybe_probe(&focus, Duration::from_millis(1), false);
        assert_eq!(fix.reader.probed_at, Some(just_now), "not at every letter");
        let long_ago = just_now.checked_sub(probe::NO_LINES_RECHECK);
        fix.reader.probed_at = long_ago;
        fix.reader.maybe_probe(&focus, Duration::from_millis(1), false);
        assert_ne!(fix.reader.probed_at, long_ago);
    }

    fn sentence_frame() -> Rect {
        Rect { x: 10.0, y: 10.0, width: 400.0, height: 40.0 }
    }

    /// A sentence highlight drawn by the preview path is the same layer as
    /// the underlines: a lock takes it down, the flag is set on the way up.
    #[test]
    fn preview_highlight_is_taken_down_by_a_lock() {
        let mut fix = Fixture::session(false);
        fix.reader.test_sentence_frame = Some(sentence_frame());
        fix.reader.preview_sentence(0);
        assert!(fix.reader.overlay_shown);
        fix.reader.security_transition(true);
        assert!(!fix.reader.overlay_shown);
        assert_eq!(fix.reader.overlay_log, ["show", "hide"]);
    }

    /// A suggestion interaction keeps its field and visible marks.
    #[test]
    fn own_front_keeps_the_preview_layer_and_the_key_session() {
        let mut fix = Fixture::session(false);
        fix.reader.test_sentence_frame = Some(sentence_frame());
        fix.reader.preview_sentence(0);
        fix.reader.test_own_key = Some(true);
        *fix.stub.front.lock().unwrap() = Some(999);
        fix.reader.refresh();
        assert!(fix.reader.overlay_shown);
        assert_eq!(fix.reader.overlay_log, ["show"]);
        assert_eq!(fix.reader.field.as_ref().map(|field| field.token), Some(7));
        assert_eq!(fix.reader.last_card_hide, None);
        assert_eq!(lock(&MODEL).generation(), fix.generation, "no cache change on own front");
    }

    /// Gloss in front without the key window does not keep the field or card.
    #[test]
    fn own_front_without_the_key_clears_the_field_and_its_card() {
        let mut fix = Fixture::session(false);
        fix.reader.test_own_key = Some(false);
        *fix.stub.front.lock().unwrap() = Some(999);
        fix.reader.refresh();
        assert!(fix.reader.field.is_none());
        assert_eq!(fix.reader.last_card_hide, Some("focus-lost"));
    }

    /// A stale own key never keeps another app's field: the other app's
    /// front clears the drawn state before its own focus is read.
    #[test]
    fn other_app_in_front_never_keeps_the_field_on_a_stale_key() {
        let mut fix = Fixture::session(false);
        fix.reader.test_own_key = Some(true);
        *fix.stub.front.lock().unwrap() = Some(300);
        fix.reader.test_focus_queue.push_back(Focus::Nothing);
        fix.reader.refresh();
        assert!(fix.reader.field.is_none());
        assert_eq!(fix.reader.last_card_hide, Some("other-app"));
        assert!(fix.reader.test_focus_queue.is_empty(), "the other app's focus was read once");
    }

    /// With no frontmost app there is no field to draw over. Ordinary focus
    /// loss leaves completed checks in session memory.
    #[test]
    fn no_front_app_clears_the_drawn_state_whatever_the_key() {
        let mut fix = Fixture::session(false);
        fix.reader.test_own_key = Some(true);
        *fix.stub.front.lock().unwrap() = None;
        fix.reader.refresh();
        assert!(fix.reader.field.is_none());
        assert_eq!(fix.reader.last_card_hide, Some("focus-lost"));
        assert_eq!(lock(&MODEL).generation(), fix.generation);
    }

    /// Replays the live-log shape: the observer reports destruction of another
    /// element and then FocusChanged for the retained field on every focus.
    /// The foreign destroy is ignored (`same_element=false`), and the same
    /// retained field read back through the real `handle` keeps the compact,
    /// badge, underlines and field without a single hide.
    #[test]
    fn replayed_foreign_destroy_and_same_field_focus_keep_the_session() {
        let mut fix = Fixture::open_compact_session();
        fix.reader.test_own_key = Some(false);
        fix.checked_watcher();
        fix.reader.lines.focused();
        fix.reader.lines.counted(true);
        fix.reader.lines.drawn(1, Instant::now());
        fix.reader.overlay_shown = true;
        fix.reader.overlay_log.push("show");
        let same = fix.reader.field.clone().expect("the session has a field");
        assert!(lock(&BADGE_FRAME).is_some());
        for _ in 0..3 {
            fix.reader.verdict.reset();
            fix.reader.handle(Event::Notice(100, Notice::ElementDestroyed, Some(NoticeElement::TestField(8))));
            assert_eq!(
                fix.reader.field.as_ref().map(|field| field.token),
                Some(7),
                "a destroy of another element never drops the retained field"
            );
            assert!(fix.reader.compact_open && compact_is_open());
            assert!(fix.reader.overlay_shown);
            assert!(lock(&BADGE_FRAME).is_some());
            assert_eq!(fix.reader.last_compact_hide, None);
            assert_eq!(fix.reader.last_card_hide, None);

            fix.reader.test_focus_queue.push_back(Focus::Field(same.clone()));
            fix.reader.verdict.reset();
            fix.reader.handle(Event::Notice(100, Notice::FocusChanged, Some(NoticeElement::TestField(7))));
            assert_eq!(
                fix.reader.field.as_ref().map(|field| field.token),
                Some(7),
                "the same retained field survives its own focus notice"
            );
            assert!(fix.reader.compact_open && compact_is_open());
            assert!(fix.reader.overlay_shown, "no underline hide on the same field");
            assert!(lock(&BADGE_FRAME).is_some(), "the badge frame stays");
            assert_eq!(fix.reader.suggestions.len(), 1, "the underlines stay");
            assert_eq!(fix.reader.overlay_log, ["show"], "no overlay hide was logged");
            assert_eq!(fix.reader.last_compact_hide, None);
            assert_eq!(fix.reader.last_card_hide, None);
            assert!(fix.reader.test_focus_queue.is_empty(), "the scripted read was consumed");
        }
    }

    /// With a verified source window, the app's own WindowMoved and
    /// WindowResized notices describe no geometry change for the retained
    /// field: under gloss's key window nothing drawn is taken down.
    #[test]
    fn valid_source_window_move_and_resize_keep_the_session() {
        let mut fix = Fixture::open_compact_session();
        fix.reader.test_own_key = Some(true);
        fix.reader.test_source_window_valid = Some(true);
        fix.reader.overlay_shown = true;
        fix.reader.overlay_log.push("show");
        assert!(lock(&BADGE_FRAME).is_some());
        for notice in [Notice::WindowMoved, Notice::WindowResized] {
            fix.reader.verdict.reset();
            fix.reader.handle(Event::Notice(100, notice, None));
            assert_eq!(fix.reader.field.as_ref().map(|field| field.token), Some(7), "the field stays on {notice:?}");
            assert!(fix.reader.compact_open && compact_is_open());
            assert!(fix.reader.overlay_shown, "no underline hide on a valid source");
            assert_eq!(fix.reader.overlay_log, ["show"]);
            assert!(lock(&BADGE_FRAME).is_some());
            assert_eq!(fix.reader.suggestions.len(), 1, "the underlines stay");
            assert_eq!(fix.reader.last_compact_hide, None);
            assert_eq!(fix.reader.last_card_hide, None);
        }
    }

    /// A real AX destroy of the retained field (the `NoticeElement` identity
    /// matching field 7) takes the drawn state down and writes one exact
    /// `overlay-clear` line: the production source code, the AX trigger and
    /// the same-element verdict, never any text.
    #[test]
    fn retained_field_destroy_logs_source_closed_with_same_element() {
        const NAME: &str =
            "auto_check::runtime::reader_key_window_tests::retained_field_destroy_logs_source_closed_with_same_element";
        if !enter_log_capture(NAME) {
            return;
        }
        let mut fix = Fixture::open_compact_session();
        fix.reader.test_own_key = Some(true);
        fix.reader.overlay_shown = true;
        fix.reader.overlay_log.push("show");
        assert!(lock(&BADGE_FRAME).is_some());
        log_capture::clear();
        fix.reader.verdict.reset();
        fix.reader.handle(Event::Notice(100, Notice::ElementDestroyed, Some(NoticeElement::TestField(7))));
        let lines = log_capture::matching("[gloss] overlay-clear");
        assert_eq!(
            lines,
            vec![
                "[gloss] overlay-clear reason=source-closed trigger=AXUIElementDestroyed same_element=true".to_owned()
            ],
            "one exact source-closed line from the real logger: {lines:?}"
        );
        assert!(
            lines.iter().all(|line| !line.contains("She go to school.")),
            "the clear line carries no field text: {lines:?}"
        );
        assert!(fix.reader.field.is_none());
        assert!(!fix.reader.compact_open);
        assert!(lock(&BADGE_FRAME).is_none());
    }

    #[test]
    fn ax_value_change_hands_the_current_text_to_the_shared_checker_once() {
        let mut fix = Fixture::session(false);
        fix.checked_watcher();
        let mut edited = fix.reader.field.clone().unwrap();
        edited.value = "She go to school. They has a book.".into();
        fix.reader.test_focus_queue.extend([Focus::Field(edited.clone()), Focus::Field(edited.clone())]);
        fix.reader.handle(Event::Notice(100, Notice::ValueChanged, Some(NoticeElement::TestField(edited.token))));
        let due = with_watcher(|watcher| watcher.due_at().unwrap());
        assert_eq!(due - fix.reader.check_started, super::super::DEBOUNCE);
        assert!(due - fix.reader.check_started <= Duration::from_millis(300));
        fix.reader.run_due(due - Duration::from_millis(1));
        assert!(fix.reader.test_local_requests.is_empty());
        fix.reader.run_due(due);
        assert_eq!(fix.reader.test_local_requests.len(), 1);
        assert_eq!(fix.reader.test_local_requests[0].text, edited.value);
        assert_eq!(fix.reader.test_local_requests[0].origin, CheckOrigin::Typing);
        assert_eq!(fix.reader.check_trigger, "AXValueChanged");
        fix.reader.run_due(due);
        assert_eq!(fix.reader.test_local_requests.len(), 1);
    }

    /// Q3: a read-only field is never handed to the local checker, so it
    /// can never reach the model either; the same text editable is checked
    /// exactly once. Numbers only: the field text here is filler.
    #[test]
    fn readonly_6281_char_field_makes_no_local_or_model_request_editable_makes_one() {
        let text: String = std::iter::repeat_n('a', 6279).chain(" a".chars()).collect();
        assert_eq!(text.chars().count(), 6281);

        let mut fix = Fixture::session(false);
        let mut field = fix.reader.field.clone().unwrap();
        field.value = text.clone();
        field.token = 42;
        field.editable = false;
        fix.reader.test_focus_queue.push_back(Focus::Field(field.clone()));
        fix.reader.verdict.reset();
        fix.reader.handle(Event::Notice(100, Notice::FocusChanged, Some(NoticeElement::TestField(42))));
        assert_eq!(fix.reader.field.as_ref().map(|f| f.token), Some(42), "the reader still takes the field");
        fix.reader.run_due(Instant::now() + Duration::from_secs(60));
        assert!(fix.reader.test_local_requests.is_empty(), "read-only text makes no local request");
        assert_eq!(lock(&MODEL).due_at(), None, "read-only text arms no model pause");
        assert_eq!(fix.reader.check_origin, CheckOrigin::Focus);
        drop(fix);

        let mut fix = Fixture::session(false);
        let mut field = fix.reader.field.clone().unwrap();
        field.value = text;
        field.token = 42;
        field.editable = true;
        fix.reader.test_focus_queue.extend([Focus::Field(field.clone()), Focus::Field(field)]);
        fix.reader.verdict.reset();
        fix.reader.handle(Event::Notice(100, Notice::FocusChanged, Some(NoticeElement::TestField(42))));
        let due = with_watcher(|watcher| watcher.due_at().expect("editable text arms the debounce"));
        fix.reader.run_due(due);
        assert_eq!(fix.reader.test_local_requests.len(), 1);
        assert_eq!(fix.reader.test_local_requests[0].origin, CheckOrigin::Focus);
        fix.reader.run_due(due + Duration::from_secs(1));
        assert_eq!(fix.reader.test_local_requests.len(), 1, "no second local request without a change");
    }

    #[test]
    fn a_check_timer_adopts_a_newer_ax_snapshot_and_rearms_the_handoff() {
        let mut fix = Fixture::session(false);
        fix.checked_watcher();
        let mut intermediate = fix.reader.field.clone().unwrap();
        intermediate.value = "She go to school. Y".into();
        let mut newest = intermediate.clone();
        newest.value = "She go to school. You is next.".into();
        fix.reader.test_focus_queue.extend([
            Focus::Field(intermediate.clone()),
            Focus::Field(newest.clone()),
            Focus::Field(newest.clone()),
        ]);
        fix.reader.handle(Event::Notice(100, Notice::ValueChanged, Some(NoticeElement::TestField(intermediate.token))));
        let due = with_watcher(|watcher| watcher.due_at().unwrap());
        fix.reader.run_due(due);
        assert!(fix.reader.test_local_requests.is_empty());
        assert_eq!(fix.reader.field.as_ref().unwrap().value, newest.value);
        assert!(!watched_text_is(intermediate.token, &intermediate.value));
        let rearmed = with_watcher(|watcher| watcher.due_at().unwrap());
        fix.reader.run_due(rearmed);
        assert_eq!(fix.reader.test_local_requests.len(), 1);
        assert_eq!(fix.reader.test_local_requests[0].text, newest.value);
    }

    #[test]
    fn ax_edit_keeps_unaffected_marks_until_the_replacement_projection() {
        let mut fix = Fixture::session(false);
        fix.checked_watcher();
        let old = fix.reader.field.clone().unwrap();
        let suggestion = fix.reader.suggestions[0].clone();
        let rows = serde_json::from_value(serde_json::json!([{
            "id": suggestion.id, "tab": "checks", "group": false,
            "memberIds": [suggestion.id], "sentenceStart": 0,
            "suggestion": {"original": "go", "replacement": "went"}
        }]))
        .unwrap();
        let _ = fix.reader.lines.focused();
        fix.reader.test_measurement =
            Some((sentence_frame(), vec![overlay::Line { rect: sentence_frame(), tone: Tone::Error }]));
        fix.reader.project_check(
            old.token,
            fix.generation,
            1,
            &old.value,
            vec![suggestion.clone()],
            vec![suggestion.clone()],
            CheckProjection::new(rows, Vec::new(), false, &[suggestion]),
        );
        assert_eq!(fix.reader.test_badge_fixes, Some(1));
        fix.reader.overlay_log.clear();
        let mut extended = old.clone();
        extended.value.push_str(" Another sentence.");
        fix.reader.test_focus_queue.push_back(Focus::Field(extended.clone()));
        fix.reader.handle(Event::Notice(100, Notice::ValueChanged, Some(NoticeElement::TestField(old.token))));
        assert_eq!(fix.reader.marks.len(), 1);
        assert_eq!(fix.reader.test_badge_fixes, Some(1));
        assert!(fix.reader.overlay_shown && !fix.reader.overlay_log.contains(&"hide"));

        extended.value = extended.value.replace("go to", "goes to");
        fix.reader.test_focus_queue.push_back(Focus::Field(extended));
        fix.reader.handle(Event::Notice(100, Notice::ValueChanged, Some(NoticeElement::TestField(old.token))));
        assert!(fix.reader.marks.is_empty());
        assert_eq!(fix.reader.test_badge_fixes, Some(0), "the badge stays, without the count");
        assert!(!fix.reader.overlay_shown);
    }

    /// A real ValueChanged whose read returns the same field with new text is
    /// still an edit: the real `handle` path hides the drawn underlines.
    #[test]
    fn changed_value_in_the_same_field_hides_the_drawn_lines() {
        let mut fix = Fixture::open_compact_session();
        fix.reader.test_own_key = Some(false);
        fix.reader.overlay_shown = true;
        fix.reader.overlay_log.push("show");
        fix.reader.lines.focused();
        fix.reader.lines.counted(true);
        fix.reader.lines.drawn(3, Instant::now());
        let mut changed = fix.reader.field.clone().expect("the session has a field");
        changed.value.push_str(" Edited.");
        fix.reader.test_focus_queue.push_back(Focus::Field(changed));
        fix.reader.verdict.reset();
        fix.reader.handle(Event::Notice(100, Notice::ValueChanged, None));
        assert_eq!(
            fix.reader.field.as_ref().map(|field| field.value.as_str()),
            Some("She go to school. Edited."),
            "the changed text is taken from the real read"
        );
        assert!(!fix.reader.lines.shown(), "an edit hides the stale underlines");
        assert!(!fix.reader.overlay_shown, "the drawn overlay is taken down");
        assert_eq!(fix.reader.overlay_log, ["show", "hide"]);
        assert!(fix.reader.test_focus_queue.is_empty());
        assert!(!fix.reader.compact_open, "a real edit closes the suggestions");
        assert_eq!(fix.reader.last_compact_hide, Some(CompactHideReason::SourceEdited));
    }

    /// The real scroll event still takes drawn underlines down while the
    /// field keeps its marks; only the lines' own state is touched.
    #[test]
    fn real_scroll_hides_the_drawn_lines() {
        let mut fix = Fixture::open_compact_session();
        fix.reader.test_own_key = Some(true);
        fix.reader.overlay_shown = true;
        fix.reader.overlay_log.push("show");
        fix.reader.lines.focused();
        fix.reader.lines.counted(true);
        fix.reader.lines.drawn(3, Instant::now());
        assert!(fix.reader.lines.wants_scroll(), "the drawn marks want the scroll rule");
        fix.reader.handle(Event::Scrolled);
        assert!(!fix.reader.lines.shown(), "a real scroll hides the stale underlines");
        assert!(!fix.reader.overlay_shown, "the drawn overlay is taken down");
        assert_eq!(fix.reader.overlay_log, ["show", "hide"]);
        assert_eq!(fix.reader.field.as_ref().map(|field| field.token), Some(7), "the field stays");
    }

    /// Under gloss's own key window a destroyed source clears the geometry,
    /// card and compact window, while delayed value notices keep the session.
    #[test]
    fn destroyed_source_under_the_own_key_clears_geometry_and_keeps_delayed_values() {
        let mut fix = Fixture::open_compact_session();
        fix.reader.test_own_key = Some(true);
        fix.reader.test_sentence_frame = Some(sentence_frame());
        fix.reader.preview_sentence(0);
        fix.reader.handle(Event::Notice(100, Notice::ValueChanged, None));
        assert!(fix.reader.compact_open && fix.reader.field.is_some(), "a delayed value notice keeps the key session");
        assert!(fix.reader.overlay_shown);
        fix.reader.handle(Event::Notice(100, Notice::ElementDestroyed, Some(NoticeElement::TestField(7))));
        assert!(!fix.reader.compact_open);
        assert_eq!(fix.reader.last_compact_hide, Some(CompactHideReason::SourceClosed));
        assert!(fix.reader.field.is_none() && !fix.reader.overlay_shown);
        assert_eq!(fix.reader.overlay_log.last(), Some(&"hide"));
        assert!(lock(&BADGE_FRAME).is_none());
    }

    /// A moved source clears the drawn state even without the key, then the
    /// source is read once at its new place.
    #[test]
    fn moved_source_clears_the_drawn_state_and_reads_the_field_again() {
        let mut fix = Fixture::open_compact_session();
        fix.reader.test_own_key = Some(false);
        fix.reader.test_sentence_frame = Some(sentence_frame());
        fix.reader.preview_sentence(0);
        fix.reader.test_source_window_valid = Some(false);
        fix.reader.test_focus_queue.push_back(Focus::Nothing);
        fix.reader.handle(Event::Notice(100, Notice::WindowMoved, None));
        assert_eq!(fix.reader.last_compact_hide, Some(CompactHideReason::SourceMoved));
        assert!(fix.reader.field.is_none() && !fix.reader.overlay_shown);
        assert!(fix.reader.test_focus_queue.is_empty(), "one read of the source after the move");
    }

    /// Hiding has no observer notification: the recheck timer finds a hidden
    /// source and clears everything drawn for the field, under the own key too.
    #[test]
    fn hidden_source_is_found_by_the_timer_and_clears_the_drawn_state() {
        let mut fix = Fixture::open_compact_session();
        fix.reader.test_own_key = Some(true);
        let t0 = Instant::now();
        fix.reader.run_due(t0);
        assert_eq!(fix.reader.source_watch_at, Some(t0 + SOURCE_RECHECK), "armed while the card is drawn");
        fix.reader.test_source_window_valid = Some(false);
        fix.reader.run_due(t0 + SOURCE_RECHECK);
        assert!(fix.reader.field.is_none());
        assert!(!fix.reader.compact_open);
        assert_eq!(fix.reader.last_compact_hide, Some(CompactHideReason::SourceChanged));
        assert!(fix.reader.source_watch_at.is_none());
    }

    /// A valid source keeps the drawn state and re-arms the recheck.
    #[test]
    fn valid_source_keeps_the_drawn_state_and_rearms_the_recheck() {
        let mut fix = Fixture::open_compact_session();
        fix.reader.test_own_key = Some(true);
        let t0 = Instant::now();
        fix.reader.run_due(t0);
        fix.reader.run_due(t0 + SOURCE_RECHECK);
        assert!(fix.reader.compact_open && fix.reader.field.is_some());
        assert_eq!(fix.reader.source_watch_at, Some(t0 + SOURCE_RECHECK * 2));
    }

    /// Without a captured source window nothing is verified: the measurement
    /// draws no underlines and asks no geometry.
    #[test]
    fn unverified_source_draws_no_underlines() {
        let mut fix = Fixture::session(false);
        fix.reader.test_source_window_valid = None;
        let _ = fix.reader.lines.focused();
        fix.reader.measure();
        assert!(!fix.reader.overlay_shown);
        assert!(fix.reader.overlay_log.is_empty(), "no draw without a verified source");
    }

    /// Gloss in front keeps the key session only while the source window is
    /// valid; a gone source clears the card with the plain focus-loss reason.
    #[test]
    fn own_front_drops_the_key_session_when_the_source_is_gone() {
        let mut fix = Fixture::session(false);
        fix.reader.test_own_key = Some(true);
        fix.reader.test_source_window_valid = Some(false);
        *fix.stub.front.lock().unwrap() = Some(999);
        fix.reader.refresh();
        assert!(fix.reader.field.is_none());
        assert_eq!(fix.reader.last_card_hide, Some("focus-lost"));
    }

    /// A grey badge without a field keeps the front app as its owner and
    /// clears with the drawn state when another app comes to the front.
    #[test]
    fn grey_badge_without_a_field_clears_when_the_app_changes() {
        let mut fix = Fixture::session(false);
        fix.reader.clear_current_field(CompactHideReason::FocusLost);
        fix.reader.show_unavailable(Some(sentence_frame()));
        assert!(lock(&BADGE_FRAME).is_some(), "the grey badge is drawn");
        assert_eq!(fix.reader.field_pid, Some(100));
        fix.reader.test_own_key = Some(false);
        *fix.stub.front.lock().unwrap() = Some(300);
        fix.reader.test_focus_queue.push_back(Focus::Nothing);
        fix.reader.refresh();
        assert!(lock(&BADGE_FRAME).is_none());
        assert_eq!(fix.reader.test_badge_fixes, None, "the badge is hidden explicitly");
    }

    /// A missed activation leaves the drawn field behind a foreign front; the
    /// recheck finds the other app and clears it, though the source is valid.
    #[test]
    fn timer_clears_a_field_left_behind_by_a_missed_activation() {
        let mut fix = Fixture::open_compact_session();
        fix.reader.test_own_key = Some(false);
        let t0 = Instant::now();
        fix.reader.run_due(t0);
        *fix.stub.front.lock().unwrap() = Some(300);
        fix.reader.run_due(t0 + SOURCE_RECHECK);
        assert!(fix.reader.field.is_none());
        assert!(!fix.reader.compact_open);
        assert_eq!(fix.reader.last_compact_hide, Some(CompactHideReason::OtherApp));
        assert!(fix.reader.source_watch_at.is_none());
    }

    /// A gone source clears on the very next missing-focus read; the recheck
    /// timer is not needed for it.
    #[test]
    fn gone_source_clears_on_the_missing_focus_read_at_once() {
        let mut fix = Fixture::session(false);
        fix.reader.test_own_key = Some(true);
        fix.reader.test_source_window_valid = Some(false);
        fix.nothing();
        assert!(fix.reader.field.is_none());
        assert_eq!(fix.reader.last_card_hide, Some("focus-lost"));
        assert!(fix.reader.source_watch_at.is_none());
    }

    /// The red number is for mistakes only; a clearer sentence and a word to
    /// learn leave the badge calm, with a dot.
    #[test]
    fn the_badge_counts_mistakes_apart_from_advice() {
        let mut fix = two_sentence_session();
        assert_eq!(fix.reader.badge_counts(2), serde_json::json!({ "fixes": 2, "hints": 0 }));
        fix.reader.suggestions[1].source = "ai".into();
        fix.reader.suggestions[1].category = SuggestionCategory::Style;
        assert_eq!(fix.reader.badge_counts(2), serde_json::json!({ "fixes": 1, "hints": 1 }));
        fix.reader.suggestions[0].origin = Some("learning".into());
        assert_eq!(fix.reader.badge_counts(2), serde_json::json!({ "fixes": 0, "hints": 2 }));
        assert_eq!([0, 1].map(|index| tone_of(&fix.reader.suggestions[index])), [Tone::Word, Tone::Style]);
    }

    /// A field whose source window cannot be verified shows no badge.
    #[test]
    fn unverified_source_shows_no_field_badge() {
        let mut fix = Fixture::session(false);
        fix.reader.test_source_window_valid = None;
        fix.reader.set_badge(Some(2), "test");
        assert_eq!(fix.reader.test_badge_fixes, None);
        assert!(lock(&BADGE_FRAME).is_none());
    }

    /// A click into another window can be read before that window reports its
    /// final state. The refused badge comes back by the reader's own timer,
    /// without waiting for a keystroke or another click.
    #[test]
    fn a_badge_refused_right_after_a_click_comes_back_by_itself() {
        let mut fix = Fixture::session(false);
        fix.reader.test_source_window_valid = Some(false);
        fix.reader.set_badge(Some(2), "test");
        assert_eq!(fix.reader.test_badge_fixes, None);
        let retry = fix.reader.source_retry.expect("a recheck is armed");
        assert_eq!(fix.reader.next_deadline().map(|at| at <= retry.at), Some(true));

        fix.reader.test_source_window_valid = Some(true);
        let field = fix.reader.field.clone().expect("the field stays");
        fix.reader.test_focus_queue.push_back(Focus::Field(field));
        fix.reader.run_due(retry.at);
        assert_eq!(fix.reader.test_badge_fixes, Some(2));
        assert!(fix.reader.source_retry.is_none());
    }

    /// Another field of the same app, as a click gives it the focus.
    fn clicked_field(fix: &Fixture) -> TextField {
        TextField { token: 42, ..fix.reader.field.clone().expect("a field") }
    }

    /// One timer turn of the reader loop: every turn asks for a fresh verdict.
    fn loop_turn(fix: &mut Fixture, now: Instant) {
        fix.reader.verdict.reset();
        fix.reader.run_due(now);
    }

    /// From the read of the clicked field to the answer of its check, all by
    /// timers and events of the reader.
    fn check_clicked_field(fix: &mut Fixture, field: &TextField) {
        assert_eq!(fix.reader.field.as_ref().map(|field| field.token), Some(field.token));
        // A look far ahead on the test clock can be past the typing pause.
        if fix.reader.test_local_requests.is_empty() {
            let due = with_watcher(|watcher| watcher.due_at()).expect("the check is armed");
            fix.reader.test_focus_queue.push_back(Focus::Field(field.clone()));
            loop_turn(fix, due);
        }
        assert_eq!(fix.reader.test_local_requests.len(), 1, "the clicked field is checked");
        let (suggestions, projection) = published_fixture();
        fix.reader.handle(Event::CheckProjection {
            token: field.token,
            generation: fix.generation,
            sequence: 1,
            text: crate::text::normalize(&field.value),
            local_suggestions: Vec::new(),
            suggestions,
            projection: Box::new(projection),
        });
    }

    /// Moves the focus to `field` and runs the reader's own timers for `span`.
    /// Returns when the badge first showed, counted from the notice.
    fn enter_field(fix: &mut Fixture, field: &TextField, span: Duration) -> Option<Duration> {
        let start = Instant::now();
        fix.reader.test_focus_queue.push_back(Focus::Field(field.clone()));
        fix.reader.handle(Event::Notice(100, Notice::FocusChanged, None));
        run_timers(fix, field, start, span)
    }

    fn run_timers(fix: &mut Fixture, field: &TextField, start: Instant, span: Duration) -> Option<Duration> {
        let mut shown = fix.reader.test_badge_fixes.map(|_| Duration::ZERO);
        let mut clock = start;
        while let Some(at) = fix.reader.next_deadline().filter(|at| *at <= start + span) {
            // Timers that read the focus find the same field.
            fix.reader.test_focus_queue.clear();
            fix.reader.test_focus_queue.extend([Focus::Field(field.clone()), Focus::Field(field.clone())]);
            clock = clock.max(at) + Duration::from_micros(1);
            loop_turn(fix, clock);
            if shown.is_none() && fix.reader.test_badge_fixes.is_some() {
                shown = Some(clock - start);
            }
        }
        fix.reader.test_focus_queue.clear();
        shown
    }

    fn answer_check(fix: &mut Fixture, field: &TextField, sequence: u64, found: bool, pending: bool) {
        let (suggestions, mut projection) =
            if found { published_fixture() } else { (Vec::new(), CheckProjection::default()) };
        projection.pending = pending;
        fix.reader.handle(Event::CheckProjection {
            token: field.token,
            generation: fix.generation,
            sequence,
            text: crate::text::normalize(&field.value),
            local_suggestions: Vec::new(),
            suggestions,
            projection: Box::new(projection),
        });
    }

    fn badge(fix: &Fixture) -> (Option<usize>, bool) {
        (fix.reader.test_badge_fixes, fix.reader.test_badge_fixes.is_some() && fix.reader.test_badge_checking)
    }

    #[test]
    fn the_window_hears_that_ai_still_works_and_what_was_left_alone() {
        let mut fix = Fixture::session(false);
        let field = clicked_field(&fix);
        enter_field(&mut fix, &field, Duration::from_millis(300));
        let window = |fix: &Fixture| -> serde_json::Value {
            serde_json::from_str(&fix.reader.compact_model(None, None)).expect("the window model is JSON")
        };
        // Findings are there, the whole answer of AI is not.
        answer_check(&mut fix, &field, 1, true, true);
        assert!(!window(&fix)["items"].as_array().expect("rows").is_empty());
        assert_eq!(window(&fix)["checking"], true);
        assert!(badge(&fix).1, "the badge spins as well");
        answer_check(&mut fix, &field, 2, true, false);
        assert_eq!(window(&fix)["checking"], false);
        assert_eq!(window(&fix)["notChecked"], serde_json::Value::Null);
        fix.reader.projection.as_mut().expect("published").not_checked = Some("Left alone.".into());
        assert_eq!(window(&fix)["notChecked"], "Left alone.");
    }

    #[test]
    fn the_badge_spins_at_once_and_the_count_takes_the_same_place() {
        let mut fix = Fixture::session(false);
        let field = clicked_field(&fix);
        let shown = enter_field(&mut fix, &field, Duration::from_millis(300)).expect("shown before any result");
        assert!(shown <= Duration::from_millis(300), "{shown:?}");
        assert_eq!(badge(&fix), (Some(0), true));
        let place = *lock(&BADGE_FRAME);
        assert!(place.is_some());
        answer_check(&mut fix, &field, 1, true, false);
        assert_eq!(badge(&fix), (Some(4), false));
        assert_eq!(*lock(&BADGE_FRAME), place, "the count does not move the badge");
    }

    #[test]
    fn a_text_without_mistakes_ends_with_the_calm_badge() {
        let mut fix = Fixture::session(false);
        let field = clicked_field(&fix);
        enter_field(&mut fix, &field, Duration::from_millis(300));
        answer_check(&mut fix, &field, 1, false, false);
        assert_eq!(badge(&fix), (Some(0), false));
        // It does not blink while the person goes on typing.
        let mut longer = field.clone();
        longer.value.push_str(" Then she came home.");
        fix.reader.test_focus_queue.push_back(Focus::Field(longer.clone()));
        fix.reader.handle(Event::Notice(100, Notice::ValueChanged, None));
        assert_eq!(badge(&fix), (Some(0), false));
        run_timers(&mut fix, &longer, Instant::now(), Duration::from_millis(300));
        assert_eq!(badge(&fix), (Some(0), true), "the new text is being checked");
        answer_check(&mut fix, &longer, 2, false, false);
        assert_eq!(badge(&fix), (Some(0), false));
    }

    #[test]
    fn the_badge_spins_with_its_count_until_the_model_answers() {
        let mut fix = Fixture::session(false);
        let field = clicked_field(&fix);
        enter_field(&mut fix, &field, Duration::from_millis(300));
        answer_check(&mut fix, &field, 1, true, true);
        assert_eq!(badge(&fix), (Some(4), true));
        answer_check(&mut fix, &field, 2, true, false);
        assert_eq!(badge(&fix), (Some(4), false));
        // The same without a count: calm only after the model answered.
        answer_check(&mut fix, &field, 3, false, true);
        assert_eq!(badge(&fix), (Some(0), true));
        answer_check(&mut fix, &field, 4, false, false);
        assert_eq!(badge(&fix), (Some(0), false));
    }

    #[test]
    fn an_empty_field_shows_the_calm_badge_and_unread_text_shows_none() {
        let mut fix = Fixture::session(false);
        let empty = TextField { value: String::new(), ..clicked_field(&fix) };
        enter_field(&mut fix, &empty, Duration::from_millis(300));
        assert_eq!(badge(&fix), (Some(0), false));

        drop(fix);

        // An app that never gave gloss its text: empty may mean unread.
        let mut fix = Fixture::session(false);
        lock(&LEVELS).record(fix.key.clone(), Level::C);
        let level = fix.reader.level();
        enter_field(&mut fix, &empty, Duration::from_millis(300));
        assert_eq!(badge(&fix).0, None, "{level:?}");
    }

    #[test]
    fn no_badge_where_gloss_does_not_check() {
        let mut fix = Fixture::session(false);
        let span = Duration::from_millis(600);
        let read_only = TextField { editable: false, ..clicked_field(&fix) };
        assert_eq!(enter_field(&mut fix, &read_only, span), None, "text that is only read");
        let long = TextField { value: "a ".repeat(MAX_CHARS), token: 43, ..clicked_field(&fix) };
        assert_eq!(enter_field(&mut fix, &long, span), None, "a text that is not checked");

        // The field is left before its badge is due: nothing flashes.
        let field = TextField { token: 44, ..clicked_field(&fix) };
        fix.reader.test_focus_queue.push_back(Focus::Field(field.clone()));
        fix.reader.handle(Event::Notice(100, Notice::FocusChanged, None));
        assert!(fix.reader.field.is_some());
        fix.reader.clear_current_field(CompactHideReason::OtherApp);
        assert_eq!(run_timers(&mut fix, &field, Instant::now(), Duration::ZERO), None);
        assert_eq!(badge(&fix).0, None);

        drop(fix);

        for secure in [true, false] {
            let mut fix = Fixture::session(false);
            let field = clicked_field(&fix);
            fix.reader.test_focus_queue.push_back(Focus::Field(field.clone()));
            fix.reader.handle(Event::Notice(100, Notice::FocusChanged, None));
            if secure {
                fix.stub.secure_input.store(true, Ordering::SeqCst);
            } else {
                lock(&fix.state.settings).disabled_programs.push("Dia".into());
            }
            loop_turn(&mut fix, Instant::now() + span);
            assert_eq!(badge(&fix).0, None, "secure {secure}");
            assert!(fix.reader.field.is_none());
        }
    }

    #[test]
    fn the_last_paused_attempt_says_that_the_check_did_not_finish() {
        let _fix = Fixture::session(false);
        crate::problem::clear();
        assert_eq!(paused_answer(5, false)["retryAtMs"], 5);
        assert!(crate::problem::json().is_null());
        assert_eq!(paused_answer(6, true)["status"], "deferred");
        assert_eq!(crate::problem::json()["kind"], "check_failed");
        crate::problem::clear();
    }

    #[test]
    fn a_check_that_never_answers_stops_the_ring_and_says_so() {
        // Nobody confirms the request.
        let mut fix = Fixture::session(false);
        let field = clicked_field(&fix);
        enter_field(&mut fix, &field, Duration::from_millis(300));
        for _ in 0..LOCAL_ACK_LIMIT {
            assert_eq!(badge(&fix), (Some(0), true));
            let at = fix.reader.local_ack.expect("a confirmation is awaited").at;
            loop_turn(&mut fix, at);
        }
        assert!(crate::problem::active());
        assert_eq!(badge(&fix), (Some(0), false));
        // The page is back and checks: the ring runs again, without the dot.
        let received = LocalCheckReport::Received { token: field.token, failing: false };
        local_check_reported(received);
        fix.reader.handle(Event::LocalCheckReported(received));
        assert_eq!(badge(&fix), (Some(0), true));
        // Confirmed, but no answer comes.
        let limit = fix.reader.local_wait.expect("the ring has an end");
        assert!(fix.reader.next_deadline().is_some_and(|at| at <= limit));
        loop_turn(&mut fix, limit);
        assert!(crate::problem::active());
        assert_eq!(badge(&fix), (Some(0), false));
        // A late answer counts and ends the problem.
        answer_check(&mut fix, &field, 1, true, false);
        assert!(!crate::problem::active());
        assert_eq!(badge(&fix), (Some(4), false));
        // The model's answer never comes either.
        answer_check(&mut fix, &field, 2, true, true);
        assert_eq!(badge(&fix), (Some(4), true));
        let limit = fix.reader.model_wait.expect("the ring has an end");
        loop_turn(&mut fix, limit);
        assert_eq!(badge(&fix), (Some(4), false));
        assert!(crate::problem::active());
        let _ = crate::problem::set_local_failed(false);
    }

    /// The live check of the installed app reads this line.
    #[test]
    fn one_line_tells_when_the_ring_and_the_result_came() {
        const NAME: &str =
            "auto_check::runtime::reader_key_window_tests::one_line_tells_when_the_ring_and_the_result_came";
        if !enter_log_capture(NAME) {
            return;
        }
        let mut fix = Fixture::session(false);
        let field = clicked_field(&fix);
        log_capture::clear();
        enter_field(&mut fix, &field, Duration::from_millis(300));
        answer_check(&mut fix, &field, 1, true, true);
        answer_check(&mut fix, &field, 2, true, false);
        let lines = log_capture::matching("[gloss] badge-timing");
        assert_eq!(lines.len(), 1, "{lines:?}");
        let parts: Vec<_> = lines[0].split_whitespace().skip(2).collect();
        let names: Vec<_> = parts.iter().map(|part| part.split('=').next().unwrap()).collect();
        assert_eq!(names, ["read_ms", "ring_ms", "result_ms", "result", "fixes", "chars"]);
        assert!(parts[1].trim_start_matches("ring_ms=").parse::<u64>().is_ok(), "{}", lines[0]);
        assert_eq!(parts[3..], ["result=ready", "fixes=4", "chars=17"]);
    }

    /// The whole way of a click into another field: focus notice, read, check,
    /// answer, a refused badge, then the badge without any further event.
    #[test]
    fn a_click_into_another_field_ends_with_its_badge_shown() {
        let mut fix = Fixture::session(false);
        let field = clicked_field(&fix);
        fix.reader.test_source_window_valid = Some(false);
        fix.reader.test_focus_queue.push_back(Focus::Field(field.clone()));
        fix.reader.handle(Event::Notice(100, Notice::FocusChanged, Some(NoticeElement::TestField(42))));
        check_clicked_field(&mut fix, &field);
        assert_eq!(fix.reader.test_badge_fixes, None, "the window is not verified yet");

        // First gloss itself is in front, then the app again with a window
        // that needs one more look.
        for front in [999, 100] {
            *fix.stub.front.lock().unwrap() = Some(front);
            if front == 100 {
                fix.reader.test_focus_queue.push_back(Focus::Field(field.clone()));
            }
            let at = fix.reader.source_retry.expect("another look is armed").at;
            loop_turn(&mut fix, at);
            assert_eq!(fix.reader.field.as_ref().map(|field| field.token), Some(42), "front {front}");
            assert_eq!(fix.reader.test_badge_fixes, None);
        }
        fix.reader.test_source_window_valid = Some(true);
        fix.reader.test_focus_queue.push_back(Focus::Field(field.clone()));
        let at = fix.reader.source_retry.expect("another look is armed").at;
        loop_turn(&mut fix, at);
        assert_eq!(fix.reader.test_badge_fixes, Some(4));
        assert!(fix.reader.source_retry.is_none() && fix.reader.focus_retry.is_none());
    }

    /// For a moment no app is in front. The field goes, the timer looks for it
    /// again and never spins on a look that is already due.
    #[test]
    fn a_moment_without_a_front_app_still_ends_with_the_badge() {
        let mut fix = Fixture::session(false);
        let field = clicked_field(&fix);
        *fix.stub.front.lock().unwrap() = None;
        fix.reader.handle(Event::Notice(100, Notice::FocusChanged, None));
        assert!(fix.reader.field.is_none());
        let first = fix.reader.focus_retry.expect("the focus is read again").at;
        loop_turn(&mut fix, first);
        let second = fix.reader.focus_retry.expect("and once more").at;
        assert!(second > first);
        *fix.stub.front.lock().unwrap() = Some(100);
        fix.reader.test_focus_queue.extend([Focus::Field(field.clone()), Focus::Field(field.clone())]);
        loop_turn(&mut fix, second);
        check_clicked_field(&mut fix, &field);
        assert_eq!(fix.reader.test_badge_fixes, Some(4));
    }

    /// A lock screen ends the looks: only the privacy recheck may resume.
    #[test]
    fn a_denied_surface_ends_the_focus_looks() {
        let mut fix = Fixture::session(false);
        fix.nothing();
        let at = fix.reader.focus_retry.expect("a look is armed").at;
        fix.stub.allowed.store(false, Ordering::SeqCst);
        loop_turn(&mut fix, at);
        assert!(fix.reader.focus_retry.is_none());
    }

    /// The app says that nothing has focus right after the click and sends no
    /// second notice when the field is ready.
    #[test]
    fn a_click_that_first_reads_as_no_focus_still_ends_with_the_badge() {
        let mut fix = Fixture::session(false);
        let field = clicked_field(&fix);
        fix.reader.test_focus_queue.push_back(Focus::Nothing);
        fix.reader.handle(Event::Notice(100, Notice::FocusChanged, None));
        assert!(fix.reader.field.is_none());
        let first = fix.reader.focus_retry.expect("the focus is read again").at;
        assert_eq!(fix.reader.next_deadline().map(|at| at <= first), Some(true));
        fix.reader.test_focus_queue.push_back(Focus::Nothing);
        loop_turn(&mut fix, first);
        let second = fix.reader.focus_retry.expect("and once more").at;
        fix.reader.test_focus_queue.extend([Focus::Field(field.clone()), Focus::Field(field.clone())]);
        loop_turn(&mut fix, second);
        assert!(fix.reader.focus_retry.is_none());
        check_clicked_field(&mut fix, &field);
        assert_eq!(fix.reader.test_badge_fixes, Some(4));
    }

    #[test]
    fn a_focus_that_stays_empty_is_read_three_more_times_at_most() {
        let mut fix = Fixture::session(false);
        fix.nothing();
        for _ in FOCUS_RETRY_DELAYS {
            let at = fix.reader.focus_retry.expect("a look is armed").at;
            fix.reader.test_focus_queue.push_back(Focus::Nothing);
            loop_turn(&mut fix, at);
        }
        assert!(fix.reader.focus_retry.is_none());
        assert!(fix.reader.test_focus_queue.is_empty());
    }

    /// Another app came to the front: its own events decide, not this timer.
    #[test]
    fn a_focus_retry_never_reads_another_app() {
        let mut fix = Fixture::session(false);
        fix.nothing();
        let at = fix.reader.focus_retry.expect("a look is armed").at;
        *fix.stub.front.lock().unwrap() = Some(300);
        loop_turn(&mut fix, at);
        assert!(fix.reader.focus_retry.is_none());
        assert!(fix.reader.field.is_none());
    }

    /// Nobody confirms the check request: the settings page is still loading,
    /// or it stopped. The request goes out again, then the person sees it.
    #[test]
    fn a_check_request_that_nobody_confirms_is_sent_again_and_then_shown() {
        let mut fix = Fixture::session(false);
        let field = clicked_field(&fix);
        fix.reader.test_focus_queue.push_back(Focus::Field(field.clone()));
        fix.reader.handle(Event::Notice(100, Notice::FocusChanged, None));
        let due = with_watcher(|watcher| watcher.due_at()).expect("the check is armed");
        fix.reader.test_focus_queue.push_back(Focus::Field(field.clone()));
        loop_turn(&mut fix, due);
        assert_eq!(fix.reader.test_local_requests.len(), 1);
        for missed in 1..=3 {
            assert_eq!(crate::problem::active(), missed > LOCAL_ACK_LIMIT, "before miss {missed}");
            let at = fix.reader.local_ack.expect("a confirmation is awaited").at;
            assert!(fix.reader.next_deadline().is_some_and(|next| next <= at));
            loop_turn(&mut fix, at);
            assert_eq!(fix.reader.test_local_requests.len(), 1 + missed, "sent again");
        }
        assert_eq!(crate::problem::json()["kind"], "local_failed");
        assert_eq!(fix.reader.test_badge_fixes, Some(0), "the badge stands for the problem");

        // The page is back: it confirms, and the problem is over.
        local_check_reported(LocalCheckReport::Received { token: 42, failing: false });
        fix.reader.handle(Event::LocalCheckReported(LocalCheckReport::Received { token: 42, failing: false }));
        assert!(fix.reader.local_ack.is_none());
        assert!(!crate::problem::active());
        assert_eq!(badge(&fix), (Some(0), true), "it is being checked now");
    }

    #[test]
    fn a_check_that_failed_shows_the_problem_instead_of_a_text_without_mistakes() {
        let mut fix = Fixture::session(false);
        fix.checked_watcher();
        fix.reader.suggestions.clear();
        let failed = LocalCheckReport::Failed { reason: LocalCheckFault::Load };
        local_check_reported(failed);
        fix.reader.handle(Event::LocalCheckReported(failed));
        assert_eq!(fix.reader.test_badge_fixes, Some(0));
        let field = fix.reader.field.clone().expect("a field");
        let text = crate::text::normalize(&field.value);
        let empty = CheckProjection::default();
        fix.reader.project_check(field.token, fix.generation, 1, &text, Vec::new(), Vec::new(), empty);
        assert_eq!(fix.reader.test_badge_fixes, Some(0), "an empty list does not hide the problem");
        local_check_reported(LocalCheckReport::Working);
        fix.reader.handle(Event::LocalCheckReported(LocalCheckReport::Working));
        assert!(!crate::problem::active());
        assert_eq!(badge(&fix), (Some(0), false), "the calm badge, without the problem");
    }

    /// The exact objects `report_local_check` sends.
    #[test]
    fn the_reports_of_the_settings_page_are_read() {
        let read = |json: &str| serde_json::from_str::<LocalCheckReport>(json).ok();
        assert_eq!(
            read(r#"{"state":"received","token":7,"failing":true}"#),
            Some(LocalCheckReport::Received { token: 7, failing: true })
        );
        assert_eq!(
            read(r#"{"state":"retrying","attempt":1,"reason":"load"}"#),
            Some(LocalCheckReport::Retrying { attempt: 1, reason: LocalCheckFault::Load })
        );
        assert_eq!(
            read(r#"{"state":"failed","reason":"timeout"}"#),
            Some(LocalCheckReport::Failed { reason: LocalCheckFault::Timeout })
        );
        assert_eq!(read(r#"{"state":"working"}"#), Some(LocalCheckReport::Working));
        assert_eq!(read(r#"{"state":"failed","reason":"any other text"}"#), None);
    }

    /// One line says why the reader is silent, and it repeats for no attempt.
    #[test]
    fn the_log_names_the_app_that_is_waited_for_once() {
        const NAME: &str =
            "auto_check::runtime::reader_key_window_tests::the_log_names_the_app_that_is_waited_for_once";
        if !enter_log_capture(NAME) {
            return;
        }
        let mut fix = Fixture::session(false);
        opened_app(&mut fix);
        log_capture::clear();
        fix.reader.test_observe_answers.extend([false, false]);
        fix.reader.test_focus_queue.extend((0..3).map(|_| Focus::Nothing));
        fix.reader.handle(Event::Activated);
        for _ in 0..2 {
            let at = fix.reader.observe_retry.expect("an attempt is armed").at;
            loop_turn(&mut fix, at);
        }
        assert_eq!(
            log_capture::matching("[gloss] as-you-type: "),
            [
                "[gloss] as-you-type: waiting for pid 500 program=\"TextEdit\", it does not accept an observer yet",
                "[gloss] as-you-type: observing pid 500 program=\"TextEdit\"",
            ]
        );
    }

    /// A freshly opened app in front: nothing retained, nothing observed.
    fn opened_app(fix: &mut Fixture) -> TextField {
        let mut field = clicked_field(fix);
        field.dom_backed = false;
        fix.reader.cards = CardView::default();
        fix.reader.forget_app(CompactHideReason::OtherApp);
        fix.reader.test_observed_pid = None;
        fix.generation = lock(&MODEL).generation();
        fix.stub.names.lock().unwrap().insert(500, "TextEdit".into());
        *fix.stub.front.lock().unwrap() = Some(500);
        field
    }

    /// The app opens with mistakes already in its text and refuses the first
    /// observers. Nobody clicks or switches apps.
    #[test]
    fn an_app_that_is_not_ready_yet_gets_its_badge_without_a_click() {
        let mut fix = Fixture::session(false);
        let field = opened_app(&mut fix);
        fix.reader.test_observe_answers.extend([false, false]);
        fix.reader.test_focus_queue.extend([Focus::Nothing, Focus::Nothing]);
        fix.reader.handle(Event::Activated);
        assert_eq!(fix.reader.observed_pid(), None);
        assert!(fix.reader.field.is_none());
        let first = fix.reader.observe_retry.expect("another attempt is armed").at;
        assert_eq!(fix.reader.next_deadline().map(|at| at <= first), Some(true));
        loop_turn(&mut fix, first);
        assert_eq!(fix.reader.observed_pid(), None);
        let second = fix.reader.observe_retry.expect("and one more").at;
        assert_eq!(second - first, OBSERVE_RETRY_DELAYS[1]);
        fix.reader.test_focus_queue.extend([Focus::Field(field.clone()), Focus::Field(field.clone())]);
        loop_turn(&mut fix, second);
        assert_eq!(fix.reader.observed_pid(), Some(500));
        assert!(fix.reader.observe_retry.is_none(), "an observed app is not asked again");
        check_clicked_field(&mut fix, &field);
        assert_eq!(fix.reader.test_badge_fixes, Some(4));
    }

    #[test]
    fn an_app_that_stays_closed_to_observers_is_asked_at_a_steady_pace() {
        let mut fix = Fixture::session(false);
        opened_app(&mut fix);
        fix.reader.test_observe_answers.extend([false; 8]);
        fix.reader.test_focus_queue.extend((0..8).map(|_| Focus::Nothing));
        fix.reader.handle(Event::Activated);
        let mut at = fix.reader.observe_retry.expect("an attempt is armed").at;
        let mut pauses = Vec::new();
        for _ in 0..6 {
            loop_turn(&mut fix, at);
            let next = fix.reader.observe_retry.expect("the app is still in front").at;
            pauses.push(next - at);
            at = next;
        }
        assert_eq!(pauses[..3], OBSERVE_RETRY_DELAYS[1..]);
        assert_eq!(pauses[3..], [OBSERVE_RETRY_STEADY; 3]);
    }

    #[test]
    fn observing_attempts_end_when_the_app_leaves_the_front_or_is_denied() {
        for denied in [false, true] {
            let mut fix = Fixture::session(false);
            opened_app(&mut fix);
            fix.reader.test_observe_answers.push_back(false);
            fix.reader.test_focus_queue.push_back(Focus::Nothing);
            fix.reader.handle(Event::Activated);
            let at = fix.reader.observe_retry.expect("an attempt is armed").at;
            if denied {
                fix.stub.allowed.store(false, Ordering::SeqCst);
            } else {
                *fix.stub.front.lock().unwrap() = Some(300);
            }
            loop_turn(&mut fix, at);
            assert!(fix.reader.observe_retry.is_none(), "denied {denied}");
            assert_eq!(fix.reader.observed_pid(), None);
        }
    }

    /// No front app at the moment of an attempt: the due attempt moves on
    /// instead of waking the loop again at once.
    #[test]
    fn an_observing_attempt_without_a_front_app_does_not_spin() {
        let mut fix = Fixture::session(false);
        opened_app(&mut fix);
        fix.reader.test_observe_answers.push_back(false);
        fix.reader.test_focus_queue.push_back(Focus::Nothing);
        fix.reader.handle(Event::Activated);
        let at = fix.reader.observe_retry.expect("an attempt is armed").at;
        *fix.stub.front.lock().unwrap() = None;
        loop_turn(&mut fix, at);
        assert!(fix.reader.next_deadline().is_some_and(|next| next > at));
    }

    /// gloss starts (login items, a restart) before macOS names an app in
    /// front, and the activation that follows is missed.
    #[test]
    fn a_start_without_a_front_app_still_finds_the_app_that_appears() {
        let mut fix = Fixture::session(false);
        let field = opened_app(&mut fix);
        *fix.stub.front.lock().unwrap() = None;
        fix.reader.handle(Event::Activated);
        let at = fix.reader.next_deadline().expect("the reader looks again by itself");
        *fix.stub.front.lock().unwrap() = Some(500);
        fix.reader.test_focus_queue.extend([Focus::Field(field.clone()), Focus::Field(field.clone())]);
        loop_turn(&mut fix, at);
        check_clicked_field(&mut fix, &field);
        assert_eq!(fix.reader.test_badge_fixes, Some(4));
    }

    /// The observer is in, but the text field got the focus just before it and
    /// no notice follows.
    #[test]
    fn an_empty_first_read_of_an_observed_app_is_read_again() {
        let mut fix = Fixture::session(false);
        let field = opened_app(&mut fix);
        fix.reader.test_focus_queue.push_back(Focus::Nothing);
        fix.reader.handle(Event::Activated);
        assert_eq!(fix.reader.observed_pid(), Some(500));
        let at = fix.reader.focus_retry.expect("the focus is read again").at;
        fix.reader.test_focus_queue.extend([Focus::Field(field.clone()), Focus::Field(field.clone())]);
        loop_turn(&mut fix, at);
        check_clicked_field(&mut fix, &field);
        assert_eq!(fix.reader.test_badge_fixes, Some(4));
    }

    #[test]
    fn a_window_that_stays_unverified_is_not_polled_forever() {
        let mut fix = Fixture::session(false);
        fix.reader.test_source_window_valid = Some(false);
        for _ in 0..SOURCE_RETRY_DELAYS.len() {
            fix.reader.set_badge(Some(2), "test");
            // A count that comes meanwhile takes the armed look, not a new one.
            let armed = fix.reader.source_retry.expect("another look is armed").at;
            fix.reader.set_badge(Some(3), "test");
            let retry = fix.reader.source_retry.take().expect("the same look");
            assert_eq!((retry.at, retry.fixes), (armed, 3));
        }
        fix.reader.set_badge(Some(2), "test");
        assert!(fix.reader.source_retry.is_none());
    }

    #[test]
    fn a_caret_move_or_typing_at_the_end_is_not_a_scroll() {
        assert!(!caret_scrolled(Some(Some((0, 40))), Some((0, 40)), 40), "a click");
        assert!(!caret_scrolled(Some(Some((0, 40))), Some((0, 41)), 40), "a typed letter");
        assert!(caret_scrolled(Some(Some((0, 40))), Some((12, 40)), 90), "a scroll");
        assert!(caret_scrolled(Some(Some((0, 40))), Some((0, 52)), 90), "more text came into view");
        assert!(caret_scrolled(None, Some((0, 40)), 40), "nothing was measured yet");
    }

    /// A real badge click reaches the reader as: synchronous local mousedown
    /// on the badge window (captured before dispatch), then the activation
    /// from gloss coming forward, and only later the async `badge_click`
    /// command as `SeeMore`. The badge window is `focusable: false` (the
    /// panel takes focus instead), so it never holds the key: the mousedown
    /// interaction flag is the only signal, never focus. The `Activated` must keep the verified field,
    /// badge and underlines; the late `SeeMore` then opens the compact. Red
    /// on the baseline: `Activated` clears the field with `focus-lost`, so
    /// `open_compact` finds no field and stays shut.
    #[test]
    fn badge_click_activated_before_see_more_keeps_the_field_and_opens() {
        // Bare badge session: no open card or hover, only the drawn badge
        // and underlines for the verified source field.
        let mut fix = Fixture::session(false);
        for effect in fix.reader.cards.closed() {
            let _ = effect;
        }
        fix.reader.overlay_shown = true;
        fix.reader.overlay_log.push("show");
        // Gloss came forward on the badge press: the stub front reports the
        // own app, and the own key is never set for the badge press (the
        // badge window is `focusable: false`). The synchronous press flag is the identity
        // of the interaction: a local mousedown whose event window is the
        // badge native window (compared by window number on the main
        // thread, never by focus and never by the field frame, which is
        // not the badge). Production captures it in the local monitor
        // before dispatch; the flag below stands in for that capture.
        *fix.stub.front.lock().unwrap() = Some(999);
        fix.reader.test_own_key = Some(false);
        fix.reader.test_badge_pressed = Some(true);
        fix.reader.handle(Event::Activated);
        assert_eq!(
            fix.reader.field.as_ref().map(|field| field.token),
            Some(7),
            "the badge-press activation keeps the verified field"
        );
        assert!(lock(&BADGE_FRAME).is_some(), "the badge stays while the press is pending");
        assert!(fix.reader.overlay_shown, "underlines stay while the compact will open");
        assert!(fix.reader.overlay_log == ["show"], "no takedown on the badge-press activation");
        // The async badge_click command arrives late and opens the compact.
        fix.reader.test_placement = Some(CompactPlacement {
            badge: (10.0, 10.0, 64.0, 40.0),
            caret: (10.0, 60.0, 400.0, 15.0),
            screen: (0.0, 0.0, 1440.0, 900.0),
        });
        fix.reader.card_intent(CardIntent::SeeMore);
        assert!(fix.reader.compact_open, "the late SeeMore opens the compact");
        assert!(fix.reader.overlay_shown, "underlines stay while the compact is open");
        assert!(lock(&BADGE_FRAME).is_some(), "the badge stays while the compact is open");
    }

    /// The logged failure order: the native badge press is still pending, the
    /// front is still the source app with no key window (the badge never
    /// takes focus), and the source posts FocusChanged which reads back an
    /// empty focus (our own click on the badge). The frame, field and
    /// underlines must survive so the late SeeMore opens the compact over
    /// the badge. The native notice was already queued when the async
    /// `badge_click` dispatch logged, so the test queues notice-before-command
    /// on a local channel and drives both through the real event loop
    /// `handle`. Red on the baseline: the Nothing read clears the frame and
    /// `open_compact` refuses with `no-field-frame`.
    #[test]
    fn badge_press_source_focus_nothing_keeps_frame_and_opens_compact() {
        let mut fix = Fixture::session(false);
        for effect in fix.reader.cards.closed() {
            let _ = effect;
        }
        fix.reader.overlay_shown = true;
        fix.reader.overlay_log.push("show");
        // The front never left the source: the badge and underlines belong
        // to it, and no gloss window holds the key.
        *fix.stub.front.lock().unwrap() = Some(100);
        fix.reader.test_own_key = Some(false);
        // The synchronous native press is still pending; the async command
        // (the SeeMore below) has not arrived yet.
        fix.reader.badge_press_at = Some(Instant::now());
        // Our own click on the badge reads back as an empty source focus.
        fix.reader.test_focus_queue.push_back(Focus::Nothing);
        let (sender, receiver) = std::sync::mpsc::channel();
        sender.send(Event::Notice(100, Notice::FocusChanged, None)).expect("queue the native notice");
        sender.send(Event::CardIntent(CardIntent::SeeMore)).expect("queue the late command");
        fix.reader.handle(receiver.recv().expect("first queued event"));
        assert_eq!(
            fix.reader.field.as_ref().map(|field| field.token),
            Some(7),
            "the pending badge press keeps the source field on its own click"
        );
        assert!(lock(&BADGE_FRAME).is_some(), "the badge frame survives the badge-press focus loss");
        assert!(fix.reader.overlay_shown, "underlines stay while the compact will open");
        assert!(fix.reader.overlay_log == ["show"], "no takedown on the badge-press focus loss");
        // The async command arrives late and opens the compact over the badge.
        fix.reader.test_placement = Some(CompactPlacement {
            badge: (10.0, 10.0, 64.0, 40.0),
            caret: (10.0, 60.0, 400.0, 15.0),
            screen: (0.0, 0.0, 1440.0, 900.0),
        });
        fix.reader.handle(receiver.recv().expect("late queued command"));
        assert!(fix.reader.compact_open, "the late SeeMore opens the compact");
        assert_eq!(fix.reader.compact_source_token, Some(7));
        assert!(lock(&BADGE_FRAME).is_some(), "the badge stays while the compact is open");
    }

    /// A real move to another app clears even with a pending badge press:
    /// the press only ever preserves the source session, never a switch.
    #[test]
    fn other_app_refresh_clears_despite_a_pending_badge_press() {
        let mut fix = Fixture::session(false);
        for effect in fix.reader.cards.closed() {
            let _ = effect;
        }
        fix.reader.overlay_shown = true;
        fix.reader.overlay_log.push("show");
        fix.reader.badge_press_at = Some(Instant::now());
        *fix.stub.front.lock().unwrap() = Some(300);
        fix.reader.test_focus_queue.push_back(Focus::Nothing);
        fix.reader.refresh();
        assert!(fix.reader.field.is_none(), "a real app switch drops the field");
        assert!(lock(&BADGE_FRAME).is_none(), "a pending press never leaves a badge in another app");
        assert!(!fix.reader.overlay_shown, "a real app switch takes the underlines down");
        assert!(fix.reader.badge_press_at.is_none(), "the switch consumes the pending press");
    }

    /// Replays the recorded long drag, confirmed source click and transient
    /// empty focus. The saved field, count and underlines survive that return
    /// without a text edit, while a known unreadable focus and another app
    /// remain clearing boundaries.
    #[test]
    fn completed_drag_return_keeps_badge_count_and_underlines() {
        const FIXTURE: &str = include_str!("../../../../tests/fixtures/desktop-badge-focus/replay-events.json");
        let replay: serde_json::Value = serde_json::from_str(FIXTURE).expect("focus replay fixture parses");
        let drag = &replay["dragReturn"];
        let _source_pid = drag["sourcePid"].as_i64().expect("source pid") as i32;
        let field_token = drag["fieldToken"].as_u64().expect("field token");
        let badge_count = drag["badgeCount"].as_u64().expect("badge count") as usize;
        let start = Instant::now();
        let mut fix = Fixture::session(false);
        for effect in fix.reader.cards.closed() {
            let _ = effect;
        }
        fix.reader.test_own_key = Some(false);
        fix.reader.test_badge_fixes = Some(badge_count);
        fix.reader.overlay_shown = true;
        fix.reader.overlay_log.push("show");
        fix.reader.lines.focused();
        fix.reader.lines.counted(true);
        fix.reader.lines.drawn(3, start);
        fix.reader.badge_press_at = Some(start);

        for event in drag["events"].as_array().expect("drag events") {
            let event_at = start + Duration::from_millis(event["atMs"].as_u64().expect("event time"));
            match event["type"].as_str().expect("event type") {
                "badgeDragStarted" => badge_drag_changed(true),
                "badgeDragEnded" => badge_drag_changed(false),
                "sourcePressed" => {
                    let origin = event["originPid"].as_i64().expect("press origin") as i32;
                    fix.reader.source_pressed(Some(origin), event_at);
                }
                "focusNothing" => fix.reader.take_missing_focus("Dia", None),
                other => panic!("unknown drag replay event: {other}"),
            }
        }

        assert_eq!(fix.reader.field.as_ref().map(|field| field.token), Some(field_token));
        assert_eq!(fix.reader.test_badge_fixes, Some(badge_count));
        assert!(lock(&BADGE_FRAME).is_some(), "the badge stays on the same field");
        assert!(fix.reader.lines.has_marks() && fix.reader.lines.shown(), "the underlines remain visible");
        assert!(fix.reader.overlay_shown, "the overlay is not taken down during return");
        assert_eq!(fix.reader.overlay_log, ["show"], "the return does not blink the overlay");

        // A known unreadable target is not the transient Nothing read.
        fix.reader.take_missing_focus("Dia", Some((None, true)));
        assert!(fix.reader.field.is_none(), "a known unreadable target clears the field");
        assert!(lock(&BADGE_FRAME).is_none(), "a known unreadable target clears the badge");
        assert!(!fix.reader.lines.has_marks() && !fix.reader.lines.shown());
    }

    /// A click return after the compact has opened closes the suggestions but
    /// keeps same-field underlines until a real app switch clears the session.
    #[test]
    fn badge_click_return_keeps_underlines_until_a_real_switch() {
        const FIXTURE: &str = include_str!("../../../../tests/fixtures/desktop-badge-focus/replay-events.json");
        let replay: serde_json::Value = serde_json::from_str(FIXTURE).expect("focus replay fixture parses");
        let click = &replay["badgeClickReturn"];
        let source_pid = click["sourcePid"].as_i64().expect("source pid") as i32;
        let other_pid = click["otherPid"].as_i64().expect("other pid") as i32;
        let badge_count = click["badgeCount"].as_u64().expect("badge count") as usize;
        let mut fix = Fixture::open_compact_session();
        fix.reader.test_own_key = Some(false);
        fix.reader.test_badge_fixes = Some(badge_count);
        fix.reader.overlay_shown = true;
        fix.reader.overlay_log.push("show");
        fix.reader.lines.focused();
        fix.reader.lines.counted(true);
        fix.reader.lines.drawn(click["linesDrawn"].as_u64().expect("line count") as usize, Instant::now());

        // The caret click is confirmed in the same source app. It closes the
        // compact; its following empty focus is the transient return read.
        fix.reader.source_pressed(Some(source_pid), Instant::now());
        assert!(!fix.reader.compact_open, "returning to the text closes suggestions");
        fix.reader.take_missing_focus("Dia", None);
        assert!(fix.reader.lines.has_marks() && fix.reader.lines.shown(), "closing suggestions keeps underlines");
        assert!(fix.reader.overlay_shown, "the visible overlay survives the return");
        assert_eq!(fix.reader.overlay_log, ["show"], "no overlay hide was logged");
        assert_eq!(fix.reader.test_badge_fixes, Some(badge_count));
        assert!(lock(&BADGE_FRAME).is_some());

        // Returning to a readable caret can remeasure immediately, while a
        // real field change still hides the old marks.
        assert_eq!(fix.reader.lines.back(), vec![LineAction::Measure]);
        assert_eq!(fix.reader.lines.focused(), vec![LineAction::Hide]);
        assert!(!fix.reader.lines.has_marks() && !fix.reader.lines.shown());

        *fix.stub.front.lock().unwrap() = Some(other_pid);
        fix.reader.take_missing_focus("Other", None);
        assert!(fix.reader.field.is_none(), "another app clears the retained field");
        assert!(lock(&BADGE_FRAME).is_none(), "another app clears the badge");
        assert!(fix.reader.test_badge_fixes.is_none(), "another app clears the badge count");
        assert!(!fix.reader.overlay_shown, "another app hides the overlay");
    }

    /// Returns from the suggestions through the production events, in the
    /// order the source's own activation may come first: the activation
    /// closes the compact and reads the same, unchanged field; the confirmed
    /// press then arrives; the transient empty read keeps the field and the
    /// underlines, and logs no hide.
    #[test]
    fn same_field_read_after_activation_keeps_the_badge_return() {
        let mut fix = Fixture::open_compact_session();
        fix.checked_watcher();
        fix.reader.test_own_key = Some(false);
        fix.reader.overlay_shown = true;
        fix.reader.overlay_log.push("show");
        fix.reader.lines.focused();
        fix.reader.lines.counted(true);
        fix.reader.lines.drawn(3, Instant::now());
        let same = fix.reader.field.clone().expect("the field is retained");
        fix.reader.test_focus_queue.push_back(Focus::Field(same));
        fix.reader.handle(Event::Activated);
        assert!(!fix.reader.compact_open, "the source's activation closes the suggestions");
        fix.reader.source_pressed(Some(100), Instant::now());
        fix.reader.take_missing_focus("Dia", None);
        assert!(fix.reader.field.as_ref().is_some_and(|field| field.token == 7), "the same field is kept");
        assert!(fix.reader.lines.has_marks() && fix.reader.lines.shown(), "the underlines stay");
        assert_eq!(fix.reader.overlay_log, ["show"], "no hide for an unchanged text");
    }

    /// The other order: the confirmed press is handled first, then the
    /// source's activation reads the same field, then the empty read.
    #[test]
    fn same_field_read_after_the_press_keeps_the_badge_return() {
        let mut fix = Fixture::open_compact_session();
        fix.checked_watcher();
        fix.reader.test_own_key = Some(false);
        fix.reader.overlay_shown = true;
        fix.reader.overlay_log.push("show");
        fix.reader.lines.focused();
        fix.reader.lines.counted(true);
        fix.reader.lines.drawn(3, Instant::now());
        fix.reader.source_pressed(Some(100), Instant::now());
        assert!(!fix.reader.compact_open);
        fix.reader.handle(Event::Notice(100, Notice::AppDeactivated, None));
        let same = fix.reader.field.clone().expect("the field is retained");
        fix.reader.test_focus_queue.push_back(Focus::Field(same));
        fix.reader.handle(Event::Activated);
        fix.reader.take_missing_focus("Dia", None);
        assert!(fix.reader.field.is_some(), "the same unchanged field survives the empty read");
        assert!(fix.reader.lines.has_marks() && fix.reader.lines.shown());
        assert_eq!(fix.reader.overlay_log, ["show"], "no hide for an unchanged text");
    }

    #[test]
    fn an_empty_focus_after_return_expiry_clears_without_another_notice() {
        let mut fix = Fixture::open_compact_session();
        fix.reader.test_own_key = Some(false);
        fix.reader.overlay_shown = true;
        fix.reader.lines.focused();
        fix.reader.lines.counted(true);
        fix.reader.lines.drawn(2, Instant::now());
        fix.reader.source_pressed(Some(100), Instant::now());
        fix.reader.take_missing_focus("Dia", None);
        assert!(fix.reader.lines.shown());
        let recheck = fix.reader.badge_return_recheck_at.expect("an empty return needs a recheck");
        fix.reader.test_focus_queue.push_back(Focus::Nothing);
        fix.reader.verdict.reset();
        fix.reader.run_due(recheck);
        assert!(fix.reader.field.is_none());
        assert!(!fix.reader.overlay_shown);
    }

    /// A changed text ends the return. The first read after the source press
    /// has no watcher record yet, so the retained field's text is the one the
    /// edit is compared with; the edit then hides the marks and the empty read
    /// that follows clears the field.
    #[test]
    fn changed_text_on_return_ends_the_badge_return() {
        let mut fix = Fixture::open_compact_session();
        fix.reader.test_own_key = Some(false);
        fix.reader.source_pressed(Some(100), Instant::now());
        assert!(badge_focus_return_until().is_some(), "the press arms the return");
        let mut changed = fix.reader.field.clone().expect("the field is retained");
        changed.value.push_str(" Edited.");
        fix.reader.take_focus(Focus::Field(changed), "Dia");
        assert!(badge_focus_return_until().is_none(), "the changed text ends the return");
        fix.reader.take_missing_focus("Dia", None);
        assert!(fix.reader.field.is_none(), "the empty read after the edit clears");
    }

    /// A refused native draw is not counted as shown, and a stale or foreign
    /// refusal changes nothing. The first refusal schedules one short retry
    /// through the timer (no typing needed); the measured frame is forgotten.
    #[test]
    fn a_refused_draw_is_not_counted_as_shown_and_stale_reports_change_nothing() {
        let mut fix = Fixture::open_compact_session();
        fix.reader.show_overlay(sentence_frame(), Vec::new(), Vec::new());
        let revision = fix.reader.overlay_revision;
        fix.reader.lines.focused();
        fix.reader.lines.counted(true);
        fix.reader.lines.drawn(2, Instant::now());
        fix.reader.handle(Event::OverlayDrawn { token: 7, revision: revision - 1, shown: false });
        fix.reader.handle(Event::OverlayDrawn { token: 99, revision, shown: false });
        assert!(fix.reader.overlay_shown && fix.reader.lines.shown(), "stale or foreign refusals are ignored");
        let before = Instant::now();
        fix.reader.handle(Event::OverlayDrawn { token: 7, revision, shown: false });
        let after = Instant::now();
        assert!(!fix.reader.overlay_shown && !fix.reader.lines.shown());
        assert!(fix.reader.frame_key.is_none(), "the measured frame is forgotten");
        let deadline = fix.reader.lines.next_deadline().expect("the refusal schedules a retry");
        assert!(
            deadline >= before + crate::auto_check::lines::DRAW_RETRY
                && deadline <= after + crate::auto_check::lines::DRAW_RETRY,
            "the first refusal retries within one frame"
        );
        assert_eq!(fix.reader.lines.tick(deadline), vec![LineAction::Measure], "the timer asks for the draw again");
    }

    /// A refusal that repeats does not spin: the second one waits for the
    /// safety check, not for another short retry.
    #[test]
    fn a_repeated_refusal_waits_for_the_safety_check() {
        let mut fix = Fixture::open_compact_session();
        fix.reader.show_overlay(sentence_frame(), Vec::new(), Vec::new());
        let first = fix.reader.overlay_revision;
        fix.reader.lines.focused();
        fix.reader.lines.counted(true);
        fix.reader.lines.drawn(2, Instant::now());
        fix.reader.handle(Event::OverlayDrawn { token: 7, revision: first, shown: false });
        let retry = fix.reader.lines.next_deadline().expect("the first refusal retries");
        assert_eq!(fix.reader.lines.tick(retry), vec![LineAction::Measure]);
        fix.reader.show_overlay(sentence_frame(), Vec::new(), Vec::new());
        let second = fix.reader.overlay_revision;
        let before = Instant::now();
        fix.reader.handle(Event::OverlayDrawn { token: 7, revision: second, shown: false });
        let deadline = fix.reader.lines.next_deadline().expect("the safety check stays armed");
        assert!(
            deadline.saturating_duration_since(before) >= crate::auto_check::lines::SAFETY_TICK,
            "a repeated refusal does not retry within a frame"
        );
    }

    /// An accepted draw ends the refusal streak, so the next refusal retries
    /// within one frame again.
    #[test]
    fn an_accepted_draw_ends_the_refusal_streak() {
        let mut fix = Fixture::open_compact_session();
        fix.reader.show_overlay(sentence_frame(), Vec::new(), Vec::new());
        let first = fix.reader.overlay_revision;
        fix.reader.lines.focused();
        fix.reader.lines.counted(true);
        fix.reader.lines.drawn(2, Instant::now());
        fix.reader.handle(Event::OverlayDrawn { token: 7, revision: first, shown: false });
        let retry = fix.reader.lines.next_deadline().expect("the first refusal retries");
        assert_eq!(fix.reader.lines.tick(retry), vec![LineAction::Measure]);
        fix.reader.show_overlay(sentence_frame(), Vec::new(), Vec::new());
        let accepted = fix.reader.overlay_revision;
        fix.reader.handle(Event::OverlayDrawn { token: 7, revision: accepted, shown: true });
        fix.reader.show_overlay(sentence_frame(), Vec::new(), Vec::new());
        let again = fix.reader.overlay_revision;
        let before = Instant::now();
        fix.reader.handle(Event::OverlayDrawn { token: 7, revision: again, shown: false });
        let after = Instant::now();
        let deadline = fix.reader.lines.next_deadline().expect("the new refusal retries");
        assert!(
            deadline >= before + crate::auto_check::lines::DRAW_RETRY
                && deadline <= after + crate::auto_check::lines::DRAW_RETRY,
            "after an accepted draw the next refusal starts a fresh streak"
        );
    }

    /// A draw that the main thread reports as shown keeps the lines as they are.
    #[test]
    fn an_accepted_draw_keeps_the_lines_shown() {
        let mut fix = Fixture::open_compact_session();
        fix.reader.show_overlay(sentence_frame(), Vec::new(), Vec::new());
        let revision = fix.reader.overlay_revision;
        fix.reader.lines.focused();
        fix.reader.lines.counted(true);
        fix.reader.lines.drawn(2, Instant::now());
        fix.reader.handle(Event::OverlayDrawn { token: 7, revision, shown: true });
        assert!(fix.reader.overlay_shown && fix.reader.lines.shown());
    }

    /// The real timer dispatch reaches the draw again without a focus or text
    /// event. Only the native geometry result is scripted; privacy, the timer,
    /// action dispatch, revision and show path remain the production ones.
    #[test]
    fn a_refused_draw_recovers_through_the_reader_timer_without_typing() {
        let mut fix = Fixture::open_compact_session();
        fix.reader.test_own_key = Some(false);
        let frame = sentence_frame();
        let lines = vec![overlay::Line { rect: frame, tone: Tone::Error }];
        fix.reader.test_measurement = Some((frame, lines.clone()));
        fix.reader.lines.focused();
        fix.reader.lines.counted(true);
        fix.reader.show_overlay(frame, Vec::new(), lines);
        fix.reader.lines.drawn(1, Instant::now());
        let revision = fix.reader.overlay_revision;
        fix.reader.handle(Event::OverlayDrawn { token: 7, revision, shown: false });
        let retry = fix.reader.lines.next_deadline().expect("the draw retry is armed");
        fix.reader.verdict.reset();
        fix.reader.run_due(retry);
        assert_eq!(fix.reader.overlay_log, ["show", "refused", "show"]);
        assert!(fix.reader.overlay_shown && fix.reader.lines.shown());
        assert!(fix.reader.overlay_revision > revision);
        assert_eq!(fix.reader.field.as_ref().map(|field| field.token), Some(7));
        assert_eq!(lock(&MODEL).generation(), fix.generation, "redrawing does not invalidate or resend checks");
        let current = fix.reader.overlay_revision;
        fix.reader.handle(Event::OverlayDrawn { token: 7, revision: current, shown: true });
        fix.reader.handle(Event::OverlayDrawn { token: 7, revision, shown: false });
        assert!(fix.reader.overlay_shown && fix.reader.lines.shown(), "a late refusal cannot hide the recovered draw");
    }

    #[test]
    fn a_draw_retry_rechecks_privacy_before_any_measurement() {
        let mut fix = Fixture::open_compact_session();
        let frame = sentence_frame();
        let lines = vec![overlay::Line { rect: frame, tone: Tone::Error }];
        fix.reader.test_measurement = Some((frame, lines.clone()));
        fix.reader.lines.focused();
        fix.reader.lines.counted(true);
        fix.reader.show_overlay(frame, Vec::new(), lines);
        fix.reader.lines.drawn(1, Instant::now());
        let revision = fix.reader.overlay_revision;
        fix.reader.handle(Event::OverlayDrawn { token: 7, revision, shown: false });
        let retry = fix.reader.lines.next_deadline().expect("the draw retry is armed");
        fix.stub.secure.store(true, Ordering::SeqCst);
        fix.reader.verdict.reset();
        fix.reader.run_due(retry);
        assert_eq!(fix.reader.overlay_log, ["show", "refused"], "the retry never draws on a secure surface");
        assert!(fix.reader.field.is_none());
        assert!(!fix.reader.lines.has_marks() && !fix.reader.overlay_shown);
    }

    /// A queued source press captured before the badge press that opened the
    /// compact can neither close it nor arm a return; a press at or after
    /// that badge press closes it as before.
    #[test]
    fn a_press_older_than_the_badge_that_opened_the_compact_never_closes_it() {
        let mut fix = Fixture::open_compact_session();
        fix.reader.test_own_key = Some(false);
        let newer = Instant::now();
        fix.reader.badge_press_at = Some(newer);
        fix.reader.source_pressed(Some(100), newer - Duration::from_millis(40));
        assert!(fix.reader.compact_open, "a queued older press keeps the new compact open");
        assert_eq!(fix.reader.badge_press_at, Some(newer), "and keeps the newer badge press");
        assert!(badge_focus_return_until().is_none(), "and arms no return");
        assert!(fix.reader.field.is_some(), "and keeps the field");
        fix.reader.source_pressed(Some(100), newer + Duration::from_millis(5));
        assert!(!fix.reader.compact_open, "a real press after the badge closes it");
    }

    /// The native press that opens the compact is adopted at open, so a source
    /// press captured before it cannot close the new compact, even though no
    /// focus read ever validated that press. Capture time decides precedence.
    #[test]
    fn a_native_press_that_opens_the_compact_outranks_an_older_source_press() {
        let mut fix = Fixture::session(false);
        fix.reader.test_suggestion_window = Some(555);
        fix.reader.test_placement = Some(CompactPlacement {
            badge: (10.0, 10.0, 64.0, 40.0),
            caret: (10.0, 60.0, 400.0, 15.0),
            screen: (0.0, 0.0, 1440.0, 900.0),
        });
        let _ = events::take_local_press();
        let source_at = Instant::now() - Duration::from_millis(5);
        events::note_local_press(1.0, 2.0, 555);
        fix.reader.card_intent(CardIntent::SeeMore);
        assert!(fix.reader.compact_open, "the badge press opens the compact");
        assert!(events::take_local_press().is_none(), "the open takes the native record");
        fix.reader.source_pressed(Some(100), source_at);
        assert!(fix.reader.compact_open, "a source press captured before the badge press never closes it");
        fix.reader.source_pressed(Some(100), Instant::now() + Duration::from_millis(1));
        assert!(!fix.reader.compact_open, "a later press closes it");
    }

    #[test]
    fn a_new_native_press_outranks_a_cached_press_before_source_dispatch() {
        let mut fix = Fixture::open_compact_session();
        fix.reader.test_own_key = Some(false);
        fix.reader.test_suggestion_window = Some(555);
        fix.reader.badge_press_at = Some(Instant::now() - Duration::from_millis(100));
        let source_at = Instant::now() - Duration::from_millis(5);
        events::note_local_press(1.0, 2.0, 555);
        fix.reader.source_pressed(Some(100), source_at);
        assert!(fix.reader.compact_open, "the newest native press is adopted before comparing the queued event");
        assert!(fix.reader.badge_press_at.is_some_and(|at| at > source_at));
        assert!(events::take_local_press().is_none());
        fix.reader.source_pressed(Some(100), Instant::now());
        assert!(!fix.reader.compact_open, "a fresh source press still closes it");
    }

    #[test]
    fn badge_click_keeps_a_long_field_slice_on_the_compact_open_path() {
        let source = include_str!("runtime.rs");
        let start = source.find("pub fn badge_click(").expect("badge click entry point");
        let rest = &source[start..];
        let end = rest.find("\n/// Card intents from the card/compact webviews").expect("next entry point");
        let body = &rest[..end];
        assert!(!body.contains("field.slice.is_some()"), "badge click must not drop a long field slice");
        assert!(body.contains("CardIntent::SeeMore"), "badge click must dispatch the compact open intent");
    }

    /// A sentence in a long field slice can still open the compact card.
    #[test]
    fn compact_card_opens_for_a_long_text_slice() {
        let mut fix = Fixture::session(false);
        let token = {
            let field = fix.reader.field.as_mut().expect("the session has a field");
            field.slice = Some(24_000);
            field.token
        };
        *lock(&LAST_FIELD) = fix.reader.field.clone();
        fix.reader.test_placement = Some(CompactPlacement {
            badge: (10.0, 10.0, 64.0, 40.0),
            caret: (10.0, 60.0, 400.0, 15.0),
            screen: (0.0, 0.0, 1440.0, 900.0),
        });

        fix.reader.card_intent(CardIntent::SeeMore);

        assert!(fix.reader.compact_open);
        assert_eq!(fix.reader.compact_source_token, Some(token));
    }

    /// Compact already open, source still front, no key window: a captured
    /// badge press (or a new local card/panel press, same seam) preceding
    /// the source FocusChanged keeps the field, the badge frame and the
    /// compact on the Nothing read. Red on the baseline, which only keeps
    /// an own front.
    #[test]
    fn open_compact_keeps_session_on_badge_press_focus_nothing() {
        let mut fix = Fixture::open_compact_session();
        // The source never lost the front; no gloss window holds the key.
        *fix.stub.front.lock().unwrap() = Some(100);
        fix.reader.test_own_key = Some(false);
        // The synchronous native press (badge, card or panel window identity
        // captured on the main thread) is still pending; the async command
        // has not arrived yet.
        fix.reader.badge_press_at = Some(Instant::now());
        // Our own click reads back as an empty source focus.
        fix.reader.test_focus_queue.push_back(Focus::Nothing);
        fix.reader.handle(Event::Notice(100, Notice::FocusChanged, None));
        assert_eq!(
            fix.reader.field.as_ref().map(|field| field.token),
            Some(7),
            "the pending press keeps the source field on its own click"
        );
        assert!(lock(&BADGE_FRAME).is_some(), "the badge frame survives the press focus loss");
        assert!(fix.reader.compact_open && compact_is_open(), "the open compact survives the press focus loss");
        assert_eq!(fix.reader.compact_source_token, Some(7));
        assert_eq!(fix.reader.last_compact_hide, None, "no hide is recorded for the kept session");
    }

    /// A real click in the field clears a pending badge press even with no
    /// compact open, so the following focus loss clears the badge instead
    /// of hiding behind our earlier click.
    #[test]
    fn real_source_press_clears_pending_then_missing_focus_clears() {
        let mut fix = Fixture::session(false);
        for effect in fix.reader.cards.closed() {
            let _ = effect;
        }
        fix.reader.overlay_shown = true;
        fix.reader.overlay_log.push("show");
        fix.reader.badge_press_at = Some(Instant::now());
        // Origin and current front agree on the field's pid: a real click,
        // timestamped after the pending press.
        fix.reader.source_pressed(Some(100), Instant::now());
        assert!(fix.reader.badge_press_at.is_none(), "a real source input ends the press protection");
        fix.reader.test_own_key = Some(false);
        fix.reader.test_focus_queue.push_back(Focus::Nothing);
        fix.reader.handle(Event::Notice(100, Notice::FocusChanged, None));
        assert!(fix.reader.field.is_none(), "the unprotected loss clears the field");
        assert!(lock(&BADGE_FRAME).is_none(), "the unprotected loss clears the badge");
        assert!(!fix.reader.overlay_shown, "the unprotected loss takes the underlines down");
    }

    /// A stale event from another pid never clears the pending press of a
    /// newer own interaction.
    #[test]
    fn stale_origin_event_keeps_the_pending_press() {
        let mut fix = Fixture::session(false);
        for effect in fix.reader.cards.closed() {
            let _ = effect;
        }
        let press_at = Instant::now();
        fix.reader.badge_press_at = Some(press_at);
        fix.reader.source_pressed(Some(300), Instant::now());
        assert_eq!(fix.reader.badge_press_at, Some(press_at), "a stale origin never clears a newer interaction");
    }

    /// A queued older source event from the same pid never erases a newer
    /// own press: only protection not newer than the event itself is ended.
    #[test]
    fn older_same_pid_event_keeps_a_newer_pending_press() {
        let mut fix = Fixture::session(false);
        for effect in fix.reader.cards.closed() {
            let _ = effect;
        }
        let press_at = Instant::now();
        fix.reader.badge_press_at = Some(press_at);
        // Same pid on both ends, but the event predates the press.
        fix.reader.source_pressed(Some(100), press_at - Duration::from_millis(10));
        assert_eq!(fix.reader.badge_press_at, Some(press_at), "an older same-pid event never erases a newer press");
    }

    /// A confirmed real input discards the raw local record, so an
    /// unconsumed older own click cannot repopulate the pending press on
    /// the next missing-focus read; a raw record newer than the input
    /// survives. Uses the real static, drained before and after.
    #[test]
    fn confirmed_input_discards_only_stale_raw_local_press() {
        let mut fix = Fixture::session(false);
        for effect in fix.reader.cards.closed() {
            let _ = effect;
        }
        let _ = events::take_local_press();
        events::note_local_press(1.0, 2.0, 7);
        fix.reader.source_pressed(Some(100), Instant::now());
        assert!(events::take_local_press().is_none(), "the stale raw record is discarded");
        // A raw record newer than the confirmed input is never erased.
        let at = Instant::now();
        events::note_local_press(1.0, 2.0, 7);
        fix.reader.source_pressed(Some(100), at - Duration::from_millis(10));
        assert!(events::take_local_press().is_some(), "a newer raw record survives");
        let _ = events::take_local_press();
    }

    /// Without the badge-press flag the same `Activated` still clears
    /// (settings/dictation own-front, no validated interaction). Guards the
    /// fix against a generic own-front retention.
    #[test]
    fn own_activation_without_badge_press_still_clears() {
        let mut fix = Fixture::session(false);
        fix.reader.overlay_shown = true;
        fix.reader.overlay_log.push("show");
        fix.reader.test_badge_pressed = Some(false);
        fix.reader.test_own_key = Some(false);
        *fix.stub.front.lock().unwrap() = Some(999);
        fix.reader.handle(Event::Activated);
        assert!(fix.reader.field.is_none(), "no badge press: own front clears the field");
    }

    /// The source app's deactivation posted by gloss coming forward on the
    /// badge press must not take the preview/underlines layer down while
    /// the validated press owns the session.
    #[test]
    fn source_deactivation_keeps_lines_for_the_validated_badge_press() {
        let mut fix = Fixture::open_compact_session();
        fix.reader.test_badge_pressed = Some(true);
        fix.reader.test_own_key = Some(true);
        fix.reader.overlay_shown = true;
        fix.reader.overlay_log.push("show");
        fix.reader.handle(Event::Notice(100, Notice::AppDeactivated, None));
        assert!(fix.reader.compact_open, "deactivation from the badge press keeps the compact");
        assert!(fix.reader.overlay_shown, "underlines stay for the validated badge press");
        assert!(fix.reader.overlay_log == ["show"], "no lines.left on the badge-press deactivation");
    }

    /// A press older than the pending window is aborted: the next own
    /// activation clears instead of retaining the session.
    #[test]
    fn expired_badge_press_clears_on_own_activation() {
        let mut fix = Fixture::session(false);
        for effect in fix.reader.cards.closed() {
            let _ = effect;
        }
        fix.reader.overlay_shown = true;
        fix.reader.overlay_log.push("show");
        *fix.stub.front.lock().unwrap() = Some(999);
        fix.reader.test_own_key = Some(false);
        fix.reader.test_badge_pressed = None;
        fix.reader.badge_press_at = Some(Instant::now() - BADGE_PRESS_WINDOW - Duration::from_millis(10));
        fix.reader.handle(Event::Activated);
        assert!(fix.reader.field.is_none(), "an expired press retains nothing");
        assert!(fix.reader.badge_press_at.is_none(), "the stale press is dropped");
    }

    /// The open keeps the click provenance for the bounded window: post-open
    /// focus reads still recognise the press. Once it expires, a source
    /// no-focus read clears instead of retaining the session.
    #[test]
    fn compact_open_keeps_a_bounded_press_then_an_expired_one_clears() {
        let mut fix = Fixture::open_compact_session();
        fix.reader.badge_press_at = Some(Instant::now());
        fix.reader.card_intent(CardIntent::SeeMore);
        assert!(fix.reader.compact_open);
        assert!(fix.reader.badge_press_at.is_some(), "the open keeps the click provenance for post-open focus reads");
        fix.reader.badge_press_at = Some(Instant::now() - BADGE_PRESS_WINDOW - Duration::from_millis(1));
        fix.reader.test_own_key = Some(false);
        *fix.stub.front.lock().unwrap() = Some(100);
        fix.reader.test_focus_queue.push_back(Focus::Nothing);
        fix.reader.handle(Event::Notice(100, Notice::FocusChanged, None));
        assert!(!fix.reader.compact_open, "an expired press retains nothing after the open");
        assert_eq!(fix.reader.last_compact_hide, Some(CompactHideReason::FocusLost));
        assert!(fix.reader.field.is_none());
    }

    /// Another app in front clears even with a pending press: the press
    /// only ever preserves an own activation, never a real switch.
    #[test]
    fn other_app_clears_despite_a_pending_press() {
        let mut fix = Fixture::session(false);
        for effect in fix.reader.cards.closed() {
            let _ = effect;
        }
        fix.reader.test_badge_pressed = Some(true);
        *fix.stub.front.lock().unwrap() = Some(300);
        fix.reader.test_focus_queue.push_back(Focus::Nothing);
        fix.reader.handle(Event::Activated);
        assert!(fix.reader.field.is_none());
        assert!(lock(&BADGE_FRAME).is_none(), "a pending press never leaves a badge in another app");
    }

    /// No frontmost app fails closed even with a pending press.
    #[test]
    fn no_front_app_clears_despite_a_pending_press() {
        let mut fix = Fixture::session(false);
        for effect in fix.reader.cards.closed() {
            let _ = effect;
        }
        fix.reader.test_badge_pressed = Some(true);
        *fix.stub.front.lock().unwrap() = None;
        fix.reader.handle(Event::Activated);
        assert!(fix.reader.field.is_none());
    }

    /// Without the validated badge press the deactivation path still steps
    /// the lines down (no blanket skip).
    #[test]
    fn source_deactivation_without_badge_press_still_steps_lines_down() {
        let mut fix = Fixture::open_compact_session();
        fix.reader.test_badge_pressed = Some(false);
        fix.reader.test_own_key = Some(false);
        fix.reader.overlay_shown = true;
        fix.reader.overlay_log.push("show");
        fix.reader.handle(Event::Notice(100, Notice::AppDeactivated, None));
        assert_eq!(fix.reader.overlay_log.last(), Some(&"hide"));
    }

    #[test]
    fn non_key_compact_survives_repeated_notices_and_source_watch() {
        let mut fix = Fixture::open_compact_session();
        *fix.stub.front.lock().unwrap() = Some(999);
        fix.reader.test_own_key = Some(false);
        fix.reader.overlay_shown = true;
        fix.reader.overlay_log.push("show");
        let generation = lock(&MODEL).generation();
        for _ in 0..3 {
            fix.reader.handle(Event::Activated);
            fix.reader.handle(Event::Notice(100, Notice::AppDeactivated, None));
            fix.reader.handle(Event::Notice(100, Notice::FocusChanged, None));
            fix.reader.check_source_window(Instant::now());
            fix.nothing();
        }
        assert!(fix.reader.compact_open && fix.reader.overlay_shown);
        assert_eq!(fix.reader.field.as_ref().map(|field| field.token), Some(7));
        assert_eq!(fix.reader.overlay_log, ["show"]);
        assert_eq!(lock(&MODEL).generation(), generation);
        assert!(fix.reader.test_focus_queue.is_empty());
    }

    #[test]
    fn source_deactivation_before_the_command_keeps_a_pending_badge() {
        let mut fix = Fixture::session(false);
        let _ = fix.reader.cards.closed();
        *fix.stub.front.lock().unwrap() = Some(999);
        fix.reader.test_own_key = Some(false);
        fix.reader.test_badge_pressed = Some(true);
        fix.reader.overlay_shown = true;
        fix.reader.handle(Event::Notice(100, Notice::AppDeactivated, None));
        assert!(fix.reader.overlay_shown && fix.reader.field.is_some());
        fix.reader.test_badge_pressed = None;
        fix.reader.check_source_window(Instant::now());
        assert!(fix.reader.field.is_some(), "a timer cannot race the async command");
        fix.reader.badge_press_at = Some(Instant::now() - BADGE_PRESS_WINDOW - Duration::from_millis(1));
        fix.reader.check_source_window(Instant::now());
        assert!(fix.reader.field.is_none(), "an aborted press is bounded");
    }

    /// The badge and the underlines stand above ordinary windows, so they must
    /// go when another app or a gloss window such as Settings comes forward.
    #[test]
    fn the_field_surfaces_go_when_another_app_or_settings_comes_to_the_front() {
        for front in [300, 999] {
            let mut fix = Fixture::session(false);
            fix.reader.cards = CardView::default();
            fix.reader.overlay_shown = true;
            fix.reader.test_badge_fixes = Some(1);
            fix.reader.test_non_suggestion_focused = front == 999;
            fix.reader.test_focus_queue.push_back(Focus::Nothing);
            *fix.stub.front.lock().unwrap() = Some(front);
            fix.reader.handle(Event::Activated);
            assert!(!fix.reader.overlay_shown, "front {front}");
            assert_eq!(fix.reader.test_badge_fixes, None, "front {front}");
            assert!(lock(&BADGE_FRAME).is_none(), "front {front}");
        }
    }

    #[test]
    fn settings_focus_closes_a_non_key_compact_and_its_marks() {
        let mut fix = Fixture::open_compact_session();
        *fix.stub.front.lock().unwrap() = Some(999);
        fix.reader.test_own_key = Some(false);
        fix.reader.test_badge_pressed = Some(true);
        fix.reader.test_non_suggestion_focused = true;
        fix.reader.overlay_shown = true;
        fix.reader.handle(Event::Activated);
        assert!(fix.reader.field.is_none());
        assert!(!fix.reader.compact_open && !fix.reader.overlay_shown);
    }

    #[test]
    fn long_field_window_interactions_keep_cached_answers_and_no_request() {
        let mut fix = Fixture::open_compact_session();
        let text = "She goes home. ".repeat(180);
        assert!(text.encode_utf16().count() > 2000);
        fix.reader.field.as_mut().unwrap().value = text.clone();
        lock(&MODEL).cache.insert(&text, ai_schedule::CachedAnswer::Ready(vec![]));
        let generation = lock(&MODEL).generation();
        *fix.stub.front.lock().unwrap() = Some(999);
        fix.reader.test_own_key = Some(false);
        for _ in 0..6 {
            fix.reader.handle(Event::Activated);
            fix.reader.handle(Event::Notice(100, Notice::SelectionChanged, None));
            fix.reader.check_locally();
            fix.reader.check_source_window(Instant::now());
        }
        assert!(fix.reader.compact_open && fix.reader.field.is_some());
        assert!(lock(&MODEL).cache.get(&text).is_some());
        assert_eq!(lock(&MODEL).generation(), generation);
        assert!(fix.reader.test_focus_queue.is_empty(), "no focus text read per interaction");
    }

    /// A locked screen ticking over many timer turns writes at most one
    /// clear line: the first privacy clear drops everything drawn, and every
    /// later clear with nothing on screen stays silent while still clearing.
    #[test]
    fn locked_screen_ticks_log_at_most_one_clear_line() {
        const NAME: &str =
            "auto_check::runtime::reader_key_window_tests::locked_screen_ticks_log_at_most_one_clear_line";
        if !enter_log_capture(NAME) {
            return;
        }
        let mut fix = Fixture::open_compact_session();
        log_capture::clear();
        for _ in 0..10 {
            fix.reader.security_clear();
        }
        let lines = log_capture::matching("[gloss] overlay-clear");
        assert_eq!(
            lines,
            vec!["[gloss] overlay-clear reason=privacy trigger=privacy same_element=unknown".to_owned()],
            "ten lock-screen ticks write one exact privacy line: {lines:?}"
        );
        assert!(fix.reader.field.is_none(), "the clearing still drops the field");
        assert!(!fix.reader.compact_open, "the clearing still drops the compact");
    }

    /// Deny, repeated deny, an allowed field, deny: the first and the
    /// last denial write one line each, the repeat stays silent. The reset
    /// comes from an allowed surface, never from another denial.
    #[test]
    fn privacy_episode_resets_only_on_a_real_allowed_surface() {
        const NAME: &str =
            "auto_check::runtime::reader_key_window_tests::privacy_episode_resets_only_on_a_real_allowed_surface";
        if !enter_log_capture(NAME) {
            return;
        }
        let mut fix = Fixture::session(false);
        let field = fix.reader.field.clone().expect("initial field");
        log_capture::clear();
        // Deny with something drawn: one line.
        fix.reader.overlay_shown = true;
        fix.reader.clear_current_field(CompactHideReason::Privacy);
        // Repeated deny: silent, but the clearing still runs.
        fix.reader.overlay_shown = true;
        fix.reader.clear_current_field(CompactHideReason::Privacy);
        let lines = log_capture::matching("[gloss] overlay-clear reason=privacy");
        assert_eq!(lines.len(), 1, "a repeated denial stays silent: {lines:?}");
        assert!(fix.reader.field.is_none(), "the repeat still drops the field");
        // The real focus path opens a new episode once a field is allowed.
        fix.reader.take_field(field, "Dia");
        fix.reader.overlay_shown = true;
        fix.reader.clear_current_field(CompactHideReason::Privacy);
        let lines = log_capture::matching("[gloss] overlay-clear reason=privacy");
        assert_eq!(lines.len(), 2, "an allowed surface re-arms the line: {lines:?}");
        assert!(
            lines.iter().all(|line| line.starts_with("[gloss] overlay-clear reason=privacy trigger=")),
            "only the exact static line: {lines:?}"
        );
    }

    /// With nothing drawn at all a privacy clear writes no line, but still
    /// runs the clearing: a late answer after it finds no session to land in.
    #[test]
    fn privacy_clear_with_nothing_drawn_writes_no_line() {
        const NAME: &str =
            "auto_check::runtime::reader_key_window_tests::privacy_clear_with_nothing_drawn_writes_no_line";
        if !enter_log_capture(NAME) {
            return;
        }
        let mut fix = Fixture::session(false);
        fix.reader.clear_current_field(CompactHideReason::Privacy);
        log_capture::clear();
        let generation = lock(&MODEL).generation();
        fix.reader.security_clear();
        let lines = log_capture::matching("[gloss] overlay-clear");
        assert!(lines.is_empty(), "no line when nothing was drawn: {lines:?}");
        assert_ne!(lock(&MODEL).generation(), generation, "in-flight requests are still fenced");
        assert!(fix.reader.field.is_none());
    }

    /// A real clear of a drawn badge still writes its one line with the
    /// reason code.
    #[test]
    fn real_clear_of_a_drawn_badge_logs_one_line_with_its_reason() {
        const NAME: &str =
            "auto_check::runtime::reader_key_window_tests::real_clear_of_a_drawn_badge_logs_one_line_with_its_reason";
        if !enter_log_capture(NAME) {
            return;
        }
        let mut fix = Fixture::session(false);
        fix.reader.field = None;
        fix.reader.compact_open = false;
        fix.reader.overlay_shown = false;
        fix.reader.hover = Hover::default();
        fix.reader.cards = CardView::default();
        *lock(&BADGE_FRAME) = None;
        log_capture::clear();
        fix.reader.clear_current_field(CompactHideReason::Privacy);
        fix.reader.show_unavailable(Some(sentence_frame()));
        assert!(lock(&BADGE_FRAME).is_some(), "the fixture draws a badge");
        fix.reader.clear_current_field(CompactHideReason::FocusLost);
        let lines = log_capture::matching("[gloss] overlay-clear");
        assert_eq!(
            lines,
            vec!["[gloss] overlay-clear reason=focus-lost trigger=focus-lost same_element=unknown".to_owned()],
            "one line with the reason code: {lines:?}"
        );
        assert!(fix.reader.field.is_none(), "the field is still dropped");
        assert!(lock(&BADGE_FRAME).is_none(), "the badge is still dropped");
    }

    /// The level-B diagnostic is a real logger record, contains only sorted
    /// AX names, and is emitted once for the same field token.
    #[test]
    fn parameterized_attribute_diagnostic_logs_names_only_once() {
        const NAME: &str =
            "auto_check::runtime::reader_key_window_tests::parameterized_attribute_diagnostic_logs_names_only_once";
        if !enter_log_capture(NAME) {
            return;
        }
        let token = u64::MAX;
        lock(&PARAMETERIZED_ATTRIBUTE_FIELDS).remove(&token);
        log_capture::clear();
        let names = vec![
            "AXTextMarkerForIndex".to_owned(),
            "AXBoundsForTextMarkerRange".to_owned(),
            "field text must not be logged".to_owned(),
        ];
        log_parameterized_attribute_names_once(token, &names);
        log_parameterized_attribute_names_once(token, &names);
        let lines = log_capture::matching("[gloss] probe-parameterized-attributes");
        assert_eq!(
            lines,
            vec![
                "[gloss] probe-parameterized-attributes names=AXBoundsForTextMarkerRange,AXTextMarkerForIndex"
                    .to_owned()
            ],
            "one names-only record for the field: {lines:?}"
        );
    }

    /// A hide of an already hidden window writes nothing, while a visible
    /// hide writes exactly one line with its surface and reason. The test
    /// drives `log_window_hide`, the production emitter all three hide
    /// callers use, and reads the real records the logger receives.
    #[test]
    fn hidden_window_hide_writes_no_line() {
        const NAME: &str = "auto_check::runtime::reader_key_window_tests::hidden_window_hide_writes_no_line";
        if !enter_log_capture(NAME) {
            return;
        }
        log_capture::clear();
        for surface in ["panel", "badge", "card"] {
            crate::windows::log_window_hide(false, surface, "privacy");
        }
        let hidden = log_capture::matching("[gloss] window-hide");
        assert!(hidden.is_empty(), "an already hidden window writes nothing: {hidden:?}");
        for surface in ["panel", "badge", "card"] {
            let context = HideContext { trigger: Some("AXFocusedUIElementChanged"), same_element: Some(false) };
            crate::windows::log_window_hide(true, surface, context.reason("privacy"));
        }
        let visible = log_capture::matching("[gloss] window-hide");
        assert_eq!(
            visible,
            vec![
                "[gloss] window-hide surface=panel reason=privacy trigger=AXFocusedUIElementChanged same_element=false"
                    .to_owned(),
                "[gloss] window-hide surface=badge reason=privacy trigger=AXFocusedUIElementChanged same_element=false"
                    .to_owned(),
                "[gloss] window-hide surface=card reason=privacy trigger=AXFocusedUIElementChanged same_element=false"
                    .to_owned(),
            ],
            "each visible hide writes one exact line: {visible:?}"
        );
    }

    /// With nothing drawn the recheck disarms: a hidden badge does not keep
    /// the source window polled.
    const AT_REST: Rect = Rect { x: 10.0, y: 10.0, width: 400.0, height: 40.0 };

    fn put(fix: &mut Fixture, frame: Rect) {
        fix.reader.test_place = Some(Some(Glance { frame, top: Some(0) }));
    }

    fn badge_at() -> Option<Rect> {
        lock(&BADGE_FRAME).map(|(x, y, width, height)| Rect { x, y, width, height })
    }

    /// Runs the reader's timers as its loop does, up to this moment.
    fn run_until(fix: &mut Fixture, end: Instant) {
        for _ in 0..1_000 {
            let Some(at) = fix.reader.next_deadline().filter(|at| *at <= end) else { return };
            fix.reader.test_now = Some(at);
            fix.reader.verdict.reset();
            fix.reader.run_due(at);
        }
        panic!("the timers never rest");
    }

    /// A field with its badge and lines on screen, looked at once.
    fn followed() -> (Fixture, Instant) {
        let mut fix = Fixture::session(false);
        for effect in fix.reader.cards.closed() {
            let _ = effect;
        }
        put(&mut fix, AT_REST);
        let line = overlay::Line { rect: AT_REST, tone: Tone::Error };
        fix.reader.test_measurement = Some((AT_REST, vec![line]));
        fix.reader.marks = marks_for("She go to school.", &fix.reader.suggestions);
        fix.reader.lines.focused();
        let actions = fix.reader.lines.counted(true);
        fix.reader.apply(actions, "test");
        assert!(fix.reader.overlay_shown);
        fix.reader.set_badge(Some(1), "test");
        let t0 = Instant::now();
        fix.reader.test_now = Some(t0);
        fix.reader.run_due(t0);
        (fix, t0)
    }

    fn ms(value: u64) -> Duration {
        Duration::from_millis(value)
    }

    #[test]
    fn the_badge_follows_a_field_that_a_side_panel_makes_narrower() {
        let (mut fix, t0) = followed();
        fix.reader.handle(Event::SourcePressed { pid: Some(100), at: t0, pointer: true });
        fix.reader.overlay_log.clear();
        // The panel slides in for a fifth of a second.
        let mut frame = AT_REST;
        for step in 1..=12 {
            frame = Rect { x: 10.0 + f64::from(step), width: 400.0 - 15.0 * f64::from(step), ..AT_REST };
            put(&mut fix, frame);
            let now = t0 + ms(100 + 17 * step as u64);
            run_until(&mut fix, now);
            let behind = badge_at().expect("the badge stays on screen").width - frame.width;
            assert!((0.0..=45.0).contains(&behind), "never more than two frames behind: {behind}");
            assert!(!fix.reader.overlay_shown || step < 3, "no line under the wrong words");
        }
        run_until(&mut fix, t0 + ms(100 + 17 * 12 + 40));
        assert_eq!(badge_at(), Some(frame));
        run_until(&mut fix, t0 + ms(1_000));
        assert!(fix.reader.overlay_shown, "the lines come back at the new place");
        assert_eq!(fix.reader.overlay_log, ["hide", "show"]);
        assert_eq!(fix.reader.test_badge_fixes, Some(1));
    }

    #[test]
    fn the_badge_follows_without_a_click_too() {
        // A sidebar closed from the keyboard, a scrolled page, a line more.
        for moved in [
            Rect { x: -90.0, width: 500.0, ..AT_REST },
            Rect { y: 310.0, ..AT_REST },
            Rect { y: -10.0, height: 60.0, ..AT_REST },
        ] {
            let (mut fix, t0) = followed();
            put(&mut fix, moved);
            run_until(&mut fix, t0 + SOURCE_RECHECK);
            assert_eq!(badge_at(), Some(moved));
        }
    }

    #[test]
    fn a_field_out_of_sight_has_no_badge_until_it_is_back() {
        let (mut fix, t0) = followed();
        put(&mut fix, Rect { y: 1_200.0, ..AT_REST });
        run_until(&mut fix, t0 + SOURCE_RECHECK);
        assert_eq!((badge_at(), fix.reader.test_badge_fixes), (None, None));
        // A check that answers meanwhile does not put it back on the text.
        fix.reader.set_badge(Some(1), "check-result");
        run_until(&mut fix, t0 + ms(3_000));
        assert_eq!((badge_at(), fix.reader.test_badge_fixes), (None, None));
        put(&mut fix, AT_REST);
        run_until(&mut fix, t0 + ms(3_300));
        assert_eq!((badge_at(), fix.reader.test_badge_fixes), (Some(AT_REST), Some(1)));
    }

    #[test]
    fn the_badge_waits_while_the_app_does_not_say_where_the_field_is() {
        let (mut fix, t0) = followed();
        fix.reader.test_place = Some(None);
        run_until(&mut fix, t0 + ms(300));
        assert_eq!((badge_at(), fix.reader.test_badge_fixes), (None, None));
        fix.reader.set_badge(Some(1), "check-result");
        assert_eq!(badge_at(), None, "the place of the last read may be text by now");
        let moved = Rect { width: 250.0, ..AT_REST };
        put(&mut fix, moved);
        run_until(&mut fix, t0 + ms(600));
        assert_eq!((badge_at(), fix.reader.test_badge_fixes), (Some(moved), Some(1)));
    }

    #[test]
    fn a_dragged_window_shows_nothing_until_it_rests() {
        let (mut fix, t0) = followed();
        let field = fix.reader.field.clone().expect("the session has a field");
        fix.reader.test_source_window_valid = Some(false);
        let mut frame = AT_REST;
        for step in 1..=40_u64 {
            frame.x += 5.0;
            put(&mut fix, frame);
            // Reading the field at every step would fail: nothing is scripted.
            run_until(&mut fix, t0 + ms(250 + 17 * step));
            assert_eq!(badge_at(), None, "at step {step}");
            assert!(!fix.reader.overlay_shown);
        }
        // One read for the field, more for its check and its new window.
        const READS: usize = 8;
        fix.reader.test_focus_queue.extend((0..READS).map(|_| Focus::Field(field.clone())));
        let mut now = t0 + ms(250 + 17 * 40);
        while fix.reader.test_focus_queue.len() == READS {
            now += ms(10);
            assert!(now < t0 + ms(250 + 17 * 40 + 300), "read again soon after it rests");
            run_until(&mut fix, now);
        }
        // The window is verified at its new place.
        fix.reader.test_source_window_valid = Some(true);
        fix.reader.set_badge(Some(1), "check-result");
        assert_eq!(badge_at(), Some(frame));
    }

    #[test]
    fn the_open_window_with_suggestions_moves_with_its_badge() {
        let mut fix = Fixture::open_compact_session();
        put(&mut fix, AT_REST);
        let t0 = Instant::now();
        fix.reader.run_due(t0);
        run_until(&mut fix, t0 + ms(1_000));
        assert!(fix.reader.test_compact_moves.is_empty());
        put(&mut fix, Rect { width: 200.0, ..AT_REST });
        run_until(&mut fix, t0 + ms(1_300));
        assert_eq!(fix.reader.test_compact_moves, [(10.0, 10.0, 200.0, 40.0)]);
        assert!(fix.reader.compact_open);
    }

    #[test]
    fn typing_in_a_field_that_stays_costs_a_few_looks_a_second() {
        let (mut fix, t0) = followed();
        fix.reader.test_glances = 0;
        fix.reader.overlay_log.clear();
        // Ten letters a second for three seconds.
        for letter in 1..=30_u64 {
            let at = t0 + ms(100 * letter);
            fix.reader.verdict.reset();
            fix.reader.handle(Event::SourcePressed { pid: Some(100), at, pointer: false });
            run_until(&mut fix, at);
        }
        assert!(fix.reader.test_glances <= 13, "{} looks", fix.reader.test_glances);
        assert!(fix.reader.overlay_log.is_empty(), "nothing blinks");
        assert_eq!(badge_at(), Some(AT_REST));
    }

    #[test]
    fn the_recheck_disarms_once_the_badge_is_hidden() {
        let mut fix = Fixture::session(false);
        let t0 = Instant::now();
        fix.reader.run_due(t0);
        assert_eq!(fix.reader.source_watch_at, Some(t0 + SOURCE_RECHECK), "armed while the badge is drawn");
        for effect in fix.reader.cards.closed() {
            let _ = effect;
        }
        fix.reader.set_badge(None, "test");
        fix.reader.run_due(t0 + Duration::from_millis(10));
        assert!(fix.reader.source_watch_at.is_none());
    }

    #[test]
    fn window_show_logs_only_visible_surfaces_and_correlates_check_redraws() {
        const NAME: &str = "auto_check::runtime::reader_key_window_tests::window_show_logs_only_visible_surfaces_and_correlates_check_redraws";
        if !enter_log_capture(NAME) {
            return;
        }
        log_capture::clear();
        let check = windows::WindowShow { trigger: "AXValueChanged", check: Some((42, 17)) };
        let hover = windows::WindowShow { trigger: "pointer-moved", check: None };
        windows::log_window_show(false, false, "overlay", check, None);
        windows::log_window_show(true, true, "card", hover, None);
        windows::log_window_show(true, true, "overlay", check, None);
        windows::log_window_show(false, true, "badge", check, Some(2));
        windows::log_window_show(false, true, "card", hover, None);
        assert_eq!(
            log_capture::matching("[gloss] window-show"),
            [
                "[gloss] window-show surface=overlay trigger=AXValueChanged check_id=42 chars=17",
                "[gloss] window-show surface=badge trigger=AXValueChanged check_id=42 chars=17 fixes=2",
                "[gloss] window-show surface=card trigger=pointer-moved",
            ]
        );
    }

    /// Four published row types over the fixture's one-sentence field: a local
    /// correction, a model AI suggestion whose replacement spans a newline, a
    /// word to learn and a grouped rewrite of the whole field.
    fn published_fixture() -> (Vec<Suggestion>, CheckProjection) {
        let finding =
            |id: &str, source: &str, start: usize, end: usize, original: &str, replacement: &str| Suggestion {
                id: id.into(),
                source: source.into(),
                category: SuggestionCategory::Error,
                start,
                end,
                original: original.into(),
                replacement: replacement.into(),
                reason: "provider reason that must stay out of the log".into(),
                meaning_change: false,
                meaning: None,
                decision_key: None,
                ipa: None,
                origin: None,
                word: None,
                quiet: false,
            };
        let suggestions = vec![
            finding("go-local", "local", 4, 6, "go", "went"),
            finding("to-ai", "ai", 7, 9, "to", "toward\nnow"),
            finding("school-learn", "ai", 10, 16, "school", "schools"),
            finding("rewrite", "ai", 0, 17, "She go to school.", "She go to school. It matters."),
        ];
        let rows = serde_json::from_value(serde_json::json!([
            { "id": "go-local", "tab": "checks", "group": false, "memberIds": ["go-local"], "sentenceStart": 0,
              "suggestion": { "original": "go", "replacement": "went", "checking": false } },
            { "id": "to-ai", "tab": "ai", "group": false, "memberIds": ["to-ai"], "sentenceStart": 0,
              "suggestion": { "original": "to", "replacement": "toward\nnow", "checking": true,
                "reason": "provider reason that must stay out of the log" } },
            { "id": "school-learn", "tab": "learning", "group": false, "memberIds": ["school-learn"], "sentenceStart": 0,
              "suggestion": { "original": "school", "replacement": "schools", "checking": false } },
            { "id": "sentence-0-17", "tab": "ai", "group": true, "memberIds": ["rewrite"], "sentenceStart": 0,
              "suggestion": { "original": "She go to school.", "replacement": "She go to school. It matters.",
                "checking": false } }
        ])).expect("published rows");
        let projection = CheckProjection::new(rows, vec!["go-local".into(), "to-ai".into()], false, &suggestions);
        (suggestions, projection)
    }

    /// One info line per accepted list, including an empty one, and none for a
    /// repeated or older sequence.
    #[test]
    fn project_check_logs_one_published_line_per_accepted_list() {
        const NAME: &str =
            "auto_check::runtime::reader_key_window_tests::project_check_logs_one_published_line_per_accepted_list";
        if !enter_log_capture(NAME) {
            return;
        }
        let mut fix = Fixture::session(false);
        fix.checked_watcher();
        let field = fix.reader.field.clone().expect("the fixture has a field");
        let text = crate::text::normalize(&field.value);
        let (suggestions, projection) = published_fixture();
        log_capture::clear();
        fix.reader.project_check(field.token, fix.generation, 1, &text, Vec::new(), suggestions.clone(), projection);
        fix.reader.dismissals.dismiss(&text, &suggestions[0]);
        fix.reader.project_check(
            field.token,
            fix.generation,
            2,
            &text,
            Vec::new(),
            suggestions.clone(),
            published_fixture().1,
        );
        fix.reader.project_check(
            field.token,
            fix.generation,
            3,
            &text,
            Vec::new(),
            Vec::new(),
            CheckProjection::default(),
        );
        // A repeat of the accepted sequence, an older one and a stale
        // generation are all dropped before any log line.
        for (generation, sequence) in [(fix.generation, 3), (fix.generation, 1), (fix.generation.wrapping_add(1), 4)] {
            fix.reader.project_check(
                field.token,
                generation,
                sequence,
                &text,
                Vec::new(),
                suggestions.clone(),
                published_fixture().1,
            );
        }
        let lines = log_capture::matching("[gloss] suggestions-published");
        assert_eq!(
            lines,
            vec![
                "[gloss] suggestions-published rows=4 fix_all=1 titles=[\"Correction\",\"AI suggestion\",\"Word to learn\",\"Sentence rewrite\"]".to_owned(),
                "[gloss] suggestions-published rows=3 fix_all=0 titles=[\"AI suggestion\",\"Word to learn\",\"Sentence rewrite\"]".to_owned(),
                "[gloss] suggestions-published rows=0 fix_all=0 titles=[]".to_owned(),
            ],
            "one line per accepted list: {lines:?}"
        );
        assert!(lines.iter().all(|line| !line.contains("pairs=")), "no pairs field: {lines:?}");
        assert!(
            lines.iter().all(|line| !line.contains("provider reason") && !line.contains("She go to school.")),
            "the base line carries no provider reason or field text: {lines:?}"
        );
    }

    /// With the debug variable the line stays exactly counters and fixed
    /// titles: no row values, field text, provider reason or replacement.
    #[test]
    fn project_check_debug_rows_logs_only_counters_and_titles() {
        const NAME: &str =
            "auto_check::runtime::reader_key_window_tests::project_check_debug_rows_logs_only_counters_and_titles";
        if !enter_log_capture_with(NAME, Some("1")) {
            return;
        }
        let mut fix = Fixture::session(false);
        fix.checked_watcher();
        let field = fix.reader.field.clone().expect("the fixture has a field");
        let text = crate::text::normalize(&field.value);
        let (suggestions, projection) = published_fixture();
        log_capture::clear();
        fix.reader.project_check(field.token, fix.generation, 1, &text, Vec::new(), suggestions, projection);
        let lines = log_capture::matching("[gloss] suggestions-published");
        assert_eq!(
            lines,
            vec![
                "[gloss] suggestions-published rows=4 fix_all=1 titles=[\"Correction\",\"AI suggestion\",\"Word to learn\",\"Sentence rewrite\"]".to_owned(),
            ],
            "debug mode keeps the exact counters-and-titles line: {lines:?}"
        );
        let line = &lines[0];
        assert!(!line.contains('\n'), "the line stays physically one: {line:?}");
        for value in [
            "go",
            "went",
            "toward",
            "now",
            "schools",
            "It matters.",
            "provider reason",
            "She go to school.",
            "pairs=",
            "old=",
            "new=",
        ] {
            assert!(!line.contains(value), "the log line must not carry {value:?}: {line:?}");
        }
    }
}
