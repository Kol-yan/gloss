//! The few operating-system services the app needs, behind small traits so
//! each platform can be filled in separately. macOS has a native
//! implementation; Windows and Linux use the portable fallback for now.

#[cfg(target_os = "macos")]
pub mod events;
#[cfg(target_os = "macos")]
mod field_hint;
#[cfg(target_os = "macos")]
mod macos;

/// True while the system blocks keyboard event interception for secure entry.
pub fn secure_input_enabled() -> bool {
    #[cfg(target_os = "macos")]
    return macos::secure_input_enabled();
    #[cfg(not(target_os = "macos"))]
    false
}

/// macOS refuses the microphone, now. Cheap enough to ask while recording.
pub fn microphone_refused() -> bool {
    #[cfg(target_os = "macos")]
    return macos::microphone_access() == MicrophoneAccess::Missing;
    #[cfg(not(target_os = "macos"))]
    false
}
#[cfg(target_os = "macos")]
pub mod observer;
#[cfg(target_os = "macos")]
pub mod overlay;
#[cfg(target_os = "macos")]
pub mod panel;
pub mod privacy_gate;
#[cfg(target_os = "macos")]
mod text_edit;
#[cfg(target_os = "macos")]
pub(crate) mod window_list;
pub mod writing_guard;
#[cfg(target_os = "macos")]
pub(crate) use macos::{bundle_id, text_geometry};
#[cfg(target_os = "macos")]
pub(crate) use text_edit::new_text_edit_document;
#[cfg(not(target_os = "macos"))]
mod portable;

use std::sync::Arc;

/// An application that had keyboard focus, so it can get focus back after the
/// panel was used.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FocusedApp {
    pub pid: i32,
}

/// Small, bounded presentation details for the app captured at dictation start.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AppPresentation {
    pub name: Option<String>,
    pub icon_png_data_url: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EditKey {
    Copy,
    Paste,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Permission {
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    Granted,
    /// Only some apps are allowed (macOS 27.3 and newer let the person choose).
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    Partial,
    Missing,
    /// The platform does not ask for this permission.
    #[cfg_attr(target_os = "macos", allow(dead_code))]
    NotRequired,
}

impl Permission {
    /// Whether gloss may work in at least one app.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub fn works_somewhere(self) -> bool {
        matches!(self, Self::Granted | Self::Partial)
    }
}

/// What the system says about microphone access. Reading it never shows a
/// prompt; the first dictation asks (`request_microphone`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum MicrophoneAccess {
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    Granted,
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    Missing,
    /// The system has not asked yet.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    NotAsked,
    /// The platform does not ask for this permission.
    NotRequired,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PrivacyPane {
    Accessibility,
    Microphone,
}

#[derive(Debug, thiserror::Error)]
pub enum PlatformError {
    #[error("keystrokes could not be sent")]
    Keystroke,
    #[error("the clipboard is not available")]
    Clipboard,
}

/// One clipboard entry with all of its representations (plain text, rich
/// text, images…), so a temporary use of the clipboard can be undone.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ClipItem {
    pub representations: Vec<(String, Vec<u8>)>,
}

pub type ClipSnapshot = Vec<ClipItem>;

pub trait Clipboard {
    fn snapshot(&mut self) -> ClipSnapshot;
    fn restore(&mut self, snapshot: ClipSnapshot);
    fn clear(&mut self);
    fn read_text(&mut self) -> Option<String>;
    /// Writes plain text. A transient write is marked, where the platform
    /// supports it, so clipboard history tools skip it.
    fn write_text(&mut self, text: &str, transient: bool) -> bool;
    /// A counter that changes on every write, when the platform has one.
    fn change_count(&mut self) -> Option<i64>;
}

