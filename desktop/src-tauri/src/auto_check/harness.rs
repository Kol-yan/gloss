//! Debug harness for the underline overlay (debug builds only).
//!
//! An agent cannot look at another app's window, so this harness builds a
//! plain text window like a TextEdit document, asks its text view the same
//! questions the reader asks other apps through Accessibility (the frame of a
//! range, the line of an index, the range of a line), runs the answers
//! through the real layout and the real overlay window, and renders the text
//! view with the overlay on top into a PNG file. Nothing is shown on the
//! person's screen: both windows sit far outside every display.
//!
//! Run with `cargo run --example overlay_harness -- <output directory>`.

use std::path::{Path, PathBuf};

use objc2::MainThreadMarker;
use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2_app_kit::{
    NSAccessibilityNavigableStaticText, NSApplication, NSApplicationActivationPolicy, NSBackingStoreType,
    NSBitmapImageFileType, NSBitmapImageRepPropertyKey, NSColor, NSCompositingOperation, NSFont, NSGraphicsContext,
    NSScrollView, NSTextView, NSWindow, NSWindowStyleMask,
};
use objc2_foundation::{NSDictionary, NSPoint, NSRange, NSRect, NSSize, NSString};

use super::underlines::{self, Fix, Rect, Tone};
use crate::platform::overlay;
use crate::platform::text_geometry::main_screen_height;

/// The acceptance sentence of the design, as in the reference picture.
pub const TEST_TEXT: &str = "She go to work yesterday and buyed a apple. I want to explain you the situation. \
Their is many reasons why we should of left earlier.";

/// Far outside every display, so nothing flashes on screen.
const OFF_SCREEN_X: f64 = -20_000.0;

struct Scene {
    name: &'static str,
    width: f64,
    height: f64,
    marks: Vec<(&'static str, usize, Tone)>,
}

/// Renders the scenes into `dir` and returns the written files.
pub fn run(dir: &Path) -> Result<Vec<PathBuf>, String> {
    let mtm = MainThreadMarker::new().ok_or("the harness must run on the main thread")?;
    let app = NSApplication::sharedApplication(mtm);
    app.setActivationPolicy(NSApplicationActivationPolicy::Accessory);
    std::fs::create_dir_all(dir).map_err(|error| format!("cannot create {}: {error}", dir.display()))?;
    let scenes = [
        // The marks of the reference picture: "go", "buyed a", "you", the
        // period after "situation", "Their is", "of".
        Scene {
            name: "overlay-harness-one-line",
            width: 900.0,
            height: 120.0,
            marks: vec![
                ("go", 0, Tone::Error),
                ("buyed a", 0, Tone::Error),
                ("you", 0, Tone::Error),
                (".", 1, Tone::Error),
                ("Their is", 0, Tone::Error),
                ("of", 0, Tone::Error),
            ],
        },
        // A narrow window: a style mark that wraps gets one line per row.
        Scene {
            name: "overlay-harness-wrapped",
            width: 300.0,
            height: 120.0,
            marks: vec![("go", 0, Tone::Error), ("apple. I want to explain", 0, Tone::Style), ("of", 0, Tone::Error)],
        },
    ];
    let mut written = Vec::new();
    for scene in &scenes {
        written.push(render(mtm, scene, dir)?);
    }
    overlay::hide();
    Ok(written)
}

fn render(mtm: MainThreadMarker, scene: &Scene, dir: &Path) -> Result<PathBuf, String> {
    let screen_height = main_screen_height();
    let frame = NSRect::new(NSPoint::new(OFF_SCREEN_X, 400.0), NSSize::new(scene.width, scene.height));
    // SAFETY: a borderless window created on the main thread and kept by
    // this function; it is never ordered on screen.
    let window = unsafe {
        NSWindow::initWithContentRect_styleMask_backing_defer(
            mtm.alloc(),
            frame,
            NSWindowStyleMask::Borderless,
            NSBackingStoreType::Buffered,
            false,
        )
    };
    // SAFETY: the window is owned here, not released on close.
    unsafe { window.setReleasedWhenClosed(false) };
    let bounds = NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(scene.width, scene.height));
    // A TextKit 1 text view draws itself into a bitmap without being on
    // screen; its accessibility answers are the ones TextEdit gives.
    let text_view = NSTextView::initUsingTextLayoutManager(mtm.alloc(), false);
    text_view.setFrame(bounds);
    text_view.setString(&NSString::from_str(TEST_TEXT));
    let font = NSFont::fontWithName_size(&NSString::from_str("Helvetica"), 12.0);
    text_view.setFont(font.as_deref());
    // A light document like the reference picture, whatever the system theme.
    text_view.setTextColor(Some(&NSColor::blackColor()));
    text_view.setBackgroundColor(&NSColor::whiteColor());
    text_view.setDrawsBackground(true);
    // Like a TextEdit document: the text view inside a scroll area.
    let scroll = NSScrollView::initWithFrame(mtm.alloc(), bounds);
    scroll.setHasVerticalScroller(false);
    scroll.setDocumentView(Some(&text_view));
    window.setContentView(Some(&scroll));

