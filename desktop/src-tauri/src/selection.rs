//! Taking the selected text from the focused app and putting text back, built
//! on the platform traits. The clipboard is borrowed only for a moment and
//! restored afterwards.

use std::borrow::Cow;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use crate::platform::{DictationAccess, EditKey, FocusedApp, Permission, Platform, PlatformError, TextField};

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

/// The app, and its editable field when the app exposes one, that had focus
/// when a recording began. Clones share one cancellation and delivery claim
/// for that recording.
#[derive(Clone)]
pub struct DeliveryTarget {
    app: FocusedApp,
    field: Option<TextField>,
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
            .as_ref()
            .and_then(|field| field.frame)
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

/// Captures the app that has focus when a recording begins. Like other
/// dictation apps, gloss pastes into that app even when it exposes no
/// editable field: Chromium and Electron apps (browsers, chat apps) often
/// report their web fields as not editable. Password fields and gloss's own
/// windows remain Copy-only.
#[cfg(test)]
pub fn capture_delivery_target(platform: &dyn Platform) -> Option<DeliveryTarget> {
    capture_delivery_decision(platform).ok()
}

/// Why dictation has no paste target and falls back to copy only. Carries
/// no field text, only the kind of reason.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NoTarget {
    AccessibilityMissing,
    PrivacyDenied(&'static str),
    SecureField,
    NoFocusedApp,
    OwnApp,
    FocusChanged,
}

impl NoTarget {
    pub fn describe(self) -> String {
        match self {
            Self::AccessibilityMissing => "accessibility permission missing".into(),
            Self::PrivacyDenied(kind) => format!("privacy denial ({kind})"),
            Self::SecureField => "secure field (password)".into(),
            Self::NoFocusedApp => "no app in front".into(),
            Self::OwnApp => "gloss's own window".into(),
            Self::FocusChanged => "focus changed during capture".into(),
        }
    }
}

/// Like `capture_delivery_target`, with the reason when there is no target.
/// Delivery is blocked only by a privacy denial or a positively identified
/// secure field; an unknown focus or a large ordinary editor is not
/// evidence of a password field.
pub fn capture_delivery_decision(platform: &dyn Platform) -> Result<DeliveryTarget, NoTarget> {
    if platform.accessibility() == Permission::Missing {
        return Err(NoTarget::AccessibilityMissing);
    }
    match platform.dictation_access() {
        DictationAccess::Denied(kind) => return Err(NoTarget::PrivacyDenied(kind)),
        DictationAccess::SecureField => return Err(NoTarget::SecureField),
        DictationAccess::Allowed => {}
    }
    let app = platform.focused_app().ok_or(NoTarget::NoFocusedApp)?;
    if platform.is_own_app(app) {
        return Err(NoTarget::OwnApp);
    }
    // The system drops such a paste without an error; the words would be lost.
    if platform.paste_blocked(app) {
        return Err(NoTarget::AccessibilityMissing);
    }
    let field = platform.focused_text_field().filter(|field| field.editable && valid_target_selection(field));
    if platform.focused_app() != Some(app) {
        return Err(NoTarget::FocusChanged);
    }
    Ok(DeliveryTarget { app, field, state: Arc::new(Mutex::new(DeliveryState::default())) })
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

    // Context belongs to the caret after the modifier wait, not to the field
    // captured when recording began. Unreadable web fields keep the transcript.
    let paste_text =
        if target_is_current(platform, target) { dictation_text_at_caret(platform, text) } else { Cow::Borrowed(text) };
    let mut clipboard = match platform.clipboard() {
        Ok(clipboard) => clipboard,
        Err(_) => return copy_fallback(platform, Some(target), cancelled, text, CopyReason::PasteFailed),
    };
    let saved = clipboard.snapshot();
    let wrote = clipboard.write_text(&paste_text, true);
    let written = clipboard.change_count();
    if !wrote {
        restore_if_unchanged(clipboard.as_mut(), saved, written, &paste_text);
        return copy_fallback(platform, Some(target), cancelled, text, CopyReason::PasteFailed);
    }

    if !target_is_current(platform, target) {
        if is_cancelled(Some(target), cancelled) {
            restore_if_unchanged(clipboard.as_mut(), saved, written, &paste_text);
            return DeliveryOutcome::Suppressed { reason: CopyReason::Cancelled };
        }
        return if clipboard_still_contains(clipboard.as_mut(), written, &paste_text) {
            // The final text is already available to paste. Keep it instead
            // of restoring and rewriting the clipboard, which could erase a
            // newer copy made while the target was changing.
            if paste_text.as_ref() != text {
                // The added boundary belongs only to this paste. A copy-only
                // result keeps the original transcript for any other target.
                restore_if_unchanged(clipboard.as_mut(), saved, written, &paste_text);
                copy_fallback(platform, Some(target), cancelled, text, CopyReason::TargetChanged)
            } else {
                DeliveryOutcome::Copied { reason: CopyReason::TargetChanged }
            }
        } else {
            DeliveryOutcome::CopyFailed { reason: CopyReason::ClipboardChanged }
        };
    }
    if !clipboard_still_contains(clipboard.as_mut(), written, &paste_text) {
        return DeliveryOutcome::CopyFailed { reason: CopyReason::ClipboardChanged };
    }

    let pasted = {
        let state = target.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if state.cancelled { None } else { Some(platform.send_dictation_paste()) }
    };
    let Some(pasted) = pasted else {
        restore_if_unchanged(clipboard.as_mut(), saved, written, &paste_text);
        return DeliveryOutcome::Suppressed { reason: CopyReason::Cancelled };
    };
    sleep(PASTE_SETTLE);
    restore_if_unchanged(clipboard.as_mut(), saved, written, &paste_text);
    if is_cancelled(Some(target), cancelled) {
        DeliveryOutcome::Suppressed { reason: CopyReason::Cancelled }
    } else if pasted.is_err() {
        copy_fallback(platform, Some(target), cancelled, text, CopyReason::PasteFailed)
    } else {
        DeliveryOutcome::Inserted
    }
}

/// The text goes where the person's caret is now, as long as the app they
/// dictated into is still in front and the focus is not a password field.
/// Words typed or a caret moved during dictation do not turn a paste into a
/// copy: other dictation apps paste at the current caret too.
fn target_is_current(platform: &dyn Platform, target: &DeliveryTarget) -> bool {
    !platform.dictation_access().blocks_delivery()
        && platform.focused_app() == Some(target.app)
        && !platform.is_own_app(target.app)
}

/// Adds only the missing left boundary; the final transcript remains unchanged
/// for clipboard fallback. A selected range or partial field is not a caret.
fn dictation_text_at_caret<'a>(platform: &dyn Platform, text: &'a str) -> Cow<'a, str> {
    let unchanged = || Cow::Borrowed(text);
    let Some(field) = platform.focused_text_field() else { return unchanged() };
    if !field.editable || field.slice.is_some() {
        return unchanged();
    }
    let Some((location, 0)) = field.selection else { return unchanged() };
    let Some(Some(previous)) = character_before_caret(&field.value, location) else { return unchanged() };
    let Some(first) = text.chars().next() else { return unchanged() };
    if previous.is_whitespace()
        || matches!(previous, '(' | '[' | '{' | '"' | '\'' | '\u{201c}' | '\u{2018}')
        || first.is_whitespace()
        || first.is_ascii_punctuation()
        || matches!(first, '\u{00ab}' | '\u{00bb}' | '\u{2010}'..='\u{2027}' | '\u{2030}'..='\u{205e}' | '\u{3001}'..='\u{303f}' | '\u{ff01}'..='\u{ff0f}' | '\u{ff1a}'..='\u{ff20}' | '\u{ff3b}'..='\u{ff40}' | '\u{ff5b}'..='\u{ff65}')
    {
        return unchanged();
    }
    Cow::Owned(format!(" {text}"))
}

