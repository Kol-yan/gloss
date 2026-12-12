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
use objc2_core_foundation::{CFArray, CFBoolean, CFDictionary, CFNumber, CFRange, CFRetained, CFString, CFType};
use objc2_core_foundation::{CGPoint, CGSize};
use objc2_core_graphics::{CGEvent, CGEventFlags, CGEventSource, CGEventSourceStateID, CGEventTapLocation};
use objc2_foundation::{NSArray, NSData, NSDictionary, NSPoint, NSRect, NSSize, NSString, NSURL};

use super::{
    privacy_gate::{self, Denial, Gate, ProcessIdentity},
    AppPresentation, ClipItem, ClipSnapshot, Clipboard, DictationAccess, EditKey, FocusedApp, MicrophoneAccess, Permission, Platform,
    PlatformError, PrivacyPane, TextField,
};
use super::privacy_gate::is_secure_field;
use super::writing_guard::{
    self, REASON_PASSWORD_SUBROLE, REASON_SECURE_ROLE, ReasonLog, ScanMemo, ScanOutcome, SurfaceMeta,
};

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    /// The current login session dictionary, a +1 Core Foundation object or
    /// null. Declared directly from the installed CoreGraphics so this file
    /// needs no new dependency.
    fn CGSessionCopyCurrentDictionary() -> *mut CFType;
}

#[link(name = "AVFoundation", kind = "framework")]
unsafe extern "C" {
    /// The audio media type, declared directly from the installed
    /// AVFoundation so this file needs no new dependency.
    static AVMediaTypeAudio: Option<&'static NSString>;
}

/// `AVCaptureDevice.authorizationStatus(for: .audio)` without a prompt:
/// 0 not determined, 1 restricted, 2 denied, 3 authorized.
fn microphone_access() -> MicrophoneAccess {
    // SAFETY: a constant string exported by AVFoundation, linked above.
    let Some(audio) = (unsafe { AVMediaTypeAudio }) else { return MicrophoneAccess::NotAsked };
    let Some(class) = AnyClass::get(c"AVCaptureDevice") else { return MicrophoneAccess::NotAsked };
    // SAFETY: a documented class method that only reads the stored decision
    // and answers an NSInteger; it never shows the system prompt.
    let status: isize = unsafe { msg_send![class, authorizationStatusForMediaType: audio] };
    microphone_from_status(status)
}

fn microphone_from_status(status: isize) -> MicrophoneAccess {
    match status {
        3 => MicrophoneAccess::Granted,
        1 | 2 => MicrophoneAccess::Missing,
        _ => MicrophoneAccess::NotAsked,
    }
}

/// One boolean of the session dictionary, whether stored as a boolean or a
/// number. `None` means the key is missing or mistyped, which fails closed.
fn bool_attribute(dictionary: &CFDictionary<CFString, CFType>, name: &'static str) -> Option<bool> {
    let key = CFString::from_static_str(name);
    let value = dictionary.get(&key)?;
    if let Ok(flag) = value.clone().downcast::<CFBoolean>() {
        return Some(flag.as_bool());
    }
    value.downcast::<CFNumber>().ok()?.as_i64().map(|number| number != 0)
}

/// The login session as CoreGraphics reports it. `None` when the dictionary
/// is missing or incomplete; the gate fails closed on `None`. This reads
/// only system session metadata, never accessibility state.
fn session_state() -> Option<privacy_gate::SessionState> {
    // SAFETY: CoreGraphics returns a +1 session dictionary or null.
    let pointer = NonNull::new(unsafe { CGSessionCopyCurrentDictionary() })?;
    let dictionary: CFRetained<CFDictionary<CFString, CFType>> =
        // SAFETY: the pointer is the +1 dictionary CoreGraphics handed over.
        unsafe { CFRetained::cast_unchecked(CFRetained::from_raw(pointer)) };
    let locked = bool_attribute(&dictionary, privacy_gate::SESSION_LOCKED_KEY).unwrap_or(false);
    let on_console = bool_attribute(&dictionary, privacy_gate::SESSION_ON_CONSOLE_KEY)?;
    // The SDK spelling carries one S; the double-S key is absent at runtime.
    let login_done = bool_attribute(&dictionary, privacy_gate::SESSION_LOGIN_DONE_KEY)?;
    Some(privacy_gate::SessionState { locked, on_console, login_done })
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

/// The frontmost process as AppKit sees it, without Accessibility. `None`
/// when no app can be confirmed, which also fails closed.
fn frontmost_process_identity() -> Option<ProcessIdentity> {
    let running = NSWorkspace::sharedWorkspace().frontmostApplication()?;
    let process_name = running
        .executableURL()
        .and_then(|url| url.lastPathComponent())
        .map(|name| name.to_string())
        .or_else(|| running.localizedName().map(|name| name.to_string()))
        .unwrap_or_default();
    Some(ProcessIdentity {
        process_name,
        bundle_id: running.bundleIdentifier().map(|id| id.to_string()),
    })
}

/// Why the current surface must not be observed or read, checked before any
/// Accessibility call: the login session and the frontmost process identity
/// only, never the focused content.
fn privacy_denial() -> Option<Denial> {
    match privacy_gate::decide(session_state(), frontmost_process_identity().as_ref(), false) {
        Gate::Allowed => None,
        Gate::Denied(reason) => Some(reason),
    }
}

/// Total AX nodes the secure-focus classifier may visit, across all depths:
/// role and subrole reads stay cheap on every keystroke pause.
const SECURE_SCAN_NODE_BUDGET: usize = 64;
/// How deep the classifier looks below the focused element for a nested
/// password field.
const SECURE_SCAN_MAX_DEPTH: usize = 2;

/// Roles that are ordinary typing places on their own: a focused root
/// carrying one is classified from its role and subrole alone, with no child
/// traversal, so routine field checks stay responsive.
fn is_plain_text_role(role: &str) -> bool {
    matches!(role, "AXTextArea" | "AXTextField" | "AXComboBox")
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

/// How a secure node identified itself, for the log: the password subrole or
/// a secure role. Role and subrole only, never text.
fn secure_reason(meta: &NodeMeta) -> &'static str {
    if meta.subrole.as_deref() == Some("AXSecureTextField") { REASON_PASSWORD_SUBROLE } else { REASON_SECURE_ROLE }
}

/// Whether one node is a typing place on its own: secure nodes and explicit
/// controls never are; an ordinary text role, or any role with a positive
/// editable or value-settable signal, is. Rich editors with unusual roles
/// (`AXUnknown`, `AXScrollArea`, `AXCell`, `AXLayoutArea`, ...) therefore
/// terminate the walk and are read themselves, while the control list still
/// keeps sliders, steppers and checkboxes out. Only a terminal *root* is
/// read without descending; deeper nodes are still scanned for nested
/// secure fields within the walk bounds.
fn node_is_terminal(meta: &NodeMeta) -> bool {
    !node_is_secure(meta)
        && !is_control_role(&meta.role)
        && (is_plain_text_role(&meta.role) || meta.editable || meta.value_settable)
}

/// The shared metadata-only classifier: one generic breadth-first walk over
/// node metadata. `metadata` reads one node's metadata (never text);
/// `children` lists a node's children, or `Err` when they cannot be fully
/// verified. The root's metadata is read first: a secure root denies and a
/// terminal root allows before any child is ever requested (editable nodes
/// terminate the walk at the root only, so rich roots stay child-free).
/// Deeper secure nodes deny immediately; deeper editable nodes are still
/// scanned for nested secure fields within the total-node and depth
/// bounds, and any truncated walk denies. `true` means the focus is secure
/// (deny reading), `false` means it may be read.
///
/// Both the native adapter (live AX reads) and the fixture adapter (recorded
/// synthetic trees) use this one function, so tests exercise the shipped
/// algorithm instead of a disconnected model.
fn classify_metadata<T>(
    root: T,
    metadata: &mut impl FnMut(&T) -> NodeMeta,
    children: &mut impl FnMut(&T, usize) -> Result<Vec<T>, ()>,
) -> bool {
    classify_metadata_verdict(root, metadata, children) != FocusVerdict::Clear
}

/// What the metadata walk found. `Unverified` means the walk hit its node,
/// depth or child cap before it could rule a password field out.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum FocusVerdict {
    Clear,
    /// A positively identified password field; the label says how.
    Secure(&'static str),
    Unverified,
}

fn classify_metadata_verdict<T>(
    root: T,
    metadata: &mut impl FnMut(&T) -> NodeMeta,
    children: &mut impl FnMut(&T, usize) -> Result<Vec<T>, ()>,
) -> FocusVerdict {
    // Secure always wins, even when the node also claims editable/settable.
    let root_meta = metadata(&root);
    if node_is_secure(&root_meta) {
        return FocusVerdict::Secure(secure_reason(&root_meta));
    }
    // An editable root is terminal: read it, never look below it, and never
    // apply the wrapper traversal limits to its subtree.
    if node_is_terminal(&root_meta) {
        return FocusVerdict::Clear;
    }
    let Ok(mut level) = children(&root, SECURE_SCAN_NODE_BUDGET) else { return FocusVerdict::Unverified };
    let mut budget = SECURE_SCAN_NODE_BUDGET;
    for _ in 0..SECURE_SCAN_MAX_DEPTH {
        if level.is_empty() {
            return FocusVerdict::Clear;
        }
        let mut next = Vec::new();
        for node in level {
            if budget == 0 {
                return FocusVerdict::Unverified;
            }
            budget -= 1;
            let meta = metadata(&node);
            if node_is_secure(&meta) {
                return FocusVerdict::Secure(secure_reason(&meta));
            }
            // An encountered editable node does NOT terminate its branch:
            // a password field nested inside an editable descendant must
            // still deny. Descent stays bounded by budget and depth.
            let Ok(kids) = children(&node, budget.saturating_sub(next.len())) else { return FocusVerdict::Unverified };
            next.extend(kids);
        }
        level = next;
    }
    // Depth exhausted with nodes still unverified: reads fail closed; dictation
    // delivery treats this as "not positively secure".
    if level.is_empty() { FocusVerdict::Clear } else { FocusVerdict::Unverified }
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
        NodeMeta {
            role,
            subrole,
            editable: is_true(element, "AXEditable"),
            value_settable: value_is_settable(element),
        }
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
/// exactly one order. A focused window is a normal wrapper and is
/// classified or searched exactly like a focused element.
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
            || {
                copy_attribute(application, "AXFocusedUIElement")
                    .and_then(|value| value.downcast::<AXUIElement>().ok())
            },
            || {
                copy_attribute(application, "AXFocusedWindow")
                    .and_then(|value| value.downcast::<AXUIElement>().ok())
            },
        )
    }
}

