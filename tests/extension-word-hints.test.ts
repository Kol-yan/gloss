// What a person sees in a field of the browser when a word they are learning
// says what they wrote. The words are practice words; `expressions` is empty.
import { describe, expect, it } from "vitest";
import { harness, type Message } from "./helpers/writing-controller-harness";

const IDENTITY = { learnerId: "learner-a", origin: "https://gloss.test" };
const LATER = "We have to move the meeting to a later date.";
const WORD = {
  id: "word-1", origin: "learning", category: "expression", original: "move the meeting to a later date", replacement: "postpone the meeting",
  reason: "One word says it.", meaning: "move something to a later date", word: { text: "postpone", rank: 0 }, decisionKey: "w".repeat(64),
};
const CARDS: Message[] = [];

function page(model: Message[], options: { ownWords?: Message[]; check?: Message } = {}) {
  const h = harness({
    geometryRects: true, fieldKind: "textarea", expressions: [], ownWords: options.ownWords ?? [], todayWords: [],
    handler: (message) => message.type !== "check" || message.memoryOnly ? undefined : options.check ?? {
      ok: true, identity: IDENTITY, textHash: "hash", contextToken: "context",
      suggestions: model.flatMap((item) => {
        const start = message.text.indexOf(item.original);
        return start < 0 ? [] : [{ meaningChange: false, reason: "test", ...item, start, end: start + item.original.length }];
      }),
    },
  });
  CARDS.length = 0;
  h.context.glossUi.showCard = (_rect: unknown, suggestion: Message, handlers: Message) => { CARDS.push({ suggestion, handlers }); };
  return {
    h,
    rows: () => (h.panel.model?.compactItems ?? []) as Message[],
    lines: () => ((h.lines.at(-1) ?? []) as Message[]).map((line) => line.kind),
    sent: (type: string) => h.messages.filter((message) => message.type === type),
    async type(text: string) {
      const input = h.field("");
      await h.flush();
      h.change(input, text);
      await h.advance(4000);
      return input;
    },
  };
}

describe("a word to learn in a browser field", () => {
  it("shows by itself with the check: a dotted line, a row and a counter, and no second model request", async () => {
    const p = page([WORD]);
    await p.type(LATER);
    expect(p.h.panel.isOpen()).toBe(false);
    expect(p.lines()).toEqual(["learning"]);
    expect(p.rows()).toMatchObject([{ tab: "learning", suggestion: { replacement: "postpone the meeting", meaning: WORD.meaning } }]);
    expect(p.h.panel.model?.counts).toMatchObject({ checks: 0, ai: 0, learning: 1 });
    p.h.panel.openRail();
    p.h.panel.tab("learning");
    await p.h.advance(5000);
    expect(p.sent("check").filter((message) => !message.memoryOnly)).toHaveLength(1);
    expect(p.sent("learning")).toEqual([]);
  });

  it("is written in from its card and reported as help, not as the person's own use", async () => {
    const p = page([WORD], { ownWords: [{ id: "w1", text: "postpone" }] });
    const input = await p.type(LATER);
    p.h.fire("pointermove", input, { clientX: 14 * 8 + 4, clientY: 50 });
    await p.h.advance(16);
    const card = CARDS.at(-1)!;
    expect(card.suggestion).toMatchObject({ origin: "learning", reason: "One word says it." });
    card.handlers.apply();
    await p.h.advance(3000);
    expect(input.value).toBe("We have to postpone the meeting.");
    expect(p.sent("decide")).toMatchObject([{ id: "word-1", decision: "accepted" }]);
    expect(p.sent("own-use")).toEqual([]);
    expect(p.h.ownUseMarks.flat()).toEqual([]);
  });

  it("counts a word the person typed and marks it for a moment, without a suggestion", async () => {
    const p = page([], { ownWords: [{ id: "w1", text: "postpone" }] });
    const input = p.h.field("");
    await p.h.flush();
    p.h.change(input, "We postpone it.");
    await p.h.advance(100);
    expect(p.sent("own-use")).toMatchObject([{ wordIds: ["w1"] }]);
    expect(p.h.ownUseMarks.at(-1)).toHaveLength(1);
    await p.h.advance(4000);
    expect(p.rows()).toEqual([]);
    expect(p.lines()).toEqual([]);
  });

  it("does not come back after Not now, also when the sentence changes", async () => {
    const p = page([WORD]);
    const input = await p.type(LATER);
    p.h.panel.handlers.onDismiss("word-1" in p.rows() ? "" : p.rows()[0].id);
    await p.h.advance(50);
    expect(p.rows()).toEqual([]);
    expect(p.sent("check-memory.dismiss")).toMatchObject([{ decisionKey: WORD.decisionKey }]);
    p.h.change(input, `Sorry, but ${LATER}`);
    await p.h.advance(4000);
    expect(p.rows()).toEqual([]);
  });

  it("leaves a quiet hint in the list without a line", async () => {
    const clearer = { id: "ai-1", category: "style", original: LATER, replacement: "Let us find another day for our meeting." };
    const p = page([WORD, clearer]);
    await p.type(LATER);
    expect(p.rows().map((row) => row.suggestion.replacement).sort()).toEqual([clearer.replacement, "postpone the meeting"]);
    expect(p.lines()).toEqual(["ai"]);
  });

  it("says on the Learning tab why no word can come", async () => {
    const p = page([], { check: { ok: false, error: "provider_key_missing" } });
    await p.type(LATER);
    p.h.panel.tab("learning");
    await p.h.advance(50);
    expect(p.h.panel.model?.statusLine?.text).toBe("AI is off");
  });
});
