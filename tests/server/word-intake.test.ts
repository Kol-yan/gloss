import { describe, expect, it } from "vitest";
import { estimateBand, estimateBandFromRule, entryRung, normalizeWord, wordCheckOutcome } from "@/server/learning/priority/intake";
import { frequencyBandFromTable } from "@/server/learning/priority/frequency-bands";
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
    // Every component is in the table; "corners" is the rarest, so a curated
    // common phrase estimates as uncommon and the curated band still wins.
    expect(estimateBand("cut corners")).toBe("uncommon");
    expect(starterEntry("cut corners")?.band).not.toBe("uncommon");
    // A phrase with a component missing from the table falls back to the rule.
    expect(frequencyBandFromTable("talk it over qzxwv")).toBeUndefined();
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
