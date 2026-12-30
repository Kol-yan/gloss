//! The gray text of an empty field ("Send a message") is not the person's.
//!
//! A native field keeps it apart from its value. A rich text field of a web
//! app does not: Chromium builds the value of a contenteditable from every
//! text node below it, and the hint an editor draws there (`::before`, or an
//! element of its own) is one of them. Two signs tell it apart, and neither
//! asks which app it is:
//!
//! - all the text of the field sits in an element the editor marks as its
//!   placeholder (`AXDOMClassList`). Editors drop the mark with the first
//!   letter, so the same words typed by the person are checked;
//! - the text equals `AXPlaceholderValue` while the caret has not left the
//!   start, and nobody was seen typing it.

/// A hint is a short line. A longer text is never looked at.
pub(crate) const MAX_HINT: usize = 300;
/// How many elements below the field are looked at. An empty editor has a
/// handful; with more there is something in the field.
pub(crate) const MAX_NODES: usize = 24;

/// Classes that say "this field is empty" on the field itself or below it.
const EMPTY_MARKS: [&str; 2] = ["is-editor-empty", "ql-blank"];

/// Whether a class names the hint itself: `placeholder`, `cm-placeholder`,
/// `before:composer-placeholder`, `placeholder-FZzMrd`. Not one that only
/// styles or mentions it: `placeholder:text-gray-500`, `no-placeholder`.
fn names_hint(class: &str) -> bool {
    let class = class.to_ascii_lowercase();
    let Some(at) = class.rfind("placeholder") else { return false };
    let (before, after) = (&class[..at], &class[at + "placeholder".len()..]);
    let whole_word = before.is_empty() || before.ends_with(['-', '_', ':']);
    let word_before = before.trim_end_matches(['-', '_']).rsplit(['-', '_', ':']).next().unwrap_or_default();
    let denied = matches!(word_before, "no" | "not" | "without" | "hide" | "hidden");
    // Build tools add one part of letters and digits to a class name.
    let suffix = after.trim_start_matches(['-', '_']);
    let built = after.is_empty()
        || (after.len() > suffix.len()
            && (5..=8).contains(&suffix.len())
            && suffix.chars().all(|c| c.is_ascii_alphanumeric()));
    whole_word && !denied && built
}

fn marks_empty(classes: &[String]) -> bool {
    classes.iter().any(|class| EMPTY_MARKS.contains(&class.as_str()))
}

/// One element of the field.
pub(crate) struct Node<T> {
    pub classes: Vec<String>,
    pub children: Vec<T>,
    /// The text of an element without children.
    pub text: Option<String>,
}

fn blank(text: &str) -> bool {
    text.chars().all(|c| c.is_whitespace() || matches!(c, '\u{200B}' | '\u{FEFF}'))
}

/// Whether every text in the field sits under a placeholder mark. Stops at the
/// first text outside one, so a field with real text costs a few reads.
pub(crate) fn only_marked_text<T>(root: Node<T>, mut look: impl FnMut(&T) -> Node<T>) -> bool {
    let empty = marks_empty(&root.classes);
    let mut open: Vec<(T, bool)> = root.children.into_iter().rev().map(|child| (child, empty)).collect();
    let mut looked = 0;
    let mut hint = false;
    while let Some((next, inside)) = open.pop() {
        looked += 1;
        if looked > MAX_NODES {
            return false;
        }
        let node = look(&next);
        let inside = inside || marks_empty(&node.classes) || node.classes.iter().any(|class| names_hint(class));
        if node.children.is_empty() {
            if node.text.is_some_and(|text| !blank(&text)) {
                if !inside {
                    return false;
                }
                hint = true;
            }
        } else {
            open.extend(node.children.into_iter().rev().map(|child| (child, inside)));
        }
    }
    hint
}

