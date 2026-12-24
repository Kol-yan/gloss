//! Where the field badge may sit.
//!
//! The badge has a few anchor points: beside the corners and the middle of
//! each side of the focused text field, and inside the corners of the window
//! that holds it. While the learner drags the badge, small dots mark these
//! points; on release the badge snaps to the nearest one, or goes back where
//! it was when no point is near. The chosen point is saved per app (and per
//! website, where gloss knows the site) by its name, so the same choice
//! follows every field of that app.
//!
//! Before anyone drags it, the badge keeps off the text: a one-line field
//! keeps its vertically centred place at the right end; a multi-line field
//! uses its bottom-right padding when the text leaves room there, otherwise
//! the point just outside the field's right edge, and only when neither is
//! free of text the inside corner as before.
//!
//! Pure geometry in Accessibility points (origin at the top left of the main
//! screen, y growing down). The badge window is larger than the round badge
//! it draws (`BadgeGeometry`); everything here works on the round badge, the
//! "dot", and converts to the window frame at the end.

use super::underlines::{Rect, intersect};

/// Gap between the field's edge and a badge placed beside it, in points.
pub const FIELD_GAP: f64 = 4.0;
/// Distance between a window corner anchor and the window's edges.
pub const WINDOW_INSET: f64 = 12.0;
/// A release this close to an anchor (centre to centre) snaps to it.
/// About one and a half badge widths: near enough to mean that point,
/// far enough that a quick fling still lands.
pub const SNAP_RADIUS: f64 = 44.0;
/// Two anchors closer than one badge width (centre to centre) would put
/// overlapping badges, so they are shown as one: a one-line field's top,
/// middle and bottom points fall together, and a field flush with its
/// window shares points with the window corners.
pub const MERGE_DISTANCE: f64 = 28.0;
/// A field shorter than this is a one-line field (about two default macOS
/// text lines), the same rule as `place::TWO_LINE_HEIGHT`.
pub const TWO_LINE_HEIGHT: f64 = super::place::TWO_LINE_HEIGHT;
/// Most saved places kept; when the list is full, the first key in sorted
/// order makes room for a new one.
pub const MAX_SAVED_PLACES: usize = 200;

/// The badge window and the round badge drawn in its middle, in points.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BadgeGeometry {
    /// Badge window size (width, height).
    pub window: (f64, f64),
    /// Diameter of the round badge.
    pub dot: f64,
    /// Gap below the round badge in a multi-line field (the inside place).
    pub gap: f64,
}

impl BadgeGeometry {
    /// Offset of the round badge inside its window.
    pub fn dot_offset(&self) -> (f64, f64) {
        ((self.window.0 - self.dot) / 2.0, (self.window.1 - self.dot) / 2.0)
    }

    /// The badge window frame that draws the round badge at `dot`.
    pub fn window_for_dot(&self, dot: Rect) -> Rect {
        let (dx, dy) = self.dot_offset();
        Rect { x: dot.x - dx, y: dot.y - dy, width: self.window.0, height: self.window.1 }
    }

    /// The round badge inside a badge window whose corner is at (`left`, `top`).
    pub fn dot_in_window(&self, left: f64, top: f64) -> Rect {
        let (dx, dy) = self.dot_offset();
        Rect { x: left + dx, y: top + dy, width: self.dot, height: self.dot }
    }
}

/// One anchor point the badge may snap to. The names are stored in the
/// settings file, so they never change once released.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Spot {
    FieldRight,
    FieldLeft,
    FieldTop,
    FieldBottom,
    FieldBottomRight,
    FieldTopRight,
    FieldBottomLeft,
    FieldTopLeft,
    WindowBottomRight,
    WindowTopRight,
    WindowBottomLeft,
    WindowTopLeft,
}

impl Spot {
    /// Every spot in the order anchors are offered. When two spots fall
    /// together, the earlier one stays: the middle of a side before its
    /// corners (a one-line field keeps "right", not a corner), and the
    /// field's points before the window's.
    pub const ALL: [Spot; 12] = [
        Spot::FieldRight,
        Spot::FieldLeft,
        Spot::FieldTop,
        Spot::FieldBottom,
        Spot::FieldBottomRight,
        Spot::FieldTopRight,
        Spot::FieldBottomLeft,
        Spot::FieldTopLeft,
        Spot::WindowBottomRight,
        Spot::WindowTopRight,
        Spot::WindowBottomLeft,
        Spot::WindowTopLeft,
    ];

