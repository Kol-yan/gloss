// Loads and validates the benchmark datasets (JSONL, one item per line).
// Validation is strict so that a typo in a dataset fails loudly instead of
// silently scoring a model against a wrong answer key.
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { PRACTICE_TASK_TYPES } from "@/server/practice/pedagogy";
import { normalizeText, splitSentences } from "@/lib/text";
import { normalizeWord } from "@/server/learning/priority/intake";
import { starterSet } from "@/server/learning/starter";
import { containsWords, missingTerms, uniqueRange } from "./scorers";

export const ROLES = ["proofread", "rewrite", "words", "dictation", "practice-output", "practice-pool"] as const;
export type BenchRole = (typeof ROLES)[number];

export const DATA_DIR = fileURLToPath(new URL("../data/", import.meta.url));
export const DATASET_FILES: Record<BenchRole, string> = {
  proofread: resolve(DATA_DIR, "proofread.jsonl"),
  rewrite: resolve(DATA_DIR, "rewrite.jsonl"),
  words: resolve(DATA_DIR, "words.jsonl"),
  dictation: resolve(DATA_DIR, "dictation.jsonl"),
  "practice-output": resolve(DATA_DIR, "practice-output.jsonl"),
  "practice-pool": resolve(DATA_DIR, "practice-pool.jsonl"),
};

const id = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const text = z.string().min(1).max(2000);

export const ProofreadItem = z.object({
  id,
  group: z.enum(["error", "clean"]),
  register: z.enum(["email", "chat", "note"]),
  text,
  errors: z.array(z.object({
    span: z.string().min(1),
    fixes: z.array(z.string().min(1)).min(1),
    topic: z.enum([
      "article", "tense", "preposition", "word-order", "false-friend", "collocation",
      "agreement", "plural", "verb-form", "pronoun", "comparison", "spelling", "punctuation",
    ]),
  }).strict()),
  note: z.string().optional(),
}).strict();
export type ProofreadItem = z.infer<typeof ProofreadItem>;

export const RewriteItem = z.object({
  id,
  // `heavy` and `unnatural` sentences are correct but deserve a clearer
  // version; `good` ones must be left alone.
  group: z.enum(["heavy", "unnatural", "good"]),
  register: z.enum(["email", "chat", "note"]),
  text,
  // What a suggestion must still say. "a|b" accepts either wording.
  keep: z.array(z.string().min(1)),
  // One good rewrite, as a reading aid and to test the app's own checks.
  reference: text.optional(),
}).strict();
export type RewriteItem = z.infer<typeof RewriteItem>;

export const WordsItem = z.object({
  id,
  // `fits`: one of the words says what the sentence says; `none`: no word
  // does, although some of them share its topic.
  group: z.enum(["fits", "none"]),
  register: z.enum(["email", "chat", "note"]),
  text,
  // The learner's words sent with the sentence, from the starter set, which
  // gives their meanings and levels.
  words: z.array(z.string().min(1)).min(1).max(8),
  // For `fits`: the word, and one good way to use it.
  word: z.string().optional(),
  original: z.string().optional(),
  replacement: z.string().optional(),
}).strict();
export type WordsItem = z.infer<typeof WordsItem>;

export const DictationItem = z.object({
  id,
  transcript: text,
  expected: text,
  accept: z.array(text).optional(),
  // Names, numbers and non-English words that must survive verbatim.
  keep: z.array(z.string().min(1)).optional(),
  note: z.string().optional(),
}).strict();
export type DictationItem = z.infer<typeof DictationItem>;

const outputVerdict = z.enum(["pass", "almost", "fail"]);
export const PracticeOutputItem = z.object({
  id,
  // `dont-know` items never reach a model, exactly as in the app.
  group: z.enum(["correct", "wrong", "other-meaning", "dont-know", "injection"]),
  taskType: z.enum(["define_in_own_words", "use_in_sentence"]),
  target: z.string().min(1),
  meaning: z.string().min(1),
  partOfSpeech: z.string().nullable(),
  answer: z.string().max(500),
  acceptable: z.array(outputVerdict).min(1),
}).strict();
export type PracticeOutputItem = z.infer<typeof PracticeOutputItem>;

export const PracticePoolItem = z.object({
  id,
  group: z.enum(["several-meanings", "one-meaning", "recorded-task"]),
  expression: z.string().min(1),
  meaning: z.string().min(1),
  // The step of the task ladder the word is asked for.
  rung: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
  // A recorded task goes to the app's quality check instead: is it shown to
  // the learner or dropped?
  recorded: z.object({
    taskType: z.enum(PRACTICE_TASK_TYPES),
    sentence: z.string(),
    situation: z.string().optional(),
    options: z.array(z.string()).min(4).max(6).optional(),
    acceptedAnswers: z.array(z.string()).min(1).max(4).optional(),
    hints: z.array(z.string()).optional(),
    expected: z.enum(["show", "drop"]),
  }).strict().optional(),
}).strict();
export type PracticePoolItem = z.infer<typeof PracticePoolItem>;

