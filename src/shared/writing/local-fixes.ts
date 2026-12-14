import type { Suggestion } from "../contracts";
import { normalizeText } from "./text";

const LINT_CONTEXT = 200;
const AMBIGUOUS_FORMS = new Set([
  "afterwards", "always", "backwards", "besides", "forwards", "hers", "indoors", "inwards",
  "its", "nowadays", "ours", "outdoors", "outwards", "perhaps", "series", "sideways",
  "sometimes", "theirs", "this", "thus", "towards", "unless", "upwards", "was", "yours", "yes",
]);
const IRREGULAR_BASES = new Map([
  ["dies", "die"], ["has", "have"], ["is", "be"], ["lies", "lie"], ["ties", "tie"],
]);

function thirdPersonBaseForm(word: string): string | undefined {
  const lower = word.toLocaleLowerCase("en");
  if (AMBIGUOUS_FORMS.has(lower)) return;
  const irregular = IRREGULAR_BASES.get(lower);
  if (irregular) return irregular;
  if (/[^aeiou]ies$/u.test(lower)) return `${lower.slice(0, -3)}y`;
  if (/(?:ches|shes|sses|xes|zes|oes)$/u.test(lower)) return lower.slice(0, -2);
  if (/^[a-z]{2,}s$/u.test(lower) && !/(?:ss|us|is)$/u.test(lower)) return lower.slice(0, -1);
}

/** Harper can correct the auxiliary without correcting the verb after it.
 * Keep that pair in one finding for a clear third-person subject. */
export function completeThirdPersonNegativePair(text: string, suggestion: Suggestion): Suggestion {
  if (!/^(?:don't|do not)$/iu.test(suggestion.original)
    || !/^(?:doesn't|does not)$/iu.test(suggestion.replacement.trim())
    || text.slice(suggestion.start, suggestion.end) !== suggestion.original
    || !/(?:^|[^A-Za-z])(?:he|she|it)\s+$/iu.test(text.slice(0, suggestion.start))) return suggestion;
  const following = /^\s+([A-Za-z]+)\b/u.exec(text.slice(suggestion.end));
  const base = following && thirdPersonBaseForm(following[1]);
  if (!following || !base) return suggestion;
  const word = following[1];
  const end = suggestion.end + following[0].length;
  const spacing = text.slice(suggestion.end, end - word.length);
  const corrected = word === word.toUpperCase() ? base.toUpperCase()
    : /^\p{Lu}/u.test(word) ? base[0].toUpperCase() + base.slice(1) : base;
  return {
    ...suggestion,
    end,
    original: text.slice(suggestion.start, end),
    replacement: `${suggestion.replacement}${spacing}${corrected}`,
    reason: `Use ${suggestion.replacement} with the base form of the verb.`,
    candidates: undefined,
  };
}

/** A bulk fix must leave the surrounding words usable. If the device check
 * cannot confirm the edit, it stays available for individual review. */
export async function verifyLocalFix(
  text: string,
  suggestion: Suggestion,
  knownFindings: readonly Suggestion[],
  lint: (fragment: string) => Promise<readonly Suggestion[] | null>,
): Promise<boolean> {
  if (/(?:^|\s)(?:does|doesn['\u2019]t)$/iu.test(suggestion.replacement.trim())) {
    const next = /^\s*(?:not\s+)?([A-Za-z]+)/u.exec(text.slice(suggestion.end));
    if (next && thirdPersonBaseForm(next[1])) return false;
  }
  let from = suggestion.start;
  let to = suggestion.end;
  while (from > 0 && from > suggestion.start - LINT_CONTEXT && !/[.!?\n]/u.test(text[from - 1])) from -= 1;
  while (to < text.length && to < suggestion.end + LINT_CONTEXT && !/[.!?\n]/u.test(text[to])) to += 1;
  const fragment = normalizeText(text.slice(from, suggestion.start) + suggestion.replacement + text.slice(suggestion.end, to));
  if (!fragment.trim()) return true;
  const findings = await lint(fragment);
  if (!findings) return false;

  // Recheck the replacement and one word on each side.
  let left = suggestion.start - from;
  let right = left + suggestion.replacement.length;
  while (left > 0 && /\s/u.test(fragment[left - 1])) left -= 1;
  while (left > 0 && !/\s/u.test(fragment[left - 1])) left -= 1;
  while (right < fragment.length && /\s/u.test(fragment[right])) right += 1;
  while (right < fragment.length && !/\s/u.test(fragment[right])) right += 1;
  const known = new Set(knownFindings.filter((item) => item.source === "local" && item.id !== suggestion.id)
    .map((item) => item.original));
  return !findings.some((item) => item.start < right && item.end > left && !known.has(item.original));
}