    /// The stable name saved in the settings file.
    pub fn name(self) -> &'static str {
        match self {
            Spot::FieldRight => "field-right",
            Spot::FieldLeft => "field-left",
            Spot::FieldTop => "field-top",
            Spot::FieldBottom => "field-bottom",
            Spot::FieldBottomRight => "field-bottom-right",
            Spot::FieldTopRight => "field-top-right",
            Spot::FieldBottomLeft => "field-bottom-left",
            Spot::FieldTopLeft => "field-top-left",
            Spot::WindowBottomRight => "window-bottom-right",
            Spot::WindowTopRight => "window-top-right",
            Spot::WindowBottomLeft => "window-bottom-left",
            Spot::WindowTopLeft => "window-top-left",
        }
    }

    /// The spot a saved name stands for; unknown names are ignored.
    pub fn from_name(name: &str) -> Option<Spot> {
        Spot::ALL.into_iter().find(|spot| spot.name() == name.trim())
    }

    fn of_window(self) -> bool {
        matches!(self, Spot::WindowBottomRight | Spot::WindowTopRight | Spot::WindowBottomLeft | Spot::WindowTopLeft)
    }
}

/// What the badge is placed against: the visible part of the field, the
/// window that holds it (when known), the text drawn in the field (when the
/// app reports it) and the screen's work area.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Scene {
    pub field: Rect,
    pub window: Option<Rect>,
    pub text: Option<Rect>,
    pub screen: Rect,
}

/// An anchor point with the round badge it would place.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Anchor {
    pub spot: Spot,
    pub dot: Rect,
}

impl Anchor {
    pub fn center(&self) -> (f64, f64) {
        center(self.dot)
    }
}

fn center(rect: Rect) -> (f64, f64) {
    (rect.x + rect.width / 2.0, rect.y + rect.height / 2.0)
}

fn distance(a: (f64, f64), b: (f64, f64)) -> f64 {
    ((a.0 - b.0).powi(2) + (a.1 - b.1).powi(2)).sqrt()
}

fn finite(rect: Rect) -> bool {
    [rect.x, rect.y, rect.width, rect.height].into_iter().all(f64::is_finite)
}

fn usable(scene: &Scene, dot: f64) -> bool {
    dot.is_finite()
        && dot > 0.0
        && finite(scene.field)
        && finite(scene.screen)
        && scene.window.is_none_or(finite)
        && scene.text.is_none_or(finite)
        && scene.field.width > 0.0
        && scene.field.height > 0.0
        && scene.screen.width >= dot
        && scene.screen.height >= dot
}

/// Where badges may go at all: the screen, narrowed to the field's window
/// when it is known and on that screen.
fn area(scene: &Scene) -> Rect {
    scene.window.and_then(|window| intersect(window, scene.screen)).unwrap_or(scene.screen)
}

/// Moves `dot` the least distance that puts it inside `area`. A dot larger
/// than the area keeps the area's top-left corner.
fn clamp_into(dot: Rect, area: Rect) -> Rect {
    let x = dot.x.min(area.x + area.width - dot.width).max(area.x);
    let y = dot.y.min(area.y + area.height - dot.height).max(area.y);
    Rect { x, y, ..dot }
}

/// The round badge for one spot, or None when the spot needs a window the
/// scene does not have or the inputs are unusable. Field spots sit beside
/// the field with `FIELD_GAP` between; a side's middle spot is centred on
/// that side, a corner spot is beside the field and flush with its top or
/// bottom edge. Window spots sit `WINDOW_INSET` inside the window corner.
/// Every spot is kept inside the window (when known) and the screen.
pub fn spot_dot(scene: &Scene, spot: Spot, dot: f64) -> Option<Rect> {
    if !usable(scene, dot) {
        return None;
    }
    let field = scene.field;
    let (left_x, right_x) = (field.x - FIELD_GAP - dot, field.x + field.width + FIELD_GAP);
    let (top_y, bottom_y) = (field.y - FIELD_GAP - dot, field.y + field.height + FIELD_GAP);
    let middle_x = field.x + (field.width - dot) / 2.0;
    let middle_y = field.y + (field.height - dot) / 2.0;
    let flush_top = field.y;
    let flush_bottom = field.y + field.height - dot;
    let (x, y) = match spot {
        Spot::FieldRight => (right_x, middle_y),
        Spot::FieldLeft => (left_x, middle_y),
        Spot::FieldTop => (middle_x, top_y),
        Spot::FieldBottom => (middle_x, bottom_y),
        Spot::FieldBottomRight => (right_x, flush_bottom),
        Spot::FieldTopRight => (right_x, flush_top),
        Spot::FieldBottomLeft => (left_x, flush_bottom),
        Spot::FieldTopLeft => (left_x, flush_top),
        window_spot => {
            let window = scene.window.and_then(|window| intersect(window, scene.screen))?;
            if window.width < dot + 2.0 * WINDOW_INSET || window.height < dot + 2.0 * WINDOW_INSET {
                return None;
            }
            let left = window.x + WINDOW_INSET;
            let right = window.x + window.width - WINDOW_INSET - dot;
            let top = window.y + WINDOW_INSET;
            let bottom = window.y + window.height - WINDOW_INSET - dot;
            match window_spot {
                Spot::WindowBottomRight => (right, bottom),
                Spot::WindowTopRight => (right, top),
                Spot::WindowBottomLeft => (left, bottom),
                _ => (left, top),
            }
        }
    };
    let placed = Rect { x, y, width: dot, height: dot };
    Some(clamp_into(placed, area(scene)))
}

