//! Metadata-only ownership guard for writing assistance.
//!
//! The gloss browser extension owns the fields it checks. It marks every
//! eligible field with one exact DOM class token, which Chromium exposes to
//! Accessibility as `AXDOMClassList` (an array of class strings; Apple SDK
//! `AXWebConstants.h` defines the attribute, Chromium splits the DOM class
//! attribute into tokens). While the marker is visible on the focused field
//! or within a small bounded ancestor chain, the Mac app must not read text,
//! run a local check, ask the model or draw a badge.
//!
//! This module keeps the decision pure and free of AppKit so the native
//! adapter, fixture trees and tests exercise the same algorithm. Every read
//! is metadata only: role and class tokens. No value, selection, text or
//! sibling is requested.

/// The one class token the extension sets on a field it owns. Compared by
/// exact equality, never by substring or prefix.
pub(crate) const MARKER_CLASS: &str = "gloss-extension-owned";

/// How many nodes the ancestor walk may inspect, starting at the focus.
/// Sixteen covers a browser field's usual wrapper chain without touching a
/// whole accessibility tree.
pub(crate) const MAX_ANCESTRY: usize = 16;

/// How many direct children a focused wrapper may offer as fallback
/// candidates. Each candidate's ancestry is still bounded by
/// [`MAX_ANCESTRY`]; the cap keeps a large native group from turning the
/// metadata precheck into a full tree walk.
pub(crate) const MAX_FALLBACK_CANDIDATES: usize = 32;

/// Result of checking the fallback candidates of a wrapper.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CandidateVerdict {
    /// Every candidate was inspected and none carries the marker.
    Clear,
    /// A candidate or its bounded ancestry carries the marker.
    Owned,
    /// The candidate set is too large or a candidate could not be read, so no
    /// value may be probed beneath it.
    Unverified,
}

impl CandidateVerdict {
    /// Whether the surface belongs to the extension. Only a marker says so: a
    /// long list in an app like Finder is `Unverified`, which still stops the
    /// read of its items but is nobody's field.
    pub(crate) fn owns_surface(self) -> bool {
        self == Self::Owned
    }

    /// Whether the focus must not be read.
    pub(crate) fn stops_read(self) -> bool {
        self != Self::Clear
    }
}

/// Check a bounded candidate set before any value probe. A set larger than
/// [`MAX_FALLBACK_CANDIDATES`] is `Unverified` without inspecting a single
/// candidate, so a marker beyond the budget can never let a value be read.
/// `owned` returns `None` for a candidate whose metadata could not be read.
pub(crate) fn candidates_verdict(count: usize, mut owned: impl FnMut(usize) -> Option<bool>) -> CandidateVerdict {
    if count > MAX_FALLBACK_CANDIDATES {
        return CandidateVerdict::Unverified;
    }
    for index in 0..count {
        match owned(index) {
            Some(true) => return CandidateVerdict::Owned,
            None => return CandidateVerdict::Unverified,
            Some(false) => {}
        }
    }
    CandidateVerdict::Clear
}

/// Metadata read for one accessibility node: its role and DOM class tokens.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct SurfaceMeta {
    pub role: String,
    pub classes: Vec<String>,
}

/// Whether the class list carries the exact ownership marker. `AXDOMClassList`
/// is already split into tokens; a token that merely contains the marker is a
/// different class and does not count.
pub(crate) fn has_marker(classes: &[String]) -> bool {
    classes.iter().any(|class| class == MARKER_CLASS)
}

/// Whether the walk stops after inspecting this node. The marker is checked
/// on the node itself first; the walk never crosses a document, window or
/// application boundary.
fn stops_ancestry(role: &str) -> bool {
    matches!(role, "AXWebArea" | "AXDocument" | "AXWindow" | "AXApplication")
}

