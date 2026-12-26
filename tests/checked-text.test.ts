import { afterEach, describe, expect, it } from "vitest";
import seen from "./fixtures/checked-text/corpus.json";
import unseen from "./fixtures/checked-text/corpus-unseen.json";
import { AFTER, BEFORE, PYTHON_SCRIPT, RUSSIAN_ASK } from "./fixtures/checked-text/script";
import type { Suggestion } from "@/shared/contracts";
import { SentenceCheckSession } from "@/shared/writing/check-pipeline";
import { checkedText, forOwnUse, leftOutLanguages, mayChange, onlyChecked, sentencesToCheck } from "@/shared/writing/checked-text";
import { mapLints, type RawLint } from "@/shared/writing/local-lint";
import { keepsAnswers, setKeepsAnswers } from "@/shared/writing/remembered";
import { detectableSentences } from "@/shared/writing/sentence-detect";
import { splitSentences } from "@/shared/writing/text";

type Sample = { id: string; kind: string; text: string; check: string[]; skip: string[] };

const checkedIn = (text: string) => {
  const { sentences, starts } = checkedText(text);
  return sentences.filter(({ start }) => starts.has(start)).map((sentence) => sentence.text);
};

/** The parts of a sample that got the wrong answer. */
function mistakes({ text, check, skip }: Sample): { checked: string[]; skipped: string[] } {
  const { sentences, starts, inline } = checkedText(text);
  const touching = (piece: string) => {
    const start = text.indexOf(piece);
    return sentences.filter((sentence) => sentence.start < start + piece.length && start < sentence.end);
  };
  const isInline = (piece: string) => {
    const start = text.indexOf(piece);
    return inline.some((item) => item.start <= start + 1 && start + piece.length - 1 <= item.end);
  };
  return {
    checked: skip.filter((piece) => !isInline(piece) && touching(piece).some(({ start }) => starts.has(start))),
    skipped: check.filter((piece) => touching(piece).some(({ start }) => !starts.has(start))),
  };
}

describe("what gloss checks in a corpus of texts", () => {
  const halves = { first: seen as Sample[], second: unseen as Sample[] };
  const corpus = Object.entries(halves).flatMap(([half, samples]) => samples.map((sample) => ({ ...sample, half })));

  it("holds enough samples of both sides", () => {
    expect(corpus.length).toBeGreaterThanOrEqual(150);
    expect(corpus.filter(({ kind }) => kind === "learner").length).toBeGreaterThanOrEqual(60);
    expect(new Set(corpus.map(({ id, half }) => `${half} ${id}`)).size).toBe(corpus.length);
    for (const { id, text, check, skip } of corpus) {
      for (const piece of [...check, ...skip]) expect(text.split(piece).length, `${id}: ${piece}`).toBe(2);
    }
  });

  // The second half was written after the rules were done and they were not
  // changed to fit it. These samples show what the rules still miss.
  const KNOWN_GAPS = new Set([
    "data-latex", "log-test-compiler", "shell-noprompt", "shell-output-only", "identifier-ids-hashes", "identifier-paths-versions",
    "quote-outlook-style",
  ]);

  it("misses no more than it did when the second half was first measured", () => {
    const failing = (unseen as Sample[]).filter((sample) => {
      const { checked, skipped } = mistakes(sample);
      return checked.length + skipped.length > 0;
    });
    expect(failing.filter(({ id }) => !KNOWN_GAPS.has(id)).map(({ id }) => id)).toEqual([]);
  });

  it.each(corpus.filter(({ id, half }) => half === "first" || !KNOWN_GAPS.has(id)).map((sample) => [sample.half, sample.id, sample] as const))("%s half: %s", (_half, _id, sample) => {
    expect(mistakes(sample)).toEqual({ checked: [], skipped: [] });
  });
});