/// The classifier body for one already-selected focus root: the same shared
/// metadata walk the fixture adapter runs. Reads no value at any depth.
unsafe fn classify_element(focused: CFRetained<AXUIElement>) -> FocusVerdict {
    // SAFETY: every call uses retained elements; statuses are checked.
    let mut metadata = |element: &CFRetained<AXUIElement>| unsafe { live_meta(element) };
    let mut children = |element: &CFRetained<AXUIElement>, cap: usize| unsafe { child_elements(element, cap) };
    classify_metadata_verdict(focused, &mut metadata, &mut children)
}

/// The classifier body for a surface whose session and frontmost process
/// have already passed `privacy_denial`. One access verdict must run that
/// pre-check exactly once; the caller owns it. Never calls the full guard,
/// which would call back into this classifier.
///
/// The frontmost focus is selected by [`ax_focus_root`] (focused element
/// else focused window) and classified from metadata only: role, subrole,
/// editability and value-settability, then a bounded walk over the same
/// metadata of its descendants. Reads no `AXValue`, no `AXStringValue`, no
/// selected text, at any depth. A subtree too large to verify within the
/// node budget fails closed.
unsafe fn secure_focus_metadata_after_precheck() -> bool {
    // SAFETY: the verdict body reads metadata only.
    unsafe { focus_denial_after_precheck().is_some() }
}

/// The element that last scanned clear, so a click or caret move inside the
/// same field never turns an unfinished rescan into a denial.
static SCAN_MEMO: std::sync::Mutex<ScanMemo<u64>> = std::sync::Mutex::new(ScanMemo::new());
/// Keeps the remembered element registered while the memo points at it.
static SCAN_MEMO_LEASE: std::sync::Mutex<Option<std::sync::Arc<FieldLease>>> = std::sync::Mutex::new(None);

/// The denial reason of one already-selected focus root, or `None` when it
/// may be read. A positive password verdict always denies; an unfinished
/// scan denies only an element that has not scanned clear before. Metadata
/// only; the root is identified by element equality, never by content.
unsafe fn focus_root_denial(root: &CFRetained<AXUIElement>, pid: Option<i32>) -> Option<&'static str> {
    // SAFETY: the classifier reads role, subrole and children only.
    let outcome = match unsafe { classify_element(root.clone()) } {
        FocusVerdict::Clear => ScanOutcome::Clear,
        FocusVerdict::Secure(reason) => ScanOutcome::Secure(reason),
        FocusVerdict::Unverified => ScanOutcome::Unfinished,
    };
    let lease = (!matches!(outcome, ScanOutcome::Secure(_))).then(|| register(root.clone(), pid));
    let token = lease.as_ref().map_or(0, |lease| lease.token);
    let verdict = {
        let mut memo = SCAN_MEMO.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        memo.decide(token, outcome, |known, now| known == now)
    };
    let mut held = SCAN_MEMO_LEASE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    *held = if verdict.is_ok() { lease } else { None };
    verdict.err()
}

/// The denial reason of the frontmost app's focus, after the caller ran the
/// session and process pre-check. No frontmost app or no focus root is clear,
/// as before.
unsafe fn focus_denial_after_precheck() -> Option<&'static str> {
    // SAFETY: only role, subrole, editability, the settable probe and
    // children are requested, never a value.
    unsafe {
        let focused = foreign_frontmost_application().and_then(|frontmost| {
            let pid = frontmost.processIdentifier();
            let application = AXUIElement::new_application(pid);
            let _ = application.set_messaging_timeout(0.4);
            ax_focus_root(&application).map(|root| (root, pid))
        });
        let Some((focused, pid)) = focused else {
            SCAN_MEMO.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).forget();
            *SCAN_MEMO_LEASE.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
            return None;
        };
        focus_root_denial(&focused, Some(pid))
    }
}

