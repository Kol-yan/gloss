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

function safe(value: string, data: PracticeHintData, fallback: string): string {
  const forbidden = forbiddenPhrases(data);
  const clean = redactForAnswer(value.replace(/\s+/g, " ").trim(), data).slice(0, 200);
  if (clean && forbidden.every((phrase) => !containsPhrase(clean, phrase))) return clean;
  const safeFallback = redactForAnswer(fallback, data).slice(0, 200);
  if (safeFallback && forbidden.every((phrase) => !containsPhrase(safeFallback, phrase))) return safeFallback;
  return "…";
}

export function buildPracticeHintSteps(data: PracticeHintData): [string, string, string] {
  const first = `Origin: ${data.origin?.trim() || "No origin note is stored."} Structure: ${data.morphology?.trim() || "Look at the form of the base word."}`;
  const phrases = data.collocations.map((item) => redactPhrase(item, data.expression, "the expression")).filter(Boolean);
  const second = phrases.length ? `Common phrases: ${phrases.slice(0, 3).join("; ")}` : "Think of the short phrases people use with this expression.";
  const rawMeaning = data.translation?.trim() || data.meaning;
  const third = `Meaning: ${rawMeaning}`;
  return [
    safe(first, data, "Think about the word's history and structure."),
    safe(second, data, "Think of common phrases that fit this meaning."),
    safe(third, data, "Think about the meaning in context."),
  ];
}

export function buildStuckPracticeNote(data: PracticeHintData): string {
  const fallback = "This word has been challenging. Try focusing on how it is used in context.";
  if (data.origin?.trim()) {
    return safe(`This word has been challenging. Try its origin: ${data.origin}.`, data, fallback);
  }
  if (data.morphology?.trim()) {
    return safe(`This word has been challenging. Look at its structure: ${data.morphology}.`, data, fallback);
  }
  const confusable = data.confusables.find((item) => item.trim() && !containsPhrase(item, data.expression));
  if (confusable) {
    return safe(`This word has been challenging. Compare it with “${confusable}”.`, data, fallback);
  }
  if (data.collocations.length) {
    return safe("This word has been challenging. Think about a common phrase that uses this expression.", data, fallback);
  }
  return safe(fallback, data, "Try another way of thinking about it.");
}