/// Walks from `root` through parent metadata only. Returns true when the
/// exact marker appears at the root or within [`MAX_ANCESTRY`] nodes. The
/// walk never asks for children, siblings or values.
pub(crate) fn ancestry_owned<T>(
    root: T,
    parent: &mut impl FnMut(&T) -> Option<T>,
    meta: &mut impl FnMut(&T) -> SurfaceMeta,
) -> bool {
    let mut node = root;
    for _ in 0..MAX_ANCESTRY {
        let current = meta(&node);
        if has_marker(&current.classes) {
            return true;
        }
        if stops_ancestry(&current.role) {
            return false;
        }
        let Some(next) = parent(&node) else {
            return false;
        };
        node = next;
    }
    false
}

/// The native decision: a focus element or its selected fallback is owned
/// when either metadata chain carries the marker. Checking both covers a
/// focused wrapper whose actual field was selected through the fallback.
#[cfg(test)]
pub(crate) fn ownership_blocks<T>(
    focus: T,
    fallback: Option<T>,
    parent: &mut impl FnMut(&T) -> Option<T>,
    meta: &mut impl FnMut(&T) -> SurfaceMeta,
) -> bool {
    if ancestry_owned(focus, parent, meta) {
        return true;
    }
    fallback.is_some_and(|fallback| ancestry_owned(fallback, parent, meta))
}

/// Applies the privacy decision before reading ownership metadata. An owned
/// browser is left to the extension.
pub(crate) fn writing_allowed(privacy_denied: impl FnOnce() -> bool, extension_owned: impl FnOnce() -> bool) -> bool {
    if privacy_denied() {
        return false;
    }
    !extension_owned()
}

/// Logs a denial reason once per change, so a draw guard asked many times per
/// second prints one line for one denial. `None` (allowed) re-arms it.
#[derive(Debug, Default)]
pub(crate) struct ReasonLog {
    last: Option<&'static str>,
}

impl ReasonLog {
    pub(crate) const fn new() -> Self {
        Self { last: None }
    }

