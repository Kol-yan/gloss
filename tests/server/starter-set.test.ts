import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { BATCH_A_EXPRESSIONS } from "@/server/learning/starter/batches/batch-a-expressions";
import { BATCH_B_EXPRESSIONS } from "@/server/learning/starter/batches/batch-b-expressions";
import { BATCH_C_WORDS } from "@/server/learning/starter/batches/batch-c-words";
import { BATCH_D_WORDS } from "@/server/learning/starter/batches/batch-d-words";
import { BATCH_E_UPPER_1 } from "@/server/learning/starter/batches/batch-e-upper-1";
import { BATCH_F_UPPER_2 } from "@/server/learning/starter/batches/batch-f-upper-2";
import { BATCH_G_UPPER_3 } from "@/server/learning/starter/batches/batch-g-upper-3";
import { CEFR_LEVELS } from "@/server/learning/starter/entries";
import { PREVIOUS_DEFINITIONS } from "@/server/learning/starter/previous-definitions";
import { starterLevelMinimum } from "@/server/learning/priority/settings";
import { STARTER_ENTRIES } from "@/server/learning/starter/entries-data";
import { starterEntry, starterSet } from "@/server/learning/starter";
import { buildPracticeHintSteps, buildStuckPracticeNote, practiceHintLeaks } from "@/server/practice/hints";
import { containsPhrase } from "@/server/practice/text";
import {
  countWords,
  exampleContains,
  loadStarterSet,
  MAX_DEFINITION_WORDS,
  normalizeEntryText,
  StarterSetError,
} from "@/server/learning/starter/schema";

const BATCHES = [
  BATCH_A_EXPRESSIONS,
  BATCH_B_EXPRESSIONS,
  BATCH_C_WORDS,
  BATCH_D_WORDS,
  BATCH_E_UPPER_1,
  BATCH_F_UPPER_2,
  BATCH_G_UPPER_3,
];

// Pronunciation is written with escapes so this file stays ASCII.
const valid = () => ({
  text: "make a decision",
  band: "core",
  level: "A2",
  definition: "choose one option after thinking",
  example: "We need to make a decision before Friday.",
  tags: ["work"],
  morphology: "verb make plus article a plus noun decision",
  collocations: ["make a decision quickly", "make a decision together", "make a decision about it"],
  pronunciation: "/meɪk ə dɪˈsɪʒən/",
});

