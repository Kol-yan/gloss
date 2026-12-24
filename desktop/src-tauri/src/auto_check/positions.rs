//! Mapping between raw field text and the normalized text used by checks.
//!
//! Raw text is read from Accessibility. Checks run on NFC text with `\n` line
//! endings, so a suggestion offset (UTF-16 units into the normalized text)
//! must be translated back to the raw field before it is shown or applied.
//! This module records the clusters that change and translates offsets in
//! both directions.

use unicode_normalization::UnicodeNormalization;

/// One changed cluster of the raw text, in UTF-16 units.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Segment {
    raw_start: usize,
    raw_end: usize,
    norm_start: usize,
    norm_end: usize,
}

/// A position table between raw and normalized text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PositionMap {
    normalized: String,
    raw_len: usize,
    norm_len: usize,
    segments: Vec<Segment>,
}

impl PositionMap {
    /// Builds the table for one raw string.
    pub fn new(raw: &str) -> Self {
        let reference = normalize(raw);
        let raw_len = utf16_len(raw);
        let norm_len = utf16_len(&reference);

        let mut normalized = String::new();
        let mut segments: Vec<Segment> = Vec::new();
        let mut raw_cursor = 0usize;
        let mut norm_cursor = 0usize;

        for (start, end) in clusters(raw) {
            let cluster = &raw[start..end];
            let normalized_cluster = normalize(cluster);
            let cluster_raw_len = utf16_len(cluster);
            let cluster_norm_len = utf16_len(&normalized_cluster);

            if normalized_cluster != cluster {
                let next = Segment {
                    raw_start: raw_cursor,
                    raw_end: raw_cursor + cluster_raw_len,
                    norm_start: norm_cursor,
                    norm_end: norm_cursor + cluster_norm_len,
                };
                match segments.last_mut() {
                    // Adjacent changed clusters form one segment.
                    Some(last) if last.raw_end == next.raw_start && last.norm_end == next.norm_start => {
                        last.raw_end = next.raw_end;
                        last.norm_end = next.norm_end;
                    }
                    _ => segments.push(next),
                }
            }

            normalized.push_str(&normalized_cluster);
            raw_cursor += cluster_raw_len;
            norm_cursor += cluster_norm_len;
        }

        if normalized != reference {
            // A rare composition across cluster boundaries: keep the reference
            // text and describe the differing middle as one changed segment.
            let prefix = common_prefix_len(raw, &reference);
            let suffix = common_suffix_len(raw, &reference, prefix);
            segments = vec![Segment {
                raw_start: utf16_len(&raw[..prefix]),
                raw_end: raw_len - utf16_len(&raw[raw.len() - suffix..]),
                norm_start: utf16_len(&reference[..prefix]),
                norm_end: norm_len - utf16_len(&reference[reference.len() - suffix..]),
            }];
            normalized = reference;
        }

        Self { normalized, raw_len, norm_len, segments }
    }

    /// The normalized text the checks work on.
    #[cfg(test)]
    pub fn normalized(&self) -> &str {
        &self.normalized
    }

    /// Raw length in UTF-16 units.
    #[cfg(test)]
    pub fn raw_len(&self) -> usize {
        self.raw_len
    }

    /// Normalized length in UTF-16 units.
    #[cfg(test)]
    pub fn normalized_len(&self) -> usize {
        self.norm_len
    }

    /// True when the raw text needed no change at all.
    #[cfg(test)]
    pub fn is_identity(&self) -> bool {
        self.segments.is_empty()
    }

    /// Exact raw offset for a normalized offset; None strictly inside a
    /// changed segment or past the end.
    pub fn to_raw(&self, norm: usize) -> Option<usize> {
        if norm > self.norm_len {
            return None;
        }
        let mut delta: isize = 0;
        for segment in &self.segments {
            if norm < segment.norm_start {
                return Some(add_delta(norm, delta));
            }
            if norm < segment.norm_end {
                if norm == segment.norm_start {
                    return Some(segment.raw_start);
                }
                return None;
            }
            delta = segment.raw_end as isize - segment.norm_end as isize;
        }
        Some(add_delta(norm, delta))
    }

    /// Exact normalized offset for a raw offset; None strictly inside a
    /// changed segment or past the end.
    #[cfg(test)]
    pub fn to_normalized(&self, raw: usize) -> Option<usize> {
        if raw > self.raw_len {
            return None;
        }
        let mut delta: isize = 0;
        for segment in &self.segments {
            if raw < segment.raw_start {
                return Some(add_delta(raw, delta));
            }
            if raw < segment.raw_end {
                if raw == segment.raw_start {
                    return Some(segment.norm_start);
                }
                return None;
            }
            delta = segment.norm_end as isize - segment.raw_end as isize;
        }
        Some(add_delta(raw, delta))
    }

