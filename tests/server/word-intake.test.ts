import { describe, expect, it } from "vitest";
import { estimateBand, estimateBandFromRule, entryRung, normalizeWord, wordCheckOutcome } from "@/server/learning/priority/intake";
import { frequencyBandFromTable, frequencyTable } from "@/server/learning/priority/frequency-bands";
import { starterEntry } from "@/server/learning/starter";

describe("Word check mapping", () => {
  it('"I use it" is known vocabulary, not a My words entry', () => {
    expect(wordCheckOutcome("use")).toEqual({ add: false, status: "active", source: null });
  });

  it('"I know it but do not use it" makes the word ready to activate', () => {
    expect(wordCheckOutcome("know_unused")).toEqual({ add: true, status: "ready", source: "word_check" });
  });

  it('"not sure" and "new" both start at Learning', () => {
    expect(wordCheckOutcome("not_sure")).toMatchObject({ add: true, status: "learning" });
    expect(wordCheckOutcome("new")).toMatchObject({ add: true, status: "learning" });
  });

  it("starts a half-known word on the ladder at productive work", () => {
    expect(entryRung("ready")).toBe(2);
    expect(entryRung("learning")).toBe(1);
    expect(entryRung("active")).toBe(1);
  });
});

describe("normalisation", () => {
  it("lower-cases, trims and collapses spacing", () => {
    expect(normalizeWord("  Look   INTO ")).toBe("look into");
  });
});

