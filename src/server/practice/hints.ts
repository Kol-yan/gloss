import { containsPhrase, normalizeForMatch } from "./text";

export interface PracticeHintData {
  expression: string;
  answer?: string | null;
  acceptedAnswers?: string[] | null;
  question?: string | null;
  sentence?: string | null;
  meaning: string;
  origin: string | null;
  morphology: string | null;
  collocations: string[];
  confusables: string[];
  translation: string | null;
  // The exercise's own hint: one sentence that leads to the meaning.
  clue?: string | null;
  // A sentence with the word in use, for tasks that already show the word.
  contextExample?: string | null;
  // The learner has to find or explain the meaning, so no hint may state it.
  meaningIsSecret?: boolean;
}

// Everyday words inside a meaning ("something", "that") give nothing away.
const EVERYDAY_WORDS = new Set([
  "about", "after", "again", "before", "during", "else", "from", "have", "into", "make", "more", "other", "over",
  "someone", "something", "than", "that", "their", "them", "then", "there", "they", "this", "time", "what", "when",
  "where", "which", "with", "your",
]);

function secretWords(value: string, data: PracticeHintData): string[] {
  const words = value.toLocaleLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  return meaningIsAnswer(data) && normalizeForMatch(value) === normalizeForMatch(data.meaning)
    ? words.filter((word) => !EVERYDAY_WORDS.has(word)) : words;
}

function forbiddenPhrases(data: PracticeHintData): string[] {
  return [...new Set([
    data.expression,
    data.answer ?? "",
    ...(data.acceptedAnswers ?? []),
    ...[data.expression, data.answer ?? "", ...(data.acceptedAnswers ?? [])]
      .flatMap((value) => secretWords(value, data).filter((token) => Array.from(token).length >= 4)),
    data.translation ?? "",
  ].map((item) => item.trim()).filter(Boolean))]
    .sort((left, right) => right.length - left.length);
}

function forbiddenStems(data: PracticeHintData): string[] {
  const words = [data.expression, data.answer ?? "", ...(data.acceptedAnswers ?? [])]
    .flatMap((value) => secretWords(value, data));
  const stems = new Set<string>();
  for (const word of words) {
    const letters = Array.from(word);
    for (let start = 0; start < letters.length - 3; start += 1) {
      for (let end = start + 4; end <= letters.length; end += 1) {
        stems.add(letters.slice(start, end).join(""));
      }
    }
  }
  return [...stems].sort((left, right) => right.length - left.length);
}

function meaningIsAnswer(data: PracticeHintData): boolean {
  const answer = data.answer?.trim();
  const meaning = data.meaning.trim();
  return Boolean(answer && meaning && normalizeForMatch(answer) === normalizeForMatch(meaning));
}

function meaningAnswerIsDisclosed(value: string, data: PracticeHintData): boolean {
  return (meaningIsAnswer(data) || data.meaningIsSecret === true) && /\b(?:meaning|means)\b/i.test(value);
}

function containsForbiddenStem(value: string, data: PracticeHintData): boolean {
  const stems = forbiddenStems(data);
  return value.toLocaleLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)
    .some((word) => stems.some((stem) => word.includes(stem)));
}

export function practiceHintLeaks(value: string, data: PracticeHintData): boolean {
  return containsPlaceholder(value) || repeatsQuestion(value, data) || meaningAnswerIsDisclosed(value, data) ||
    forbiddenPhrases(data).some((phrase) => containsPhrase(value, phrase)) || containsForbiddenStem(value, data) ||
    disclosesFirstLetterOrLength(value);
}

// A hint that names the target's first letter or its letter count gives the
// answer away without teaching anything, so it is blocked as policy even when
// the letter itself is not part of a longer answer fragment.
function disclosesFirstLetterOrLength(value: string): boolean {
  return /\bfirst\s+letters?\b/i.test(value) || /\binitial\s+letters?\b/i.test(value) ||
    /\bstarts?\s+with\b/i.test(value) || /\bbegins?\s+with\b/i.test(value) ||
    /\bletter\s+[a-z]\b/i.test(value) || /\b\d+\s+letters?\b/i.test(value) ||
    /\bnumber\s+of\s+letters\b/i.test(value) || /\bhow\s+many\s+letters\b/i.test(value);
}

function containsPlaceholder(value: string): boolean {
  return /_{2,}/.test(value) || /\bthe (?:answer|expression)\b/i.test(value);
}

function repeatsQuestion(value: string, data: PracticeHintData): boolean {
  const body = value.replace(/^[^:]{1,40}:\s*/, "");
  const normalizedBody = normalizeForMatch(body);
  if (!normalizedBody) return false;
  return [data.question, data.sentence].some((question) => {
    const normalizedQuestion = normalizeForMatch(question ?? "");
    return Boolean(normalizedQuestion) && (normalizedBody === normalizedQuestion ||
      (normalizedQuestion.length >= 12 &&
        (normalizedBody.includes(normalizedQuestion) || normalizedQuestion.includes(normalizedBody))));
  });
}

