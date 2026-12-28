//! Replays recorded editor trees (`tests/fixtures/text-runs`) through the walk
//! and the measuring that run on live apps.

use serde::Deserialize;

use super::*;
use crate::auto_check::{probe, underlines};

#[derive(Deserialize, Clone)]
struct Recorded {
    #[serde(default)]
    text: Option<String>,
    /// `[start, end, x, y, width, height]` of each visual line.
    #[serde(default)]
    lines: Vec<[f64; 6]>,
    #[serde(default)]
    children: Vec<Recorded>,
}

#[derive(Deserialize)]
struct Page {
    value: String,
    /// The part of the field on screen, when the page scrolls it.
    #[serde(default)]
    visible: Option<[f64; 4]>,
    children: Vec<Recorded>,
}

/// A recorded tree that counts what it is asked for.
#[derive(Default)]
struct Replay {
    nodes: Vec<Recorded>,
    opened: usize,
    asked: usize,
}

impl Replay {
    fn roots(&mut self, children: Vec<Recorded>) -> Vec<usize> {
        let first = self.nodes.len();
        self.nodes.extend(children);
        (first..self.nodes.len()).collect()
    }
}

impl Tree for Replay {
    type Id = usize;

    fn open(&mut self, id: &usize) -> Node<usize> {
        self.opened += 1;
        let node = self.nodes[*id].clone();
        match node.text {
            Some(text) => Node::Run { text, marker: false },
            None => Node::Group(self.roots(node.children)),
        }
    }

    /// One box around the whole range, as a browser answers it. The recorded
    /// font is monospaced, so a line is divided evenly.
    fn bounds(&mut self, id: &usize, start: usize, length: usize) -> Option<Rect> {
        self.asked += 1;
        let end = start + length;
        let mut boxes = self.nodes[*id].lines.iter().filter_map(|&[from, to, x, y, width, height]| {
            let (a, b) = (start.max(from as usize), end.min(to as usize));
            let letter = width / (to - from);
            (a < b).then(|| Rect { x: x + (a as f64 - from) * letter, y, width: (b - a) as f64 * letter, height })
        });
        let first = boxes.next()?;
        Some(boxes.fold(first, union))
    }
}

fn page(json: &str) -> Page {
    serde_json::from_str(json).expect("a recorded page")
}

fn wrapped() -> Page {
    page(include_str!("../../tests/fixtures/text-runs/wrapped.json"))
}

fn chat() -> Page {
    page(include_str!("../../tests/fixtures/text-runs/chat.json"))
}

fn long() -> Page {
    page(include_str!("../../tests/fixtures/text-runs/long.json"))
}

fn runs(page: &Page) -> (Replay, Result<Runs<usize>, Refusal>) {
    let mut tree = Replay::default();
    let roots = tree.roots(page.children.clone());
    let runs = Runs::collect(&mut tree, roots, &page.value, || Duration::ZERO);
    (tree, runs)
}

fn find(text: &str, phrase: &str) -> (usize, usize) {
    let at = text[..text.find(phrase).expect("the phrase is in the text")].encode_utf16().count();
    (at, at + phrase.encode_utf16().count())
}

/// Every letter whose box lies above one of the lines, in reading order.
fn letters_above(page: &Page, lines: &[Rect]) -> String {
    let (mut tree, runs) = runs(page);
    let mut found = String::new();
    for run in &runs.expect("the tree is readable").runs {
        let units: Vec<u16> = run.text.encode_utf16().collect();
        for (at, length) in letters(&run.text, 0, units.len()) {
            let letter = tree.bounds(&run.id, at, length).expect("every letter was recorded");
            let (x, y) = (letter.x + letter.width / 2.0, letter.y + letter.height / 2.0);
            let above = |line: &Rect| x > line.x && x < line.x + line.width && y > line.y && y < line.y + line.height;
            if lines.iter().any(above) {
                found.push_str(&String::from_utf16_lossy(&units[at..at + length]));
            }
        }
    }
    found
}

fn no_blanks(text: &str) -> String {
    text.split_whitespace().collect()
}

