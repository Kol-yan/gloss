// Finds keys and card numbers in text, on the device and without a network.
//
// It knows exact formats only: the key shapes that large services publish, PEM
// private keys, signed tokens, a login with its password inside a link, and
// card numbers that pass the Luhn check at a length and prefix their system
// uses. It never guesses from words around a value or from how random it looks,
// so it can miss a secret, and ordinary writing passes.
// Runtime imports stay relative: the desktop build has no "@/" alias.
import { plainSpaces, splitSentences, type Sentence } from "./text";

/** The one line a suggestions window shows about a sentence that stayed here. */
export const HELD_BACK_MESSAGE = "Not sent to AI: looks like it has a key or card number.";

export type SecretRange = { start: number; end: number };

// A key starts where no letter or digit stands before it, so a word that ends
// in "sk" and a dash is not the start of one.
const key = (pattern: string) => new RegExp(`(?<![A-Za-z0-9])(?:${pattern})`, "gu");

const KEYS: readonly RegExp[] = [
  // OpenAI, other makers that use the same start, OpenRouter, Groq.
  key("sk-(?:proj|svcacct|admin|None)-[A-Za-z0-9_-]{20,}"),
  key("sk-[A-Za-z0-9]{32,}"),
  key("sk-ant-[A-Za-z0-9_-]{20,}"),
  key("sk-or-v1-[A-Za-z0-9]{16,}"),
  key("gsk_[A-Za-z0-9]{20,}"),
  // GitHub.
  key("gh[pousr]_[A-Za-z0-9]{36,}"),
  key("github_pat_[A-Za-z0-9_]{22,}"),
  // AWS access key id.
  key("(?:AKIA|ASIA)[A-Z2-7]{16}(?![A-Za-z0-9])"),
  // Google: API key, the newer key, OAuth client and access token.
  key("AIza[A-Za-z0-9_-]{35}"),
  key("AQ\\.Ab8[A-Za-z0-9_-]{20,}"),
  key("GOCSPX-[A-Za-z0-9_-]{20,}"),
  key("ya29\\.[A-Za-z0-9_-]{20,}"),
  // Slack: tokens and the address that posts into a channel.
  key("xox[abeoprs]-[A-Za-z0-9-]{10,}"),
  key("xapp-[A-Za-z0-9-]{20,}"),
  key("hooks\\.slack\\.com/services/[A-Za-z0-9]+/[A-Za-z0-9]+/[A-Za-z0-9]{8,}"),
  // Stripe. Publishable keys (pk_) are public and pass.
  key("[sr]k_(?:live|test)_[A-Za-z0-9]{16,}"),
  key("whsec_[A-Za-z0-9+/]{24,}"),
  // A signed token: two JSON parts in base64 and a signature.
  key("eyJ[A-Za-z0-9_-]{8,}\\.eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}"),
];

