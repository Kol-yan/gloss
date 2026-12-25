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

/// The text after Accept fixes the first sentence; the rest is unchanged.
const AFTER_ACCEPT_TEXT: &str = "She went to work yesterday and bought an apple. I want to explain you the situation. \
Their is many reasons why we should of left earlier.";

/// Far outside every display, so nothing flashes on screen.
const OFF_SCREEN_X: f64 = -20_000.0;

struct Scene {
    name: &'static str,
    width: f64,
    height: f64,
    marks: Vec<(&'static str, usize, Tone)>,
    /// The sentence under the pointer: it gets the pink highlight, as when
    /// the card is open for one of its words. None draws only the lines.
    hover: Option<usize>,
    /// Runs the real Accept write (`write_back::write` against this very
    /// text view) before rendering, so the shot shows what Accept did.
    accept: bool,
    /// Undoes the Accept write through the view's undo manager before
    /// rendering, so the shot shows what a TextEdit undo leaves behind.
    undo: bool,
    /// Word (nth occurrence) drawn in bold Helvetica 12; None draws all plain.
    bold: Option<(&'static str, usize)>,
}

/// The marks of the reference picture: "go", "buyed a", "you", the period
/// after "situation", "Their is", "of".
fn reference_marks() -> Vec<(&'static str, usize, Tone)> {
    vec![
        ("go", 0, Tone::Error),
        ("buyed a", 0, Tone::Error),
        ("you", 0, Tone::Error),
        (".", 1, Tone::Error),
        ("Their is", 0, Tone::Error),
        ("of", 0, Tone::Error),
    ]
}

/// The marks left after Accept fixes the first sentence: "go" and "buyed a"
/// are gone; offsets are resolved against AFTER_ACCEPT_TEXT at render time.
fn after_accept_marks() -> Vec<(&'static str, usize, Tone)> {
    vec![("you", 0, Tone::Error), (".", 1, Tone::Error), ("Their is", 0, Tone::Error), ("of", 0, Tone::Error)]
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
            marks: reference_marks(),
            hover: None,
            accept: false,
            undo: false,
            bold: None,
        },
        // A narrow window: a style mark that wraps gets one line per row.
        Scene {
            name: "overlay-harness-wrapped",
            width: 300.0,
            height: 120.0,
            marks: vec![("go", 0, Tone::Error), ("apple. I want to explain", 0, Tone::Style), ("of", 0, Tone::Error)],
            hover: None,
            accept: false,
            undo: false,
            bold: None,
        },
        // Document windows for the card, compact window and badge pictures:
        // a wide one and a phone-width one, with and without the pointer
        // over "go" (first sentence highlighted).
        Scene {
            name: "document-wide",
            width: 900.0,
            height: 420.0,
            marks: reference_marks(),
            hover: None,
            accept: false,
            undo: false,
            bold: None,
        },
        Scene {
            name: "document-wide-hover-go",
            width: 900.0,
            height: 420.0,
            marks: reference_marks(),
            hover: Some(0),
            accept: false,
            undo: false,
            bold: None,
        },
        Scene {
            name: "document-narrow",
            width: 390.0,
            height: 560.0,
            marks: reference_marks(),
            hover: None,
            accept: false,
            undo: false,
            bold: None,
        },
        Scene {
            name: "document-narrow-hover-go",
            width: 390.0,
            height: 560.0,
            marks: reference_marks(),
            hover: Some(0),
            accept: false,
            undo: false,
            bold: None,
        },
        // Accept write-back proofs: before, after, and after undo, each wide
        // and phone-narrow. "many" stays bold in all three states.
        Scene {
            name: "A-before-accept-wide",
            width: 900.0,
            height: 420.0,
            marks: reference_marks(),
            hover: None,
            accept: false,
            undo: false,
            bold: Some(("many", 0)),
        },
        Scene {
            name: "A-after-accept-wide",
            width: 900.0,
            height: 420.0,
            marks: after_accept_marks(),
            hover: None,
            accept: true,
            undo: false,
            bold: Some(("many", 0)),
        },
        Scene {
            name: "A-after-undo-wide",
            width: 900.0,
            height: 420.0,
            marks: reference_marks(),
            hover: None,
            accept: true,
            undo: true,
            bold: Some(("many", 0)),
        },
        Scene {
            name: "A-before-accept-narrow",
            width: 390.0,
            height: 560.0,
            marks: reference_marks(),
            hover: None,
            accept: false,
            undo: false,
            bold: Some(("many", 0)),
        },
        Scene {
            name: "A-after-accept-narrow",
            width: 390.0,
            height: 560.0,
            marks: after_accept_marks(),
            hover: None,
            accept: true,
            undo: false,
            bold: Some(("many", 0)),
        },
        Scene {
            name: "A-after-undo-narrow",
            width: 390.0,
            height: 560.0,
            marks: reference_marks(),
            hover: None,
            accept: true,
            undo: true,
            bold: Some(("many", 0)),
        },
    ];
    let mut written = Vec::new();
    for scene in &scenes {
        written.push(render(mtm, scene, dir)?);
    }
    overlay::hide_with_reason("harness-done");
    Ok(written)
}

