//! macOS: the Accessibility API reads selections, Quartz events send Copy and
//! Paste, and NSPasteboard is saved and restored with every representation.
//!
//! Reading another app's selection and posting keystrokes require Accessibility.

use std::ptr::NonNull;
use std::thread::sleep;
use std::time::{Duration, Instant};

use base64::Engine;
use objc2::runtime::{AnyClass, AnyObject, ProtocolObject};
use objc2::{AnyThread, msg_send, rc::Retained};
use objc2_app_kit::{
    NSApplicationActivationOptions, NSBitmapImageFileType, NSBitmapImageRep, NSBitmapImageRepPropertyKey,
    NSCalibratedRGBColorSpace, NSCompositingOperation, NSGraphicsContext, NSImage, NSPasteboard, NSPasteboardItem,
    NSPasteboardTypeString, NSPasteboardWriting, NSRunningApplication, NSWorkspace,
};
use objc2_application_services::{
    AXError, AXIsProcessTrusted, AXIsProcessTrustedWithOptions, AXUIElement, AXValue, AXValueType,
    kAXTrustedCheckOptionPrompt,
};
use objc2_core_foundation::{CFArray, CFBoolean, CFDictionary, CFRange, CFRetained, CFString, CFType};
use objc2_core_foundation::{CGPoint, CGSize};
use objc2_core_graphics::{CGEvent, CGEventFlags, CGEventSource, CGEventSourceStateID, CGEventTapLocation};
use objc2_foundation::{NSArray, NSData, NSDictionary, NSPoint, NSRect, NSSize, NSString, NSURL};

use super::field_hint;
use super::writing_guard::{self, ReasonLog, SurfaceMeta};
use super::{
    AppPresentation, ClipItem, ClipSnapshot, Clipboard, DictationAccess, EditKey, FocusedApp, MicrophoneAccess,
    Permission, Platform, PlatformError, PrivacyPane, TextField,
    privacy_gate::{self, Denial, Gate, ProcessIdentity, is_secure_field},
};

#[link(name = "Carbon", kind = "framework")]
unsafe extern "C" {
    /// macOS secure keyboard input (Carbon). Password fields in browsers and
    /// Terminal turn it on; the Carbon `Boolean` return is one byte.
    fn IsSecureEventInputEnabled() -> u8;
}

unsafe extern "C" {
    fn dlsym(handle: *mut std::ffi::c_void, symbol: *const std::ffi::c_char) -> *mut std::ffi::c_void;
}

/// The two names macOS 27.3 added to the access check: the option key that
/// names a target, and the value that stands for all apps. Looked up at run
/// time, because the app also starts on macOS versions without them; None
/// there, where access is always for all apps.
fn target_check() -> Option<(&'static CFString, &'static CFString)> {
    static NAMES: std::sync::LazyLock<Option<(usize, usize)>> = std::sync::LazyLock::new(|| {
        // SAFETY: the documented lookup in all loaded images; a missing name
        // answers null. Both names are `CFStringRef` constants that live as
        // long as the process.
        let read = |name: &std::ffi::CStr| unsafe {
            const RTLD_DEFAULT: isize = -2;
            let symbol = dlsym(RTLD_DEFAULT as *mut std::ffi::c_void, name.as_ptr()).cast::<usize>();
            (!symbol.is_null()).then(|| *symbol).filter(|value| *value != 0)
        };
        Some((read(c"kAXTrustedCheckOptionTargetBundleIdentifier")?, read(c"kAXTrustedCheckTargetAllApplications")?))
    });
    // SAFETY: see above; the pointers are constant strings, never released.
    NAMES.map(|(key, all)| unsafe { (&*(key as *const CFString), &*(all as *const CFString)) })
}

/// Whether macOS lets gloss work in `target`. Never shows a prompt.
fn trusted_for(key: &CFString, target: &CFString) -> bool {
    let options = CFDictionary::<CFString, CFString>::from_slices(&[key], &[target]);
    // SAFETY: the dictionary holds one documented key with a string value.
    unsafe { AXIsProcessTrustedWithOptions(Some(options.as_opaque())) }
}

/// `trusted` is the old answer, which macOS 27.3 also gives when a single app
/// is allowed; `all` is the answer for all apps, None on older systems.
fn access_from(trusted: bool, all: Option<bool>) -> Permission {
    match (trusted, all) {
        (_, Some(true)) | (true, None) => Permission::Granted,
        (true, Some(false)) => Permission::Partial,
        (false, _) => Permission::Missing,
    }
}

#[link(name = "AVFoundation", kind = "framework")]
unsafe extern "C" {
    /// The audio media type, declared directly from the installed
    /// AVFoundation so this file needs no new dependency.
    static AVMediaTypeAudio: Option<&'static NSString>;
}

/// `AVCaptureDevice.authorizationStatus(for: .audio)` without a prompt:
/// 0 not determined, 1 restricted, 2 denied, 3 authorized.
pub(super) fn microphone_access() -> MicrophoneAccess {
    // SAFETY: a constant string exported by AVFoundation, linked above.
    let Some(audio) = (unsafe { AVMediaTypeAudio }) else { return MicrophoneAccess::NotAsked };
    let Some(class) = AnyClass::get(c"AVCaptureDevice") else { return MicrophoneAccess::NotAsked };
    // SAFETY: a documented class method that only reads the stored decision
    // and answers an NSInteger; it never shows the system prompt.
    let status: isize = unsafe { msg_send![class, authorizationStatusForMediaType: audio] };
    crate::microphone_gate::with_last_answer(microphone_from_status(status))
}

/// `AVCaptureDevice.requestAccess(for: .audio)`: the system's question, once.
/// Already answered, it only repeats the answer.
fn request_microphone_access() {
    // SAFETY: a constant string exported by AVFoundation, linked above.
    let Some(audio) = (unsafe { AVMediaTypeAudio }) else { return };
    let Some(class) = AnyClass::get(c"AVCaptureDevice") else { return };
    let answered = block2::RcBlock::new(|allowed: objc2::runtime::Bool| {
        log::info!("[gloss] microphone: {}", if allowed.as_bool() { "allowed" } else { "refused" });
        crate::microphone_gate::answered(allowed.as_bool());
    });
    // SAFETY: the documented class method; it copies the block and calls it
    // once, on a queue of its own.
    let () = unsafe { msg_send![class, requestAccessForMediaType: audio, completionHandler: &*answered] };
}

fn microphone_from_status(status: isize) -> MicrophoneAccess {
    match status {
        3 => MicrophoneAccess::Granted,
        1 | 2 => MicrophoneAccess::Missing,
        _ => MicrophoneAccess::NotAsked,
    }
}

/// Whether macOS secure keyboard input is on system-wide. Password fields in
/// native apps, browsers and Terminal turn it on, so this one global rule
/// covers them before any Accessibility call.
pub(super) fn secure_input_enabled() -> bool {
    // Carbon marks this query as not thread-safe. The field reader and the
    // menu must not call it concurrently.
    static SECURE_INPUT_QUERY: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _query = crate::state::lock(&SECURE_INPUT_QUERY);
    // SAFETY: a serialized Carbon query without arguments.
    unsafe { IsSecureEventInputEnabled() != 0 }
}

/// The frontmost app when it is another process. gloss never reads its own
/// windows through Accessibility: AppKit answers a query about this process
/// on the calling thread, and WebKit stops the whole app when its web view is
/// asked from the field reader's background thread.
pub(super) fn foreign_frontmost_application() -> Option<Retained<NSRunningApplication>> {
    let running = NSWorkspace::sharedWorkspace().frontmostApplication()?;
    is_foreign_pid(running.processIdentifier()).then_some(running)
}

/// True for any process other than gloss itself.
pub(super) fn is_foreign_pid(pid: i32) -> bool {
    pid != std::process::id() as i32
}

/// Whether the extension owns the browser with this pid right now: a fast
/// local-registry read, never Accessibility. Unknown or absent pids are
/// never owned.
fn extension_owns_pid(pid: Option<i32>) -> bool {
    pid.is_some_and(crate::browser_ownership::owns_process)
}

fn browser_blocks_writing(app: &NSRunningApplication) -> Option<&'static str> {
    let pid = app.processIdentifier();
    if crate::browser_ownership::owns_process(pid) {
        return Some("extension-owned");
    }
    let name = app.localizedName()?.to_string();
    crate::browser_ownership::awaiting_startup_report(pid, &name).then_some("browser-starting")
}

/// The source pid recorded with a retained field, so the retained-target
/// guard denies a stale source owned by the extension even after focus
/// moved elsewhere. The pid lives on the existing registry entry, next to
/// the native handle; dropping the last lease releases both together.
fn field_pid_for(token: u64) -> Option<i32> {
    ELEMENTS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .elements
        .get(&token)
        .and_then(|registered| registered.pid)
}

pub(crate) fn bundle_id(pid: i32) -> Option<String> {
    NSRunningApplication::runningApplicationWithProcessIdentifier(pid)?.bundleIdentifier().map(|id| id.to_string())
}

/// The frontmost process as AppKit sees it, without Accessibility.
fn process_identity(running: &NSRunningApplication) -> ProcessIdentity {
    let process_name = running
        .executableURL()
        .and_then(|url| url.lastPathComponent())
        .map(|name| name.to_string())
        .or_else(|| running.localizedName().map(|name| name.to_string()))
        .unwrap_or_default();
    ProcessIdentity { process_name, bundle_id: running.bundleIdentifier().map(|id| id.to_string()) }
}

/// Whether one element's own role or subrole is the secure text field.
/// Metadata only: role and subrole, never a value, never its children.
unsafe fn element_is_secure(element: &AXUIElement) -> bool {
    // SAFETY: role and subrole are metadata attributes.
    let (role, subrole) = unsafe { child_role(element) };
    is_secure_field(&role, subrole.as_deref())
}

/// Whether the focused UI element's own role or subrole is the secure text
/// field. Focus metadata uses the focused element only; the focused-window
/// fallback belongs to finding a readable target, not to classifying focus.
/// No children and no value are requested.
unsafe fn focused_element_is_secure(pid: i32) -> bool {
    if !is_foreign_pid(pid) {
        return false;
    }
    // SAFETY: a metadata attribute on the frontmost application proxy.
    unsafe {
        let application = AXUIElement::new_application(pid);
        let _ = application.set_messaging_timeout(0.4);
        let Some(focused) =
            copy_attribute(&application, "AXFocusedUIElement").and_then(|value| value.downcast::<AXUIElement>().ok())
        else {
            return false;
        };
        element_is_secure(&focused)
    }
}

/// The one privacy verdict shared by every read, probe, draw and dictation
/// delivery. The global rules run before Accessibility: a system security
/// process and macOS secure input deny without touching focus. Only when
/// those are clear is the focused element's own role and subrole read.
fn privacy_gate_now() -> Gate {
    let frontmost = NSWorkspace::sharedWorkspace().frontmostApplication();
    let identity = frontmost.as_deref().map(process_identity);
    privacy_gate::decide(identity.as_ref(), secure_input_enabled(), || {
        // SAFETY: the PID belongs to the same AppKit snapshot whose identity
        // the global rules inspected; only role and subrole are requested.
        frontmost.as_deref().is_some_and(|app| unsafe { focused_element_is_secure(app.processIdentifier()) })
    })
}

/// Roles that are ordinary typing places on their own: a focused root
/// carrying one is classified from its role and subrole alone, with no child
/// traversal, so routine field checks stay responsive.
fn is_plain_text_role(role: &str) -> bool {
    matches!(role, "AXTextArea" | "AXTextField" | "AXComboBox")
}

/// Whether an element found outside the frontmost application's own focus
/// belongs to that application: the only one the privacy gate has judged.
fn selection_source_is_gated(element_pid: Option<i32>, frontmost_pid: i32) -> bool {
    element_pid == Some(frontmost_pid)
}

/// Roles that can carry readable text without an editability signal. Plain
/// roles are ordinary typing places; rich `AXGroup`/`AXWebArea` roots cover
/// contenteditable-style editors; `AXStaticText` covers readonly text
/// children that the plain-root fallback may select. This whitelist is the
/// static fallback only: editable and value-settable signals make any other
/// non-control role readable too, so unusual editor roles are not lost.
fn is_text_capable_role(role: &str) -> bool {
    matches!(role, "AXTextArea" | "AXTextField" | "AXComboBox" | "AXGroup" | "AXWebArea" | "AXStaticText")
}

/// Numeric and other non-text controls: a settable `AXValue` on one of
/// these never carries text. This single list backs both the focus denial
/// below and the read gate, so the two can never disagree about a role.
fn is_control_role(role: &str) -> bool {
    matches!(
        role,
        "AXSlider"
            | "AXStepper"
            | "AXCheckBox"
            | "AXRadioButton"
            | "AXButton"
            | "AXProgressIndicator"
            | "AXIncrementor"
            | "AXScrollBar"
            | "AXColorWell"
            | "AXDisclosureTriangle"
            | "AXValueIndicator"
            | "AXPopUpButton"
            // Settable but never a string: a date picker, a level meter and
            // two layout containers. Treating them as typing places only
            // stops the child search and ends in an empty read.
            | "AXDateTimeArea"
            | "AXLevelIndicator"
            | "AXSplitter"
            | "AXTabGroup"
    )
}

/// The shared read gate for one element's metadata: secure fields and
/// numeric or other non-text controls yield `None` without running `read`,
/// so no text or geometry probe ever runs for them. Any role with a positive
/// editable or value-settable signal is readable, and the known
/// text-capable whitelist still covers readonly static text. Both the live
/// reader and the tests use this one function.
fn read_if_text<T>(meta: &NodeMeta, read: impl FnOnce() -> T) -> Option<T> {
    if node_is_secure(meta) {
        return None;
    }
    // The shared control list denies first, so the read gate and the
    // focus denial below can never disagree about a role.
    if is_control_role(&meta.role) {
        return None;
    }
    if !node_is_terminal(meta) && !is_text_capable_role(&meta.role) {
        return None;
    }
    Some(read())
}

/// Metadata-only view of one accessibility node: role, subrole, whether the
/// app marks it editable, and whether `AXValue` is settable
/// (`AXUIElementIsAttributeSettable` answers without reading any text).
/// Never carries text, values or selections.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct NodeMeta {
    pub role: String,
    pub subrole: Option<String>,
    pub editable: bool,
    pub value_settable: bool,
}

/// Whether one node is a password field, from role and subrole only: secure
/// always wins over editable, even when a secure root also claims editable
/// or settable.
fn node_is_secure(meta: &NodeMeta) -> bool {
    is_secure_field(&meta.role, meta.subrole.as_deref())
}

/// Whether one node is a typing place on its own: secure nodes and explicit
/// controls never are; an ordinary text role, or any role with a positive
/// editable or value-settable signal, is. Rich editors with unusual roles
/// (`AXUnknown`, `AXScrollArea`, `AXCell`, `AXLayoutArea`, ...) therefore
/// terminate the walk and are read themselves, while the control list still
/// keeps sliders, steppers and checkboxes out. Only a terminal *root* is
/// read without descending.
fn node_is_terminal(meta: &NodeMeta) -> bool {
    !node_is_secure(meta)
        && !is_control_role(&meta.role)
        && (is_plain_text_role(&meta.role) || meta.editable || meta.value_settable)
}

/// The live metadata of one element: role and subrole first, then
/// editability and the value-settable probe only when the role alone does
/// not decide. The settable probe (`AXUIElementIsAttributeSettable`) answers
/// without reading any text. Secure roles never reach the probes.
unsafe fn live_meta(element: &AXUIElement) -> NodeMeta {
    // SAFETY: attribute reads on a retained element; statuses are checked.
    unsafe {
        let (role, subrole) = child_role(element);
        if is_secure_field(&role, subrole.as_deref()) || is_plain_text_role(&role) {
            return NodeMeta { role, subrole, editable: false, value_settable: false };
        }
        NodeMeta { role, subrole, editable: is_true(element, "AXEditable"), value_settable: value_is_settable(element) }
    }
}

/// Whether the focused root is decided from its own metadata (secure or
/// terminal: read it or deny it) rather than by searching its subtree.
fn root_is_self(meta: &NodeMeta) -> bool {
    node_is_secure(meta) || node_is_terminal(meta)
}

/// Selects the focus root for every reader in this module: the focused
/// element when present, otherwise the focused window. Generic over the
/// handle so the native AX adapter and the synthetic fixture tests share
/// exactly one order. The window is a fallback for locating readable text.
fn select_focus<T>(
    focused_element: impl FnOnce() -> Option<T>,
    focused_window: impl FnOnce() -> Option<T>,
) -> Option<T> {
    focused_element().or_else(focused_window)
}

/// The native focus root: `AXFocusedUIElement` first, `AXFocusedWindow`
/// otherwise. Metadata roots only; no value is requested.
unsafe fn ax_focus_root(application: &AXUIElement) -> Option<CFRetained<AXUIElement>> {
    // SAFETY: attribute reads on a retained application proxy; statuses are
    // checked, and the shared selector keeps this order identical to the
    // reader and the fixture adapter.
    unsafe {
        select_focus(
            || copy_attribute(application, "AXFocusedUIElement").and_then(|value| value.downcast::<AXUIElement>().ok()),
            || copy_attribute(application, "AXFocusedWindow").and_then(|value| value.downcast::<AXUIElement>().ok()),
        )
    }
}

/// The full guard for every read, probe, draw and show path. One shared
/// privacy verdict decides for checks, dictation and drawing alike.
pub(super) fn text_access_allowed_now() -> bool {
    privacy_gate_now() == Gate::Allowed
}

fn denial_label(denial: Denial) -> &'static str {
    match denial {
        Denial::SecurityProcess => "system security prompt",
        Denial::SecureInput => "secure input",
        Denial::SecureFocus => "secure focus",
    }
}

/// The dictation delivery verdict from the same privacy gate: a system
/// security process or secure input blocks delivery as a denial, and a
/// focused secure text field is reported as such. A readable target is
/// decided separately by the caller.
pub(super) fn dictation_access_now() -> DictationAccess {
    match privacy_gate_now() {
        Gate::Allowed => DictationAccess::Allowed,
        Gate::Denied(Denial::SecureFocus) => DictationAccess::SecureField,
        Gate::Denied(reason) => DictationAccess::Denied(denial_label(reason)),
    }
}

/// The DOM class tokens an element exposes to Accessibility. `None` means the
/// app does not answer for `AXDOMClassList`, which is ordinary outside browser
/// content. Apple SDK `AXWebConstants.h` defines the attribute as an array of
/// strings; Chromium splits the DOM class attribute into those tokens. Reads
/// metadata only, never a value or selection.
unsafe fn dom_class_list(element: &AXUIElement) -> Option<Vec<String>> {
    // SAFETY: an element without a DOM class list answers with an error.
    unsafe {
        let classes = copy_attribute(element, "AXDOMClassList")?.downcast::<CFArray>().ok()?;
        let mut out = Vec::with_capacity(classes.count().max(0) as usize);
        for index in 0..classes.count() {
            let raw = classes.value_at_index(index);
            let Some(pointer) = NonNull::new(raw.cast_mut()) else { continue };
            if let Ok(class) = CFRetained::retain(pointer.cast::<CFType>()).downcast::<CFString>() {
                out.push(class.to_string());
            }
        }
        Some(out)
    }
}

/// One node's ownership metadata: role and DOM class tokens only.
unsafe fn ownership_meta(element: &AXUIElement) -> SurfaceMeta {
    // SAFETY: role and class tokens are metadata attributes.
    unsafe {
        let (role, _) = child_role(element);
        SurfaceMeta { role, classes: dom_class_list(element).unwrap_or_default() }
    }
}

/// The parent used for the bounded ancestry walk. Reads `AXParent` only;
/// Chromium skips ignored ancestors, so a reliable marker lives on the field
/// itself or an exposed ancestor.
unsafe fn ownership_parent(element: &AXUIElement) -> Option<CFRetained<AXUIElement>> {
    // SAFETY: attribute read on a retained element; the status is checked.
    unsafe { copy_attribute(element, "AXParent")?.downcast::<AXUIElement>().ok() }
}

