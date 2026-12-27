// A large text that was not typed waits for the person before AI sees it.
//
// Every surface reports each version of a field's text here. What appears at
// once (a paste, a drop, a filled field, an opened document) is told apart from
// what the person types, and when more than LARGE_TEXT_LIMIT characters of it
// are in the field, those sentences are held until "Check with AI" releases
// them. Typed sentences never wait. The rule works on sentences, like the check
// itself, so moving, undoing and returning to a text do not change the answer.
import { plainSpaces, splitSentences, type Sentence } from "./text";

/** More characters than this, not typed, wait for the person. */
export const LARGE_TEXT_LIMIT = 2000;
/** A change that adds no more than this counts as typing, unless the surface
 * knows better: the Mac app sees the text only when the keys rest. */
export const TYPED_AT_ONCE = 200;
// Fields and typed sentences that are remembered, oldest dropped first.
const REMEMBERED_FIELDS = 32;
const REMEMBERED_SENTENCES = 5000;

/** How a new version came about, when the surface knows it. "pasted": also a
 * drop, however short. `spoken`: what was just dictated to gloss, the person's
 * own words however long. "fix": gloss wrote
 * a correction or took it back, which asks for nothing. "page": the site wrote
 * it, and the surface sends nothing of it by itself. */
export type TextChange = "pasted" | "fix" | "page" | { spoken: string };

/** What the browser's own name of an input says about it. */
export function changeFromInput(type: string | undefined): TextChange | undefined {
  return type === "insertFromPaste" || type === "insertFromDrop" ? "pasted" : undefined;
}

type Range = { start: number; end: number };
type Span = Range & { text: string };
/** A field's text and the parts of it that nobody typed, in text order. */
type Field = { text: string; foreign: Range[] };

const squash = (text: string) => text.normalize("NFC").replace(/\s+/gu, "");
const keyOf = (sentence: string) => plainSpaces(sentence);

/** Sentences with the space after them, so the lengths add up to the text. */
function spans(text: string): Span[] {
  const sentences: Sentence[] = splitSentences(text);
  return sentences.map((sentence, index) => ({
    text: sentence.text,
    start: index === 0 ? 0 : sentence.start,
    end: sentences[index + 1]?.start ?? text.length,
  }));
}

/** The spans that touch a changed place. A line break always ends a sentence, so
 * only the lines around the place are read: one letter in a long text stays cheap. */
export function spansTouching(text: string, start: number, end: number): Span[] {
  const before = text.slice(0, start).trimEnd().length;
  const from = before === 0 ? 0 : text.lastIndexOf("\n", before - 1) + 1;
  // Space before the very first sentence belongs to it, elsewhere to the one before.
  const opening = !text.slice(0, from).trim();
  const lineEnd = text.indexOf("\n", opening ? Math.max(end, text.search(/\S/u)) : end);
  const next = lineEnd < 0 ? -1 : text.slice(lineEnd).search(/\S/u);
  const to = next < 0 ? text.length : lineEnd + next;
  const lines = text.slice(from, to);
  const firstStart = opening ? 0 : from + lines.search(/\S/u);
  return spans(lines)
    .map((span, index) => ({ ...span, start: index === 0 ? firstStart : from + span.start, end: from + span.end }))
    .filter((span) => touches(span, start, end));
}

/** The one changed part between two texts. */
function changedRange(before: string, after: string): { start: number; oldEnd: number; newEnd: number } {
  const shorter = Math.min(before.length, after.length);
  let start = 0;
  while (start < shorter && before[start] === after[start]) start += 1;
  let same = 0;
  while (same < shorter - start && before[before.length - 1 - same] === after[after.length - 1 - same]) same += 1;
  return { start, oldEnd: before.length - same, newEnd: after.length - same };
}

// A sentence that only touches the changed place can still be a new one.
const touches = (span: Range, start: number, end: number) => span.start <= end && span.end >= start;
const shared = (a: Range, b: Range) => Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));
const amount = (span: Range, parts: readonly Range[]) => parts.reduce((sum, part) => sum + shared(span, part), 0);

function without(parts: readonly Range[], gone: Range): Range[] {
  return parts.flatMap((part) => [
    { start: part.start, end: Math.min(part.end, gone.start) },
    { start: Math.max(part.start, gone.end), end: part.end },
  ]).filter((part) => part.end > part.start);
}

const including = (parts: readonly Range[], added: Range): Range[] =>
  added.end > added.start ? [...without(parts, added), added].sort((a, b) => a.start - b.start) : [...parts];

export class LargeTextHold {
  private readonly fields = new Map<string, Field>();
  /** Sentences the person typed or released. They never wait. */
  private readonly own = new Set<string>();
  /** Sentences that mostly appeared at once. */
  private readonly arrived = new Set<string>();
  private readonly held = new Set<string>();

