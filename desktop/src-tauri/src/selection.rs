//! Taking the selected text from the focused app and putting text back, built
//! on the platform traits. The clipboard is borrowed only for a moment and
//! restored afterwards.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use crate::platform::{EditKey, FocusedApp, Permission, Platform, PlatformError, TextField};

// How long an app may take to put the copied selection on the clipboard.
const COPY_TIMEOUT: Duration = Duration::from_millis(700);
const COPY_POLL: Duration = Duration::from_millis(25);
// The target app reads the clipboard while it handles Paste, which can take
// a moment; restoring the old content sooner would paste that instead.
const PASTE_SETTLE: Duration = Duration::from_millis(450);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CopyReason {
    NoSafeTarget,
    TargetChanged,
    Cancelled,
    AlreadyDelivered,
    ClipboardChanged,
    ClipboardUnavailable,
    PasteFailed,
    EmptyText,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeliveryOutcome {
    Inserted,
    Copied { reason: CopyReason },
    CopyFailed { reason: CopyReason },
    Suppressed { reason: CopyReason },
}

#[derive(Default)]
struct DeliveryState {
    cancelled: bool,
    claimed: bool,
}

/// The app and editable field that had focus when a recording began. Clones
/// share one cancellation and delivery claim for that recording.
#[derive(Clone)]
pub struct DeliveryTarget {
    app: FocusedApp,
    field: TextField,
    state: Arc<Mutex<DeliveryState>>,
}

impl DeliveryTarget {
    /// The process id captured with this editable field.
    pub fn app_pid(&self) -> i32 {
        self.app.pid
    }

    /// The originally focused app process and field rectangle for the
    /// non-activating dictation island.
    pub fn presentation_anchor(&self) -> Option<(i32, (f64, f64, f64, f64))> {
        self.field
            .frame
            .filter(|(x, y, width, height)| {
                x.is_finite()
                    && y.is_finite()
                    && width.is_finite()
                    && height.is_finite()
                    && *width > 0.0
                    && *height > 0.0
            })
            .map(|frame| (self.app.pid, frame))
    }

    pub fn cancel(&self) {
        let mut state = self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        state.cancelled = true;
    }

    fn claim(&self) -> Result<(), CopyReason> {
        let mut state = self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if state.cancelled {
            return Err(CopyReason::Cancelled);
        }
        if state.claimed {
            return Err(CopyReason::AlreadyDelivered);
        }
        state.claimed = true;
        Ok(())
    }

    fn is_cancelled(&self) -> bool {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).cancelled
    }
}

/// Captures a delivery target only when the current external field is
/// editable. Unknown, protected and application-owned fields remain Copy-only.
pub fn capture_delivery_target(platform: &dyn Platform) -> Option<DeliveryTarget> {
    if platform.accessibility() == Permission::Missing {
        return None;
    }
    let app = platform.focused_app()?;
    if platform.is_own_app(app) {
        return None;
    }
    let field = platform.focused_text_field()?;
    if !field.editable || !valid_target_selection(&field) || platform.focused_app() != Some(app) {
        return None;
    }
    Some(DeliveryTarget { app, field, state: Arc::new(Mutex::new(DeliveryState::default())) })
}

fn valid_target_selection(field: &TextField) -> bool {
    let Some((location, length)) = field.selection else { return false };
    location.checked_add(length).is_some_and(|end| end <= field.value.encode_utf16().count())
}

/// Inserts only into the field and caret/selection captured for this recording.
/// The final target check follows the modifier wait and runs immediately before
/// the paste keystroke. A failed check copies the text to the clipboard instead.
#[cfg(test)]
pub fn deliver_to_target(platform: &dyn Platform, target: Option<&DeliveryTarget>, text: &str) -> DeliveryOutcome {
    deliver_to_target_cancellable(platform, target, text, None)
}