describe("band estimate for added words", () => {
  it("answers from the generated frequency table first", () => {
    // "the" is not on the closed core list, but the corpus table puts it first.
    expect(frequencyBandFromTable("the")).toBe("core");
    expect(estimateBand("the")).toBe("core");
    expect(estimateBand("look")).toBe("core");
    expect(estimateBand("IN THE END")).toBe("core");
    expect(estimateBand("on time")).toBe("core");
    // Corpus counts overrule the old length heuristic: "back" was common by
    // rule, "ok" was common by rule.
    expect(estimateBand("back")).toBe("core");
    expect(estimateBand("ok")).toBe("uncommon");
    expect(estimateBand("time", ["time"])).toBe("core");
    expect(estimateBand("deadline")).toBe("uncommon");
  });

  it("takes a phrase from its rarest component word", () => {
    // Plural phrase components use their base forms before the rarest band is
    // selected, while a matching starter entry keeps its curated band.
    expect(estimateBand("cut corners")).toBe(estimateBand("cut corner"));
    expect(estimateBand("cut corners")).toBe("common");
    expect(starterEntry("cut corners")?.band).not.toBe("common");
    // A phrase with a component missing from the table falls back to the rule.
    expect(frequencyBandFromTable("talk it over qzxwv")).toBeUndefined();
  });

  it("looks up saved word forms through their base forms", () => {
    const savedForms = [
      ["books", "book"],
      ["stories", "story"],
      ["cases", "case"],
      ["running", "run"],
      ["looked", "look"],
      ["making", "make"],
      ["went", "go"],
      ["children", "child"],
      ["better", "good"],
    ] as const;

    for (const [savedForm, baseForm] of savedForms) {
      expect(estimateBand(savedForm), savedForm).toBe(estimateBand(baseForm));
    }

    const formsWithDifferentCorpusBands = [
      ["compared", "compare", "common"],
      ["organized", "organize", "uncommon"],
      ["retired", "retire", "uncommon"],
      ["united", "unite", "uncommon"],
      ["dying", "die", "common"],
      ["panicking", "panic", "uncommon"],
      ["wives", "wife", "core"],
    ] as const;

    for (const [savedForm, baseForm, expectedBand] of formsWithDifferentCorpusBands) {
      expect(estimateBand(baseForm), baseForm).toBe(expectedBand);
      expect(estimateBand(savedForm), savedForm).toBe(expectedBand);
    }

    expect(estimateBand("RELUCTANT")).toBe("uncommon");
    expect(estimateBand("reluctant")).not.toBe("rare");
  });

  it("keeps doubled ll/ss/zz of the base form (Porter Step 1b)", () => {
    // Doubled "ll"/"ss"/"zz" belong to the base form itself ("fill"), while
    // other doubled consonants come from inflection ("running" -> "run").
    const doubledBaseForms = [
      ["filled", "fill", "common"],
      ["filling", "fill", "common"],
      ["selling", "sell", "common"],
      ["called", "call", "core"],
      ["calling", "call", "core"],
      ["telling", "tell", "core"],
      ["spelling", "spell", "uncommon"],
    ] as const;

    for (const [inflected, base, expectedBand] of doubledBaseForms) {
      expect(estimateBand(base), base).toBe(expectedBand);
      expect(estimateBand(inflected), inflected).toBe(expectedBand);
    }
    const doubledBasePhrases = [
      ["filled in", "fill in", "common"],
      ["selling out", "sell out", "common"],
    ] as const;
    for (const [inflected, base, expectedBand] of doubledBasePhrases) {
      expect(estimateBand(base), base).toBe(expectedBand);
      expect(estimateBand(inflected), inflected).toBe(expectedBand);
    }
  });

  it("preserves base forms when the table contains near-match tokens", () => {
    // The corpus table contains tokens like "playe"/"showe"/"opene"; the
    // inflected forms must still resolve to their true base forms.
    const strayTokenPairs = [
      ["playing", "play"],
      ["staying", "stay"],
      ["showing", "show"],
      ["snowing", "snow"],
      ["opening", "open"],
      ["fixing", "fix"],
      ["mixing", "mix"],
      ["passing", "pass"],
      ["played", "play"],
      ["walked", "walk"],
      ["shows", "show"],
      ["opened", "open"],
      ["axing", "ax"],
    ] as const;
    for (const [inflected, base] of strayTokenPairs) {
      expect(estimateBand(inflected), inflected).toBe(estimateBand(base));
    }
    expect(estimateBand("playing along")).toBe(estimateBand("play along"));
  });

  it("uses base forms for phrase components", () => {
    expect(estimateBand("came across")).toBe(estimateBand("come across"));
    expect(estimateBand("made a decision")).toBe(estimateBand("make a decision"));
    expect(estimateBand("comes across")).toBe(estimateBand("come across"));
    expect(estimateBand("COME ACROSS")).toBe(estimateBand("come across"));
    expect(estimateBand("compared notes")).toBe(estimateBand("compare notes"));
    expect(estimateBand("panicking about")).toBe(estimateBand("panic about"));
    expect(estimateBand("played out")).toBe(estimateBand("play out"));
    expect(estimateBand("shows up")).toBe(estimateBand("show up"));
    expect(estimateBand("opened up")).toBe(estimateBand("open up"));
    expect(estimateBand("fixing up")).toBe(estimateBand("fix up"));
  });

  it("checks three hundred corpus-common words without rare labels", () => {
    const commonWords = [...frequencyTable()]
      .filter(([word, band]) => band === "common" && !/(?:ies|ied|ing|ed|es|s)$/.test(word))
      .map(([word]) => word)
      .sort()
      .slice(0, 300);

    expect(commonWords).toHaveLength(300);
    for (const word of commonWords) {
      expect(estimateBand(word), word).toBe("common");
    }
  });

  it("documents where the table and the curated starter set diverge", () => {
    // "a bit" is curated core but its rarest corpus component is common;
    // "make a decision" is curated common but every component is core.
    expect(starterEntry("a bit")?.band).toBe("core");
    expect(estimateBand("a bit")).toBe("common");
    expect(starterEntry("make a decision")?.band).toBe("common");
    expect(estimateBand("make a decision")).toBe("core");
  });

  it("falls back to the documented rule outside the table", () => {
    expect(estimateBand("talk it over qzxwv")).toBe("uncommon");
    expect(estimateBand("talk it over qzxwv", ["daily"])).toBe("common");
    expect(estimateBandFromRule("talk it over qzxwv", [])).toBe("uncommon");
    expect(estimateBand("back")).not.toBe(estimateBandFromRule("back", []));
  });

  it("keeps the rule for spellings the corpus build ignores", () => {
    expect(estimateBand("go-")).toBe("common");
    expect(estimateBand("goal-plan")).toBe("uncommon");
    expect(estimateBand("meticulous")).toBe("uncommon");
  });
});
