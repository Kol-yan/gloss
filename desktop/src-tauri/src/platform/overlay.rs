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
    NSBackingStoreType, NSBox, NSBoxType, NSColor, NSTitlePosition, NSWindow, NSWindowAnimationBehavior,
    NSWindowCollectionBehavior, NSWindowOrderingMode, NSWindowStyleMask,
};
use objc2_foundation::{NSPoint, NSRect, NSSize};

use crate::auto_check::underlines::{Rect, Tone};
use crate::logging::{HideContext, HideReason};
use crate::windows::{WindowShow, log_window_show};

/// One underline: a rectangle inside the overlay window (AppKit coordinates,
/// origin at the window's bottom left) and its colour.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Line {
    pub rect: Rect,
    pub tone: Tone,
}

/// One sentence highlight: a soft rectangle drawn UNDER the underlines.
/// Its colour is that of the line, as `--gs-active` in the shared `styles.ts`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Highlight {
    pub rect: Rect,
    pub tone: Tone,
}

/// Alpha of the sentence highlight fill (10 percent, like the extension).
pub fn highlight_alpha() -> f64 {
    0.10
}

/// Puts highlights behind `lines`: highlights first, then lines on top.
pub fn order_layers(highlights: &[Highlight], lines: &[Line]) -> Vec<Layer> {
    let mut layers: Vec<Layer> = highlights.iter().map(|item| Layer::Highlight(item.rect, item.tone)).collect();
    // A rewrite can underline the sentence a red correction sits inside.
    // Paint the correction last so both colors remain visible.
    for line in
        lines.iter().filter(|line| line.tone != Tone::Error).chain(lines.iter().filter(|line| line.tone == Tone::Error))
    {
        match line.tone {
            Tone::Word => layers.extend(dots(line.rect).map(|dot| Layer::Line(dot, line.tone))),
            _ => layers.push(Layer::Line(line.rect, line.tone)),
        }
    }
    layers
}

/// The dotted line under a word to learn, as in the extension: square dots as
/// high as the line, one dot of space between them.
fn dots(line: Rect) -> impl Iterator<Item = Rect> {
    let step = line.height * 2.0;
    let count = if step > 0.0 { ((line.width / step).ceil() as usize).min(MAX_DOTS) } else { 0 };
    (0..count).map(move |index| Rect { x: line.x + index as f64 * step, width: line.height, ..line })
}

/// Enough for the widest line of text; a bound for a wrong answer of an app.
const MAX_DOTS: usize = 500;

/// Draw order: highlights below, lines above.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Layer {
    Highlight(Rect, Tone),
    Line(Rect, Tone),
}

struct Overlay {
    window: Retained<NSWindow>,
    backs: Vec<Retained<NSBox>>,
    lines: Vec<Retained<NSBox>>,
}

thread_local! {
    static OVERLAY: RefCell<Option<Overlay>> = const { RefCell::new(None) };
}

/// Draws sentence-background rects under the lines.
/// A lock screen, a system security prompt or a secure focus in front hides
/// the overlay instead: a stale queued draw must never appear over one.
/// Returns whether the window was drawn; `false` means the window is off
/// screen, and the reader must not count its lines as shown.
pub fn show_with_highlights(frame: Rect, highlights: &[Highlight], lines: &[Line]) -> bool {
    let show = WindowShow { trigger: "overlay-draw", check: None };
    show_with_context(frame, highlights, lines, HideContext::at(show.trigger), show)
}

pub(crate) fn show_with_context(
    frame: Rect,
    highlights: &[Highlight],
    lines: &[Line],
    context: HideContext,
    show: WindowShow,
) -> bool {
    if !super::macos::writing_access_allowed_now() {
        hide_with_reason(context.reason("privacy"));
        return false;
    }
    let Some(mtm) = MainThreadMarker::new() else { return false };
    OVERLAY.with(|cell| {
        let mut slot = cell.borrow_mut();
        let overlay = slot.get_or_insert_with(|| Overlay::new(mtm));
        overlay.draw(mtm, frame, highlights, lines, context, show)
    })
}

/// Takes the overlay off screen, logging one static reason code and no
/// content. The window is kept for the next lines.
pub fn hide_with_reason(reason: impl Into<HideReason>) {
    OVERLAY.with(|cell| {
        if let Some(overlay) = cell.borrow().as_ref() {
            overlay.hide(reason);
        }
    });
}

/// The overlay window, for the debug harness that renders it to a file.
#[cfg(debug_assertions)]
pub fn window() -> Option<Retained<NSWindow>> {
    OVERLAY.with(|cell| cell.borrow().as_ref().map(|overlay| overlay.window.clone()))
}