#[test]
fn a_phrase_that_wraps_is_underlined_on_both_lines_and_nothing_else_is() {
    let page = wrapped();
    // Inside one run, across three runs, and one word cut in the middle.
    for (phrase, count) in [
        ("going to discuss", 2),
        ("we was going to discuss about", 2),
        ("plan for the office", 2),
        ("averyveryverylongwordthatdoesnotfitintooneline", 2),
        ("day and he like it", 2),
        ("discuss about the", 1),
        ("team", 1),
    ] {
        let (mut tree, runs) = runs(&page);
        let (start, end) = find(&page.value, phrase);
        let lines = runs.expect("the tree is readable").lines(&mut tree, start, end).expect(phrase);
        assert_eq!(lines.len(), count, "{phrase}");
        assert_eq!(letters_above(&page, &lines), no_blanks(phrase));

        let screen = Rect { x: 0.0, y: 0.0, width: 900.0, height: 700.0 };
        let fix = underlines::Fix::new(start, end).expect("a range");
        let drawn = underlines::layout(&[fix], page.value.len(), Some(screen), |_| lines.clone());
        assert_eq!(drawn.lines.len(), count, "one underline for each line of {phrase}");
    }
}

#[test]
fn a_range_over_two_paragraphs_is_underlined_in_both() {
    let page = wrapped();
    let (mut tree, runs) = runs(&page);
    let (start, _) = find(&page.value, "kitchen.");
    let (_, end) = find(&page.value, "She go");
    let lines = runs.unwrap().lines(&mut tree, start, end).expect("both parts have a place");
    assert_eq!(letters_above(&page, &lines), "kitchen.Shego");
}

#[test]
fn a_long_text_read_in_part_gets_the_lines_of_the_right_words() {
    let page = long();
    assert!(page.value.len() > 20_000);
    let (from, _) = find(&page.value, "Item 200:");
    let part = &page.value[from..from + 4_000];
    let text = whole_text(part, Some(from), || Some(page.value.clone())).expect("the part is at its place");
    let mut tree = Replay::default();
    let roots = tree.roots(page.children.clone());
    let runs = Runs::collect(&mut tree, roots, &text, || Duration::ZERO).expect("the tree is readable");
    let (start, end) = find(part, "Item 210: she have went to the market");
    let lines = runs.lines(&mut tree, from + start, from + end).expect("the words have a place");
    assert_eq!(letters_above(&page, &lines), "Item210:shehavewenttothemarket");
}

#[test]
fn a_part_that_moved_is_noticed() {
    assert!(holds_part("a\u{1f600}bcd", 3, "bc"));
    assert!(!holds_part("a\u{1f600}bcd", 2, "bc"));
    assert!(!holds_part("abc", 2, "cd"), "the text got shorter");
    let read = |whole: &str| whole_text("go home", Some(4), || Some(whole.to_owned())).map(|text| text.into_owned());
    assert_eq!(read("She go home."), Ok("She go home.".to_owned()));
    assert_eq!(read("Now she go home."), Err(Refusal::TextMoved));
    assert_eq!(whole_text("go", Some(4), || None), Err(Refusal::TextMoved));
    assert_eq!(whole_text("go", None, || panic!("a short text is not read twice")), Ok("go".into()));
}

#[test]
fn a_refused_tree_is_not_walked_again_at_every_letter() {
    let ms = Duration::from_millis;
    assert!(still_answers(None, true, ms(100)));
    assert!(!still_answers(None, true, ms(300)), "the next pass walks again");
    assert!(!still_answers(None, false, ms(100)), "the text changed");
    assert!(still_answers(Some(Refusal::TooManyNodes), false, ms(4_000)));
    assert!(still_answers(Some(Refusal::TooSlow), false, ms(4_000)));
    assert!(!still_answers(Some(Refusal::TooSlow), false, ms(6_000)));
    assert!(!still_answers(Some(Refusal::TextDiffers), false, ms(100)));
}

#[test]
fn a_refusal_is_logged_with_its_reason_and_sizes_only() {
    assert_eq!(
        Refusal::TextDiffers.log_line(30_578, true, Duration::from_millis(41)),
        "[gloss] lines-refused reason=runs-differ-from-text mode=badge-only units=30578 part=true ms=41"
    );
    let all =
        [Refusal::TooManyNodes, Refusal::TooSlow, Refusal::TextDiffers, Refusal::TextMoved].map(|reason| reason.code());
    assert_eq!(all.iter().collect::<std::collections::HashSet<_>>().len(), all.len());
}

#[test]
fn a_tree_that_differs_from_the_text_gives_no_lines_at_all() {
    let mut page = wrapped();
    page.value = page.value.replace("Short one.", "Short two.");
    assert_eq!(runs(&page).1.err(), Some(Refusal::TextDiffers));
    let mut page = wrapped();
    page.value.push_str(" And a line the tree does not have.");
    assert_eq!(runs(&page).1.err(), Some(Refusal::TextDiffers));
    let mut page = wrapped();
    page.children.clear();
    assert_eq!(runs(&page).1.err(), Some(Refusal::NoRuns));
}