  /** Takes in the text of `name` as it is now. `asked` tells which sentences
   * went to AI already: those cost nothing more. */
  observe(name: string, text: string, change?: TextChange, asked: (sentence: string) => boolean = () => false): void {
    const { text: before, foreign: known } = this.fields.get(name) ?? { text: "", foreign: [] };
    if (before === text && this.fields.has(name)) return;
    const { start, oldEnd, newEnd } = changedRange(before, text);
    const shift = newEnd - oldEnd;
    const inserted: Range = { start, end: newEnd };
    const kept = (part: Range): Range[] => [
      { start: part.start, end: Math.min(part.end, start) },
      { start: Math.max(part.start, oldEnd) + shift, end: part.end + shift },
    ].filter((piece) => piece.end > piece.start);
    let foreign = known.flatMap(kept);
    this.fields.delete(name);
    const field: Field = { text, foreign };
    this.fields.set(name, field);
    forgetOldest(this.fields, REMEMBERED_FIELDS);
    // Text the page brought is only remembered, so the next change is seen right.
    if (change === "page") return;

    const touched = spansTouching(text, start, newEnd);
    const sources = spansTouching(before, start, oldEnd);
    const large = newEnd - start > TYPED_AT_ONCE;
    const spoken = typeof change === "object" && squash(change.spoken).includes(squash(text.slice(start, newEnd)));
    const pasted = change === "pasted" || (large && change !== "fix" && !spoken);
    if (pasted) foreign = including(foreign, inserted);
    else if (change !== "fix") this.dropDrafts(sources, touched);

    const pairs = change === "fix" && sources.length === touched.length;
    const added: Span[] = [];
    touched.forEach((span, index) => {
      const key = keyOf(span.text);
      if (this.own.has(key)) {
        foreign = without(foreign, span);
        return;
      }
      const isNew = shared(span, inserted) > 0;
      const origin = pairs ? [sources[index]] : sources.filter((source) => kept(source).some((piece) => shared(piece, span) > 0));
      // Back again, or a corrected sentence that nobody typed.
      if (this.arrived.has(key) || (pairs && this.arrived.has(keyOf(sources[index].text)))) foreign = including(foreign, span);
      else if (pasted && isNew && asked(span.text)) {
        this.keepOwn(key);
        foreign = without(foreign, span);
        return;
      }
      // A sentence belongs to whoever wrote most of it. Correcting a word in a
      // pasted sentence does not make it the person's own.
      if (amount(span, foreign) * 2 <= span.end - span.start) {
        this.keepOwn(key);
        return;
      }
      this.arrived.add(key);
      if (pasted && isNew) added.push(span);
      if (origin.some((source) => this.held.has(keyOf(source.text)))) this.held.add(key);
    });
    field.foreign = foreign;
    if (added.length > 0) this.decide(spans(text), foreign, added, asked);
  }

  /** Whether AI may not see this sentence yet. */
  holds(sentence: string): boolean {
    return this.held.has(keyOf(sentence));
  }

  /** The person asked: these sentences go, now and whenever they come back. */
  release(sentences: Iterable<string>): void {
    for (const sentence of sentences) {
      this.keepOwn(keyOf(sentence));
    }
  }

  /** The person cleared their texts: only what is on the screen now stays. */
  forget(): void {
    const last = [...this.fields].pop();
    this.fields.clear();
    if (last) this.fields.set(...last);
    const kept = new Set(last ? spans(last[1].text).map((span) => keyOf(span.text)) : []);
    for (const known of [this.own, this.arrived, this.held]) {
      for (const key of [...known]) if (!kept.has(key)) known.delete(key);
    }
  }

  // Everything that appeared at once and is in the field counts together, so
  // small pastes one after another reach the limit too. A held text that got
  // its answers no longer counts: nothing about it is left to ask.
  private decide(after: readonly Span[], foreign: readonly Range[], added: readonly Span[], asked: (sentence: string) => boolean): void {
    let total = 0;
    const waiting: string[] = [];
    for (const span of after) {
      const key = keyOf(span.text);
      if (!this.arrived.has(key)) continue;
      const gone = asked(span.text);
      if (gone && this.held.has(key)) continue;
      total += amount(span, foreign);
      if (!gone) waiting.push(key);
    }
    if (total > LARGE_TEXT_LIMIT) for (const key of waiting) this.held.add(key);
    // A small piece of a text that waited elsewhere is a small paste again.
    else for (const span of added) this.held.delete(keyOf(span.text));
  }

  // Every key press makes a longer version of the sentence being written. Only
  // the newest is worth remembering.
  private dropDrafts(sources: readonly Span[], touched: readonly Span[]): void {
    const current = touched.map((span) => keyOf(span.text));
    for (const source of sources) {
      const key = keyOf(source.text);
      if (current.some((longer) => longer.length > key.length && longer.startsWith(key))) this.own.delete(key);
    }
  }

  private keepOwn(key: string): void {
    this.arrived.delete(key);
    this.held.delete(key);
    this.own.delete(key);
    this.own.add(key);
    forgetOldest(this.own, REMEMBERED_SENTENCES);
  }
}

function forgetOldest(known: { size: number; keys(): Iterator<string>; delete(key: string): boolean }, limit: number): void {
  while (known.size > limit) known.delete(known.keys().next().value as string);
}
