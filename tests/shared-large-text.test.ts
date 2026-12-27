import { describe, expect, it, vi } from "vitest";
import { SentenceCheckSession } from "@/shared/writing/check-pipeline";
import { changeFromInput, LARGE_TEXT_LIMIT, LargeTextHold, spansTouching } from "@/shared/writing/large-text";
import { splitSentences } from "@/shared/writing/text";
import { prose } from "./helpers/large-text";

/** One field of one surface: every version is reported, then AI is asked. */
function surface(session = new SentenceCheckSession(), field = "a") {
  const sent: string[] = [];
  let text = "";
  const drain = () => {
    let batch = session.take(text);
    while (batch) {
      sent.push(...batch.sentences);
      session.complete(batch, []);
      batch = session.take(text);
    }
  };
  return {
    session,
    sent,
    drain,
    get text() { return text; },
    set(next: string, change?: Parameters<SentenceCheckSession["observe"]>[2]) {
      text = next;
      session.observe(field, text, change);
      drain();
    },
    type(words: string, at = text.length) {
      for (let index = 0; index < words.length; index += 1) {
        text = text.slice(0, at + index) + words[index] + text.slice(at + index);
        session.observe(field, text);
      }
      drain();
    },
    ask() {
      session.letThrough(text);
      drain();
    },
    waits: () => session.waitsForPerson(text),
  };
}

describe("a large text that was not typed", () => {
  it("waits for the person, then goes once", () => {
    const field = surface();
    field.set(prose(LARGE_TEXT_LIMIT + 1), "pasted");
    expect(field.sent).toEqual([]);
    expect(field.waits()).toBe(true);
    expect(field.session.pending(field.text)).toEqual([]);
    field.ask();
    expect(field.waits()).toBe(false);
    const count = field.sent.length;
    expect(count).toBeGreaterThan(20);
    // The same text again: cut, pasted back, and in another field.
    const text = field.text;
    field.set("", undefined);
    field.set(text, "pasted");
    const other = surface(field.session, "b");
    other.set(text, "pasted");
    expect(field.waits() || other.waits()).toBe(false);
    expect(field.sent.length + other.sent.length).toBe(count);
  });

  it("goes at once up to the limit", () => {
    const field = surface();
    const text = prose(1900);
    expect(text.length).toBeLessThanOrEqual(LARGE_TEXT_LIMIT);
    field.set(text, "pasted");
    expect(field.sent.length).toBeGreaterThan(20);
    expect(field.waits()).toBe(false);
  });

  it("a filled field or an opened document counts without any word about it", () => {
    const field = surface();
    field.set(prose(3000));
    expect(field.sent).toEqual([]);
    expect(field.waits()).toBe(true);
  });

  it("one long run of words and many copies of one sentence count too", () => {
    const run = surface();
    run.set("and then we walked further ".repeat(90).trim(), "pasted");
    run.type(" x");
    expect(run.sent).toEqual([]);
    const copies = surface();
    copies.set("We was late again today. ".repeat(100).trim(), "pasted");
    expect(copies.sent).toEqual([]);
    expect(copies.waits()).toBe(true);
  });

  it("leaves what the person types afterwards alone", () => {
    const field = surface();
    field.set(prose(3000), "pasted");
    field.type(" My own words is here. Another one follow it.");
    expect(field.sent).toEqual(["My own words is here.", "Another one follow it."]);
    field.type("This start the page. ", 0);
    expect(field.sent).toHaveLength(3);
    expect(field.waits()).toBe(true);
  });

  it("correcting a word does not send the pasted sentence", () => {
    const field = surface();
    field.set(prose(3000), "pasted");
    field.type("s", field.text.indexOf("guide") + 5);
    const at = field.text.indexOf("describe");
    field.set(field.text.slice(0, at) + "describes" + field.text.slice(at + 8), "fix");
    expect(field.sent).toEqual([]);
    field.ask();
    expect(field.sent[0]).toContain("guides number 1 describes");
  });

  it("many corrections at once stay with their own sentences", () => {
    const field = surface();
    field.type("Yesterday I go to the old harbour alone. ");
    const typed = field.text;
    field.set(typed + prose(3000), "pasted");
    const before = field.sent.length;
    field.set(field.text.replaceAll("describe ", "describes ").replace("I go", "I went"), "fix");
    expect(field.sent.slice(before)).toEqual(["Yesterday I went to the old harbour alone."]);
  });

  it("small pastes one after another do not slip past", () => {
    const field = surface();
    for (let part = 0; part < 20; part += 1) {
      field.set(`${field.text}${field.text ? " " : ""}${prose(150, `part${part}`)}`, "pasted");
      field.type(" ");
    }
    expect(field.sent.join(" ").length).toBeLessThanOrEqual(LARGE_TEXT_LIMIT);
    expect(field.waits()).toBe(true);
    const sent = field.sent.length;
    field.ask();
    expect(field.sent.length).toBeGreaterThan(sent);
    expect(field.waits()).toBe(false);
    // The count starts again once the person has asked.
    field.set(`${field.text} ${prose(300, "late")}`, "pasted");
    expect(field.waits()).toBe(false);
  });

  it("undo and redo neither send it nor leave the rest stuck", () => {
    const field = surface();
    field.type("I has a plan for the summer. ");
    const typed = field.text;
    expect(field.sent).toHaveLength(1);
    const pasted = typed + prose(3000);
    field.set(pasted, "pasted");
    field.set(typed);
    expect(field.waits()).toBe(false);
    field.set(pasted);
    expect(field.sent).toHaveLength(1);
    expect(field.waits()).toBe(true);
    field.set(typed);
    field.type("We needs a tent too. ");
    expect(field.sent).toHaveLength(2);
    // A small piece of the same text is a small paste.
    field.set(`${field.text}${prose(3000).split(". ")[4]}.`, "pasted");
    expect(field.sent).toHaveLength(3);
  });

  it("deleting a part does not send the rest", () => {
    const field = surface();
    field.set(prose(3000), "pasted");
    field.set(field.text.slice(0, field.text.indexOf("number 9 ") + 60));
    field.type(" ");
    expect(field.sent).toEqual([]);
    expect(field.waits()).toBe(true);
  });

  it("switching fields keeps it waiting, and typed text free", () => {
    const first = surface();
    first.set(prose(3000), "pasted");
    const second = surface(first.session, "b");
    second.type("I writes here myself. ");
    expect(second.sent).toEqual(["I writes here myself."]);
    // The same field under a new name.
    const again = surface(first.session, "c");
    again.set(first.text);
    again.type(" ");
    expect(again.sent).toEqual([]);
    const typed = surface(new SentenceCheckSession(), "d");
    for (const sentence of prose(3000, "typed").split(/(?<=\.) /u)) typed.type(`${sentence} `);
    const count = typed.sent.length;
    const back = surface(typed.session, "e");
    back.set(typed.text);
    expect(back.waits()).toBe(false);
    expect(typed.sent.length + back.sent.length).toBe(count);
  });

  it("dictated text is the person's own", () => {
    const field = surface();
    const spoken = prose(2600, "spoken");
    field.set(` ${spoken} `, { spoken });
    expect(field.waits()).toBe(false);
    expect(field.sent.length).toBeGreaterThan(20);
    field.set(field.text + prose(2600, "copied"), { spoken });
    expect(field.waits()).toBe(true);
  });

  it("text the page wrote only gives the starting point", () => {
    const field = surface();
    field.set(prose(3000), "page");
    expect(field.waits()).toBe(false);
  });

  it("answers from memory show without a question", () => {
    const field = surface();
    const text = prose(2500);
    field.session.observe("a", text);
    for (let batch = field.session.takeMemory(text); batch; batch = field.session.takeMemory(text)) field.session.complete(batch, []);
    expect(field.session.waitsForPerson(text)).toBe(false);
  });

  it("an answer that is out of date does not take a waiting text along", () => {
    const session = new SentenceCheckSession();
    const text = prose(2500);
    session.observe("a", text);
    const memory = session.takeMemory(text)!;
    session.complete(memory, [], undefined, [], memory.sentences.map((_, index) => index));
    const longer = `${text} I adds one more line.`;
    session.observe("a", longer);
    expect(session.take(longer)?.sentences).toEqual(["I adds one more line."]);
  });

  it("clearing the texts keeps the open text waiting and forgets the others", () => {
    const hold = new LargeTextHold();
    const [old, open] = [prose(2500, "old"), prose(2500, "open")];
    hold.observe("a", old);
    hold.observe("b", open);
    hold.forget();
    expect(hold.holds("The old guide number 1 describe the old kitchen near our house.")).toBe(false);
    expect(hold.holds("The open guide number 1 describe the old kitchen near our house.")).toBe(true);
  });

  it("knows a paste and a drop by the browser's names", () => {
    expect(["insertFromPaste", "insertFromDrop"].map(changeFromInput)).toEqual(["pasted", "pasted"]);
    expect(["insertText", "historyUndo", undefined].map(changeFromInput)).toEqual([undefined, undefined, undefined]);
  });
});