/// A text field another app exposes through Accessibility: the element
/// itself, what it holds, and where its selection is (UTF-16 text).
#[derive(Debug, Clone, PartialEq)]
pub struct TextField {
    /// The text right now, read from `AXValue` or `AXSelectedText` fallback.
    pub value: String,
    /// Selection as `(location, length)` in UTF-16 units, when known.
    pub selection: Option<(usize, usize)>,
    /// Top-left and size of the element on screen, in global points.
    pub frame: Option<(f64, f64, f64, f64)>,
    /// The element accepts typing (`AXEditable` or `AXValue` is settable).
    pub editable: bool,
    /// Placeholder for the platform to keep the element handle; opaque here.
    pub token: u64,
    /// `Some(start)` when only the part of a long text around what is on
    /// screen was read: `value` then begins at this UTF-16 offset of the
    /// field's text. Such a value must never be written back as the whole
    /// field.
    pub slice: Option<usize>,
    /// True when the element exposes a DOM class list (`AXDOMClassList`), as
    /// Chromium fields do. Only such fields can belong to the browser
    /// extension and only they need the bounded ownership recheck.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub dom_backed: bool,
    /// Shared native ownership keeps cloned watcher and panel targets alive.
    #[cfg(target_os = "macos")]
    pub(crate) lease: Option<Arc<macos::FieldLease>>,
}

/// Dictation's delivery verdict from the same privacy rules as text access.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DictationAccess {
    Allowed,
    /// A system security process or macOS secure input blocks delivery.
    Denied(&'static str),
    /// The focused element was positively identified as a password field.
    SecureField,
}

impl DictationAccess {
    pub fn blocks_delivery(self) -> bool {
        matches!(self, Self::Denied(_) | Self::SecureField)
    }
}

pub trait Platform: Send + Sync {
    fn focused_app(&self) -> Option<FocusedApp>;
    fn app_name(&self, _app: FocusedApp) -> Option<String> {
        None
    }
    /// Names of the regular apps currently running, for choosing one in
    /// Settings without typing its name. Empty where unsupported.
    fn running_app_names(&self) -> Vec<String> {
        Vec::new()
    }
    /// App metadata for a non-focusing dictation island. Portable backends
    /// return empty fields until they can provide native app presentation.
    fn app_presentation(&self, _app: FocusedApp) -> AppPresentation {
        AppPresentation::default()
    }
    /// The focused text field of the frontmost app, if it exposes one.
    /// Not implemented for the portable fallback (returns None).
    fn focused_text_field(&self) -> Option<TextField> {
        None
    }
    /// The drafting-only focus read for writing assistance (as-you-type,
    /// explicit checks, badges). Denies browsers owned by the gloss
    /// extension before any Accessibility probe; dictation keeps using
    /// `focused_text_field`, which never checks ownership. Defaults to the
    /// shared read so only platforms with an ownership registry override it.
    fn focused_writing_field(&self) -> Option<TextField> {
        self.focused_text_field()
    }
    /// Whether the extension owns the browser with this app identity right
    /// now. Read from the local ownership registry only, never through
    /// Accessibility, so it is safe while gloss's own window holds the key
    /// and for retained sources whose browser is no longer frontmost.
    fn writing_app_owned(&self, _app: FocusedApp) -> bool {
        false
    }

    /// Whether the current writing focus has the extension marker, after
    /// the privacy gate. Used only to explain a denied explicit check.
    fn writing_focus_owned(&self) -> bool {
        false
    }