pub fn deliver_to_target_cancellable(
    platform: &dyn Platform,
    target: Option<&DeliveryTarget>,
    text: &str,
    cancelled: Option<&AtomicBool>,
) -> DeliveryOutcome {
    if text.trim().is_empty() {
        return DeliveryOutcome::Suppressed { reason: CopyReason::EmptyText };
    }
    if is_cancelled(target, cancelled) {
        return DeliveryOutcome::Suppressed { reason: CopyReason::Cancelled };
    }
    let Some(target) = target else {
        return copy_fallback(platform, None, cancelled, text, CopyReason::NoSafeTarget);
    };
    platform.wait_for_modifier_release();
    if is_cancelled(Some(target), cancelled) {
        return DeliveryOutcome::Suppressed { reason: CopyReason::Cancelled };
    }
    if let Err(reason) = target.claim() {
        return DeliveryOutcome::Suppressed { reason };
    }

    let mut clipboard = match platform.clipboard() {
        Ok(clipboard) => clipboard,
        Err(_) => return copy_fallback(platform, Some(target), cancelled, text, CopyReason::PasteFailed),
    };
    let saved = clipboard.snapshot();
    let wrote = clipboard.write_text(text, true);
    let written = clipboard.change_count();
    if !wrote {
        restore_if_unchanged(clipboard.as_mut(), saved, written, text);
        return copy_fallback(platform, Some(target), cancelled, text, CopyReason::PasteFailed);
    }

    if !target_is_current(platform, target) {
        if is_cancelled(Some(target), cancelled) {
            restore_if_unchanged(clipboard.as_mut(), saved, written, text);
            return DeliveryOutcome::Suppressed { reason: CopyReason::Cancelled };
        }
        return if clipboard_still_contains(clipboard.as_mut(), written, text) {
            // The final text is already available to paste. Keep it instead
            // of restoring and rewriting the clipboard, which could erase a
            // newer copy made while the target was changing.
            DeliveryOutcome::Copied { reason: CopyReason::TargetChanged }
        } else {
            DeliveryOutcome::CopyFailed { reason: CopyReason::ClipboardChanged }
        };
    }
    if !clipboard_still_contains(clipboard.as_mut(), written, text) {
        return DeliveryOutcome::CopyFailed { reason: CopyReason::ClipboardChanged };
    }

    let pasted = {
        let state = target.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if state.cancelled { None } else { Some(platform.send_edit_key(EditKey::Paste)) }
    };
    let Some(pasted) = pasted else {
        restore_if_unchanged(clipboard.as_mut(), saved, written, text);
        return DeliveryOutcome::Suppressed { reason: CopyReason::Cancelled };
    };
    sleep(PASTE_SETTLE);
    restore_if_unchanged(clipboard.as_mut(), saved, written, text);
    if is_cancelled(Some(target), cancelled) {
        DeliveryOutcome::Suppressed { reason: CopyReason::Cancelled }
    } else if pasted.is_err() {
        copy_fallback(platform, Some(target), cancelled, text, CopyReason::PasteFailed)
    } else {
        DeliveryOutcome::Inserted
    }
}

fn target_is_current(platform: &dyn Platform, target: &DeliveryTarget) -> bool {
    if platform.focused_app() != Some(target.app) || platform.is_own_app(target.app) {
        return false;
    }
    let Some(focused) = platform.focused_text_field() else { return false };
    if !focused.editable || focused.token != target.field.token {
        return false;
    }
    let Some(current) = platform.read_text_field(&target.field) else { return false };
    current.editable
        && current.token == target.field.token
        && current.value == target.field.value
        && current.selection == target.field.selection
}

fn clipboard_still_contains(clipboard: &mut dyn crate::platform::Clipboard, written: Option<i64>, text: &str) -> bool {
    match written {
        Some(written) => {
            clipboard.change_count() == Some(written)
                && clipboard.read_text().as_deref() == Some(text)
                && clipboard.change_count() == Some(written)
        }
        None => clipboard.read_text().as_deref() == Some(text),
    }
}

fn restore_if_unchanged(
    clipboard: &mut dyn crate::platform::Clipboard,
    saved: crate::platform::ClipSnapshot,
    written: Option<i64>,
    text: &str,
) {
    if clipboard_still_contains(clipboard, written, text) {
        clipboard.restore(saved);
    }
}

fn is_cancelled(target: Option<&DeliveryTarget>, cancelled: Option<&AtomicBool>) -> bool {
    cancelled.is_some_and(|flag| flag.load(Ordering::Acquire)) || target.is_some_and(DeliveryTarget::is_cancelled)
}

