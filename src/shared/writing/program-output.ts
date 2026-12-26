// Finds what programs print and what they read as settings, when it is pasted
// without the command above it: `git status`, an install, a test summary, a
// Dockerfile. Postal and contact blocks belong here too, because they are data.
//
// Such text is made of English words, so no single word decides. What tells it
// from a person's text is its build: columns, paths, versions and counts take
// the place of sentences, line after line. A line with such a build is a
// "sign". Lines beside it that are no sentence follow it. A sentence a person
// may have written stays theirs, also in the middle of output.
// Runtime imports stay relative: the desktop build has no "@/" alias.
import { englishWeight, isSentenceWord } from "./english-words";
import { inlineItems } from "./inline-items";
import { remembered } from "./remembered";

/** 2: only a program writes this. 1: counts next to another sign. */
type Sign = 0 | 1 | 2;

/** How a line reads.
 * - `own`: a person speaks. It ends the output around it.
 * - `sentence`: sentence form without a speaker. Programs print hints like it.
 * - `label`: no sentence, such as a heading, a status or a name. */
type Voice = "own" | "sentence" | "label";

type Look = { sign: Sign; voice: Voice; words: number; exact: boolean; address: 0 | 1 | 2; keyword: 0 | 1 | 2 };

// ---- one word ----