// login:password@host after "://". The lengths are bounded to keep it linear.
const URL_LOGIN = /(?<=[a-z][a-z0-9+.-]{0,20}:\/\/)[^\s/?#:@]{0,200}:[^\s/?#@]{1,200}@(?=[^\s/?#@])/giu;

const PEM_START = /-----BEGIN (?:[A-Z0-9]+ ){0,4}PRIVATE KEY(?: BLOCK)?-----/gu;
const PEM_END = /-----END (?:[A-Z0-9]+ ){0,4}PRIVATE KEY(?: BLOCK)?-----/gu;

// Digits in groups joined by one space or dash.
const DIGIT_RUN = /\d+(?:[ \u2010-\u2013-]\d+)*/gu;
const SHORTEST_CARD = 14;
const LONGEST_CARD = 19;

// The prefixes and lengths of each card system. Thirteen-digit cards are long
// gone, and that length belongs to barcodes and book numbers.
function isCardShape(digits: string): boolean {
  const length = digits.length;
  const two = Number(digits.slice(0, 2));
  const three = Number(digits.slice(0, 3));
  const four = Number(digits.slice(0, 4));
  if (digits[0] === "4") return length === 16 || length === 19; // Visa
  if ((two >= 51 && two <= 55) || (four >= 2221 && four <= 2720)) return length === 16; // Mastercard
  if (two === 34 || two === 37) return length === 15; // American Express
  if (two === 36 || two === 38 || two === 39 || (three >= 300 && three <= 305)) return length === 14; // Diners Club
  if (length < 16) return false;
  return four === 6011 || (three >= 644 && three <= 649) || two === 65 // Discover
    || (four >= 3528 && four <= 3589) // JCB
    || (four >= 2200 && four <= 2204) // Mir
    || two === 62 // UnionPay
    || [5018, 5020, 5038, 5893, 6304, 6759, 6761, 6762, 6763].includes(four); // Maestro
}

function passesLuhn(digits: string): boolean {
  let sum = 0;
  for (let index = digits.length - 1, double = false; index >= 0; index -= 1, double = !double) {
    const digit = Number(digits[index]) * (double ? 2 : 1);
    sum += digit > 9 ? digit - 9 : digit;
  }
  return sum % 10 === 0;
}

function* cardNumbers(text: string): Iterable<SecretRange> {
  for (const run of text.matchAll(DIGIT_RUN)) {
    if (run[0].length < SHORTEST_CARD) continue;
    const from = run.index;
    const to = from + run[0].length;
    // The run touches a word, a path, a decimal number or a longer code. Only its
    // outer group belongs to that, so a card next to a price or a date still counts.
    const joinedBefore = /(?:[\p{L}\p{N}_/]|\d[.,])$/u.test(text.slice(Math.max(0, from - 2), from));
    const joinedAfter = /^(?:[\p{L}\p{N}_]|[.,]\d)/u.test(text.slice(to, to + 2));
    const groups = Array.from(run[0].matchAll(/\d+/gu), (group) => ({ digits: group[0], start: from + group.index }));
    const total = groups.reduce((sum, group) => sum + group.digits.length, 0);
    // "+" and at most fifteen digits is a phone number.
    if (text[from - 1] === "+" && total <= 15) continue;
    const lastWhole = groups.length - (joinedAfter ? 1 : 0);
    for (let first = joinedBefore ? 1 : 0; first < lastWhole; first += 1) {
      // Cards are written whole or as groups that begin with four digits.
      if (groups[first]!.digits.length < 4) continue;
      let digits = "";
      for (let last = first; last < lastWhole; last += 1) {
        const group = groups[last]!;
        if (last > first && group.digits.length < 2) break;
        digits += group.digits;
        if (digits.length > LONGEST_CARD) break;
        if (digits.length < SHORTEST_CARD || !isCardShape(digits) || !passesLuhn(digits)) continue;
        yield { start: groups[first]!.start, end: group.start + group.digits.length };
      }
    }
  }
}

function* privateKeys(text: string): Iterable<SecretRange> {
  for (const begin of text.matchAll(PEM_START)) {
    PEM_END.lastIndex = begin.index;
    const end = PEM_END.exec(text);
    // Without its last line the rest of the text may still be the key.
    yield { start: begin.index, end: end ? end.index + end[0].length : text.length };
    if (!end) return;
  }
}

/** Every finding in `text`, in order. Ranges are UTF-16 indices. */
export function findSecrets(text: string): SecretRange[] {
  const plain = plainSpaces(text);
  const found: SecretRange[] = [...privateKeys(plain), ...cardNumbers(plain)];
  for (const pattern of [...KEYS, URL_LOGIN]) {
    for (const match of plain.matchAll(pattern)) found.push({ start: match.index, end: match.index + match[0].length });
  }
  return found.sort((a, b) => a.start - b.start || a.end - b.end);
}

export function hasSecret(text: string): boolean {
  return findSecrets(text).length > 0;
}

/**
 * Start offsets of the sentences that touch a finding. The whole text is
 * searched, because a key block or a number can run across several sentences.
 */
export function sentencesWithSecrets(text: string, positions: readonly Sentence[] = splitSentences(text)): Set<number> {
  const found = findSecrets(text);
  if (found.length === 0) return new Set();
  return new Set(positions
    .filter(({ start, end }) => found.some((range) => range.start < end && start < range.end))
    .map(({ start }) => start));
}

/** `text` without its sentences that touch a finding: spaces keep every offset. */
export function withoutSecrets(text: string): string {
  const positions = splitSentences(text);
  const held = sentencesWithSecrets(text, positions);
  return positions.filter(({ start }) => held.has(start))
    .reduce((masked, { start, end }) => masked.slice(0, start) + " ".repeat(end - start) + masked.slice(end), text);
}

// The settings revision tells every client when the person turned the filter
// off, next to the languages it already carries. A client that does not know
// yet, or an older server, keeps the filter on.
const FILTER_OFF = "ai-all";

export function withSecretFilter(revision: string, on: boolean): string {
  return on ? revision : `${revision}+${FILTER_OFF}`;
}

export function keepsSecretsFromRevision(revision: string | null | undefined): boolean {
  return !(revision ?? "").split("+").slice(1).includes(FILTER_OFF);
}