/// The anchor points of one scene, in `Spot::ALL` order, with points that
/// fall together (within `MERGE_DISTANCE`) shown once.
pub fn anchors(scene: &Scene, dot: f64) -> Vec<Anchor> {
    let mut found: Vec<Anchor> = Vec::new();
    for spot in Spot::ALL {
        if spot.of_window() && scene.window.is_none() {
            continue;
        }
        let Some(placed) = spot_dot(scene, spot, dot) else { continue };
        let candidate = Anchor { spot, dot: placed };
        if found.iter().all(|kept| distance(kept.center(), candidate.center()) > MERGE_DISTANCE) {
            found.push(candidate);
        }
    }
    found
}

/// The anchor a badge released with its centre at `released` snaps to: the
/// nearest one within `radius`, the earlier one on a tie. None means the
/// release was far from every anchor and the badge goes back.
pub fn snap(anchors: &[Anchor], released: (f64, f64), radius: f64) -> Option<Anchor> {
    if !released.0.is_finite() || !released.1.is_finite() {
        return None;
    }
    let mut best: Option<(f64, Anchor)> = None;
    for anchor in anchors {
        let away = distance(anchor.center(), released);
        if away <= radius && best.is_none_or(|(nearest, _)| away < nearest) {
            best = Some((away, *anchor));
        }
    }
    best.map(|(_, anchor)| anchor)
}

/// The inside place of a field (the place every earlier version used): at
/// the right end, vertically centred in a one-line field and just above
/// the bottom edge in a multi-line one, kept on screen.
pub fn inside_dot(scene: &Scene, badge: BadgeGeometry) -> Option<Rect> {
    let frame =
        super::place::badge_window_frame(scene.field, badge.window, (badge.dot, badge.dot), scene.screen, badge.gap)?;
    Some(badge.dot_in_window(frame.x, frame.y))
}

/// The UTF-16 range of the field's text worth measuring for the badge: the
/// read text (which starts at `slice` in a long field), narrowed to the part
/// on screen when the app reports it. None when the field holds no text
/// beyond spaces and line breaks.
pub fn text_range(value: &str, slice: Option<usize>, visible: Option<(usize, usize)>) -> Option<(usize, usize)> {
    if value.trim().is_empty() {
        return None;
    }
    let start = slice.unwrap_or(0);
    let end = start.saturating_add(value.encode_utf16().count());
    if let Some((from, count)) = visible {
        let (low, high) = (start.max(from), end.min(from.saturating_add(count)));
        if high > low {
            return Some((low, high - low));
        }
    }
    Some((start, end - start))
}

/// Where the field's text lies, for keeping the badge off it: the bounds
/// the app reports when they are usable and touch the field; otherwise,
/// when the field holds text, the whole field (unknown text may fill it).
/// None when the field is empty.
pub fn text_extent(bounds: Option<Rect>, has_text: bool, field: Rect) -> Option<Rect> {
    if !has_text {
        return None;
    }
    let usable = bounds.filter(|bounds| {
        finite(*bounds) && bounds.width >= 0.0 && bounds.height > 0.0 && intersect(*bounds, field).is_some()
    });
    Some(usable.unwrap_or(field))
}

/// Whether a placed badge covers any of the field's text.
fn covers_text(scene: &Scene, dot: Rect) -> bool {
    scene.text.and_then(|text| intersect(text, scene.field)).is_some_and(|text| intersect(text, dot).is_some())
}

