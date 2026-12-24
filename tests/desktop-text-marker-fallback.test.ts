import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

const MACOS_RS = join(
  __dirname,
  "../desktop/src-tauri/src/platform/macos.rs",
);
const PROBE_RS = join(__dirname, "../desktop/src-tauri/src/auto_check/probe.rs");
const RUNTIME_RS = join(
  __dirname,
  "../desktop/src-tauri/src/auto_check/runtime.rs",
);
const FIXTURE_PATH = join(
  __dirname,
  "fixtures/desktop-text-markers/chromium-contenteditable.json",
);
const temporaryDirs: string[] = [];

type GeometryCase = {
  name: string;
  text?: string;
  pattern?: string;
  repeat?: number;
  start: number;
  length: number;
  rect: { x: number; y: number; width: number; height: number };
};

function extractRustFunction(source: string, name: string): string | null {
  const signatures = [
    `pub fn ${name}<`,
    `pub fn ${name}(`,
    `fn ${name}<`,
    `fn ${name}(`,
  ];
  const start = signatures
    .map((signature) => source.indexOf(signature))
    .filter((index) => index >= 0)
    .sort((left, right) => left - right)[0] ?? -1;
  if (start < 0) {
    return null;
  }
  const open = source.indexOf("{", start);
  if (open < 0) {
    throw new Error(`production function has no body: ${name}`);
  }
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === "{") {
      depth += 1;
    } else if (source[index] === "}") {
      depth -= 1;
      if (depth === 0) {
        return source.slice(start, index + 1);
      }
    }
  }
  throw new Error(`production function is not closed: ${name}`);
}

function functionBody(source: string, name: string): string {
  const found = extractRustFunction(source, name);
  if (!found) {
    throw new Error(`production function not found: ${name}`);
  }
  return found;
}

function fallbackStub(): string {
  return `fn marker_bounds_for_range<T, R>(
    _document_offset: usize,
    _start: usize,
    _length: usize,
    _marker_for_index: impl FnMut(usize) -> Option<T>,
    _index_for_marker: impl FnMut(&T) -> Option<usize>,
    _range_for_unordered: impl FnMut(&T, &T) -> Option<R>,
    _bounds_for_marker_range: impl FnMut(R) -> Option<Rect>,
) -> Option<Rect> {
    None
}`;
}

function rustCase(testCase: GeometryCase, fieldStartDocumentIndex: number): string {
  const text = testCase.text ?? testCase.pattern!.repeat(testCase.repeat!);
  const end = testCase.start + testCase.length;
  const documentStart = fieldStartDocumentIndex + testCase.start;
  const documentEnd = fieldStartDocumentIndex + end;
  const rustFloat = (value: number) =>
    Number.isInteger(value) ? `${value}.0` : String(value);
  const x = rustFloat(testCase.rect.x);
  const y = rustFloat(testCase.rect.y);
  const width = rustFloat(testCase.rect.width);
  const height = rustFloat(testCase.rect.height);
  return `
#[test]
fn fixture_${testCase.name}() {
    let text_units = ${text.length}usize;
    let field_marker_range = (${fieldStartDocumentIndex}usize, ${fieldStartDocumentIndex + text.length}usize);
    let document_start = field_start_offset(
        &field_marker_range,
        |range| Some(range.0),
        |marker| Some(*marker),
    ).expect("the field start marker must map to a document index");
    assert_eq!(document_start, ${fieldStartDocumentIndex}usize);
    let start = ${testCase.start}usize;
    let end = start + ${testCase.length}usize;
    assert_eq!(text_units, ${text.length}usize);
    assert!(end <= text_units);
    let mut asked = Vec::new();
    let rect = marker_bounds_for_range(
        document_start,
        start,
        end - start,
        |index| { asked.push(index); Some(index) },
        |marker| Some(*marker),
        |start_marker, end_marker| Some((*start_marker, *end_marker)),
        |range| {
            assert_eq!(range, (document_start + start, document_start + end));
            Some(Rect { x: ${x}, y: ${y}, width: ${width}, height: ${height} })
        },
    );
    assert_eq!(rect, Some(Rect { x: ${x}, y: ${y}, width: ${width}, height: ${height} }));
    assert_eq!(asked, vec![${documentStart}usize, ${documentEnd}usize]);
}`;
}