/// A fix can be a space too many.
#[test]
fn a_range_of_spaces_only_has_a_line() {
    let page = wrapped();
    let (start, _) = find(&page.value, " yesterday");
    let (mut tree, runs) = runs(&page);
    let lines = runs.unwrap().lines(&mut tree, start, start + 1).expect("the space has a place");
    assert_eq!(lines.len(), 1);
    assert!(lines[0].width > 0.0 && lines[0].width < 10.0);
    assert_eq!(measured("a  b\n", 1, 3), vec![(1, 1), (2, 1)]);
    assert_eq!(measured("a  b\n", 1, 4), vec![(3, 1)]);
    assert_eq!(measured("a\n", 1, 2), vec![], "the end of a line has no width");
}

#[test]
fn a_missing_answer_gives_no_line_for_the_whole_phrase() {
    let page = wrapped();
    let (start, end) = find(&page.value, "going to discuss about");
    let (mut tree, runs) = runs(&page);
    let runs = runs.unwrap();
    for node in &mut tree.nodes {
        if node.text.as_deref().is_some_and(|text| text.starts_with(" about")) {
            node.lines.clear();
        }
    }
    assert_eq!(runs.lines(&mut tree, start, end), None);
}

#[test]
fn a_field_with_a_huge_tree_is_given_up_after_a_fixed_number_of_nodes() {
    let mut page = long();
    let once = page.children.clone();
    for _ in 0..9 {
        page.children.extend(once.clone());
    }
    let (tree, runs) = runs(&page);
    assert_eq!(runs.err(), Some(Refusal::TooManyNodes));
    assert_eq!(tree.opened, MAX_NODES);
}

#[test]
fn a_slow_tree_is_given_up_in_time() {
    let page = long();
    let mut tree = Replay::default();
    let roots = tree.roots(page.children.clone());
    let mut clock = Duration::ZERO;
    let runs = Runs::collect(&mut tree, roots, &page.value, || {
        clock += Duration::from_millis(10);
        clock
    });
    assert_eq!(runs.err(), Some(Refusal::TooSlow));
    assert_eq!(tree.opened, 20);
}

#[test]
fn a_pass_ends_at_its_number_of_requests_or_its_time() {
    let mut budget = Budget::default();
    assert!((0..MAX_BOUNDS).all(|_| budget.take(1, Duration::ZERO)));
    assert!(!budget.take(1, Duration::ZERO));
    assert_eq!(budget.asked, MAX_BOUNDS);
    let mut budget = Budget::default();
    assert!(budget.take(8, MAX_PASS));
    assert!(!budget.take(1, MAX_PASS + Duration::from_millis(1)), "a slow app does not hold the reader");
}

/// The size of one pass over the long page: one walk, then sixty fixes.
#[test]
fn a_pass_over_the_long_page_stays_small() {
    let page = long();
    let started = Instant::now();
    let (mut tree, runs) = runs(&page);
    let runs = runs.expect("the tree is readable");
    let walked = started.elapsed();
    let mut from = 0;
    for _ in 0..underlines::MAX_FIXES {
        let at = from + page.value[from..].find("have went").expect("enough fixes");
        assert!(runs.lines(&mut tree, at, at + "have went".len()).is_some());
        from = at + 1;
    }
    println!(
        "long page: {} units, {} nodes, {} rectangles, walk {walked:?}, pass {:?}",
        page.value.len(),
        tree.opened,
        tree.asked,
        started.elapsed()
    );
    assert!(tree.opened < MAX_NODES, "{} nodes", tree.opened);
    assert!(tree.asked <= MAX_BOUNDS, "{} rectangles", tree.asked);
}

#[test]
fn runs_are_placed_across_paragraphs_and_wide_characters() {
    let starts = |text: &str, runs: &[&str]| {
        let found = runs.iter().map(|run| (run.to_string(), false, ())).collect();
        place(text, found).map(|runs| runs.iter().map(|run| run.start).collect::<Vec<_>>())
    };
    assert_eq!(starts("Hi \u{1f44b}\n\nshe go", &["Hi \u{1f44b}", "she ", "go"]), Some(vec![0, 7, 11]));
    assert_eq!(starts("a\u{a0}b", &["a b"]), Some(vec![0]));
    assert_eq!(starts("she go", &["Write a message"]), None);
    assert_eq!(starts("one two", &["two"]), None);
    assert_eq!(starts("one two", &["one"]), None, "the rest of the text has no run");
}