/// Whether the focused browser field (or a candidate the fallback search
/// would pick) carries the extension marker. Metadata only: role,
/// `AXDOMClassList` and `AXParent`, never text or a value. When focus is a
/// wrapper, its direct children are the candidates `text_subtree` would probe
/// for a value; each candidate's bounded ancestry is checked before any probe.
unsafe fn extension_owns_focus() -> bool {
    // SAFETY: the caller runs after the privacy precheck; every AX call below
    // reads metadata only and checks its status.
    unsafe {
        let Some(frontmost) = foreign_frontmost_application() else { return false };
        let application = AXUIElement::new_application(frontmost.processIdentifier());
        let _ = application.set_messaging_timeout(0.4);
        // The same root selection as `read_focus` and the writing fallback.
        let Some(focused) = ax_focus_root(&application) else { return false };
        let owned = focus_ownership(&focused).owns_surface();
        if owned {
            crate::browser_ownership::marker_seen(frontmost.processIdentifier());
        }
        owned
    }
}

/// Whether one already-selected focus root must not be read: it carries the
/// extension marker, or its children could not all be checked for one.
/// The reader reuses this for the element it selected, so the marker check
/// and the value read can never examine different roots.
unsafe fn extension_owns_focus_element(focused: &CFRetained<AXUIElement>) -> bool {
    // SAFETY: as in `focus_ownership`.
    unsafe { focus_ownership(focused) }.stops_read()
}

/// The marker verdict for one focus root and, for a wrapper, its candidates.
unsafe fn focus_ownership(focused: &CFRetained<AXUIElement>) -> writing_guard::CandidateVerdict {
    // SAFETY: metadata only on retained elements; statuses are checked.
    unsafe {
        if ownership_ancestry_owned(focused) {
            return writing_guard::CandidateVerdict::Owned;
        }
        let meta = live_meta(focused);
        if root_is_self(&meta) {
            // A terminal/native text field is never searched for children on
            // every guard. Only the wrapper path that `read_focus_from` would
            // fall back from checks candidates.
            return writing_guard::CandidateVerdict::Clear;
        }
        ownership_children_block(focused)
    }
}

/// Bounded ancestry from one retained element. Metadata only.
unsafe fn ownership_ancestry_owned(element: &CFRetained<AXUIElement>) -> bool {
    let mut parent = |node: &CFRetained<AXUIElement>| unsafe { ownership_parent(node) };
    let mut meta = |node: &CFRetained<AXUIElement>| unsafe { ownership_meta(node) };
    writing_guard::ancestry_owned(element.clone(), &mut parent, &mut meta)
}

/// Check the fallback candidates of a wrapper without probing their values.
/// If a child cannot be examined, do not read the wrapper's text.
unsafe fn ownership_children_block(element: &CFRetained<AXUIElement>) -> writing_guard::CandidateVerdict {
    // SAFETY: children and class metadata are read on retained elements; a
    // missing class list is ordinary outside browser content.
    unsafe {
        let Some(children) = copy_attribute(element, "AXChildren").and_then(|value| value.downcast::<CFArray>().ok())
        else {
            return writing_guard::CandidateVerdict::Clear;
        };
        let count = children.count().max(0) as usize;
        writing_guard::candidates_verdict(count, |index| {
            let raw = children.value_at_index(index as isize);
            let pointer = NonNull::new(raw.cast_mut())?;
            let Ok(child) = CFRetained::retain(pointer.cast::<CFType>()).downcast::<AXUIElement>() else {
                return None;
            };
            Some(
                writing_guard::has_marker(&dom_class_list(&child).unwrap_or_default())
                    || ownership_ancestry_owned(&child),
            )
        })
    }
}

/// Select and bound the fallback for writing only. The shared `text_subtree`
/// is unchanged, so the candidate metadata check runs before its first value
/// probe. `None` denies the fallback and is never turned into a read.
unsafe fn writing_fallback(element: CFRetained<AXUIElement>) -> Option<CFRetained<AXUIElement>> {
    match unsafe { ownership_children_block(&element) } {
        writing_guard::CandidateVerdict::Clear => Some(unsafe { text_subtree(element) }),
        writing_guard::CandidateVerdict::Owned | writing_guard::CandidateVerdict::Unverified => None,
    }
}

/// The writing guard for an already-retained target, combining the current
/// privacy verdict with the retained element's own ownership marker. A stale
/// target is denied when the target itself is marked, even if whatever
/// currently has focus would allow.
pub(super) fn writing_target_allowed_now(field: &TextField) -> bool {
    // A stale retained source stays denied when its own browser is owned,
    // even if whatever currently has focus would allow.
    if extension_owns_pid(field_pid_for(field.token)) {
        return false;
    }
    if !text_access_allowed_now() {
        return false;
    }
    let Some(element) = element_for(field.token) else { return false };
    // SAFETY: the retained element belongs to this field; metadata only.
    !unsafe { ownership_ancestry_owned(&element) }
}

/// The full writing guard: the shared privacy verdict first, then the
/// extension ownership marker. The order matters: a private surface never
/// reaches the DOM walk, and an owned browser is never drawn or checked. No
/// value, selection or text is requested at any step.
pub(super) fn writing_access_allowed_now() -> bool {
    // The pid guard runs before any Accessibility: while the extension owns
    // the frontmost browser, the Mac app stays out of that browser. Site
    // off and pause do not clear ownership, so they stay denied here too.
    if let Some(reason) = foreign_frontmost_application().as_deref().and_then(browser_blocks_writing) {
        note_denial(Some(reason));
        return false;
    }
    let reason = std::cell::Cell::new(None::<&'static str>);
    let allowed = writing_guard::writing_allowed(
        || match privacy_gate_now() {
            Gate::Allowed => false,
            Gate::Denied(denial) => {
                reason.set(Some(denial_label(denial)));
                true
            }
        },
        || {
            // SAFETY: the ownership walk reads role, class tokens and parents.
            let owned = unsafe { extension_owns_focus() };
            reason.set(owned.then_some("extension-owned"));
            owned
        },
    );
    note_denial(reason.get().filter(|_| !allowed));
    allowed
}

static DENIAL_LOG: std::sync::Mutex<ReasonLog> = std::sync::Mutex::new(ReasonLog::new());

/// Logs the exact reason of a privacy denial once per change: a static code
/// (secure focus, secure input, system prompt, extension ownership), never
/// field text.
fn note_denial(reason: Option<&'static str>) {
    let fresh = DENIAL_LOG.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).changed(reason);
    if let Some(reason) = fresh {
        // The program's name tells a browser from a wrong verdict.
        let program = foreign_frontmost_application().and_then(|app| app.localizedName());
        let program = program.map(|name| name.to_string()).unwrap_or_default();
        log::info!("[gloss] privacy-deny reason={reason} program={program:?}");
    }
}

const MAX_APP_ICON_PNG_BYTES: usize = 160 * 1024;
const APP_ICON_EDGE_PX: usize = 64;

// Virtual key codes of the ANSI C and V keys. Command shortcuts in non-Latin
// layouts resolve through these positions too.
const KEY_C: u16 = 8;
const KEY_V: u16 = 9;

// Pasteboard markers from nspasteboard.org that clipboard managers honour.
const TRANSIENT_TYPE: &str = "org.nspasteboard.TransientType";

pub struct MacPlatform;

impl MacPlatform {
    fn post_edit_key(&self, key: EditKey) -> Result<(), PlatformError> {
        if matches!(key, EditKey::Paste)
            && let Some(field) = self.focused_text_field()
        {
            crate::writing::suppress_program_write(field.token);
        }
        let code = match key {
            EditKey::Copy => KEY_C,
            EditKey::Paste => KEY_V,
        };
        log::info!("[gloss] sending the {} keystroke", if matches!(key, EditKey::Copy) { "copy" } else { "paste" });
        let source = CGEventSource::new(CGEventSourceStateID::HIDSystemState);
        let down = CGEvent::new_keyboard_event(source.as_deref(), code, true).ok_or(PlatformError::Keystroke)?;
        let up = CGEvent::new_keyboard_event(source.as_deref(), code, false).ok_or(PlatformError::Keystroke)?;
        // Explicit flags: the event is Command+key even if other modifiers
        // of the shortcut are still held down.
        CGEvent::set_flags(Some(&down), CGEventFlags::MaskCommand);
        CGEvent::set_flags(Some(&up), CGEventFlags::MaskCommand);
        CGEvent::post(CGEventTapLocation::HIDEventTap, Some(&down));
        sleep(Duration::from_millis(12));
        CGEvent::post(CGEventTapLocation::HIDEventTap, Some(&up));
        Ok(())
    }
}

impl Platform for MacPlatform {
    fn focused_app(&self) -> Option<FocusedApp> {
        let app = NSWorkspace::sharedWorkspace().frontmostApplication()?;
        Some(FocusedApp { pid: app.processIdentifier() })
    }

    fn app_name(&self, app: FocusedApp) -> Option<String> {
        NSRunningApplication::runningApplicationWithProcessIdentifier(app.pid)
            .and_then(|running| running.localizedName().map(|name| name.to_string()))
    }

    fn running_app_names(&self) -> Vec<String> {
        let own_pid = std::process::id() as i32;
        let mut names: Vec<String> = NSWorkspace::sharedWorkspace()
            .runningApplications()
            .iter()
            .filter(|app| {
                app.processIdentifier() != own_pid
                    && app.activationPolicy() == objc2_app_kit::NSApplicationActivationPolicy::Regular
            })
            .filter_map(|app| app.localizedName().map(|name| name.to_string()))
            .filter(|name| !name.trim().is_empty())
            .collect();
        names.sort_by_key(|name| name.to_lowercase());
        names.dedup();
        names
    }

    fn app_presentation(&self, app: FocusedApp) -> AppPresentation {
        let Some(running) = NSRunningApplication::runningApplicationWithProcessIdentifier(app.pid) else {
            return AppPresentation::default();
        };
        let name = running.localizedName().map(|name| name.to_string());
        let icon_png_data_url = running.icon().and_then(|image: Retained<NSImage>| {
            let source_size = image.size();
            if source_size.width <= 0.0 || source_size.height <= 0.0 {
                return None;
            }
            let bitmap = unsafe {
                NSBitmapImageRep::initWithBitmapDataPlanes_pixelsWide_pixelsHigh_bitsPerSample_samplesPerPixel_hasAlpha_isPlanar_colorSpaceName_bytesPerRow_bitsPerPixel(
                    NSBitmapImageRep::alloc(),
                    std::ptr::null_mut(),
                    APP_ICON_EDGE_PX as isize,
                    APP_ICON_EDGE_PX as isize,
                    8,
                    4,
                    true,
                    false,
                    NSCalibratedRGBColorSpace,
                    0,
                    0,
                )
            }?;
            let context = NSGraphicsContext::graphicsContextWithBitmapImageRep(&bitmap)?;
            let previous_context = NSGraphicsContext::currentContext();
            NSGraphicsContext::setCurrentContext(Some(&context));
            let scale = (APP_ICON_EDGE_PX as f64 / source_size.width).min(APP_ICON_EDGE_PX as f64 / source_size.height);
            let width = source_size.width * scale;
            let height = source_size.height * scale;
            let destination = NSRect::new(
                NSPoint::new((APP_ICON_EDGE_PX as f64 - width) / 2.0, (APP_ICON_EDGE_PX as f64 - height) / 2.0),
                NSSize::new(width, height),
            );
            let source = NSRect::new(NSPoint::new(0.0, 0.0), source_size);
            image.drawInRect_fromRect_operation_fraction(destination, source, NSCompositingOperation::Copy, 1.0);
            NSGraphicsContext::setCurrentContext(previous_context.as_deref());
            let properties: Retained<NSDictionary<NSBitmapImageRepPropertyKey, AnyObject>> = NSDictionary::new();
            // SAFETY: the empty dictionary has the exact generic key/value
            // types required by NSBitmapImageRep's PNG representation API.
            let png = unsafe { bitmap.representationUsingType_properties(NSBitmapImageFileType::PNG, &properties) }?;
            app_icon_png_data_url(&png.to_vec())
        });
        AppPresentation { name, icon_png_data_url }
    }

    fn is_own_app(&self, app: FocusedApp) -> bool {
        app.pid == std::process::id() as i32
    }

    fn activate(&self, app: FocusedApp) -> bool {
        let Some(running) = NSRunningApplication::runningApplicationWithProcessIdentifier(app.pid) else {
            return false;
        };
        running.activateWithOptions(NSApplicationActivationOptions::empty());
        let deadline = Instant::now() + Duration::from_millis(600);
        while Instant::now() < deadline {
            if self.focused_app() == Some(app) {
                // Give the app a moment to restore its key window and caret.
                sleep(Duration::from_millis(60));
                return true;
            }
            sleep(Duration::from_millis(20));
        }
        false
    }

    fn selected_text(&self) -> Option<String> {
        let frontmost = foreign_frontmost_application()?;
        if browser_blocks_writing(&frontmost).is_some() {
            return None;
        }
        // A system security process, system secure input and any secure
        // focus are never read.
        if !text_access_allowed_now() {
            return None;
        }
        // Menu bar apps are never frontmost, so the system-wide focused
        // element is looked up in the frontmost window server application;
        // the application element alone does not answer for a text area.
        // SAFETY: the AX functions are called with valid elements and
        // attribute names; returned values are retained by `copy_attribute`.
        unsafe {
            let system = AXUIElement::new_system_wide();
            // An app that hangs must not hang the shortcut.
            let _ = system.set_messaging_timeout(0.4);
            let pid = frontmost.processIdentifier();
            // Writing-only read: an extension-owned browser is never
            // observed here. Dictation pastes without reading selections.
            if crate::browser_ownership::owns_process(pid) {
                return None;
            }
            let application = AXUIElement::new_application(pid);
            let from_application = ["AXFocusedUIElement", "AXFocusedWindow"]
                .iter()
                .find_map(|name| copy_attribute(&application, name))
                .and_then(|value| value.downcast::<AXUIElement>().ok());
            let element = match from_application {
                Some(element) => element,
                // The system-wide focus is a second source the privacy gate
                // never classified. It counts only when it belongs to the
                // frontmost application the gate looked at.
                None => {
                    let element = copy_attribute(&system, "AXFocusedUIElement")?.downcast::<AXUIElement>().ok()?;
                    let mut owner: i32 = 0;
                    let known = element.pid(NonNull::from(&mut owner)) == AXError::Success;
                    if !selection_source_is_gated(known.then_some(owner), pid) {
                        return None;
                    }
                    element
                }
            };
            if element_is_secure(&element) {
                return None;
            }
            let selected = copy_attribute(&element, "AXSelectedText")?.downcast::<CFString>().ok()?;
            let text = selected.to_string();
            log::info!("[gloss] selection read through accessibility ({} chars)", text.chars().count());
            Some(text)
        }
    }

    fn focused_text_field(&self) -> Option<TextField> {
        if !text_access_allowed_now() {
            return None;
        }
        // SAFETY: the AX helpers check every status.
        unsafe { read_focused_field() }
    }

    fn focused_writing_field(&self) -> Option<TextField> {
        // SAFETY: the AX helpers check every status.
        unsafe { read_focused_writing_field() }
    }

    fn writing_app_owned(&self, app: FocusedApp) -> bool {
        // Registry only, never Accessibility: safe from any thread, even
        // while gloss's own window holds the key.
        crate::browser_ownership::owns_process(app.pid)
    }

    fn writing_focus_owned(&self) -> bool {
        // SAFETY: the privacy verdict runs before the metadata-only lookup.
        text_access_allowed_now() && unsafe { extension_owns_focus() }
    }

    fn writing_field_app_owned(&self, field: &TextField) -> bool {
        extension_owns_pid(field_pid_for(field.token))
    }

    fn focused_field_is_secure(&self) -> bool {
        // A system security process, system secure input or a secure focus
        // counts as secure, so pastes never land there. Classified from
        // metadata only, without reading any value.
        !text_access_allowed_now()
    }

    fn text_access_allowed(&self) -> bool {
        text_access_allowed_now()
    }

    fn dictation_access(&self) -> DictationAccess {
        dictation_access_now()
    }

    fn writing_access_allowed(&self) -> bool {
        writing_access_allowed_now()
    }

    fn writing_target_allowed(&self, field: &TextField) -> bool {
        writing_target_allowed_now(field)
    }

    fn read_text_field(&self, field: &TextField) -> Option<TextField> {
        if extension_owns_pid(field_pid_for(field.token)) || !text_access_allowed_now() {
            return None;
        }
        let element = element_for(field.token)?;
        // SAFETY: the retained element belongs to this field, not current focus.
        // The recorded source pid travels with the new lease; unknown when
        // the field predates the pid record.
        unsafe { read_field(element, field_pid_for(field.token)) }
    }

    /// Range write for one accepted sentence fix (design 3.5): the card
    /// replaces only the shortest changed span, so neighbouring formatting
    /// stays and undo reverts exactly this fix. The range writer supplies
    /// absolute field coordinates, including for a checked slice.
    fn select_field_range(&self, field: &TextField, start: usize, length: usize) -> bool {
        if extension_owns_pid(field_pid_for(field.token)) || !text_access_allowed_now() {
            return false;
        }
        select_range(field.token, start, length)
    }

    fn replace_field_selection(&self, field: &TextField, text: &str) -> bool {
        if extension_owns_pid(field_pid_for(field.token)) || !text_access_allowed_now() {
            return false;
        }
        replace_selection(field.token, text)
    }

    fn reread_text_field(&self, field: &TextField) -> Option<(String, Option<(usize, usize)>)> {
        if extension_owns_pid(field_pid_for(field.token)) || !text_access_allowed_now() {
            return None;
        }
        reread_field(field.token)
    }

    fn write_field_text(&self, field: &TextField, text: &str) -> bool {
        if !field.editable || extension_owns_pid(field_pid_for(field.token)) || !text_access_allowed_now() {
            return false;
        }
        crate::writing::suppress_program_write(field.token);
        // SAFETY: the element is the one read for this field.
        let written = unsafe { write_field(field, text) };
        if written {
            // A view can accept the attribute and not redraw; the value tells.
            log::info!("[gloss] apply: wrote {} characters through accessibility", text.chars().count());
        }
        written
    }

    fn release_text_field(&self, _field: &TextField) {
        // TextField's last shared lease releases the native reference. An
        // explicit panel dismissal must not invalidate a watcher's clone.
    }

    fn wait_for_modifier_release(&self) {
        let modifiers = CGEventFlags::MaskCommand
            | CGEventFlags::MaskControl
            | CGEventFlags::MaskAlternate
            | CGEventFlags::MaskShift;
        let deadline = Instant::now() + Duration::from_millis(800);
        while Instant::now() < deadline {
            if (CGEventSource::flags_state(CGEventSourceStateID::HIDSystemState) & modifiers).is_empty() {
                return;
            }
            sleep(Duration::from_millis(15));
        }
    }

    fn send_edit_key(&self, key: EditKey) -> Result<(), PlatformError> {
        // The final keystroke never bypasses the gate: focus may have
        // switched to a security surface after the earlier checks.
        // Writing-only path (dictation pastes through `send_dictation_paste`
        // with its own gate): an extension-owned browser denies first, from
        // the local registry without Accessibility.
        if foreign_frontmost_application().as_deref().and_then(browser_blocks_writing).is_some() {
            return Err(PlatformError::Keystroke);
        }
        if !text_access_allowed_now() {
            return Err(PlatformError::Keystroke);
        }
        self.post_edit_key(key)
    }

    fn send_dictation_paste(&self) -> Result<(), PlatformError> {
        // Dictation's own gate: the same privacy decision, reported with a
        // secure field and a denial separately.
        if dictation_access_now().blocks_delivery() {
            return Err(PlatformError::Keystroke);
        }
        self.post_edit_key(EditKey::Paste)
    }

    fn clipboard(&self) -> Result<Box<dyn Clipboard>, PlatformError> {
        Ok(Box::new(MacClipboard { board: NSPasteboard::generalPasteboard() }))
    }

    fn accessibility(&self) -> Permission {
        // SAFETY: a plain query without arguments. The grant is logged once
        // per state change by the permission monitor, not on every poll.
        let trusted = unsafe { AXIsProcessTrusted() };
        access_from(trusted, target_check().map(|(key, all)| trusted_for(key, all)))
    }

