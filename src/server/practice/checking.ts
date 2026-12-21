import { normalizeText } from "@/lib/text";
import { frequencyTable } from "../learning/priority/frequency-bands";

export function normalizePracticeAnswer(text: string): string {
  return normalizeText(text.normalize("NFKC"))
    .trim()
    .toLowerCase()
    .replace(/[’‘`´]/g, "'")
    .replace(/[^\p{L}\p{N}\s']+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

export type PracticeMatchKind = "exact" | "typo" | "other" | "empty" | "dontKnow";

export function checkPracticeAnswer(input: {
  rung: 1 | 2 | 3 | 4;
  answer: string;
  expected: string;
  options?: string[];
  acceptedAnswers?: string[];
  dontKnow?: boolean;
}): {
  correct: boolean;
  normalizedAnswer: string;
  typoDistance: number;
  match: PracticeMatchKind;
  closestAnswer: string | null;
} {
  const normalizedAnswer = normalizePracticeAnswer(input.answer);
  const candidates = (input.acceptedAnswers?.length ? input.acceptedAnswers : [input.expected])
    .map((value) => ({ original: value.trim(), normalized: normalizePracticeAnswer(value) }))
    .filter((candidate) => candidate.normalized.length > 0);
  const expectedLength = Array.from(normalizePracticeAnswer(input.expected)).length;
  const typoLimitFor = (candidateLength: number) => (candidateLength < 10 ? 1 : 2);
  const scored = candidates.map((candidate) => ({
    ...candidate,
    limit: typoLimitFor(Array.from(candidate.normalized).length),
    distance: boundedDamerauLevenshtein(normalizedAnswer, candidate.normalized, typoLimitFor(Array.from(candidate.normalized).length)),
  }));
  const typoDistance = scored.length
    ? Math.min(...scored.map((candidate) => candidate.distance))
    : typoLimitFor(expectedLength) + 1;
  const nonEmpty = normalizedAnswer.length > 0;
  const base = { normalizedAnswer, typoDistance, closestAnswer: null as string | null };

  if (input.dontKnow) return { ...base, correct: false, match: "dontKnow" };
  if (!nonEmpty) return { ...base, correct: false, match: "empty" };

  if (input.options) {
    const options = input.options.map(normalizePracticeAnswer);
    const isOption = options.includes(normalizedAnswer);
    const exact = normalizedAnswer === normalizePracticeAnswer(input.expected);
    return {
      ...base,
      correct: isOption && exact,
      match: exact && isOption ? "exact" : "other",
    };
  }

  const exactCandidate = scored.find((candidate) => candidate.distance === 0);
  if (exactCandidate) {
    return { ...base, correct: true, match: "exact", closestAnswer: exactCandidate.original };
  }

  // A near match is a spelling slip only when it is unambiguous and is not a
  // grammatical form the exercise itself is testing: an inflectional suffix
  // (waits/wait, waited/wait) or a vowel-only change (ran/run) is the wrong
  // form, not a typo, however close the strings are.
  const withinLimit = scored.filter((candidate) => candidate.distance <= candidate.limit);
  const closest = withinLimit.length
    ? withinLimit.reduce((best, candidate) => (candidate.distance < best.distance ? candidate : best))
    : null;
  const unambiguous = closest !== null &&
    withinLimit.filter((candidate) => candidate.distance === closest.distance).length === 1;
  if (closest && unambiguous && !isFormError(normalizedAnswer, closest.normalized) && !isRealDifferentWord(normalizedAnswer, closest.normalized)) {
    return { ...base, correct: true, match: "typo", closestAnswer: closest.original };
  }

  return { ...base, correct: false, match: "other" };
}

// A different real English word at edit distance 1 ("cat" for "bat",
// "take about" for "talk about") is a wrong answer, not a spelling slip:
// the learner produced a word, not a mistyped target. The frequency table
// is the project's existing word list, parsed once per process.
function isRealDifferentWord(answer: string, candidate: string): boolean {
  const answerTokens = answer.split(" ");
  const candidateTokens = candidate.split(" ");
  if (answerTokens.length !== candidateTokens.length) return false;
  const differing = answerTokens.filter((token, index) => token !== candidateTokens[index]);
  if (!differing.length || differing.length === answerTokens.length && answerTokens.length > 1) {
    // A wholly different multiword phrase is "other" by distance anyway; the
    // per-token guard below only matters when most tokens match.
    if (!differing.length) return false;
  }
  const table = frequencyTable();
  // The rare tail contains misspellings ("teh"); a few uncommon entries are
  // archaic ("fro" for a dropped letter in "for") that no learner meaningfully
  // types as another word here.
  const archaic = new Set(["fro", "ere", "oft", "nay", "hath"]);
  return differing.some((token) => /^[a-z][a-z'-]*$/.test(token) && !archaic.has(token)
    && ["core", "common", "uncommon"].includes(table.get(token) ?? ""));
}

const INFLECTIONS = ["ingly", "edly", "ing", "est", "ers", "er", "es", "ed", "ly", "s", "d"];

function isFormError(answer: string, candidate: string): boolean {
  // Token-wise so a multiword answer keeps working ("wait for" variants).
  const answerTokens = answer.split(" ");
  const candidateTokens = candidate.split(" ");
  if (answerTokens.length !== candidateTokens.length) return false;
  return answerTokens.some((token, index) => {
    const other = candidateTokens[index];
    if (token === other) return false;
    const [longer, shorter] = token.length > other.length ? [token, other] : [other, token];
    if (longer.startsWith(shorter) && INFLECTIONS.some((suffix) => longer.slice(shorter.length) === suffix)) return true;
    // Same length and every differing character is a vowel swap: ran/run,
    // sang/sung — a different form of the word, not a slip of the fingers.
    const a = Array.from(token);
    const b = Array.from(other);
    if (a.length === b.length) {
      const diffs = a.map((ch, i) => (ch === b[i] ? null : [ch, b[i]] as const)).filter(Boolean) as ReadonlyArray<readonly [string, string]>;
      if (diffs.length > 0 && diffs.every(([x, y]) => /[aeiou]/.test(x) && /[aeiou]/.test(y))) return true;
    }
    return false;
  });
}

function boundedDamerauLevenshtein(left: string, right: string, limit: number): number {
  const a = Array.from(left);
  const b = Array.from(right);
  const overLimit = limit + 1;
  if (Math.abs(a.length - b.length) > limit) return overLimit;
  if (a.length === 0) return Math.min(b.length, overLimit);
  if (b.length === 0) return Math.min(a.length, overLimit);

  let twoRowsBack = Array.from({ length: b.length + 1 }, (_, index) => index);
  let previous = twoRowsBack;
  let current = new Array<number>(b.length + 1).fill(overLimit);

  for (let i = 1; i <= a.length; i++) {
    current.fill(overLimit);
    current[0] = i;
    const first = Math.max(1, i - limit);
    const last = Math.min(b.length, i + limit);
    let rowMinimum = overLimit;

    for (let j = first; j <= last; j++) {
      const substitution = previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1);
      const insertion = current[j - 1] + 1;
      const deletion = previous[j] + 1;
      let distance = Math.min(substitution, insertion, deletion);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        distance = Math.min(distance, twoRowsBack[j - 2] + 1);
      }
      current[j] = distance;
      rowMinimum = Math.min(rowMinimum, distance);
    }

    if (rowMinimum > limit) return overLimit;
    twoRowsBack = previous;
    previous = current;
    current = new Array<number>(b.length + 1).fill(overLimit);
  }

  return Math.min(previous[b.length], overLimit);
}
