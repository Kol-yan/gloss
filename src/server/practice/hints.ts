import { containsPhrase } from "./text";

export interface PracticeHintData {
  expression: string;
  answer?: string | null;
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
  return [...new Set([data.expression, data.answer ?? ""].map((item) => item.trim()).filter(Boolean))]
    .sort((left, right) => right.length - left.length);
}

function redactForAnswer(value: string, data: PracticeHintData): string {
  let clean = value;
  for (const phrase of forbiddenPhrases(data)) {
    clean = redactPhrase(clean, phrase, phrase === data.expression ? "the expression" : "the answer");
  }
  return clean;
}

function safe(value: string, data: PracticeHintData): string | null {
  const forbidden = forbiddenPhrases(data);
  const clean = redactForAnswer(value.replace(/\s+/g, " ").trim(), data).slice(0, 200);
  if (clean && forbidden.every((phrase) => !containsPhrase(clean, phrase))) return clean;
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
  const candidates: string[] = [];
  if (data.origin?.trim()) candidates.push(`Origin: ${data.origin.trim()}`);
  if (data.morphology?.trim()) candidates.push(`Word structure: ${data.morphology.trim()}`);
  const phrases = data.collocations.map((item) => {
    let phrase = item.trim();
    for (const forbidden of forbiddenPhrases(data)) phrase = redactPhrase(phrase, forbidden, "___");
    return phrase;
  }).filter(Boolean);
  if (phrases.length) candidates.push(`Common phrases: ${phrases.slice(0, 3).join("; ")}`);
  const confusables = data.confusables.map((item) => item.trim()).filter((item) => item &&
    !forbiddenPhrases(data).some((phrase) => containsPhrase(item, phrase)));
  if (confusables.length) candidates.push(`Compare with: ${confusables.slice(0, 2).join("; ")}`);
  const meaning = data.translation?.trim() || data.meaning.trim();
  const answer = data.answer?.trim() ?? "";
  // For meaning recognition the answer is the meaning itself; echoing it back
  // would be a step without a hint.
  const meaningRepeatsAnswer = Boolean(answer && (meaning === answer || containsPhrase(meaning, answer)));
  if (meaning && !meaningRepeatsAnswer) candidates.push(`Meaning: ${meaning}`);

  const steps: string[] = [];
  for (const candidate of candidates) {
    const hint = safe(candidate, data);
    if (hint && hasHintContent(hint) && !steps.includes(hint)) steps.push(hint);
    if (steps.length === 3) break;
  }
  return steps;
}

export function buildStuckPracticeNote(data: PracticeHintData): string {
  const fallback = "This word has been challenging. Try focusing on how it is used in context.";
  if (data.origin?.trim()) {
    return safe(`This word has been challenging. Try its origin: ${data.origin}.`, data) ?? fallback;
  }
  if (data.morphology?.trim()) {
    return safe(`This word has been challenging. Look at its structure: ${data.morphology}.`, data) ?? fallback;
  }
  const confusable = data.confusables.find((item) => item.trim() && !containsPhrase(item, data.expression));
  if (confusable) {
    return safe(`This word has been challenging. Compare it with “${confusable}”.`, data) ?? fallback;
  }
  if (data.collocations.length) {
    return safe(`This word has been challenging. A common phrase is ${data.collocations[0]}.`, data) ?? fallback;
  }
  return fallback;
}