describe("starter set data", () => {
  const loaded = starterSet();

  it("holds at least 650 entries, single words and common expressions", () => {
    expect(loaded.entries).toHaveLength(STARTER_ENTRIES.length);
    expect(loaded.stats.total).toBeGreaterThanOrEqual(650);
    expect(loaded.stats.words).toBeGreaterThanOrEqual(150);
    expect(loaded.stats.expressions).toBeGreaterThanOrEqual(150);
  });

  it("keeps every batch file to at most one hundred entries", () => {
    for (const batch of BATCHES) {
      expect(batch.length).toBeGreaterThan(0);
      expect(batch.length).toBeLessThanOrEqual(100);
    }
    expect(BATCHES.reduce((sum, batch) => sum + batch.length, 0)).toBe(loaded.stats.total);
  });

  it("spreads entries across every band, and fills Word check and a month of practice at every level", () => {
    for (const band of ["core", "common", "uncommon"]) {
      expect(loaded.stats.byBand[band], band).toBeGreaterThanOrEqual(40);
    }
    // Rare words are kept few on purpose: the set favours words learners will use.
    expect(loaded.stats.byBand.rare, "rare").toBeGreaterThanOrEqual(30);
    for (const level of CEFR_LEVELS) {
      expect(loaded.stats.byLevel[level], level).toBeGreaterThanOrEqual(starterLevelMinimum(level));
    }
    expect(Object.values(loaded.stats.byBand).reduce((sum, n) => sum + n, 0)).toBe(loaded.stats.total);
    expect(Object.values(loaded.stats.byLevel).reduce((sum, n) => sum + n, 0)).toBe(loaded.stats.total);
  });

  it("remembers every earlier definition, so saved copies can be corrected", () => {
    for (const [text, definitions] of Object.entries(PREVIOUS_DEFINITIONS)) {
      expect(starterEntry(text), text).toBeDefined();
      expect(definitions, text).not.toContain(starterEntry(text)!.definition);
    }
    // Changed a definition? Add its old text to PREVIOUS_DEFINITIONS, then
    // update this fingerprint of all definitions.
    const fingerprint = createHash("sha256")
      .update(loaded.entries.map((entry) => `${entry.text}|${entry.definition}`).sort().join("\n"))
      .digest("hex").slice(0, 16);
    expect(fingerprint).toBe("4337240d4873c1eb");
  });

  it("keeps every definition within the word cap and outside the entry", () => {
    for (const entry of loaded.entries) {
      expect(countWords(entry.definition), entry.text).toBeLessThanOrEqual(MAX_DEFINITION_WORDS);
      expect(entry.definition.toLowerCase(), entry.text).not.toContain(entry.text.toLowerCase());
      expect(exampleContains(entry.definition, entry.text), entry.text).toBe(false);
    }
  });

  it("gives every entry an example sentence containing the entry", () => {
    for (const entry of loaded.entries) {
      expect(exampleContains(entry.example, entry.text), `${entry.text}: ${entry.example}`).toBe(true);
      expect(entry.example, entry.text).toMatch(/[.!?]$/);
    }
  });

  it("gives every entry a structure note, three phrases and an American pronunciation", () => {
    for (const entry of loaded.entries) {
      expect(entry.morphology.length, entry.text).toBeGreaterThan(0);
      expect(entry.collocations, entry.text).toHaveLength(3);
      expect(entry.pronunciation, entry.text).toMatch(/^\/.+\/$/);
      for (const phrase of entry.collocations) {
        expect(containsPhrase(phrase, entry.text), `${entry.text}: ${phrase}`).toBe(true);
      }
    }
  });

  it("keeps the answer out of every hint built from the data, over the whole set", () => {
    for (const entry of loaded.entries) {
      const data = {
        expression: entry.text,
        answer: entry.text,
        acceptedAnswers: [entry.text],
        meaning: entry.definition,
        origin: entry.origin ?? null,
        morphology: entry.morphology,
        collocations: entry.collocations,
        confusables: entry.confusables ?? [],
        translation: null,
      };
      const steps = [...buildPracticeHintSteps(data), buildStuckPracticeNote(data)];
      for (const step of steps) {
        expect(practiceHintLeaks(step, data), `${entry.text}: ${step}`).toBe(false);
      }
    }
  });

  it("has no expression or stem shared between two batches", () => {
    const owners = new Map<string, number>();
    for (const [index, batch] of BATCHES.entries()) {
      for (const entry of batch) {
        const key = normalizeEntryText(entry.text);
        expect(owners.get(key), `${entry.text} in batches ${owners.get(key)} and ${index}`).toBeUndefined();
        owners.set(key, index);
      }
    }
  });

  it("names only other entries as confusables, and in both directions", () => {
    for (const entry of loaded.entries) {
      for (const other of entry.confusables ?? []) {
        expect(other, entry.text).not.toBe(entry.text);
        expect(starterEntry(other)?.confusables, `${entry.text}: ${other}`).toContain(entry.text);
      }
    }
  });

  it("indexes entries by normalized text", () => {
    expect(starterEntry("  Make A   Decision ")?.text).toBe("make a decision");
    expect(starterEntry("not in the starter set")).toBeUndefined();
    expect(loaded.byText.size).toBe(loaded.entries.length);
  });
});