/// Just below the field, flush with its right edge, kept inside the window
/// and screen; None when that would move it back over the field.
fn below_right_dot(scene: &Scene, dot: f64) -> Option<Rect> {
    if !usable(scene, dot) {
        return None;
    }
    let field = scene.field;
    let placed =
        Rect { x: field.x + field.width - dot, y: field.y + field.height + FIELD_GAP, width: dot, height: dot };
    let kept = clamp_into(placed, area(scene));
    (kept.y >= field.y + field.height).then_some(kept)
}

/// Where the badge goes before anyone dragged it in this app. A one-line
/// field keeps the inside place. A multi-line field keeps it only when the
/// text leaves that corner free (the field's padding below short text);
/// otherwise the badge goes just outside the field's right edge, flush with
/// its bottom, and when the window has no room there, just below the field
/// at its right end. Both must fit inside the window and screen without
/// moving back over the field. When no place is free of text the inside
/// place stays: dragging the badge is the way out.
pub fn default_dot(scene: &Scene, badge: BadgeGeometry) -> Option<Rect> {
    let inside = inside_dot(scene, badge)?;
    if scene.field.height < TWO_LINE_HEIGHT || !covers_text(scene, inside) {
        return Some(inside);
    }
    let beside = spot_dot(scene, Spot::FieldBottomRight, badge.dot)
        .filter(|beside| beside.x >= scene.field.x + scene.field.width);
    let below = below_right_dot(scene, badge.dot);
    [beside, below].into_iter().flatten().find(|place| !covers_text(scene, *place)).or(Some(inside))
}

/// Where the badge goes: the saved spot when the learner chose one for this
/// app, otherwise the default place.
pub fn placed_dot(scene: &Scene, saved: Option<Spot>, badge: BadgeGeometry) -> Option<Rect> {
    if let Some(spot) = saved
        && let Some(placed) = spot_dot(scene, spot, badge.dot)
    {
        // A saved place only counts once the field has a usable size, the
        // same rule the default place follows.
        inside_dot(scene, badge)?;
        return Some(placed);
    }
    default_dot(scene, badge)
}

/// The key a dragged place is saved under: the app's bundle id, and in a
/// browser also the website when gloss knows it (lowercased host). None
/// without a bundle id.
pub fn place_key(bundle: &str, site: Option<&str>) -> Option<String> {
    let bundle = bundle.trim();
    if bundle.is_empty() || bundle.len() > 255 {
        return None;
    }
    match site.map(str::trim).filter(|site| !site.is_empty() && site.len() <= 253) {
        Some(site) => Some(format!("{bundle}|{}", site.to_ascii_lowercase())),
        None => Some(bundle.to_owned()),
    }
}

/// The frame the badge window covers while it is dragged: the window (or
/// the field with room for its beside spots when the window is unknown)
/// together with every anchor and the badge's current place, kept on the
/// screen. The dots and the moving badge are drawn inside it.
pub fn drag_area(scene: &Scene, anchors: &[Anchor], home: Rect) -> Rect {
    let reach = FIELD_GAP + home.width.max(1.0);
    let base = scene.window.unwrap_or(Rect {
        x: scene.field.x - reach,
        y: scene.field.y - reach,
        width: scene.field.width + 2.0 * reach,
        height: scene.field.height + 2.0 * reach,
    });
    let mut left = base.x.min(home.x);
    let mut top = base.y.min(home.y);
    let mut right = (base.x + base.width).max(home.x + home.width);
    let mut bottom = (base.y + base.height).max(home.y + home.height);
    for anchor in anchors {
        left = left.min(anchor.dot.x);
        top = top.min(anchor.dot.y);
        right = right.max(anchor.dot.x + anchor.dot.width);
        bottom = bottom.max(anchor.dot.y + anchor.dot.height);
    }
    let whole = Rect { x: left, y: top, width: right - left, height: bottom - top };
    intersect(whole, scene.screen).unwrap_or(whole)
}

#[cfg(test)]
mod tests {
    use super::*;

    const BADGE: BadgeGeometry = BadgeGeometry { window: (64.0, 40.0), dot: 28.0, gap: 6.0 };

    fn rect(x: f64, y: f64, width: f64, height: f64) -> Rect {
        Rect { x, y, width, height }
    }

    fn screen() -> Rect {
        rect(0.0, 25.0, 1440.0, 875.0)
    }

    fn scene(field: Rect, window: Option<Rect>, text: Option<Rect>) -> Scene {
        Scene { field, window, text, screen: screen() }
    }

    fn inside(outer: Rect, inner: Rect) -> bool {
        inner.x >= outer.x - 1e-9
            && inner.y >= outer.y - 1e-9
            && inner.x + inner.width <= outer.x + outer.width + 1e-9
            && inner.y + inner.height <= outer.y + outer.height + 1e-9
    }

