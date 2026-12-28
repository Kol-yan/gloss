//! Where the words of a rich web editor are, asked from its text runs.
//!
//! Such an editor answers no rectangle for a range of its whole text, but the
//! text runs inside it answer for themselves. This module walks the runs once
//! per drawing pass, places each one inside the field's text and cuts a range
//! into its visual lines. It never guesses: when the runs do not add up to
//! the text, or a line cannot be told from the next one, there is no line and
//! the field keeps its badge. The tree is behind a trait, so recorded trees
//! drive the same code as live apps.

use std::borrow::Cow;
use std::time::{Duration, Instant};

use super::underlines::{MAX_LINES_PER_FIX, Rect};

/// A field with more nodes than this keeps its badge without underlines.
pub const MAX_NODES: usize = 600;
/// A walk that takes longer than this is given up the same way.
pub const MAX_WALK: Duration = Duration::from_millis(200);
/// Most rectangles asked for in one drawing pass.
pub const MAX_BOUNDS: usize = 240;
/// An app that answers slowly gets this long for one drawing pass; the words
/// that were not measured by then have no line.
pub const MAX_PASS: Duration = Duration::from_millis(400);
/// A box taller than this many letters holds more than one visual line.
const ONE_LINE: f64 = 1.5;

/// Why a field stays without lines. The code goes to the log, never the text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// The element has no text runs.
    NoRuns,
    TooManyNodes,
    TooSlow,
    /// The runs do not add up to the text of the field.
    TextDiffers,
    /// The part of a long text read before is not at its place any more.
    TextMoved,
}

impl Refusal {
    pub fn code(self) -> &'static str {
        match self {
            Refusal::NoRuns => "no-text-runs",
            Refusal::TooManyNodes => "too-many-nodes",
            Refusal::TooSlow => "walk-too-slow",
            Refusal::TextDiffers => "runs-differ-from-text",
            Refusal::TextMoved => "text-part-moved",
        }
    }

    /// Whether this says something about this one text only. Another field of
    /// the same app can still have lines, so the app keeps its level.
    pub fn is_about_the_text(self) -> bool {
        self != Refusal::NoRuns
    }

    /// Whether a longer or shorter text of the same field would most likely
    /// end the same way, so that not every keystroke walks the tree again.
    fn outlives_an_edit(self) -> bool {
        matches!(self, Refusal::TooManyNodes | Refusal::TooSlow)
    }

    /// The log line: the reason and sizes, never the text.
    pub fn log_line(self, units: usize, in_part: bool, took: Duration) -> String {
        format!(
            "[gloss] lines-refused reason={} mode=badge-only units={units} part={in_part} ms={}",
            self.code(),
            took.as_millis()
        )
    }
}

/// Runs are kept for one drawing pass: it asks for many words, and a walk of
/// the tree is a series of calls.
const RUNS_LIFE: Duration = Duration::from_millis(200);
/// A tree that is too large or too slow is not walked again for this long.
const REFUSAL_LIFE: Duration = Duration::from_secs(5);

/// Whether the last walk of a field still answers for it.
pub fn still_answers(refusal: Option<Refusal>, same_text: bool, age: Duration) -> bool {
    if refusal.is_some_and(Refusal::outlives_an_edit) { age < REFUSAL_LIFE } else { same_text && age < RUNS_LIFE }
}

/// The text the runs must add up to. Of a long text only a part was read, but
/// the runs before that part count too, so the whole text is read here and
/// must still hold the part at its place.
pub fn whole_text<'a>(
    value: &'a str,
    slice: Option<usize>,
    read: impl FnOnce() -> Option<String>,
) -> Result<Cow<'a, str>, Refusal> {
    let Some(from) = slice else { return Ok(Cow::Borrowed(value)) };
    read().filter(|whole| holds_part(whole, from, value)).map(Cow::Owned).ok_or(Refusal::TextMoved)
}

/// What one drawing pass may still ask for.
#[derive(Debug, Default)]
pub struct Budget {
    pub asked: usize,
}

impl Budget {
    /// Takes `count` requests, or says that the pass is over.
    pub fn take(&mut self, count: usize, elapsed: Duration) -> bool {
        if self.asked + count > MAX_BOUNDS || elapsed > MAX_PASS {
            return false;
        }
        self.asked += count;
        true
    }
}

/// What a node of the tree is.
pub enum Node<N> {
    /// A run of text. A list marker may be missing in the field's text.
    Run {
        text: String,
        marker: bool,
    },
    /// Another control inside the editor; it is never entered.
    Control,
    Group(Vec<N>),
}

/// The accessibility tree below a field.
pub trait Tree {
    type Id;
    fn open(&mut self, id: &Self::Id) -> Node<Self::Id>;
    /// The box around `[start, start + length)` of a run, in UTF-16 units.
    fn bounds(&mut self, id: &Self::Id, start: usize, length: usize) -> Option<Rect>;
}

/// One text run and where it starts in the field's whole text.
struct Run<N> {
    start: usize,
    text: String,
    id: N,
}

/// All text runs of a field, each at its proven place.
pub struct Runs<N> {
    runs: Vec<Run<N>>,
    /// Nodes opened to find them.
    pub nodes: usize,
}