impl Overlay {
    fn hide(&self, reason: impl Into<HideReason>) {
        crate::windows::log_window_hide(self.window.isVisible(), "overlay", reason);
        self.window.orderOut(None);
    }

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
        window.setLevel(crate::platform::window_list::FIELD_SURFACE_LEVEL);
        window.setCollectionBehavior(
            NSWindowCollectionBehavior::CanJoinAllSpaces
                | NSWindowCollectionBehavior::Transient
                | NSWindowCollectionBehavior::IgnoresCycle
                | NSWindowCollectionBehavior::FullScreenAuxiliary,
        );
        window.setAnimationBehavior(NSWindowAnimationBehavior::None);
        Self { window, backs: Vec::new(), lines: Vec::new() }
    }

    /// Draws the layers and orders the window front. Returns true only when the
    /// window was ordered front; an empty layout, an unusable frame or a window
    /// without content view is not drawn and reports false.
    fn draw(
        &mut self,
        mtm: MainThreadMarker,
        frame: Rect,
        highlights: &[Highlight],
        lines: &[Line],
        context: HideContext,
        show: WindowShow,
    ) -> bool {
        if (lines.is_empty() && highlights.is_empty()) || frame.width <= 0.0 || frame.height <= 0.0 {
            self.hide(context.reason("empty-layout"));
            return false;
        }
        self.window.setFrame_display(ns_rect(frame), false);
        let Some(content) = self.window.contentView() else {
            self.hide(context.reason("missing-content-view"));
            return false;
        };
        while self.backs.len() < highlights.len() {
            let back = new_back(mtm);
            content.addSubview(&back);
            self.backs.push(back);
        }
        while self.lines.len() < lines.len() {
            let line = new_line(mtm);
            content.addSubview(&line);
            self.lines.push(line);
        }
        let mut back = 0usize;
        let mut line = 0usize;
        // One pass in layer order: backgrounds under the underlines.
        for layer in order_layers(highlights, lines) {
            match layer {
                Layer::Highlight(rect, tone) => {
                    if let Some(view) = self.backs.get(back) {
                        view.setFrame(ns_rect(rect));
                        view.setFillColor(&tint(tone));
                        // Backgrounds stay under the underlines however the
                        // views were added over time.
                        content.addSubview_positioned_relativeTo(view, NSWindowOrderingMode::Below, None);
                        view.setHidden(false);
                    }
                    back += 1;
                }
                Layer::Line(rect, tone) => {
                    if let Some(view) = self.lines.get(line) {
                        view.setFrame(ns_rect(rect));
                        view.setFillColor(&colour(tone));
                        view.setHidden(false);
                    }
                    line += 1;
                }
            }
        }
        for view in self.lines.iter().skip(line) {
            view.setHidden(true);
        }
        for view in self.backs.iter().skip(back) {
            view.setHidden(true);
        }
        content.setNeedsDisplay(true);
        let was_visible = self.window.isVisible();
        self.window.orderFrontRegardless();
        let visible = self.window.isVisible();
        log_window_show(was_visible, visible, "overlay", show, None);
        visible
    }
}

/// The colour of a line, light enough to read the words through it.
fn tint(tone: Tone) -> Retained<NSColor> {
    let (red, green, blue) = tone.rgb();
    NSColor::colorWithSRGBRed_green_blue_alpha(
        f64::from(red) / 255.0,
        f64::from(green) / 255.0,
        f64::from(blue) / 255.0,
        highlight_alpha(),
    )
}

/// A sentence-background box; its colour is set when it is drawn.
fn new_back(mtm: MainThreadMarker) -> Retained<NSBox> {
    let back = NSBox::initWithFrame(mtm.alloc(), ns_rect(Rect { x: 0.0, y: 0.0, width: 1.0, height: 1.0 }));
    back.setBoxType(NSBoxType::Custom);
    back.setTitlePosition(NSTitlePosition::NoTitle);
    back.setBorderWidth(0.0);
    back.setBorderColor(&NSColor::clearColor());
    back.setContentViewMargins(NSSize::new(0.0, 0.0));
    back.setCornerRadius(1.0);
    back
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_background_of_a_word_has_the_colour_of_its_line() {
        let rect = Rect { x: 0.0, y: 0.0, width: 10.0, height: 4.0 };
        for tone in [Tone::Error, Tone::Style, Tone::Word] {
            let layers = order_layers(&[Highlight { rect, tone }], &[]);
            assert_eq!(layers, vec![Layer::Highlight(rect, tone)]);
        }
        assert!((highlight_alpha() - 0.10).abs() < 1e-9);
    }

    #[test]
    fn highlights_draw_below_the_underlines() {
        let highlight = Highlight { rect: Rect { x: 0.0, y: 0.0, width: 10.0, height: 4.0 }, tone: Tone::Error };
        let line = Line { rect: Rect { x: 1.0, y: 1.0, width: 4.0, height: 2.0 }, tone: Tone::Error };
        let layers = order_layers(&[highlight], &[line]);
        assert_eq!(layers.len(), 2);
        assert!(matches!(layers[0], Layer::Highlight(..)));
        assert!(matches!(layers[1], Layer::Line(_, Tone::Error)));
    }

    #[test]
    fn a_correction_draws_over_the_whole_sentence_rewrite() {
        let rewrite = Line { rect: Rect { x: 0.0, y: 1.0, width: 20.0, height: 2.0 }, tone: Tone::Style };
        let correction = Line { rect: Rect { x: 4.0, y: 1.0, width: 6.0, height: 2.0 }, tone: Tone::Error };
        assert_eq!(
            order_layers(&[], &[correction, rewrite]),
            vec![Layer::Line(rewrite.rect, Tone::Style), Layer::Line(correction.rect, Tone::Error)]
        );
    }

    #[test]
    fn a_word_to_learn_is_dotted() {
        let rect = Rect { x: 10.0, y: 1.0, width: 12.0, height: 2.0 };
        let drawn = order_layers(&[], &[Line { rect, tone: Tone::Word }]);
        let at: Vec<f64> = drawn
            .iter()
            .map(|layer| match layer {
                Layer::Line(dot, Tone::Word) if dot.width == 2.0 && dot.height == 2.0 => dot.x,
                other => panic!("unexpected layer {other:?}"),
            })
            .collect();
        assert_eq!(at, vec![10.0, 14.0, 18.0]);
    }
}