// Sizes and times glued to their unit: 0.42s, 812ms, 1m12s, 62kB, 466Gi. A
// person writes "30s" and "10k" too.
const MEASURE = /^(?:\d[\d.,]*(?:ms|\u00b5s|ns|m\d+(?:\.\d+)?s|[kKMGT](?:i[Bb]?|[Bb])|B)|\d+\.\d+(?:s|[KMG]))(?:\/s)?$/u;
const EXACT_WORD: readonly RegExp[] = [
  MEASURE,
  /(?:^|[^\d.])\d{1,3}(?:\.\d{1,3}){3}(?:$|[^\d.])/u,
  /^(?=.*\d)(?=.*[a-f])[0-9a-f]{7,40}(?:\.{2,3}[0-9a-f]{7,40})?$/u,
  /^(?:~|\.{1,2})?\/[\w.@/-]*$/u,
  /^(?=.*[A-Za-z])[\w.@*-]*\/(?=.*(?:\/|\.\w|\d))[\w./@*-]+$|^[\w.@-]{2,}\/$/u,
  /^(?=.*[a-z])[\w@/.-]*\w(?:==\d|@v?\d|:(?:v\d|\d+\.\d|\d{4}))[\w.-]*$/iu,
  /^[a-z][\w-]*:(?:latest|stable|alpine)$/u,
  /^(?=.*[a-z])[\w-]+-\d+\.\d+[\w.-]*$/iu,
  /^\.[A-Za-z][\w.-]+$|^\*\.\w+$|^[\w@-]+\.(?:service|socket|timer)$/u,
  /^(?:--[a-z][\w-]*(?:=\S*)?|-[a-z])$/iu,
  /^[a-z]{2,}(?:[A-Z][a-z]+)+$|^\w+(?:::\w+)+\S*$/u,
  /^[A-Za-z_][\w.-]*=(?=\S*[\d/_."'])\S+$|^(?=.*(?:[a-z]\d|\d{4}))\w+(?:-\w+){2,}$/u,
  /^[-dlbcps][-rwxsStT]{9,12}[@+.]?$/u,
  /^\d+:\d\d\.\d\d$/u,
  /^(?:->|--->|=>|\|)$/u,
];
const LIMIT = 80;

function isExact(word: string): boolean {
  if (word.length > LIMIT) return false;
  if (EXACT_WORD.some((form) => form.test(word))) return true;
  const bare = word.replace(/^[("'`[]+|[)"'`\],;:.]+$/gu, "");
  return bare !== word && bare !== "" && EXACT_WORD.some((form) => form.test(bare));
}

// ---- one line ----

const SPEAKER = /(?<![\p{L}/.])(?:i|i['\u2019]?m|me|we|us|he|she|my|our|his|her|im|dont|cant|pls|please|thanks|thx|hi|hello|dear|sorry)(?![\p{L}/.])/iu;
const SHORT_YOU = /(?<![\p{L}/.])u(?![\p{L}/.])/u;
const POINTER = /(?<!\p{L})(?:you|your|it|this|that)(?!\p{L})/iu;

// Forms of one line that need no neighbor.
const REPORT: readonly RegExp[] = [
  // The mode of a file, and five fields of a timetable.
  /^[-dlbcps][-rwxsStT]{9,12}[@+.]?\s+\d/u,
  /^(?:(?:\*|\d+)(?:[-/,]\d+)*\s+){4}(?:\*|\d+|[A-Z]{3})(?:[-/,]\w+)*\s+\S/u,
  /^@(?:reboot|yearly|monthly|weekly|daily|hourly)\s+\S/u,
  // "modified:   src/index.ts"
  /^[a-z][a-z ]{2,20}:\s{2,}\S*[./]\S*$/u,
  // Counts of results with the time they took.
  /^=*\s*\d+ [a-z]+(?:, \d+ [a-z]+)* in \d[\d.]*\s?m?s\b[\s=]*$/u,
  /^[A-Za-z][A-Za-z ]{2,24}:?\s+\d+ [a-z]+(?:\s*[|,]\s*\d+ [a-z]+)*\s*(?:\(\d+\)|[|,]\s*\d+ total)$/u,
  /^(?:\d+|no) rows? (?:in set|affected)\b|^\(\d+ rows?\)$/iu,
  // One word that is an id: order/88410/item-3.
  /^(?=\S*[A-Za-z]{2})[\w.-]+\/(?=\S*\d{3})[\w./-]+$/u,
  // A finding of a compiler with its place.
  /^(?:\w+: )?(?:warning|error|note|hint|help|fatal)(?:\[\w+\])?: .*\S\.\w{1,5}:\d+(?::\d+)?\)?$/u,
  /^\S+\.\w{1,5}: (?:In|At) \w+/u,
  /^\d+:\d+\s{1,2}(?:warning|error)\s/u,
  /^[A-Z]{4,6} \S+(?:::\S+|\/\S*\.\w{1,5})(?=[\s:]|$)/u,
  // Git speaks in full words, so two of its lines are named.
  /^nothing (?:added )?to commit\b/u,
  /^(?:On branch|HEAD detached (?:at|from)) [\w./-]+$/u,
  /^commit [0-9a-f]{7,40}\b/u,
  /^Step \d+\/\d+ : |^\[\d+\/\d+\] \S|^\[ *\d+%\] \S|^\d+\/\d+ \w+ #\d+: |^(?:==>|remote:) \S/u,
  /^[A-Z][\w ]{2,30}: +\d+% \(\d+\/\d+\)/u,
  // "BUILD SUCCESSFUL in 6s"
  /^[A-Z]{3,}(?: [A-Z]{2,})* in \d[\d.]*m?s$/u,
  // "Tests run: 14, Failures: 0, Errors: 0"
  /^(?=.*: 0\b|.*\b(?:Failures|Errors|Skipped|Assertions):)[A-Z][\w ]{2,20}: \d+(?:, [A-Z][\w ]{2,20}: \d+){2,}\.?$/u,
  // "Resources: 2 added, 0 changed, 0 destroyed."
  /(?:^|: )(?=.*\b0 )\d+ [a-z]+ed(?:, \d+ [a-z]+ed){2,}\.?$/u,
  /^\d+% [a-z]+ passed, \d+ [a-z]+ failed\b/u,
  // A comment of a name server, a step of an installer.
  /^;; [A-Z]/u,
  /^[-\u2022*] [A-Z][a-z]+ing \S+ \(\S*\d\S*\)/u,
  /(?:^|: )(?:0|no) [a-z]+ (?:found )?in \d+ (?:[a-z]+ )?files?\.?$/u,
  /^\d+ files? [a-z]+ed(?:, (?:\d+|no) [a-z ]+)+\.?$/u,
  /^(?=.*\b0 to )(?:[A-Z][a-z]+: )?\d+ to [a-z]+(?:, \d+ to [a-z]+){2,}\.?$/u,
  /^[A-Z]{4,} \([a-z/ ]+\): \S/u,
  /\]\s(?:\*{5,}|={5,}|-{5,})$/u,
];

// A sum of nothing, or several counts of things that were done.
const COUNTS = /(?<![\p{L}\d.,])(?:\d+|no) (?:[a-z]+ )?(?:[a-z]+(?:ed|ing)|errors?|warnings?|failures?|problems?|issues?|offenses?|examples?|updates?|removals?|vulnerabilities|total)\b/gu;
const ZERO = /(?:^|[\s(])(?:0|no) [a-z]{4,}/u;
const NONE = /(?:^|\s)0 [a-z]{4,}/u;
// "3 errors in 2 files", "4 actionable tasks: 4 executed"
const FINDINGS = /\b(?:\d+|no) (?:errors?|warnings?|issues?|problems?|failures?|matches) (?:found )?in \d+ (?:[a-z]+ )?files?\b|^\d+ [a-z]+ [a-z]+: \d+ [a-z]+ed\b/iu;
const NO_ERRORS = /\b(?:no|\d+) (?:errors?|warnings?|failures?)\b.* in \d+\.\d+ ?s(?:ec(?:onds)?)?\.?$/u;
// A command the program tells to run next.
const ADVICE = /^(?:\S+ ){0,5}(?:run|use|try|see):? (?:``|'[^']+'|"[^"]+"|(?:npm|npx|yarn|pnpm|pip|cargo|git|brew|docker) [a-z])/iu;
const CODE_IN_LINE = /'[\w.-]+\/[\w./-]+'|"[a-z]+ [^"]*"|\((?:\d+|[^()]*\d[^()]*)\)|\[[^\]]*\d[^\]]*\]/u;

/** Words set apart by two or more spaces, as in a column. The space after a
 * full stop is a habit of typing. */
function gaps(text: string): number {
  return text.match(/[^\s.!?](?:\s{2,}|\t)(?=\S)/gu)?.length ?? 0;
}

function signOf(text: string, voice: Voice, exact: number, known: number): Sign {
  if (voice !== "own" && REPORT.some((form) => form.test(text))) return 2;
  if (voice === "own") return 0;
  const columns = gaps(text);
  if (exact >= 2 && exact >= known && voice === "label") return 2;
  if (columns >= 2 || (columns === 1 && (exact > 0 || CODE_IN_LINE.test(text)))) return 1;
  // "added 214 packages, and audited 215 packages in 4s"
  if (/\b\d+ [a-z]+\b/u.test(text) && /\sin \d[\d.]*m?s\.?$/u.test(text)) return (text.match(/\b\d+ [a-z]+/gu)?.length ?? 0) >= 2 ? 2 : 1;
  if (exact > 0 && exact >= known && voice === "label") return 1;
  if (voice === "label" && ADVICE.test(text)) return 1;
  if (FINDINGS.test(text) || NO_ERRORS.test(text) || /^(?:Done|Finished|Built|Completed|Compiled)\b.* in \d[\d.]*(?:m?s\b| seconds \()/u.test(text)) return 1;
  if (/^[A-Z][\w ]{1,20}: \S.*\(.*\)$/u.test(text) && (exact > 0 || /\(\w+: \d{3,}\)$/u.test(text))) return 1;
  const counts = text.match(COUNTS)?.length ?? 0;
  if (counts >= 2 || (counts === 1 && ZERO.test(text)) || /\(\d+\/\d+\)$|\(\d+ (?:errors?|warnings?|tests?|failures?|rows?|bytes|files?)(?:, \d+ [a-z]+)*\)$/u.test(text)) return 1;
  if (/\.\.\. (?:\d{3}\b|connected\b|done\b|ok\b)/iu.test(text) && !/^[A-Z][a-z]+ing [a-z]+\.\.\. done$/u.test(text)) return 1;
  return /\.\.\.\s*(?:done|ok|yes|no|failed)?$/iu.test(text) && /^[A-Z]?[a-z]+ing\s/u.test(text) ? 1 : 0;
}

const POSTCODE = /(?:^|\s)(?:[A-Z]\d[A-Z] ?\d[A-Z]\d|[A-Z]{1,2}\d[A-Z\d]? \d[A-Z]{2}|[A-Z]{2} \d{5}(?:-\d{4})?|\d{4,5}(?: [A-Z]{2})?(?=\s\p{Lu}))(?=$|[\s,])/u;
const STREET = /^(?:\d+[A-Za-z]?(?:[-/]\d+)? .*\p{Lu}\p{L}+|\p{Lu}[\p{L}.' -]*(?:stra(?:\u00df|ss)e|str\.|weg|platz|street|road|avenue) \d+[a-z]?)(?:,.*)?$/iu;
const STREET_KIND = /(?:^|\s)(?:St|Street|Ave|Avenue|Rd|Road|Blvd|Boulevard|Dr|Drive|Ln|Lane|Way|Court|Ct|Square|Sq|Highway|Hwy|Rue|Via|Calle|Rua)\b\.?|stra(?:\u00df|ss)e\b|str\.|weg\b|platz\b/u;
const CONTACT = /^(?:(?:tel|telefon|phone|mobile|cell|fax|e-?mail|mail|web|t|m|e)\.?:?\s*)?(?:\+?\(?\d[\d\s().-]{7,}\d(?:\s*(?:ext|x)\.? ?\d+)?|[\w.+-]+@[\w-]+(?:\.[\w-]+)+|(?:https?:\/\/|www\.)\S+)$/iu;

/** 2 for an address with a postcode, 1 for a street, a town or a phone alone. */
function addressOf(text: string): 0 | 1 | 2 {
  if (text.length > 160) return 0;
  if (CONTACT.test(text)) return /^\p{L}[\p{L}-]*\.?:/u.test(text) ? 2 : 1;
  // Names and numbers only. "I live at ..." has words of a sentence.
  const words = text.split(/[\s,]+/u).filter(Boolean);
  if (!words.every((word) => /^[\p{Lu}\d#(+]/u.test(word) || /^(?:de|la|le|du|des|del|della|di|da|do|dos|der|den|van|von|of|the|and|rue|calle|via|rua)$/u.test(word) || /stra(?:\u00df|ss)e$/u.test(word))) return 0;
  const street = STREET.test(text) && STREET_KIND.test(text);
  const postcode = POSTCODE.test(text);
  return street && postcode ? 2 : street || postcode ? 1 : 0;
}

/** Settings that begin with a word in capitals: `COPY . .`. */
function keywordOf(text: string, exact: number): 0 | 1 | 2 {
  const [, keyword = "", rest = ""] = /^([A-Z]{3,}(?:_[A-Z]+)*)\s+(\S.*)$/u.exec(text) ?? [];
  if (!keyword || /^[A-Z]{2,}\b/u.test(rest)) return 0;
  return exact > 0 || /^[.[$"{]|^\d{4,5}$|=/u.test(rest) ? 2 : 1;
}

// A list item is something a person writes down.
const ITEM = /^(?:[-\u2022\u2013]\s|\*\s+\S+\s+\S|\d{1,2}[.)]\s)/u;

const STEP_ITEM = /^\S [A-Z][a-z]+ing \S+ \(\S*\d\S*\)/u;

// Several sentences on one line are a paragraph.
const SEVERAL = /[\p{Ll}\d]\. \p{Lu}\p{Ll}*\s/u;

const look = remembered((line: string): Look => {
  // People put code between backticks and name their links. Programs print both bare.
  const text = line.replace(/`[^`]*`/gu, "``").replace(/\[([^\][]*)\]\([^()\s]*\)/gu, "$1");
  const tokens = text.split(/\s+/u);
  let exact = 0;
  for (const token of tokens) if (isExact(token)) exact += 1;
  // Links, tags and handles are what people paste into a message.
  if (exact === 0) for (const { start, end } of inlineItems(text)) if (!/^(?:[@#`]|https?:|www\.)|@/u.test(text.slice(start, end))) exact += 1;
  let words = 0;
  let known = 0;
  let joints = 0;
  for (const token of tokens) {
    const word = token.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
    if (!/^\p{L}[\p{L}'\u2019-]*$/u.test(word) || isExact(token)) continue;
    words += 1;
    if (englishWeight(word.toLowerCase()) > 0) known += 1;
    if (isSentenceWord(word)) joints += 1;
  }
  const sentence = words >= 3 && joints >= 1 && known >= 2;
  const precise = exact > 0 || CODE_IN_LINE.test(text) || (!sentence && text !== line) || NONE.test(text) || ADVICE.test(text);
  const voice: Voice = SPEAKER.test(text) || SHORT_YOU.test(text) || (ITEM.test(text) && !STEP_ITEM.test(text) && (sentence || exact === 0)) || SEVERAL.test(text) || (sentence && POINTER.test(text) && !precise) || (/[!?]$/u.test(text) && words > 0)
    ? "own" : sentence ? "sentence" : "label";
  return {
    sign: signOf(text, voice, exact, known), voice, words, exact: precise,
    address: addressOf(text), keyword: sentence ? 0 : keywordOf(text, exact),
  };
});

// ---- lines together ----

// "Writing lock file", "BUILD SUCCESS"
const STEP = /^\p{Lu}\p{Ll}+ing(?: [\p{L}-]+){1,6}$|^\p{Lu}{3,}(?: \p{Lu}{2,})*$/u;
// The names of columns above their rows.
const HEADER = /^\p{Lu}\S*(?:\s+[\p{Lu}%#]\S*){3,}$/u;

// A blank line does not end output; two do.
const MOST_BLANKS = 1;

/** Which lines are output, settings or an address. `code` tells the lines that
 * were found to be code or a command before. */
export function outputLines(lines: readonly { text: string }[], code: (index: number) => boolean): boolean[] {
  const found = lines.map(() => false);
  if (!lines.some(({ text }) => /\d|[/:=*]|\s{2}|\t|^[A-Z]{3,} |^On branch /u.test(text))) return found;
  const looks = lines.map(({ text }) => text ? look(text) : null);
  markAddresses(looks, found);
  markKeywords(looks, found);
  markSettings(lines, found);
  for (let index = 0; index < lines.length; index += 1) {
    const group: number[] = [];
    let blanks = 0;
    for (; index < lines.length && blanks <= MOST_BLANKS; index += 1) {
      const current = looks[index];
      if (!current) blanks += 1;
      else if (current.voice === "own") break;
      else { group.push(index); blanks = 0; }
    }
    if (blanks > MOST_BLANKS) index -= 1;
    markGroup(group, looks as readonly Look[], lines, code, found);
  }
  return found;
}

function markGroup(group: readonly number[], looks: readonly Look[], lines: readonly { text: string }[], code: (index: number) => boolean, found: boolean[]): void {
  const signs = group.filter((index) => looks[index].sign > 0);
  if (signs.length === 0) return;
  for (const index of signs) if (looks[index].sign === 2) found[index] = true;
  // Code speaks for its neighbors only together with a sign of output.
  const firm = group.filter((index) => looks[index].sign > 0 || code(index));
  if (!signs.some((index) => looks[index].sign === 2) && firm.length < 2) return;
  // Technical prose with paths in it has more sentences than signs.
  const sentences = group.filter((index) => looks[index].voice === "sentence" && looks[index].sign === 0 && !looks[index].exact && !lines[index].text.startsWith("(")).length;
  if (firm.length * 5 < group.length || firm.length < sentences) return;
  for (const index of signs) found[index] = true;
  const first = group.indexOf(firm[0]);
  const last = group.indexOf(firm[firm.length - 1]);
  group.forEach((index, at) => {
    const { voice, exact, words } = looks[index];
    const { text } = lines[index];
    if (at > first && at < last) {
      // Between two signs only a sentence of ordinary form stays a person's.
      if (voice === "label" || exact || /\d/u.test(text) || /^\(|:$/u.test(text)) found[index] = true;
      return;
    }
    // Before and after the signs a line needs a reason of its own.
    const next = at < first ? group[at + 1] : group[at - 1];
    const touches = Math.abs(next - index) === 1;
    const small = /^\p{Ll}/u.test(text);
    if (voice === "sentence") {
      if (ADVICE.test(text) || exact && (touches || small)) found[index] = true;
    } else if (/^(?:Ran|\p{Lu}\p{Ll}+(?:ed|ing)) [^,]*\.$/u.test(text)) {
      if (touches) found[index] = true;
    } else if (ADVICE.test(text.replace(/`[^`]*`/gu, "``"))) {
      found[index] = true;
    } else if (!/[.,]$/u.test(text) && (exact || (touches && (STEP.test(text) || HEADER.test(text))) || (small && /\d/u.test(text)) || (touches && (words <= (at < first ? 2 : 1) || /[\d=]|:$/u.test(text))))) found[index] = true;
  });
}

function markKeywords(looks: readonly (Look | null)[], found: boolean[]): void {
  runs(looks, (current) => (current?.keyword ?? 0) > 0, (from, to) => {
    const sure = looks.slice(from, to).filter((current) => current?.keyword === 2).length;
    if (to - from >= 2 && sure * 2 >= to - from) found.fill(true, from, to);
  });
}

// "PasswordAuthentication no": a joined name and one value.
const SETTING = /^[A-Za-z][\w-]* \S+$/u;
const JOINED = /^[A-Z][a-z]+(?:[A-Z][a-z]+)+ \S+$/u;

function markSettings(lines: readonly { text: string }[], found: boolean[]): void {
  runs(lines, ({ text }) => SETTING.test(text), (from, to) => {
    const joined = lines.slice(from, to).filter(({ text }) => JOINED.test(text)).length;
    if (joined >= 2 && joined * 2 >= to - from) found.fill(true, from, to);
  });
}

const LONGEST_BLOCK = 8;

/** An address on several lines, with the name above it. */
function markAddresses(looks: readonly (Look | null)[], found: boolean[]): void {
  looks.forEach((current, index) => { if (current?.address === 2) found[index] = true; });
  runs(looks, (current) => current !== null && current.voice === "label" && current.words <= 5, (from, to) => {
    if (to - from > LONGEST_BLOCK) return;
    const parts = looks.slice(from, to).filter((current) => current!.address > 0).length;
    if (parts >= 2 && parts * 5 >= (to - from) * 2) found.fill(true, from, to);
  });
}

function runs<T>(items: readonly T[], fits: (item: T) => boolean, found: (from: number, to: number) => void): void {
  for (let from = 0; from < items.length; from += 1) {
    let to = from;
    while (to < items.length && fits(items[to])) to += 1;
    if (to > from) found(from, to);
    from = to;
  }
}