fn copy_fallback(
    platform: &dyn Platform,
    target: Option<&DeliveryTarget>,
    cancelled: Option<&AtomicBool>,
    text: &str,
    reason: CopyReason,
) -> DeliveryOutcome {
    if is_cancelled(target, cancelled) {
        return DeliveryOutcome::Suppressed { reason: CopyReason::Cancelled };
    }
    let mut clipboard = match platform.clipboard() {
        Ok(clipboard) => clipboard,
        Err(_) => return DeliveryOutcome::CopyFailed { reason: CopyReason::ClipboardUnavailable },
    };
    let saved = clipboard.snapshot();
    if is_cancelled(target, cancelled) {
        return DeliveryOutcome::Suppressed { reason: CopyReason::Cancelled };
    }
    let wrote = clipboard.write_text(text, false);
    let written = clipboard.change_count();
    if !wrote {
        restore_if_unchanged(clipboard.as_mut(), saved, written, text);
        return DeliveryOutcome::CopyFailed { reason: CopyReason::ClipboardUnavailable };
    }
    if is_cancelled(target, cancelled) {
        restore_if_unchanged(clipboard.as_mut(), saved, written, text);
        return DeliveryOutcome::Suppressed { reason: CopyReason::Cancelled };
    }
    if !clipboard_still_contains(clipboard.as_mut(), written, text) {
        return DeliveryOutcome::CopyFailed { reason: CopyReason::ClipboardChanged };
    }
    DeliveryOutcome::Copied { reason }
}

