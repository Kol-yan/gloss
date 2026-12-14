// Which mistake an accepted correction is. Pure code, no model: two edits are
// the same mistake when they change the same words the same way.

const MAX_TOKENS = 4;

export interface MistakePattern {
  key: string;
  title: string;
  wrong: string;
  right: string;
}

function tokens(value: string): string[] {
  return value
    .toLowerCase()
    .split(/\s+/)
    .map((token) => token.replace(/^[^\p{L}\p{N}']+|[^\p{L}\p{N}']+$/gu, ""))
    .filter(Boolean);
}

function firstSentence(value: string, max: number): string {
  const trimmed = value.trim().replace(/\s+/g, " ");
  const end = trimmed.search(/[.!?](\s|$)/);
  const sentence = end > 0 ? trimmed.slice(0, end + 1) : trimmed;
  return sentence.length > max ? `${sentence.slice(0, max - 1).trimEnd()}…` : sentence;
}

// The rule as an instruction. Used when a correction's own reason is missing
// or is phrased as a question ("Did you mean ...?"), which is not a rule.
export function instructionLine(wrong: string, right: string): string {
  if (wrong && right) return `Write "${right}", not "${wrong}".`;
  if (wrong) return `Leave out "${wrong}".`;
  return `Add "${right}".`;
}

// A stored rule line that reads as a question is replaced by the instruction;
// anything else is kept as it is.
export function plainRuleLine(line: string, wrong: string, right: string): string {
  const text = line.trim();
  if (text && !text.endsWith("?")) return text;
  return instructionLine(wrong.trim(), right.trim());
}

// One short line that states the rule, taken from the correction's own reason.
export function ruleLineFrom(reason: string, pattern: MistakePattern): string {
  return plainRuleLine(firstSentence(reason, 140), pattern.wrong, pattern.right);
}

// Returns null for edits that are rewrites rather than a repeatable rule, and
// for edits that change nothing a rule could name.
export function mistakePattern(original: string, replacement: string): MistakePattern | null {
  const from = tokens(original);
  const to = tokens(replacement);
  if (from.length > MAX_TOKENS || to.length > MAX_TOKENS) return null;
  if (from.length === 0 && to.length === 0) {
    // Only punctuation or spacing changed.
    return null;
  }
  const fromText = from.join(" ");
  const toText = to.join(" ");
  if (fromText === toText) {
    // Same words: a capital letter or a hyphen, which is one repeatable rule.
    if (original.trim() === replacement.trim()) return null;
    return { key: "case", title: "Capital letters", wrong: original.trim(), right: replacement.trim() };
  }
  if (from.length === 0) {
    return { key: `add:${toText}`, title: `Missing "${toText}"`, wrong: "", right: replacement.trim() };
  }
  if (to.length === 0) {
    return { key: `drop:${fromText}`, title: `Extra "${fromText}"`, wrong: original.trim(), right: "" };
  }
  return {
    key: `${fromText}>${toText}`,
    title: `${fromText} → ${toText}`,
    wrong: original.trim(),
    right: replacement.trim(),
  };
}