impl<N> Runs<N> {
    /// Walks the tree below `roots` in reading order and places its runs in
    /// `text`, the whole text of the field.
    pub fn collect<T: Tree<Id = N>>(
        tree: &mut T,
        roots: Vec<N>,
        text: &str,
        mut elapsed: impl FnMut() -> Duration,
    ) -> Result<Self, Refusal> {
        let mut found = Vec::new();
        let mut stack = roots;
        stack.reverse();
        let mut nodes = 0;
        while let Some(id) = stack.pop() {
            if nodes == MAX_NODES {
                return Err(Refusal::TooManyNodes);
            }
            if elapsed() > MAX_WALK {
                return Err(Refusal::TooSlow);
            }
            nodes += 1;
            match tree.open(&id) {
                Node::Run { text, marker } if !text.is_empty() => found.push((text, marker, id)),
                Node::Run { .. } | Node::Control => {}
                Node::Group(mut children) => {
                    children.reverse();
                    stack.append(&mut children);
                }
            }
        }
        if found.is_empty() {
            return Err(Refusal::NoRuns);
        }
        let runs = place(text, found).ok_or(Refusal::TextDiffers)?;
        Ok(Self { runs, nodes })
    }

    /// The boxes of `[start, end)`, one per visual line. None when a part of
    /// it has no certain place.
    pub fn lines<T: Tree<Id = N>>(&self, tree: &mut T, start: usize, end: usize) -> Option<Vec<Rect>> {
        let mut lines: Vec<Rect> = Vec::new();
        // A space too many has no letters: then the spaces are measured.
        let blank = self.runs.iter().all(|run| letters_between(run, start, end).is_empty());
        for run in &self.runs {
            let letters = if blank { spaces_between(run, start, end) } else { letters_between(run, start, end) };
            for rect in visual_lines(&letters, |at, length| tree.bounds(&run.id, at, length))? {
                match lines.last_mut() {
                    // Bold or linked words are runs of their own on one line.
                    Some(last) if same_line(*last, rect) && touches(*last, rect) => *last = union(*last, rect),
                    _ => lines.push(rect),
                }
            }
        }
        lines.truncate(MAX_LINES_PER_FIX);
        (!lines.is_empty()).then_some(lines)
    }

    /// One box around `[start, end)`: inside one run, or on one visual line.
    /// Good for the size of a text, not for an underline.
    pub fn extent<T: Tree<Id = N>>(&self, tree: &mut T, start: usize, end: usize) -> Option<Rect> {
        let mut extent: Option<Rect> = None;
        for run in &self.runs {
            let letters = letters_between(run, start, end);
            let (Some(first), Some(last)) = (letters.first(), letters.last()) else { continue };
            let rect = tree.bounds(&run.id, first.0, last.0 + last.1 - first.0)?;
            extent = Some(match extent {
                None => rect,
                Some(sum) if same_line(sum, rect) => union(sum, rect),
                Some(_) => return None,
            });
        }
        extent
    }
}

/// The visible characters of the run inside `[start, end)` of the field.
fn letters_between<N>(run: &Run<N>, start: usize, end: usize) -> Vec<(usize, usize)> {
    part_of(run, start, end).map(|(from, to)| letters(&run.text, from, to)).unwrap_or_default()
}

fn spaces_between<N>(run: &Run<N>, start: usize, end: usize) -> Vec<(usize, usize)> {
    part_of(run, start, end).map(|(from, to)| spaces(&run.text, from, to)).unwrap_or_default()
}

fn part_of<N>(run: &Run<N>, start: usize, end: usize) -> Option<(usize, usize)> {
    let units = run.text.encode_utf16().count();
    let (from, to) = (start.max(run.start), end.min(run.start + units));
    (from < to).then(|| (from - run.start, to - run.start))
}

/// The spaces of `[from, to)` as UTF-16 `(start, length)`, without the ends of
/// lines, which have no width.
fn spaces(text: &str, from: usize, to: usize) -> Vec<(usize, usize)> {
    let units = text.encode_utf16().enumerate().skip(from).take(to.saturating_sub(from));
    units.filter(|(_, unit)| matches!(*unit, 0x20 | 0x09 | 0xa0)).map(|(at, _)| (at, 1)).collect()
}

/// What to measure of a range: its visible characters, or its spaces when it
/// has nothing else.
pub fn measured(text: &str, from: usize, to: usize) -> Vec<(usize, usize)> {
    let letters = letters(text, from, to);
    if letters.is_empty() { spaces(text, from, to) } else { letters }
}

/// Whether `whole` has `part` at the UTF-16 offset `from`.
fn holds_part(whole: &str, from: usize, part: &str) -> bool {
    let mut units = whole.encode_utf16().skip(from);
    part.encode_utf16().all(|want| units.next() == Some(want))
}

/// The same text, whatever kind of white space it has.
pub fn same_text(a: &str, b: &str) -> bool {
    prefix(a, b) == Some(a.len())
}

