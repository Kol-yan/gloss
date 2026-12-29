// The scene an own-sentence task falls back to, and the check that it does not
// give the hidden expression away.
import { revealsPhrase } from "./text";

// A hidden cue only works if the learner has to recall the expression, so no
// form of it may stand in the situation.
export function leaksExpression(situation: string, expression: string): boolean {
  return revealsPhrase(situation, expression);
}

// The task under the situation asks for the sentence, so these only set a scene.
// Shown with any expression at all, so none of them may name a topic: "a deadline
// has changed" leaves nothing to say with "judge".
const TEMPLATES = [
  "You are telling a friend about your day.",
  "You are writing a message to someone you know well.",
  "You are talking with a colleague during a break.",
];

// Fallback when the model cannot produce a safe situation. Generic on
// purpose: it must never contain the expression.
export function templateSituation(expression: string): string {
  const start = [...expression].reduce((sum, ch) => sum + ch.codePointAt(0)!, 0) % TEMPLATES.length;
  for (let i = 0; i < TEMPLATES.length; i++) {
    const candidate = TEMPLATES[(start + i) % TEMPLATES.length];
    if (!leaksExpression(candidate, expression)) return candidate;
  }
  return TEMPLATES[start];
}