#[test]
fn a_list_marker_may_be_missing_in_the_text() {
    let list = |text: &str| {
        let found = [("1. ", true), ("She go", false), ("2. ", true), ("He go", false)];
        place(text, found.iter().map(|(run, marker)| (run.to_string(), *marker, ())).collect())
            .map(|runs| runs.iter().map(|run| (run.start, run.text.clone())).collect::<Vec<_>>())
    };
    assert_eq!(list("She go\nHe go"), Some(vec![(0, "She go".into()), (7, "He go".into())]));
    assert_eq!(list("1. She go\n2. He go").map(|runs| runs.len()), Some(4));
}

#[test]
fn joined_marks_belong_to_the_letter_before_them() {
    assert_eq!(letters("e\u{301} a", 0, 4), vec![(0, 2), (3, 1)]);
    assert_eq!(letters("\u{1f469}\u{200d}\u{1f467}!", 0, 6), vec![(0, 5), (5, 1)]);
    assert_eq!(letters("one two", 4, 7), vec![(4, 1), (5, 1), (6, 1)]);
}

#[test]
fn table_cells_on_one_line_are_not_joined() {
    let cell = |x: f64| Recorded {
        text: Some("cell".into()),
        lines: vec![[0.0, 4.0, x, 10.0, 40.0, 18.0]],
        children: Vec::new(),
    };
    let page = Page { value: "cell\ncell".into(), visible: None, children: vec![cell(10.0), cell(300.0)] };
    let (mut tree, runs) = runs(&page);
    let runs = runs.unwrap();
    assert_eq!(runs.lines(&mut tree, 0, 9).map(|lines| lines.len()), Some(2));
    assert_eq!(runs.extent(&mut tree, 0, 9).map(|rect| rect.width), Some(330.0));
}

/// The questions the reader asks a field before it draws, answered by the
/// recorded page: the letter at the caret, a word, then the level.
fn level_of(page: &Page, caret: usize) -> (probe::Reading, probe::Verdict) {
    let [x, y, width, height] = page.visible.expect("a scrolled field");
    let units = page.value.encode_utf16().count();
    let (mut tree, runs) = runs(page);
    let runs = runs.expect("the tree is readable");
    let mut ask = |range: Option<(usize, usize)>| match range {
        None => probe::Asked::NotAsked,
        Some((start, end)) => runs.extent(&mut tree, start, end).map_or(probe::Asked::Missing, probe::Asked::Got),
    };
    let reading = probe::Reading {
        text_role: true,
        text_units: Some(units),
        visible: Some(Rect { x, y, width, height }),
        caret: ask(probe::caret_probe_range(&page.value, caret)),
        word: ask(probe::probe_word(&page.value, Some(caret), 0, units)),
        screens: vec![Rect { x: 0.0, y: 0.0, width: 900.0, height: 700.0 }],
    };
    (reading.clone(), probe::judge(&reading))
}

#[test]
fn a_chat_field_has_lines_wherever_the_caret_is() {
    let page = chat();
    let units = page.value.encode_utf16().count();
    assert!(page.value.ends_with(' '), "a space was typed last");
    for caret in 0..=units {
        let (reading, verdict) = level_of(&page, caret);
        assert_ne!(verdict, probe::Verdict::Level(probe::Level::B), "caret {caret}: {reading:?}");
    }
    assert_eq!(level_of(&page, units).1, probe::Verdict::Level(probe::Level::A));
}

#[test]
fn a_chat_field_is_underlined_under_the_right_words_only() {
    let page = chat();
    let [x, y, width, height] = page.visible.expect("a scrolled field");
    let visible = Rect { x, y, width, height };
    let phrases = ["Old line 0 have", "I has", "question about the plan and she have", "it are"];
    let fixes: Vec<_> = phrases
        .iter()
        .map(|phrase| find(&page.value, phrase))
        .map(|(start, end)| underlines::Fix::new(start, end).expect("a range"))
        .collect();
    let (mut tree, runs) = runs(&page);
    let runs = runs.expect("the tree is readable");
    let mut boxes = Vec::new();
    let drawn = underlines::layout(&fixes, page.value.encode_utf16().count(), Some(visible), |fix| {
        let lines = runs.lines(&mut tree, fix.start, fix.end).expect("every phrase has a place");
        boxes.push(lines.clone());
        lines
    });
    for (phrase, lines) in phrases.iter().zip(&boxes) {
        assert_eq!(letters_above(&page, lines), no_blanks(phrase));
    }
    let drawn_for = |fix: usize| drawn.lines.iter().filter(|line| line.fix == fix).count();
    assert_eq!([0, 1, 2, 3].map(drawn_for), [0, 1, 2, 1], "the scrolled line has none, the wrapped one two");
    assert_eq!(drawn.rejected, 0, "a scrolled line is no wrong answer of the app");
}
