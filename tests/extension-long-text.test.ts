import { describe, expect, it } from "vitest";
import { markDismissedFindings, writeDismissedFindings } from "../extension/lib/dismissals.mjs";
import { localParts, type LocalPart } from "../src/shared/writing/local-parts";
import { Deferred, harness, type Message } from "./helpers/writing-controller-harness";

const LINE = "We talked about the plan for the summer with everybody in the office.";
const paragraphs = (count: number, wrong: readonly number[] = []) => Array.from({ length: count }, (_, index) =>
  `${LINE} ${wrong.includes(index) ? `Here is somthing number ${index}.` : `Here is part number ${index}.`}`).join("\n");

const findings = (text: string) => [...text.matchAll(/somthing/gu)].map(({ index }) => ({
  id: `local-${index}`, source: "local", category: "error", start: index, end: index + 8,
  original: "somthing", replacement: "something", candidates: ["something"], reason: "", meaningChange: false,
}));

function page(kind: "textarea" | "editable" = "textarea") {
  const h = harness({ fieldKind: kind, geometryRects: true, identity: null, localSuggestions: findings });
  const asked = () => h.messages.filter((message) => message.type === "local-check").map((message) => String(message.text));
  const shown = () => h.panel.model?.compactItems.map((item: Message) => item.suggestion.start as number) ?? [];
  return { h, asked, shown };
}
const places = (text: string) => findings(text).map(({ start }) => start);

describe("a long text on this device", () => {
  it("is checked from the first line to the last, wherever the caret is", async () => {
    const text = paragraphs(300, [0, 150, 299]);
    expect(text.length).toBeGreaterThan(25_000);
    const { h, asked, shown } = page();
    h.field(text);
    await h.advance(2_000);
    await h.advance(16);
    expect(shown()).toEqual(places(text));
    expect(asked().every((part) => part.length <= 6_000)).toBe(true);
    // Every character once.
    expect(asked().reduce((sum, part) => sum + part.length, 0)).toBe(text.length);
  });

  it("is checked also while a part of it is selected", async () => {
    const text = paragraphs(200, [3, 190]);
    const { h, shown } = page();
    h.fieldApi.selectionOffset = () => null;
    h.field(text);
    await h.advance(2_000);
    await h.advance(16);
    expect(shown()).toEqual(places(text));
  });

  it("sends only the changed part again, and the lines elsewhere stay all the time", async () => {
    let text = paragraphs(300, [0, 299]);
    const { h, asked, shown } = page();
    const input = h.field(text);
    await h.advance(2_000);
    await h.advance(16);
    const before = asked().length;
    const at = text.indexOf("part number 150.") + "part number 150.".length;
    for (const letter of " It go on.") {
      text = `${text.slice(0, at)}${letter}${text.slice(at)}`;
      h.change(input, text);
      await h.advance(40);
      expect(shown()).toHaveLength(2);
    }
    await h.advance(2_000);
    await h.advance(16);
    expect(shown()).toEqual(places(text));
    expect(asked()).toHaveLength(before + 1);
  });

  it("starts with the part where the person writes", async () => {
    const text = paragraphs(300);
    const { h, asked } = page();
    const input = h.field(text);
    input.selectionStart = text.indexOf("part number 200.");
    await h.advance(2_000);
    expect(asked()[0]).toContain("part number 200.");
  });

  it("asks one question at a time and lets typing go first", async () => {
    const text = paragraphs(300);
    const { h, asked } = page();
    const replies: (() => void)[] = [];
    h.setHandler((message) => {
      if (message.type !== "local-check") return undefined;
      const reply = new Deferred<Message>();
      replies.push(() => reply.resolve({ ok: true, fieldId: message.fieldId, text: message.text, suggestions: findings(message.text) }));
      return reply.promise;
    });
    const input = h.field(text);
    await h.advance(1_000);
    expect(asked()).toHaveLength(1);
    replies[0]();
    await h.advance(50);
    expect(asked()).toHaveLength(2);
    h.change(input, `${text} More`);
    replies[1]();
    await h.advance(200);
    // No new question between two letters.
    expect(asked()).toHaveLength(2);
    await h.advance(200);
    expect(asked()).toHaveLength(3);
    expect(asked()[2]).toContain("More");
  });

  it("asks about every part again after a change of the dictionary", async () => {
    const { h, asked } = page();
    h.field(paragraphs(300));
    await h.advance(2_000);
    const once = asked().length;
    h.controller.refreshLocalChecks();
    await h.advance(2_000);
    expect(asked()).toHaveLength(once * 2);
  });

  it("does not remember the same Dismiss over and over", async () => {
    const text = paragraphs(300, [0]);
    const { h } = page();
    const input = h.field(text);
    await h.advance(2_000);
    h.panel.handlers.onDismiss(h.panel.model?.compactItems[0].id);
    for (const word of [" One.", " One. Two.", " One. Two. Three."]) {
      h.change(input, text + word);
      await h.advance(1_000);
    }
    expect(h.panel.model?.compactItems).toEqual([]);
    expect(h.messages.filter((message) => message.type === "dismissed-findings")).toHaveLength(1);
  });
});