    #[test]
    fn spot_names_round_trip_and_unknown_names_are_ignored() {
        for spot in Spot::ALL {
            assert_eq!(Spot::from_name(spot.name()), Some(spot));
        }
        assert_eq!(Spot::from_name("nowhere"), None);
        assert_eq!(Spot::from_name(""), None);
    }

    #[test]
    fn a_multiline_field_in_a_window_has_eight_field_and_four_window_anchors() {
        let window = rect(100.0, 80.0, 1100.0, 760.0);
        let field = rect(400.0, 500.0, 500.0, 160.0);
        let found = anchors(&scene(field, Some(window), None), 28.0);
        assert_eq!(found.len(), 12, "{found:?}");
        let at = |spot: Spot| found.iter().find(|anchor| anchor.spot == spot).unwrap().dot;
        // Beside the field: right edge + gap, centred on the side.
        assert_eq!(at(Spot::FieldRight), rect(904.0, 566.0, 28.0, 28.0));
        assert_eq!(at(Spot::FieldLeft), rect(368.0, 566.0, 28.0, 28.0));
        assert_eq!(at(Spot::FieldTop), rect(636.0, 468.0, 28.0, 28.0));
        assert_eq!(at(Spot::FieldBottom), rect(636.0, 664.0, 28.0, 28.0));
        // Corners: beside the field, flush with its top or bottom edge.
        assert_eq!(at(Spot::FieldBottomRight), rect(904.0, 632.0, 28.0, 28.0));
        assert_eq!(at(Spot::FieldTopRight), rect(904.0, 500.0, 28.0, 28.0));
        assert_eq!(at(Spot::FieldBottomLeft), rect(368.0, 632.0, 28.0, 28.0));
        assert_eq!(at(Spot::FieldTopLeft), rect(368.0, 500.0, 28.0, 28.0));
        // Window corners: inset from the window edges.
        assert_eq!(at(Spot::WindowBottomRight), rect(1160.0, 800.0, 28.0, 28.0));
        assert_eq!(at(Spot::WindowTopRight), rect(1160.0, 92.0, 28.0, 28.0));
        assert_eq!(at(Spot::WindowBottomLeft), rect(112.0, 800.0, 28.0, 28.0));
        assert_eq!(at(Spot::WindowTopLeft), rect(112.0, 92.0, 28.0, 28.0));
        for anchor in &found {
            assert!(inside(window, anchor.dot), "{anchor:?} stays in the window");
        }
    }

    #[test]
    fn a_one_line_field_merges_its_side_points_and_keeps_the_middle_names() {
        let window = rect(0.0, 25.0, 1440.0, 875.0);
        let field = rect(300.0, 200.0, 400.0, 30.0);
        let found = anchors(&scene(field, Some(window), None), 28.0);
        let spots: Vec<Spot> = found.iter().map(|anchor| anchor.spot).collect();
        assert!(spots.contains(&Spot::FieldRight) && spots.contains(&Spot::FieldLeft));
        for merged in [Spot::FieldBottomRight, Spot::FieldTopRight, Spot::FieldBottomLeft, Spot::FieldTopLeft] {
            assert!(!spots.contains(&merged), "{merged:?} falls together with a side middle");
        }
        for (index, a) in found.iter().enumerate() {
            for b in &found[index + 1..] {
                assert!(distance(a.center(), b.center()) > MERGE_DISTANCE, "{a:?} and {b:?} are shown once");
            }
        }
    }

    #[test]
    fn a_field_flush_with_its_window_keeps_every_anchor_inside_the_window() {
        // A plain text document: the text area fills the window below its
        // title bar, so the points beside the field are pulled back inside.
        let window = rect(200.0, 100.0, 700.0, 500.0);
        let field = rect(200.0, 128.0, 700.0, 472.0);
        let found = anchors(&scene(field, Some(window), None), 28.0);
        assert!(!found.is_empty());
        for anchor in &found {
            assert!(inside(window, anchor.dot), "{anchor:?} stays in the window");
        }
    }

    #[test]
    fn without_a_window_only_field_anchors_are_offered_and_kept_on_screen() {
        let field = rect(1300.0, 800.0, 140.0, 100.0);
        let found = anchors(&scene(field, None, None), 28.0);
        assert!(found.iter().all(|anchor| !anchor.spot.of_window()));
        for anchor in &found {
            assert!(inside(screen(), anchor.dot), "{anchor:?} stays on screen");
        }
    }

