// Event sequences behind the repeated model requests seen in real use. Each
// one replays edits of a field and lists what would be sent to the model.
import { describe, expect, it } from "vitest";
import type { Suggestion } from "@/shared/contracts";
import { SentenceCheckSession } from "@/shared/writing/check-pipeline";
import { splitSentences } from "@/shared/writing/text";

function send(session: SentenceCheckSession, text: string, answer: (batch: string) => Suggestion[] = () => []): string[] {
  const sent: string[] = [];
  for (let batch = session.take(text); batch; batch = session.take(text)) {
    sent.push(...batch.sentences);
    session.complete(batch, answer(batch.text));
  }
  return sent;
}

const NBSP = "\u00a0";
const RU = "\u041f\u0440\u0438\u0432\u0435\u0442, \u043a\u0430\u043a \u0442\u0432\u043e\u0438 \u0434\u0435\u043b\u0430?";

describe("an unchanged sentence is not sent again", () => {
  it("when the next sentence starts with a small letter", () => {
    const session = new SentenceCheckSession();
    expect(send(session, "She go home yesterday.")).toEqual(["She go home yesterday."]);
    expect(send(session, "She go home yesterday. t")).toEqual([]);
    expect(send(session, "She go home yesterday. then we eat dinner")).toEqual(["then we eat dinner"]);
    expect(send(session, "She go home yesterday. then we ate dinner")).toEqual(["then we ate dinner"]);
    expect(send(session, "She go home yesterday. - then we ate dinner")).toEqual(["- then we ate dinner"]);
  });

  it("when the editor swaps a plain space and a no-break space", () => {
    const session = new SentenceCheckSession();
    const fix = (batch: string): Suggestion[] => [{
      id: "m1", source: "ai", category: "error", start: 4, end: 11, original: batch.slice(4, 11), replacement: "went home",
      reason: "test", meaningChange: false, meaning: null,
    }];
    expect(send(session, `She go${NBSP}home yesterday.`, fix)).toHaveLength(1);
    expect(send(session, "She go home yesterday.")).toEqual([]);
    const [shown] = session.results("She go home yesterday.");
    expect(shown.suggestion).toMatchObject({ start: 4, end: 11, original: "go home" });
    const other = `She go home${NBSP}yesterday.`;
    expect(send(session, other)).toEqual([]);
    expect(session.pending(other)).toEqual([]);
    expect(session.cacheSummary(other)).toEqual({ hits: 1, total: 1 });
    expect(session.results(`She go${NBSP}home yesterday.`)[0].suggestion.original).toBe(`go${NBSP}home`);
  });

  it("for a trailing space, a new line, an edited neighbor or another field with the same text", () => {
    const session = new SentenceCheckSession();
    send(session, "She go home yesterday. He like the movie.");
    expect(send(session, "She go home yesterday. He like the movie. ")).toEqual([]);
    expect(send(session, "She go home yesterday.\nHe like the movie.\n")).toEqual([]);
    expect(send(session, "She go home yesterday. He liked the movie.")).toEqual(["He liked the movie."]);
    expect(send(session, "He like the movie.")).toEqual([]);
  });
});

describe("sentence boundaries", () => {
  it("keep abbreviations, numbers, file names and unfinished thoughts together", () => {
    for (const text of [
      "Bring fruit, e.g. apples and pears.", "Call me at 5 p.m. tomorrow evening.", "We need tables, chairs, etc. and lamps.",
      "It costs approx. ten dollars today.", "Open the main.js file now.", "I thought... then I stopped.", "Read vol. two of it.",
      "1. buy milk for us",
    ]) expect(splitSentences(text).map((part) => part.text), text).toEqual([text]);
  });

  it("give exact ranges after a small-letter split", () => {
    const text = "  I went home. then i sleep.\u00a0\u00a0we eat later";
    const parts = splitSentences(text);
    expect(parts.map((part) => part.text)).toEqual(["I went home.", "then i sleep.", "we eat later"]);
    for (const part of parts) expect(text.slice(part.start, part.end)).toBe(part.text);
    expect(parts.map((part) => part.index)).toEqual([0, 1, 2]);
  });
});

describe("only the chosen languages are sent", () => {
  const text = `She go home yesterday. ${RU} He like the movie.`;

  it("skips other languages by default and never waits for them", () => {
    const session = new SentenceCheckSession();
    expect(session.takeMemory(text)?.sentences).toEqual(["She go home yesterday.", "He like the movie."]);
    expect(send(session, text)).toEqual(["She go home yesterday.", "He like the movie."]);
    expect(session.pending(text)).toEqual([]);
    expect(session.cacheSummary(text)).toEqual({ hits: 2, total: 2 });
  });

  it("sends a language once it is added, without sending English again", () => {
    const session = new SentenceCheckSession();
    send(session, text);
    session.setLanguages(["en", "ru"]);
    expect(send(session, text)).toEqual([RU]);
    session.setLanguages(["en"]);
    expect(session.results(text)).toEqual([]);
    expect(send(session, text)).toEqual([]);
  });
});