describe("a script and the words around it", () => {
  it("skips a script of 31 lines, alone and under Russian text", () => {
    expect(PYTHON_SCRIPT.split("\n")).toHaveLength(31);
    for (const text of [PYTHON_SCRIPT, `${RUSSIAN_ASK}\n${PYTHON_SCRIPT}`, `${RUSSIAN_ASK}\n\n${PYTHON_SCRIPT}`]) {
      expect(checkedIn(text)).toEqual([]);
      expect(new SentenceCheckSession().take(text)).toBeNull();
      expect(new SentenceCheckSession().takeMemory(text)).toBeNull();
      expect(detectableSentences(text).filter((sentence) => !/\p{Script=Cyrillic}/u.test(sentence.text))).toEqual([]);
    }
    expect(leftOutLanguages(PYTHON_SCRIPT, ["en"])).toEqual([]);
  });

  it.each(["\n", "\n\n", "\r\n", "\r\n\r\n"])("checks the paragraphs before and after it, joined by %j", (gap) => {
    const text = [BEFORE, PYTHON_SCRIPT.replaceAll("\n", gap.startsWith("\r") ? "\r\n" : "\n"), AFTER].join(gap);
    expect(checkedIn(text)).toEqual([BEFORE, AFTER]);
  });

  it("keeps a comment and a string inside the script", () => {
    expect(checkedIn("def load(path):\n    # Read the file and give it back to the caller.\n    return open(path)")).toEqual([]);
    expect(checkedIn("print('We has finished the work, please wait.')")).toEqual([]);
  });

  it.each([
    "I import json files every day.", "Return the book, then close the window.", "Select a table from the menu.",
    "return the book tomorrow", "let me know if you can", "git is hard to learn", "if you want to come, bring food",
    "class starts at 9", "find the file and send me", "for the party we need: milk, bread", "Sounds good", "thx, see u tmrw",
    "I has went to teh stor yestarday", "wat hapend yesturday evning", "WHERE ARE YOU", "somthing", "wrd wrtten mstakes", "somthing warmup.", "go home -> sleep -> work",
    "Name: Anna\nAge: 25\nCity: Riga", "- milk\n- eggs\n- bread", "monday: gym\ntuesday: shopping", "[ ] buy milk\n[x] call Anna", "From: Berlin\nTo: Munich\nDate: Friday",
    "import/export business is hard", "At 10:30:00 the train leave", "I paid $20,then he gave me $5 back;it was strange.", "I like it :) :D <3",
  ])("checks %j", (text) => expect(checkedIn(text).join("\n")).toBe(text));

  it("asks a sentence of its own for a sign of English", () => {
    expect(checkedIn("Kubernetes ingress")).toEqual([]);
    expect(checkedIn("We changed it today. Kubernetes ingress")).toHaveLength(2);
    // Another paragraph is no neighbor.
    expect(checkedIn("We changed it today.\n\nKubernetes ingress")).toHaveLength(1);
  });
});