/// The selected part of `value`, by UTF-16 range. None when the range is
/// unknown, empty or outside the text.
pub fn selected_range(value: &str, selection: Option<(usize, usize)>) -> Option<String> {
    let (location, length) = selection?;
    if length == 0 {
        return None;
    }
    let units: Vec<u16> = value.encode_utf16().collect();
    let end = location.checked_add(length)?;
    if end > units.len() {
        return None;
    }
    String::from_utf16(&units[location..end]).ok()
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum CaptureError {
    #[error("accessibility permission is missing")]
    PermissionNeeded,
    #[error("nothing is selected")]
    NothingSelected,
    #[error("the selection could not be read")]
    Failed,
}

/// Reads the selection through the accessibility API, or copies it through
/// the clipboard when the app does not expose it. `field` is the focused text
/// field the caller already read, so its own selection is used first.
pub fn capture(platform: &dyn Platform, field: Option<&TextField>) -> Result<String, CaptureError> {
    log::info!("[gloss] check: reading the selection");
    if platform.accessibility() == Permission::Missing {
        return Err(CaptureError::PermissionNeeded);
    }
    if let Some(field) = field
        && let Some(text) = selected_range(&field.value, field.selection)
        && !text.trim().is_empty()
    {
        log::info!("[gloss] check: the selection is {} characters of the field", text.chars().count());
        return Ok(text);
    }
    if let Some(text) = platform.selected_text()
        && !text.trim().is_empty()
    {
        return Ok(text);
    }
    log::info!("[gloss] check: no selection through accessibility, copying it");
    platform.wait_for_modifier_release();
    copy_through_clipboard(platform, COPY_TIMEOUT)
}

fn copy_through_clipboard(platform: &dyn Platform, timeout: Duration) -> Result<String, CaptureError> {
    let mut clipboard = platform.clipboard().map_err(|_| CaptureError::Failed)?;
    let saved = clipboard.snapshot();
    // Clearing first tells a fresh copy apart from what was already there.
    clipboard.clear();
    let cleared = clipboard.change_count();

    if platform.send_edit_key(EditKey::Copy).is_err() {
        clipboard.restore(saved);
        return Err(CaptureError::Failed);
    }

    let deadline = Instant::now() + timeout;
    let mut copied = None;
    while Instant::now() < deadline {
        sleep(COPY_POLL);
        let changed = match (cleared, clipboard.change_count()) {
            (Some(before), Some(now)) => before != now,
            _ => true,
        };
        if changed && let Some(text) = clipboard.read_text().filter(|text| !text.is_empty()) {
            copied = Some(text);
            break;
        }
    }
    clipboard.restore(saved);
    log::info!(
        "[gloss] check: copy through the clipboard {} ({} chars)",
        if copied.as_deref().is_some_and(|text| !text.trim().is_empty()) { "worked" } else { "found nothing" },
        copied.as_deref().map(|text| text.chars().count()).unwrap_or(0)
    );
    copied.filter(|text| !text.trim().is_empty()).ok_or(CaptureError::NothingSelected)
}

/// Pastes `text` into the focused field, replacing its selection, and puts
/// the previous clipboard content back unless something else changed it.
pub fn insert(platform: &dyn Platform, text: &str) -> Result<(), PlatformError> {
    insert_with(platform, text, PASTE_SETTLE)
}

fn insert_with(platform: &dyn Platform, text: &str, settle: Duration) -> Result<(), PlatformError> {
    platform.wait_for_modifier_release();
    let mut clipboard = platform.clipboard()?;
    let saved = clipboard.snapshot();
    if !clipboard.write_text(text, true) {
        clipboard.restore(saved);
        return Err(PlatformError::Clipboard);
    }
    let written = clipboard.change_count();
    let result = platform.send_edit_key(EditKey::Paste);
    sleep(settle);
    let untouched = match written {
        Some(count) => clipboard.change_count() == Some(count),
        None => clipboard.read_text().as_deref() == Some(text),
    };
    if untouched {
        clipboard.restore(saved);
    }
    result
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use super::*;
    use crate::platform::{ClipItem, ClipSnapshot, Clipboard, FocusedApp, PrivacyPane};

    #[derive(Default)]
    struct Board {
        items: ClipSnapshot,
        count: i64,
        // What the "focused app" holds as its selection, and what it received.
        selection: Option<String>,
        pasted: Vec<String>,
    }

    struct FakeClipboard(
        Arc<Mutex<Board>>,
        Arc<Mutex<Option<String>>>,
        Arc<Mutex<Option<DeliveryTarget>>>,
        Arc<Mutex<bool>>,
    );

    #[derive(Default)]
    struct FocusState {
        app: Option<FocusedApp>,
        field: Option<TextField>,
    }

    fn text_item(text: &str) -> ClipItem {
        ClipItem { representations: vec![("text".into(), text.as_bytes().to_vec())] }
    }

    impl Clipboard for FakeClipboard {
        fn snapshot(&mut self) -> ClipSnapshot {
            self.0.lock().unwrap().items.clone()
        }
        fn restore(&mut self, snapshot: ClipSnapshot) {
            let mut board = self.0.lock().unwrap();
            board.items = snapshot;
            board.count += 1;
        }
        fn clear(&mut self) {
            let mut board = self.0.lock().unwrap();
            board.items.clear();
            board.count += 1;
        }
        fn read_text(&mut self) -> Option<String> {
            let board = self.0.lock().unwrap();
            let item = board.items.first()?;
            String::from_utf8(item.representations.first()?.1.clone()).ok()
        }
        fn write_text(&mut self, text: &str, _transient: bool) -> bool {
            if *self.3.lock().unwrap() {
                return false;
            }
            let mut board = self.0.lock().unwrap();
            board.items = vec![text_item(text)];
            board.count += 1;
            if let Some(newer) = self.1.lock().unwrap().take() {
                board.items = vec![text_item(&newer)];
                board.count += 1;
            }
            if let Some(target) = self.2.lock().unwrap().take() {
                target.cancel();
            }
            true
        }
        fn change_count(&mut self) -> Option<i64> {
            Some(self.0.lock().unwrap().count)
        }
    }

    struct FakePlatform {
        board: Arc<Mutex<Board>>,
        accessible_selection: Option<String>,
        permission: Permission,
        focus: Arc<Mutex<FocusState>>,
        after_wait: Mutex<Option<FocusState>>,
        copy_after_write: Arc<Mutex<Option<String>>>,
        cancel_after_write: Arc<Mutex<Option<DeliveryTarget>>>,
        fail_writes: Arc<Mutex<bool>>,
    }

    impl FakePlatform {
        fn new(clipboard: &str, selection: Option<&str>) -> Self {
            let board = Board {
                items: vec![text_item(clipboard), text_item("second item")],
                selection: selection.map(str::to_owned),
                ..Board::default()
            };
            Self {
                board: Arc::new(Mutex::new(board)),
                accessible_selection: None,
                permission: Permission::Granted,
                focus: Arc::new(Mutex::new(FocusState::default())),
                after_wait: Mutex::new(None),
                copy_after_write: Arc::new(Mutex::new(None)),
                cancel_after_write: Arc::new(Mutex::new(None)),
                fail_writes: Arc::new(Mutex::new(false)),
            }
        }

        fn set_target(&self, app: FocusedApp, field: TextField) {
            *self.focus.lock().unwrap() = FocusState { app: Some(app), field: Some(field) };
        }

        fn change_target_after_wait(&self, app: FocusedApp, field: TextField) {
            *self.after_wait.lock().unwrap() = Some(FocusState { app: Some(app), field: Some(field) });
        }
    }

    impl Platform for FakePlatform {
        fn focused_app(&self) -> Option<FocusedApp> {
            self.focus.lock().unwrap().app
        }
        fn focused_text_field(&self) -> Option<TextField> {
            self.focus.lock().unwrap().field.clone()
        }
        fn read_text_field(&self, field: &TextField) -> Option<TextField> {
            self.focus.lock().unwrap().field.as_ref().filter(|current| current.token == field.token).cloned()
        }
        fn is_own_app(&self, _app: FocusedApp) -> bool {
            false
        }
        fn activate(&self, _app: FocusedApp) -> bool {
            true
        }
        fn selected_text(&self) -> Option<String> {
            self.accessible_selection.clone()
        }
        fn wait_for_modifier_release(&self) {
            if let Some(focus) = self.after_wait.lock().unwrap().take() {
                *self.focus.lock().unwrap() = focus;
            }
        }
        fn send_edit_key(&self, key: EditKey) -> Result<(), PlatformError> {
            let mut board = self.board.lock().unwrap();
            match key {
                EditKey::Copy => {
                    if let Some(selection) = board.selection.clone() {
                        board.items = vec![text_item(&selection)];
                        board.count += 1;
                    }
                }
                EditKey::Paste => {
                    let item = board.items.first().cloned().unwrap_or_default();
                    let text = String::from_utf8(item.representations[0].1.clone()).unwrap();
                    board.pasted.push(text);
                }
            }
            Ok(())
        }
        fn clipboard(&self) -> Result<Box<dyn Clipboard>, PlatformError> {
            Ok(Box::new(FakeClipboard(
                self.board.clone(),
                self.copy_after_write.clone(),
                self.cancel_after_write.clone(),
                self.fail_writes.clone(),
            )))
        }
        fn accessibility(&self) -> Permission {
            self.permission
        }
        fn request_accessibility(&self) {}
        fn open_privacy_settings(&self, _pane: PrivacyPane) -> bool {
            false
        }
    }

    #[test]
    fn uses_the_selection_of_the_read_field_first() {
        let platform = FakePlatform::new("kept", Some("copied"));
        let field = TextField {
            value: "He go to school.".into(),
            selection: Some((3, 2)),
            frame: None,
            editable: true,
            token: 1,
            slice: None,
            #[cfg(target_os = "macos")]
            lease: None,
        };
        assert_eq!(capture(&platform, Some(&field)).unwrap(), "go");
        // Unknown, empty or out-of-range selections fall through to the app.
        for selection in [None, Some((0, 0)), Some((100, 2))] {
            let field = TextField { selection, ..field.clone() };
            assert_eq!(capture(&platform, Some(&field)).unwrap(), "copied");
        }
        assert_eq!(selected_range("héllo", Some((1, 1))), Some("é".into()));
    }

    fn target_field(value: &str, selection: Option<(usize, usize)>, editable: bool, token: u64) -> TextField {
        TextField {
            value: value.into(),
            selection,
            frame: None,
            editable,
            token,
            slice: None,
            #[cfg(target_os = "macos")]
            lease: None,
        }
    }

    fn clipboard_text(platform: &FakePlatform) -> Option<String> {
        let board = platform.board.lock().unwrap();
        let item = board.items.first()?;
        String::from_utf8(item.representations.first()?.1.clone()).ok()
    }

    #[test]
    fn changed_app_or_field_after_modifier_wait_copies_transcript_to_clipboard() {
        let platform = FakePlatform::new("kept", None);
        let app = FocusedApp { pid: 20 };
        platform.set_target(app, target_field("draft", Some((5, 0)), true, 1));
        let target = capture_delivery_target(&platform).unwrap();
        platform.change_target_after_wait(FocusedApp { pid: 21 }, target_field("other", Some((5, 0)), true, 2));

        let result = deliver_to_target(&platform, Some(&target), "finished text");

        assert_eq!(result, DeliveryOutcome::Copied { reason: CopyReason::TargetChanged });
        assert!(platform.board.lock().unwrap().pasted.is_empty());
        assert_eq!(clipboard_text(&platform).as_deref(), Some("finished text"));
    }

    #[test]
    fn moved_caret_or_changed_field_value_is_not_overwritten() {
        let platform = FakePlatform::new("kept", None);
        let app = FocusedApp { pid: 20 };
        platform.set_target(app, target_field("draft", Some((5, 0)), true, 1));
        let target = capture_delivery_target(&platform).unwrap();
        platform.set_target(app, target_field("draft", Some((2, 0)), true, 1));

        assert!(matches!(
            deliver_to_target(&platform, Some(&target), "finished text"),
            DeliveryOutcome::Copied { reason: CopyReason::TargetChanged }
        ));
        assert!(platform.board.lock().unwrap().pasted.is_empty());
        assert_eq!(clipboard_text(&platform).as_deref(), Some("finished text"));

        let changed_value = FakePlatform::new("kept", None);
        changed_value.set_target(app, target_field("draft", Some((5, 0)), true, 2));
        let value_target = capture_delivery_target(&changed_value).unwrap();
        changed_value.set_target(app, target_field("edited draft", Some((5, 0)), true, 2));
        assert!(matches!(
            deliver_to_target(&changed_value, Some(&value_target), "finished text"),
            DeliveryOutcome::Copied { reason: CopyReason::TargetChanged }
        ));
        assert!(changed_value.board.lock().unwrap().pasted.is_empty());

        let changed_field = FakePlatform::new("kept", None);
        changed_field.set_target(app, target_field("draft", Some((5, 0)), true, 3));
        let field_target = capture_delivery_target(&changed_field).unwrap();
        changed_field.set_target(app, target_field("draft", Some((5, 0)), true, 4));
        assert!(matches!(
            deliver_to_target(&changed_field, Some(&field_target), "finished text"),
            DeliveryOutcome::Copied { reason: CopyReason::TargetChanged }
        ));
        assert!(changed_field.board.lock().unwrap().pasted.is_empty());
    }

    #[test]
    fn a_newer_clipboard_copy_is_neither_pasted_over_nor_restored_away() {
        let platform = FakePlatform::new("kept", None);
        let app = FocusedApp { pid: 20 };
        platform.set_target(app, target_field("draft", Some((5, 0)), true, 1));
        let target = capture_delivery_target(&platform).unwrap();
        *platform.copy_after_write.lock().unwrap() = Some("newer copy".into());

        assert_eq!(
            deliver_to_target(&platform, Some(&target), "finished text"),
            DeliveryOutcome::CopyFailed { reason: CopyReason::ClipboardChanged }
        );
        assert!(platform.board.lock().unwrap().pasted.is_empty());
        assert_eq!(clipboard_text(&platform).as_deref(), Some("newer copy"));
    }

    #[test]
    fn a_newer_copy_survives_when_the_delivery_target_changes() {
        let platform = FakePlatform::new("kept", None);
        let app = FocusedApp { pid: 20 };
        platform.set_target(app, target_field("draft", Some((5, 0)), true, 1));
        let target = capture_delivery_target(&platform).unwrap();
        platform.change_target_after_wait(FocusedApp { pid: 21 }, target_field("other", Some((5, 0)), true, 2));
        *platform.copy_after_write.lock().unwrap() = Some("newer copy".into());

        assert_eq!(
            deliver_to_target(&platform, Some(&target), "finished text"),
            DeliveryOutcome::CopyFailed { reason: CopyReason::ClipboardChanged }
        );
        assert!(platform.board.lock().unwrap().pasted.is_empty());
        assert_eq!(clipboard_text(&platform).as_deref(), Some("newer copy"));
    }

    #[test]
    fn cancellation_during_target_change_restores_the_original_clipboard() {
        let platform = FakePlatform::new("kept", None);
        let app = FocusedApp { pid: 20 };
        platform.set_target(app, target_field("draft", Some((5, 0)), true, 1));
        let target = capture_delivery_target(&platform).unwrap();
        platform.change_target_after_wait(FocusedApp { pid: 21 }, target_field("other", Some((5, 0)), true, 2));
        *platform.cancel_after_write.lock().unwrap() = Some(target.clone());
        let original = platform.board.lock().unwrap().items.clone();

        assert_eq!(
            deliver_to_target(&platform, Some(&target), "cancelled text"),
            DeliveryOutcome::Suppressed { reason: CopyReason::Cancelled }
        );
        assert!(platform.board.lock().unwrap().pasted.is_empty());
        assert_eq!(platform.board.lock().unwrap().items, original);
    }

    #[test]
    fn cancellation_during_target_change_preserves_a_newer_clipboard_copy() {
        let platform = FakePlatform::new("kept", None);
        let app = FocusedApp { pid: 20 };
        platform.set_target(app, target_field("draft", Some((5, 0)), true, 1));
        let target = capture_delivery_target(&platform).unwrap();
        platform.change_target_after_wait(FocusedApp { pid: 21 }, target_field("other", Some((5, 0)), true, 2));
        *platform.copy_after_write.lock().unwrap() = Some("newer copy".into());
        *platform.cancel_after_write.lock().unwrap() = Some(target.clone());

        assert_eq!(
            deliver_to_target(&platform, Some(&target), "cancelled text"),
            DeliveryOutcome::Suppressed { reason: CopyReason::Cancelled }
        );
        assert!(platform.board.lock().unwrap().pasted.is_empty());
        assert_eq!(clipboard_text(&platform).as_deref(), Some("newer copy"));
    }

    #[test]
    fn protected_fields_cancelled_results_and_duplicate_finals_remain_safe() {
        let protected = FakePlatform::new("kept", None);
        protected.set_target(FocusedApp { pid: 20 }, target_field("secret", Some((0, 0)), false, 1));
        assert!(capture_delivery_target(&protected).is_none());
        assert_eq!(
            deliver_to_target(&protected, None, "finished text"),
            DeliveryOutcome::Copied { reason: CopyReason::NoSafeTarget }
        );
        assert_eq!(
            clipboard_text(&protected).as_deref(),
            Some("finished text"),
            "the no-target completion path must copy the final text before reporting success"
        );

        let mut no_permission = FakePlatform::new("kept", None);
        no_permission.permission = Permission::Missing;
        no_permission.set_target(FocusedApp { pid: 20 }, target_field("draft", Some((5, 0)), true, 4));
        assert!(capture_delivery_target(&no_permission).is_none());

        for selection in [None, Some((99, 0))] {
            let unknown_caret = FakePlatform::new("kept", None);
            unknown_caret.set_target(FocusedApp { pid: 21 }, target_field("draft", selection, true, 6));
            assert!(capture_delivery_target(&unknown_caret).is_none());
            assert!(matches!(
                deliver_to_target(&unknown_caret, None, "finished text"),
                DeliveryOutcome::Copied { reason: CopyReason::NoSafeTarget }
            ));
        }

        let cancelled = FakePlatform::new("kept", None);
        cancelled.set_target(FocusedApp { pid: 20 }, target_field("draft", Some((5, 0)), true, 2));
        let cancelled_target = capture_delivery_target(&cancelled).unwrap();
        cancelled_target.cancel();
        assert!(matches!(
            deliver_to_target(&cancelled, Some(&cancelled_target), "cancelled text"),
            DeliveryOutcome::Suppressed { reason: CopyReason::Cancelled }
        ));
        assert!(cancelled.board.lock().unwrap().pasted.is_empty());

        let cancelled_during_delivery = FakePlatform::new("kept", None);
        cancelled_during_delivery.set_target(FocusedApp { pid: 20 }, target_field("draft", Some((5, 0)), true, 5));
        let target_during_delivery = capture_delivery_target(&cancelled_during_delivery).unwrap();
        *cancelled_during_delivery.cancel_after_write.lock().unwrap() = Some(target_during_delivery.clone());
        assert!(matches!(
            deliver_to_target(&cancelled_during_delivery, Some(&target_during_delivery), "cancelled late"),
            DeliveryOutcome::Suppressed { reason: CopyReason::Cancelled }
        ));
        assert!(cancelled_during_delivery.board.lock().unwrap().pasted.is_empty());
        assert_eq!(clipboard_text(&cancelled_during_delivery).as_deref(), Some("kept"));

        let cancelled_without_target = FakePlatform::new("kept", None);
        let cancelled = AtomicBool::new(true);
        assert_eq!(
            deliver_to_target_cancellable(&cancelled_without_target, None, "cancelled text", Some(&cancelled)),
            DeliveryOutcome::Suppressed { reason: CopyReason::Cancelled }
        );
        assert_eq!(clipboard_text(&cancelled_without_target).as_deref(), Some("kept"));

        let delivered = FakePlatform::new("kept", None);
        delivered.set_target(FocusedApp { pid: 20 }, target_field("draft", Some((5, 0)), true, 3));
        let delivery_target = capture_delivery_target(&delivered).unwrap();
        assert_eq!(deliver_to_target(&delivered, Some(&delivery_target), "once"), DeliveryOutcome::Inserted);
        assert!(matches!(
            deliver_to_target(&delivered, Some(&delivery_target), "once"),
            DeliveryOutcome::Suppressed { reason: CopyReason::AlreadyDelivered }
        ));
        assert_eq!(delivered.board.lock().unwrap().pasted, vec!["once"]);
    }

    #[test]
    fn empty_final_never_replaces_an_existing_selection() {
        let platform = FakePlatform::new("kept", None);
        let app = FocusedApp { pid: 20 };
        platform.set_target(app, target_field("existing words", Some((0, 14)), true, 8));
        platform.board.lock().unwrap().selection = Some("existing words".into());
        let target = capture_delivery_target(&platform).unwrap();

        assert_eq!(
            deliver_to_target(&platform, Some(&target), " \n\t "),
            DeliveryOutcome::Suppressed { reason: CopyReason::EmptyText }
        );
        assert!(platform.board.lock().unwrap().pasted.is_empty());
        assert_eq!(clipboard_text(&platform).as_deref(), Some("kept"));
    }

    #[test]
    fn clipboard_failure_never_reports_a_copy() {
        let platform = FakePlatform::new("kept", None);
        *platform.fail_writes.lock().unwrap() = true;

        assert_eq!(
            deliver_to_target(&platform, None, "finished text"),
            DeliveryOutcome::CopyFailed { reason: CopyReason::ClipboardUnavailable }
        );
        assert_eq!(clipboard_text(&platform).as_deref(), Some("kept"));
    }

    #[test]
    fn prefers_the_accessibility_selection() {
        let mut platform = FakePlatform::new("kept", Some("copied"));
        platform.accessible_selection = Some("from AX".into());
        assert_eq!(capture(&platform, None).unwrap(), "from AX");
        assert_eq!(platform.board.lock().unwrap().count, 0, "clipboard untouched");
    }

    #[test]
    fn copies_through_the_clipboard_and_restores_every_item() {
        let platform = FakePlatform::new("kept", Some("He go home."));
        assert_eq!(copy_through_clipboard(&platform, Duration::from_millis(200)).unwrap(), "He go home.");
        let board = platform.board.lock().unwrap();
        assert_eq!(board.items, vec![text_item("kept"), text_item("second item")]);
    }

    #[test]
    fn reports_an_empty_selection_and_still_restores() {
        let platform = FakePlatform::new("kept", None);
        assert_eq!(copy_through_clipboard(&platform, Duration::from_millis(100)), Err(CaptureError::NothingSelected));
        assert_eq!(platform.board.lock().unwrap().items[0], text_item("kept"));
    }

    #[test]
    fn asks_for_permission_before_touching_anything() {
        let mut platform = FakePlatform::new("kept", Some("text"));
        platform.permission = Permission::Missing;
        assert_eq!(capture(&platform, None), Err(CaptureError::PermissionNeeded));
        assert_eq!(platform.board.lock().unwrap().count, 0);
    }

    #[test]
    fn check_capture_uses_accessibility_granted_while_gloss_runs() {
        let mut platform = FakePlatform::new("kept", Some("clipboard text"));
        platform.permission = Permission::Missing;
        platform.accessible_selection = Some("selected text".into());
        assert_eq!(capture(&platform, None), Err(CaptureError::PermissionNeeded));

        platform.permission = Permission::Granted;
        assert_eq!(capture(&platform, None).unwrap(), "selected text");
        assert_eq!(platform.board.lock().unwrap().count, 0);
    }

    #[test]
    fn pastes_and_restores_the_clipboard() {
        let platform = FakePlatform::new("kept", None);
        insert_with(&platform, "He went home.", Duration::ZERO).unwrap();
        let board = platform.board.lock().unwrap();
        assert_eq!(board.pasted, vec!["He went home.".to_string()]);
        assert_eq!(board.items, vec![text_item("kept"), text_item("second item")]);
    }
}
