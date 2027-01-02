import { describe, expect, it } from "vitest";
import { parseCleanup } from "@/server/dictation/cleanup-guard";

type Level = "clean" | "grammar" | "rephrase";
const check = (raw: string, edited: string, level: Level) =>
  parseCleanup(JSON.stringify({ text: edited }), raw, { level });

describe("dictation output guard", () => {
  it.each(["clean", "grammar", "rephrase"] as const)("returns model edits in %s without comparing words", (level) => {
    const raw = "the meeting with Alice is not cancelled at 9:30";
    const edited = "The meeting with Bob is cancelled at 9:45.";
    expect(check(raw, edited, level)).toBe(edited);
  });

  it.each(["clean", "grammar", "rephrase"] as const)("keeps explicit language and answer decisions for %s", (level) => {
    const russian = "\u043c\u044b \u0432\u0441\u0442\u0440\u0435\u0447\u0430\u0435\u043c\u0441\u044f \u0437\u0430\u0432\u0442\u0440\u0430";
    expect(check(russian, "We meet tomorrow.", level)).toBeNull();
    expect(check("what time does the shop open on sunday", "The shop opens at nine.", level)).toBeNull();
  });

  it.each(["clean", "grammar", "rephrase"] as const)("keeps a do-not imperative in %s mode", (level) => {
    const imperative = "Do not send the letter.";
    expect(check("do not send the letter", imperative, level)).toBe(imperative);
  });

  it.each(["clean", "grammar", "rephrase"] as const)("rejects empty, punctuation-only, or expanded output for %s", (level) => {
    expect(check("please fix this sentence", "", level)).toBeNull();
    expect(check("please fix this sentence", "...", level)).toBeNull();
    expect(check("short", "unrelated ".repeat(80), level)).toBeNull();
  });

  it("continues to hold back secrets and control characters", () => {
    expect(parseCleanup('{"text":"The card is 4111 1111 1111 1111."}', "Please read the card number.")).toBeNull();
    expect(parseCleanup(JSON.stringify({ text: "Clean\u0000 text." }), "Clean text.")).toBeNull();
  });

  it("keeps custom prompt output available when it intentionally changes language", () => {
    const raw = "bring the notebook after class";
    const translation = "\u041f\u0440\u0438\u043d\u0435\u0441\u0438 \u0442\u0435\u0442\u0440\u0430\u0434\u044c \u043f\u043e\u0441\u043b\u0435 \u0437\u0430\u043d\u044f\u0442\u0438\u044f.";
    expect(parseCleanup(JSON.stringify({ text: translation }), raw, { level: "custom", basicGuard: true })).toBe(translation);
  });
});