    // The visible part, as Accessibility would report it.
    let scroll_on_screen = window.convertRectToScreen(scroll.convertRect_toView(scroll.bounds(), None));
    let visible = to_ax(scroll_on_screen, screen_height);
    let fixes: Vec<Fix> = scene
        .marks
        .iter()
        .map(|(word, nth, tone)| {
            let start = nth_utf16(TEST_TEXT, word, *nth).ok_or_else(|| format!("{word:?} is not in the text"))?;
            let end = start + word.encode_utf16().count();
            Ok(Fix::new(start, end).expect("words are not empty").with_tone(*tone))
        })
        .collect::<Result<_, String>>()?;
    let units = TEST_TEXT.encode_utf16().count();
    let layout = underlines::layout(&fixes, units, Some(visible), |fix| {
        let pieces = underlines::split_by_lines(
            fix.start,
            fix.end,
            |index| usize::try_from(text_view.accessibilityLineForIndex(index as isize)).ok(),
            |line| {
                let range = text_view.accessibilityRangeForLine(line as isize);
                Some((range.location, range.length))
            },
        );
        pieces
            .into_iter()
            .map(|(start, end)| {
                let answer = text_view.accessibilityFrameForRange(NSRange::new(start, end - start));
                to_ax(answer, screen_height)
            })
            .collect()
    });
    for line in &layout.lines {
        let (word, _, _) = scene.marks[line.fix];
        println!(
            "{}: {word:?} line at x {:.1}, y {:.1}, width {:.1} (in the window: {:?})",
            scene.name,
            line.rect.x - visible.x,
            line.rect.y - visible.y,
            line.rect.width,
            underlines::in_window(visible, line.rect)
        );
    }
    let lines: Vec<overlay::Line> = layout
        .lines
        .iter()
        .map(|line| overlay::Line { rect: underlines::in_window(visible, line.rect), tone: line.tone })
        .collect();
    overlay::show(underlines::to_appkit(visible, screen_height), &lines);
    let overlay_window = overlay::window().ok_or("the overlay window was not created")?;

    // Text view and overlay into one picture, the overlay at its own frame.
    let overlay_view = overlay_window.contentView().ok_or("the overlay has no content")?;
    let top =
        overlay_view.bitmapImageRepForCachingDisplayInRect(overlay_view.bounds()).ok_or("no bitmap for the overlay")?;
    overlay_view.cacheDisplayInRect_toBitmapImageRep(overlay_view.bounds(), &top);
    let overlay_frame = overlay_window.frame();
    let destination = NSRect::new(
        NSPoint::new(
            overlay_frame.origin.x - scroll_on_screen.origin.x,
            overlay_frame.origin.y - scroll_on_screen.origin.y,
        ),
        overlay_frame.size,
    );
    let base = text_view.bitmapImageRepForCachingDisplayInRect(bounds).ok_or("no bitmap for the text")?;
    let context = NSGraphicsContext::graphicsContextWithBitmapImageRep(&base).ok_or("no drawing context")?;
    let previous = NSGraphicsContext::currentContext();
    NSGraphicsContext::setCurrentContext(Some(&context));
    text_view.displayRectIgnoringOpacity_inContext(bounds, &context);
    // SAFETY: plain rectangles and no hints; source-over keeps the text
    // under the overlay's transparent pixels.
    unsafe {
        top.drawInRect_fromRect_operation_fraction_respectFlipped_hints(
            destination,
            NSRect::new(NSPoint::new(0.0, 0.0), overlay_frame.size),
            NSCompositingOperation::SourceOver,
            1.0,
            false,
            None,
        )
    };
    context.flushGraphics();
    NSGraphicsContext::setCurrentContext(previous.as_deref());

    let properties: Retained<NSDictionary<NSBitmapImageRepPropertyKey, AnyObject>> = NSDictionary::new();
    // SAFETY: the empty dictionary has the key and value types the PNG
    // representation expects.
    let png = unsafe { base.representationUsingType_properties(NSBitmapImageFileType::PNG, &properties) }
        .ok_or("PNG encoding failed")?;
    let path = dir.join(format!("{}.png", scene.name));
    std::fs::write(&path, png.to_vec()).map_err(|error| format!("cannot write {}: {error}", path.display()))?;
    window.close();
    Ok(path)
}

/// An AppKit screen rectangle as Accessibility reports it.
fn to_ax(rect: NSRect, screen_height: f64) -> Rect {
    Rect {
        x: rect.origin.x,
        y: screen_height - (rect.origin.y + rect.size.height),
        width: rect.size.width,
        height: rect.size.height,
    }
}

/// UTF-16 offset of the `nth` occurrence of `word` (0 is the first).
fn nth_utf16(text: &str, word: &str, nth: usize) -> Option<usize> {
    let (byte, _) = text.match_indices(word).nth(nth)?;
    Some(text[..byte].encode_utf16().count())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_reference_marks_are_found_in_the_test_sentence() {
        assert_eq!(nth_utf16(TEST_TEXT, "go", 0), Some(4));
        assert_eq!(nth_utf16(TEST_TEXT, "buyed a", 0), Some(29));
        let period = nth_utf16(TEST_TEXT, ".", 1).unwrap();
        assert_eq!(&TEST_TEXT[period - 9..=period], "situation.");
        let of = nth_utf16(TEST_TEXT, "of", 0).unwrap();
        assert_eq!(&TEST_TEXT[of - 7..of + 2], "should of");
    }

    #[test]
    fn accessibility_and_appkit_rectangles_convert_both_ways() {
        let appkit = NSRect::new(NSPoint::new(40.0, 1001.0), NSSize::new(30.0, 16.0));
        let ax = to_ax(appkit, 1117.0);
        assert_eq!(ax, Rect { x: 40.0, y: 100.0, width: 30.0, height: 16.0 });
        assert_eq!(underlines::to_appkit(ax, 1117.0), Rect { x: 40.0, y: 1001.0, width: 30.0, height: 16.0 });
    }
}