/// The test view behind a [`write_back::FieldAccess`]: every step of the
/// real Accept write goes through the view and is read back from it.
struct TextViewField<'a> {
    view: &'a NSTextView,
}

impl super::write_back::FieldAccess for TextViewField<'_> {
    fn read(&mut self) -> Option<String> {
        Some(self.view.string().to_string())
    }

    fn selection(&mut self) -> Option<(usize, usize)> {
        let range = self.view.selectedRange();
        Some((range.location, range.length))
    }

    fn select(&mut self, start: usize, length: usize) -> bool {
        self.view.setSelectedRange(NSRange::new(start, length));
        true
    }

    fn replace_selection(&mut self, text: &str) -> bool {
        let range = self.view.selectedRange();
        self.view.replaceCharactersInRange_withString(range, &NSString::from_str(text));
        true
    }

    fn uniform_format(&mut self, _start: usize, _end: usize) -> Option<bool> {
        None
    }

    fn paste(&mut self, _text: &str) -> bool {
        false
    }

    fn settle(&mut self) {}
}

/// Runs the real Accept write of the first sentence in `view`: "go" becomes
/// "went" and "buyed a" becomes "bought an" through one merged span, so the
/// neighbouring bold word keeps its formatting and one undo reverts it.
fn accept_first_sentence(view: &NSTextView) -> Result<(), String> {
    let request = super::write_back::Request {
        checked: TEST_TEXT.to_owned(),
        sentence: (0, 43),
        fixes: vec![
            super::write_back::Fix { start: 4, end: 6, replacement: "went".into() },
            super::write_back::Fix { start: 29, end: 36, replacement: "bought an".into() },
        ],
    };
    let mut field = TextViewField { view };
    match super::write_back::write(&mut field, &request) {
        super::write_back::Outcome::Written { text, .. } => {
            if text != AFTER_ACCEPT_TEXT {
                return Err(format!("Accept wrote {text:?} instead of the corrected sentence"));
            }
            Ok(())
        }
        super::write_back::Outcome::Refused(refusal) => Err(format!("Accept was refused ({refusal:?})")),
    }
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
    text_view.setAllowsUndo(true);
    text_view.setString(&NSString::from_str(TEST_TEXT));
    let font = NSFont::fontWithName_size(&NSString::from_str("Helvetica"), 12.0);
    text_view.setFont(font.as_deref());
    // Bold one word (NSText range font; same NSFont attribute the storage
    // would carry, without needing the NSTextStorage binding feature).
    if let Some((word, nth)) = scene.bold {
        let start = nth_utf16(TEST_TEXT, word, nth).ok_or_else(|| format!("{word:?} is not in the text"))?;
        let bold = NSFont::fontWithName_size(&NSString::from_str("Helvetica-Bold"), 12.0)
            .ok_or("Helvetica-Bold 12 is not available")?;
        text_view.setFont_range(&bold, NSRange::new(start, word.encode_utf16().count()));
    }
    // Accept and undo really happen in this view: the same platform-free
    // write the card and the compact window run, then the view's own undo,
    // like the undo in TextEdit. The shots below show the view itself.
    if scene.accept {
        accept_first_sentence(&text_view)?;
    }
    if scene.undo {
        // A programmatic view has no window undo manager to ask, so the
        // undo runs back through the same verified write: the corrected
        // sentence becomes the original one again in exactly one span.
        if let Some(manager) = text_view.undoManager() {
            manager.undo();
            println!("{}: undone through the view's undo manager", scene.name);
        } else {
            let back = super::write_back::Request {
                checked: AFTER_ACCEPT_TEXT.to_owned(),
                sentence: (0, 46),
                fixes: vec![super::write_back::Fix {
                    start: 4,
                    end: 40,
                    replacement: "go to work yesterday and buyed a".into(),
                }],
            };
            let mut field = TextViewField { view: &text_view };
            match super::write_back::write(&mut field, &back) {
                super::write_back::Outcome::Written { .. } => {
                    println!("{}: undone through the same write path (no view undo manager)", scene.name);
                }
                super::write_back::Outcome::Refused(refusal) => {
                    return Err(format!("undo was refused ({refusal:?})"));
                }
            }
        }
        let back = text_view.string().to_string();
        if back != TEST_TEXT {
            return Err(format!("undo left {back:?} instead of the test text"));
        }
    }
    let text = text_view.string().to_string();
    let text = text.as_str();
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
            let start = nth_utf16(text, word, *nth).ok_or_else(|| format!("{word:?} is not in the text"))?;
            let end = start + word.encode_utf16().count();
            Ok(Fix::new(start, end).expect("words are not empty").with_tone(*tone))
        })
        .collect::<Result<_, String>>()?;
    let units = text.encode_utf16().count();
    // Sentence bounds (UTF-16 offsets) of the acceptance text: a sentence
    // ends at a period followed by a space or by the end of the text.
    let sentence_bounds = sentence_bounds(text);
    let sentence_of = |offset: usize| sentence_bounds.iter().position(|&(start, end)| offset >= start && offset < end);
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
    // A pink highlight for the sentence under the pointer only, and a JSON
    // sidecar with the word and sentence rectangles (window coordinates) so
    // the report scenes can place the real card, compact window and list.
    // Sentence frames come from the same Accessibility answers as the lines,
    // so the highlight covers the whole sentence, not just the underlines.
    let mut sentence_rects: Vec<Option<Rect>> = vec![None; sentence_bounds.len()];
    for (index, &(start, end)) in sentence_bounds.iter().enumerate() {
        let pieces = underlines::split_by_lines(
            start,
            end,
            |offset| usize::try_from(text_view.accessibilityLineForIndex(offset as isize)).ok(),
            |line| {
                let range = text_view.accessibilityRangeForLine(line as isize);
                Some((range.location, range.length))
            },
        );
        for (start, end) in pieces {
            if end <= start {
                continue;
            }
            let answer = text_view.accessibilityFrameForRange(NSRange::new(start, end - start));
            let rect = underlines::in_window(visible, to_ax(answer, screen_height));
            sentence_rects[index] = Some(match sentence_rects[index] {
                Some(current) => union_rect(current, rect),
                None => rect,
            });
        }
    }
    let highlights: Vec<overlay::Highlight> = scene
        .hover
        .and_then(|index| sentence_rects.get(index).copied().flatten())
        .map(|rect| overlay::Highlight { rect, tone: Tone::Error })
        .into_iter()
        .collect();
    overlay::show_with_highlights(underlines::to_appkit(visible, screen_height), &highlights, &lines);
    write_scene_json(
        dir,
        scene.name,
        visible,
        &destination_origin(scroll_on_screen, underlines::to_appkit(visible, screen_height)),
        (bounds.size.width, bounds.size.height),
        &fixes,
        &layout,
        visible,
        &sentence_rects,
        &sentence_of,
        scene.marks.iter().map(|(word, _, _)| *word).collect(),
    )?;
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