function safe(value: string, data: PracticeHintData): string | null {
  const clean = value.replace(/\s+/g, " ").trim().slice(0, 200);
  if (clean && !practiceHintLeaks(clean, data)) return clean;
  return null;
}

// A step made only from a blocked answer fragment has no useful teaching
// content after unsafe clues are removed, so it must not be shown.
function hasHintContent(hint: string): boolean {
  const body = hint.replace(/^[^:]{1,40}:\s*/, "");
  const meaningful = body
    .replace(/\bthe (?:answer|expression)\b/gi, " ")
    .replace(/_+/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  return /\p{L}{2,}/u.test(meaningful);
}

const MIN_CLUE_WORDS = 5;
const CONTEXT_PREFIX = "In a sentence: ";

const contentTokens = (value: string) => value.toLocaleLowerCase().match(/[a-z]{4,}/g) ?? [];

// A clue is one full sentence. One that repeats most of a meaning the learner
// still has to find would be the answer, so it is not a clue.
function meaningClue(data: PracticeHintData): string | null {
  const clue = data.clue?.replace(/\s+/g, " ").trim() ?? "";
  if (clue.split(" ").length < MIN_CLUE_WORDS) return null;
  if (data.meaningIsSecret) {
    const meaning = new Set(contentTokens(data.meaning));
    const shared = [...new Set(contentTokens(clue))].filter((token) => meaning.has(token)).length;
    if (meaning.size > 0 && shared / meaning.size >= 0.5) return null;
  }
  return clue;
}

function contextStep(data: PracticeHintData): string | null {
  const example = data.contextExample?.replace(/\s+/g, " ").trim();
  if (!example || containsPlaceholder(example)) return null;
  // The task may already show this very sentence.
  if ([data.question, data.sentence].some((text) => text && normalizeForMatch(text).includes(normalizeForMatch(example)))) return null;
  return `${CONTEXT_PREFIX}${example}`;
}

// The word itself is no secret in a context step, so only the other rules apply.
export function hintStepLeaks(step: string, data: PracticeHintData): boolean {
  return step === contextStep(data) ? false : practiceHintLeaks(step, data);
}

// A hint leads to the meaning: the exercise's own clue, or the word in a
// sentence, and then phrases. Word structure and origin say little about
// meaning, so they stay only where there is nothing better.
export function buildPracticeHintSteps(data: PracticeHintData): string[] {
  // Without a clue the first stage is structural: origin and word structure share a
  // step so the phrase step is not crowded out when both facts exist.
  const structural = [
    data.morphology?.trim() ? `Word structure: ${data.morphology.trim()}` : "",
    data.origin?.trim() ? `Origin: ${data.origin.trim()}` : "",
  ].filter(Boolean).join(" ");
  const phrases = data.collocations.map((item) => item.trim()).filter(Boolean);
  const confusables = data.confusables.map((item) => item.trim()).filter((item) => item &&
    !forbiddenPhrases(data).some((phrase) => containsPhrase(item, phrase)));
  const steps: string[] = [];
  const addStep = (candidate: string) => {
    const hint = safe(candidate, data);
    if (hint && hasHintContent(hint) && !steps.includes(hint)) steps.push(hint);
  };
  const clue = meaningClue(data);
  if (clue) addStep(clue);
  const context = steps.length === 0 ? contextStep(data) : null;
  if (context) steps.push(context);
  if (structural && steps.length === 0) addStep(structural);
  if (phrases.length) addStep(`Common phrases: ${phrases.slice(0, 3).join("; ")}`);
  // Confusables are a fallback only when neither structural nor phrase content
  // is available; the required three stages stay structural, phrases, meaning.
  if (!steps.length && !structural && !phrases.length && confusables.length) {
    addStep(`Compare with: ${confusables.slice(0, 2).join("; ")}`);
  }
  return steps.slice(0, 3);
}

export function buildStuckPracticeNote(data: PracticeHintData): string {
  const fallback = "This word has been challenging. Try focusing on how it is used in context.";
  if (data.origin?.trim()) {
    return safe(`This word has been challenging. Try its origin: ${data.origin}.`, data) ?? safe(fallback, data) ?? "";
  }
  if (data.morphology?.trim()) {
    return safe(`This word has been challenging. Look at its structure: ${data.morphology}.`, data) ?? safe(fallback, data) ?? "";
  }
  const confusable = data.confusables.find((item) => item.trim() && !containsPhrase(item, data.expression));
  if (confusable) {
    return safe(`This word has been challenging. Compare it with “${confusable}”.`, data) ?? safe(fallback, data) ?? "";
  }
  if (data.collocations.length) {
    return safe(`This word has been challenging. A common phrase is ${data.collocations[0]}.`, data) ?? safe(fallback, data) ?? "";
  }
  return safe(fallback, data) ?? "";
}
