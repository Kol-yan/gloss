import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("react", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  ...(await import("./helpers/react-shim")).reactShim,
}));

import { MAX_TEXT_LENGTH } from "@/shared/contracts";
import { editorScreen, startTestClock } from "./helpers/editor-screen-harness";

let editor: ReturnType<typeof editorScreen> | null = null;

beforeEach(() => { startTestClock(); });
afterEach(() => {
  editor?.close();
  editor = null;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("keeps the person's own text when dictated words do not fit", async () => {
  const end = "The very last sentence.";
  const text = `${"word ".repeat((MAX_TEXT_LENGTH - end.length - 20) / 5 | 0)}${end}`;
  editor = editorScreen({ initialText: text, dictate: async () => ({ ok: true as const, text: "" }) });
  editor.placeCaret(5);
  const said = editor.dictated("these spoken words are much longer than the room that is left in the text");
  expect(editor.text().length).toBeLessThanOrEqual(MAX_TEXT_LENGTH);
  expect(editor.text().endsWith(end)).toBe(true);
  // Whole words that still fit go in, and the button says that some did not.
  expect(editor.text().startsWith("word these spoken words ")).toBe(true);
  expect(said).toContain("Not all dictated words fit");
});

it("adds nothing to a full text and says so, and says nothing when all words fit", async () => {
  editor = editorScreen({ initialText: "word ".repeat(MAX_TEXT_LENGTH / 5), dictate: async () => ({ ok: true as const, text: "" }) });
  const full = editor.text();
  editor.placeCaret(5);
  expect(editor.dictated("hello there")).toContain("Not all dictated words fit");
  expect(editor.text()).toBe(full);
  editor.close();
  // Exactly the room that is left, with the space in between.
  editor = editorScreen({ initialText: "a".repeat(MAX_TEXT_LENGTH - 6), dictate: async () => ({ ok: true as const, text: "" }) });
  editor.placeCaret(MAX_TEXT_LENGTH - 6);
  expect(editor.dictated("hello")).toBeFalsy();
  expect(editor.text().endsWith("a hello")).toBe(true);
  expect(editor.text()).toHaveLength(MAX_TEXT_LENGTH);
});