/// Characters that may sit in the text without a run of their own.
fn blank(c: char) -> bool {
    c.is_whitespace() || matches!(c, '\u{200b}' | '\u{feff}' | '\u{fffc}')
}

/// Places the runs one after another. Only blank characters may be left
/// between them and after the last one; anything else means that the tree and
/// the text are not the same, and then no place can be trusted.
fn place<N>(text: &str, found: Vec<(String, bool, N)>) -> Option<Vec<Run<N>>> {
    let mut runs = Vec::with_capacity(found.len());
    let mut rest = text;
    let mut at = 0;
    for (run, marker, id) in found {
        let (mut here, mut start) = (rest, at);
        let taken = loop {
            if let Some(taken) = prefix(here, &run) {
                break Some(taken);
            }
            match here.chars().next().filter(|c| blank(*c)) {
                Some(skipped) => {
                    start += skipped.len_utf16();
                    here = &here[skipped.len_utf8()..];
                }
                None => break None,
            }
        };
        let Some(taken) = taken else {
            // A line break of the page may have no character in the text.
            if marker || run.chars().all(blank) {
                continue;
            }
            return None;
        };
        at = start + run.encode_utf16().count();
        rest = &here[taken..];
        runs.push(Run { start, text: run, id });
    }
    rest.chars().all(blank).then_some(runs)
}

/// How many bytes of `text` the run takes when `text` starts with it. Any
/// white space equals any other: editors show a space as a no-break space.
fn prefix(text: &str, run: &str) -> Option<usize> {
    let mut have = text.chars();
    for want in run.chars() {
        let c = have.next()?;
        let same = c == want || (c.is_whitespace() && want.is_whitespace());
        if !same || c.len_utf16() != want.len_utf16() {
            return None;
        }
    }
    Some(text.len() - have.as_str().len())
}

/// The visible characters of `[from, to)` as UTF-16 `(start, length)`. Marks
/// that join the character before them have no box of their own.
pub fn letters(text: &str, from: usize, to: usize) -> Vec<(usize, usize)> {
    let mut letters: Vec<(usize, usize)> = Vec::new();
    let mut at = 0;
    let mut joined = false;
    for c in text.chars() {
        let (start, length) = (at, c.len_utf16());
        at += length;
        if start < from || at > to {
            continue;
        }
        let joiner = c == '\u{200d}';
        let mark = joiner
            || unicode_normalization::char::is_combining_mark(c)
            || matches!(c, '\u{fe00}'..='\u{fe0f}' | '\u{1f3fb}'..='\u{1f3ff}');
        match letters.last_mut() {
            Some(last) if (mark || joined) && last.0 + last.1 == start => last.1 += length,
            _ if !mark && !blank(c) => letters.push((start, length)),
            _ => {}
        }
        joined = joiner;
    }
    letters
}

/// The boxes of a row of letters, one per visual line. An app answers one box
/// around everything for a range that wraps, so the ends of the lines are
/// searched for. None when an answer is missing or makes no sense.
pub fn visual_lines(
    letters: &[(usize, usize)],
    mut bounds: impl FnMut(usize, usize) -> Option<Rect>,
) -> Option<Vec<Rect>> {
    let Some(last) = letters.len().checked_sub(1) else { return Some(Vec::new()) };
    let mut span = |from: usize, to: usize| {
        let (start, (end, length)) = (letters[from].0, letters[to]);
        bounds(start, end + length - start)
    };
    let whole = span(0, last)?;
    if last == 0 {
        return Some(vec![whole]);
    }
    let mut lines = Vec::new();
    let mut from = 0;
    while from <= last && lines.len() < MAX_LINES_PER_FIX {
        let first = span(from, from)?;
        if from == 0 && whole.height <= first.height * ONE_LINE {
            return Some(vec![whole]);
        }
        // The last letter that is still on the line of the first one.
        let (mut on, mut off) = (from, last + 1);
        while off - on > 1 {
            let middle = on + (off - on) / 2;
            if same_line(first, span(middle, middle)?) { on = middle } else { off = middle }
        }
        let line = span(from, on)?;
        if line.height > first.height * ONE_LINE {
            return None;
        }
        lines.push(line);
        from = on + 1;
    }
    Some(lines)
}

fn same_line(a: Rect, b: Rect) -> bool {
    let middle = b.y + b.height / 2.0;
    middle >= a.y && middle <= a.y + a.height
}

/// Next to each other, at most a wide space apart: the cells of a table are
/// on one line too, with something else between them.
fn touches(a: Rect, b: Rect) -> bool {
    let gap = (b.x - (a.x + a.width)).max(a.x - (b.x + b.width));
    gap <= a.height.max(b.height)
}

fn union(a: Rect, b: Rect) -> Rect {
    let (x, y) = (a.x.min(b.x), a.y.min(b.y));
    Rect { x, y, width: (a.x + a.width).max(b.x + b.width) - x, height: (a.y + a.height).max(b.y + b.height) - y }
}

/// Runs the clock of a walk.
pub fn stopwatch() -> impl FnMut() -> Duration {
    let started = Instant::now();
    move || started.elapsed()
}

#[cfg(test)]
#[path = "text_runs_tests.rs"]
mod tests;