describe("reading only the lines around a change", () => {
  it("finds the same sentences as reading the whole text", () => {
    // A fixed sequence, so a failure can be repeated.
    let seed = 7;
    const next = (below: number) => (seed = (seed * 48_271) % 2_147_483_647) % below;
    const pieces = ["I went home. ", "then we ate. ", "Was it good? ", "e.g. this", "\n", "\n\n", "  ", "\r\n", "Dr. Who said so.", "no end", " \n ", "Yes! "];
    const all = (text: string) => {
      const sentences = splitSentences(text);
      return sentences.map((sentence, index) => ({
        text: sentence.text, start: index === 0 ? 0 : sentence.start, end: sentences[index + 1]?.start ?? text.length,
      }));
    };
    for (let round = 0; round < 3_000; round += 1) {
      const text = Array.from({ length: next(9) }, () => pieces[next(pieces.length)]).join("");
      const start = next(text.length + 1);
      const end = start + next(text.length - start + 1);
      expect(spansTouching(text, start, end), JSON.stringify({ text, start, end }))
        .toEqual(all(text).filter((span) => span.start <= end && span.end >= start));
    }
  });

  it("does not split a long text again for one letter", () => {
    const text = Array.from({ length: 400 }, (_, index) => `Paragraph ${index} says one thing. It says another too.`).join("\n");
    const hold = new LargeTextHold();
    hold.observe("a", text, "page");
    const segment = vi.spyOn(Intl.Segmenter.prototype, "segment");
    hold.observe("a", text.replace("Paragraph 200 says", "Paragraph 200 sayss"));
    const read = segment.mock.calls.reduce((sum, [part]) => sum + String(part).length, 0);
    segment.mockRestore();
    expect(read).toBeGreaterThan(0);
    expect(read).toBeLessThan(1_000);
  });
});