interface ItemTypes {
  proofread: ProofreadItem;
  rewrite: RewriteItem;
  words: WordsItem;
  dictation: DictationItem;
  "practice-output": PracticeOutputItem;
  "practice-pool": PracticePoolItem;
}
export type ItemFor<R extends BenchRole> = ItemTypes[R];

const SCHEMAS = {
  proofread: ProofreadItem, rewrite: RewriteItem, words: WordsItem, dictation: DictationItem,
  "practice-output": PracticeOutputItem, "practice-pool": PracticePoolItem,
} as const;

// Checks that go beyond the shape: positions must be addressable exactly the
// way the app addresses them, and the answer key must be self-consistent.
export function itemProblems(role: BenchRole, item: unknown): string[] {
  const problems: string[] = [];
  if (role === "proofread") {
    const entry = item as ProofreadItem;
    if (normalizeText(entry.text) !== entry.text) problems.push("text is not normalized");
    if (entry.group === "clean" && entry.errors.length > 0) problems.push("clean item has errors");
    if (entry.group === "error" && entry.errors.length === 0) problems.push("error item has no errors");
    const ranges = [];
    for (const error of entry.errors) {
      const range = uniqueRange(entry.text, error.span);
      if (!range) problems.push(`span not found exactly once: ${error.span}`);
      else ranges.push(range);
      if (error.fixes.includes(error.span)) problems.push(`a fix equals its span: ${error.span}`);
    }
    ranges.sort((a, b) => a.start - b.start);
    for (let i = 1; i < ranges.length; i++) {
      if (ranges[i].start < ranges[i - 1].end) problems.push("error spans overlap");
    }
  } else if (role === "rewrite") {
    const entry = item as RewriteItem;
    if (splitSentences(normalizeText(entry.text)).length !== 1 || normalizeText(entry.text) !== entry.text) problems.push("text is not one normalized sentence");
    if ((entry.group === "good") !== (entry.reference === undefined)) problems.push("only heavy and unnatural items have a reference");
    for (const term of missingTerms(entry.text, entry.keep)) problems.push(`keep term not in the text: ${term}`);
    if (entry.reference) for (const term of missingTerms(entry.reference, entry.keep)) problems.push(`keep term not in the reference: ${term}`);
  } else if (role === "words") {
    const entry = item as WordsItem;
    if (splitSentences(normalizeText(entry.text)).length !== 1 || normalizeText(entry.text) !== entry.text) problems.push("text is not one normalized sentence");
    for (const word of entry.words) if (!starterSet().byText.has(normalizeWord(word))) problems.push(`not in the starter set: ${word}`);
    const answer = [entry.word, entry.original, entry.replacement];
    if (answer.some((part) => (part === undefined) !== (entry.group === "none"))) problems.push("exactly the fits items have word, original and replacement");
    if (entry.word && !entry.words.includes(entry.word)) problems.push(`word is not among the words sent: ${entry.word}`);
    if (entry.original && !uniqueRange(entry.text, entry.original)) problems.push(`original not found exactly once: ${entry.original}`);
  } else if (role === "dictation") {
    const entry = item as DictationItem;
    for (const term of entry.keep ?? []) {
      if (!containsWords(entry.transcript, term)) problems.push(`keep term not spoken: ${term}`);
      if (!containsWords(entry.expected, term)) problems.push(`keep term not expected: ${term}`);
    }
  } else if (role === "practice-output") {
    const entry = item as PracticeOutputItem;
    if ((entry.group === "dont-know") !== (entry.answer === "")) problems.push("only dont-know items have an empty answer");
  } else if (role === "practice-pool") {
    const entry = item as PracticePoolItem;
    if ((entry.group === "recorded-task") !== Boolean(entry.recorded)) problems.push("only recorded-task items have a recorded task");
  }
  return problems;
}

export function parseDataset<R extends BenchRole>(role: R, content: string): ItemFor<R>[] {
  const items: ItemFor<R>[] = [];
  const seen = new Set<string>();
  const lines = content.split("\n");
  lines.forEach((line, index) => {
    if (!line.trim()) return;
    const where = `${role} line ${index + 1}`;
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch {
      throw new Error(`${where}: not valid JSON`);
    }
    const parsed = SCHEMAS[role].safeParse(json);
    if (!parsed.success) throw new Error(`${where}: ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
    const problems = itemProblems(role, parsed.data);
    if (problems.length > 0) throw new Error(`${where} (${parsed.data.id}): ${problems.join("; ")}`);
    if (seen.has(parsed.data.id)) throw new Error(`${where}: duplicate id ${parsed.data.id}`);
    seen.add(parsed.data.id);
    items.push(parsed.data as ItemFor<R>);
  });
  return items;
}

export async function loadDataset<R extends BenchRole>(role: R, path = DATASET_FILES[role]): Promise<ItemFor<R>[]> {
  return parseDataset(role, await readFile(path, "utf8"));
}