    /// Raw range covering normalized `[start, end)`: `start` rounds down and
    /// `end` rounds up to the edges of a changed segment. None when `start >
    /// end` or `end > normalized_len()`.
    pub fn raw_range(&self, start: usize, end: usize) -> Option<(usize, usize)> {
        if start > end || end > self.norm_len {
            return None;
        }
        let start = self.round_down(start);
        let end = self.round_up(end);
        match (self.to_raw(start), self.to_raw(end)) {
            (Some(raw_start), Some(raw_end)) => Some((raw_start, raw_end)),
            _ => None,
        }
    }

    fn round_down(&self, norm: usize) -> usize {
        for segment in &self.segments {
            if norm > segment.norm_start && norm < segment.norm_end {
                return segment.norm_start;
            }
            if norm <= segment.norm_start {
                break;
            }
        }
        norm
    }

    fn round_up(&self, norm: usize) -> usize {
        for segment in &self.segments {
            if norm > segment.norm_start && norm < segment.norm_end {
                return segment.norm_end;
            }
            if norm <= segment.norm_start {
                break;
            }
        }
        norm
    }
}

fn normalize(text: &str) -> String {
    text.replace("\r\n", "\n").replace('\r', "\n").nfc().collect()
}

fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

fn add_delta(value: usize, delta: isize) -> usize {
    // Every reachable value stays inside [0, raw_len].
    (value as isize + delta) as usize
}

/// Byte ranges of the raw clusters: CRLF, a lone CR, or one character plus
/// following combining marks and conjoining Hangul jamo.
fn clusters(raw: &str) -> Vec<(usize, usize)> {
    let chars: Vec<(usize, char)> = raw.char_indices().collect();
    let mut result = Vec::new();
    let mut index = 0;
    while index < chars.len() {
        let (start, ch) = chars[index];
        if ch == '\r' {
            if chars.get(index + 1).is_some_and(|(_, next)| *next == '\n') {
                let (next_start, next) = chars[index + 1];
                result.push((start, next_start + next.len_utf8()));
                index += 2;
            } else {
                result.push((start, start + ch.len_utf8()));
                index += 1;
            }
            continue;
        }

        let mut end = start + ch.len_utf8();
        index += 1;
        while let Some(&(next_start, next)) = chars.get(index) {
            let code = next as u32;
            let combining = unicode_normalization::char::canonical_combining_class(next) != 0;
            let jamo = (0x1160..=0x11FF).contains(&code);
            if !combining && !jamo {
                break;
            }
            end = next_start + next.len_utf8();
            index += 1;
        }
        result.push((start, end));
    }
    result
}

/// Byte length of the longest common prefix of two strings.
fn common_prefix_len(left: &str, right: &str) -> usize {
    let mut length = 0;
    let mut left_chars = left.char_indices();
    let mut right_chars = right.char_indices();
    loop {
        match (left_chars.next(), right_chars.next()) {
            (Some((index, a)), Some((_, b))) if a == b => length = index + a.len_utf8(),
            _ => return length,
        }
    }
}