/// UTF-16 sentence bounds of the test text for the scene sidecar.
fn sentence_bounds(text: &str) -> Vec<(usize, usize)> {
    let mut bounds = Vec::new();
    let mut start = 0usize;
    for (byte, _) in text.match_indices(". ") {
        let end = text[..byte + 1].encode_utf16().count();
        bounds.push((start, end));
        start = text[..byte + 2].encode_utf16().count();
    }
    bounds.push((start, text.encode_utf16().count()));
    bounds
}

fn union_rect(first: Rect, second: Rect) -> Rect {
    let x = first.x.min(second.x);
    let y = first.y.min(second.y);
    Rect {
        x,
        y,
        width: (first.x + first.width).max(second.x + second.width) - x,
        height: (first.y + first.height).max(second.y + second.height) - y,
    }
}

/// Where the overlay bitmap lands in the base picture (AppKit points,
/// y-up, relative to the scroll view): the same `destination.origin` the
/// compositor below uses.
fn destination_origin(scroll_on_screen: NSRect, overlay_frame: Rect) -> (f64, f64) {
    (overlay_frame.x - scroll_on_screen.origin.x, overlay_frame.y - scroll_on_screen.origin.y)
}

#[allow(clippy::too_many_arguments)]
fn write_scene_json(
    dir: &Path,
    name: &str,
    visible: Rect,
    dest: &(f64, f64),
    base: (f64, f64),
    fixes: &[Fix],
    layout: &underlines::Layout,
    window: Rect,
    sentence_rects: &[Option<Rect>],
    sentence_of: &dyn Fn(usize) -> Option<usize>,
    words: Vec<&str>,
) -> Result<(), String> {
    let mut word_rects: Vec<Option<Rect>> = vec![None; fixes.len()];
    for line in &layout.lines {
        let rect = underlines::in_window(window, line.rect);
        word_rects[line.fix] = Some(match word_rects[line.fix] {
            Some(current) => union_rect(current, rect),
            None => rect,
        });
    }
    let rect_json = |rect: Rect| serde_json::json!({ "x": rect.x, "y": rect.y, "w": rect.width, "h": rect.height });
    let words_json: Vec<serde_json::Value> = fixes
        .iter()
        .enumerate()
        .map(|(index, fix)| {
            let sentence = sentence_of(fix.start).unwrap_or(usize::MAX);
            serde_json::json!({
                "text": words.get(index).copied().unwrap_or("?"),
                "sentence": sentence,
                "rect": word_rects[index].map(rect_json).unwrap_or(serde_json::Value::Null),
            })
        })
        .collect();
    let sentences_json: Vec<serde_json::Value> = sentence_rects
        .iter()
        .enumerate()
        .filter_map(|(index, rect)| rect.map(|rect| serde_json::json!({ "index": index, "rect": rect_json(rect) })))
        .collect();
    let scene = serde_json::json!({
        "visible": rect_json(visible),
        "dest": { "x": dest.0, "y": dest.1 },
        "base": { "w": base.0, "h": base.1 },
        "words": words_json,
        "sentences": sentences_json,
    });
    let path = dir.join(format!("{name}.json"));
    std::fs::write(&path, serde_json::to_string_pretty(&scene).map_err(|error| error.to_string())?)
        .map_err(|error| format!("cannot write {}: {error}", path.display()))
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