/// Whether the value is the field's own hint although the app reports it as
/// text. `typed` is what the person was last seen to have in this field.
pub(crate) fn repeats_hint(
    value: &str,
    hint: Option<&str>,
    selection: Option<(usize, usize)>,
    typed: Option<&str>,
) -> bool {
    let value = value.trim();
    hint.is_some_and(|hint| hint.trim() == value)
        && selection.is_none_or(|range| range == (0, 0))
        && typed.is_none_or(|typed| typed.trim() != value)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Clone)]
    struct Element {
        classes: &'static str,
        children: Vec<Element>,
        text: Option<&'static str>,
    }

    fn element(classes: &'static str, children: Vec<Element>) -> Element {
        Element { classes, children, text: None }
    }

    fn text(text: &'static str) -> Element {
        Element { classes: "", children: vec![], text: Some(text) }
    }

    fn node(element: &Element) -> Node<Element> {
        Node {
            classes: element.classes.split_whitespace().map(str::to_owned).collect(),
            children: element.children.clone(),
            text: element.text.map(str::to_owned),
        }
    }

    fn is_hint(field: Element) -> bool {
        only_marked_text(node(&field), node)
    }

    #[test]
    fn the_hint_of_a_web_editor_is_not_text() {
        // A paragraph marked while the document is empty (ProseMirror).
        let marked = "placeholder before:composer-placeholder";
        assert!(is_hint(element("ProseMirror", vec![element(marked, vec![text("Send a message")])])));
        assert!(is_hint(element("tiptap", vec![element("is-empty is-editor-empty", vec![text("Write here")])])));
        assert!(is_hint(element("ql-editor ql-blank", vec![element("", vec![text("Message the channel")])])));
        // The hint as an element beside an empty line.
        let line = element("cm-line", vec![element("cm-placeholder", vec![text("Reply")]), text("\u{200B}\n")]);
        assert!(is_hint(element("cm-content", vec![line])));
    }

    #[test]
    fn the_same_words_typed_by_the_person_are_text() {
        assert!(!is_hint(element("ProseMirror", vec![element("", vec![text("Send a message")])])));
        assert!(!is_hint(element("ProseMirror", vec![text("S")])), "the first letter counts at once");
    }

    #[test]
    fn a_hint_beside_real_text_hides_nothing() {
        let field = vec![element("", vec![text("Dear Ana,")]), element("placeholder", vec![text("Add a line")])];
        assert!(!is_hint(element("ProseMirror", field)));
    }

    #[test]
    fn a_class_that_only_styles_the_hint_is_no_mark() {
        for class in [
            "placeholder:text-gray-500",
            "placeholder-gray-500",
            "no-placeholder",
            "with-placeholders",
            "myplaceholder",
        ] {
            assert!(!names_hint(class), "{class}");
        }
        for class in ["placeholder", "prosemirror-placeholder", "Editor_placeholder__a1B2c", "placeholder-FZzMrd"] {
            assert!(names_hint(class), "{class}");
        }
        // On the field itself such a class says nothing about its text.
        assert!(!is_hint(element("placeholder", vec![element("", vec![text("I am here")])])));
    }

    #[test]
    fn a_large_or_textless_field_is_left_as_it_is() {
        let many = (0..MAX_NODES + 1).map(|_| element("placeholder", vec![])).collect();
        assert!(!is_hint(element("", many)));
        assert!(!is_hint(element("", vec![element("placeholder", vec![])])));
    }

    #[test]
    fn a_value_equal_to_the_hint_is_the_hint_until_someone_types_it() {
        let hint = Some("Send a message");
        assert!(repeats_hint("Send a message", hint, Some((0, 0)), None));
        assert!(repeats_hint("Send a message\n", hint, None, Some("Old text")), "the field was emptied");
        assert!(!repeats_hint("Send a message", hint, Some((14, 0)), None), "the caret is after typed words");
        assert!(!repeats_hint("Send a message", hint, Some((0, 14)), None), "a hint cannot be selected");
        assert!(!repeats_hint("Send a message", hint, Some((0, 0)), hint), "typed before, the caret went back");
        assert!(!repeats_hint("Send a letter", hint, Some((0, 0)), None));
        assert!(!repeats_hint("Send a message", None, Some((0, 0)), None));
    }
}