/// The three-way form of the classifier body, for the dictation delivery
/// decision. No frontmost app or no focus root is `Clear`, as before.
unsafe fn secure_focus_verdict_after_precheck() -> FocusVerdict {
    // SAFETY: every AX call below uses valid elements and attribute names and
    // checks its status; only role, subrole, editability, the settable probe
    // and children are requested, never a value.
    unsafe {
        let Some(frontmost) = foreign_frontmost_application() else { return FocusVerdict::Clear };
        let application = AXUIElement::new_application(frontmost.processIdentifier());
        let _ = application.set_messaging_timeout(0.4);
        let Some(focused) = ax_focus_root(&application) else { return FocusVerdict::Clear };
        // The native adapter reads live AX metadata through the shared
        // classifier: the focused window fallback gets the full check too.
        classify_element(focused)
    }
}

/// The standalone classifier: the pre-AX session and process check followed
/// by the metadata body. Used where no caller has checked the surface yet.
/// A lock screen or a system security prompt counts as secure without
/// touching Accessibility.
unsafe fn secure_focus_metadata() -> bool {
    if privacy_denial().is_some() {
        return true;
    }
    // SAFETY: the body reads role, subrole and children only.
    unsafe { secure_focus_metadata_after_precheck() }
}

/// The child elements of `element`, up to `cap`. Reads only `AXChildren`.
unsafe fn child_elements(element: &AXUIElement, cap: usize) -> Result<Vec<CFRetained<AXUIElement>>, ()> {
    // SAFETY: an element without children answers with an error, ignored.
    unsafe {
        let Some(children) = copy_attribute(element, "AXChildren").and_then(|value| value.downcast::<CFArray>().ok())
        else {
            return Ok(Vec::new());
        };
        // Truncation would leave an unclassified child, possibly secure.
        if children.count() > cap as isize {
            return Err(());
        }
        let mut out = Vec::new();
        // SAFETY: the index stays inside the array the value came from.
        for index in 0..children.count().min(cap as isize) {
            let raw = unsafe { children.value_at_index(index) };
            let Some(pointer) = NonNull::new(raw.cast_mut()) else { continue };
            if let Ok(child) = CFRetained::retain(pointer.cast::<CFType>()).downcast::<AXUIElement>() {
                out.push(child);
            }
        }
        Ok(out)
    }
}

/// The full guard for every read, probe, draw and show path: the session and
/// process pre-check plus the metadata-only secure-focus classification.
/// Visible to the overlay guard in this module.
pub(super) fn text_access_allowed_now() -> bool {
    // One verdict, one session and process check: the metadata body below
    // must not repeat it (its standalone wrapper does that where needed).
    if privacy_denial().is_some() {
        return false;
    }
    // SAFETY: the classifier reads role, subrole and children only.
    !unsafe { secure_focus_metadata_after_precheck() }
}

fn denial_label(denial: Denial) -> &'static str {
    match denial {
        Denial::LockedSession => "locked session",
        Denial::SecurityProcess => "system security prompt",
        Denial::SecureFocus => "secure focus",
        Denial::UnverifiedSurface => "no confirmed frontmost app",
    }
}

/// The dictation delivery verdict. A privacy denial and a positively
/// identified password field block; a scan that ran out of budget on a large
/// rich editor does not, so the paste goes to the captured app.
pub(super) fn dictation_access_now() -> DictationAccess {
    if let Some(denial) = privacy_denial() {
        return DictationAccess::Denied(denial_label(denial));
    }
    // SAFETY: the classifier reads role, subrole and children only.
    match unsafe { secure_focus_verdict_after_precheck() } {
        FocusVerdict::Clear => DictationAccess::Allowed,
        FocusVerdict::Secure(_) => DictationAccess::SecureField,
        FocusVerdict::Unverified => DictationAccess::AllowedScanUnfinished,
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
        // The same root selection as `read_focus` and the classifier.
        let Some(focused) = ax_focus_root(&application) else { return false };
        extension_owns_focus_element(&focused)
    }
}

/// Whether one already-selected focus root carries the extension marker.
/// The reader reuses this for the element it selected, so the marker check
/// and the value read can never examine different roots.
unsafe fn extension_owns_focus_element(focused: &CFRetained<AXUIElement>) -> bool {
    // SAFETY: metadata only on retained elements; statuses are checked.
    unsafe {
        if ownership_ancestry_owned(focused) {
            return true;
        }
        let meta = live_meta(focused);
        if root_is_self(&meta) {
            // A terminal/native text field is never searched for children on
            // every guard. Only the wrapper path that `read_focus_from` would
            // fall back from checks candidates.
            return false;
        }
        !matches!(ownership_children_block(focused), writing_guard::CandidateVerdict::Clear)
    }
}

/// Bounded ancestry from one retained element. Metadata only.
unsafe fn ownership_ancestry_owned(element: &CFRetained<AXUIElement>) -> bool {
    let mut parent = |node: &CFRetained<AXUIElement>| unsafe { ownership_parent(node) };
    let mut meta = |node: &CFRetained<AXUIElement>| unsafe { ownership_meta(node) };
    writing_guard::ancestry_owned(element.clone(), &mut parent, &mut meta)
}

/// Check the fallback candidates of a wrapper without any value probe. A
/// candidate set over the cap, or one whose child metadata cannot be read, is
/// `Unverified`; both deny rather than read an unexamined child.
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
            let Some(pointer) = NonNull::new(raw.cast_mut()) else { return None };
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
/// surface check (privacy denial and secure focus) with the retained
/// element's own ownership marker. A stale target is denied when the target
/// itself is marked, even if whatever currently has focus would allow.
pub(super) fn writing_target_allowed_now(field: &TextField) -> bool {
    // A stale retained source stays denied when its own browser is owned,
    // even if whatever currently has focus would allow.
    if extension_owns_pid(field_pid_for(field.token)) {
        return false;
    }
    if privacy_denial().is_some() {
        return false;
    }
    // SAFETY: the classifier reads the current focus metadata only.
    if unsafe { secure_focus_metadata_after_precheck() } {
        return false;
    }
    let Some(element) = element_for(field.token) else { return false };
    // SAFETY: the retained element belongs to this field; metadata only.
    !unsafe { ownership_ancestry_owned(&element) }
}

