//! A new TextEdit document through TextEdit's own entry in the Services menu.
//! It needs no permission to control other apps, never touches an open
//! document, and writes no file: the document stays unsaved until the person
//! saves it. The text travels on a private pasteboard, not the clipboard.

use objc2_app_kit::{
    NSApplicationActivationOptions, NSPasteboard, NSPasteboardTypeString, NSPerformService, NSRunningApplication,
};
use objc2_foundation::NSString;

/// The service's menu item; macOS accepts this name in every language.
const SERVICE: &str = "New TextEdit Window Containing Selection";
const BUNDLE_ID: &str = "com.apple.TextEdit";

/// True once TextEdit took the text. Main thread only; it returns when
/// TextEdit answers, which includes starting it.
pub fn new_text_edit_document(text: &str) -> bool {
    let board = NSPasteboard::pasteboardWithUniqueName();
    board.clearContents();
    // SAFETY: NSPasteboardTypeString is a constant provided by AppKit.
    let kind = unsafe { NSPasteboardTypeString };
    let opened = board.setString_forType(&NSString::from_str(text), kind)
        && NSPerformService(&NSString::from_str(SERVICE), Some(&board));
    // SAFETY: the board was made here and is not used again.
    let _: () = unsafe { objc2::msg_send![&*board, releaseGlobally] };
    if opened {
        for app in NSRunningApplication::runningApplicationsWithBundleIdentifier(&NSString::from_str(BUNDLE_ID)) {
            app.activateWithOptions(NSApplicationActivationOptions::empty());
        }
    }
    opened
}