describe("fixes around the parts that are left alone", () => {
  const lint = (text: string, problem: string, replacement: string, from = 0): RawLint => {
    const start = text.indexOf(problem, from);
    return { rule: "Rule", kind: "Punctuation", start, end: start + problem.length, problem, message: "Fix.", fix: { type: "replace", text: replacement } };
  };

  it("drops every kind of rule inside code, not only spelling", () => {
    const text = `${BEFORE}\n${PYTHON_SCRIPT}\n${AFTER}`;
    const found = mapLints(text, [
      lint(text, ",os", ", os"), lint(text, "  d=", " d="), lint(text, "\n  v.sort", "\nv.sort"), lint(text, "work slow", "works slow"),
    ]);
    expect(found.map(({ original }) => original)).toEqual(["work slow"]);
    expect(text.slice(found[0].start, found[0].end)).toBe("work slow");
  });

  it("changes the words around a link or code, never the thing itself", () => {
    const text = "\ud83d\ude00 I calls `get_user()` and it return https://example.com/a_b now.";
    const checked = checkedText(text);
    expect(checked.starts.size).toBe(1);
    const change = (original: string, replacement: string) => {
      const start = text.indexOf(original);
      return mayChange(text, checked, { start, end: start + original.length, replacement });
    };
    expect(change("calls", "call")).toBe(true);
    expect(change("return", "returns")).toBe(true);
    expect(change("get_user", "get user")).toBe(false);
    expect(change("example", "Example")).toBe(false);
    expect(change("calls `get_user()` and", "call `get_user()`, and")).toBe(true);
    expect(change("calls `get_user()` and", "call `getUser()` and")).toBe(false);
  });

  it("drops an AI fix that rewrites inline code and keeps its neighbor", () => {
    const session = new SentenceCheckSession();
    const text = "We calls `get_user()` every day.";
    const batch = session.take(text)!;
    expect(batch.sentences).toEqual([text]);
    const fix = (original: string, replacement: string): Suggestion => ({
      id: original, source: "ai", category: "error", start: text.indexOf(original), end: text.indexOf(original) + original.length,
      original, replacement, reason: "", meaningChange: false, meaning: null,
    });
    session.complete(batch, [fix("calls", "call"), fix("get_user", "getUser")]);
    expect(session.results(text).map(({ suggestion }) => suggestion.original)).toEqual(["calls"]);
  });

  it("counts a learned word that stands alone, but not one in code or another language", () => {
    expect(forOwnUse("bottlenecks ")).toBe("bottlenecks ");
    expect(forOwnUse("bottlenecks = find(all)").trim()).toBe("");
    expect(forOwnUse(PYTHON_SCRIPT).trim()).toBe("");
    expect(forOwnUse("Vamos al hotel con mis amigos.").trim()).toBe("");
  });

  it("gives back the same length when the rest is masked", () => {
    const text = `${BEFORE}\n${PYTHON_SCRIPT}\n${AFTER} \ud83d\ude00`;
    const masked = onlyChecked(text);
    expect(masked).toHaveLength(text.length);
    expect(masked.trim().startsWith(BEFORE)).toBe(true);
    expect(masked).not.toContain("json");
    expect(masked.indexOf(AFTER)).toBe(text.indexOf(AFTER));
    expect(onlyChecked(BEFORE)).toBe(BEFORE);
  });
});

describe("the same decision without the text around a sentence", () => {
  it("stops code from an older client and never refuses what a client accepted", () => {
    const script = splitSentences(PYTHON_SCRIPT).map(({ text }) => text);
    expect(sentencesToCheck(script, ["en"]).filter(Boolean)).toEqual([]);
    for (const { text } of [...seen, ...unseen] as Sample[]) {
      const accepted = checkedIn(text);
      expect(sentencesToCheck(accepted, ["en"]), text).toEqual(accepted.map(() => true));
    }
  });
});

describe("speed", () => {
  afterEach(() => setKeepsAnswers(false));

  it("answers the same with and without memory, and a server has none", () => {
    expect(keepsAnswers()).toBe(false);
    const texts = [...seen, ...unseen].map(({ text }) => text);
    const plain = texts.map(checkedIn);
    setKeepsAnswers(true);
    expect(texts.map(checkedIn)).toEqual(plain);
    expect(texts.map(checkedIn)).toEqual(plain);
  });

  // The limit is 2 ms. Shared test machines are slower than a laptop, so the
  // guard here only catches a change of the order of growth.
  // Patterns that try every way to split a line stop a server for minutes.
  it("judges a line made to be slow without delay", () => {
    const pieces = ["a:b ", " b=\"x\"", "->a()", ".a", "(a)", " ", "\t", "2025 <a@b> ", "a, ", "[a]", "x.y(", "\\d", "{}", "a ", "a_"];
    const beginnings = ["", "a", "<a", "On ", "import ", "for ", "if ", "select a", "public ", "/", "class A "];
    for (const beginning of beginnings) for (const piece of pieces) for (const end of ["!", ":", ")", "\""]) {
      const text = `${(beginning + piece.repeat(500)).slice(0, 990)}${end}`;
      const started = performance.now();
      checkedText(text);
      expect(performance.now() - started, JSON.stringify([beginning, piece, end])).toBeLessThan(500);
    }
  });

  it("does not grow out of hand on long or strange texts", () => {
    const pieces = [`${PYTHON_SCRIPT}\n`, "I goed to the shop and see https://example.com/x now.\n", "a.b-", "/a", "'a", "a(", "a_", "$a", "[a", "=a "];
    for (const piece of pieces) {
      const text = piece.repeat(Math.ceil(200_000 / piece.length));
      const started = performance.now();
      checkedText(text);
      expect(performance.now() - started, piece.slice(0, 20)).toBeLessThan(1500);
    }
  });
});