    fn app_blocked(&self, app: FocusedApp) -> bool {
        match self.accessibility() {
            Permission::Missing => true,
            Permission::Partial => {
                // An app without an identifier cannot be asked about: gloss
                // then tries, as it does everywhere else.
                let bundle = NSRunningApplication::runningApplicationWithProcessIdentifier(app.pid)
                    .and_then(|running| running.bundleIdentifier());
                match (target_check(), bundle) {
                    (Some((key, _)), Some(bundle)) => !trusted_for(key, &CFString::from_str(&bundle.to_string())),
                    _ => false,
                }
            }
            Permission::Granted | Permission::NotRequired => false,
        }
    }

    fn paste_blocked(&self, app: FocusedApp) -> bool {
        self.app_blocked(app)
            || (self.accessibility() == Permission::Partial && !objc2_core_graphics::CGPreflightPostEventAccess())
    }

    fn access_per_app(&self) -> bool {
        target_check().is_some()
    }

    fn microphone(&self) -> MicrophoneAccess {
        microphone_access()
    }

    fn request_microphone(&self) {
        request_microphone_access();
    }

    fn request_accessibility(&self) {
        // SAFETY: the options dictionary holds the documented prompt key and,
        // where macOS knows it, the request for all apps.
        unsafe {
            let yes: &CFType = CFBoolean::new(true).as_ref();
            let options = match target_check() {
                Some((key, all)) => CFDictionary::<CFString, CFType>::from_slices(
                    &[kAXTrustedCheckOptionPrompt, key],
                    &[yes, all.as_ref()],
                ),
                None => CFDictionary::<CFString, CFType>::from_slices(&[kAXTrustedCheckOptionPrompt], &[yes]),
            };
            AXIsProcessTrustedWithOptions(Some(options.as_opaque()));
        }
    }

    fn open_privacy_settings(&self, pane: PrivacyPane) -> bool {
        let anchor = match pane {
            PrivacyPane::Accessibility => "Privacy_Accessibility",
            PrivacyPane::Microphone => "Privacy_Microphone",
        };
        let link = format!("x-apple.systempreferences:com.apple.preference.security?{anchor}");
        match NSURL::URLWithString(&NSString::from_str(&link)) {
            Some(url) => NSWorkspace::sharedWorkspace().openURL(&url),
            None => false,
        }
    }
}

fn app_icon_png_data_url(bytes: &[u8]) -> Option<String> {
    if bytes.is_empty() || bytes.len() > MAX_APP_ICON_PNG_BYTES {
        return None;
    }
    Some(format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes)))
}

// Elements handed to the rest of the app are named by a number, so the panel
// and the background checker can write into the field they read without the
// unsafe pointers crossing module boundaries. Cloned fields share a lease, so
// dismissing a panel cannot invalidate the watcher's target for the same field.
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};

struct Registry {
    elements: HashMap<u64, RegisteredElement>,
}

struct RegisteredElement {
    raw: *mut AXUIElement,
    lease: std::sync::Weak<FieldLease>,
    /// The source app pid the field was read from, when known. A metadata
    /// lease that never read a field carries `None`.
    pid: Option<i32>,
    /// What the person was last seen to have here, when it was short.
    typed: Option<String>,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct FieldLease {
    token: u64,
}

impl Drop for FieldLease {
    fn drop(&mut self) {
        release(self.token);
    }
}

// SAFETY: the pointers are only used as opaque handles for AX calls, which the
// Accessibility server serialises per element; the registry itself is locked.
unsafe impl Send for Registry {}

static ELEMENTS: std::sync::LazyLock<std::sync::Mutex<Registry>> =
    std::sync::LazyLock::new(|| std::sync::Mutex::new(Registry { elements: HashMap::new() }));
static NEXT_TOKEN: AtomicU64 = AtomicU64::new(1);

/// Reads only a child's role and subrole, never its value.
unsafe fn child_role(child: &AXUIElement) -> (String, Option<String>) {
    // SAFETY: attribute reads on a retained element; the status is checked.
    unsafe {
        let role = copy_attribute(child, "AXRole")
            .and_then(|value| value.downcast::<CFString>().ok())
            .map(|role| role.to_string())
            .unwrap_or_default();
        let subrole = copy_attribute(child, "AXSubrole")
            .and_then(|value| value.downcast::<CFString>().ok())
            .map(|subrole| subrole.to_string());
        (role, subrole)
    }
}

/// Narrows an element to one that carries text, used when the selection does
/// not expose `AXSelectedText` itself.
///
/// A secure child never denies the surface and its own value is never
/// requested: `read_value_if_safe` checks the role and subrole first, then
/// the ordinary sibling that holds text is chosen. An ordinary editor with a
/// password field next to it therefore keeps working.
unsafe fn text_subtree(element: CFRetained<AXUIElement>) -> CFRetained<AXUIElement> {
    if !text_access_allowed_now() {
        return element;
    }
    // SAFETY: an element without children answers with an error, ignored.
    unsafe {
        let Some(children) = copy_attribute(&element, "AXChildren").and_then(|value| value.downcast::<CFArray>().ok())
        else {
            return element;
        };
        let child_at = |index: isize| -> Option<CFRetained<AXUIElement>> {
            // SAFETY: the index stays inside the array the value came from.
            let raw = children.value_at_index(index);
            let pointer = NonNull::new(raw.cast_mut())?;
            CFRetained::retain(pointer.cast::<CFType>()).downcast::<AXUIElement>().ok()
        };
        for index in 0..children.count() {
            let Some(child) = child_at(index) else { continue };
            let (role, subrole) = child_role(&child);
            let has_text_value = read_value_if_safe(&role, subrole.as_deref(), || {
                copy_attribute(&child, "AXValue").or_else(|| copy_attribute(&child, "AXStringValue"))
            })
            .is_some();
            if has_text_value {
                return child;
            }
        }
        element
    }
}

fn register(element: CFRetained<AXUIElement>, pid: Option<i32>) -> std::sync::Arc<FieldLease> {
    let mut registry = ELEMENTS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    for registered in registry.elements.values_mut() {
        // SAFETY: the locked registry owns a retained reference. AX equality
        // uses CFEqual, so separately returned proxies for one field match.
        // Upgrade only the matching lease and return it without dropping a
        // possible last owner while this mutex is held.
        if unsafe { &*registered.raw } == element.as_ref()
            && let Some(lease) = registered.lease.upgrade()
        {
            // The exact pid comes from the reader that just saw the source;
            // a later read refreshes it, a metadata-only lease never overwrites
            // a known source.
            if pid.is_some() {
                registered.pid = pid;
            }
            return lease;
        }
    }
    insert_registered(&mut registry, element, pid)
}

fn insert_registered(
    registry: &mut Registry,
    element: CFRetained<AXUIElement>,
    pid: Option<i32>,
) -> std::sync::Arc<FieldLease> {
    let token = NEXT_TOKEN.fetch_add(1, Ordering::Relaxed);
    let lease = std::sync::Arc::new(FieldLease { token });
    registry.elements.insert(
        token,
        RegisteredElement {
            raw: CFRetained::into_raw(element).as_ptr(),
            lease: std::sync::Arc::downgrade(&lease),
            pid,
            typed: None,
        },
    );
    lease
}

/// The text and the caret of a field without its gray hint: a field that
/// shows only its hint is empty. Every reader of a field's text goes through
/// here, so the hint is neither checked nor sent, whoever asks.
unsafe fn without_hint(
    element: &AXUIElement,
    token: u64,
    value: String,
    selection: Option<(usize, usize)>,
) -> (String, Option<(usize, usize)>) {
    let short = !value.trim().is_empty() && value.encode_utf16().count() <= field_hint::MAX_HINT;
    let typed = with_typed(token, |typed| typed.clone());
    // SAFETY: attribute reads on a retained element.
    let hint = short && unsafe { shows_hint(element, &value, selection, typed.as_deref()) };
    let now = (short && !hint).then(|| value.clone());
    if typed != now {
        with_typed(token, |typed| *typed = now);
    }
    if hint { (String::new(), Some((0, 0))) } else { (value, selection) }
}

fn with_typed<T: Default>(token: u64, change: impl FnOnce(&mut Option<String>) -> T) -> T {
    let mut registry = ELEMENTS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    registry.elements.get_mut(&token).map(|element| change(&mut element.typed)).unwrap_or_default()
}

unsafe fn shows_hint(
    element: &AXUIElement,
    value: &str,
    selection: Option<(usize, usize)>,
    typed: Option<&str>,
) -> bool {
    // SAFETY: attribute reads on retained elements; statuses are checked.
    unsafe {
        let own_hint = copy_attribute(element, "AXPlaceholderValue")
            .and_then(|hint| hint.downcast::<CFString>().ok())
            .map(|hint| hint.to_string());
        if field_hint::repeats_hint(value, own_hint.as_deref(), selection, typed) {
            return true;
        }
        // Only web content marks its elements with classes.
        let Some(classes) = dom_class_list(element) else { return false };
        let root = field_hint::Node { classes, children: children_of(element), text: None };
        field_hint::only_marked_text(root, |child| hint_node(child))
    }
}

unsafe fn children_of(element: &AXUIElement) -> Vec<CFRetained<AXUIElement>> {
    // SAFETY: an element without children answers with an error, ignored.
    unsafe {
        let Some(children) = copy_attribute(element, "AXChildren").and_then(|value| value.downcast::<CFArray>().ok())
        else {
            return Vec::new();
        };
        // One more than is looked at tells that there are too many.
        (0..children.count().min(field_hint::MAX_NODES as isize + 1))
            .filter_map(|index| {
                let pointer = NonNull::new(children.value_at_index(index).cast_mut())?;
                CFRetained::retain(pointer.cast::<CFType>()).downcast::<AXUIElement>().ok()
            })
            .collect()
    }
}

unsafe fn hint_node(element: &AXUIElement) -> field_hint::Node<CFRetained<AXUIElement>> {
    // SAFETY: attribute reads on a retained element; statuses are checked.
    unsafe {
        let children = children_of(element);
        let (role, subrole) = child_role(element);
        let text = if children.is_empty() {
            read_value_if_safe(&role, subrole.as_deref(), || {
                copy_attribute(element, "AXValue")
                    .and_then(|value| value.downcast::<CFString>().ok())
                    .map(|value| value.to_string())
            })
        } else {
            None
        };
        field_hint::Node { classes: dom_class_list(element).unwrap_or_default(), children, text }
    }
}

pub(super) fn matches_registered_element(token: u64, notified: &AXUIElement) -> Option<bool> {
    let retained = element_for(token)?;
    // AXUIElement equality dispatches through CFEqual, including for
    // separately returned proxies to the same element.
    Some(&*retained == notified)
}

pub(super) fn element_for(token: u64) -> Option<CFRetained<AXUIElement>> {
    let registry = ELEMENTS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let raw = registry.elements.get(&token)?.raw;
    let pointer = NonNull::new(raw)?;
    // SAFETY: the registry holds its +1 reference while this mutex is held.
    Some(unsafe { CFRetained::retain(pointer) })
}

fn release(token: u64) {
    let mut registry = ELEMENTS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(registered) = registry.elements.remove(&token)
        && let Some(pointer) = NonNull::new(registered.raw)
    {
        // SAFETY: the registry owned this +1 until the last field lease ended.
        drop(unsafe { CFRetained::from_raw(pointer) });
    }
}

/// The text field at the frontmost app's focus, when it holds text.
/// Shared by dictation and writing: no ownership check here, so dictation
/// keeps its recorded point and spacing. Writing uses
/// `read_focused_writing_field`, which denies owned browsers first.
unsafe fn read_focused_field() -> Option<TextField> {
    // SAFETY: every AX call below uses valid elements and attribute names and
    // checks its status; the frontmost app answers for its own focus.
    unsafe {
        let frontmost = foreign_frontmost_application()?;
        read_focused_field_from(frontmost.processIdentifier())
    }
}

/// The drafting-only focus read: the same frontmost pid is guarded against
/// the extension registry and then reused for the AX application proxy and
/// the lease record, so the guard and the read can never see different
/// sources. Dictation never calls this path.
unsafe fn read_focused_writing_field() -> Option<TextField> {
    // SAFETY: one AppKit query, no Accessibility; the AX reader below
    // reuses the same pid.
    unsafe {
        let frontmost = foreign_frontmost_application()?;
        let pid = frontmost.processIdentifier();
        // The pid guard denies before any AX probe: an owned browser field
        // is never read, measured or shown by the Mac app.
        if browser_blocks_writing(&frontmost).is_some() {
            return None;
        }
        read_focused_field_from(pid)
    }
}

/// The shared focus read for one already-selected source pid: no ownership
/// check, which the writing caller runs on the same pid beforehand.
unsafe fn read_focused_field_from(pid: i32) -> Option<TextField> {
    if !is_foreign_pid(pid) || !text_access_allowed_now() {
        return None;
    }
    // SAFETY: every AX call below uses valid elements and attribute names and
    // checks its status; the frontmost app answers for its own focus.
    unsafe {
        let application = AXUIElement::new_application(pid);
        let _ = application.set_messaging_timeout(0.4);
        let focused =
            ["AXFocusedUIElement", "AXFocusedWindow"].iter().find_map(|name| copy_attribute(&application, name))?;
        // Safari, Mail and other rich text views put the text on a child
        // element; the number is registered on the element that holds it.
        let element = text_subtree(focused.downcast::<AXUIElement>().ok()?);
        read_field(element, Some(pid))
    }
}

unsafe fn read_field(element: CFRetained<AXUIElement>, pid: Option<i32>) -> Option<TextField> {
    // A retained field of a previous app must not be read once a security
    // surface is frontmost, system secure input is on or the focus is secure.
    if !text_access_allowed_now() {
        return None;
    }
    // SAFETY: the caller supplies a retained AX element; every attribute is checked.
    unsafe {
        let role = copy_attribute(&element, "AXRole").and_then(|value| value.downcast::<CFString>().ok());
        let role = role.map(|role| role.to_string()).unwrap_or_default();
        // Secure fields never expose their text; leave them alone.
        let subrole = copy_attribute(&element, "AXSubrole")
            .and_then(|value| value.downcast::<CFString>().ok())
            .map(|subrole| subrole.to_string());
        let value = read_value_if_safe(&role, subrole.as_deref(), || {
            copy_attribute(&element, "AXValue")
                .or_else(|| copy_attribute(&element, "AXStringValue"))
                .and_then(|value| value.downcast::<CFString>().ok())
                .map(|value| value.to_string())
        })?;
        let selection = copy_attribute(&element, "AXSelectedTextRange")
            .and_then(|value| value.downcast::<AXValue>().ok())
            .and_then(|value| ax_range(&value))
            .map(|range| (range.location.max(0) as usize, range.length.max(0) as usize));
        let frame = copy_attribute(&element, "AXPosition")
            .and_then(|value| value.downcast::<AXValue>().ok())
            .and_then(|position| ax_point(&position))
            .zip(
                copy_attribute(&element, "AXSize")
                    .and_then(|value| value.downcast::<AXValue>().ok())
                    .and_then(|size| ax_size(&size)),
            )
            .map(|((x, y), (width, height))| (x, y, width, height));
        let editable = is_true(&element, "AXEditable") || value_is_settable(&element);
        let dom_backed = dom_class_list(&element).is_some();
        let lease = register(element.clone(), pid);
        let (value, selection) = without_hint(&element, lease.token, value, selection);
        Some(TextField {
            value,
            selection,
            frame,
            editable,
            token: lease.token,
            slice: None,
            dom_backed,
            lease: Some(lease),
        })
    }
}

unsafe fn value_is_settable(element: &AXUIElement) -> bool {
    // AXUIElementIsAttributeSettable answers unsigned char: 0 or 1.
    let mut settable: u8 = 0;
    let attribute = CFString::from_static_str("AXValue");
    // SAFETY: `settable` is a valid out pointer for one byte.
    let status = unsafe { element.is_attribute_settable(&attribute, NonNull::from(&mut settable)) };
    status == AXError::Success && settable != 0
}

unsafe fn is_true(element: &AXUIElement, name: &'static str) -> bool {
    unsafe {
        copy_attribute(element, name)
            .and_then(|value| value.downcast::<CFBoolean>().ok())
            .map(|value| value.as_bool())
            .unwrap_or(false)
    }
}

fn read_value_if_safe<T>(role: &str, subrole: Option<&str>, read: impl FnOnce() -> Option<T>) -> Option<T> {
    // A password field reports its role or secure subrole before AXValue is
    // requested. Tests use this gate to prove its reader is never called.
    if is_secure_field(role, subrole) {
        return None;
    }
    read()
}

// SAFETY: the out pointers are plain C structs of the requested type.
unsafe fn ax_range(value: &AXValue) -> Option<CFRange> {
    let mut out = CFRange { location: 0, length: 0 };
    unsafe { value.value(AXValueType::CFRange, NonNull::from(&mut out).cast()) }.then_some(out)
}

unsafe fn ax_point(value: &AXValue) -> Option<(f64, f64)> {
    let mut out = CGPoint { x: 0.0, y: 0.0 };
    unsafe { value.value(AXValueType::CGPoint, NonNull::from(&mut out).cast()) }.then_some((out.x, out.y))
}

unsafe fn ax_size(value: &AXValue) -> Option<(f64, f64)> {
    let mut out = CGSize { width: 0.0, height: 0.0 };
    unsafe { value.value(AXValueType::CGSize, NonNull::from(&mut out).cast()) }.then_some((out.width, out.height))
}

unsafe fn ax_range_value(range: CFRange) -> Option<CFRetained<AXValue>> {
    unsafe { AXValue::new(AXValueType::CFRange, NonNull::from(&range).cast()) }
}

/// Sets `AXValue` (or `AXSelectedText`) on the element to `text`, keeping
/// the caret at the end. True when the app accepted it.
unsafe fn write_field(field: &TextField, text: &str) -> bool {
    // Part of a long text is never written back as the whole field.
    if field.slice.is_some() {
        return false;
    }
    let Some(element) = element_for(field.token) else { return false };
    // Refuse a stale replacement before selecting or modifying any text.
    // The recorded source pid travels with the new lease.
    let current = unsafe { read_field(element.clone(), field_pid_for(field.token)) };
    if current.as_ref().is_none_or(|current| current.value != field.value) {
        return false;
    }
    let string = CFString::from_str(text);
    // SAFETY: the element is the one read for this field; the strings, ranges
    // and values are plain values that outlive each call.
    unsafe {
        // Select the whole value first, so a view that does not take AXValue
        // replaces its text through the selection instead.
        let length = field.value.encode_utf16().count() as isize;
        if let Some(range) = ax_range_value(CFRange { location: 0, length }) {
            let _ = element.set_attribute_value(&CFString::from_static_str("AXSelectedTextRange"), range.as_ref());
        }
        let selected = element.set_attribute_value(&CFString::from_static_str("AXSelectedText"), string.as_ref());
        let value = element.set_attribute_value(&CFString::from_static_str("AXValue"), string.as_ref());
        if selected == AXError::Success || value == AXError::Success {
            // Leave the caret at the end of what was written.
            if let Some(range) = ax_range_value(CFRange { location: length, length: 0 }) {
                let _ = element.set_attribute_value(&CFString::from_static_str("AXSelectedTextRange"), range.as_ref());
            }
            return true;
        }
        false
    }
}

/// Selects `[start, start + length)` (UTF-16 units) of the retained field
/// element, so one sentence fix replaces only its own span. True when the
/// app took the range; the caller reads the selection back to be sure.
pub fn select_range(token: u64, start: usize, length: usize) -> bool {
    if !text_access_allowed_now() {
        return false;
    }
    let Some(element) = element_for(token) else { return false };
    let range = CFRange { location: start as isize, length: length as isize };
    // SAFETY: the element is retained here; the range value outlives the call.
    unsafe {
        let Some(value) = ax_range_value(range) else { return false };
        element.set_attribute_value(&CFString::from_static_str("AXSelectedTextRange"), value.as_ref())
            == AXError::Success
    }
}

/// Replaces the current selection of the retained field element with `text`.
/// True when the app reported success; the caller reads the text back.
pub fn replace_selection(token: u64, text: &str) -> bool {
    if !text_access_allowed_now() {
        return false;
    }
    let Some(element) = element_for(token) else { return false };
    let string = CFString::from_str(text);
    // SAFETY: the element is retained here; the string outlives the call.
    unsafe {
        element.set_attribute_value(&CFString::from_static_str("AXSelectedText"), string.as_ref()) == AXError::Success
    }
}

/// Reads the retained field element again: its text and selection now.
pub fn reread_field(token: u64) -> Option<(String, Option<(usize, usize)>)> {
    if !text_access_allowed_now() {
        return None;
    }
    let element = element_for(token)?;
    // SAFETY: attribute reads on a retained element.
    unsafe {
        let value = copy_attribute(&element, "AXValue")
            .or_else(|| copy_attribute(&element, "AXStringValue"))
            .and_then(|value| value.downcast::<CFString>().ok())
            .map(|value| value.to_string())?;
        let selection = copy_attribute(&element, "AXSelectedTextRange")
            .and_then(|value| value.downcast::<AXValue>().ok())
            .and_then(|value| ax_range(&value))
            .map(|range| (range.location.max(0) as usize, range.length.max(0) as usize));
        Some(without_hint(&element, token, value, selection))
    }
}

unsafe fn copy_attribute(element: &AXUIElement, name: &'static str) -> Option<CFRetained<CFType>> {
    let attribute = CFString::from_static_str(name);
    let mut value: *const CFType = std::ptr::null();
    // SAFETY: `value` is a valid out pointer; on success it holds a +1 reference.
    let status = unsafe { element.copy_attribute_value(&attribute, NonNull::from(&mut value)) };
    if status != AXError::Success {
        return None;
    }
    let value = NonNull::new(value.cast_mut())?;
    // SAFETY: the Copy rule gives us ownership of the returned reference.
    Some(unsafe { CFRetained::from_raw(value) })
}

/// Reading a field's text and where its words are on screen, for the
/// underline overlay. Every rectangle is in Accessibility screen points:
/// origin at the top left of the main screen, y growing down.
pub(crate) mod text_geometry {
    use std::path::Path;
    use std::rc::Rc;
    use std::time::Instant;

