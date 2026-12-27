import { createHash } from "node:crypto";
import { newId } from "../ids";
import { starterSet } from "../learning/starter";
import type { StarterEntry } from "../learning/starter/entries";
import { givesMeaningAway, meaningsOverlap } from "./content-rules";
import type { PoolExercise } from "./exercise-pool";
import type { PracticeTaskType } from "./pedagogy";
import { curatedExampleFor } from "./senses";
import { containsPhrase, containsPhraseForm, normalizeForMatch } from "./text";

// Tasks built without a model, for a word whose prepared task is late or could
// not be made. They ask for the meaning the learner is studying and take the
// wrong choices from the starter set, so there is always exactly one answer.

export interface StandInTask { taskType: PracticeTaskType; exercise: PoolExercise }

const NEAREST_POOL = 40;
const SPARE_EXPRESSIONS = 3;

function wordCount(text: string): number {
  return text.trim().split(/\s+/).length;
}

// "phrasal verb: ..." and "irregular verb whose ..." are both verbs.
function wordKind(entry: StarterEntry | undefined): string {
  return entry?.morphology.match(/\b(verb|noun|adjective|adverb|preposition\w*|conjunction)\b/i)?.[1].toLowerCase() ?? "";
}

function otherEntries(expressionId: string, target: string, meaning: string): StarterEntry[] {
  const own = starterSet().byText.get(target.toLowerCase().replace(/\s+/g, " ").trim());
  const avoid = new Set((own?.confusables ?? []).map(normalizeForMatch));
  const order = (entry: StarterEntry) => createHash("sha256").update(`${expressionId}:${entry.text}`).digest("hex");
  const kind = wordKind(own);
  const several = wordCount(target) > 1;
  // A word from the same part of life is a choice worth thinking about.
  const topics = new Set(own?.tags);
  return [...starterSet().byText.values()]
    .filter((entry) => normalizeForMatch(entry.text) !== normalizeForMatch(target) && !avoid.has(normalizeForMatch(entry.text)) &&
      !containsPhraseForm(entry.definition, target) && !containsPhraseForm(meaning, entry.text) &&
      // Every sense counts: another meaning of a wrong choice could be the right one.
      ![entry.definition, ...(entry.senses ?? []).map((sense) => sense.gloss)].some((gloss) => meaningsOverlap(meaning, gloss)))
    .map((entry) => ({ entry, order: order(entry),
      fit: (kind && wordKind(entry) === kind ? 0 : 2) + ((wordCount(entry.text) > 1) === several ? 0 : 1) +
        (topics.size === 0 || entry.tags.some((tag) => topics.has(tag)) ? 0 : 0.5) }))
    .sort((a, b) => a.fit - b.fit || (a.order < b.order ? -1 : 1))
    .map(({ entry }) => entry);
}

// Expressions of the same kind that do not have this meaning. They stand by for
// a generated task whose own wrong options turn out to fit.
export function spareExpressions(input: { expressionId: string; target: string; meaning: string }): string[] {
  return otherEntries(input.expressionId, input.target, input.meaning).slice(0, SPARE_EXPRESSIONS).map((entry) => entry.text);
}

// Written like the learner's meaning, so the form does not mark the answer.
function likeMeaning(definition: string, meaning: string, verbs: boolean): string {
  let text = definition;
  if (verbs && /^to\s/i.test(meaning)) text = `to ${text.replace(/^to\s+/i, "")}`;
  if (/^\p{Lu}/u.test(meaning)) text = text.charAt(0).toUpperCase() + text.slice(1);
  return /[.]$/.test(meaning) ? `${text.replace(/[.]$/, "")}.` : text;
}

function pickMeanings(entries: StarterEntry[], meaning: string): string[] {
  const length = wordCount(meaning);
  const picked: string[] = [];
  const near = entries.slice(0, NEAREST_POOL)
    .map((entry, index) => ({ entry, index, distance: Math.abs(wordCount(entry.definition) - length) }))
    .sort((a, b) => a.distance - b.distance || a.index - b.index);
  for (const { entry } of near) {
    if (picked.length === 3) break;
    if (picked.some((other) => meaningsOverlap(other, entry.definition))) continue;
    picked.push(likeMeaning(entry.definition, meaning, wordKind(entry) === "verb"));
  }
  return picked;
}

export function standInTasks(input: {
  expressionId: string; target: string; meaning: string; taskType: PracticeTaskType;
  // The kind of task the word had last time; another one goes first.
  lastTaskType?: PracticeTaskType | null;
  preferChoice?: boolean;
}): StandInTask[] {
  const { expressionId, target, taskType } = input;
  const meaning = input.meaning.trim();
  const base = { id: newId(), expressionId, hint: "", acceptedAnswers: null };
  const output = (kind: "define_in_own_words" | "use_in_sentence"): StandInTask => ({
    taskType: kind, exercise: { ...base, rung: 4, sentence: "", prompt: target, options: null, answer: target, example: "" },
  });
  // A task in the learner's own words needs no preparation, so it stays what it was.
  if (!input.preferChoice && (taskType === "define_in_own_words" || taskType === "use_in_sentence")) return [output(taskType)];
  const tasks: StandInTask[] = [];
  if (meaning) {
    const others = otherEntries(expressionId, target, meaning);
    const example = curatedExampleFor(target, meaning) ?? "";
    const expressions = others.slice(0, 3).map((entry) => entry.text);
    if (expressions.length === 3 && !containsPhraseForm(meaning, target)) {
      tasks.push({ taskType: "definition_match", exercise: {
        ...base, rung: 2, sentence: meaning, prompt: "Choose the expression that matches this definition.",
        options: [target, ...expressions], answer: target, example,
      } });
    }
    const meanings = pickMeanings(others, meaning);
    if (meanings.length === 3 && containsPhrase(example, target) && !givesMeaningAway(example, target, meaning)) {
      const recognition: StandInTask = { taskType: "meaning_recognition", exercise: {
        ...base, rung: 1, sentence: example, prompt: "What does the highlighted expression mean?",
        options: [meaning, ...meanings], answer: meaning, example,
      } };
      if (taskType === "meaning_recognition") tasks.unshift(recognition);
      else tasks.push(recognition);
    }
  }
  // Some meanings repeat the word, and some words have no example. The word on
  // its own can still be asked about, so nobody starts with a free answer.
  if (meaning && tasks.length === 0) {
    const meanings = pickMeanings(otherEntries(expressionId, target, meaning), meaning);
    if (meanings.length === 3) tasks.push({ taskType: "meaning_recognition", exercise: {
      ...base, rung: 1, sentence: target, prompt: "What does the highlighted expression mean?",
      options: [meaning, ...meanings], answer: meaning, example: "",
    } });
  }
  tasks.sort((a, b) => Number(a.taskType === input.lastTaskType) - Number(b.taskType === input.lastTaskType));
  return [...tasks, output("define_in_own_words")];
}