/// The full writing guard: privacy precheck first, then the metadata-only
/// secure-focus classifier, then the extension ownership marker. The order
/// matters: a lock screen or password prompt never reaches the DOM walk, and
/// a secure field always wins over a marker. No value, selection or text is
/// requested at any step.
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
        || {
            let denial = privacy_denial();
            reason.set(denial.map(denial_label));
            denial.is_some()
        },
        || {
            // SAFETY: the classifier reads role, subrole and children only.
            let denial = unsafe { focus_denial_after_precheck() };
            reason.set(denial);
            denial.is_some()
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
/// (password subrole, secure role, unfinished scan, system prompt, locked
/// session, extension ownership), never field text.
fn note_denial(reason: Option<&'static str>) {
    let fresh = DENIAL_LOG.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).changed(reason);
    if let Some(reason) = fresh {
        log::info!("[gloss] privacy-deny reason={reason}");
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
        // The lock screen, the system password prompts and any secure focus
        // are never read.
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
            let focused = ["AXFocusedUIElement", "AXFocusedWindow"]
                .iter()
                .find_map(|name| copy_attribute(&application, name))
                .or_else(|| copy_attribute(&system, "AXFocusedUIElement"))?;
            let element = focused.downcast::<AXUIElement>().ok()?;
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

    fn writing_field_app_owned(&self, field: &TextField) -> bool {
        extension_owns_pid(field_pid_for(field.token))
    }

    fn focused_field_is_secure(&self) -> bool {
        // A lock screen, a system security prompt or any secure focus counts
        // as secure, so pastes never land there. Classified from metadata
        // only, without reading any value.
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
    /// stays and undo reverts exactly this fix. Refuses sliced long-text
    /// reads, like the whole-field path.
    fn select_field_range(&self, field: &TextField, start: usize, length: usize) -> bool {
        if field.slice.is_some() || extension_owns_pid(field_pid_for(field.token)) || !text_access_allowed_now() {
            return false;
        }
        select_range(field.token, start, length)
    }

    fn replace_field_selection(&self, field: &TextField, text: &str) -> bool {
        if field.slice.is_some() || extension_owns_pid(field_pid_for(field.token)) || !text_access_allowed_now() {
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
        // The final keystroke never bypasses the gate: focus or the session
        // may have switched to a security surface after the earlier checks.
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
        // Dictation's own gate: a privacy denial or a positive password field
        // still blocks, an unfinished scan of a large editor does not.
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
        if unsafe { AXIsProcessTrusted() } {
            Permission::Granted
        } else {
            Permission::Missing
        }
    }

    fn microphone(&self) -> MicrophoneAccess {
        microphone_access()
    }

    fn request_accessibility(&self) {
        // SAFETY: the options dictionary holds the documented prompt key.
        unsafe {
            let options = CFDictionary::<CFString, CFBoolean>::from_slices(
                &[kAXTrustedCheckOptionPrompt],
                &[CFBoolean::new(true)],
            );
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
    /// The source app pid the field was read from, when known. A classifier
    /// memo lease that never read a field carries `None`.
    pid: Option<i32>,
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
/// The first pass over the children reads only roles and subroles: a secure
/// field anywhere in the subtree is returned before any sibling's value is
/// ever requested. Only when no secure child exists does the second pass
/// look for the child that holds text.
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
            let raw = unsafe { children.value_at_index(index) };
            let pointer = NonNull::new(raw.cast_mut())?;
            CFRetained::retain(pointer.cast::<CFType>()).downcast::<AXUIElement>().ok()
        };
        for index in 0..children.count() {
            let Some(child) = child_at(index) else { continue };
            let (role, subrole) = child_role(&child);
            if is_secure_field(&role, subrole.as_deref()) {
                return child;
            }
        }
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
            // a later read refreshes it, a memo-only lease never overwrites
            // a known source.
            if pid.is_some() {
                registered.pid = pid;
            }
            return lease;
        }
    }
    let token = NEXT_TOKEN.fetch_add(1, Ordering::Relaxed);
    let lease = std::sync::Arc::new(FieldLease { token });
    registry.elements.insert(
        token,
        RegisteredElement {
            raw: CFRetained::into_raw(element).as_ptr() as *mut AXUIElement,
            lease: std::sync::Arc::downgrade(&lease),
            pid,
        },
    );
    lease
}

fn element_for(token: u64) -> Option<CFRetained<AXUIElement>> {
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

/// Whether the frontmost app's focus is a password field. Classified from
/// metadata only, without reading any value: never calls `text_subtree`, so
/// no sibling text is requested to reach the verdict.
unsafe fn focused_element_is_secure() -> bool {
    // SAFETY: the classifier reads role, subrole and children only.
    unsafe { secure_focus_metadata() }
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
    // surface is frontmost, the session is locked or the focus is secure.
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
        let lease = register(element, pid);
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
        element.set_attribute_value(&CFString::from_static_str("AXSelectedText"), string.as_ref())
            == AXError::Success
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
        Some((value, selection))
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

    use objc2_app_kit::NSRunningApplication;
    use objc2_application_services::{AXError, AXTextMarkerRange, AXUIElement, AXValue, AXValueType};
    use objc2_core_foundation::{CFArray, CFBoolean, CFNumber, CFRange, CFRetained, CFString, CFType, CGPoint, CGRect, CGSize};
    use objc2_core_graphics::{CGDisplayBounds, CGGetActiveDisplayList, CGMainDisplayID};
    use objc2_foundation::{NSBundle, NSString};
    use std::ptr::NonNull;

    use super::{
        NodeMeta, ax_focus_root, ax_range, ax_range_value, copy_attribute, focus_root_denial, dom_class_list,
        element_for, extension_owns_focus_element, is_control_role, is_plain_text_role, is_true, live_meta,
        foreign_frontmost_application, is_foreign_pid, node_is_secure, node_is_terminal, privacy_denial,
        read_if_text, register, root_is_self,
        text_access_allowed_now, writing_fallback, writing_target_allowed_now,
    };
    use crate::auto_check::underlines::{Rect, intersect};
    use crate::platform::TextField;

    /// Text up to this many UTF-16 units is read whole and marked.
    pub const READ_LIMIT: usize = 20_000;
    /// Longer text is read around its visible part, this much on each side.
    pub const SLICE_MARGIN: usize = 2_000;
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
            (Some(start_index), Some(end_index))
                if start_index == document_start && end_index == document_end => {}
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

    /// What has keyboard focus in the frontmost app.
    pub enum Focus {
        Field(TextField),
        /// A focused target that cannot be used as a readable text field.
        Unreadable { frame: Option<Rect>, text_role: bool },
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

    /// Reads the focused element of the frontmost app. The lock screen and
    /// the system password prompts are never read, even for classification.
    pub fn read_focus() -> Focus {
        if privacy_denial().is_some() {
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
            // Select once: the same saved root is classified and read. The
            // full metadata walk runs before any value probe, so a secure
            // descendant of a focused window fallback denies even when the
            // current guard would pick a different element later.
            let selected = ax_focus_root(&application);
            read_selected_focus(
                selected,
                // The memo lease takes no pid here; the field read below
                // records the exact pid `read_focus` already selected.
                |element| focus_root_denial(element, None).is_some(),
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
            // One metadata read decides security and terminality with the
            // same classifier the guard uses. Secure roles never probe
            // editability; plain roles keep the cheap role-only decision.
            let meta = live_meta(&element);
            let plain = is_plain_text_role(&meta.role);
            // Password fields are never read and never marked. Numeric and
            // other non-text controls are ignored before any text or
            // geometry read: no badge, no "unavailable" mark, no reading.
            // The shared gate runs first; only its closure reads geometry
            // and text.
            let Some(focus) = read_if_text(&meta, || {
                let frame = frame_of(&element);
                // The exact terminal decision shared with the classifier:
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
                let lease = register(element, Some(pid));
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
            })
            else {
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
            Some((text, Some(from)))
        }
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

    /// `AXBoundsForRange` for one UTF-16 range of the field.
    pub fn bounds_for_range(field: &TextField, start: usize, length: usize) -> Option<Rect> {
        if !writing_target_allowed_now(field) {
            return None;
        }
        let element = element_for(field.token)?;
        // SAFETY: the range value outlives the call; the answer is checked.
        unsafe {
            let _ = element.set_messaging_timeout(MESSAGING_TIMEOUT);
            let native = isize::try_from(start)
                .ok()
                .zip(isize::try_from(length).ok())
                .and_then(|(location, length)| ax_range_value(CFRange { location, length }))
                .and_then(|range| parameterized(&element, "AXBoundsForRange", range.as_ref()))
                .and_then(rect_from_ax_value);
            native.or_else(|| marker_bounds_for_element(&element, start, length))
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
                names
                    .iter()
                    .filter_map(|name| name.downcast::<CFString>().ok().map(|name| name.to_string()))
                    .collect(),
            )
        }
    }

    unsafe fn marker_bounds_for_element(element: &AXUIElement, start: usize, length: usize) -> Option<Rect> {
        // SAFETY: the retained element is valid for the synchronous metadata
        // and marker calls below.
        let _ = unsafe { element.set_messaging_timeout(MESSAGING_TIMEOUT) };
        let document = unsafe { text_document_root(element) }?;
        // Chromium's AXStartTextMarker is rooted at the document even when
        // read from a descendant. Ask this editable element for its own range.
        let field_marker_range = unsafe { parameterized(element, "AXTextMarkerRangeForUIElement", element) }?;
        let document_offset = field_start_offset(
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
        )?;
        // SAFETY: this retained AX element remains valid for the synchronous
        // attribute calls below.
        let _ = unsafe { document.set_messaging_timeout(MESSAGING_TIMEOUT) };
        marker_bounds_for_range(
            document_offset,
            start,
            length,
            |index| {
                // Chromium parses AXTextMarkerForIndex through a signed int.
                let index = i32::try_from(index).ok()?;
                let index = CFNumber::new_i32(index);
                // SAFETY: the number is retained until the synchronous AX call returns.
                unsafe { parameterized(&document, "AXTextMarkerForIndex", index.as_ref()) }
            },
            |marker| {
                // SAFETY: the marker is retained for the synchronous AX call.
                let value = unsafe { parameterized(&document, "AXIndexForTextMarker", marker) }?;
                value.downcast::<CFNumber>().ok()?.as_i64().and_then(|index| usize::try_from(index).ok())
            },
            |start_marker, end_marker| unsafe { unordered_text_marker_range(&document, start_marker, end_marker) },
            |range| {
                // SAFETY: the range object is retained through both calls.
                let value = unsafe { parameterized(&document, "AXBoundsForTextMarkerRange", &range) }?;
                rect_from_ax_value(value)
            },
        )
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
        (rect.x.is_finite() && rect.y.is_finite() && rect.width.is_finite() && rect.height.is_finite() && rect.width > 0.0 && rect.height > 0.0)
            .then_some(rect)
    }

    /// `AXLineForIndex`: the visual line that holds a UTF-16 index.
    pub fn line_for_index(field: &TextField, index: usize) -> Option<usize> {
        if !writing_target_allowed_now(field) {
            return None;
        }
        let element = element_for(field.token)?;
        // SAFETY: the number outlives the call; the answer is checked.
        unsafe {
            let number = CFNumber::new_isize(index as isize);
            let value = parameterized(&element, "AXLineForIndex", number.as_ref())?;
            value.downcast::<CFNumber>().ok()?.as_i64().filter(|line| *line >= 0).map(|line| line as usize)
        }
    }

    /// `AXRangeForLine`: the UTF-16 `(location, length)` of a visual line.
    pub fn range_for_line(field: &TextField, line: usize) -> Option<(usize, usize)> {
        if !writing_target_allowed_now(field) {
            return None;
        }
        let element = element_for(field.token)?;
        // SAFETY: the number outlives the call; the answer is checked.
        unsafe {
            let number = CFNumber::new_isize(line as isize);
            let value = parameterized(&element, "AXRangeForLine", number.as_ref())?;
            let value = value.downcast::<AXValue>().ok()?;
            let range = ax_range(&value)?;
            Some((range.location.max(0) as usize, range.length.max(0) as usize))
        }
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

    unsafe fn parameterized(element: &AXUIElement, name: &'static str, parameter: &CFType) -> Option<CFRetained<CFType>> {
        let attribute = CFString::from_static_str(name);
        let mut value: *const CFType = std::ptr::null();
        // SAFETY: `value` is a valid out pointer; on success it holds a +1 reference.
        let status = unsafe { element.copy_parameterized_attribute_value(&attribute, parameter, NonNull::from(&mut value)) };
        if status != AXError::Success {
            return None;
        }
        // SAFETY: the Copy rule hands over the returned reference.
        Some(unsafe { CFRetained::from_raw(NonNull::new(value.cast_mut())?) })
    }

    unsafe fn string_attribute(element: &AXUIElement, name: &'static str) -> Option<String> {
        // SAFETY: attribute read on a retained element.
        unsafe { copy_attribute(element, name).and_then(|value| value.downcast::<CFString>().ok()).map(|value| value.to_string()) }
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
            ("fn focus_denial_after_precheck()", "foreign_frontmost_application()"),
            ("fn secure_focus_verdict_after_precheck()", "foreign_frontmost_application()"),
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
        assert!(!dictation.contains("text_access_allowed_now"), "an unfinished scan must not block the paste");
        let strict = fn_source(source, "fn send_edit_key");
        assert!(strict.contains("text_access_allowed_now"), "checks and copy keep the strict gate");
    }

    #[test]
    fn privacy_call_graph_has_no_recursion_and_no_value_reads() {
        let source = include_str!("macos.rs");
        // The metadata body runs only after the session and process check;
        // it must never call the full guard or the subtree search, and it
        // must never name a value attribute. The bounded walk lives in the
        // shared `classify_metadata`, used by the native and fixture
        // adapters alike.
        let metadata = fn_source(source, "unsafe fn secure_focus_verdict_after_precheck");
        assert!(!metadata.contains("privacy_denial"), "the pre-check belongs to the caller, exactly once");
        assert!(!metadata.contains("text_access_allowed_now"), "the full guard calls the classifier, not back");
        assert!(!metadata.contains("text_subtree"), "classification never walks a value-holding subtree");
        assert!(metadata.contains("classify_element"), "one shared algorithm for native and fixture adapters");
        let element = fn_source(source, "unsafe fn classify_element");
        assert!(element.contains("classify_metadata"), "one shared algorithm for native and fixture adapters");
        let shared = fn_source(source, "fn classify_metadata_verdict<T>(");
        assert!(shared.contains("SECURE_SCAN_NODE_BUDGET"), "traversal is bounded by a total node budget");
        assert!(shared.contains("SECURE_SCAN_MAX_DEPTH"), "traversal depth is bounded");
        assert!(shared.contains("budget == 0"), "an unverifiable subtree fails closed");
        assert!(shared.contains("node_is_terminal"), "a terminal root is read itself, never descended");
        assert!(!shared.contains("AXStringValue"), "the shared walk never names a value attribute");
        assert!(!shared.contains("AXSelectedText"), "the shared walk never names a selection attribute");
        // Every real metadata reader stays value-free; only the separate
        // settable probe names AXValue, and it never copies an attribute.
        for helper in ["unsafe fn child_elements", "unsafe fn child_role", "unsafe fn live_meta"] {
            let body = fn_source(source, helper);
            for attribute in ["\"AXValue\"", "\"AXStringValue\"", "\"AXSelectedText\""] {
                assert!(!body.contains(attribute), "{helper} must not read {attribute}");
            }
        }
        // The focused root is decided from its own metadata through the
        // saved-element gate: secure roots deny before any read, terminal
        // roots are read themselves, and only unreadable plain roots fall
        // back.
        let focus = fn_source(source, "pub fn read_focus()");
        assert!(focus.contains("live_meta"), "read_focus reads the root metadata itself");
        assert!(focus.contains("ax_focus_root"), "read_focus uses the shared focus selection");
        assert!(focus.contains("read_selected_focus"), "read_focus gates the saved element before reading");
        let saved = fn_body(source, "pub fn read_selected_focus<T: Clone, R>");
        assert!(saved.contains("secure"), "the saved element is classified before any read");
        assert!(saved.contains("owned"), "the saved element ownership is checked before any read");
        assert!(saved.contains("read_focus_from_checked"), "the shared root-vs-fallback reader follows");
        let generic = fn_source(source, "pub fn read_focus_from");
        assert!(generic.contains("node_is_secure"), "secure roots deny before any read");
        assert!(generic.contains("is_control_role"), "controls deny before the root or child read");
        assert!(generic.contains("root_is_self"), "the generic decides on the root first");
        assert!(generic.contains("is_unreadable"), "only unreadable verdicts fall back, never nothing");
        assert!(generic.contains("is_plain_text_role"), "plain roots keep their own read first");
        let search = focus.find("writing_fallback").expect("read_focus falls back to the checked search");
        let wire = focus.find("read_selected_focus").expect("read_focus wires the saved-element gate");
        assert!(wire < search, "the fallback runs after the saved-element gate");
        // The settable probe names AXValue for AXUIElementIsAttributeSettable
        // only: metadata, never a value read.
        let settable = fn_source(source, "unsafe fn value_is_settable");
        assert!(settable.contains("is_attribute_settable"), "settable is probed, never read");
        assert!(!settable.contains("copy_attribute"), "the settable probe reads no value");
        assert!(!settable.contains("AXStringValue"), "the settable probe reads no string value");
        // The standalone classifier keeps its own pre-AX check for callers
        // that have not checked the surface yet.
        let wrapper = fn_source(source, "unsafe fn secure_focus_metadata()");
        assert!(wrapper.contains("privacy_denial"), "the standalone classifier fails closed without a session");
        assert!(wrapper.contains("secure_focus_metadata_after_precheck"));
        // The full guard consults the pre-AX check and the metadata body.
        let full = fn_source(source, "pub(super) fn text_access_allowed_now");
        assert!(full.contains("privacy_denial"));
        assert!(full.contains("secure_focus_metadata_after_precheck"));
        // The secure verdict never walks a value-holding subtree.
        let secure = fn_source(source, "unsafe fn focused_element_is_secure");
        assert!(!secure.contains("text_subtree"), "secure classification stays metadata-only");
        assert!(secure.contains("secure_focus_metadata"));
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
        let guard = fn_source(source, "unsafe fn focus_denial_after_precheck");
        assert!(guard.contains("ax_focus_root"), "the classifier selects focus through the shared adapter");
        let focus = fn_source(source, "pub fn read_focus()");
        assert!(focus.contains("ax_focus_root"), "the reader selects focus through the same adapter");
        // The full classifier runs on the saved root before the reader.
        // The call name appears before its closure argument, so assert the
        // selection-before-call order here and the secure/owned/read order
        // inside the generic.
        let selected = focus.find("let selected = ax_focus_root").expect("the reader saves the selected root");
        let gate = focus.find("read_selected_focus").expect("the gate runs before reading");
        assert!(selected < gate, "selection comes before the saved-element gate");
        assert!(focus.contains("focus_root_denial"), "the saved root is classified");
        let saved = fn_body(source, "pub fn read_selected_focus<T: Clone, R>");
        let secure = saved.find("secure(&selected)").expect("secure check");
        let owned = saved.find("owned(&selected)").expect("ownership check");
        let read = saved.find("read_focus_from_checked").expect("shared reader");
        assert!(secure < owned, "secure wins before the ownership marker");
        assert!(owned < read, "both gates deny before the shared reader");
        // A window fallback with a secure field at depth two never reaches a
        // value callback: the full classifier denies before the reader.
        let tree = fixture_tree("nested_password");
        let reads = std::cell::Cell::new(0usize);
        let selected: Option<&FixtureNode> = Some(&tree);
        let verdict = text_geometry::read_selected_focus(
            selected,
            |node: &&FixtureNode| classify_fixture(*node).0,
            |_: &&FixtureNode| false,
            "nothing",
            || "focused-without-field",
            |node: &&FixtureNode| node.meta.clone(),
            |_: &FixtureNode| {
                reads.set(reads.get() + 1);
                "field"
            },
            |_: &FixtureNode| Some(&tree),
            |_: &&str| false,
        );
        assert_eq!(verdict, "nothing", "the secure depth-2 window fallback denies");
        assert_eq!(reads.get(), 0, "zero value callbacks run for a secure fallback");
    }

    #[test]
    fn a_focused_wrapper_checks_child_markers_before_any_value_probe() {
        let source = include_str!("macos.rs");
        // The focused element is the root when present, otherwise the
        // focused window, exactly as read_focus selects it. A window root is
        // a wrapper whose candidates are checked below. The selector keeps
        // the order in one place for the classifier, the reader and the
        // ownership guard.
        let selector = fn_source(source, "unsafe fn ax_focus_root");
        let element = selector.find("\"AXFocusedUIElement\"").expect("focused element is first");
        let window = selector.find("\"AXFocusedWindow\"").expect("focused window is the fallback");
        assert!(element < window, "the shared selector tries the focused element first");
        let selector_fn = fn_source(source, "fn select_focus<T>(");
        assert!(selector_fn.contains("or_else"), "the shared selector is one fallback order");
        let guard = fn_source(source, "unsafe fn extension_owns_focus_element");
        assert!(guard.contains("root_is_self"), "root metadata decides whether candidates are scanned");
        let root_decision = guard.find("root_is_self").expect("root decision");
        let candidate_scan = guard.find("ownership_children_block").expect("wrapper candidates are checked");
        assert!(root_decision < candidate_scan, "terminal roots skip candidate scanning");
        let children = fn_source(source, "unsafe fn ownership_children_block");
        assert!(children.contains("candidates_verdict"), "the bounded candidate policy is shared");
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
    fn one_access_verdict_runs_one_privacy_precheck() {
        let source = include_str!("macos.rs");
        let full = fn_source(source, "pub(super) fn text_access_allowed_now");
        assert_eq!(full.matches("privacy_denial()").count(), 1, "one verdict, one session and process check");
        // The metadata body never repeats the check the caller already ran.
        let metadata = fn_source(source, "unsafe fn secure_focus_metadata_after_precheck");
        assert_eq!(metadata.matches("privacy_denial").count(), 0);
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

    #[test]
    fn session_booleans_decode_from_boolean_and_number_values() {
        use objc2_core_foundation::CFNumber;
        // A synthetic session dictionary: no Accessibility call anywhere.
        let locked_key = CFString::from_str(privacy_gate::SESSION_LOCKED_KEY);
        let on_console_key = CFString::from_str(privacy_gate::SESSION_ON_CONSOLE_KEY);
        let login_done_key = CFString::from_str(privacy_gate::SESSION_LOGIN_DONE_KEY);
        let yes = CFBoolean::new(true);
        let one = CFNumber::new_isize(1);
        let zero = CFNumber::new_isize(0);
        let dictionary = CFDictionary::<CFString, CFType>::from_slices(
            &[&*locked_key, &*on_console_key, &*login_done_key],
            &[yes.as_ref(), one.as_ref(), zero.as_ref()],
        );
        assert_eq!(bool_attribute(&dictionary, privacy_gate::SESSION_LOCKED_KEY), Some(true));
        assert_eq!(bool_attribute(&dictionary, privacy_gate::SESSION_ON_CONSOLE_KEY), Some(true));
        assert_eq!(bool_attribute(&dictionary, privacy_gate::SESSION_LOGIN_DONE_KEY), Some(false));
        // A missing key fails closed, like the absent double-S spelling did.
        assert_eq!(bool_attribute(&dictionary, "kCGSSessionLoginDoneKey"), None);
        assert_eq!(bool_attribute(&dictionary, "NoSuchKey"), None);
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
        drop(first);
        assert!(element_for(token).is_some(), "another field clone still owns the target");
        drop(second);
        assert!(element_for(token).is_none(), "the last lease releases the registry's native reference");
    }

    /// A synthetic accessibility tree: metadata only, never app content.
    /// The committed JSON fixtures under `tests/fixtures/accessibility/`
    /// are deserialized below and driven through the shared classifier;
    /// the programmatic builders cover extra wrapper stress shapes.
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

    fn leaf() -> FixtureNode {
        FixtureNode {
            meta: NodeMeta { role: "AXStaticText".into(), subrole: None, editable: false, value_settable: false },
            children: vec![],
        }
    }

    /// A huge subtree: 70 leaves plus one branch deeper than the depth
    /// limit, mirroring the recorded fixture layout.
    fn huge_subtree() -> Vec<FixtureNode> {
        let mut kids: Vec<FixtureNode> = (0..70).map(|_| leaf()).collect();
        kids.push(FixtureNode {
            meta: NodeMeta { role: "AXGroup".into(), subrole: None, editable: false, value_settable: false },
            children: vec![FixtureNode {
                meta: NodeMeta { role: "AXGroup".into(), subrole: None, editable: false, value_settable: false },
                children: vec![FixtureNode {
                    meta: NodeMeta { role: "AXGroup".into(), subrole: None, editable: false, value_settable: false },
                    children: vec![leaf()],
                }],
            }],
        });
        kids
    }

    fn meta(role: &str, subrole: Option<&str>, editable: bool, value_settable: bool) -> NodeMeta {
        NodeMeta { role: role.into(), subrole: subrole.map(str::to_owned), editable, value_settable }
    }

    /// The fixture adapter: drives the SAME `classify_metadata` the native
    /// adapter uses, over `&FixtureNode` handles. Returns the verdict
    /// (`true` = secure, deny) and how many child requests ran, so tests
    /// prove terminal roots request no children.
    fn classify_fixture<'a>(tree: &'a FixtureNode) -> (bool, usize) {
        let mut requests = 0usize;
        let mut metadata = |node: &&'a FixtureNode| node.meta.clone();
        let mut children = |node: &&'a FixtureNode, cap: usize| -> Result<Vec<&'a FixtureNode>, ()> {
            requests += 1;
            if node.children.len() > cap {
                return Err(());
            }
            Ok(node.children.iter().collect())
        };
        let secure = classify_metadata(tree, &mut metadata, &mut children);
        (secure, requests)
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
    fn editable_roots_are_terminal_despite_huge_subtrees() {
        // Slack-style and Chrome-style roots were denied before: the old
        // walk descended into their 70+ nodes and failed closed on the
        // truncated subtree. Mail/Notes plain text areas already passed and
        // must keep passing.
        for name in ["mail", "notes", "slack", "chrome"] {
            let tree = fixture_tree(name);
            let (secure, _) = classify_fixture(&tree);
            assert!(!secure, "{name}: a terminal root is read itself, never denied by its subtree");
        }
    }

    #[test]
    fn terminal_roots_request_no_children() {
        for name in ["mail", "notes", "slack", "chrome"] {
            let tree = fixture_tree(name);
            let (secure, requests) = classify_fixture(&tree);
            assert!(!secure, "{name} allows");
            assert_eq!(requests, 0, "{name}: a terminal root never requests children");
        }
    }

    #[test]
    fn editable_and_settable_paths_are_independent() {
        // AXEditable true with settable false, and settable true with
        // editable false, each terminate on their own.
        let editable_only = FixtureNode {
            meta: NodeMeta { role: "AXGroup".into(), subrole: None, editable: true, value_settable: false },
            children: vec![FixtureNode {
                meta: NodeMeta { role: "AXGroup".into(), subrole: None, editable: false, value_settable: false },
                children: (0..70)
                    .map(|_| FixtureNode {
                        meta: NodeMeta { role: "AXStaticText".into(), subrole: None, editable: false, value_settable: false },
                        children: vec![],
                    })
                    .collect(),
            }],
        };
        let settable_only = FixtureNode {
            meta: NodeMeta { role: "AXWebArea".into(), subrole: None, editable: false, value_settable: true },
            children: vec![FixtureNode {
                meta: NodeMeta { role: "AXGroup".into(), subrole: None, editable: false, value_settable: false },
                children: (0..70)
                    .map(|_| FixtureNode {
                        meta: NodeMeta { role: "AXStaticText".into(), subrole: None, editable: false, value_settable: false },
                        children: vec![],
                    })
                    .collect(),
            }],
        };
        for (name, tree) in [("editable-only", editable_only), ("settable-only", settable_only)] {
            let (secure, expansions) = classify_fixture(&tree);
            assert!(!secure, "{name} terminates the walk");
            assert_eq!(expansions, 0, "{name} requests no children");
        }
    }

    #[test]
    fn secure_root_denies_even_when_claiming_editable_and_settable() {
        let (secure, _) = classify_fixture(&fixture_tree("password"));
        assert!(secure, "a secure root denies despite editable and settable claims");
        // A nested password field inside an ordinary wrapper denies too.
        let nested = FixtureNode {
            meta: NodeMeta { role: "AXWindow".into(), subrole: None, editable: false, value_settable: false },
            children: vec![FixtureNode {
                meta: NodeMeta {
                    role: "AXTextField".into(),
                    subrole: Some("AXSecureTextField".into()),
                    editable: false,
                    value_settable: false,
                },
                children: vec![],
            }],
        };
        assert!(classify_fixture(&nested).0, "a nested secure field denies");
    }

    #[test]
    fn unfinished_scan_is_unverified_not_secure_and_checks_stay_closed() {
        fn verdict<'a>(tree: &'a FixtureNode) -> FocusVerdict {
            let mut metadata = |node: &&'a FixtureNode| node.meta.clone();
            let mut children = |node: &&'a FixtureNode, cap: usize| -> Result<Vec<&'a FixtureNode>, ()> {
                if node.children.len() > cap {
                    return Err(());
                }
                Ok(node.children.iter().collect())
            };
            classify_metadata_verdict(tree, &mut metadata, &mut children)
        }
        let rich = FixtureNode { meta: meta("AXGroup", None, false, false), children: huge_subtree() };
        assert_eq!(verdict(&rich), FocusVerdict::Unverified);
        // Reads and checks use the boolean form: an unfinished scan is still denied.
        assert!(classify_fixture(&rich).0);

        let password = FixtureNode { meta: meta("AXTextField", Some("AXSecureTextField"), true, true), children: vec![] };
        assert_eq!(verdict(&password), FocusVerdict::Secure(REASON_PASSWORD_SUBROLE));
    }

    #[test]
    fn non_editable_wrappers_keep_budget_and_depth_limits() {
        // A plain wrapper over the huge synthetic subtree fails closed:
        // 71 children exceed the 64-node budget, and one branch runs deeper
        // than the depth limit.
        let wide = FixtureNode { meta: meta("AXWindow", None, false, false), children: huge_subtree() };
        assert!(classify_fixture(&wide).0, "an unverifiable wrapper subtree fails closed");
        // A plain wrapper chain deeper than the depth limit fails closed.
        let mut deep = FixtureNode { meta: meta("AXStaticText", None, false, false), children: vec![] };
        for _ in 0..(SECURE_SCAN_MAX_DEPTH + 1) {
            deep = FixtureNode { meta: meta("AXGroup", None, false, false), children: vec![deep] };
        }
        assert!(classify_fixture(&deep).0, "depth exhaustion with unverified nodes fails closed");
        // An encountered editable node no longer stops its branch: a
        // huge editable subtree inside a small wrapper fails closed on the
        // budget, and a nested password beneath an editable child denies.
        let mixed = FixtureNode {
            meta: meta("AXWindow", None, false, false),
            children: vec![FixtureNode { meta: meta("AXGroup", None, true, false), children: huge_subtree() }],
        };
        let (secure, requests) = classify_fixture(&mixed);
        assert!(secure, "an editable descendant is still scanned within budget/depth limits");
        assert_eq!(requests, 2, "the root and editable child both request children");
    }

    #[test]
    fn nested_password_beneath_editable_child_denies_at_depth_two() {
        // wrapper -> editable group -> secure field must deny; the
        // editable middle must not hide the password.
        let tree = FixtureNode {
            meta: meta("AXWindow", None, false, false),
            children: vec![FixtureNode {
                meta: meta("AXGroup", None, true, false),
                children: vec![FixtureNode {
                    meta: meta("AXTextField", Some("AXSecureTextField"), false, false),
                    children: vec![],
                }],
            }],
        };
        let (secure, requests) = classify_fixture(&tree);
        assert!(secure, "a password nested beneath an editable child denies");
        assert_eq!(requests, 2, "the root and editable child are scanned before secure denial");
        // The same shape from the committed fixture.
        assert!(classify_fixture(&fixture_tree("nested_password")).0, "fixture: nested password denies");
        // A terminal focused rich root itself stays child-free.
        for name in ["slack", "chrome"] {
            let tree = fixture_tree(name);
            let (secure, requests) = classify_fixture(&tree);
            assert!(!secure, "{name} terminal root allows");
            assert_eq!(requests, 0, "{name} terminal root requests no children");
        }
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
        for role in ["AXSlider", "AXIncrementor", "AXScrollBar", "AXColorWell", "AXDisclosureTriangle", "AXValueIndicator", "AXPopUpButton"] {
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
            let (secure, requests) = classify_fixture(&tree);
            assert!(!secure, "{name}: terminal root allows");
            assert_eq!(requests, 0, "{name}: terminal root requests no children");
            let reads = std::cell::Cell::new(0usize);
            assert!(read_if_text(&tree.meta, || reads.set(reads.get() + 1)).is_some(), "{name}: the gate allows the read");
            assert_eq!(reads.get(), 1, "{name}: one gated read");
        }
        // A secure subrole always wins, even on an unusual editable role.
        for role in ["AXUnknown", "AXScrollArea", "AXCell", "AXLayoutArea"] {
            let secure = meta(role, Some("AXSecureTextField"), true, true);
            assert!(!node_is_terminal(&secure), "{role}: secure is never terminal");
            let reads = std::cell::Cell::new(0usize);
            assert!(read_if_text(&secure, || reads.set(reads.get() + 1)).is_none(), "{role}: secure records zero reads");
            assert_eq!(reads.get(), 0, "{role}: secure never runs the value callback");
        }
        assert!(classify_fixture(&fixture_tree("unusual_secure")).0, "fixture: secure subrole on an unusual role denies");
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
            let (secure, requests) = classify_fixture(&tree);
            assert!(!secure, "{name}: terminal root allows");
            assert_eq!(requests, 0, "{name}: terminal root requests no children");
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
                "claude_b_2000" => include_str!("../../tests/fixtures/accessibility/claude_axgroup_textarea_b_2000.json"),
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
            let verdict = read_focus_from(
                &meta(role, None, false, false),
                node,
                Verdict::Nothing,
                read,
                fallback,
                is_unreadable,
            );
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
    fn depth_alone_cannot_deny_an_editable_root() {
        // Slack/Chrome shapes with only the final deep branch and none of
        // the 70 wide leaves: depth beyond the limit must not deny a root
        // that is terminal on its own metadata.
        for name in ["slack", "chrome"] {
            let mut tree = fixture_tree(name);
            let deep = tree.children.pop().expect("the deep branch is last");
            tree.children = vec![deep];
            let (secure, requests) = classify_fixture(&tree);
            assert!(!secure, "{name}: depth below a terminal root never denies");
            assert_eq!(requests, 0, "{name}: a terminal root never requests children");
        }
    }

    #[test]
    fn a_terminal_branch_never_hides_a_secure_sibling() {
        // A wrapper holding a huge editable child next to a password field
        // must still deny: every descendant branch is scanned within the
        // bounds, so the secure sibling denies (and the huge branch fails
        // closed on truncation).
        let mixed = FixtureNode {
            meta: meta("AXWindow", None, false, false),
            children: vec![
                FixtureNode { meta: meta("AXGroup", None, true, false), children: huge_subtree() },
                fixture_tree("password"),
            ],
        };
        let (secure, _) = classify_fixture(&mixed);
        assert!(secure, "a secure sibling denies even next to a terminal branch");
    }

    #[test]
    fn the_root_decision_matches_all_fixtures() {
        // Every recorded fixture root (including the secure one) is decided
        // from its own metadata; an ordinary wrapper is not.
        for name in ["mail", "notes", "slack", "chrome", "password"] {
            assert!(root_is_self(&fixture_tree(name).meta), "{name}: the root decides itself");
        }
        let wrapper =
            FixtureNode { meta: meta("AXWindow", None, false, false), children: vec![leaf()] };
        assert!(!root_is_self(&wrapper.meta), "an ordinary wrapper is searched below");
    }

    #[test]
    fn the_registry_records_the_exact_source_pid_of_each_field() {
        // The reader passes the pid it already selected; the record keeps
        // it next to the native handle, so a stale retained target denies
        // even after focus moved elsewhere.
        let field = register(application(2_000_003), Some(2_000_003));
        assert_eq!(field_pid_for(field.token), Some(2_000_003));
        // A classifier memo lease carries no pid and never overwrites the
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