describe("loadStarterSet", () => {
  // An entry whose phrases contain its own text, so only the rule under test fails.
  const entryFor = (text: string, overrides: Record<string, unknown> = {}) => ({
    ...valid(),
    text,
    collocations: [`${text} quickly`, `${text} together`, `${text} about it`],
    ...overrides,
  });

  it("accepts a well-formed entry", () => {
    const loaded = loadStarterSet([valid()]);
    expect(loaded.byText.get("make a decision")?.level).toBe("A2");
    expect(loaded.stats).toMatchObject({ total: 1, words: 0, expressions: 1 });
  });

  it("rejects a definition over the word cap", () => {
    const entry = valid();
    entry.definition = "one two three four five six seven eight nine ten eleven twelve thirteen fourteen";
    expect(() => loadStarterSet([entry])).toThrow(StarterSetError);
  });

  it("rejects an example that does not contain the entry", () => {
    const entry = valid();
    entry.example = "We need to talk about the schedule.";
    expect(() => loadStarterSet([entry])).toThrow(/example must contain the entry/);
  });

  it("rejects a duplicated expression regardless of case", () => {
    const first = entryFor("look into", { example: "We will look into the report today.", definition: "examine a matter closely" });
    const second = entryFor("Look Into", { example: "We will look into the report today.", definition: "study a problem in depth" });
    expect(() => loadStarterSet([first, second])).toThrow(/duplicated expression/);
  });

  it("rejects two entries with the same stem", () => {
    const first = entryFor("decide", { example: "We decide together.", definition: "pick one option" });
    const second = entryFor("deciding", { level: "B1", example: "Deciding takes time.", definition: "choosing between options", morphology: "verb with an -ing form" });
    expect(() => loadStarterSet([first, second])).toThrow(/shares its stem/);
  });

  it("rejects an unknown band, level or tag", () => {
    expect(() => loadStarterSet([{ ...valid(), band: "frequent" }])).toThrow(StarterSetError);
    expect(() => loadStarterSet([{ ...valid(), level: "A1" }])).toThrow(StarterSetError);
    expect(() => loadStarterSet([{ ...valid(), tags: ["sports"] }])).toThrow(StarterSetError);
  });

  it("rejects non-ASCII definitions and an empty tag list", () => {
    expect(() => loadStarterSet([{ ...valid(), definition: "\u0432\u044b\u0431\u0440\u0430\u0442\u044c \u0432\u0430\u0440\u0438\u0430\u043d\u0442" }])).toThrow(StarterSetError);
    expect(() => loadStarterSet([{ ...valid(), tags: [] }])).toThrow(StarterSetError);
  });

  it("rejects an entry without a structure note, phrases or pronunciation", () => {
    const { morphology: _morphology, ...noMorphology } = valid();
    expect(() => loadStarterSet([noMorphology])).toThrow(StarterSetError);
    expect(() => loadStarterSet([{ ...valid(), collocations: ["make a decision quickly"] }])).toThrow(StarterSetError);
    const { pronunciation: _pronunciation, ...noPronunciation } = valid();
    expect(() => loadStarterSet([noPronunciation])).toThrow(StarterSetError);
  });

  it("rejects a pronunciation that is a plain spelling rather than IPA", () => {
    expect(() => loadStarterSet([{ ...valid(), pronunciation: "/make a decision/" }])).toThrow(StarterSetError);
    expect(() => loadStarterSet([{ ...valid(), pronunciation: "/adjust/" }])).toThrow(StarterSetError);
  });

  it("rejects a hint that gives the answer away", () => {
    expect(() => loadStarterSet([{ ...valid(), morphology: "make a decision by hand" }])).toThrow(/structure note must not contain the entry/);
    expect(() => loadStarterSet([{ ...valid(), collocations: ["made a decision fast", "make a decision", "make a decision now"] }])).toThrow(StarterSetError);
    expect(() => loadStarterSet([{ ...valid(), origin: "From a phrase that makes a decision" }])).toThrow(/origin note must not contain the entry/);
    expect(() => loadStarterSet([{ ...valid(), collocations: ["make a decision", "make a decision now", "make a decision fast"] }])).not.toThrow();
  });

  it("rejects a definition with another form of the entry or dictionary marks", () => {
    expect(() => loadStarterSet([entryFor("plan", { example: "We plan the trip.", definition: "a planned set of steps" })])).toThrow(/form of the entry/);
    expect(() => loadStarterSet([{ ...valid(), definition: "choose one option; pick one" }])).toThrow(/no semicolons/);
  });

  it("rejects duplicated definitions and definitions that copy wording from another entry", () => {
    const first = entryFor("make a decision", { definition: "the act of making a clear choice between several options" });
    const second = entryFor("decide", { example: "We decide before Friday.", definition: "a way of making a clear choice between several things" });
    expect(() => loadStarterSet([first, { ...second, definition: first.definition }])).toThrow(/definition duplicates/);
    expect(() => loadStarterSet([first, second])).toThrow(/copies wording of make a decision/);
  });

  it("rejects a duplicated example", () => {
    const first = entryFor("decide", { example: "We will settle it and decide before Friday.", definition: "pick one option" });
    const second = entryFor("settle", { example: "We will settle it and decide before Friday.", definition: "end an argument" });
    expect(() => loadStarterSet([first, second])).toThrow(/example duplicates/);
  });
});

describe("exampleContains", () => {
  it("matches inflected forms of a single word", () => {
    expect(exampleContains("She suggested a new plan.", "suggest")).toBe(true);
    expect(exampleContains("We were planning the trip.", "plan")).toBe(true);
    expect(exampleContains("He bought a new laptop.", "buy")).toBe(true);
    expect(exampleContains("They carried the boxes upstairs.", "carry")).toBe(true);
    expect(exampleContains("She justified her choice clearly.", "justify")).toBe(true);
    expect(exampleContains("They study every evening.", "studies")).toBe(false);
  });

  it("matches an expression word by word in an inflected form", () => {
    expect(exampleContains("We made a decision quickly.", "make a decision")).toBe(true);
    expect(exampleContains("I am looking forward to the trip.", "look forward to")).toBe(true);
    expect(exampleContains("A decision was made quickly.", "make a decision")).toBe(false);
  });

  it("does not match a substring inside another word", () => {
    expect(exampleContains("The art fair is open.", "fair")).toBe(true);
    expect(exampleContains("The artfulness of the plan is clear.", "art")).toBe(false);
  });
});

describe("normalizeEntryText", () => {
  it("lower-cases and collapses whitespace", () => {
    expect(normalizeEntryText("  Keep   In Mind ")).toBe("keep in mind");
  });
});