    use objc2_app_kit::{NSRunningApplication, NSScreen};
    use objc2_application_services::{
        AXCopyMultipleAttributeOptions, AXError, AXTextMarkerRange, AXUIElement, AXValue, AXValueType,
    };
    use objc2_core_foundation::{
        CFArray, CFBoolean, CFNumber, CFRange, CFRetained, CFString, CFType, CGPoint, CGRect, CGSize,
    };
    use objc2_core_graphics::{CGDisplayBounds, CGGetActiveDisplayList, CGMainDisplayID};
    use objc2_foundation::{NSBundle, NSString};
    use std::ptr::NonNull;

    use super::{
        NodeMeta, ax_focus_root, ax_range, ax_range_value, copy_attribute, dom_class_list, element_for,
        element_is_secure, extension_owns_focus_element, foreign_frontmost_application, is_control_role,
        is_foreign_pid, is_plain_text_role, is_true, live_meta, node_is_secure, node_is_terminal, read_if_text,
        register, root_is_self, text_access_allowed_now, writing_fallback, writing_target_allowed_now,
    };
    use crate::auto_check::follow::Glance;
    use crate::auto_check::text_runs::{
        Budget, Node, Refusal, Runs, Tree, measured, same_text, still_answers, stopwatch, visual_lines, whole_text,
    };
    use crate::auto_check::underlines::{Rect, intersect, split_by_lines, to_appkit};
    use crate::platform::TextField;

    /// Text up to this many UTF-16 units is read whole and marked.
    pub const READ_LIMIT: usize = 20_000;
    /// Longer text is read around its visible part, this much on each side.
    pub const SLICE_MARGIN: usize = 2_000;
    /// How far into a cut edge a whole sentence is looked for. It stays inside
    /// the margin, so the text on screen is never given up for it.
    pub const EDGE_LENGTH: usize = 1_000;
    /// One app gets this long to answer before gloss moves on, so a hung app
    /// cannot hang the reader.
    const MESSAGING_TIMEOUT: f32 = 0.25;

    /// Uses Chromium's text-marker parameterized attributes to ask the field
    /// for the actual screen bounds of a UTF-16 text range. The closures keep
    /// the index/range policy testable without a live Accessibility client.
    pub fn marker_bounds_for_range<T, R>(
        document_offset: usize,
        start: usize,
        length: usize,
        mut marker_for_index: impl FnMut(usize) -> Option<T>,
        mut index_for_marker: impl FnMut(&T) -> Option<usize>,
        mut range_for_unordered: impl FnMut(&T, &T) -> Option<R>,
        mut bounds_for_marker_range: impl FnMut(R) -> Option<Rect>,
    ) -> Option<Rect> {
        let local_end = start.checked_add(length)?;
        let document_start = document_offset.checked_add(start)?;
        let document_end = document_offset.checked_add(local_end)?;
        let start_marker = marker_for_index(document_start)?;
        let end_marker = marker_for_index(document_end)?;

        // Chromium exposes the inverse mapping on some roles. If it returns
        // either endpoint, require both to round-trip exactly; marker ranges
        // still work on roles that omit this optional attribute entirely.
        match (index_for_marker(&start_marker), index_for_marker(&end_marker)) {
            (Some(start_index), Some(end_index)) if start_index == document_start && end_index == document_end => {}
            (None, None) => {}
            _ => return None,
        }

        let marker_range = range_for_unordered(&start_marker, &end_marker)?;
        bounds_for_marker_range(marker_range)
    }

    /// Gets the field start marker from its own marker range and translates it
    /// into the document index space used by Chromium's marker lookup.
    pub fn field_start_offset<R, M>(
        field_marker_range: &R,
        mut start_marker_for_range: impl FnMut(&R) -> Option<M>,
        mut index_for_marker: impl FnMut(&M) -> Option<usize>,
    ) -> Option<usize> {
        let start_marker = start_marker_for_range(field_marker_range)?;
        index_for_marker(&start_marker)
    }

    thread_local! {
        static FAILED_STEP: std::cell::Cell<Option<&'static str>> = const { std::cell::Cell::new(None) };
    }

    /// Keeps the name of the step that had no answer, for the log.
    fn step<T>(name: &'static str, answer: Option<T>) -> Option<T> {
        if answer.is_none() {
            FAILED_STEP.set(Some(name));
        }
        answer
    }

    /// The last step of measuring that had no answer since the last call. A
    /// fixed name, never text.
    pub fn take_failed_step() -> Option<&'static str> {
        FAILED_STEP.take()
    }

    /// What has keyboard focus in the frontmost app.
    pub enum Focus {
        Field(TextField),
        /// A focused target that cannot be used as a readable text field.
        Unreadable {
            frame: Option<Rect>,
            text_role: bool,
        },
        /// No element, a password field, or the app does not answer.
        Nothing,
    }

    /// Where the focused field is on screen right now.
    #[derive(Debug, Clone, Copy, PartialEq)]
    pub struct FieldGeometry {
        /// The field, its scroll area and its window intersected: the part
        /// of the text a person can see.
        pub visible: Option<Rect>,
        /// `(location, length)` of the text on screen, when the app says.
        pub visible_range: Option<(usize, usize)>,
    }

    /// Name, bundle, version and toolkit of a running app.
    #[derive(Debug, Clone, Default, PartialEq, Eq)]
    pub struct AppIdentity {
        pub name: String,
        pub bundle: String,
        pub version: String,
        pub electron: bool,
    }

    /// The root-vs-fallback decision behind `read_focus`, over closures so
    /// the live reader and the tests run the same code path. A secure root
    /// answers `nothing` before any read runs. An undecided wrapper searches
    /// below. A rich terminal root is read itself and never scans a huge
    /// subtree. A plain text root keeps whatever its own read returns,
    /// except an unreadable verdict, which falls back to the child search
    /// (secure fallback children still block inside `fallback`). A verdict
    /// of nothing (the root may have turned secure between the metadata
    /// probe and the read) is preserved as-is and never falls back. A
    /// focused numeric or other non-text control denies before either
    /// closure runs, so the child search never reads a value underneath
    /// a control; ordinary undecided wrappers still fall back.
    #[cfg(test)]
    pub fn read_focus_from<T: Clone, R>(
        meta: &NodeMeta,
        root: T,
        nothing: R,
        read: impl FnMut(T) -> R,
        mut fallback: impl FnMut(T) -> T,
        is_unreadable: impl Fn(&R) -> bool,
    ) -> R {
        read_focus_from_checked(meta, root, nothing, read, |target| Some(fallback(target)), is_unreadable)
    }

    /// Like [`read_focus_from`] but the fallback may refuse: `None` returns
    /// `nothing` without reading the target. The writing path uses this to
    /// check bounded candidate metadata before the shared value probes run.
    #[cfg(test)]
    pub fn read_focus_from_checked<T: Clone, R>(
        meta: &NodeMeta,
        root: T,
        nothing: R,
        mut read: impl FnMut(T) -> R,
        mut fallback: impl FnMut(T) -> Option<T>,
        is_unreadable: impl Fn(&R) -> bool,
    ) -> R {
        if node_is_secure(meta) {
            return nothing;
        }
        if is_control_role(&meta.role) {
            return nothing;
        }
        if !root_is_self(meta) {
            return match fallback(root) {
                Some(target) => read(target),
                None => nothing,
            };
        }
        if is_plain_text_role(&meta.role) {
            let verdict = read(root.clone());
            if is_unreadable(&verdict) {
                return match fallback(root) {
                    Some(target) => read(target),
                    None => nothing,
                };
            }
            return verdict;
        }
        read(root)
    }

    /// The writing reader needs to distinguish an absent AX focus from a
    /// known focused control or a wrapper whose bounded field fallback was
    /// refused. Those targets are not read for text; they are reported as an
    /// unreadable focus so the caller can clear the previous field session.
    pub fn read_focus_from_checked_with_target<T: Clone, R>(
        meta: &NodeMeta,
        root: T,
        nothing: R,
        focused_without_field: impl FnOnce() -> R,
        mut read: impl FnMut(T) -> R,
        mut fallback: impl FnMut(T) -> Option<T>,
        is_unreadable: impl Fn(&R) -> bool,
    ) -> R {
        if node_is_secure(meta) {
            return nothing;
        }
        if is_control_role(&meta.role) {
            return focused_without_field();
        }
        if !root_is_self(meta) {
            return match fallback(root) {
                Some(target) => read(target),
                None => focused_without_field(),
            };
        }
        if is_plain_text_role(&meta.role) {
            let verdict = read(root.clone());
            if is_unreadable(&verdict) {
                return match fallback(root) {
                    Some(target) => read(target),
                    None => verdict,
                };
            }
            return verdict;
        }
        read(root)
    }

    /// The whole `read_focus` decision before any value probe, over
    /// closures: the saved selected element is classified once, the
    /// ownership guard then decides whether it may be read, and only then
    /// the shared root-vs-fallback reader runs. A missing element, a secure
    /// verdict or an ownership marker answers `nothing`; a known non-field
    /// target uses `focused_without_field`. Tests drive this with synthetic
    /// trees and count value callbacks.
    #[expect(clippy::too_many_arguments, reason = "internal helper keeps its call shape")]
    pub fn read_selected_focus<T: Clone, R>(
        selected: Option<T>,
        secure: impl FnOnce(&T) -> bool,
        owned: impl FnOnce(&T) -> bool,
        nothing: R,
        focused_without_field: impl FnOnce() -> R,
        meta: impl FnOnce(&T) -> NodeMeta,
        read: impl FnMut(T) -> R,
        fallback: impl FnMut(T) -> Option<T>,
        is_unreadable: impl Fn(&R) -> bool,
    ) -> R {
        let Some(selected) = selected else { return nothing };
        if secure(&selected) || owned(&selected) {
            return nothing;
        }
        let meta = meta(&selected);
        read_focus_from_checked_with_target(
            &meta,
            selected,
            nothing,
            focused_without_field,
            read,
            fallback,
            is_unreadable,
        )
    }

    /// Reads the focused element of the frontmost app. A private surface is
    /// never read, even for classification.
    pub fn read_focus() -> Focus {
        if !text_access_allowed_now() {
            return Focus::Nothing;
        }
        // SAFETY: every AX call uses retained elements and checks its status.
        unsafe {
            let Some(frontmost) = foreign_frontmost_application() else {
                return Focus::Nothing;
            };
            let pid = frontmost.processIdentifier();
            // The pid guard denies before any AX probe or window lookup.
            if super::browser_blocks_writing(&frontmost).is_some() {
                return Focus::Nothing;
            }
            let application = AXUIElement::new_application(pid);
            let _ = application.set_messaging_timeout(MESSAGING_TIMEOUT);
            // Select once: the same saved root is classified and read. Only
            // the selected element's own role and subrole deny a read; a
            // secure descendant of an ordinary editor never denies the
            // surface, and its own value is never requested.
            let selected = ax_focus_root(&application);
            read_selected_focus(
                selected,
                |element| element_is_secure(element),
                |element| extension_owns_focus_element(element),
                Focus::Nothing,
                || Focus::Unreadable { frame: None, text_role: false },
                |element| live_meta(element),
                |element| read_element(element, pid),
                |element| writing_fallback(element),
                |verdict| matches!(verdict, Focus::Unreadable { .. }),
            )
        }
    }

    unsafe fn read_element(element: CFRetained<AXUIElement>, pid: i32) -> Focus {
        if crate::browser_ownership::owns_process(pid) {
            return Focus::Nothing;
        }
        // SAFETY: the caller passes a retained element; attributes are checked.
        unsafe {
            // One metadata read decides security and terminality. Secure
            // roles never probe editability; plain roles keep the cheap
            // role-only decision.
            let meta = live_meta(&element);
            let plain = is_plain_text_role(&meta.role);
            // Password fields are never read and never marked. Numeric and
            // other non-text controls are ignored before any text or
            // geometry read: no badge, no "unavailable" mark, no reading.
            // The shared gate runs first; only its closure reads geometry
            // and text.
            let Some(focus) = read_if_text(&meta, || {
                let frame = frame_of(&element);
                // The exact terminal decision shared with the read gate:
                // plain roles, or any non-control role with a positive
                // editable/settable signal.
                let editable_now = if plain { is_true(&element, "AXEditable") } else { meta.editable };
                let settable_now = if plain { super::value_is_settable(&element) } else { meta.value_settable };
                let text_role = node_is_terminal(&meta);
                let Some((value, slice)) = read_text(&element) else {
                    return Focus::Unreadable { frame, text_role };
                };
                let selection = copy_attribute(&element, "AXSelectedTextRange")
                    .and_then(|value| value.downcast::<AXValue>().ok())
                    .and_then(|value| ax_range(&value))
                    .map(|range| (range.location.max(0) as usize, range.length.max(0) as usize));
                let editable = editable_now || settable_now;
                let dom_backed = dom_class_list(&element).is_some();
                // The exact pid `read_focus` selected, never a fresh
                // frontmost query that could have moved on meanwhile.
                let lease = register(element.clone(), Some(pid));
                // A slice is a part of a long text, never a hint.
                let (value, selection) = if slice.is_none() {
                    super::without_hint(&element, lease.token, value, selection)
                } else {
                    (value, selection)
                };
                Focus::Field(TextField {
                    value,
                    selection,
                    frame: frame.map(|rect| (rect.x, rect.y, rect.width, rect.height)),
                    editable,
                    token: lease.token,
                    slice,
                    dom_backed,
                    lease: Some(lease),
                })
            }) else {
                return Focus::Nothing;
            };
            focus
        }
    }

    /// The whole text up to `READ_LIMIT`; beyond it, the visible part with
    /// `SLICE_MARGIN` on each side and the offset where it starts.
    unsafe fn read_text(element: &AXUIElement) -> Option<(String, Option<usize>)> {
        // SAFETY: attribute reads on a retained element.
        unsafe {
            let count = copy_attribute(element, "AXNumberOfCharacters")
                .and_then(|value| value.downcast::<CFNumber>().ok())
                .and_then(|number| number.as_i64())
                .map(|count| count.max(0) as usize);
            if let Some(count) = count
                && count > READ_LIMIT
                && let Some((start, length)) = visible_range_of(element)
            {
                let (from, to) = slice_bounds(start, length, count);
                if let Some(text) = string_for_range(element, from, to - from) {
                    let (text, from) = whole_part(&text, from, to < count, to.saturating_sub(start + length));
                    return Some((text, Some(from)));
                }
            }
            let value = copy_attribute(element, "AXValue")
                .or_else(|| copy_attribute(element, "AXStringValue"))
                .and_then(|value| value.downcast::<CFString>().ok())
                .map(|value| value.to_string())?;
            let units = value.encode_utf16().count();
            if units <= READ_LIMIT {
                return Some((value, None));
            }
            let (start, length) = visible_range_of(element).unwrap_or((0, 0));
            let (from, to) = slice_bounds(start, length, units);
            let (text, from) = utf16_slice(&value, from, to)?;
            let (text, from) = whole_part(&text, from, to < units, to.saturating_sub(start + length));
            Some((text, Some(from)))
        }
    }

    /// The part of a slice that holds whole sentences, and where it starts. A
    /// slice is cut at any character, and half a word or half a sentence reads
    /// as a mistake the person never made. Without a sentence edge nearby the
    /// slice loses only its cut word. `spare_end` is how much of its end is
    /// not on screen.
    pub fn whole_part(slice: &str, from: usize, cut_end: bool, spare_end: usize) -> (String, usize) {
        let ends_sentence = |character: char| matches!(character, '.' | '!' | '?' | '\u{2026}');
        let closes = |character: char| matches!(character, '"' | '\'' | ')' | ']' | '\u{2019}' | '\u{201D}');
        // Byte offsets just after a sentence, and the first word after it.
        let sentence_ends = || {
            let mut ended = false;
            slice.char_indices().filter_map(move |(at, character)| {
                let edge = character == '\n' || (ended && character.is_whitespace());
                ended = ends_sentence(character) || (ended && closes(character));
                edge.then_some(at)
            })
        };
        let word_after = |at: usize| {
            let rest = &slice[at..];
            slice.len() - rest.trim_start().len()
        };
        let units = |text: &str| text.encode_utf16().count();

        let mut start = 0;
        if from > 0 {
            let cut_word = || slice.find(char::is_whitespace);
            start = sentence_ends()
                .next()
                .filter(|&at| units(&slice[..at]) <= EDGE_LENGTH)
                .or_else(cut_word)
                .map_or(0, word_after);
        }
        let mut end = slice.len();
        if cut_end {
            let spare = spare_end.min(EDGE_LENGTH);
            // Walked from the start: an edge is known by what came before it.
            end = sentence_ends()
                .fold(None, |_, at| Some(at))
                .filter(|&at| at > start && units(&slice[at..]) <= spare)
                .or_else(|| slice.rfind(char::is_whitespace))
                .filter(|&at| at > start)
                .unwrap_or(slice.len());
        }
        let start = start.min(end);
        (slice[start..end].to_owned(), from + units(&slice[..start]))
    }

    /// The UTF-16 bounds read around a visible range of a long text.
    pub fn slice_bounds(start: usize, length: usize, total: usize) -> (usize, usize) {
        let start = start.min(total);
        let from = start.saturating_sub(SLICE_MARGIN);
        let to = start.saturating_add(length).saturating_add(SLICE_MARGIN).min(total);
        (from, to.min(from + READ_LIMIT).max(from))
    }

    /// The text between two UTF-16 offsets, moved inward so a surrogate pair
    /// is never cut; returns the text and its real start.
    pub fn utf16_slice(text: &str, from: usize, to: usize) -> Option<(String, usize)> {
        let units: Vec<u16> = text.encode_utf16().collect();
        let mut from = from.min(units.len());
        let mut to = to.min(units.len());
        if from < to && (0xDC00..=0xDFFF).contains(&units[from]) {
            from += 1;
        }
        if from < to && (0xD800..=0xDBFF).contains(&units[to - 1]) {
            to -= 1;
        }
        if from > to {
            return None;
        }
        String::from_utf16(&units[from..to]).ok().map(|text| (text, from))
    }

    /// Where the field is now, from three attributes: cheap enough to ask
    /// while something is drawn for it. Never reads text. The timer that asks
    /// has just passed the full privacy gate, so its walks are not repeated.
    pub fn glance(field: &TextField) -> Option<Glance> {
        if super::extension_owns_pid(super::field_pid_for(field.token)) {
            return None;
        }
        let element = element_for(field.token)?;
        // SAFETY: attribute reads on the retained element of this field.
        unsafe {
            let _ = element.set_messaging_timeout(MESSAGING_TIMEOUT);
            Some(Glance { frame: frame_of(&element)?, top: visible_range_of(&element).map(|(start, _)| start) })
        }
    }

