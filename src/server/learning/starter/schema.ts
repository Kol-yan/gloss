// Schema and quality rules for the starter set (src/server/learning/starter/entries.ts).
//
// The loader is deliberately strict: a mistyped band, an example that does not
// contain the entry or a duplicated expression would surface later as a broken
// exercise, so it is caught here at test time and on first use.

import { z } from "zod";
import {
  CEFR_LEVELS,
  FREQUENCY_BANDS,
  STARTER_TAGS,
  type StarterEntry,
} from "./entries";

export const MAX_DEFINITION_WORDS = 12;
export const MIN_DEFINITION_WORDS = 2;
export const MIN_EXAMPLE_WORDS = 4;
export const MAX_WORDS_PER_ENTRY = 5;

const Text = z
  .string()
  .min(1)
  .max(60)
  .refine((value) => value === value.trim(), "leading or trailing whitespace")
  .refine((value) => !value.includes("  "), "repeated whitespace")
  .refine((value) => /^[\x20-\x7e]+$/.test(value), "printable ASCII only");

const Definition = z
  .string()
  .max(120)
  .refine((value) => value === value.trim(), "leading or trailing whitespace")
  .refine((value) => !value.includes("  "), "repeated whitespace")
  .refine((value) => /^[\x20-\x7e]+$/.test(value), "printable ASCII only")
  .refine((value) => !value.endsWith("."), "no trailing full stop")
  .refine((value) => {
    const words = countWords(value);
    return words >= MIN_DEFINITION_WORDS && words <= MAX_DEFINITION_WORDS;
  }, `definition must be ${MIN_DEFINITION_WORDS}-${MAX_DEFINITION_WORDS} words`);

