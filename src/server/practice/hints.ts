import { containsPhrase, normalizeForMatch } from "./text";

export interface PracticeHintData {
  expression: string;
  answer?: string | null;
  acceptedAnswers?: string[] | null;
  meaning: string;
  origin: string | null;
  morphology: string | null;
  collocations: string[];
  confusables: string[];
  translation: string | null;
}

function redactPhrase(value: string, phrase: string, replacement: string): string {
  const parts = phrase.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return value;
  const escaped = parts.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+");
  return value.replace(new RegExp(`(^|[^\\p{L}\\p{N}])(${escaped})(?=$|[^\\p{L}\\p{N}])`, "giu"), `$1${replacement}`);
}

function forbiddenPhrases(data: PracticeHintData): string[] {
  return [...new Set([
    data.expression,
    data.answer ?? "",
    ...(data.acceptedAnswers ?? []),
    ...[data.expression, data.answer ?? "", ...(data.acceptedAnswers ?? [])]
      .flatMap((value) => value.split(/\s+/).filter(Boolean)),
    data.translation ?? "",
  ].map((item) => item.trim()).filter(Boolean))]
    .sort((left, right) => right.length - left.length);
}

function forbiddenStems(data: PracticeHintData): string[] {
  const words = [data.expression, data.answer ?? "", ...(data.acceptedAnswers ?? [])]
    .flatMap((value) => value.toLocaleLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean));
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
  return meaningIsAnswer(data) && /\b(?:meaning|means)\b/i.test(value);
}

function redactStems(value: string, data: PracticeHintData): string {
  const stems = forbiddenStems(data);
  if (!stems.length) return value;
  return value.replace(/[\p{L}\p{N}]+/gu, (word) =>
    stems.some((stem) => word.toLocaleLowerCase().includes(stem)) ? "___" : word);
}

function containsForbiddenStem(value: string, data: PracticeHintData): boolean {
  const stems = forbiddenStems(data);
  return value.toLocaleLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)
    .some((word) => stems.some((stem) => word.includes(stem)));
}

export function practiceHintLeaks(value: string, data: PracticeHintData): boolean {
  return meaningAnswerIsDisclosed(value, data) ||
    forbiddenPhrases(data).some((phrase) => containsPhrase(value, phrase)) || containsForbiddenStem(value, data);
}

function redactForAnswer(value: string, data: PracticeHintData): string {
  let clean = value;
  for (const phrase of forbiddenPhrases(data)) {
    clean = redactPhrase(clean, phrase, phrase === data.expression ? "the expression" : "the answer");
  }
  return clean;
}

function safe(value: string, data: PracticeHintData): string | null {
  const clean = redactStems(redactForAnswer(value.replace(/\s+/g, " ").trim(), data), data).slice(0, 200);
  if (clean && !practiceHintLeaks(clean, data)) return clean;
  return null;
}

// A step whose payload was entirely the expression or the answer leaves only a
// placeholder after redaction and teaches nothing, so it must not be shown.
function hasHintContent(hint: string): boolean {
  const body = hint.replace(/^[^:]{1,40}:\s*/, "");
  const meaningful = body
    .replace(/\bthe (?:answer|expression)\b/gi, " ")
    .replace(/_+/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  return /\p{L}{2,}/u.test(meaningful);
}

export function buildPracticeHintSteps(data: PracticeHintData): string[] {
  // The first stage is one structural clue: origin and word structure share a
  // step so the phrase step is not crowded out when both facts exist.
  const structural = [
    data.morphology?.trim() ? `Word structure: ${data.morphology.trim()}` : "",
    data.origin?.trim() ? `Origin: ${data.origin.trim()}` : "",
  ].filter(Boolean).join(" ");
  const phrases = data.collocations.map((item) => {
    let phrase = item.trim();
    for (const forbidden of forbiddenPhrases(data)) phrase = redactPhrase(phrase, forbidden, "___");
    return phrase;
  }).filter(Boolean);
  const confusables = data.confusables.map((item) => item.trim()).filter((item) => item &&
    !forbiddenPhrases(data).some((phrase) => containsPhrase(item, phrase)));
  const steps: string[] = [];
  const addStep = (candidate: string) => {
    const hint = safe(candidate, data);
    if (hint && hasHintContent(hint) && !steps.includes(hint)) steps.push(hint);
  };
  if (structural) addStep(structural);
  if (phrases.length) addStep(`Common phrases: ${phrases.slice(0, 3).join("; ")}`);
  // Confusables are a fallback only when neither structural nor phrase content
  // is available; the required three stages stay structural, phrases, meaning.
  if (!structural && !phrases.length && confusables.length) {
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