    /// Visible part and visible text range of the field.
    pub fn geometry(field: &TextField) -> Option<FieldGeometry> {
        if !writing_target_allowed_now(field) {
            return None;
        }
        let element = element_for(field.token)?;
        // SAFETY: attribute reads on the retained element of this field.
        unsafe {
            let _ = element.set_messaging_timeout(MESSAGING_TIMEOUT);
            let own = frame_of(&element);
            // TextEdit's text area is as tall as the whole document; its
            // scroll area is what is on screen.
            let scroll = copy_attribute(&element, "AXParent")
                .and_then(|value| value.downcast::<AXUIElement>().ok())
                .filter(|parent| string_attribute(parent, "AXRole").as_deref() == Some("AXScrollArea"))
                .and_then(|parent| frame_of(&parent));
            let window = copy_attribute(&element, "AXWindow")
                .and_then(|value| value.downcast::<AXUIElement>().ok())
                .and_then(|window| frame_of(&window));
            let mut visible = own;
            for frame in [scroll, window].into_iter().flatten() {
                visible = visible.and_then(|visible| intersect(visible, frame));
            }
            Some(FieldGeometry { visible, visible_range: visible_range_of(&element) })
        }
    }

    /// The box around one UTF-16 range of the field. A range that wraps gets
    /// one box around all of it, so underlines use [`Pass`] instead.
    pub fn bounds_for_range(field: &TextField, start: usize, length: usize) -> Option<Rect> {
        if !writing_target_allowed_now(field) {
            return None;
        }
        let element = element_for(field.token)?;
        let _ = unsafe { element.set_messaging_timeout(MESSAGING_TIMEOUT) };
        if let Some(rect) = native_bounds(&element, start, length) {
            return Some(rect);
        }
        match text_runs_of(field, &element) {
            Ok(runs) => runs.extent(&mut AxTree, start, start.checked_add(length)?),
            Err(refusal) if refusal.is_about_the_text() => None,
            // SAFETY: the element is retained for the synchronous calls.
            Err(_) => unsafe { marker_bounds_for_element(field, &element, start, length) },
        }
    }

    fn native_bounds(element: &AXUIElement, start: usize, length: usize) -> Option<Rect> {
        let range = CFRange { location: isize::try_from(start).ok()?, length: isize::try_from(length).ok()? };
        // SAFETY: the range value outlives the call; the answer is checked.
        unsafe { parameterized(element, "AXBoundsForRange", ax_range_value(range)?.as_ref()) }
            .and_then(rect_from_ax_value)
    }

    /// One drawing pass over a field: many ranges, one walk of its text runs
    /// and a bounded number of requests.
    pub struct Pass<'a> {
        field: &'a TextField,
        element: Option<CFRetained<AXUIElement>>,
        /// Set once the field itself had no answer and its runs did.
        runs: Option<Rc<Runs<CFRetained<AXUIElement>>>>,
        refusal: Option<Refusal>,
        budget: Budget,
        started: Instant,
    }

    impl<'a> Pass<'a> {
        pub fn new(field: &'a TextField) -> Self {
            let element = element_for(field.token);
            if let Some(element) = element.as_deref() {
                // SAFETY: the element is retained.
                let _ = unsafe { element.set_messaging_timeout(MESSAGING_TIMEOUT) };
            }
            Self { field, element, runs: None, refusal: None, budget: Budget::default(), started: Instant::now() }
        }

        /// Rectangles asked for so far.
        pub fn asked(&self) -> usize {
            self.budget.asked
        }

        /// Whether missing lines say something about the app: not when this
        /// one text was refused or the pass ended before all was asked.
        pub fn is_conclusive(&mut self) -> bool {
            self.refusal.is_none() && self.budget.take(0, self.started.elapsed())
        }

        /// Whether this text was refused as a whole; that is logged already.
        pub fn is_refused(&self) -> bool {
            self.refusal.is_some()
        }

        /// The boxes of a range, one per visual line. Empty when there is any
        /// doubt about the place of a part of it.
        pub fn lines(&mut self, start: usize, end: usize) -> Vec<Rect> {
            if end <= start || !self.budget.take(0, self.started.elapsed()) || !writing_target_allowed_now(self.field) {
                return Vec::new();
            }
            let Some(element) = self.element.clone() else { return Vec::new() };
            if self.runs.is_none() {
                if let Some(lines) = self.native_lines(&element, start, end) {
                    return lines;
                }
                match text_runs_of(self.field, &element) {
                    Ok(runs) => self.runs = Some(runs),
                    Err(refusal) if refusal.is_about_the_text() => {
                        self.refusal = Some(refusal);
                        return Vec::new();
                    }
                    Err(_) => return self.marker_lines(&element, start, end),
                }
            }
            let Some(runs) = self.runs.clone() else { return Vec::new() };
            let mut tree = Counted { tree: AxTree, budget: &mut self.budget, started: self.started };
            FAILED_STEP.set(None);
            let lines = runs.lines(&mut tree, start, end);
            if lines.is_none() && FAILED_STEP.get().is_none() {
                FAILED_STEP.set(Some("lines-unclear"));
            }
            lines.unwrap_or_default()
        }

        /// The field's own answer, one box per visual line.
        fn native_lines(&mut self, element: &AXUIElement, start: usize, end: usize) -> Option<Vec<Rect>> {
            let mut answers = Vec::new();
            let pieces = split_by_lines(
                start,
                end,
                |index| {
                    let line = line_of(element, index);
                    answers.push(line);
                    line
                },
                |line| range_of_line(element, line),
            );
            let told = pieces.len() > 1 || matches!(answers[..], [Some(first), Some(last)] if first == last);
            let (budget, started) = (&mut self.budget, self.started);
            let mut ask = |start: usize, length: usize| {
                budget.take(1, started.elapsed()).then(|| native_bounds(element, start, length)).flatten()
            };
            if told {
                return pieces.into_iter().map(|(from, to)| ask(from, to - from)).collect();
            }
            // The app does not tell its lines: a box around two lines would
            // put the underline below words that are not marked.
            let offset = self.field.slice.unwrap_or(0);
            let letters = measured(&self.field.value, start.checked_sub(offset)?, end.checked_sub(offset)?);
            visual_lines(&letters, |at, length| ask(at + offset, length))
        }

        fn marker_lines(&mut self, element: &AXUIElement, start: usize, end: usize) -> Vec<Rect> {
            let offset = self.field.slice.unwrap_or(0);
            let (Some(from), Some(to)) = (start.checked_sub(offset), end.checked_sub(offset)) else {
                return Vec::new();
            };
            let (field, budget, started) = (self.field, &mut self.budget, self.started);
            visual_lines(&measured(&field.value, from, to), |at, length| {
                if !budget.take(MARKER_REQUESTS, started.elapsed()) {
                    return step("pass-limit", None);
                }
                // SAFETY: the element is retained for the synchronous calls.
                unsafe { marker_bounds_for_element(field, element, at + offset, length) }
            })
            .unwrap_or_default()
        }
    }

    /// One answer by text markers takes about this many requests.
    const MARKER_REQUESTS: usize = 8;

    /// The live accessibility tree.
    struct AxTree;

    /// Counts the rectangles of one pass and stops answering at its end.
    struct Counted<'a> {
        tree: AxTree,
        budget: &'a mut Budget,
        started: Instant,
    }

    impl Tree for AxTree {
        type Id = CFRetained<AXUIElement>;

        fn open(&mut self, id: &Self::Id) -> Node<Self::Id> {
            // SAFETY: the node is retained by the walk; values are checked.
            // The text is asked of text runs only, never of a control.
            unsafe {
                let _ = id.set_messaging_timeout(MESSAGING_TIMEOUT);
                let (role, children) = role_and_children(id);
                match role.as_deref() {
                    Some("AXStaticText") => {
                        Node::Run { text: string_attribute(id, "AXValue").unwrap_or_default(), marker: false }
                    }
                    Some("AXListMarker") => {
                        let text = string_attribute(id, "AXValue").unwrap_or_default();
                        Node::Run { text, marker: true }
                    }
                    Some("AXTextField" | "AXTextArea" | "AXComboBox" | "AXButton") => Node::Control,
                    _ => Node::Group(children),
                }
            }
        }

        fn bounds(&mut self, id: &Self::Id, start: usize, length: usize) -> Option<Rect> {
            step("text-run-bounds", native_bounds(id, start, length))
        }
    }

    impl Tree for Counted<'_> {
        type Id = CFRetained<AXUIElement>;

        fn open(&mut self, id: &Self::Id) -> Node<Self::Id> {
            self.tree.open(id)
        }

        fn bounds(&mut self, id: &Self::Id, start: usize, length: usize) -> Option<Rect> {
            if !self.budget.take(1, self.started.elapsed()) {
                return step("pass-limit", None);
            }
            self.tree.bounds(id, start, length)
        }
    }

    /// The last walk of a field, see `still_answers`.
    struct RunCache {
        token: u64,
        text: String,
        slice: Option<usize>,
        at: Instant,
        found: Result<Rc<Runs<CFRetained<AXUIElement>>>, Refusal>,
    }

    thread_local! {
        static RUNS: std::cell::RefCell<Option<RunCache>> = const { std::cell::RefCell::new(None) };
    }

    /// Rich web editors answer `AXBoundsForRange` with an empty rectangle on
    /// the field itself and correctly on the text runs inside it.
    fn text_runs_of(field: &TextField, element: &AXUIElement) -> Result<Rc<Runs<CFRetained<AXUIElement>>>, Refusal> {
        RUNS.with_borrow_mut(|cache| {
            let mut logged = None;
            if let Some(kept) = cache.as_ref().filter(|kept| kept.token == field.token) {
                let same = kept.text == field.value && kept.slice == field.slice;
                logged = kept.found.as_ref().err().copied();
                if still_answers(logged, same, kept.at.elapsed()) {
                    return kept.found.clone();
                }
            }
            let started = Instant::now();
            let found = walk(field, element).map(Rc::new);
            let took = started.elapsed();
            match &found {
                Ok(runs) => log::debug!("[gloss] text runs: {} nodes in {} ms", runs.nodes, took.as_millis()),
                Err(refusal) if refusal.is_about_the_text() && logged != Some(*refusal) => {
                    let units = field.value.encode_utf16().count();
                    log::info!("{}", refusal.log_line(units, field.slice.is_some(), took));
                }
                Err(_) => {}
            }
            let answer = found.clone();
            *cache = Some(RunCache {
                token: field.token,
                text: field.value.clone(),
                slice: field.slice,
                at: Instant::now(),
                found,
            });
            answer
        })
    }

    fn walk(field: &TextField, element: &AXUIElement) -> Result<Runs<CFRetained<AXUIElement>>, Refusal> {
        // SAFETY: the caller retains the authorized field element.
        let read = || unsafe { string_attribute(element, "AXValue") };
        let text = whole_text(&field.value, field.slice, read)?;
        let elapsed = stopwatch();
        let (_, roots) = unsafe { role_and_children(element) };
        Runs::collect(&mut AxTree, roots, &text, elapsed)
    }

    /// Whether the last walk of this field refused its text. That says
    /// nothing about the app, so the app's level must not follow from it.
    pub fn text_refusal(field: &TextField) -> Option<Refusal> {
        RUNS.with_borrow(|cache| {
            let kept = cache.as_ref().filter(|kept| kept.token == field.token)?;
            kept.found.as_ref().err().copied().filter(|refusal| refusal.is_about_the_text())
        })
    }

    /// Lets the text of the last walk go together with its field.
    pub fn forget_runs() {
        RUNS.with_borrow_mut(|cache| *cache = None);
    }

    /// The role and the children of a node, in one request.
    unsafe fn role_and_children(element: &AXUIElement) -> (Option<String>, Vec<CFRetained<AXUIElement>>) {
        let names = [CFString::from_static_str("AXRole"), CFString::from_static_str("AXChildren")];
        let names = CFArray::from_retained_objects(&names);
        let mut values: *const CFArray = std::ptr::null();
        // SAFETY: the names and the out pointer live through the call; on
        // success it holds a +1 array with one value for each name.
        unsafe {
            let status = element.copy_multiple_attribute_values(
                names.as_opaque(),
                AXCopyMultipleAttributeOptions(0),
                NonNull::from(&mut values),
            );
            let Some(values) = NonNull::new(values.cast_mut()).filter(|_| status == AXError::Success) else {
                return (None, Vec::new());
            };
            let values: CFRetained<CFArray<CFType>> = CFRetained::cast_unchecked(CFRetained::from_raw(values));
            let role = values.get(0).and_then(|role| role.downcast::<CFString>().ok()).map(|role| role.to_string());
            let children = values
                .get(1)
                .and_then(|children| children.downcast::<CFArray>().ok())
                .map(|children| CFRetained::cast_unchecked::<CFArray<CFType>>(children))
                .map(|children| children.iter().filter_map(|child| child.downcast::<AXUIElement>().ok()).collect())
                .unwrap_or_default();
            (role, children)
        }
    }

    /// Reads supported parameterized attribute names for one still-authorized
    /// field. A failed AX names query is reported as an empty list, never as
    /// values or text from the field.
    pub fn parameterized_attribute_names(field: &TextField) -> Option<Vec<String>> {
        if !writing_target_allowed_now(field) {
            return None;
        }
        let element = element_for(field.token)?;
        // SAFETY: the array out pointer is valid and the Copy rule transfers
        // ownership of the returned +1 CFArray on success.
        unsafe {
            let _ = element.set_messaging_timeout(MESSAGING_TIMEOUT);
            let mut names: *const CFArray = std::ptr::null();
            let status = element.copy_parameterized_attribute_names(NonNull::from(&mut names));
            if status != AXError::Success {
                return Some(Vec::new());
            }
            let Some(names) = NonNull::new(names.cast_mut()) else { return Some(Vec::new()) };
            let names = CFRetained::from_raw(names);
            let names: CFRetained<CFArray<CFType>> = CFRetained::cast_unchecked(names);
            Some(
                names.iter().filter_map(|name| name.downcast::<CFString>().ok().map(|name| name.to_string())).collect(),
            )
        }
    }

    /// The box of a range by its place in the whole page. The page counts its
    /// own characters, so the text found there must be the text of the field.
    unsafe fn marker_bounds_for_element(
        field: &TextField,
        element: &AXUIElement,
        start: usize,
        length: usize,
    ) -> Option<Rect> {
        let from = start.checked_sub(field.slice.unwrap_or(0))?;
        let (expected, _) = utf16_slice(&field.value, from, from.checked_add(length)?)?;
        // SAFETY: the retained element is valid for the synchronous metadata
        // and marker calls below.
        let _ = unsafe { element.set_messaging_timeout(MESSAGING_TIMEOUT) };
        let document = step("marker-document", unsafe { text_document_root(element) })?;
        // Chromium's AXStartTextMarker is rooted at the document even when
        // read from a descendant. Ask this editable element for its own range.
        let field_marker_range =
            step("marker-field-range", unsafe { parameterized(element, "AXTextMarkerRangeForUIElement", element) })?;
        let field_start = field_start_offset(
            &field_marker_range,
            |range| {
                let range = range.downcast_ref::<AXTextMarkerRange>()?;
                // SAFETY: the returned start marker is retained until the
                // document index query completes.
                Some(unsafe { CFRetained::cast_unchecked(range.start_marker()) })
            },
            |marker| {
                let value = unsafe { parameterized(&document, "AXIndexForTextMarker", marker) }?;
                value.downcast::<CFNumber>().ok()?.as_i64().and_then(|index| usize::try_from(index).ok())
            },
        );
        let document_offset = step("marker-field-start", field_start)?;
        // SAFETY: this retained AX element remains valid for the synchronous
        // attribute calls below.
        let _ = unsafe { document.set_messaging_timeout(MESSAGING_TIMEOUT) };
        FAILED_STEP.set(None);
        let found = marker_bounds_for_range(
            document_offset,
            start,
            length,
            |index| {
                // Chromium parses AXTextMarkerForIndex through a signed int.
                let index = i32::try_from(index).ok()?;
                let index = CFNumber::new_i32(index);
                // SAFETY: the number is retained until the synchronous AX call returns.
                step("marker-for-index", unsafe { parameterized(&document, "AXTextMarkerForIndex", index.as_ref()) })
            },
            |marker| {
                // SAFETY: the marker is retained for the synchronous AX call.
                let value = unsafe { parameterized(&document, "AXIndexForTextMarker", marker) }?;
                value.downcast::<CFNumber>().ok()?.as_i64().and_then(|index| usize::try_from(index).ok())
            },
            |start_marker, end_marker| {
                // SAFETY: both markers are retained for the synchronous AX call.
                step("marker-range", unsafe { unordered_text_marker_range(&document, start_marker, end_marker) })
            },
            |range| {
                // SAFETY: the range object is retained through every call.
                let found = unsafe { parameterized(&document, "AXStringForTextMarkerRange", &range) }?;
                if !same_text(&found.downcast::<CFString>().ok()?.to_string(), &expected) {
                    return step("marker-text-differs", None);
                }
                let value = unsafe { parameterized(&document, "AXBoundsForTextMarkerRange", &range) };
                step("marker-bounds", value.and_then(rect_from_ax_value))
            },
        );
        // Every other step has named itself by now.
        if found.is_none() && FAILED_STEP.get().is_none() { step("marker-index-differs", None) } else { found }
    }

    /// Finds the nearest document root with a bounded metadata-only parent
    /// walk. Without a confirmed root, text-marker indices are ambiguous.
    unsafe fn text_document_root(element: &AXUIElement) -> Option<CFRetained<AXUIElement>> {
        const MAX_ANCESTORS: usize = 64;
        // SAFETY: `element` is a live borrowed AX object retained by the caller.
        let mut current = unsafe { CFRetained::retain(NonNull::from(element)) };
        for _ in 0..MAX_ANCESTORS {
            // SAFETY: each retained ancestor remains valid for these AX reads.
            let _ = unsafe { current.set_messaging_timeout(MESSAGING_TIMEOUT) };
            if unsafe { string_attribute(&current, "AXRole") }.as_deref() == Some("AXWebArea") {
                return Some(current);
            }
            current = unsafe { copy_attribute(&current, "AXParent") }?.downcast::<AXUIElement>().ok()?;
        }
        None
    }

    unsafe fn unordered_text_marker_range(
        element: &AXUIElement,
        start_marker: &CFType,
        end_marker: &CFType,
    ) -> Option<CFRetained<CFType>> {
        let markers = CFArray::<CFType>::from_objects(&[start_marker, end_marker]);
        // SAFETY: CFArray contains the two retained AX text markers.
        let markers: CFRetained<CFType> = unsafe { CFRetained::cast_unchecked(markers) };
        // SAFETY: the marker array remains retained through the AX call.
        unsafe { parameterized(element, "AXTextMarkerRangeForUnorderedTextMarkers", &markers) }
    }

    fn rect_from_ax_value(value: CFRetained<CFType>) -> Option<Rect> {
        let value = value.downcast::<AXValue>().ok()?;
        let mut rect = CGRect { origin: CGPoint { x: 0.0, y: 0.0 }, size: CGSize { width: 0.0, height: 0.0 } };
        // SAFETY: `rect` is a valid CGRect out pointer for this AXValue read.
        if !unsafe { value.value(AXValueType::CGRect, NonNull::from(&mut rect).cast()) } {
            return None;
        }
        let rect = Rect { x: rect.origin.x, y: rect.origin.y, width: rect.size.width, height: rect.size.height };
        (rect.x.is_finite()
            && rect.y.is_finite()
            && rect.width.is_finite()
            && rect.height.is_finite()
            && rect.width > 0.0
            && rect.height > 0.0)
            .then_some(rect)
    }

    /// `AXLineForIndex`: the visual line that holds a UTF-16 index.
    pub fn line_for_index(field: &TextField, index: usize) -> Option<usize> {
        if !writing_target_allowed_now(field) {
            return None;
        }
        line_of(&*element_for(field.token)?, index)
    }

    fn line_of(element: &AXUIElement, index: usize) -> Option<usize> {
        let number = CFNumber::new_isize(index as isize);
        // SAFETY: the number outlives the call; the answer is checked.
        let value = unsafe { parameterized(element, "AXLineForIndex", number.as_ref()) }?;
        value.downcast::<CFNumber>().ok()?.as_i64().filter(|line| *line >= 0).map(|line| line as usize)
    }

    /// `AXRangeForLine`: the UTF-16 `(location, length)` of a visual line.
    pub fn range_for_line(field: &TextField, line: usize) -> Option<(usize, usize)> {
        if !writing_target_allowed_now(field) {
            return None;
        }
        range_of_line(&*element_for(field.token)?, line)
    }

    fn range_of_line(element: &AXUIElement, line: usize) -> Option<(usize, usize)> {
        let number = CFNumber::new_isize(line as isize);
        // SAFETY: the number outlives the call; the answer is checked.
        let range = unsafe {
            let value = parameterized(element, "AXRangeForLine", number.as_ref())?.downcast::<AXValue>().ok()?;
            ax_range(&value)?
        };
        Some((range.location.max(0) as usize, range.length.max(0) as usize))
    }

    /// Frames of all active screens, in the same coordinates as Accessibility.
    pub fn screens() -> Vec<Rect> {
        let mut ids = [0u32; 16];
        let mut count = 0u32;
        // SAFETY: both out pointers are valid for the given capacity.
        let status = unsafe { CGGetActiveDisplayList(ids.len() as u32, ids.as_mut_ptr(), &mut count) };
        if status.0 != 0 {
            return Vec::new();
        }
        ids[..(count as usize).min(ids.len())]
            .iter()
            .map(|id| {
                let bounds = CGDisplayBounds(*id);
                Rect { x: bounds.origin.x, y: bounds.origin.y, width: bounds.size.width, height: bounds.size.height }
            })
            .collect()
    }

    /// Every screen as `(whole, usable)`; the usable part leaves out the menu
    /// bar and the Dock. Empty away from the main thread.
    pub fn usable_screens() -> Vec<(Rect, Rect)> {
        let Some(mtm) = objc2::MainThreadMarker::new() else { return Vec::new() };
        let height = main_screen_height();
        // The flip between the two coordinate systems is its own inverse.
        let flipped = |frame: CGRect| {
            let (origin, size) = (frame.origin, frame.size);
            to_appkit(Rect { x: origin.x, y: origin.y, width: size.width, height: size.height }, height)
        };
        NSScreen::screens(mtm).iter().map(|screen| (flipped(screen.frame()), flipped(screen.visibleFrame()))).collect()
    }

    /// Height of the main screen (the one with the menu bar), which turns
    /// Accessibility coordinates into AppKit ones.
    pub fn main_screen_height() -> f64 {
        CGDisplayBounds(CGMainDisplayID()).size.height
    }

    /// The app behind a process: name, bundle id, version and whether it is
    /// built on Electron.
    pub fn app_identity(pid: i32) -> AppIdentity {
        let Some(running) = NSRunningApplication::runningApplicationWithProcessIdentifier(pid) else {
            return AppIdentity::default();
        };
        let name = running.localizedName().map(|name| name.to_string()).unwrap_or_default();
        let bundle = running.bundleIdentifier().map(|id| id.to_string()).unwrap_or_else(|| name.clone());
        let path = running.bundleURL().and_then(|url| url.path()).map(|path| path.to_string());
        let version = path
            .as_deref()
            .and_then(|path| NSBundle::bundleWithPath(&NSString::from_str(path)))
            .and_then(|bundle| {
                ["CFBundleShortVersionString", "CFBundleVersion"].iter().find_map(|key| {
                    bundle
                        .objectForInfoDictionaryKey(&NSString::from_str(key))
                        .and_then(|value| value.downcast::<NSString>().ok())
                        .map(|value| value.to_string())
                        .filter(|value| !value.trim().is_empty())
                })
            })
            .unwrap_or_default();
        let electron = path
            .as_deref()
            .is_some_and(|path| Path::new(path).join("Contents/Frameworks/Electron Framework.framework").exists());
        AppIdentity { name, bundle, version, electron }
    }

    /// Asks an Electron app to build its accessibility tree, the way its
    /// documentation tells assistive apps to. True when the app accepted.
    /// Never asked of a security surface.
    pub fn enable_manual_accessibility(pid: i32) -> bool {
        if !is_foreign_pid(pid) || !text_access_allowed_now() {
            return false;
        }
        // SAFETY: a boolean attribute on the application element.
        unsafe {
            let application = AXUIElement::new_application(pid);
            let _ = application.set_messaging_timeout(MESSAGING_TIMEOUT);
            application.set_attribute_value(&CFString::from_static_str("AXManualAccessibility"), CFBoolean::new(true))
                == AXError::Success
        }
    }

    unsafe fn visible_range_of(element: &AXUIElement) -> Option<(usize, usize)> {
        // SAFETY: attribute read on a retained element.
        unsafe {
            copy_attribute(element, "AXVisibleCharacterRange")
                .and_then(|value| value.downcast::<AXValue>().ok())
                .and_then(|value| ax_range(&value))
                .map(|range| (range.location.max(0) as usize, range.length.max(0) as usize))
        }
    }

    unsafe fn string_for_range(element: &AXUIElement, start: usize, length: usize) -> Option<String> {
        // SAFETY: the range value outlives the call; the answer is checked.
        unsafe {
            let range = ax_range_value(CFRange { location: start as isize, length: length as isize })?;
            let value = parameterized(element, "AXStringForRange", range.as_ref())?;
            value.downcast::<CFString>().ok().map(|text| text.to_string())
        }
    }

    unsafe fn parameterized(
        element: &AXUIElement,
        name: &'static str,
        parameter: &CFType,
    ) -> Option<CFRetained<CFType>> {
        let attribute = CFString::from_static_str(name);
        let mut value: *const CFType = std::ptr::null();
        // SAFETY: `value` is a valid out pointer; on success it holds a +1 reference.
        let status =
            unsafe { element.copy_parameterized_attribute_value(&attribute, parameter, NonNull::from(&mut value)) };
        if status != AXError::Success {
            return None;
        }
        // SAFETY: the Copy rule hands over the returned reference.
        Some(unsafe { CFRetained::from_raw(NonNull::new(value.cast_mut())?) })
    }

    unsafe fn string_attribute(element: &AXUIElement, name: &'static str) -> Option<String> {
        // SAFETY: attribute read on a retained element.
        unsafe {
            copy_attribute(element, name)
                .and_then(|value| value.downcast::<CFString>().ok())
                .map(|value| value.to_string())
        }
    }

    unsafe fn frame_of(element: &AXUIElement) -> Option<Rect> {
        // SAFETY: attribute reads on a retained element.
        unsafe {
            let (x, y) = copy_attribute(element, "AXPosition")
                .and_then(|value| value.downcast::<AXValue>().ok())
                .and_then(|value| super::ax_point(&value))?;
            let (width, height) = copy_attribute(element, "AXSize")
                .and_then(|value| value.downcast::<AXValue>().ok())
                .and_then(|value| super::ax_size(&value))?;
            Some(Rect { x, y, width, height })
        }
    }
}