const Example = z
  .string()
  .min(10)
  .max(200)
  .refine((value) => value === value.trim(), "leading or trailing whitespace")
  .refine((value) => !value.includes("  "), "repeated whitespace")
  .refine((value) => /^[\x20-\x7e]+$/.test(value), "printable ASCII only")
  .refine((value) => /^[A-Z0-9"']/.test(value), "example starts with a capital letter")
  .refine((value) => /[.!?]$/.test(value), "example ends with a sentence mark");

export const COLLOCATIONS_PER_ENTRY = 3;
export const MIN_MORPHOLOGY_WORDS = 4;
export const MAX_MORPHOLOGY_WORDS = 20;

// American IPA between slashes. The pattern admits ASCII letters, the IPA
// letters and marks, a syllable dot and spaces between the words of an
// expression. A plain spelling such as "/adjust/" has no IPA mark or vowel
// symbol and is rejected. Written with escapes so this file stays ASCII.
const IPA_SHAPE = /^\/[a-zA-Zæðŋθɐ-ʯ̃͡ˈˌːˑ. ]+\/$/;
const IPA_MARK = /[əɪʊʌɑɔæɛɚɝŋʃʒθðˈˌɡ]/;
const IPA_VOWEL = /[aeiouɑɔæəɛɚɝɪʊʌ]/;

export function isAmericanIpa(value: string): boolean {
  return IPA_SHAPE.test(value) && IPA_MARK.test(value) && IPA_VOWEL.test(value.slice(1, -1));
}

const Pronunciation = z
  .string()
  .max(120)
  .refine((value) => value === value.trim(), "leading or trailing whitespace")
  .refine((value) => !value.includes("  "), "repeated whitespace")
  .refine(isAmericanIpa, "pronunciation must be American IPA between slashes");

const Morphology = z
  .string()
  .max(160)
  .refine((value) => value === value.trim(), "leading or trailing whitespace")
  .refine((value) => /^[\x20-\x7e]+$/.test(value), "printable ASCII only")
  .refine((value) => {
    const words = countWords(value);
    return words >= MIN_MORPHOLOGY_WORDS && words <= MAX_MORPHOLOGY_WORDS;
  }, `structure note must be ${MIN_MORPHOLOGY_WORDS}-${MAX_MORPHOLOGY_WORDS} words`);

const Phrase = z
  .string()
  .min(1)
  .max(100)
  .refine((value) => value === value.trim(), "leading or trailing whitespace")
  .refine((value) => !value.includes("  "), "repeated whitespace")
  .refine((value) => /^[\x20-\x7e]+$/.test(value), "printable ASCII only")
  .refine((value) => !/[.!?]$/.test(value), "a phrase is not a sentence");

const Origin = z
  .string()
  .max(120)
  .refine((value) => value === value.trim(), "leading or trailing whitespace")
  .refine((value) => /^[\x20-\x7e]+$/.test(value), "printable ASCII only");

// Dictionary-style marks that a copied sense would carry.
const DICTIONARY_MARKS = /[;()[\]]/;

export const StarterEntrySchema = z
  .object({
    text: Text,
    band: z.enum(FREQUENCY_BANDS),
    level: z.enum(CEFR_LEVELS),
    definition: Definition,
    example: Example,
    tags: z.array(z.enum(STARTER_TAGS)).min(1).max(3),
    morphology: Morphology,
    collocations: z.array(Phrase).length(COLLOCATIONS_PER_ENTRY),
    pronunciation: Pronunciation,
    origin: Origin.optional(),
    partOfSpeech: z.string().trim().min(1).max(40).optional(),
    confusables: z.array(z.string().trim().min(1).max(100)).max(8).optional(),
    translation: z.string().trim().min(1).max(120).optional(),
    transparent: z.boolean().optional(),
    senses: z.array(z.object({ id: z.string().min(1).max(40), gloss: z.string().trim().min(2).max(120), example: Example.optional() }).strict()).min(1).max(6).optional(),
  })
  .strict()
  .superRefine((entry, ctx) => {
    const words = countWords(entry.text);
    if (words > MAX_WORDS_PER_ENTRY) {
      ctx.addIssue({ code: "custom", path: ["text"], message: `at most ${MAX_WORDS_PER_ENTRY} words` });
    }
    if (!exampleContains(entry.example, entry.text)) {
      ctx.addIssue({ code: "custom", path: ["example"], message: "example must contain the entry, inflected or not" });
    }
    if (entry.definition.toLowerCase().includes(entry.text.toLowerCase())) {
      ctx.addIssue({ code: "custom", path: ["definition"], message: "definition must not repeat the entry" });
    }
    if (exampleContains(entry.definition, entry.text)) {
      ctx.addIssue({ code: "custom", path: ["definition"], message: "definition must not contain a form of the entry" });
    }
    if (DICTIONARY_MARKS.test(entry.definition)) {
      ctx.addIssue({ code: "custom", path: ["definition"], message: "definition must be plain prose, no semicolons or brackets" });
    }
    if (new Set(entry.tags).size !== entry.tags.length) {
      ctx.addIssue({ code: "custom", path: ["tags"], message: "duplicate tag" });
    }
    // Hint text built from this data must never give the answer away. A
    // structure note, origin or definition that contains the entry or one of
    // its forms would show it to the learner.
    if (exampleContains(entry.morphology, entry.text)) {
      ctx.addIssue({ code: "custom", path: ["morphology"], message: "structure note must not contain the entry" });
    }
    if (entry.origin !== undefined && exampleContains(entry.origin, entry.text)) {
      ctx.addIssue({ code: "custom", path: ["origin"], message: "origin note must not contain the entry" });
    }
    const seen = new Set<string>();
    entry.collocations.forEach((phrase, index) => {
      if (!hasBasePhrase(phrase, entry.text)) {
        ctx.addIssue({ code: "custom", path: ["collocations", index], message: "each phrase must contain the entry in base form" });
      } else if (exampleContains(removeBasePhrase(phrase, entry.text), entry.text)) {
        ctx.addIssue({ code: "custom", path: ["collocations", index], message: "phrase must not contain another form of the entry" });
      }
      const key = normalizeEntryText(phrase);
      if (seen.has(key)) ctx.addIssue({ code: "custom", path: ["collocations", index], message: "duplicate phrase" });
      seen.add(key);
    });
  });

export const StarterSetSchema = z.array(StarterEntrySchema);

// Tokens of a text, lower case, split on anything that is not a letter, digit
// or apostrophe. Used to match a base phrase as whole words.
function tokens(value: string): string[] {
  return value.toLowerCase().split(/[^a-z0-9']+/).filter(Boolean);
}

// True when the entry appears exactly in base form as consecutive words.
export function hasBasePhrase(value: string, text: string): boolean {
  const haystack = tokens(value);
  const needle = tokens(text);
  if (needle.length === 0) return false;
  for (let start = 0; start + needle.length <= haystack.length; start += 1) {
    if (needle.every((part, offset) => haystack[start + offset] === part)) return true;
  }
  return false;
}

// The phrase with the entry taken out, so only the words around it are left.
function removeBasePhrase(value: string, text: string): string {
  const needle = tokens(text);
  const words = tokens(value);
  const kept: string[] = [];
  for (let index = 0; index < words.length; ) {
    const matches = needle.length > 0 && needle.every((part, offset) => words[index + offset] === part);
    if (matches) index += needle.length;
    else kept.push(words[index++]);
  }
  return kept.join(" ");
}

// Set-level rules: a duplicated definition or example, or a definition that
// copies six consecutive words of another entry's definition, reads as copied.
export const COPY_RUN_WORDS = 6;

function wordRuns(value: string, size: number): Set<string> {
  const words = tokens(value);
  const runs = new Set<string>();
  for (let index = 0; index + size <= words.length; index += 1) {
    runs.add(words.slice(index, index + size).join(" "));
  }
  return runs;
}

export function copyIssues(entries: readonly StarterEntry[]): string[] {
  const issues: string[] = [];
  const definitions = new Map<string, string>();
  const examples = new Map<string, string>();
  const runOwners = new Map<string, string>();
  for (const entry of entries) {
    const definitionKey = tokens(entry.definition).join(" ");
    const exampleKey = tokens(entry.example).join(" ");
    const otherDefinition = definitions.get(definitionKey);
    if (otherDefinition) issues.push(`${entry.text}: definition duplicates ${otherDefinition}`);
    else definitions.set(definitionKey, entry.text);
    const otherExample = examples.get(exampleKey);
    if (otherExample) issues.push(`${entry.text}: example duplicates ${otherExample}`);
    else examples.set(exampleKey, entry.text);
    for (const run of wordRuns(entry.definition, COPY_RUN_WORDS)) {
      const owner = runOwners.get(run);
      if (owner && owner !== entry.text) {
        issues.push(`${entry.text}: definition copies wording of ${owner}`);
        break;
      }
      runOwners.set(run, entry.text);
    }
  }
  return issues;
}

export function countWords(value: string): number {
  const matches = value.match(/[A-Za-z0-9]+(?:['-][A-Za-z0-9]+)*/g);
  return matches ? matches.length : 0;
}

// The example may use the entry in another form ("decide" -> "decided"), so a
// single word matches its stem and an expression matches word by word.
export function exampleContains(example: string, text: string): boolean {
  const haystack = example.toLowerCase().split(/[^a-z0-9']+/).filter(Boolean);
  const parts = text.toLowerCase().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return false;
  for (let start = 0; start + parts.length <= haystack.length; start += 1) {
    if (parts.every((part, offset) => inflected(haystack[start + offset], part))) return true;
  }
  return false;
}

function inflected(word: string, base: string): boolean {
  if (word === base) return true;
  const stems = new Set([base, stripE(base), doubleConsonant(base), stripY(base), yToI(base)]);
  const endings = ["s", "es", "ed", "d", "ing", "'s", "'"];
  for (const stem of stems) {
    if (!stem) continue;
    for (const ending of endings) {
      if (word === stem + ending) return true;
    }
  }
  // Irregular past forms worth covering for the entries that have one.
  return IRREGULAR[base]?.includes(word) ?? false;
}

const IRREGULAR: Record<string, string[]> = {
  buy: ["bought"],
  choose: ["chose", "chosen"],
  deal: ["dealt"],
  find: ["found"],
  get: ["got", "gotten"],
  give: ["gave", "given"],
  go: ["went", "gone"],
  hold: ["held"],
  keep: ["kept"],
  lead: ["led"],
  make: ["made"],
  leave: ["left"],
  meet: ["met"],
  pay: ["paid"],
  run: ["ran"],
  say: ["said"],
  see: ["saw", "seen"],
  sell: ["sold"],
  send: ["sent"],
  set: ["set"],
  speak: ["spoke", "spoken"],
  spend: ["spent"],
  take: ["took", "taken"],
  tell: ["told"],
  think: ["thought"],
  understand: ["understood"],
  write: ["wrote", "written"],
};

function stripE(base: string): string {
  return base.endsWith("e") ? base.slice(0, -1) : base;
}

function doubleConsonant(base: string): string {
  return /[^aeiou][aeiou][bdgklmnprt]$/.test(base) ? base + base.slice(-1) : base;
}

// "carry" -> "carried", "justify" -> "justified".
function stripY(base: string): string {
  return base.endsWith("y") && !/[aeiou]y$/.test(base) ? base.slice(0, -1) : base;
}

function yToI(base: string): string {
  return stripY(base) + "i";
}

export interface StarterSetStats {
  total: number;
  byBand: Record<string, number>;
  byLevel: Record<string, number>;
  words: number;
  expressions: number;
}

export interface LoadedStarterSet {
  entries: StarterEntry[];
  byText: Map<string, StarterEntry>;
  stats: StarterSetStats;
}

export class StarterSetError extends Error {
  constructor(readonly issues: string[]) {
    super(`starter set is invalid: ${issues.slice(0, 5).join("; ")}`);
    this.name = "StarterSetError";
  }
}

export function normalizeEntryText(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

// Validates the whole set and indexes it by lower-cased text.
export function loadStarterSet(input: unknown): LoadedStarterSet {
  const parsed = StarterSetSchema.safeParse(input);
  if (!parsed.success) {
    throw new StarterSetError(
      parsed.error.issues.map((issue) => `${issue.path.join(".") || "set"}: ${issue.message}`),
    );
  }
  const issues: string[] = [];
  const byText = new Map<string, StarterEntry>();
  const sorted: StarterEntry[] = [];
  for (const entry of parsed.data) {
    const key = normalizeEntryText(entry.text);
    if (byText.has(key)) issues.push(`${entry.text}: duplicated expression`);
    else byText.set(key, entry);
    sorted.push(entry);
  }
  const roots = new Map<string, string>();
  for (const entry of parsed.data) {
    const root = rootOf(entry.text);
    const other = roots.get(root);
    if (other) issues.push(`${entry.text}: shares its stem with ${other}`);
    else roots.set(root, entry.text);
  }
  issues.push(...copyIssues(parsed.data));
  if (issues.length > 0) throw new StarterSetError(issues);
  return { entries: sorted, byText, stats: starterSetStats(sorted) };
}

// "decided" and "decide" would be two cards for one word.
export function rootOf(text: string): string {
  return normalizeEntryText(text)
    .split(" ")
    .map((word) => {
      if (word.endsWith("ing")) {
        const stem = word.slice(0, -3);
        return stripE(stem) === stem ? stem : stripE(stem);
      }
      if (word.endsWith("ed")) return word.slice(0, -2);
      return word.replace(/(?:es|s)$/, "");
    })
    .map(stripE)
    .join(" ");
}

export function starterSetStats(entries: readonly StarterEntry[]): StarterSetStats {
  const byBand: Record<string, number> = Object.fromEntries(FREQUENCY_BANDS.map((band) => [band, 0]));
  const byLevel: Record<string, number> = Object.fromEntries(CEFR_LEVELS.map((level) => [level, 0]));
  let words = 0;
  let expressions = 0;
  for (const entry of entries) {
    byBand[entry.band] += 1;
    byLevel[entry.level] += 1;
    if (entry.text.includes(" ")) expressions += 1;
    else words += 1;
  }
  return { total: entries.length, byBand, byLevel, words, expressions };
}