/// Byte length of the longest common suffix after skipping `prefix` bytes.
fn common_suffix_len(left: &str, right: &str, prefix: usize) -> usize {
    let mut length = 0;
    let mut left_chars = left[prefix..].chars().rev();
    let mut right_chars = right[prefix..].chars().rev();
    loop {
        match (left_chars.next(), right_chars.next()) {
            (Some(a), Some(b)) if a == b => length += a.len_utf8(),
            _ => return length,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reference(text: &str) -> String {
        text.replace("\r\n", "\n").replace('\r', "\n").nfc().collect()
    }

    #[test]
    fn plain_ascii_is_identity() {
        let map = PositionMap::new("plain text");
        assert!(map.is_identity());
        assert_eq!(map.normalized(), "plain text");
        assert_eq!(map.raw_len(), 10);
        assert_eq!(map.normalized_len(), 10);
        assert_eq!(map.to_raw(0), Some(0));
        assert_eq!(map.to_raw(7), Some(7));
        assert_eq!(map.to_raw(10), Some(10));
        assert_eq!(map.to_raw(11), None);
        assert_eq!(map.raw_range(2, 7), Some((2, 7)));
        assert_eq!(map.raw_range(0, map.normalized_len()), Some((0, map.raw_len())));
    }

    #[test]
    fn windows_line_ending_shifts_later_offsets() {
        let map = PositionMap::new("a\r\nb");
        assert_eq!(map.normalized(), "a\nb");
        assert_eq!(map.normalized_len(), 3);
        assert_eq!(map.raw_len(), 4);
        assert!(!map.is_identity());
        assert_eq!(map.to_raw(2), Some(3));
        assert_eq!(map.raw_range(1, 2), Some((1, 3)));
        assert_eq!(map.raw_range(2, 3), Some((3, 4)));
        assert_eq!(map.to_normalized(2), None);
        assert_eq!(map.to_normalized(3), Some(2));
    }

    #[test]
    fn lone_carriage_return_becomes_newline_one_to_one() {
        let map = PositionMap::new("\r");
        assert_eq!(map.normalized(), "\n");
        assert_eq!(map.normalized_len(), 1);
        assert_eq!(map.raw_len(), 1);
        assert_eq!(map.to_raw(0), Some(0));
        assert_eq!(map.to_raw(1), Some(1));
        assert_eq!(map.to_normalized(0), Some(0));
        assert_eq!(map.to_normalized(1), Some(1));
        assert_eq!(map.raw_range(0, 1), Some((0, 1)));
    }

    #[test]
    fn combining_accent_maps_a_cluster() {
        let map = PositionMap::new("cafe\u{301} ok");
        assert_eq!(map.normalized(), "caf\u{e9} ok");
        assert_eq!(map.normalized_len(), 7);
        assert_eq!(map.raw_len(), 8);
        assert_eq!(map.to_raw(4), Some(5));
        assert_eq!(map.to_raw(3), Some(3));
        assert_eq!(map.raw_range(3, 4), Some((3, 5)));
        assert_eq!(map.raw_range(4, 6), Some((5, 7)));
        assert_eq!(map.to_normalized(4), None);
        assert_eq!(map.to_normalized(5), Some(4));
    }

    #[test]
    fn composition_excluded_character_expands() {
        let map = PositionMap::new("\u{0958}");
        assert_eq!(map.normalized(), "\u{0915}\u{093c}");
        assert_eq!(map.raw_len(), 1);
        assert_eq!(map.normalized_len(), 2);
        assert_eq!(map.raw_range(0, 2), Some((0, 1)));
        assert_eq!(map.to_raw(0), Some(0));
        assert_eq!(map.to_raw(1), None);
        assert_eq!(map.to_raw(2), Some(1));
    }

    #[test]
    fn hangul_jamo_composes_to_a_syllable() {
        let map = PositionMap::new("\u{1100}\u{1161}");
        assert_eq!(map.normalized(), "\u{ac00}");
        assert_eq!(map.raw_len(), 2);
        assert_eq!(map.normalized_len(), 1);
        assert_eq!(map.to_raw(0), Some(0));
        assert_eq!(map.to_raw(1), Some(2));
        assert_eq!(map.to_normalized(1), None);
        assert_eq!(map.to_normalized(2), Some(1));
        assert_eq!(map.raw_range(0, 1), Some((0, 2)));
    }

    #[test]
    fn astral_character_keeps_identity_offsets() {
        let map = PositionMap::new("\u{1f600} go");
        assert!(map.is_identity());
        assert_eq!(map.raw_len(), 5);
        assert_eq!(map.normalized_len(), 5);
        assert_eq!(map.raw_range(3, 5), Some((3, 5)));
        assert_eq!(map.to_raw(3), Some(3));
        assert_eq!(map.to_normalized(3), Some(3));
    }

    #[test]
    fn sentence_after_windows_line_endings_maps_words() {
        let map = PositionMap::new("Hi.\r\n\r\nShe go to work.");
        assert_eq!(map.normalized(), "Hi.\n\nShe go to work.");
        let start = map.normalized().find("go").expect("the word is present");
        assert_eq!(map.raw_range(start, start + 2), Some((11, 13)));
    }

    #[test]
    fn mixed_text_round_trips_and_maps_full_range() {
        let samples = [
            "",
            "plain ascii text",
            "a\r\nb",
            "a\rb",
            "line\r\nline\rline",
            "cafe\u{301}",
            "cafe\u{301} ok",
            "\u{0958}",
            "\u{212b}",
            "\u{1100}\u{1161}",
            "\u{1f600} go",
            "Hi.\r\n\r\nShe go to work.",
            "e\u{301}\u{302} mixed \r\n \u{1f600}",
            "\u{0958}\u{212b}\u{1100}\u{1161} nano\u{303}",
        ];
        for sample in samples {
            let map = PositionMap::new(sample);
            let expected = reference(sample);
            assert_eq!(map.normalized(), expected, "normalized text for {sample:?}");
            assert_eq!(map.raw_len(), sample.encode_utf16().count(), "raw length for {sample:?}");
            assert_eq!(map.normalized_len(), expected.encode_utf16().count(), "normalized length for {sample:?}");
            assert_eq!(map.raw_range(0, map.normalized_len()), Some((0, map.raw_len())), "full range for {sample:?}");
            for offset in 0..=map.normalized_len() {
                if let Some(raw) = map.to_raw(offset) {
                    assert_eq!(map.to_normalized(raw), Some(offset), "round trip for {sample:?} at {offset}");
                }
            }
        }
    }

    #[test]
    fn out_of_range_and_reversed_ranges_are_rejected() {
        let map = PositionMap::new("a\r\nb");
        assert_eq!(map.to_raw(map.normalized_len() + 1), None);
        assert_eq!(map.to_normalized(map.raw_len() + 1), None);
        assert_eq!(map.raw_range(3, 2), None);
        assert_eq!(map.raw_range(0, map.normalized_len() + 1), None);
        assert_eq!(map.raw_range(2, 4), None);
        assert_eq!(map.raw_range(map.normalized_len() + 1, map.normalized_len() + 1), None);

        let identity = PositionMap::new("abc");
        assert_eq!(identity.to_raw(4), None);
        assert_eq!(identity.to_normalized(4), None);
    }
}