/// Distinguishes the start of a field from an invalid UTF-16 caret, including
/// a caret inside a surrogate pair. No lossy decoding may invent a boundary.
fn character_before_caret(value: &str, location: usize) -> Option<Option<char>> {
    let mut offset = 0;
    let mut previous = None;
    for character in value.chars() {
        if offset == location {
            return Some(previous);
        }
        offset += character.len_utf16();
        if location < offset {
            return None;
        }
        previous = Some(character);
    }
    (offset == location).then_some(previous)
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
    if !platform.writing_access_allowed() || platform.focused_field_is_secure() {
        return Err(CaptureError::NothingSelected);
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
    if !platform.writing_access_allowed() || platform.focused_field_is_secure() {
        return Err(CaptureError::NothingSelected);
    }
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
        if changed {
            if !platform.writing_access_allowed() {
                break;
            }
            if let Some(text) = clipboard.read_text().filter(|text| !text.is_empty()) {
                copied = Some(text);
                break;
            }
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
    if !platform.writing_access_allowed() {
        return Err(PlatformError::Keystroke);
    }
    let mut clipboard = platform.clipboard()?;
    let saved = clipboard.snapshot();
    if !clipboard.write_text(text, true) {
        clipboard.restore(saved);
        return Err(PlatformError::Clipboard);
    }
    let written = clipboard.change_count();
    let result = if platform.writing_access_allowed() {
        platform.send_edit_key(EditKey::Paste)
    } else {
        Err(PlatformError::Keystroke)
    };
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
        secure: Arc<Mutex<bool>>,
        text_access: bool,
        writing_owned_pid: Option<i32>,
        blocked_pid: Option<i32>,
        field_reads: std::sync::atomic::AtomicUsize,
        selection_reads: std::sync::atomic::AtomicUsize,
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
                secure: Arc::new(Mutex::new(false)),
                text_access: true,
                writing_owned_pid: None,
                blocked_pid: None,
                field_reads: std::sync::atomic::AtomicUsize::new(0),
                selection_reads: std::sync::atomic::AtomicUsize::new(0),
            }
        }

        fn set_target(&self, app: FocusedApp, field: TextField) {
            *self.focus.lock().unwrap() = FocusState { app: Some(app), field: Some(field) };
        }

        fn change_target_after_wait(&self, app: FocusedApp, field: TextField) {
            *self.after_wait.lock().unwrap() = Some(FocusState { app: Some(app), field: Some(field) });
        }

        fn post_key(&self, key: EditKey) -> Result<(), PlatformError> {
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
    }

    impl Platform for FakePlatform {
        fn focused_app(&self) -> Option<FocusedApp> {
            self.focus.lock().unwrap().app
        }
        fn app_blocked(&self, app: FocusedApp) -> bool {
            self.permission == Permission::Missing || self.blocked_pid == Some(app.pid)
        }
        fn text_access_allowed(&self) -> bool {
            self.text_access
        }
        fn writing_access_allowed(&self) -> bool {
            self.text_access_allowed()
                && self.writing_owned_pid.is_none_or(|pid| self.focused_app() != Some(FocusedApp { pid }))
        }
        fn dictation_access(&self) -> DictationAccess {
            if !self.text_access {
                DictationAccess::Denied("secure input")
            } else if *self.secure.lock().unwrap() {
                DictationAccess::SecureField
            } else {
                DictationAccess::Allowed
            }
        }
        fn focused_text_field(&self) -> Option<TextField> {
            self.field_reads.fetch_add(1, Ordering::SeqCst);
            self.focus.lock().unwrap().field.clone()
        }
        fn read_text_field(&self, field: &TextField) -> Option<TextField> {
            self.focus.lock().unwrap().field.as_ref().filter(|current| current.token == field.token).cloned()
        }
        fn is_own_app(&self, _app: FocusedApp) -> bool {
            false
        }
        fn focused_field_is_secure(&self) -> bool {
            *self.secure.lock().unwrap()
        }
        fn activate(&self, _app: FocusedApp) -> bool {
            true
        }
        fn selected_text(&self) -> Option<String> {
            self.selection_reads.fetch_add(1, Ordering::SeqCst);
            self.accessible_selection.clone()
        }
        fn wait_for_modifier_release(&self) {
            if let Some(focus) = self.after_wait.lock().unwrap().take() {
                *self.focus.lock().unwrap() = focus;
            }
        }
        fn send_dictation_paste(&self) -> Result<(), PlatformError> {
            // Mirrors the real adapter: the dictation gate, not the strict one.
            if self.dictation_access().blocks_delivery() {
                return Err(PlatformError::Keystroke);
            }
            self.post_key(EditKey::Paste)
        }
        fn send_edit_key(&self, key: EditKey) -> Result<(), PlatformError> {
            // Mirrors the real adapter: the final keystroke needs strict access.
            if !self.text_access_allowed() {
                return Err(PlatformError::Keystroke);
            }
            self.post_key(key)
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
            dom_backed: false,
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
            dom_backed: false,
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
    fn moved_caret_edited_value_or_another_field_in_the_same_app_still_pastes() {
        let app = FocusedApp { pid: 20 };
        for current in [
            target_field("draft", Some((2, 0)), true, 1),
            target_field("edited draft", Some((5, 0)), true, 1),
            target_field("draft", Some((5, 0)), true, 4),
        ] {
            let platform = FakePlatform::new("kept", None);
            platform.set_target(app, target_field("draft", Some((5, 0)), true, 1));
            let target = capture_delivery_target(&platform).unwrap();
            platform.set_target(app, current);

            assert_eq!(deliver_to_target(&platform, Some(&target), "finished text"), DeliveryOutcome::Inserted);
            assert_eq!(platform.board.lock().unwrap().pasted, vec![" finished text"]);
            assert_eq!(clipboard_text(&platform).as_deref(), Some("kept"));
        }
    }

    #[test]
    fn web_fields_that_report_no_editable_field_still_get_the_paste() {
        let app = FocusedApp { pid: 30 };
        for field in [
            target_field("", Some((0, 0)), false, 1),
            target_field("draft", None, true, 2),
            target_field("draft", Some((99, 0)), true, 3),
        ] {
            let platform = FakePlatform::new("kept", None);
            platform.set_target(app, field);
            let target = capture_delivery_target(&platform).expect("the focused app is a paste target");
            assert!(target.presentation_anchor().is_none());

            assert_eq!(deliver_to_target(&platform, Some(&target), "spoken words"), DeliveryOutcome::Inserted);
            assert_eq!(platform.board.lock().unwrap().pasted, vec!["spoken words"]);
        }
    }

    #[test]
    fn an_unknown_focus_is_not_a_password_field() {
        // An unclassified focus and an ordinary editor both get the paste:
        // only a system security surface, secure input or a secure focused
        // element denies.
        let platform = FakePlatform::new("kept", None);
        platform.set_target(FocusedApp { pid: 40 }, target_field("", None, false, 1));
        let target = capture_delivery_decision(&platform).expect("an unknown focus is not a secure field");
        assert_eq!(deliver_to_target(&platform, Some(&target), "spoken words"), DeliveryOutcome::Inserted);
        assert_eq!(platform.board.lock().unwrap().pasted, vec!["spoken words"]);

        let mut secure_input = FakePlatform::new("kept", None);
        secure_input.text_access = false;
        secure_input.set_target(FocusedApp { pid: 40 }, target_field("", None, false, 1));
        assert_eq!(capture_delivery_decision(&secure_input).err(), Some(NoTarget::PrivacyDenied("secure input")));
    }

    #[test]
    fn no_target_reasons_are_reported_without_field_text() {
        let mut protected = FakePlatform::new("kept", None);
        protected.text_access = false;
        protected.set_target(FocusedApp { pid: 20 }, target_field("secret words", Some((0, 0)), true, 1));
        assert_eq!(capture_delivery_decision(&protected).err(), Some(NoTarget::PrivacyDenied("secure input")));

        let secure = FakePlatform::new("kept", None);
        secure.set_target(FocusedApp { pid: 20 }, target_field("secret words", Some((0, 0)), true, 1));
        *secure.secure.lock().unwrap() = true;
        let reason = capture_delivery_decision(&secure).err().unwrap();
        assert_eq!(reason, NoTarget::SecureField);
        assert!(!reason.describe().contains("secret words"));

        let nothing = FakePlatform::new("kept", None);
        assert_eq!(capture_delivery_decision(&nothing).err(), Some(NoTarget::NoFocusedApp));
    }

    #[test]
    fn a_password_field_is_never_a_paste_target() {
        let platform = FakePlatform::new("kept", None);
        platform.set_target(FocusedApp { pid: 20 }, target_field("draft", Some((5, 0)), true, 1));
        *platform.secure.lock().unwrap() = true;
        assert!(capture_delivery_target(&platform).is_none());

        let moved_to_password = FakePlatform::new("kept", None);
        moved_to_password.set_target(FocusedApp { pid: 20 }, target_field("draft", Some((5, 0)), true, 1));
        let target = capture_delivery_target(&moved_to_password).unwrap();
        *moved_to_password.secure.lock().unwrap() = true;
        assert_eq!(
            deliver_to_target(&moved_to_password, Some(&target), "spoken words"),
            DeliveryOutcome::Copied { reason: CopyReason::TargetChanged }
        );
        assert!(moved_to_password.board.lock().unwrap().pasted.is_empty());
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
        *protected.secure.lock().unwrap() = true;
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

        // macOS drops a paste into an app it blocks without an error, so the
        // words must stay on the clipboard instead.
        let mut blocked = FakePlatform::new("kept", None);
        blocked.permission = Permission::Partial;
        blocked.blocked_pid = Some(20);
        blocked.set_target(FocusedApp { pid: 20 }, target_field("draft", Some((5, 0)), true, 4));
        assert_eq!(capture_delivery_decision(&blocked).err(), Some(NoTarget::AccessibilityMissing));
        blocked.blocked_pid = None;
        assert!(capture_delivery_target(&blocked).is_some());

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
        assert_eq!(delivered.board.lock().unwrap().pasted, vec![" once"]);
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
    fn browser_ownership_blocks_writing_capture_on_entry_and_after_the_modifier_wait() {
        let mut platform = FakePlatform::new("kept", Some("selected in the browser"));
        let browser = FocusedApp { pid: 20 };
        let other_app = FocusedApp { pid: 21 };
        let field = target_field("test.", Some((5, 0)), true, 1);
        platform.writing_owned_pid = Some(browser.pid);
        platform.set_target(browser, field.clone());
        assert_eq!(capture(&platform, None), Err(CaptureError::NothingSelected));
        assert_eq!(platform.selection_reads.load(Ordering::SeqCst), 0);

        platform.set_target(other_app, field.clone());
        platform.change_target_after_wait(browser, field);
        assert_eq!(capture(&platform, None), Err(CaptureError::NothingSelected));
        assert_eq!(platform.board.lock().unwrap().count, 0, "no clipboard capture");
    }

    #[test]
    fn browser_ownership_blocks_writing_paste_and_allows_dictation_at_the_same_caret() {
        let mut platform = FakePlatform::new("kept", None);
        let browser = FocusedApp { pid: 20 };
        platform.writing_owned_pid = Some(browser.pid);
        platform.set_target(browser, target_field("test.", Some((5, 0)), true, 1));

        assert!(insert_with(&platform, "Writing correction", Duration::ZERO).is_err());
        assert!(platform.board.lock().unwrap().pasted.is_empty());
        let target = capture_delivery_target(&platform).unwrap();
        assert_eq!(deliver_to_target(&platform, Some(&target), "Dictated words"), DeliveryOutcome::Inserted);
        assert_eq!(platform.board.lock().unwrap().pasted, vec![" Dictated words"]);
        assert_eq!(clipboard_text(&platform).as_deref(), Some("kept"));
    }

    #[test]
    fn pastes_and_restores_the_clipboard() {
        let platform = FakePlatform::new("kept", None);
        insert_with(&platform, "He went home.", Duration::ZERO).unwrap();
        let board = platform.board.lock().unwrap();
        assert_eq!(board.pasted, vec!["He went home.".to_string()]);
        assert_eq!(board.items, vec![text_item("kept"), text_item("second item")]);
    }
    fn pasted_dictation(value: &str, selection: Option<(usize, usize)>, transcript: &str) -> Vec<String> {
        let platform = FakePlatform::new("kept", None);
        platform.set_target(FocusedApp { pid: 20 }, target_field(value, selection, true, 1));
        let target = capture_delivery_target(&platform).unwrap();
        assert_eq!(deliver_to_target(&platform, Some(&target), transcript), DeliveryOutcome::Inserted);
        assert_eq!(clipboard_text(&platform).as_deref(), Some("kept"));
        platform.board.lock().unwrap().pasted.clone()
    }

    #[test]
    fn dictation_adds_one_space_after_a_period() {
        assert_eq!(pasted_dictation("test.", Some((5, 0)), "This is"), vec![" This is"]);
    }

    #[test]
    fn dictation_does_not_duplicate_spaces_or_line_breaks() {
        for value in ["test. ", "test.\n", "test.\t"] {
            assert_eq!(pasted_dictation(value, Some((value.len(), 0)), "This is"), vec!["This is"]);
        }
        assert_eq!(pasted_dictation("test.", Some((5, 0)), " This is"), vec![" This is"]);
    }

    #[test]
    fn dictation_at_the_start_of_an_empty_field_has_no_space() {
        assert_eq!(pasted_dictation("", Some((0, 0)), "This is"), vec!["This is"]);
    }

    #[test]
    fn dictation_starting_with_a_comma_has_no_space() {
        assert_eq!(pasted_dictation("test.", Some((5, 0)), ", and more"), vec![", and more"]);
        assert_eq!(pasted_dictation("test.", Some((5, 0)), "\u{2014}and more"), vec!["\u{2014}and more"]);
    }

    #[test]
    fn dictation_keeps_raw_text_when_the_field_cannot_be_read() {
        let platform = FakePlatform::new("kept", None);
        platform.set_target(FocusedApp { pid: 20 }, target_field("test.", Some((5, 0)), true, 1));
        let target = capture_delivery_target(&platform).unwrap();
        platform.focus.lock().unwrap().field = None;
        assert_eq!(deliver_to_target(&platform, Some(&target), "This is"), DeliveryOutcome::Inserted);
        assert_eq!(platform.board.lock().unwrap().pasted, vec!["This is"]);
    }

    #[test]
    fn dictation_does_not_add_a_space_after_an_opening_bracket_or_quote() {
        for value in ["(", "[", "{", "\"", "'", "\u{201c}", "\u{2018}"] {
            assert_eq!(pasted_dictation(value, Some((value.encode_utf16().count(), 0)), "This is"), vec!["This is"]);
        }
    }

    #[test]
    fn dictation_uses_utf16_caret_boundaries_without_lossy_surrogates() {
        assert_eq!(pasted_dictation("\u{1f600}", Some((2, 0)), "This is"), vec![" This is"]);
        assert_eq!(pasted_dictation("\u{1f600}", Some((1, 0)), "This is"), vec!["This is"]);
        assert_eq!(pasted_dictation("\u{1f600} ", Some((3, 0)), "This is"), vec!["This is"]);
    }

    #[test]
    fn dictation_spacing_uses_the_caret_after_the_modifier_wait() {
        for (value, caret, expected) in [("test.", 5, " This is"), ("test. ", 6, "This is")] {
            let platform = FakePlatform::new("kept", None);
            let app = FocusedApp { pid: 20 };
            platform.set_target(app, target_field("", Some((0, 0)), true, 1));
            let target = capture_delivery_target(&platform).unwrap();
            platform.change_target_after_wait(app, target_field(value, Some((caret, 0)), true, 2));
            assert_eq!(deliver_to_target(&platform, Some(&target), "This is"), DeliveryOutcome::Inserted);
            assert_eq!(platform.board.lock().unwrap().pasted, vec![expected]);
        }
    }

    #[test]
    fn dictation_keeps_raw_text_for_invalid_partial_or_selected_context() {
        for field in [
            target_field("test.", None, true, 1),
            target_field("test.", Some((99, 0)), true, 1),
            target_field("test.", Some((5, 0)), false, 1),
            target_field("test.", Some((1, 2)), true, 1),
            TextField { slice: Some(100), ..target_field("test.", Some((5, 0)), true, 1) },
        ] {
            let platform = FakePlatform::new("kept", None);
            platform.set_target(FocusedApp { pid: 20 }, field);
            let target = capture_delivery_target(&platform).unwrap();
            assert_eq!(deliver_to_target(&platform, Some(&target), "This is"), DeliveryOutcome::Inserted);
            assert_eq!(platform.board.lock().unwrap().pasted, vec!["This is"]);
        }
    }

    #[test]
    fn denied_surfaces_never_capture_a_field_or_a_cached_selection() {
        let mut platform = FakePlatform::new("kept", Some("do not copy"));
        let field = target_field("do not read", Some((0, 11)), true, 1);
        platform.set_target(FocusedApp { pid: 20 }, field.clone());
        platform.text_access = false;
        assert!(capture_delivery_target(&platform).is_none());
        assert_eq!(capture(&platform, Some(&field)), Err(CaptureError::NothingSelected));
        assert_eq!(copy_through_clipboard(&platform, COPY_TIMEOUT), Err(CaptureError::NothingSelected));
        assert_eq!(platform.field_reads.load(Ordering::SeqCst), 0);
        assert_eq!(platform.selection_reads.load(Ordering::SeqCst), 0);
        assert_eq!(clipboard_text(&platform).as_deref(), Some("kept"));
        assert_eq!(platform.board.lock().unwrap().count, 0);
    }

    #[test]
    fn a_secure_focus_never_reuses_a_cached_selection_or_copies() {
        let platform = FakePlatform::new("kept", Some("do not copy"));
        let field = target_field("do not read", Some((0, 11)), true, 1);
        platform.set_target(FocusedApp { pid: 20 }, field.clone());
        *platform.secure.lock().unwrap() = true;
        assert!(capture_delivery_target(&platform).is_none());
        assert_eq!(capture(&platform, Some(&field)), Err(CaptureError::NothingSelected));
        assert_eq!(copy_through_clipboard(&platform, COPY_TIMEOUT), Err(CaptureError::NothingSelected));
        assert_eq!(platform.field_reads.load(Ordering::SeqCst), 0);
        assert_eq!(platform.selection_reads.load(Ordering::SeqCst), 0);
        assert_eq!(platform.board.lock().unwrap().count, 0);
    }
}