    #[test]
    fn unusable_geometry_gives_no_anchors_and_no_place() {
        let bad = scene(rect(f64::NAN, 0.0, 100.0, 100.0), None, None);
        assert!(anchors(&bad, 28.0).is_empty());
        assert_eq!(default_dot(&bad, BADGE), None);
        let empty = scene(rect(10.0, 40.0, 0.0, 100.0), None, None);
        assert!(anchors(&empty, 28.0).is_empty());
    }

    #[test]
    fn release_snaps_to_the_nearest_anchor_within_the_radius() {
        let window = rect(100.0, 80.0, 1100.0, 760.0);
        let field = rect(400.0, 500.0, 500.0, 160.0);
        let found = anchors(&scene(field, Some(window), None), 28.0);
        // FieldRight's centre is (918, 580); a release a little off it snaps.
        let snapped = snap(&found, (930.0, 590.0), SNAP_RADIUS).unwrap();
        assert_eq!(snapped.spot, Spot::FieldRight);
        // Between FieldRight (918, 580) and FieldBottomRight (918, 646):
        // the nearer one wins.
        assert_eq!(snap(&found, (918.0, 620.0), SNAP_RADIUS).unwrap().spot, Spot::FieldBottomRight);
        assert_eq!(snap(&found, (918.0, 605.0), SNAP_RADIUS).unwrap().spot, Spot::FieldRight);
        // Exactly on the radius still snaps; one point beyond does not.
        assert_eq!(snap(&found, (918.0 + SNAP_RADIUS, 580.0), SNAP_RADIUS).unwrap().spot, Spot::FieldRight);
        assert_eq!(snap(&found, (650.0, 300.0), SNAP_RADIUS), None, "far from every anchor: the badge goes back");
        assert_eq!(snap(&found, (f64::NAN, 300.0), SNAP_RADIUS), None);
        assert_eq!(snap(&[], (918.0, 580.0), SNAP_RADIUS), None);
    }

    #[test]
    fn a_one_line_field_keeps_its_vertically_centred_place() {
        let field = rect(100.0, 300.0, 420.0, 42.0);
        // Text that runs to the right end still keeps the one-line place.
        let text = Some(rect(110.0, 310.0, 405.0, 22.0));
        let placed = default_dot(&scene(field, Some(rect(0.0, 25.0, 1440.0, 875.0)), text), BADGE).unwrap();
        assert_eq!(placed, rect(474.0, 307.0, 28.0, 28.0));
        assert!((placed.y + 14.0 - (field.y + field.height / 2.0)).abs() <= 0.5);
    }

    #[test]
    fn a_multiline_field_with_room_below_its_text_keeps_the_inside_corner() {
        let field = rect(100.0, 200.0, 420.0, 160.0);
        let text = Some(rect(108.0, 206.0, 380.0, 36.0));
        let placed = default_dot(&scene(field, Some(rect(0.0, 25.0, 1440.0, 875.0)), text), BADGE).unwrap();
        assert_eq!(placed, inside_dot(&scene(field, None, None), BADGE).unwrap());
        assert_eq!(placed, rect(474.0, 320.0, 28.0, 28.0));
    }

    #[test]
    fn a_full_multiline_field_puts_the_badge_beside_its_right_edge() {
        let window = rect(0.0, 25.0, 1440.0, 875.0);
        let field = rect(100.0, 200.0, 420.0, 120.0);
        let text_rect = rect(108.0, 204.0, 404.0, 112.0);
        let text = Some(text_rect);
        let placed = default_dot(&scene(field, Some(window), text), BADGE).unwrap();
        assert_eq!(placed, rect(524.0, 292.0, 28.0, 28.0));
        assert!(intersect(placed, text_rect).is_none(), "the badge leaves the text visible");
    }

    #[test]
    fn a_full_field_without_room_beside_it_puts_the_badge_just_below() {
        // The window ends 10 points right of the field, so the point beside
        // it would be pulled back over the text; below the field there is room.
        let window = rect(80.0, 60.0, 450.0, 400.0);
        let field = rect(100.0, 200.0, 420.0, 120.0);
        let text_rect = rect(108.0, 204.0, 404.0, 112.0);
        let text = Some(text_rect);
        let placed = default_dot(&scene(field, Some(window), text), BADGE).unwrap();
        assert_eq!(placed, rect(492.0, 324.0, 28.0, 28.0));
        assert!(intersect(placed, text_rect).is_none());
    }