function rustReplay(): string {
  const source = readFileSync(MACOS_RS, "utf8");
  const probe = readFileSync(PROBE_RS, "utf8");
  const fixture = JSON.parse(readFileSync(FIXTURE_PATH, "utf8")) as {
    contenteditable: { role: string; hasAXBoundsForRange: boolean; fieldStartDocumentIndex: number; parameterizedAttributes: string[] };
    withoutMarkers: { parameterizedAttributes: string[] };
    cases: GeometryCase[];
  };
  expect(fixture.contenteditable.role).toBe("AXGroup");
  expect(fixture.contenteditable.hasAXBoundsForRange).toBe(false);
  expect(fixture.contenteditable.fieldStartDocumentIndex).toBe(37);
  expect(fixture.withoutMarkers.parameterizedAttributes).toEqual([]);
  const longCase = fixture.cases.find((testCase) => testCase.name === "long_2500")!;
  expect(longCase.pattern!.repeat(longCase.repeat!)).toHaveLength(2500);
  const helper = extractRustFunction(source, "marker_bounds_for_range") ?? fallbackStub();
  const fieldStartOffset = extractRustFunction(source, "field_start_offset") ?? `
fn field_start_offset<R, M>(
    _field_marker_range: &R,
    _start_marker_for_range: impl FnMut(&R) -> Option<M>,
    _index_for_marker: impl FnMut(&M) -> Option<usize>,
) -> Option<usize> {
    None
}`;
  const formatter = extractRustFunction(probe, "parameterized_attribute_names_line") ?? `
fn parameterized_attribute_names_line(_names: &[String]) -> String { String::new() }
`;
  const dedupe = extractRustFunction(probe, "should_log_parameterized_names_once") ?? `
fn should_log_parameterized_names_once(_reported: &mut std::collections::HashSet<u64>, _token: u64) -> bool { true }
`;
  const noMarkers = `
#[test]
fn unsupported_markers_return_no_rectangle() {
    let mut calls = 0;
    let rect = marker_bounds_for_range(
        0,
        0,
        4,
        |_| { calls += 1; None::<usize> },
        |_| Some(0),
        |_, _| Some(()),
        |_| Some(Rect { x: 10.0, y: 20.0, width: 30.0, height: 18.0 }),
    );
    assert_eq!(rect, None, "unsupported marker APIs must not manufacture positions");
    assert_eq!(calls, 1);
}`;
  const inconsistentMarkers = `
#[test]
fn inconsistent_marker_round_trip_returns_no_rectangle() {
    let mut bounds_calls = 0;
    let rect = marker_bounds_for_range(
        100,
        7,
        3,
        Some,
        |marker| Some(*marker + 1),
        |_, _| Some(()),
        |_| { bounds_calls += 1; Some(Rect { x: 10.0, y: 20.0, width: 30.0, height: 18.0 }) },
    );
    assert_eq!(rect, None, "mismatched UTF-16 indices must fail closed");
    assert_eq!(bounds_calls, 0, "unverified markers must not produce geometry");
}

#[test]
fn overflowed_marker_range_returns_no_rectangle() {
    let mut marker_calls = 0;
    let rect = marker_bounds_for_range(
        usize::MAX,
        1,
        1,
        |_| { marker_calls += 1; Some(()) },
        |_| None,
        |_, _| Some(()),
        |_| Some(Rect { x: 10.0, y: 20.0, width: 30.0, height: 18.0 }),
    );
    assert_eq!(rect, None);
    assert_eq!(marker_calls, 0, "overflow must be rejected before querying AX");
}`;
  const fieldStartRegression = `
#[test]
fn field_start_after_37_document_units_offsets_local_range() {
    let field_marker_range = (${fixture.contenteditable.fieldStartDocumentIndex}usize, ${fixture.contenteditable.fieldStartDocumentIndex + 100}usize);
    let document_offset = field_start_offset(
        &field_marker_range,
        |range| Some(range.0),
        |marker| Some(*marker),
    ).expect("the field start marker must map to a document index");
    let mut asked = Vec::new();
    let rect = marker_bounds_for_range(
        document_offset,
        10,
        3,
        |index| { asked.push(index); Some(index) },
        |marker| Some(*marker),
        |start_marker, end_marker| Some((*start_marker, *end_marker)),
        |_| Some(Rect { x: 10.0, y: 20.0, width: 26.0, height: 18.0 }),
    );
    assert_eq!(rect, Some(Rect { x: 10.0, y: 20.0, width: 26.0, height: 18.0 }));
    assert_eq!(asked, vec![${fixture.contenteditable.fieldStartDocumentIndex + 10}usize, ${fixture.contenteditable.fieldStartDocumentIndex + 13}usize]);
}`;
  const namesOnly = `
#[test]
fn parameterized_diagnostic_contains_only_sorted_attribute_names() {
    let names = vec![
        String::from("AXTextMarkerForIndex"),
        String::from("AXBoundsForTextMarkerRange"),
        String::from("arbitrary text"),
        String::from("AXInvalid\\nvalue"),
    ];
    assert_eq!(
        parameterized_attribute_names_line(&names),
        "[gloss] probe-parameterized-attributes names=AXBoundsForTextMarkerRange,AXTextMarkerForIndex",
    );
}`;
  const deduped = `
#[test]
fn attribute_diagnostic_is_emitted_once_per_field_token() {
    let mut reported = std::collections::HashSet::new();
    assert!(should_log_parameterized_names_once(&mut reported, 17));
    assert!(!should_log_parameterized_names_once(&mut reported, 17));
    assert!(should_log_parameterized_names_once(&mut reported, 18));
}`;
  return `
use std::collections::{BTreeSet, HashSet};

#[derive(Debug, Clone, Copy, PartialEq)]
struct Rect { x: f64, y: f64, width: f64, height: f64 }

${helper}

${fieldStartOffset}

${formatter}

${dedupe}

${fixture.cases.map((testCase) => rustCase(testCase, fixture.contenteditable.fieldStartDocumentIndex)).join("\n")}

${noMarkers}

${inconsistentMarkers}

${fieldStartRegression}

${namesOnly}

${deduped}
`;
}

