import { containsPhrase, normalizeForMatch, phraseRanges, revealsPhrase } from "./text";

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
  // A sentence with the word in use, for tasks that hide the word: it is shown
  // with a gap in place of the word.
  gapExample?: string | null;
  // The task shows the word, so nothing in a hint has to be hidden.
  wordIsShown?: boolean;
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

// The app's own label of a step says nothing about the word: "Common phrases"
// is no clue to "recommend".
const STEP_LABEL = /^(?:Common phrases|In a sentence|Word structure|Origin|Compare with): /;

function containsForbiddenStem(value: string, data: PracticeHintData): boolean {
  const stems = forbiddenStems(data);
  return value.replace(STEP_LABEL, "").toLocaleLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)
    .some((word) => stems.some((stem) => word.includes(stem)));
}

// Every expression the learner may answer with. A meaning is a sentence of its
// own and has the rules above.
function hiddenAnswers(data: PracticeHintData): string[] {
  return [data.expression, meaningIsAnswer(data) ? "" : data.answer ?? "", ...(data.acceptedAnswers ?? [])].filter((value) => value.trim());
}

export function practiceHintLeaks(value: string, data: PracticeHintData): boolean {
  return containsPlaceholder(value) || repeatsQuestion(value, data) || meaningAnswerIsDisclosed(value, data) ||
    forbiddenPhrases(data).some((phrase) => containsPhrase(value.replace(STEP_LABEL, ""), phrase)) || containsForbiddenStem(value, data) ||
    hiddenAnswers(data).some((answer) => revealsPhrase(value.replace(STEP_LABEL, ""), answer)) ||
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

// The steps of a task that a model wrote for it; the others come from notes.
export function modelWrittenHints(steps: readonly string[], clue: string | null | undefined): string[] {
  const written = clue?.replace(/\s+/g, " ").trim();
  return steps.filter((step) => step === written);
}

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

// Stands for the hidden word in a hint. A task's own gap is drawn as "___".
const HIDDEN = "\u2026";

// Covers the answer, every other accepted answer and their forms.
function hideAnswers(text: string, data: PracticeHintData): string {
  let hidden = text;
  for (const answer of new Set([data.expression, data.answer ?? "", ...(data.acceptedAnswers ?? [])])) {
    if (!answer.trim()) continue;
    for (const { start, end } of phraseRanges(hidden, answer).reverse()) hidden = `${hidden.slice(0, start)}${HIDDEN}${hidden.slice(end)}`;
  }
  return hidden;
}

// Words that say nothing on their own: "but \u2026" and "\u2026 of" are no phrases.
const EMPTY_WORDS = new Set(("a an the and but or so as if of to in on at by for from with about into it its is are was be " +
  "do did not no that this these those he she they we you i me him her them us my your his our their there").split(" "));

const saysSomething = (hint: string) => normalizeForMatch(hint).split(" ").some((word) => word.length > 1 && !EMPTY_WORDS.has(word));

// A task that shows the word keeps at most its meaning secret.
function meaningSecrets(data: PracticeHintData): PracticeHintData {
  return { ...data, expression: "", answer: data.meaningIsSecret ? data.meaning : "", acceptedAnswers: null };
}

// Three phrases of this length still fit into one hint.
const MAX_PHRASE_LENGTH = 60;

// Every phrase is judged alone, so one unusable phrase does not cost the rest.
// `anyPhrase` also takes "and \u2026; but \u2026": it still tells a linking phrase from
// a verb when nothing else is left.
function phraseStep(data: PracticeHintData, anyPhrase = false): string | null {
  const secrets = data.wordIsShown ? meaningSecrets(data) : data;
  const task = [data.question, data.sentence].map((text) => ` ${normalizeForMatch(text ?? "")} `);
  const phrases = data.collocations.map((item) => item.replace(/\s+/g, " ").trim()).filter((item) => item && item.length <= MAX_PHRASE_LENGTH)
    .map((item) => data.wordIsShown ? item : hideAnswers(item, data))
    .filter((item) => (anyPhrase || saysSomething(item)) && !practiceHintLeaks(item, secrets) &&
      !task.some((text) => text.includes(` ${normalizeForMatch(item)} `)));
  return phrases.length ? `Common phrases: ${[...new Set(phrases)].slice(0, 3).join("; ")}` : null;
}

function gapExampleStep(data: PracticeHintData): string | null {
  const example = data.gapExample?.replace(/\s+/g, " ").trim();
  if (!example || data.wordIsShown) return null;
  const hidden = hideAnswers(example, data);
  return hidden.includes(HIDDEN) && saysSomething(hidden) ? `${CONTEXT_PREFIX}${hidden}` : null;
}

// The word itself is no secret where the task shows it, so only the other rules
// apply to a step that quotes it.
export function hintStepLeaks(step: string, data: PracticeHintData): boolean {
  if (step === contextStep(data) || (data.wordIsShown && step === phraseStep(data))) return false;
  return practiceHintLeaks(step, data);
}

const MIN_HINT_STEPS = 2;

// A hint leads to the meaning: the exercise's own clue, or the word in a
// sentence, and then phrases. Word structure and origin say little about
// meaning, so they stay only where there is nothing better. Where that leaves
// fewer than two steps, a sentence with the word hidden comes last.
export function buildPracticeHintSteps(data: PracticeHintData): string[] {
  const structure = data.morphology?.trim() ? `Word structure: ${data.morphology.trim()}` : "";
  const origin = data.origin?.trim() ? `Origin: ${data.origin.trim()}` : "";
  const confusables = data.confusables.map((item) => item.trim()).filter((item) => item &&
    !forbiddenPhrases(data).some((phrase) => containsPhrase(item, phrase)));
  const steps: string[] = [];
  const addStep = (candidate: string | null): boolean => {
    const hint = candidate ? safe(candidate, data) : null;
    if (!hint || !hasHintContent(hint) || steps.includes(hint)) return false;
    steps.push(hint);
    return true;
  };
  addStep(meaningClue(data));
  const context = steps.length === 0 ? contextStep(data) : null;
  if (context) steps.push(context);
  // Origin and structure share a step. When one of them gives the answer away,
  // the other can still be shown.
  if (steps.length === 0 && !addStep([structure, origin].filter(Boolean).join(" ")) && !addStep(structure)) addStep(origin);
  const phrases = phraseStep(data);
  if (phrases && data.wordIsShown) steps.push(phrases);
  else addStep(phrases);
  if (steps.length < MIN_HINT_STEPS) addStep(gapExampleStep(data));
  if (steps.length === 0) addStep(phraseStep(data, true));
  // Confusables are a fallback only when neither structural nor phrase content
  // is available.
  if (!steps.length && !structure && !origin && !data.collocations.some((item) => item.trim()) && confusables.length) {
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