    #[test]
    fn with_no_free_place_the_inside_corner_stays() {
        // The field fills its window, so the point beside it would be pulled
        // back over the text: the inside place stays and dragging is the way out.
        let window = rect(200.0, 100.0, 600.0, 400.0);
        let field = rect(200.0, 128.0, 600.0, 372.0);
        let text = Some(rect(205.0, 130.0, 590.0, 368.0));
        let placed = default_dot(&scene(field, Some(window), text), BADGE).unwrap();
        assert_eq!(placed, inside_dot(&scene(field, None, None), BADGE).unwrap());
    }

    #[test]
    fn a_saved_spot_wins_over_the_default_place() {
        let window = rect(100.0, 80.0, 1100.0, 760.0);
        let field = rect(400.0, 500.0, 500.0, 160.0);
        let scene = scene(field, Some(window), None);
        assert_eq!(placed_dot(&scene, Some(Spot::WindowBottomRight), BADGE), Some(rect(1160.0, 800.0, 28.0, 28.0)));
        assert_eq!(placed_dot(&scene, None, BADGE), default_dot(&scene, BADGE));
        // A window spot without a known window falls back to the default.
        let no_window = Scene { window: None, ..scene };
        assert_eq!(placed_dot(&no_window, Some(Spot::WindowTopLeft), BADGE), default_dot(&no_window, BADGE));
        // A field too small for the badge shows no badge, saved spot or not.
        let tiny = Scene { field: rect(400.0, 500.0, 30.0, 20.0), ..scene };
        assert_eq!(placed_dot(&tiny, Some(Spot::FieldRight), BADGE), None);
    }

    #[test]
    fn the_measured_text_range_follows_the_read_slice_and_the_visible_part() {
        assert_eq!(text_range("", None, None), None);
        assert_eq!(text_range(" \n\t", None, Some((0, 3))), None, "spaces and breaks are no text");
        assert_eq!(text_range("Hello there", None, None), Some((0, 11)));
        // A long field read from offset 500: the range starts there.
        assert_eq!(text_range("Hello there", Some(500), None), Some((500, 11)));
        // Only the part on screen is measured.
        assert_eq!(text_range("Hello there", Some(500), Some((505, 100))), Some((505, 6)));
        // A visible range that misses the read text measures the read text.
        assert_eq!(text_range("Hello", None, Some((40, 10))), Some((0, 5)));
        // UTF-16 units, as Accessibility counts them.
        assert_eq!(text_range("\u{1F600}a", None, None), Some((0, 3)));
    }

    #[test]
    fn unknown_text_bounds_count_as_a_full_field() {
        let field = rect(100.0, 200.0, 400.0, 120.0);
        let lines = rect(108.0, 204.0, 300.0, 40.0);
        assert_eq!(text_extent(Some(lines), true, field), Some(lines));
        assert_eq!(text_extent(None, true, field), Some(field), "the app gave no bounds");
        assert_eq!(text_extent(Some(rect(0.0, 0.0, 0.0, 0.0)), true, field), Some(field), "an empty answer");
        assert_eq!(text_extent(Some(rect(2000.0, 2000.0, 50.0, 20.0)), true, field), Some(field), "bounds elsewhere");
        assert_eq!(text_extent(Some(rect(f64::NAN, 0.0, 5.0, 5.0)), true, field), Some(field));
        assert_eq!(text_extent(Some(lines), false, field), None, "an empty field has no text to cover");
    }

    #[test]
    fn places_are_keyed_by_bundle_id_and_by_site_when_known() {
        assert_eq!(place_key("com.apple.TextEdit", None).as_deref(), Some("com.apple.TextEdit"));
        assert_eq!(
            place_key(" com.example.browser ", Some("Docs.Example.com")).as_deref(),
            Some("com.example.browser|docs.example.com")
        );
        assert_eq!(place_key("com.example.browser", Some("  ")).as_deref(), Some("com.example.browser"));
        assert_ne!(place_key("com.apple.TextEdit", None), place_key("com.apple.Notes", None));
        assert_eq!(place_key("", None), None);
    }

    #[test]
    fn the_drag_area_holds_the_window_every_anchor_and_the_current_place() {
        let window = rect(100.0, 80.0, 1100.0, 760.0);
        let field = rect(400.0, 500.0, 500.0, 160.0);
        let scene = scene(field, Some(window), None);
        let found = anchors(&scene, 28.0);
        let home = default_dot(&scene, BADGE).unwrap();
        let area = drag_area(&scene, &found, home);
        assert!(inside(area, window));
        assert!(inside(area, home));
        for anchor in &found {
            assert!(inside(area, anchor.dot));
        }
        assert!(inside(screen(), area));
    }

