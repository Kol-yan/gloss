import { matchExpressions } from "@/shared/suggestions/expression-matches";

// Safe structural highlighting: split plain text around the target word in any
// of its forms ("went off"); no markup from the model is ever rendered as HTML.
export function exampleSegments(example: string, word: string): { text: string; target: boolean }[] {
  const clean = example.replace(/[*_`]+/g, "");
  if (!word) return [{ text: clean, target: false }];
  const parts: { text: string; target: boolean }[] = [];
  let at = 0;
  for (const { start, end } of matchExpressions(clean, [{ id: "", text: word, meaning: "", familiarity: "new" }])) {
    if (start < at) continue;
    if (start > at) parts.push({ text: clean.slice(at, start), target: false });
    parts.push({ text: clean.slice(start, end), target: true });
    at = end;
  }
  if (at < clean.length || parts.length === 0) parts.push({ text: clean.slice(at), target: false });
  return parts;
}
