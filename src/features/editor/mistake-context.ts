// The learner's own sentence around an accepted correction. It is sent to the
// learner's own gloss server only, to make a rewrite task later.

const MAX_CONTEXT = 400;
const TAIL = 120;

export interface MistakeContext {
  context: string;
  spanStart: number;
}

export function mistakeContext(text: string, start: number, end: number): MistakeContext | null {
  if (start < 0 || end < start || end > text.length) return null;
  let from = start;
  while (from > 0 && !/[.!?\n]/.test(text[from - 1])) from -= 1;
  let to = end;
  while (to < text.length && !/[.!?\n]/.test(text[to - 1] ?? "")) to += 1;
  if (to - from > MAX_CONTEXT) {
    from = Math.max(from, start - TAIL);
    to = Math.min(to, end + TAIL);
  }
  const raw = text.slice(from, to);
  const lead = raw.length - raw.trimStart().length;
  const context = raw.trim();
  if (!context || context.length > MAX_CONTEXT) return null;
  const spanStart = start - from - lead;
  if (spanStart < 0) return null;
  return { context, spanStart };
}