    /// The reason to log now, or `None` when it repeats the last one or the
    /// surface is allowed.
    pub(crate) fn changed(&mut self, reason: Option<&'static str>) -> Option<&'static str> {
        if self.last == reason {
            return None;
        }
        self.last = reason;
        reason
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn meta(role: &str, classes: &[&str]) -> SurfaceMeta {
        SurfaceMeta { role: role.to_owned(), classes: classes.iter().map(|class| (*class).to_owned()).collect() }
    }

    fn owned_path(path: &[SurfaceMeta]) -> bool {
        let mut parent = |index: &usize| (*index + 1 < path.len()).then_some(*index + 1);
        let mut metadata = |index: &usize| path[*index].clone();
        ancestry_owned(0usize, &mut parent, &mut metadata)
    }

    fn fixture(name: &str) -> (Vec<SurfaceMeta>, Option<Vec<SurfaceMeta>>) {
        let text = match name {
            "chrome_marked" => include_str!("../../tests/fixtures/accessibility/chrome_ownership_marked.json"),
            "chrome_unmarked" => include_str!("../../tests/fixtures/accessibility/chrome_ownership_unmarked.json"),
            "dia_marked" => include_str!("../../tests/fixtures/accessibility/dia_ownership_marked.json"),
            "dia_unmarked" => include_str!("../../tests/fixtures/accessibility/dia_ownership_unmarked.json"),
            "nested_ancestor" => include_str!("../../tests/fixtures/accessibility/ownership_nested_ancestor.json"),
            "fallback_wrapper" => include_str!("../../tests/fixtures/accessibility/ownership_fallback_wrapper.json"),
            "secure_marked" => include_str!("../../tests/fixtures/accessibility/ownership_secure_marked.json"),
            "secure_unmarked" => include_str!("../../tests/fixtures/accessibility/ownership_secure_unmarked.json"),
            "native_unmarked" => include_str!("../../tests/fixtures/accessibility/ownership_native_unmarked.json"),
            "focused_window_only" => {
                include_str!("../../tests/fixtures/accessibility/ownership_focused_window_only.json")
            }
            _ => panic!("unknown ownership fixture"),
        };
        let value: serde_json::Value = serde_json::from_str(text).expect("fixture parses");
        let parse = |nodes: &serde_json::Value| -> Vec<SurfaceMeta> {
            nodes
                .as_array()
                .expect("path array")
                .iter()
                .map(|node| SurfaceMeta {
                    role: node.get("role").and_then(|role| role.as_str()).unwrap_or_default().to_owned(),
                    classes: node
                        .get("classes")
                        .and_then(|classes| classes.as_array())
                        .map(|classes| classes.iter().filter_map(|class| class.as_str().map(str::to_owned)).collect())
                        .unwrap_or_default(),
                })
                .collect()
        };
        let focus = parse(value.get("focus").expect("focus path"));
        let fallback = value.get("fallback").map(parse);
        (focus, fallback)
    }

    fn fixture_owned(name: &str) -> bool {
        let (focus, fallback) = fixture(name);
        owned_path(&focus) || fallback.as_deref().is_some_and(owned_path)
    }

    #[test]
    fn exact_class_token_matches_only_the_marker() {
        assert!(has_marker(&["gloss-extension-owned".to_owned()]));
        assert!(has_marker(&["other".to_owned(), "gloss-extension-owned".to_owned()]));
        assert!(!has_marker(&["gloss-extension-owned-other".to_owned()]));
        assert!(!has_marker(&["not-gloss-extension-owned".to_owned()]));
        assert!(!has_marker(&["GLOSS-EXTENSION-OWNED".to_owned()]));
        assert!(!has_marker(&[]));
    }

    #[test]
    fn marked_browser_fields_are_owned_and_unmarked_pairs_are_not() {
        assert!(fixture_owned("chrome_marked"), "Chrome field marker owns the surface");
        assert!(!fixture_owned("chrome_unmarked"), "the same Chrome tree without the marker stays available");
        assert!(fixture_owned("dia_marked"), "Dia contenteditable marker owns the surface");
        assert!(!fixture_owned("dia_unmarked"), "the same Dia tree without the marker stays available");
    }

    #[test]
    fn a_marker_on_a_nested_ancestor_is_found() {
        assert!(fixture_owned("nested_ancestor"));
    }

    #[test]
    fn a_marker_on_the_selected_fallback_element_is_found() {
        assert!(fixture_owned("fallback_wrapper"));
        // The focused wrapper alone has no marker, so the fallback is what
        // makes the decision.
        let (focus, fallback) = fixture("fallback_wrapper");
        assert!(!owned_path(&focus), "the focused wrapper is unmarked");
        assert!(fallback.as_deref().is_some_and(owned_path), "the selected fallback carries the marker");
    }

    #[test]
    fn secure_marked_and_unmarked_fixtures_classify_by_marker_only() {
        assert!(fixture_owned("secure_marked"));
        assert!(!fixture_owned("secure_unmarked"));
    }

    #[test]
    fn a_marked_focused_window_root_is_owned() {
        assert!(fixture_owned("focused_window_only"), "a window-only root marker owns the surface");
    }

    #[test]
    fn native_fields_without_a_marker_stay_available() {
        assert!(!fixture_owned("native_unmarked"));
    }

    #[test]
    fn the_walk_stops_at_document_window_and_application_roles() {
        for role in ["AXWebArea", "AXDocument", "AXWindow", "AXApplication"] {
            let path = [meta("AXGroup", &[]), meta(role, &[]), meta("AXGroup", &[MARKER_CLASS])];
            assert!(!owned_path(&path), "the marker above {role} is never inspected");
        }
        // A marker on the boundary node itself still counts.
        let path = [meta("AXGroup", &[]), meta("AXWindow", &[MARKER_CLASS])];
        assert!(owned_path(&path));
    }

    #[test]
    fn the_ancestor_walk_is_bounded() {
        let mut path: Vec<SurfaceMeta> = (0..MAX_ANCESTRY).map(|_| meta("AXGroup", &[])).collect();
        path.push(meta("AXGroup", &[MARKER_CLASS]));
        assert!(!owned_path(&path), "a marker beyond the bounded chain is not inspected");
        path[MAX_ANCESTRY - 1] = meta("AXGroup", &[MARKER_CLASS]);
        assert!(owned_path(&path), "the last inspected node still counts");
    }

    #[test]
    fn privacy_runs_before_ownership() {
        let mut ownership_calls = 0;
        assert!(!writing_allowed(
            || true,
            || {
                ownership_calls += 1;
                true
            },
        ));
        assert_eq!(ownership_calls, 0, "a privacy denial stops the guard before the ownership walk");

        assert!(writing_allowed(|| false, || false), "an unmarked surface allows writing");
        assert!(!writing_allowed(|| false, || true), "the marker blocks writing");
    }

    #[test]
    fn a_candidate_set_over_budget_denies_before_a_late_marker_is_seen() {
        let mut visited = 0usize;
        let verdict = candidates_verdict(MAX_FALLBACK_CANDIDATES + 1, |index| {
            visited += 1;
            Some(index == MAX_FALLBACK_CANDIDATES)
        });
        assert_eq!(verdict, CandidateVerdict::Unverified, "an unverified set denies");
        assert_eq!(visited, 0, "no candidate is inspected, so no value probe can follow");
    }

    /// Finder's file list has more items than the budget and no extension.
    #[test]
    fn a_long_native_list_is_not_read_and_not_called_the_extensions() {
        let list = candidates_verdict(400, |_| Some(false));
        assert!(list.stops_read());
        assert!(!list.owns_surface());
        let marked = candidates_verdict(3, |index| Some(index == 2));
        assert!(marked.stops_read() && marked.owns_surface());
        let plain = candidates_verdict(3, |_| Some(false));
        assert!(!plain.stops_read() && !plain.owns_surface());
    }

    #[test]
    fn a_candidate_set_at_budget_finds_the_last_marker() {
        let mut visited = 0usize;
        let verdict = candidates_verdict(MAX_FALLBACK_CANDIDATES, |index| {
            visited += 1;
            Some(index == MAX_FALLBACK_CANDIDATES - 1)
        });
        assert_eq!(verdict, CandidateVerdict::Owned, "the last inspected candidate counts");
        assert_eq!(visited, MAX_FALLBACK_CANDIDATES);
    }

    #[test]
    fn an_unreadable_candidate_denies() {
        let verdict = candidates_verdict(2, |index| if index == 1 { None } else { Some(false) });
        assert_eq!(verdict, CandidateVerdict::Unverified);
    }

    #[test]
    fn ownership_blocks_checks_the_focus_and_then_the_fallback() {
        let nodes = [
            meta("AXGroup", &[]),
            meta("AXWebArea", &[]),
            meta("AXTextField", &[MARKER_CLASS]),
            meta("AXGroup", &[]),
            meta("AXWebArea", &[]),
        ];
        let mut parent = |index: &usize| match *index {
            0 => Some(1),
            1 => None,
            2 => Some(3),
            3 => Some(4),
            _ => None,
        };
        let mut metadata = |index: &usize| nodes[*index].clone();
        assert!(ownership_blocks(0usize, Some(2usize), &mut parent, &mut metadata));
        let mut metadata = |index: &usize| nodes[*index].clone();
        assert!(!ownership_blocks(0usize, None, &mut parent, &mut metadata));
    }

    #[test]
    fn the_reason_log_prints_a_denial_once_until_the_surface_is_allowed() {
        let mut log = ReasonLog::default();
        assert_eq!(log.changed(None), None);
        assert_eq!(log.changed(Some("secure-focus")), Some("secure-focus"));
        assert_eq!(log.changed(Some("secure-focus")), None);
        assert_eq!(log.changed(Some("extension-owned")), Some("extension-owned"));
        assert_eq!(log.changed(None), None);
        assert_eq!(log.changed(Some("extension-owned")), Some("extension-owned"));
    }
}
