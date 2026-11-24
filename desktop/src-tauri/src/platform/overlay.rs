//! The window that draws underlines over another app's text field.
//!
//! One native AppKit window: borderless, transparent, click-through
//! (`ignoresMouseEvents`), never key or main, absent from Mission Control and
//! window cycling. Its frame is the visible part of the field; each underline
//! is a small filled box inside it. Frames are set in points through AppKit,
//! so screen scale factors never enter the calculation. Main thread only.

use std::cell::RefCell;

use objc2::MainThreadMarker;
use objc2::rc::Retained;
use objc2_app_kit::{
    NSBackingStoreType, NSBox, NSBoxType, NSColor, NSFloatingWindowLevel, NSTitlePosition, NSWindow,
    NSWindowAnimationBehavior, NSWindowCollectionBehavior, NSWindowStyleMask,
};
use objc2_foundation::{NSPoint, NSRect, NSSize};

use crate::auto_check::underlines::{Rect, Tone};

/// One underline: a rectangle inside the overlay window (AppKit coordinates,
/// origin at the window's bottom left) and its colour.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Line {
    pub rect: Rect,
    pub tone: Tone,
}

struct Overlay {
    window: Retained<NSWindow>,
    lines: Vec<Retained<NSBox>>,
}

thread_local! {
    static OVERLAY: RefCell<Option<Overlay>> = const { RefCell::new(None) };
}

/// Puts the overlay at `frame` (AppKit screen points) with `lines`, or hides
/// it when there is no line. Created once and reused.
pub fn show(frame: Rect, lines: &[Line]) {
    let Some(mtm) = MainThreadMarker::new() else { return };
    OVERLAY.with(|cell| {
        let mut slot = cell.borrow_mut();
        let overlay = slot.get_or_insert_with(|| Overlay::new(mtm));
        overlay.draw(mtm, frame, lines);
    });
}

/// Takes the overlay off screen; the window is kept for the next lines.
pub fn hide() {
    OVERLAY.with(|cell| {
        if let Some(overlay) = cell.borrow().as_ref() {
            overlay.window.orderOut(None);
        }
    });
}

/// The overlay window, for the debug harness that renders it to a file.
#[cfg(debug_assertions)]
pub fn window() -> Option<Retained<NSWindow>> {
    OVERLAY.with(|cell| cell.borrow().as_ref().map(|overlay| overlay.window.clone()))
}

impl Overlay {
    fn new(mtm: MainThreadMarker) -> Self {
        let frame = ns_rect(Rect { x: 0.0, y: 0.0, width: 1.0, height: 1.0 });
        // SAFETY: a borderless window created on the main thread; AppKit keeps
        // it alive through the returned reference, never through `close`.
        let window = unsafe {
            NSWindow::initWithContentRect_styleMask_backing_defer(
                mtm.alloc(),
                frame,
                NSWindowStyleMask::Borderless,
                NSBackingStoreType::Buffered,
                false,
            )
        };
        // SAFETY: the window is owned by this struct, not released on close.
        unsafe { window.setReleasedWhenClosed(false) };
        window.setOpaque(false);
        window.setBackgroundColor(Some(&NSColor::clearColor()));
        window.setHasShadow(false);
        // Clicks, scrolling and the pointer go to the app underneath.
        window.setIgnoresMouseEvents(true);
        window.setLevel(NSFloatingWindowLevel);
        window.setCollectionBehavior(
            NSWindowCollectionBehavior::CanJoinAllSpaces
                | NSWindowCollectionBehavior::Transient
                | NSWindowCollectionBehavior::IgnoresCycle
                | NSWindowCollectionBehavior::FullScreenAuxiliary,
        );
        window.setAnimationBehavior(NSWindowAnimationBehavior::None);
        Self { window, lines: Vec::new() }
    }

    fn draw(&mut self, mtm: MainThreadMarker, frame: Rect, lines: &[Line]) {
        if lines.is_empty() || frame.width <= 0.0 || frame.height <= 0.0 {
            self.window.orderOut(None);
            return;
        }
        self.window.setFrame_display(ns_rect(frame), false);
        let Some(content) = self.window.contentView() else { return };
        while self.lines.len() < lines.len() {
            let line = new_line(mtm);
            content.addSubview(&line);
            self.lines.push(line);
        }
        for (index, view) in self.lines.iter().enumerate() {
            match lines.get(index) {
                Some(line) => {
                    view.setFrame(ns_rect(line.rect));
                    view.setFillColor(&colour(line.tone));
                    view.setHidden(false);
                }
                None => view.setHidden(true),
            }
        }
        content.setNeedsDisplay(true);
        self.window.orderFrontRegardless();
    }
}

fn new_line(mtm: MainThreadMarker) -> Retained<NSBox> {
    let line = NSBox::initWithFrame(mtm.alloc(), ns_rect(Rect { x: 0.0, y: 0.0, width: 1.0, height: 1.0 }));
    line.setBoxType(NSBoxType::Custom);
    line.setTitlePosition(NSTitlePosition::NoTitle);
    line.setBorderWidth(0.0);
    line.setBorderColor(&NSColor::clearColor());
    line.setContentViewMargins(NSSize::new(0.0, 0.0));
    // Rounded ends, as the extension draws them.
    line.setCornerRadius(1.0);
    line
}

/// The extension's underline colours: red for errors, blue for style.
fn colour(tone: Tone) -> Retained<NSColor> {
    let (red, green, blue) = tone.rgb();
    NSColor::colorWithSRGBRed_green_blue_alpha(
        f64::from(red) / 255.0,
        f64::from(green) / 255.0,
        f64::from(blue) / 255.0,
        1.0,
    )
}

fn ns_rect(rect: Rect) -> NSRect {
    NSRect::new(NSPoint::new(rect.x, rect.y), NSSize::new(rect.width, rect.height))
}