describe("the parts of a long text", () => {
  const joined = (parts: readonly LocalPart[]) => parts.map((part) => part.text).join("");

  it("end between sentences and hold the whole text", () => {
    for (const text of [paragraphs(200), paragraphs(200).replaceAll("\n", " ")]) {
      const parts = localParts(text);
      expect(joined(parts)).toBe(text);
      expect(parts.length).toBeGreaterThan(2);
      for (const part of parts) {
        expect(part.text.length).toBeLessThanOrEqual(6_000);
        expect(part).toMatchObject({ from: 0, to: part.text.length });
        expect(part.text.trimStart()).toMatch(/^(?:We talked|Here is)/u);
      }
    }
  });

  it("do not trust the cut words of a text with no sentences", () => {
    const parts = localParts("word ".repeat(3_000));
    expect(joined(parts)).toBe("word ".repeat(3_000));
    expect(parts[1].from).toBeGreaterThan(0);
    expect(joined(localParts("a".repeat(15_000)))).toBe("a".repeat(15_000));
  });

  it("stay the same around an edit, also when it joins two of them", () => {
    const text = paragraphs(300);
    const parts = localParts(text);
    const end = parts[0].text.length + parts[1].text.length;
    for (const edited of [
      `${text.slice(0, end - 200)}x${text.slice(end - 200)}`, `New. ${text}`, `${text} New.`,
      // The line break between two parts is gone: one sentence runs across.
      `${text.slice(0, end - 2)} ${text.slice(end)}`,
    ]) {
      const next = localParts(edited, parts.map((part) => part.text));
      expect(joined(next)).toBe(edited);
      const kept = next.filter((part) => parts.some((old) => old.text === part.text)).length;
      expect(kept).toBeGreaterThanOrEqual(parts.length - 2);
      expect(next.every((part) => part.text.length <= 6_000 && part.from === 0)).toBe(true);
    }
  });
});

it("a dismissed finding at the start of a part is known by the words before the part", async () => {
  const values: Record<string, unknown> = {};
  const storage = {
    get: async (defaults: Record<string, unknown>) => ({ ...defaults, ...values }),
    set: async (next: Record<string, unknown>) => { Object.assign(values, next); },
  };
  const fix = { category: "error", original: "somthing", replacement: "something" };
  await writeDismissedFindings("remember", [{ ...fix, lead: "we talked about " }], "https://a.test", storage);
  const marked = await markDismissedFindings("somthing", [{ ...fix, start: 0, end: 8 }], "https://a.test", storage, "we talked about ") as Message[];
  expect(marked[0].dismissed).toBe(true);
});
