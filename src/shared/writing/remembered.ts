const MOST = 2000;
const LONGEST = 2000;

// Only a page or its worker, where the text is on screen anyway, keeps answers.
// A server must not hold a learner's text after the request, or after "forget".
let keeps = typeof document !== "undefined" || typeof (globalThis as { importScripts?: unknown }).importScripts === "function";

export const keepsAnswers = (): boolean => keeps;

/** For tests, which run without a page. */
export function setKeepsAnswers(on: boolean): void {
  keeps = on;
}

/** Keeps the latest answers about short pieces of text, in memory only. */
export function remembered<T>(ask: (text: string) => T): (text: string) => T {
  let answers = new Map<string, T>();
  let older = new Map<string, T>();
  return (text) => {
    if (!keeps) return ask(text);
    const known = answers.get(text) ?? older.get(text);
    const answer = known ?? ask(text);
    if (text.length <= LONGEST && !answers.has(text)) {
      if (answers.size >= MOST) {
        older = answers;
        answers = new Map();
      }
      answers.set(text, answer);
    }
    return answer;
  };
}