    /// Recorded field geometry: a scene and what gloss is expected to do
    /// with it (`tests/fixtures/badge-place`).
    fn recorded(name: &str) -> (Scene, serde_json::Value) {
        let data = match name {
            "chat-multiline" => include_str!("../../tests/fixtures/badge-place/chat-multiline.json"),
            "chat-narrow-window" => include_str!("../../tests/fixtures/badge-place/chat-narrow-window.json"),
            "textedit-short" => include_str!("../../tests/fixtures/badge-place/textedit-short.json"),
            "textedit-full" => include_str!("../../tests/fixtures/badge-place/textedit-full.json"),
            "one-line" => include_str!("../../tests/fixtures/badge-place/one-line.json"),
            _ => panic!("unknown badge-place fixture"),
        };
        let value: serde_json::Value = serde_json::from_str(data).expect("recorded scene parses");
        let scene = Scene {
            field: rect_of(&value["field"]).expect("field"),
            window: rect_of(&value["window"]),
            text: rect_of(&value["text"]),
            screen: rect_of(&value["screen"]).expect("screen"),
        };
        (scene, value["expected"].clone())
    }

    fn rect_of(value: &serde_json::Value) -> Option<Rect> {
        Some(rect(value["x"].as_f64()?, value["y"].as_f64()?, value["width"].as_f64()?, value["height"].as_f64()?))
    }

    const RECORDED: [&str; 5] = ["chat-multiline", "chat-narrow-window", "textedit-short", "textedit-full", "one-line"];

    #[test]
    fn recorded_fields_get_the_recorded_place_anchors_and_drag_area() {
        for name in RECORDED {
            let (scene, expected) = recorded(name);
            let home = default_dot(&scene, BADGE).unwrap_or_else(|| panic!("{name}: a place"));
            assert_eq!(Some(home), rect_of(&expected["default_dot"]), "{name}: default place");
            let found = anchors(&scene, BADGE.dot);
            let listed: Vec<(String, Rect)> = expected["anchors"]
                .as_array()
                .expect("anchor list")
                .iter()
                .map(|anchor| (anchor["spot"].as_str().unwrap().to_owned(), rect_of(&anchor["dot"]).unwrap()))
                .collect();
            let computed: Vec<(String, Rect)> =
                found.iter().map(|anchor| (anchor.spot.name().to_owned(), anchor.dot)).collect();
            assert_eq!(computed, listed, "{name}: anchors");
            assert_eq!(Some(drag_area(&scene, &found, home)), rect_of(&expected["drag_area"]), "{name}: drag area");
        }
    }

    #[test]
    fn the_chat_field_badge_leaves_every_text_line_visible() {
        // The reported case: five lines of a chat message fill the field and
        // the inside corner sits on the last lines.
        let (scene, _) = recorded("chat-multiline");
        let text = scene.text.unwrap();
        let old_place = inside_dot(&scene, BADGE).unwrap();
        assert!(intersect(old_place, text).is_some(), "the inside corner covers the last lines");
        let placed = default_dot(&scene, BADGE).unwrap();
        assert!(intersect(placed, text).is_none(), "the default place leaves the text visible: {placed:?}");
        assert_eq!(placed.x, scene.field.x + scene.field.width + FIELD_GAP, "just outside the right edge");
        assert_eq!(placed.y + placed.height, scene.field.y + scene.field.height, "flush with the bottom");
        assert!(inside(scene.window.unwrap(), placed), "inside the chat window");
    }

    #[test]
    fn every_recorded_anchor_is_one_snap_away_from_itself() {
        for name in RECORDED {
            let (scene, _) = recorded(name);
            let found = anchors(&scene, BADGE.dot);
            for anchor in &found {
                assert_eq!(snap(&found, anchor.center(), SNAP_RADIUS).map(|hit| hit.spot), Some(anchor.spot), "{name}");
                // The saved name brings the badge back to the same point.
                assert_eq!(placed_dot(&scene, Some(anchor.spot), BADGE), Some(anchor.dot), "{name}");
            }
        }
    }

    #[test]
    fn the_badge_window_wraps_the_round_badge_in_its_middle() {
        let dot = rect(474.0, 320.0, 28.0, 28.0);
        let window = BADGE.window_for_dot(dot);
        assert_eq!(window, rect(456.0, 314.0, 64.0, 40.0));
        assert_eq!(BADGE.dot_in_window(window.x, window.y), dot);
    }
}