afterEach(() => {
  while (temporaryDirs.length > 0) {
    rmSync(temporaryDirs.pop()!, { recursive: true, force: true });
  }
});

function rustcPresent(): boolean {
  try {
    execFileSync("rustc", ["--version"], { stdio: "pipe", timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

// Rust is needed only for the Mac app, so a checkout without it skips this
// replay. In CI a missing compiler must fail loudly instead.
it.skipIf(!process.env.CI && !rustcPresent())("maps contenteditable UTF-16 ranges through text markers", () => {
  const temporaryDir = mkdtempSync(join(tmpdir(), "gloss-text-marker-replay-"));
  temporaryDirs.push(temporaryDir);
  const sourcePath = join(temporaryDir, "replay.rs");
  const binaryPath = join(temporaryDir, "replay");
  writeFileSync(sourcePath, rustReplay());
  execFileSync("rustc", ["--edition=2024", "--test", sourcePath, "-o", binaryPath], {
    encoding: "utf8",
    stdio: "pipe",
  });
  execFileSync(binaryPath, [], { stdio: "inherit" });
});

it("uses marker rectangles as the no-guess fallback for probe and underline geometry", () => {
  const macos = readFileSync(MACOS_RS, "utf8");
  const runtime = readFileSync(RUNTIME_RS, "utf8");
  const bounds = functionBody(macos, "bounds_for_range");
  const markers = functionBody(macos, "marker_bounds_for_range");
  const markerAdapter = functionBody(macos, "marker_bounds_for_element");
  const probe = functionBody(runtime, "probe_focus");
  expect(bounds).toContain("marker_bounds_for_element");
  expect(markerAdapter).toContain("marker_bounds_for_range");
  expect(markerAdapter).toContain("field_start_offset");
  expect(markerAdapter).toContain("AXTextMarkerRangeForUIElement");
  expect(markerAdapter).toContain("AXTextMarkerForIndex");
  expect(macos).toContain("pub fn field_start_offset");
  expect(markerAdapter).toContain("range.start_marker()");
  expect(markerAdapter).not.toContain('copy_attribute(element, "AXStartTextMarker")');
  expect(markers).toContain("document_offset.checked_add");
  for (const name of [
    "AXTextMarkerForIndex",
    "AXIndexForTextMarker",
    "AXTextMarkerRangeForUnorderedTextMarkers",
    "AXBoundsForTextMarkerRange",
  ]) {
    expect(macos).toContain(`"${name}"`);
  }
  expect(probe).toContain("geometry::bounds_for_range");
  // Underlines take one box per visual line, with the same marker fallback.
  expect(runtime).toContain("geometry::Pass::new(&field)");
  expect(functionBody(macos, "marker_lines")).toContain("marker_bounds_for_element");
  // A marker range counts only when it holds the text of the field.
  expect(markerAdapter).toContain("AXStringForTextMarkerRange");
  expect(probe).toContain("log_parameterized_attribute_names_once");
  expect(runtime).toContain("geometry::parameterized_attribute_names(field)");
});