struct MacClipboard {
    board: Retained<NSPasteboard>,
}

impl Clipboard for MacClipboard {
    fn snapshot(&mut self) -> ClipSnapshot {
        let Some(items) = self.board.pasteboardItems() else {
            return Vec::new();
        };
        items
            .iter()
            .map(|item| ClipItem {
                representations: item
                    .types()
                    .iter()
                    .filter_map(|kind| item.dataForType(&kind).map(|data| (kind.to_string(), data.to_vec())))
                    .collect(),
            })
            .collect()
    }

    fn restore(&mut self, snapshot: ClipSnapshot) {
        self.board.clearContents();
        if snapshot.is_empty() {
            return;
        }
        let objects: Vec<Retained<ProtocolObject<dyn NSPasteboardWriting>>> = snapshot
            .iter()
            .map(|item| {
                let pasteboard_item = NSPasteboardItem::new();
                for (kind, bytes) in &item.representations {
                    pasteboard_item.setData_forType(&NSData::with_bytes(bytes), &NSString::from_str(kind));
                }
                ProtocolObject::from_retained(pasteboard_item)
            })
            .collect();
        self.board.writeObjects(&NSArray::from_retained_slice(&objects));
    }

    fn clear(&mut self) {
        self.board.clearContents();
    }

    fn read_text(&mut self) -> Option<String> {
        // SAFETY: NSPasteboardTypeString is a constant provided by AppKit.
        let kind = unsafe { NSPasteboardTypeString };
        self.board.stringForType(kind).map(|text| text.to_string())
    }

    fn write_text(&mut self, text: &str, transient: bool) -> bool {
        self.board.clearContents();
        let item = NSPasteboardItem::new();
        // SAFETY: NSPasteboardTypeString is a constant provided by AppKit.
        let kind = unsafe { NSPasteboardTypeString };
        let ok = item.setString_forType(&NSString::from_str(text), kind);
        if transient {
            item.setData_forType(&NSData::new(), &NSString::from_str(TRANSIENT_TYPE));
        }
        ok && self.board.writeObjects(&NSArray::from_retained_slice(&[ProtocolObject::from_retained(item)]))
    }

