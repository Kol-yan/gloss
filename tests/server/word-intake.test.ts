import { describe, expect, it } from "vitest";
import { estimateBand, estimateBandFromRule, entryRung, normalizeWord, wordCheckOutcome } from "@/server/learning/priority/intake";
import { baseFormForSavedExpression, frequencyBandFromTable, frequencyTable } from "@/server/learning/priority/frequency-bands";
import { starterEntry } from "@/server/learning/starter";

function withFrequencyRowRemoved<T>(word: string, run: () => T): T {
  const table = frequencyTable();
  const ownBand = table.get(word);
  if (ownBand === undefined) return run();
  table.delete(word);
  try {
    return run();
  } finally {
    table.set(word, ownBand);
  }
}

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
    // A component's own row wins. A base row supplies a band only when that
    // component has no direct row, while a matching starter entry stays curated.
    expect(estimateBand("cut corners")).toBe("uncommon");
    withFrequencyRowRemoved("corners", () => {
      expect(estimateBand("cut corners")).toBe(estimateBand("cut corner"));
      expect(estimateBand("cut corners")).toBe("common");
    });
    expect(starterEntry("cut corners")?.band).not.toBe("common");
    // A phrase with a component missing from the table falls back to the rule.
    expect(frequencyBandFromTable("talk it over qzxwv")).toBeUndefined();
  });

  it("uses a base-form band only when the surface form has no table row", () => {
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
      withFrequencyRowRemoved(savedForm, () => {
        expect(estimateBand(savedForm), savedForm).toBe(estimateBand(baseForm));
      });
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
      withFrequencyRowRemoved(savedForm, () => {
        expect(estimateBand(savedForm), savedForm).toBe(expectedBand);
      });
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
      withFrequencyRowRemoved(inflected, () => {
        expect(estimateBand(inflected), inflected).toBe(expectedBand);
      });
    }
    const doubledBasePhrases = [
      ["filled in", "fill in", "common"],
      ["selling out", "sell out", "common"],
    ] as const;
    for (const [inflected, base, expectedBand] of doubledBasePhrases) {
      expect(estimateBand(base), base).toBe(expectedBand);
      withFrequencyRowRemoved(inflected.split(" ")[0] ?? "", () => {
        expect(estimateBand(inflected), inflected).toBe(expectedBand);
      });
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
      withFrequencyRowRemoved(inflected.split(" ")[0] ?? "", () => {
        expect(estimateBand(inflected), inflected).toBe(estimateBand(base));
      });
    }
    withFrequencyRowRemoved("playing", () => {
      expect(estimateBand("playing along")).toBe(estimateBand("play along"));
    });
  });

  it("uses base forms for phrase components when their surface rows are missing", () => {
    withFrequencyRowRemoved("came", () => {
      expect(estimateBand("came across")).toBe(estimateBand("come across"));
    });
    withFrequencyRowRemoved("made", () => {
      expect(estimateBand("made a decision")).toBe(estimateBand("make a decision"));
    });
    withFrequencyRowRemoved("comes", () => {
      expect(estimateBand("comes across")).toBe(estimateBand("come across"));
    });
    expect(estimateBand("COME ACROSS")).toBe(estimateBand("come across"));
    for (const [surface, base, phraseTail] of [
      ["compared", "compare", "notes"],
      ["panicking", "panic", "about"],
      ["played", "play", "out"],
      ["shows", "show", "up"],
      ["opened", "open", "up"],
      ["fixing", "fix", "up"],
    ] as const) {
      withFrequencyRowRemoved(surface, () => {
        expect(estimateBand(`${surface} ${phraseTail}`))
          .toBe(estimateBand(`${base} ${phraseTail}`));
      });
    }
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

  it("uses each frequent word's own table row before considering a stem", () => {
    const words = [
      "this", "his", "need", "morning", "bring", "during", "nothing",
      "always", "hundred", "status", "speed", "analysis", "evening", "playing",
    ];
    for (const word of words) {
      const ownBand = frequencyTable().get(word);
      expect(ownBand, `${word} table row`).toBeDefined();
      expect(frequencyBandFromTable(word), word).toBe(ownBand);
    }
    expect(frequencyBandFromTable("bring in")).toBe("core");
  });

  it("stores the accepted captured forms by their base while keeping direct words intact", () => {
    for (const [surface, base] of [
      ["came across", "come across"],
      ["played", "play"],
      ["shows", "show"],
      ["opened", "open"],
      ["playing along", "play along"],
    ] as const) {
      expect(baseFormForSavedExpression(surface), surface).toBe(base);
    }
    for (const word of [
      "this", "his", "need", "during", "nothing", "morning", "thing", "series", "spring", "gas",
      "red", "bed", "feed", "yes", "seed", "ring", "clothing",
    ]) {
      expect(baseFormForSavedExpression(word), word).toBe(word);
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