    /// The registry verdict for a retained field's source, without reading it.
    fn writing_field_app_owned(&self, _field: &TextField) -> bool {
        false
    }
    /// Reads the same retained field even while the suggestion panel has focus.
    /// None means the target is gone or cannot be safely read.
    fn read_text_field(&self, _field: &TextField) -> Option<TextField> {
        None
    }
    /// Writes `text` into the field previously read as `field`, replacing the
    /// whole value or the field's own selection (see `selection`). False when
    /// the app does not accept it.
    fn write_field_text(&self, _field: &TextField, _text: &str) -> bool {
        false
    }
    /// Selects `[start, start + length)` (UTF-16 units) of the retained
    /// field, so one accepted fix replaces only its own span. False when
    /// the platform cannot select a range.
    fn select_field_range(&self, _field: &TextField, _start: usize, _length: usize) -> bool {
        false
    }
    /// Replaces the current selection of the retained field with `text`.
    /// False when the platform cannot write a selection.
    fn replace_field_selection(&self, _field: &TextField, _text: &str) -> bool {
        false
    }
    /// Reads the retained field again: its text and selection now. None
    /// when the target is gone or cannot be read safely.
    fn reread_text_field(&self, field: &TextField) -> Option<(String, Option<(usize, usize)>)> {
        self.read_text_field(field).map(|read| (read.value, read.selection))
    }
    /// True when the focused element of the frontmost app is a password
    /// field. Dictation never pastes there, even without a readable field.
    fn focused_field_is_secure(&self) -> bool {
        false
    }
    /// Whether Accessibility may observe or read the frontmost app right now.
    /// False when a system security process is frontmost, macOS secure input
    /// is on, or the focused element is a secure text field; every observer,
    /// probe and read path consults it first. Unknown focus and unknown apps
    /// are not denied, and the portable fallback allows.
    fn text_access_allowed(&self) -> bool {
        true
    }
    /// Whether dictation may paste into the focused surface. Uses the same
    /// privacy decision as `text_access_allowed`.
    fn dictation_access(&self) -> DictationAccess {
        if !self.text_access_allowed() {
            DictationAccess::Denied("text access denied")
        } else if self.focused_field_is_secure() {
            DictationAccess::SecureField
        } else {
            DictationAccess::Allowed
        }
    }
    /// Whether writing assistance (as-you-type checks, badges, underlines and
    /// explicit checks) may touch the frontmost surface right now. A browser
    /// field owned by the gloss extension is excluded even though dictation
    /// may still use `text_access_allowed` there. The portable fallback keeps
    /// the text-access answer.
    fn writing_access_allowed(&self) -> bool {
        self.text_access_allowed()
    }
    /// Whether an already-retained field may still be read or written. The
    /// native implementation rechecks that field's own ownership marker, not
    /// just whatever currently has focus. The portable fallback keeps the
    /// frontmost writing answer.
    fn writing_target_allowed(&self, _field: &TextField) -> bool {
        self.writing_access_allowed()
    }
    /// Forgets a field the app no longer uses, so its element is released.
    fn release_text_field(&self, _field: &TextField) {}
    fn is_own_app(&self, app: FocusedApp) -> bool;
    /// Gives focus back to `app`; true once it is frontmost again.
    fn activate(&self, app: FocusedApp) -> bool;
    /// The selection in the focused text field, read through the
    /// accessibility API. None when the app does not expose it.
    fn selected_text(&self) -> Option<String>;
    /// Waits briefly until the shortcut's modifier keys are up, so a
    /// synthesized Copy or Paste is not combined with them.
    fn wait_for_modifier_release(&self);
    fn send_edit_key(&self, key: EditKey) -> Result<(), PlatformError>;
    /// The paste keystroke of a dictation delivery. Checks `dictation_access`
    /// so the caller can distinguish a secure field from a missing target.
    fn send_dictation_paste(&self) -> Result<(), PlatformError> {
        self.send_edit_key(EditKey::Paste)
    }
    fn clipboard(&self) -> Result<Box<dyn Clipboard>, PlatformError>;
    /// Reading other apps' selections and sending keystrokes.
    fn accessibility(&self) -> Permission;
    /// Whether the system keeps gloss out of this one app.
    fn app_blocked(&self, _app: FocusedApp) -> bool {
        self.accessibility() == Permission::Missing
    }
    /// Whether a paste keystroke would not reach this app. The system reports
    /// no error for such a keystroke, so it has to be asked before.
    fn paste_blocked(&self, app: FocusedApp) -> bool {
        self.app_blocked(app)
    }
    /// Whether this system lets the person allow single apps, which gives its
    /// settings other names and more steps.
    fn access_per_app(&self) -> bool {
        false
    }
    /// Shows the system prompt that leads to the accessibility setting.
    fn request_accessibility(&self);
    /// Microphone access for dictation, read without asking.
    fn microphone(&self) -> MicrophoneAccess {
        MicrophoneAccess::NotRequired
    }
    /// Shows the system's question about the microphone. Returns at once;
    /// `microphone` tells the answer when there is one.
    fn request_microphone(&self) {}
    fn open_privacy_settings(&self, pane: PrivacyPane) -> bool;
}

pub fn current() -> Arc<dyn Platform> {
    #[cfg(target_os = "macos")]
    {
        Arc::new(macos::MacPlatform)
    }
    #[cfg(not(target_os = "macos"))]
    {
        Arc::new(portable::PortablePlatform)
    }
}

/// The operating system name shown in settings.
pub fn os_name() -> &'static str {
    std::env::consts::OS
}