    fn change_count(&mut self) -> Option<i64> {
        Some(self.board.changeCount() as i64)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// macOS 27.3 answers the old question with yes as soon as one app is
    /// allowed, so only the question about all apps means full access.
    #[test]
    fn one_allowed_app_is_not_full_access() {
        assert_eq!(super::access_from(true, Some(false)), super::Permission::Partial);
        assert_eq!(super::access_from(true, Some(true)), super::Permission::Granted);
        assert_eq!(super::access_from(false, Some(false)), super::Permission::Missing);
        // Before 27.3 there is only one answer, and it means all apps.
        assert_eq!(super::access_from(true, None), super::Permission::Granted);
        assert_eq!(super::access_from(false, None), super::Permission::Missing);
    }

    #[test]
    fn microphone_status_maps_every_av_foundation_answer() {
        assert_eq!(microphone_from_status(3), MicrophoneAccess::Granted);
        assert_eq!(microphone_from_status(2), MicrophoneAccess::Missing);
        assert_eq!(microphone_from_status(1), MicrophoneAccess::Missing);
        assert_eq!(microphone_from_status(0), MicrophoneAccess::NotAsked);
        assert_eq!(microphone_from_status(7), MicrophoneAccess::NotAsked);
    }

    #[test]
    fn reading_microphone_access_answers_without_a_prompt() {
        // The query only reads the stored decision; any answer is valid here.
        let access = microphone_access();
        assert_ne!(access, MicrophoneAccess::NotRequired);
    }

    #[test]
    fn gloss_itself_is_never_a_foreign_process() {
        assert!(!is_foreign_pid(std::process::id() as i32));
        assert!(is_foreign_pid(1));
    }

    /// AppKit answers an Accessibility query about gloss's own process on
    /// the calling thread, and WebKit stops the app when its web view is asked
    /// from the field reader's thread. Every read of the frontmost app goes
    /// through the guard that leaves gloss itself out.
    #[test]
    fn every_frontmost_accessibility_read_leaves_gloss_itself_out() {
        let source = include_str!("macos.rs");
        let production = &source[..source.find("#[cfg(test)]\nmod tests {").unwrap()];
        let guards = [
            ("unsafe fn focused_element_is_secure(", "is_foreign_pid(pid)"),
            ("fn extension_owns_focus()", "foreign_frontmost_application()"),
            ("fn selected_text(", "foreign_frontmost_application()"),
            ("fn read_focused_field_from(", "is_foreign_pid(pid)"),
            ("pub fn read_focus()", "foreign_frontmost_application()"),
            ("pub fn enable_manual_accessibility(", "is_foreign_pid(pid)"),
        ];
        for (function, guard) in guards {
            let body = fn_body(production, function);
            let (before, _) = body.split_once("AXUIElement::new_application(").expect("AX call exists");
            assert!(before.contains(guard), "unguarded AX read in {function}");
        }
        assert_eq!(production.matches("AXUIElement::new_application(").count(), guards.len());
        let raw_frontmost = production.matches("NSWorkspace::sharedWorkspace().frontmostApplication()").count();
        // Only the guard itself, the AppKit-only identity and `focused_app`
        // may ask AppKit for the frontmost app directly.
        assert_eq!(raw_frontmost, 3);
    }

    #[test]
    fn long_text_is_read_around_its_visible_part() {
        use text_geometry::{READ_LIMIT, SLICE_MARGIN, slice_bounds};
        assert_eq!(slice_bounds(30_000, 3_000, 50_000), (30_000 - SLICE_MARGIN, 33_000 + SLICE_MARGIN));
        assert_eq!(slice_bounds(500, 3_000, 50_000), (0, 3_500 + SLICE_MARGIN), "the margin stops at the start");
        assert_eq!(slice_bounds(48_000, 3_000, 50_000), (46_000, 50_000), "and at the end");
        let (from, to) = slice_bounds(10_000, 40_000, 60_000);
        assert_eq!(to - from, READ_LIMIT, "a huge visible part is still capped");
    }

    #[test]
    fn a_slice_never_cuts_a_surrogate_pair() {
        use text_geometry::utf16_slice;
        let text = "a\u{1F600}b\u{1F600}c";
        // Units: a, high, low, b, high, low, c.
        assert_eq!(utf16_slice(text, 2, 5), Some(("b".to_owned(), 3)));
        assert_eq!(utf16_slice(text, 0, 3), Some(("a\u{1F600}".to_owned(), 0)));
        assert_eq!(utf16_slice(text, 3, 7), Some(("b\u{1F600}c".to_owned(), 3)));
    }

    #[test]
    fn a_long_text_is_read_in_whole_sentences() {
        use text_geometry::{EDGE_LENGTH, SLICE_MARGIN, slice_bounds, utf16_slice, whole_part};
        let line = "Yesterday everybody discussed \u{1F600} recommendations. ";
        let text = line.repeat(600);
        let total = text.encode_utf16().count();
        // Every place of the screen in the text cuts the slice elsewhere.
        for shift in 0..line.encode_utf16().count() {
            let (start, length) = (12_000 + shift, 3_000);
            let (from, to) = slice_bounds(start, length, total);
            let (cut, cut_from) = utf16_slice(&text, from, to).expect("slice");
            let (part, at) = whole_part(&cut, cut_from, true, to - start - length);
            assert!(part.starts_with("Yesterday") && part.ends_with("recommendations."), "cut at {from}: {part:.20}");
            let end = at + part.encode_utf16().count();
            assert!(at <= start && end >= start + length, "the text on screen stays");
            assert_eq!(utf16_slice(&text, at, end), Some((part, at)), "and the offset is right");
        }
        const { assert!(EDGE_LENGTH < SLICE_MARGIN) };
    }

    #[test]
    fn long_text_slice_timing_reports_cursor_and_visible_windows() {
        use std::time::Instant;
        use text_geometry::{READ_LIMIT, slice_bounds, utf16_slice, whole_part};

        let text = "Yesterday everybody discussed recommendations. ".repeat(1_500);
        let total = text.encode_utf16().count();
        assert!(total > READ_LIMIT);
        let cases = [("cursor", 30_000, 1), ("visible", 29_500, 1_200)];

        for (name, start, length) in cases {
            let mut samples = Vec::with_capacity(40);
            for _ in 0..40 {
                let began = Instant::now();
                let (from, to) = slice_bounds(start, length, total);
                let (cut, cut_from) = utf16_slice(&text, from, to).expect("long-text slice");
                let (part, _) = whole_part(&cut, cut_from, to < total, to.saturating_sub(start + length));
                std::hint::black_box(part);
                samples.push(began.elapsed().as_micros());
            }
            samples.sort_unstable();
            let p50 = samples[samples.len() / 2];
            let p95 = samples[(samples.len() * 95).div_ceil(100) - 1];
            eprintln!(
                "m2-long-text-slice mode={name} total_utf16={total} visible_utf16={length} p50_us={p50} p95_us={p95} max_us={}",
                samples[samples.len() - 1]
            );
        }
    }

    #[test]
    fn sentence_range_writes_allow_long_field_slices_but_whole_write_stays_guarded() {
        let source = include_str!("macos.rs");
        let select = fn_body(source, "fn select_field_range(");
        let replace = fn_body(source, "fn replace_field_selection(");
        let whole = fn_body(source, "unsafe fn write_field(");

        assert!(!select.contains("field.slice.is_some()"), "range selection must support a long text slice");
        assert!(!replace.contains("field.slice.is_some()"), "range replacement must support a long text slice");
        assert!(whole.contains("field.slice.is_some()"), "whole-field writes must still refuse partial fields");
    }

    #[test]
    fn a_slice_without_sentences_loses_only_its_cut_words() {
        use text_geometry::whole_part;
        let words = "word ".repeat(600);
        let cut = format!("rd {words}wo");
        assert_eq!(whole_part(&cut, 100, true, 1_000), (words.trim_end().to_owned(), 103));
        assert_eq!(whole_part(&cut, 0, false, 0), (cut.clone(), 0), "the ends of the text are never cut");
        // What is on screen up to the cut is kept, only its half word goes.
        assert_eq!(whole_part("One. Two thr", 0, true, 0), ("One. Two".to_owned(), 0));
        // One endless word has no edge to look for.
        assert_eq!(whole_part("aaaa", 5, true, 9), ("aaaa".to_owned(), 5));
        assert_eq!(whole_part("a\nNew line. He sa", 7, true, 9), ("New line.".to_owned(), 9));
    }

    /// The source of one top-level function in this file, for the
    /// call-graph guard below.
    fn fn_source<'a>(source: &'a str, marker: &str) -> &'a str {
        let start = source.find(marker).expect("guarded function exists");
        let rest = &source[start..];
        let end = rest.find("\n}\n").expect("function ends at column zero");
        &rest[..end]
    }

    /// The exact source of one function at any indentation, brace-matched.
    /// Used for functions inside the `text_geometry` module, where the
    /// column-zero heuristic of [`fn_source`] would over-capture.
    fn fn_body<'a>(source: &'a str, marker: &str) -> &'a str {
        let start = source.find(marker).expect("guarded function exists");
        let open = start + source[start..].find('{').expect("function body opens");
        let mut depth = 0usize;
        for (index, byte) in source.bytes().enumerate().skip(open) {
            match byte {
                b'{' => depth += 1,
                b'}' => {
                    depth -= 1;
                    if depth == 0 {
                        return &source[start..=index];
                    }
                }
                _ => {}
            }
        }
        panic!("guarded function closes");
    }

    #[test]
    fn dictation_paste_uses_its_own_gate_and_the_strict_key_stays_strict() {
        let source = include_str!("macos.rs");
        let dictation = fn_source(source, "fn send_dictation_paste");
        assert!(dictation.contains("dictation_access_now"), "dictation paste follows the dictation verdict");
        assert!(!dictation.contains("text_access_allowed_now"), "dictation uses its own secure-input verdict");
        let strict = fn_source(source, "fn send_edit_key");
        assert!(strict.contains("text_access_allowed_now"), "checks and copy keep the strict gate");
    }

    #[test]
    fn privacy_call_graph_is_one_bounded_metadata_verdict() {
        let source = include_str!("macos.rs");
        // The one privacy verdict: global rules first, then the focused
        // element's own role and subrole. No recursion, no value attribute.
        let gate = fn_source(source, "fn privacy_gate_now()");
        let process = gate.find("map(process_identity)").expect("the process identity is passed to the policy");
        let secure_input = gate.find("secure_input_enabled").expect("system secure input runs");
        let secure_focus = gate.find("focused_element_is_secure").expect("secure focus is last");
        assert!(process < secure_input && secure_input < secure_focus, "global rules precede Accessibility focus");
        assert_eq!(gate.matches("decide(").count(), 1, "one pure decision call");
        assert!(!gate.contains("AXValue"), "the gate names no value attribute");

        let secure = fn_source(source, "unsafe fn focused_element_is_secure(");
        assert!(secure.contains("AXFocusedUIElement"), "focus metadata reads the focused element");
        assert!(!secure.contains("AXFocusedWindow"), "the window fallback never classifies focus");
        assert!(secure.contains("element_is_secure"), "classification uses the exact field check");
        assert!(!secure.contains("AXValue"), "focus metadata never reads a value");

        let element = fn_source(source, "unsafe fn element_is_secure");
        assert!(!element.contains("AXValue"), "element classification is metadata only");
        assert!(!element.contains("AXChildren"), "element classification never walks children");

        // The safe value reader itself refuses a secure role/subrole
        // before its closure can name a value attribute.
        let safe = fn_source(source, "fn read_value_if_safe");
        assert!(safe.contains("is_secure_field"), "the safe reader checks the exact secure rule first");

        // A secure descendant never denies an ordinary surface: the subtree
        // search refuses a secure child's value instead of returning it.
        let subtree = fn_source(source, "unsafe fn text_subtree");
        assert!(!subtree.contains("is_secure_field"), "a secure child never short-circuits the search");
        assert!(subtree.contains("read_value_if_safe"), "secure children are skipped by the safe reader");
        let reader = fn_source(source, "unsafe fn read_element");
        assert!(reader.contains("read_if_text"), "an ordinary root reads through the shared gate");
        let gate = fn_source(source, "fn read_if_text");
        assert!(gate.contains("node_is_secure"), "the root's own role denies the read");
    }

    #[test]
    fn focus_selection_is_one_shared_order_for_guard_and_reader() {
        // The tiny shared selector is the same code for the native adapter
        // and the fixture tests: focused element first, focused window
        // otherwise.
        assert_eq!(select_focus(|| Some("element"), || Some("window")), Some("element"));
        assert_eq!(select_focus(|| None::<&str>, || Some("window")), Some("window"));
        assert_eq!(select_focus(|| None::<&str>, || None), None);
        let source = include_str!("macos.rs");
        let focus = fn_source(source, "pub fn read_focus()");
        assert!(focus.contains("ax_focus_root"), "the reader selects focus through the shared adapter");
        let selected = focus.find("let selected = ax_focus_root").expect("the reader saves the selected root");
        let gate = focus.find("read_selected_focus").expect("the gate runs before reading");
        assert!(selected < gate, "selection comes before the saved-element gate");
        assert!(focus.contains("element_is_secure"), "the saved root is classified by its own role and subrole");
        let saved = fn_body(source, "pub fn read_selected_focus<T: Clone, R>");
        let secure = saved.find("secure(&selected)").expect("secure check");
        let owned = saved.find("owned(&selected)").expect("ownership check");
        let read = saved.find("read_focus_from_checked").expect("shared reader");
        assert!(secure < owned, "secure wins before the ownership marker");
        assert!(owned < read, "both gates deny before the shared reader");

        // A secure root answers nothing before any read.
        let reads = std::cell::Cell::new(0usize);
        let verdict = text_geometry::read_selected_focus(
            Some("password"),
            |_: &&str| true,
            |_: &&str| false,
            "nothing",
            || "focused-without-field",
            |_: &&str| NodeMeta {
                role: "AXTextField".into(),
                subrole: Some("AXSecureTextField".into()),
                editable: false,
                value_settable: false,
            },
            |_: &str| {
                reads.set(reads.get() + 1);
                "field"
            },
            |_: &str| None::<&str>,
            |_: &&str| false,
        );
        assert_eq!(verdict, "nothing", "a secure root is never read");
        assert_eq!(reads.get(), 0, "zero value callbacks run for a secure root");

        // An ordinary editor with a secure descendant is not a secure root:
        // the element-level check allows the surface and reads it.
        let reads = std::cell::Cell::new(0usize);
        let verdict = text_geometry::read_selected_focus(
            Some("editor"),
            |element: &&str| *element == "password",
            |_: &&str| false,
            "nothing",
            || "focused-without-field",
            |_: &&str| NodeMeta { role: "AXTextArea".into(), subrole: None, editable: true, value_settable: false },
            |_: &str| {
                reads.set(reads.get() + 1);
                "editor-text"
            },
            |_: &str| None::<&str>,
            |_: &&str| false,
        );
        assert_eq!(verdict, "editor-text", "an ordinary editor keeps working next to a secure field");
        assert_eq!(reads.get(), 1, "the ordinary root is read once");
    }

    #[test]
    fn a_focused_wrapper_checks_child_markers_before_any_value_probe() {
        let source = include_str!("macos.rs");
        // The focused element is the root when present, otherwise the
        // focused window, exactly as read_focus selects it. A window root is
        // a wrapper whose candidates are checked below. The selector keeps
        // the order in one place for the reader, the fallback and the
        // ownership guard.
        let selector = fn_source(source, "unsafe fn ax_focus_root");
        let element = selector.find("\"AXFocusedUIElement\"").expect("focused element is first");
        let window = selector.find("\"AXFocusedWindow\"").expect("focused window is the fallback");
        assert!(element < window, "the shared selector tries the focused element first");
        let selector_fn = fn_source(source, "fn select_focus<T>(");
        assert!(selector_fn.contains("or_else"), "the shared selector is one fallback order");
        let surface = fn_source(source, "unsafe fn extension_owns_focus()");
        assert!(surface.contains("owns_surface()"), "only a marker makes a surface the extension's");
        let read = fn_source(source, "unsafe fn extension_owns_focus_element");
        assert!(read.contains("stops_read()"), "an unchecked child still stops the read");
        let guard = fn_source(source, "unsafe fn focus_ownership");
        assert!(guard.contains("root_is_self"), "root metadata decides whether candidates are scanned");
        let root_decision = guard.find("root_is_self").expect("root decision");
        let candidate_scan = guard.find("ownership_children_block").expect("wrapper candidates are checked");
        assert!(root_decision < candidate_scan, "terminal roots skip candidate scanning");
        let children = fn_source(source, "unsafe fn ownership_children_block");
        assert!(children.contains("candidates_verdict"), "the candidate policy is shared");
        assert!(children.contains("dom_class_list"), "candidate ownership comes from class metadata");
        assert!(children.contains("ownership_ancestry_owned"), "a nested marker is found by bounded ancestry");
        assert!(!children.contains("AXValue"), "no candidate value is probed before the marker check");
        assert!(!children.contains("AXStringValue"), "no candidate string is probed before the marker check");
        // The writing read_focus runs the ownership guard on the saved root
        // and uses the writing-specific fallback that checks candidates
        // before the shared value-probing search.
        let focus = fn_source(source, "pub fn read_focus()");
        let gate = focus.find("extension_owns_focus_element").expect("read_focus gates writing");
        let search = focus.find("writing_fallback").expect("read_focus uses the checked fallback");
        assert!(gate < search, "ownership is decided before the checked fallback");
        let checked = fn_source(source, "unsafe fn writing_fallback");
        let candidates = checked.find("ownership_children_block").expect("candidates checked first");
        let subtree = checked.find("text_subtree").expect("the shared search still follows");
        assert!(candidates < subtree, "candidate metadata is checked before text_subtree probes values");
    }

    #[test]
    fn a_retained_target_is_checked_by_its_own_marker() {
        let source = include_str!("macos.rs");
        let target = fn_source(source, "pub(super) fn writing_target_allowed_now");
        assert!(target.contains("element_for(field.token)"), "the retained element is examined");
        assert!(target.contains("ownership_ancestry_owned"), "the target's own marker decides");
        assert!(!target.contains("AXFocusedUIElement"), "a retained target does not fall back to current focus");
    }

    #[test]
    fn one_access_verdict_runs_one_privacy_gate() {
        let source = include_str!("macos.rs");
        let full = fn_source(source, "pub(super) fn text_access_allowed_now");
        assert_eq!(
            full.matches("privacy_gate_now()").count(),
            1,
            "one verdict, one process/secure-input/focus decision"
        );
        // The global rules run before any Accessibility focus call.
        let gate = fn_source(source, "fn privacy_gate_now()");
        let process = gate.find("map(process_identity)").expect("process rule");
        let input = gate.find("secure_input_enabled").expect("secure input rule");
        let focus = gate.find("focused_element_is_secure").expect("focus rule");
        assert!(process < input && input < focus, "the cheap global rules never wait on focus");
    }

    #[test]
    fn secure_field_never_calls_the_value_reader() {
        let mut read = false;
        let value = read_value_if_safe("AXTextField", Some("AXSecureTextField"), || {
            read = true;
            Some("password")
        });
        assert_eq!(value, None);
        assert!(!read);
    }

    fn application(pid: i32) -> CFRetained<AXUIElement> {
        // SAFETY: creating an AX proxy does not read another app or require
        // permission; the test never requests attributes from this proxy.
        unsafe { AXUIElement::new_application(pid) }
    }

    #[test]
    fn repeated_proxies_share_a_token_until_the_last_lease_is_dropped() {
        let first = register(application(2_000_001), Some(2_000_001));
        let token = first.token;
        let second = register(application(2_000_001), Some(2_000_001));
        assert_eq!(token, second.token, "CFEqual identifies independently returned AX proxies");
        assert_eq!(matches_registered_element(token, &application(2_000_001)), Some(true));
        assert_eq!(matches_registered_element(token, &application(2_000_015)), Some(false));
        drop(first);
        assert!(element_for(token).is_some(), "another field clone still owns the target");
        drop(second);
        assert!(element_for(token).is_none(), "the last lease releases the registry's native reference");
        assert_eq!(matches_registered_element(token, &application(2_000_001)), None);
    }

    #[test]
    fn element_comparison_uses_cf_equal_across_distinct_leases() {
        let (first, second, other) = {
            let mut registry = ELEMENTS.lock().unwrap();
            (
                insert_registered(&mut registry, application(2_000_101), None),
                insert_registered(&mut registry, application(2_000_101), None),
                insert_registered(&mut registry, application(2_000_102), None),
            )
        };
        let same = crate::platform::observer::same_field_element;
        assert_ne!(first.token, second.token);
        assert_eq!(same(first.token, second.token), Some(true));
        assert_eq!(same(first.token, other.token), Some(false));
        let expired = first.token;
        drop(first);
        assert_eq!(same(expired, second.token), None);
    }

    /// A synthetic accessibility tree: metadata only, never app content.
    /// The committed JSON fixtures under `tests/fixtures/accessibility/`
    /// are deserialized below to check roles, terminality and fixture
    /// shapes without touching a live app.
    #[derive(Debug, Clone)]
    struct FixtureNode {
        meta: NodeMeta,
        children: Vec<FixtureNode>,
    }

    fn fixture_node(value: &serde_json::Value) -> FixtureNode {
        FixtureNode {
            meta: NodeMeta {
                role: value.get("role").and_then(|role| role.as_str()).unwrap_or_default().to_owned(),
                subrole: value.get("subrole").and_then(|subrole| subrole.as_str()).map(str::to_owned),
                editable: value.get("editable").and_then(|flag| flag.as_bool()).unwrap_or(false),
                value_settable: value.get("value_settable").and_then(|flag| flag.as_bool()).unwrap_or(false),
            },
            children: value
                .get("children")
                .and_then(|children| children.as_array())
                .map(|children| children.iter().map(fixture_node).collect())
                .unwrap_or_default(),
        }
    }

    fn meta(role: &str, subrole: Option<&str>, editable: bool, value_settable: bool) -> NodeMeta {
        NodeMeta { role: role.into(), subrole: subrole.map(str::to_owned), editable, value_settable }
    }

    /// The actual committed fixtures: Mail and Notes carry a plain
    /// `AXTextArea` (which already passed the baseline walk), while the
    /// Slack-style editable group and the Chrome-style settable web area
    /// are the cases the old walk lost to truncation.
    fn fixture_tree(name: &str) -> FixtureNode {
        let text = match name {
            "mail" => include_str!("../../tests/fixtures/accessibility/mail_textarea.json"),
            "notes" => include_str!("../../tests/fixtures/accessibility/notes_textarea.json"),
            "slack" => include_str!("../../tests/fixtures/accessibility/slack_group_editable.json"),
            "chrome" => include_str!("../../tests/fixtures/accessibility/chrome_webarea_settable.json"),
            "password" => include_str!("../../tests/fixtures/accessibility/password_secure.json"),
            "nested_password" => {
                include_str!("../../tests/fixtures/accessibility/wrapper_editable_nested_password.json")
            }
            "slider" => include_str!("../../tests/fixtures/accessibility/slider_settable.json"),
            "electron_textarea" => {
                include_str!("../../tests/fixtures/accessibility/electron_delayed_textarea.json")
            }
            "electron_group" => {
                include_str!("../../tests/fixtures/accessibility/electron_delayed_group.json")
            }
            "claude_b_2000" => {
                include_str!("../../tests/fixtures/accessibility/claude_axgroup_textarea_b_2000.json")
            }
            "claude_b_nogeom" => {
                include_str!("../../tests/fixtures/accessibility/claude_axgroup_textarea_b_nogeom.json")
            }
            "unusual_unknown" => {
                include_str!("../../tests/fixtures/accessibility/unusual_unknown_editable.json")
            }
            "unusual_scrollarea" => {
                include_str!("../../tests/fixtures/accessibility/unusual_scrollarea_settable.json")
            }
            "unusual_cell" => include_str!("../../tests/fixtures/accessibility/unusual_cell_editable.json"),
            "unusual_layoutarea" => {
                include_str!("../../tests/fixtures/accessibility/unusual_layoutarea_settable.json")
            }
            "unusual_secure" => {
                include_str!("../../tests/fixtures/accessibility/unusual_secure_subrole.json")
            }
            _ => panic!("unknown fixture"),
        };
        let value: serde_json::Value = serde_json::from_str(text).expect("fixture parses");
        fixture_node(&value)
    }

    #[test]
    fn plain_editor_roots_are_not_secure() {
        // A plain text area or an editable/grouping editor stays readable:
        // its own role and subrole are not the secure field.
        for name in ["mail", "notes", "slack", "chrome"] {
            let tree = fixture_tree(name);
            assert!(!node_is_secure(&tree.meta), "{name}: a plain editor is not a secure surface");
        }
    }

    #[test]
    fn editable_and_settable_paths_are_independent() {
        // AXEditable true and settable true each make an ordinary node a
        // typing place on its own, without the other signal.
        assert!(node_is_terminal(&meta("AXGroup", None, true, false)));
        assert!(node_is_terminal(&meta("AXWebArea", None, false, true)));
        assert!(!node_is_terminal(&meta("AXGroup", None, false, false)));
    }

    #[test]
    fn exact_secure_root_denies_and_nested_password_does_not_deny_the_surface() {
        let password = fixture_tree("password");
        assert!(node_is_secure(&password.meta), "a secure root denies despite editable claims");
        // A nested password inside an ordinary wrapper is not the focused
        // element's own role: the wrapper surface stays readable.
        let nested = fixture_tree("nested_password");
        assert!(!node_is_secure(&nested.meta), "the wrapper itself is not secure");
        let password_field = &nested.children[0].children[0];
        assert!(node_is_secure(&password_field.meta), "the descendant's own exact subrole is secure");
    }

    #[test]
    fn nested_password_does_not_deny_an_editable_surface() {
        // wrapper -> editable group -> secure field: the focused wrapper is
        // ordinary, so the surface is allowed; the secure child is never
        // read by the shared safe reader.
        let tree = fixture_tree("nested_password");
        assert!(!node_is_secure(&tree.meta), "the focused wrapper is not a secure field");
        for name in ["slack", "chrome"] {
            let tree = fixture_tree(name);
            assert!(node_is_terminal(&tree.meta), "{name}: the editor root is read itself");
        }
    }

    #[test]
    fn a_selection_source_outside_the_gated_application_is_refused() {
        assert!(selection_source_is_gated(Some(412), 412));
        assert!(!selection_source_is_gated(Some(977), 412), "another app's focus was never classified");
        assert!(!selection_source_is_gated(None, 412), "an unknown owner is refused");
    }

    #[test]
    fn numeric_controls_are_never_terminal_and_never_read() {
        // A slider, stepper or checkbox with a settable numeric AXValue is
        // not a text field.
        for role in [
            "AXSlider",
            "AXStepper",
            "AXCheckBox",
            "AXRadioButton",
            "AXButton",
            "AXProgressIndicator",
            "AXIncrementor",
            "AXScrollBar",
            "AXColorWell",
            "AXDisclosureTriangle",
            "AXValueIndicator",
            "AXPopUpButton",
            "AXDateTimeArea",
            "AXLevelIndicator",
            "AXSplitter",
            "AXTabGroup",
        ] {
            assert!(!is_text_capable_role(role), "{role} carries no readable text");
            assert!(is_control_role(role), "{role} is denied by the shared control list");
            let settable = meta(role, None, false, true);
            assert!(!node_is_terminal(&settable), "{role}: settable alone never terminates");
            let editable = meta(role, None, true, false);
            assert!(!node_is_terminal(&editable), "{role}: editable alone never terminates");
        }
        // Text-capable roles keep their signals, including readonly text.
        for role in ["AXTextArea", "AXTextField", "AXComboBox", "AXGroup", "AXWebArea", "AXStaticText"] {
            assert!(is_text_capable_role(role), "{role} stays text-capable");
        }
        assert!(node_is_terminal(&meta("AXTextArea", None, false, false)));
        assert!(node_is_terminal(&meta("AXGroup", None, true, false)));
        assert!(node_is_terminal(&meta("AXWebArea", None, false, true)));
        // The live reader guards through the same generic callback the
        // tests drive here: controls record zero reads, before any text
        // or geometry probe could run.
        let source = include_str!("macos.rs");
        let reader = fn_source(source, "unsafe fn read_element");
        assert!(reader.contains("read_if_text"), "read_element guards through the shared callback");
        assert!(reader.contains("node_is_terminal"), "read_element shares the terminal decision");
        let gate = reader.find("read_if_text").expect("role gate exists");
        let frame = reader.find("frame_of").expect("geometry read exists");
        let text = reader.find("read_text").expect("text read exists");
        assert!(gate < frame && gate < text, "controls are ignored before any text/geometry read");
        let text_reads = std::cell::Cell::new(0usize);
        let probe = |role: &str, subrole: Option<&str>| {
            read_if_text(&meta(role, subrole, false, false), || {
                text_reads.set(text_reads.get() + 1);
            })
        };
        for role in [
            "AXSlider",
            "AXIncrementor",
            "AXScrollBar",
            "AXColorWell",
            "AXDisclosureTriangle",
            "AXValueIndicator",
            "AXPopUpButton",
        ] {
            assert!(probe(role, None).is_none(), "{role} records no read");
        }
        assert!(probe("AXSlider", None).is_none());
        assert!(probe("AXTextField", Some("AXSecureTextField")).is_none());
        assert!(probe(&fixture_tree("slider").meta.role.clone(), None).is_none(), "slider fixture records zero reads");
        assert_eq!(text_reads.get(), 0, "controls and secure nodes record zero reads");
        assert!(probe("AXTextArea", None).is_some());
        assert_eq!(text_reads.get(), 1, "plain text still reads");
    }

    #[test]
    fn unusual_editable_roles_are_terminal_and_child_free() {
        // Editors with unusual roles count through their editability or
        // settability signals, not through a role whitelist.
        for (name, role) in [
            ("unusual_unknown", "AXUnknown"),
            ("unusual_scrollarea", "AXScrollArea"),
            ("unusual_cell", "AXCell"),
            ("unusual_layoutarea", "AXLayoutArea"),
        ] {
            let tree = fixture_tree(name);
            assert_eq!(tree.meta.role, role, "{name}: fixture role");
            assert!(node_is_terminal(&tree.meta), "{name}: a positive signal terminates");
            assert!(root_is_self(&tree.meta), "{name}: the root decides itself");
            assert!(!node_is_secure(&tree.meta), "{name}: an ordinary editor is not secure");
            let reads = std::cell::Cell::new(0usize);
            assert!(
                read_if_text(&tree.meta, || reads.set(reads.get() + 1)).is_some(),
                "{name}: the gate allows the read"
            );
            assert_eq!(reads.get(), 1, "{name}: one gated read");
        }
        // A secure subrole always wins, even on an unusual editable role.
        for role in ["AXUnknown", "AXScrollArea", "AXCell", "AXLayoutArea"] {
            let secure = meta(role, Some("AXSecureTextField"), true, true);
            assert!(!node_is_terminal(&secure), "{role}: secure is never terminal");
            let reads = std::cell::Cell::new(0usize);
            assert!(
                read_if_text(&secure, || reads.set(reads.get() + 1)).is_none(),
                "{role}: secure records zero reads"
            );
            assert_eq!(reads.get(), 0, "{role}: secure never runs the value callback");
        }
        let unusual = fixture_tree("unusual_secure");
        assert!(node_is_secure(&unusual.meta), "fixture: secure subrole on an unusual role denies");
        let reads = std::cell::Cell::new(0usize);
        assert!(read_if_text(&unusual.meta, || reads.set(reads.get() + 1)).is_none());
        assert_eq!(reads.get(), 0, "an unusual secure role never runs the value callback");
        // The static-text fallback still reads readonly text without a signal.
        let readonly = meta("AXStaticText", None, false, false);
        assert!(read_if_text(&readonly, || "text").is_some(), "readonly static text stays readable");
        // A role with no positive signal and no whitelist entry is not read.
        let bare = meta("AXUnknown", None, false, false);
        assert!(read_if_text(&bare, || "text").is_none(), "no signal and no whitelist means no read");
    }

    #[test]
    fn plain_fields_keep_live_editable_probes_after_the_gate() {
        // `live_meta` deliberately skips the editable/settable probes for
        // plain roles as a speed shortcut, so the reader must still probe
        // the real flags inside the gated closure. Otherwise an ordinary
        // AXTextArea would look readonly and Apply/selection would stop.
        let source = include_str!("macos.rs");
        let reader = fn_body(source, "unsafe fn read_element");
        let gate = reader.find("read_if_text").expect("the shared gate runs first");
        let editable = reader.find("is_true(&element, \"AXEditable\")").expect("the live editable probe survives");
        let settable = reader.find("value_is_settable(&element)").expect("the live settable probe survives");
        assert!(gate < editable, "plain fields probe editable only after the gate");
        assert!(gate < settable, "plain fields probe settable only after the gate");
        assert!(reader.contains("let editable = editable_now || settable_now"), "the field keeps its real editability");
    }

    #[test]
    fn delayed_electron_roots_read_themselves_and_empty_focus_reads_nothing() {
        // Synthetic Electron trees (assumed shapes from the Electron
        // accessibility docs and the existing reader shapes, not
        // recordings): the editable AXTextArea and the editable AXGroup
        // are terminal, so the production generic reads each root itself
        // with no child scan and no sibling search.
        use text_geometry::read_focus_from_checked;
        #[derive(Debug, Clone, PartialEq, Eq)]
        enum Verdict {
            Nothing,
            Field(String),
        }
        let is_unreadable = |_: &Verdict| false;
        for name in ["electron_textarea", "electron_group"] {
            let tree = fixture_tree(name);
            assert!(!node_is_secure(&tree.meta), "{name}: an ordinary editor is not secure");
            assert!(node_is_terminal(&tree.meta), "{name}: the root is read itself");
            let reads = std::cell::Cell::new(0usize);
            let fallbacks = std::cell::Cell::new(0usize);
            let verdict = read_focus_from_checked(
                &tree.meta,
                "root",
                Verdict::Nothing,
                |_: &str| {
                    reads.set(reads.get() + 1);
                    Verdict::Field("root".to_owned())
                },
                |_: &str| {
                    fallbacks.set(fallbacks.get() + 1);
                    None::<&str>
                },
                is_unreadable,
            );
            assert_eq!(verdict, Verdict::Field("root".to_owned()), "{name}: the root is read itself");
            assert_eq!((reads.get(), fallbacks.get()), (1, 0), "{name}: no child scan, no sibling search");
        }
        // An empty focused element (the delayed-tree case: `AXFocusedUIElement`
        // still missing after the bounded retries) never reaches the generic
        // at all: `read_focus` answers `Nothing` before any metadata or text
        // read, so no badge is manufactured and no sibling is scanned. This
        // is structural evidence — the live function needs Accessibility —
        // asserting the order in the shipped source.
        let source = include_str!("macos.rs");
        let focus = fn_source(source, "pub fn read_focus()");
        let no_element = focus.find("return Focus::Nothing").expect("missing element denies first");
        let first_read = focus.find("live_meta").expect("metadata comes later");
        assert!(no_element < first_read, "an empty focused element denies before any read");
    }

    #[test]
    fn claude_wrapper_falls_back_to_textarea_and_probe_stays_badge_only() {
        use crate::auto_check::probe::{self, Asked, Reading};
        use crate::auto_check::underlines::Rect;
        use text_geometry::read_focus_from_checked;
        #[derive(Debug, Clone, PartialEq, Eq)]
        enum Verdict {
            Nothing,
            Field(String),
        }
        let is_unreadable = |verdict: &Verdict| matches!(verdict, Verdict::Nothing);
        for (name, expect_reason) in [
            ("claude_b_2000", "reason=word-bounds-missing attribute=AXBoundsForRange mode=badge-only"),
            ("claude_b_nogeom", "reason=word-bounds-missing attribute=AXBoundsForRange mode=badge-only"),
        ] {
            let text = match name {
                "claude_b_2000" => {
                    include_str!("../../tests/fixtures/accessibility/claude_axgroup_textarea_b_2000.json")
                }
                _ => include_str!("../../tests/fixtures/accessibility/claude_axgroup_textarea_b_nogeom.json"),
            };
            let value: serde_json::Value = serde_json::from_str(text).expect("fixture parses");
            let tree = fixture_node(&value);
            assert_eq!(tree.meta.role, "AXGroup", "{name}: wrapper root");
            assert!(!node_is_terminal(&tree.meta), "{name}: non-editable group falls back per policy");
            let child = tree.children.iter().find(|kid| kid.meta.role == "AXTextArea").expect("textarea child");
            assert!(child.meta.editable, "{name}: textarea child is editable");
            let reads = std::cell::Cell::new(0usize);
            let fallbacks = std::cell::Cell::new(0usize);
            let verdict = read_focus_from_checked(
                &tree.meta,
                "wrapper",
                Verdict::Nothing,
                |node: &str| {
                    reads.set(reads.get() + 1);
                    match node {
                        "wrapper" => Verdict::Nothing,
                        _ => Verdict::Field(node.to_owned()),
                    }
                },
                |node: &str| {
                    fallbacks.set(fallbacks.get() + 1);
                    match node {
                        "wrapper" => Some("textarea"),
                        _ => None,
                    }
                },
                is_unreadable,
            );
            assert_eq!(verdict, Verdict::Field("textarea".to_owned()), "{name}: wrapper falls back to the textarea");
            assert_eq!((reads.get(), fallbacks.get()), (1, 1), "{name}: wrapper unreadable, one fallback child read");
            let reading_value = value.get("reading").expect("fixture carries probe reading");
            let rect_of = |key: &str| {
                let obj = reading_value.get(key)?;
                if obj.is_null() {
                    return None;
                }
                Some(Rect {
                    x: obj.get("x").and_then(|x| x.as_f64()).unwrap_or_default(),
                    y: obj.get("y").and_then(|y| y.as_f64()).unwrap_or_default(),
                    width: obj.get("width").and_then(|w| w.as_f64()).unwrap_or_default(),
                    height: obj.get("height").and_then(|h| h.as_f64()).unwrap_or_default(),
                })
            };
            let visible = rect_of("visible").expect("visible rect parses");
            let caret = match rect_of("caret") {
                Some(rect) => Asked::Got(rect),
                None => Asked::Missing,
            };
            let word = match rect_of("word") {
                Some(rect) => Asked::Got(rect),
                None => Asked::Missing,
            };
            let screens: Vec<Rect> = reading_value
                .get("screens")
                .and_then(|screens| screens.as_array())
                .map(|screens| {
                    screens
                        .iter()
                        .map(|screen| Rect {
                            x: screen.get("x").and_then(|x| x.as_f64()).unwrap_or_default(),
                            y: screen.get("y").and_then(|y| y.as_f64()).unwrap_or_default(),
                            width: screen.get("width").and_then(|w| w.as_f64()).unwrap_or_default(),
                            height: screen.get("height").and_then(|h| h.as_f64()).unwrap_or_default(),
                        })
                        .collect()
                })
                .unwrap_or_default();
            let units = reading_value.get("text_units").and_then(|n| n.as_u64()).unwrap_or_default() as usize;
            let pattern = reading_value.get("text_pattern").and_then(|p| p.as_str()).unwrap_or_default();
            let repeats = units.div_ceil(pattern.encode_utf16().count());
            let generated: String = pattern.repeat(repeats).chars().take(units).collect();
            assert_eq!(generated.encode_utf16().count(), units, "{name}: pattern repeats to text_units");
            let reading = Reading {
                text_role: reading_value.get("text_role").and_then(|flag| flag.as_bool()).unwrap_or_default(),
                text_units: Some(units),
                visible: Some(visible),
                caret,
                word,
                screens,
            };
            assert!(reading.visible.is_some(), "{name}: visible parses");
            if name == "claude_b_2000" {
                let probe::Asked::Got(caret_rect) = reading.caret else { panic!("{name}: caret parses") };
                assert!(probe::is_sane(caret_rect, visible, &reading.screens), "{name}: caret sane");
            }
            assert_eq!(probe::judge(&reading), probe::Verdict::Level(probe::Level::B), "{name}: level B");
            assert_eq!(probe::reason_for(&reading), Some(expect_reason), "{name}: badge-only reason");
        }
    }

    #[test]
    fn plain_root_keeps_text_and_falls_back_only_when_unreadable() {
        // The live focus path and these fakes run the same generic
        // function. A tiny stand-in verdict keeps the decision logic
        // testable without Accessibility: unreadable roots fall back to
        // the child string, nothing verdicts never do (the root may have
        // turned secure between the metadata probe and the read), and an
        // empty-string field counts as readable.
        use text_geometry::read_focus_from;
        #[derive(Debug, Clone, PartialEq, Eq)]
        enum Verdict {
            Nothing,
            Unreadable,
            Field(String),
        }
        let is_unreadable = |verdict: &Verdict| matches!(verdict, Verdict::Unreadable);
        let reads = std::cell::Cell::new(0usize);
        let fallbacks = std::cell::Cell::new(0usize);
        let read = |node: &str| {
            reads.set(reads.get() + 1);
            match node {
                "root-text" | "child-text" => Verdict::Field(node.to_owned()),
                "root-empty" => Verdict::Field(String::new()),
                "root-nothing" | "secure-child" => Verdict::Nothing,
                _ => Verdict::Unreadable,
            }
        };
        let fallback = |_: &str| {
            fallbacks.set(fallbacks.get() + 1);
            "child-text"
        };
        let run = |role: &str, node: &'static str| {
            reads.set(0);
            fallbacks.set(0);
            let verdict =
                read_focus_from(&meta(role, None, false, false), node, Verdict::Nothing, read, fallback, is_unreadable);
            (verdict, reads.get(), fallbacks.get())
        };
        // Every plain role keeps its whole root string with no child scan.
        for role in ["AXTextArea", "AXTextField", "AXComboBox"] {
            let (verdict, reads, fallbacks) = run(role, "root-text");
            assert_eq!(verdict, Verdict::Field("root-text".to_owned()), "{role} keeps the full root string");
            assert_eq!((reads, fallbacks), (1, 0), "{role} requests no children");
        }
        // An empty-string field is readable: no fallback.
        let (verdict, reads, fallbacks) = run("AXTextArea", "root-empty");
        assert_eq!(verdict, Verdict::Field(String::new()), "empty string is readable, not unreadable");
        assert_eq!((reads, fallbacks), (1, 0), "empty string never falls back");
        // An unreadable plain root falls back to the child string.
        let (verdict, reads, fallbacks) = run("AXTextArea", "root-silent");
        assert_eq!(verdict, Verdict::Field("child-text".to_owned()), "unreadable root reads the child string");
        assert_eq!((reads, fallbacks), (2, 1), "root read plus one fallback child read");
        // A secure fallback child still blocks the fallback.
        let reads = std::cell::Cell::new(0usize);
        let fallbacks = std::cell::Cell::new(0usize);
        let verdict = read_focus_from(
            &meta("AXTextArea", None, false, false),
            "root-silent",
            Verdict::Nothing,
            |node: &str| {
                reads.set(reads.get() + 1);
                match node {
                    "secure-child" => Verdict::Nothing,
                    _ => Verdict::Unreadable,
                }
            },
            |_: &str| {
                fallbacks.set(fallbacks.get() + 1);
                "secure-child"
            },
            is_unreadable,
        );
        assert_eq!(verdict, Verdict::Nothing, "secure child blocks the fallback");
        assert_eq!((reads.get(), fallbacks.get()), (2, 1), "fallback runs once, then denies");
        // A nothing verdict (root turned secure mid-read) is preserved.
        let (verdict, reads, fallbacks) = run("AXTextArea", "root-nothing");
        assert_eq!(verdict, Verdict::Nothing, "nothing never falls back");
        assert_eq!((reads, fallbacks), (1, 0), "nothing requests no children");
        // A focused control denies before either closure runs: even a
        // child carrying a string is never reached, because the fallback
        // itself never starts. Ordinary undecided wrappers still fall back.
        for role in [
            "AXSlider",
            "AXStepper",
            "AXCheckBox",
            "AXRadioButton",
            "AXButton",
            "AXProgressIndicator",
            "AXIncrementor",
            "AXScrollBar",
            "AXColorWell",
            "AXDisclosureTriangle",
            "AXValueIndicator",
            "AXPopUpButton",
            "AXDateTimeArea",
            "AXLevelIndicator",
            "AXSplitter",
            "AXTabGroup",
        ] {
            let reads = std::cell::Cell::new(0usize);
            let fallbacks = std::cell::Cell::new(0usize);
            let verdict = read_focus_from(
                &meta(role, None, false, true),
                "root",
                Verdict::Nothing,
                |_: &str| {
                    reads.set(reads.get() + 1);
                    Verdict::Field("root".to_owned())
                },
                |_: &str| {
                    fallbacks.set(fallbacks.get() + 1);
                    "child-text"
                },
                is_unreadable,
            );
            assert_eq!(verdict, Verdict::Nothing, "{role} denies before any read");
            assert_eq!((reads.get(), fallbacks.get()), (0, 0), "{role} records zero root and zero child reads");
        }
        // A refused fallback denies without reading the target: unreadable
        // plain root plus a writing-style `None` fallback performs exactly one
        // root read and zero target reads.
        {
            use text_geometry::read_focus_from_checked;
            let reads = std::cell::Cell::new(0usize);
            let fallbacks = std::cell::Cell::new(0usize);
            let verdict = read_focus_from_checked(
                &meta("AXTextArea", None, false, false),
                "root-silent",
                Verdict::Nothing,
                |_: &str| {
                    reads.set(reads.get() + 1);
                    Verdict::Unreadable
                },
                |_: &str| {
                    fallbacks.set(fallbacks.get() + 1);
                    None::<&str>
                },
                is_unreadable,
            );
            assert_eq!(verdict, Verdict::Nothing, "a refused fallback denies");
            assert_eq!((reads.get(), fallbacks.get()), (1, 1), "one root read, zero target reads");
        }
        for role in ["AXWindow", "AXGroup"] {
            let fallbacks = std::cell::Cell::new(0usize);
            let verdict = read_focus_from(
                &meta(role, None, false, false),
                "root",
                Verdict::Nothing,
                |node: &str| Verdict::Field(node.to_owned()),
                |_: &str| {
                    fallbacks.set(fallbacks.get() + 1);
                    "child-text"
                },
                is_unreadable,
            );
            assert_eq!(verdict, Verdict::Field("child-text".to_owned()), "{role} wrapper still falls back");
            assert_eq!(fallbacks.get(), 1, "{role} wrapper searches below");
        }
        // A secure root answers nothing before any read runs.
        let reads = std::cell::Cell::new(0usize);
        let verdict = read_focus_from(
            &meta("AXTextField", Some("AXSecureTextField"), false, false),
            "root-text",
            Verdict::Nothing,
            |_: &str| {
                reads.set(reads.get() + 1);
                Verdict::Field("root-text".to_owned())
            },
            |node: &str| node,
            is_unreadable,
        );
        assert_eq!(verdict, Verdict::Nothing, "secure root denies");
        assert_eq!(reads.get(), 0, "secure denies before any read");
        // A rich terminal root is read itself and never scans a huge
        // subtree, readable or not.
        for m in [meta("AXGroup", None, true, false), meta("AXWebArea", None, false, true)] {
            let fallbacks = std::cell::Cell::new(0usize);
            let verdict = read_focus_from(
                &m,
                "root-silent",
                Verdict::Nothing,
                |_: &str| Verdict::Unreadable,
                |_: &str| {
                    fallbacks.set(fallbacks.get() + 1);
                    "child-text"
                },
                is_unreadable,
            );
            assert_eq!(verdict, Verdict::Unreadable, "rich root returns its own verdict");
            assert_eq!(fallbacks.get(), 0, "rich root never scans a huge subtree");
        }
        // An undecided wrapper always searches below and never reads itself.
        let reads = std::cell::Cell::new(0usize);
        let verdict = read_focus_from(
            &meta("AXWindow", None, false, false),
            "root-text",
            Verdict::Nothing,
            |node: &str| {
                reads.set(reads.get() + 1);
                Verdict::Field(node.to_owned())
            },
            |_: &str| "child-text",
            is_unreadable,
        );
        assert_eq!(verdict, Verdict::Field("child-text".to_owned()), "wrapper searches below");
        assert_eq!(reads.get(), 1, "wrapper reads the fallback target once");
        // Live wiring: the native reader runs this same shared generic.
        let source = include_str!("macos.rs");
        let focus = fn_source(source, "pub fn read_focus()");
        assert!(focus.contains("read_selected_focus"), "native read_focus gates the saved root");
        let saved = fn_body(source, "pub fn read_selected_focus<T: Clone, R>");
        assert!(saved.contains("read_focus_from_checked"), "the saved-root gate runs the checked generic");
        assert!(focus.contains("writing_fallback"), "the fallback is writing-specific");
        assert!(focus.contains("Unreadable"), "only unreadable verdicts fall back");
        let checked = fn_source(source, "unsafe fn writing_fallback");
        assert!(checked.contains("text_subtree"), "the shared search runs only after candidate metadata");
    }

    #[test]
    fn a_plain_wrapper_is_searched_below_and_a_secure_root_is_not() {
        // An ordinary wrapper is not a typing place: the focus reader
        // searches its children. A secure field root is read itself and
        // never falls back.
        let wrapper = fixture_tree("claude_b_2000");
        assert!(!root_is_self(&wrapper.meta), "an ordinary wrapper is searched below");
        assert!(!node_is_secure(&wrapper.meta), "an ordinary wrapper is not secure");
        let password = fixture_tree("password");
        assert!(node_is_secure(&password.meta), "the secure root denies before the fallback");
    }

    #[test]
    fn the_root_decision_matches_all_fixtures() {
        // Every recorded fixture root (including the secure one) is decided
        // from its own metadata; an ordinary wrapper is not.
        for name in ["mail", "notes", "slack", "chrome", "password"] {
            assert!(root_is_self(&fixture_tree(name).meta), "{name}: the root decides itself");
        }
        let wrapper = FixtureNode {
            meta: meta("AXWindow", None, false, false),
            children: vec![FixtureNode { meta: meta("AXStaticText", None, false, false), children: vec![] }],
        };
        assert!(!root_is_self(&wrapper.meta), "an ordinary wrapper is searched below");
    }

    #[test]
    fn the_registry_records_the_exact_source_pid_of_each_field() {
        // The reader passes the pid it already selected; the record keeps
        // it next to the native handle, so a stale retained target denies
        // even after focus moved elsewhere.
        let field = register(application(2_000_003), Some(2_000_003));
        assert_eq!(field_pid_for(field.token), Some(2_000_003));
        // A metadata-only lease carries no pid and never overwrites the
        // known source of the same element.
        assert_eq!(register(application(2_000_003), None).token, field.token);
        assert_eq!(field_pid_for(field.token), Some(2_000_003));
        // A later read from another source refreshes the record.
        assert_eq!(register(application(2_000_003), Some(2_000_004)).token, field.token);
        assert_eq!(field_pid_for(field.token), Some(2_000_004));
        assert_eq!(field_pid_for(u64::MAX), None, "unknown tokens have no source");
        drop(field);
    }

    #[test]
    fn registering_more_than_32_fields_never_invalidates_a_pinned_target() {
        let pinned = register(application(2_000_002), Some(2_000_002));
        let others: Vec<_> = (2_000_100..2_000_140).map(|pid| register(application(pid), Some(pid))).collect();
        assert!(element_for(pinned.token).is_some());
        assert_eq!(register(application(2_000_002), Some(2_000_002)).token, pinned.token);
        let tokens: Vec<_> = others.iter().map(|lease| lease.token).collect();
        drop(others);
        assert!(tokens.into_iter().all(|token| element_for(token).is_none()));
        assert!(element_for(pinned.token).is_some());
    }
}
