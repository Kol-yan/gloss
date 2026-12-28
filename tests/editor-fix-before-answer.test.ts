import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("react", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  ...(await import("./helpers/react-shim")).reactShim,
}));

import type { Suggestion } from "@/shared/contracts";
import type { CheckBatch } from "@/shared/writing/check-pipeline";
import { editorScreen, startTestClock } from "./helpers/editor-screen-harness";

let editor: ReturnType<typeof editorScreen> | null = null;

beforeEach(() => { startTestClock(); });
afterEach(() => {
  editor?.close();
  editor = null;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const goed = async (text: string): Promise<Suggestion[]> => {
  const start = text.indexOf("goed");
  return start < 0 ? [] : [{
    id: "local-goed", category: "error", source: "local", start, end: start + 4,
    original: "goed", replacement: "went", reason: "", meaningChange: false, meaning: null,
  }];
};

const checker = (answer: () => Promise<void>) => {
  const sent: string[] = [];
  const checkSentences = async (batch: CheckBatch) => {
    sent.push(...batch.sentences);
    await answer();
    const at = batch.text.indexOf("he like");
    return { ok: true as const, suggestions: at < 0 ? [] : [{
      id: "ai-like", category: "error" as const, source: "ai" as const, start: at + 3, end: at + 7,
      original: "like", replacement: "likes", reason: "", meaningChange: false, meaning: null,
    }] };
  };
  return { sent, checkSentences };
};
const accept = (kind: string) => editor!.act(() => kind === "one fix"
  ? editor!.rail().onApply("local-goed") : editor!.rail().onFixAll!());

it.each(["nothing", "one fix", "all fixes"])("still sends a sentence to the AI after the person accepted %s before the check began", async (kind) => {
  const { sent, checkSentences } = checker(async () => undefined);
  editor = editorScreen({ checkLocal: goed, checkSentences });
  // Without a full stop the sentence waits for the longer pause.
  editor.type("She goed to school and he like it");
  await editor.wait(600);
  expect(sent).toHaveLength(0);
  expect(editor.rail().suggestions).toHaveLength(1);
  if (kind !== "nothing") accept(kind);
  const checked = `She ${kind === "nothing" ? "goed" : "went"} to school and he like it`;
  expect(editor.text()).toBe(checked);
  editor.placeCaret(editor.text().length);
  editor.type("\nHe is home.");
  await editor.wait(4000);
  expect(sent).toEqual([checked, "He is home."]);
  expect(editor.rail().suggestions.some((item) => item.replacement === "likes")).toBe(true);
});

it.each(["one fix", "all fixes"])("keeps the answer of the AI when the person accepts %s while the check runs", async (kind) => {
  let answer: () => void = () => undefined;
  const { sent, checkSentences } = checker(() => new Promise<void>((resolve) => { answer = resolve; }));
  editor = editorScreen({ checkLocal: goed, checkSentences });
  editor.type("She goed to school and he like it.");
  await editor.wait(700);
  expect(sent).toHaveLength(1);
  accept(kind);
  answer();
  await editor.wait(3000);
  expect(editor.text()).toBe("She went to school and he like it.");
  // Shown for the corrected sentence, without a second paid request.
  expect(editor.rail().suggestions.map((item) => item.replacement)).toEqual(["likes"]);
  expect(sent).toHaveLength(1);
});
