// The exact facts of a dictation: numbers with their units, days and months,
// addresses. They may be written another way ("1,800" for "one thousand eight
// hundred", "/api" for "slash api"), but never become others.
const ONES = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen";
const ORDINALS = "zeroth first second third fourth fifth sixth seventh eighth ninth tenth eleventh twelfth thirteenth fourteenth fifteenth sixteenth seventeenth eighteenth nineteenth";
const TENS = "twenty thirty forty fifty sixty seventy eighty ninety";
const NUMBERS = new Map<string, number>([["hundred", 100], ["thousand", 1000], ["million", 1e6], ["billion", 1e9], ["dozen", 12], ["noon", 12]]);
for (const list of [ONES, ORDINALS]) list.split(" ").forEach((word, at) => NUMBERS.set(word, at));
TENS.split(" ").forEach((word, at) => [word, word.replace("y", "ieth")].forEach((form) => NUMBERS.set(form, (at + 2) * 10)));

const END = "(?:[\u044c\u0438\u0456\u0435\u0430\u044f\u0443]|\u044c\u044e|\u044b\u0439|\u0438\u0439|\u043e\u0433\u043e|\u043e\u043c\u0443|\u043e\u0439|\u043e\u0457|\u0456\u0439|\u0430\u044f|\u043e\u0435|\u044b\u043c|\u044b\u0445|\u0438\u0445|\u043e\u043c|\u0443\u044e|\u044c\u043e\u0445|\u044c\u043e\u043c|\u044c\u043e\u043c\u0430)";
const CYRILLIC_NUMBERS = ([
  [0, "\u043d\u043e\u043b\u044c|\u043d\u0443\u043b\u044c|\u043d\u043e\u043b\u044f|\u043d\u0443\u043b\u044f"], [1, `\u043e\u0434[\u0438\u0435]?\u043d(?:\u0430|\u043e|\u0435|\u0443|\u043e\u0433\u043e|\u043e\u043c\u0443|\u043e\u0439|\u0438\u043c|\u0438\u0445|\u0456\u0454\u0457)?|\u043f\u0435\u0440\u0432${END}|\u043f\u0435\u0440\u0448${END}`],
  [2, `\u0434\u0432(?:\u0430|\u0435|\u0456|\u0443\u0445|\u0443\u043c|\u0443\u043c\u044f|\u043e\u0445|\u043e\u043c|\u043e\u043c\u0430)|\u0432\u0442\u043e\u0440${END}`], [3, "\u0442\u0440(?:\u0438|\u0435\u0445|\u0435\u043c|\u0435\u043c\u044f|\u044c\u043e\u0445|\u044c\u043e\u043c|\u044c\u043e\u043c\u0430)|\u0442\u0440\u0435\u0442(?:\u0438\u0439|\u044c\u044f|\u044c\u0435|\u044c\u0435\u0433\u043e|\u044c\u0435\u0439|\u044c\u0435\u043c|\u044e|\u044f|\u0454|\u044c\u043e\u0433\u043e)"],
  [4, "\u0447\u0435\u0442\u044b\u0440(?:\u0435|\u0435\u0445|\u0435\u043c|\u044c\u043c\u044f)|\u0447\u043e\u0442\u0438\u0440(?:\u0438|\u044c\u043e\u0445|\u044c\u043e\u043c|\u043c\u0430)|\u0447\u0435\u0442\u0432\u0435\u0440\u0442(?:\u044b\u0439|\u0438\u0439|\u043e\u0433\u043e|\u0430\u044f|\u043e\u0439|\u043e\u0435|\u043e\u043c)"], [5, `\u043f'?\u044f\u0442${END}`],
  [6, `\u0448\u0435\u0441\u0442${END}|\u0448\u0456\u0441\u0442${END}|\u0448\u043e\u0441\u0442${END}`], [7, `\u0441\u0435\u043c[\u044c\u0438]|\u0441\u0435\u0434\u044c\u043c${END}|\u0441\u0456\u043c|\u0441\u044c\u043e\u043c${END}`], [8, `\u0432\u043e\u0441\u0435\u043c\u044c|\u0432\u043e\u0441\u044c\u043c${END}|\u0432\u0456\u0441\u0456\u043c`],
  [9, `\u0434\u0435\u0432'?\u044f\u0442${END}`], [10, `\u0434\u0435\u0441\u044f\u0442(?:\u043e\u043a|${END})`], [11, `\u043e\u0434\u0438\u043d+\u0430\u0434\u0446?[\u0446\u044f]\u0442${END}`], [12, `\u0434\u0432[\u0430\u0435]\u043d\u0430\u0434\u0446[\u0430\u044f]\u0442${END}`], [13, `\u0442\u0440\u0438\u043d\u0430\u0434\u0446[\u0430\u044f]\u0442${END}`],
  [14, `\u0447[\u0435\u043e]\u0442[\u044b\u0438]\u0440\u043d\u0430\u0434\u0446[\u0430\u044f]\u0442${END}`], [15, `\u043f'?\u044f\u0442\u043d\u0430\u0434\u0446[\u0430\u044f]\u0442${END}`], [16, `\u0448[\u0435\u0456]\u0441\u0442\u043d\u0430\u0434\u0446[\u0430\u044f]\u0442${END}`], [17, `\u0441[\u0435\u0456]\u043c\u043d\u0430\u0434\u0446[\u0430\u044f]\u0442${END}`],
  [18, `\u0432[\u043e\u0456]\u0441[\u0435\u0456]\u043c\u043d\u0430\u0434\u0446[\u0430\u044f]\u0442${END}`], [19, `\u0434\u0435\u0432'?\u044f\u0442\u043d\u0430\u0434\u0446[\u0430\u044f]\u0442${END}`], [20, `\u0434\u0432\u0430\u0434\u0446[\u0430\u044f]\u0442${END}`], [30, `\u0442\u0440\u0438\u0434\u0446[\u0430\u044f]\u0442${END}`], [40, "\u0441\u043e\u0440\u043e\u043a\u0430?"],
  [50, "\u043f'?\u044f\u0442[\u044c\u0438]?\u0434\u0435\u0441\u044f\u0442\u0438?"], [60, "\u0448[\u0435\u0456]\u0441\u0442[\u044c\u0438]?\u0434\u0435\u0441\u044f\u0442\u0438?"], [70, "\u0441[\u0435\u0456]\u043c[\u044c\u0438]?\u0434\u0435\u0441\u044f\u0442\u0438?"], [80, "\u0432[\u043e\u0456]\u0441[\u0435\u0456]?\u043c[\u044c\u0438]?\u0434\u0435\u0441\u044f\u0442\u0438?"], [90, "\u0434\u0435\u0432'?\u044f\u043d\u043e\u0441\u0442[\u043e\u0430]"],
  [100, "\u0441\u0442[\u043e\u0430]"], [200, "\u0434\u0432\u0435\u0441\u0442\u0438|\u0434\u0432\u0456\u0441\u0442\u0456"], [300, "\u0442\u0440\u0438\u0441\u0442\u0430"], [400, "\u0447\u0435\u0442\u044b\u0440\u0435\u0441\u0442\u0430|\u0447\u043e\u0442\u0438\u0440\u0438\u0441\u0442\u0430"], [500, "\u043f'?\u044f\u0442[\u044c\u0438]?\u0441\u043e\u0442"], [600, "\u0448[\u0435\u0456]\u0441\u0442[\u044c\u0438]?\u0441\u043e\u0442"],
  [700, "\u0441[\u0435\u0456]\u043c[\u044c\u0438]?\u0441\u043e\u0442"], [800, "\u0432[\u043e\u0456]\u0441[\u0435\u0456]?\u043c[\u044c\u0438]?\u0441\u043e\u0442"], [900, "\u0434\u0435\u0432'?\u044f\u0442[\u044c\u0438]?\u0441\u043e\u0442"], [1000, "\u0442[\u044b\u0438]\u0441\u044f\u0447.{0,3}"], [1e6, "\u043c\u0438\u043b\u043b\u0438\u043e\u043d.{0,3}|\u043c\u0456\u043b\u044c\u0439\u043e\u043d.{0,3}"],
] as const).map(([value, source]) => [value, new RegExp(`^(?:${source})$`, "u")] as const);

const table = (source: string) => source.split("; ").map((entry) => {
  const [name, pattern] = entry.split(" = ");
  return [name, new RegExp(`^(?:${pattern})$`, "u")] as const;
});
const UNITS = table(
  "usd = \\$|dollars?|bucks?|usd|\u0434\u043e\u043b+\u0430\u0440.{0,3}; eur = €|euros?|eur|\u0435\u0432\u0440\u043e|\u0454\u0432\u0440\u043e; gbp = £|pounds?|gbp|\u0444\u0443\u043d\u0442.{0,3}; rub = ₽|rub|r[uo]+bles?|\u0440\u0443\u0431\u043b.{0,3}|\u0440\u0443\u0431; " +
  "uah = ₴|hryvnias?|uah|\u0433\u0440\u0438\u0432.{1,4}|\u0433\u0440\u043d; percent = %|percent|\u043f\u0440\u043e\u0446\u0435\u043d\u0442.{0,3}|\u0432\u0456\u0434\u0441\u043e\u0442\u043a.{0,3}|\u0432\u0456\u0434\u0441\u043e\u0442\u043e\u043a; kg = kg|kilos?|kilograms?|\u043a\u0433|\u043a\u0438\u043b\u043e.{0,8}|\u043a\u0456\u043b\u043e.{0,8}; " +
  "g = g|grams?|\u0433\u0440\u0430\u043c+.{0,3}; km = km|kilomet(?:er|re)s?|\u043a\u043c|\u043a\u0438\u043b\u043e\u043c\u0435\u0442\u0440.{0,3}|\u043a\u0456\u043b\u043e\u043c\u0435\u0442\u0440.{0,3}; m = met(?:er|re)s?|\u043c\u0435\u0442\u0440(?:\u0430|\u043e\u0432|\u044b|\u0456\u0432|\u0438)?; mile = miles?|\u043c\u0438\u043b[\u044f\u044c\u0438]; " +
  "minute = min|mins|minutes?|\u043c\u0438\u043d|\u043c\u0438\u043d\u0443\u0442.{0,2}|\u0445\u0432\u0438\u043b\u0438\u043d.{0,2}|\u0445\u0432; second = secs?|seconds|\u0441\u0435\u043a\u0443\u043d\u0434.{0,2}; hour = hours?|hrs?|\u0447\u0430\u0441(?:\u0430|\u043e\u0432|\u044b)?|\u0433\u043e\u0434\u0438\u043d.{0,2}; " +
  "day = days?|\u0434\u0435\u043d\u044c|\u0434\u043d(?:\u044f|\u0435\u0439|\u0438|\u0456|\u0456\u0432); week = weeks?|\u043d\u0435\u0434\u0435\u043b.{0,3}|\u0442\u0438\u0436.{0,4}; month = months?|\u043c\u0435\u0441\u044f\u0446.{0,3}|\u043c\u0456\u0441\u044f\u0446.{0,3}; year = years?|\u0433\u043e\u0434.{0,2}|\u043b\u0435\u0442|\u0440\u043e\u043a.{0,2}|\u0440\u0456\u043a; " +
  "mb = mb|megabytes?|\u043c\u0435\u0433\u0430\u0431\u0430\u0439\u0442.{0,3}; gb = gb|gigabytes?|\u0433\u0438\u0433\u0430\u0431\u0430\u0439\u0442.{0,3}|\u0433\u0456\u0433\u0430\u0431\u0430\u0439\u0442.{0,3}; tb = tb|terabytes?",
);
const DATES = table(
  "mon = monday|\u043f\u043e\u043d\u0435\u0434[\u0435\u0456]\u043b(?:\u044c\u043d\u0438\u043a.{0,3}|\u043a\u0430|\u043e\u043a|\u043a\u0443); tue = tuesday|\u0432\u0442\u043e\u0440\u043d\u0438\u043a.{0,3}|\u0432\u0456\u0432\u0442\u043e\u0440.{1,3}; wed = wednesday|\u0441\u0440\u0435\u0434[\u0430\u0443\u044b\u0435]|\u0441\u0435\u0440\u0435\u0434[\u0430\u0443\u0438\u0456]; thu = thursday|\u0447\u0435\u0442\u0432\u0435\u0440\u0433.{0,2}|\u0447\u0435\u0442\u0432\u0435\u0440(?:\u0430|\u043e\u043c)?; " +
  "fri = friday|\u043f'?\u044f\u0442\u043d\u0438\u0446.{1,3}; sat = saturday|\u0441\u0443\u0431+\u043e\u0442.{1,3}; sun = sunday|\u0432\u043e\u0441\u043a\u0440\u0435\u0441\u0435\u043d\u044c.{1,2}|\u043d\u0435\u0434\u0456\u043b.{1,2}; jan = january|\u044f\u043d\u0432\u0430\u0440.{1,2}|\u0441\u0456\u0447.{1,3}; feb = february|\u0444\u0435\u0432\u0440\u0430\u043b.{1,2}|\u043b\u044e\u0442\u043e\u0433\u043e; " +
  "mar = march|\u043c\u0430\u0440\u0442.{0,2}|\u0431\u0435\u0440\u0435\u0437(?:\u0435\u043d\u044c|\u043d.); apr = april|\u0430\u043f\u0440\u0435\u043b.{1,2}|\u043a\u0432\u0456\u0442(?:\u0435\u043d\u044c|\u043d.); may = may|\u043c\u0430[\u0439\u044f\u0435]|\u0442\u0440\u0430\u0432(?:\u0435\u043d\u044c|\u043d.); jun = june|\u0438\u044e\u043d.{1,2}|\u0447\u0435\u0440\u0432(?:\u0435\u043d\u044c|\u043d.); " +
  "jul = july|\u0438\u044e\u043b.{1,2}|\u043b\u0438\u043f(?:\u0435\u043d\u044c|\u043d.); aug = august|\u0430\u0432\u0433\u0443\u0441\u0442.{0,2}|\u0441\u0435\u0440\u043f(?:\u0435\u043d\u044c|\u043d.); sep = september|\u0441\u0435\u043d\u0442\u044f\u0431\u0440.{1,2}|\u0432\u0435\u0440\u0435\u0441(?:\u0435\u043d\u044c|\u043d.); oct = october|\u043e\u043a\u0442\u044f\u0431\u0440.{1,2}|\u0436\u043e\u0432\u0442(?:\u0435\u043d\u044c|\u043d.); " +
  "nov = november|\u043d\u043e\u044f\u0431\u0440.{1,2}|\u043b\u0438\u0441\u0442\u043e\u043f\u0430\u0434.{0,2}; dec = december|\u0434\u0435\u043a\u0430\u0431\u0440.{1,2}|\u0433\u0440\u0443\u0434(?:\u0435\u043d\u044c|\u043d.); tomorrow = tomorrow|\u0437\u0430\u0432\u0442\u0440\u0430; yesterday = yesterday|\u0432\u0447\u0435\u0440\u0430|[\u0432\u0443]\u0447\u043e\u0440\u0430",
);
const find = (list: readonly (readonly [string, RegExp])[], word: string) => list.find(([, pattern]) => pattern.test(word))?.[0];
export const dateOf = (word: string) => find(DATES, word);
export const unitOf = (word: string) => find(UNITS, word);

export function numberOf(word: string): number | undefined {
  return NUMBERS.get(word) ?? CYRILLIC_NUMBERS.find(([, pattern]) => pattern.test(word))?.[0];
}

const CORRECTION = /(?:^|\P{L})(?:no|sorry|wait|i mean|rather|actually|make that|scratch that|\u043d\u0435\u0442|\u043e\u0439|\u0432\u0435\u0440\u043d\u0435\u0435|\u0442\u043e\u0447\u043d\u0435\u0435|\u0442\u043e \u0435\u0441\u0442\u044c|\u043d\u0456|\u0442\u043e\u0447\u043d\u0456\u0448\u0435|\u0442\u043e\u0431\u0442\u043e)(?!\p{L})/iu;
/** The speaker put a second fact in place of the first: "at two, no, at three". */
export function corrected(text: string, from: number, to: number): boolean {
  return to > from && to - from < 60 && CORRECTION.test(text.slice(from, to));
}

interface Fact {
  kind: "number" | "date";
  values: string[];
  unit?: string;
  // The word counted: "two apples".
  of?: string;
  start: number;
  end: number;
}

const ADDRESS = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+|https?:\/\/\S+|\b[a-z][\w-]*(?:\.[a-z][\w-]*)+(?:\/[\w\/.-]*)?|(?<![\w/])\/[a-z][\w\/.-]*|\b[a-z]+_\w+/giu;

interface Facts {
  facts: Fact[];
  units: Set<string>;
  text: string;
}

function readFacts(source: string): Facts {
  const text = source.normalize("NFC").toLowerCase().replace(/\u0451/gu, "\u0435").replace(/[’ʼ]/gu, "'").replace(ADDRESS, (found) => " ".repeat(found.length))
    .replace(/\bhalf an hour\b|(?<!\p{L})\u043f\u043e\u043b\u0447\u0430\u0441\u0430/gu, "30 minutes").replace(/\btwice\b|(?<!\p{L})\u0434\u0432\u0430\u0436\u0434\u044b/gu, "2 times").replace(/\blast night\b/gu, "yesterday")
    .replace(/\b(?:an|one) hour and a half\b|\bone and a half hours\b|\b1\.5 hours\b|(?<!\p{L})\u043f\u043e\u043b\u0442\u043e\u0440\u0430 \u0447\u0430\u0441\u0430/gu, "90 minutes")
    .replace(/\b(dollars?|euros?|pounds?) and ((?:[\w-]+ ){1,2})cents?\b/gu, "point $2$1")
    .replace(/\b(half|quarter) past (\w+)/gu, (_, part, hour) => `${hour} ${part === "half" ? 30 : 15}`)
    .replace(/(\d) (?=\d{3}(?!\d))/gu, "$1");
  const tokens = [...text.matchAll(/\d+(?:[.,:]\d+)*|[$€£₽₴%]|\p{L}+(?:'\p{L}+)*/gu)].map((match) => ({ word: match[0], start: match.index, end: match.index + match[0].length }));
  const facts: Fact[] = [];
  const units = new Set(tokens.flatMap(({ word }) => unitOf(word) ?? []));
  for (let at = 0; at < tokens.length; at += 1) {
    const { word, start, end } = tokens[at];
    const date = dateOf(word);
    if (date) facts.push({ kind: "date", values: [date], start, end });
    if (!/\d/u.test(word) && numberOf(word) === undefined) continue;
    const values: string[] = [];
    let total = 0;
    let group = -1;
    let decimals: string | null = null;
    const flush = () => {
      if (group >= 0 || total) values.push(`${total + Math.max(group, 0)}${decimals === null ? "" : `.${decimals}`}`);
      [total, group, decimals] = [0, -1, null];
    };
    let last = at;
    for (let next = at; next < tokens.length; next += 1) {
      const token = tokens[next];
      if (next > at && !/^[\s\-\u2010-\u2014]*$/u.test(text.slice(tokens[next - 1].end, token.start))) break;
      const following = numberOf(tokens[next + 1]?.word ?? "");
      if (/^\d/u.test(token.word)) {
        flush();
        const plain = token.word.replace(/,(?=\d{3}(?:\D|$))/gu, "").replace(",", ".");
        values.push(...plain.split(":").map((part) => part.replace(/^0+(?=\d)/u, "")).filter((part, index) => !index || part !== "0"));
      } else if (/^(?:and|\u0438|\u0456)$/u.test(token.word) && group >= 0 && group % 100 === 0 && following !== undefined && following < 100) continue;
      // Russian says "thirty eight and two" for 38.2.
      else if (/^[\u0438\u0456]$/u.test(token.word) && following !== undefined && following < 10) flush();
      else if (/^(?:point|\u0442\u043e\u0447\u043a\u0430)$/u.test(token.word) && group >= 0 && following !== undefined) decimals = "";
      else {
        const value = token.word === "oh" && next > at && following !== undefined ? 0 : numberOf(token.word);
        if (value === undefined) break;
        if (decimals !== null) decimals = /[1-9]0$/u.test(decimals) && value < 10 ? decimals.slice(0, -1) + value : decimals + value;
        else if (value >= 1000) {
          if (values.length && group < 0 && !total) [total] = [Number(values.pop()) * value];
          else total += Math.max(group, 1) * value;
          group = 0;
        } else if (token.word === "hundred") group = Math.max(group, 1) * 100;
        else if (group < 0 || group === 0 && total || group && (group % 100 === 0 && value < 100 || group % 100 >= 20 && group % 10 === 0 && value < 10)) {
          group = Math.max(group, 0) + value;
        } else {
          flush();
          group = value;
        }
      }
      last = next;
    }
    flush();
    const unit = unitOf(tokens[last + 1]?.word ?? "") ?? (at && /[$€£₽₴]/u.test(tokens[at - 1].word) ? unitOf(tokens[at - 1].word) : undefined);
    if (/(?:^|[^\p{L}\p{N}])(?:(?:minus|\u043c\u0438\u043d\u0443\u0441|\u043c\u0456\u043d\u0443\u0441)\s+|[-\u2212])$/u.test(text.slice(Math.max(0, start - 8), start))) values[0] = `-${values[0]}`;
    facts.push({ kind: "number", values, unit, of: unit ?? tokens[last + 1]?.word, start, end: tokens[last].end });
    at = last;
  }
  return { facts, units, text };
}

/** Names the exact fact that changed, appeared or got lost, or null. */
export function changedFact(transcript: string, edited: string): string | null {
  const before = readFacts(transcript);
  const after = readFacts(edited);
  const kept = (fact: Fact, own: string, other: Facts, source: string) => {
    const known = new Set(other.facts.filter(({ kind }) => kind === fact.kind)
      .flatMap(({ values }) => [...values, values.join(""), values.join(".")]));
    // One and zero are often only grammar: "the new one", "from zero".
    for (const light of ["0", "1"]) known.add(light);
    if (/(?<!\p{L})(?:both|couple|pair|\u043e\u0431\u0430|\u043e\u0431\u0435|\u0434\u0432\u043e\u0435|\u043f\u0430\u0440\u0430|\u043f\u0430\u0440\u0443|\u043e\u0431\u0438\u0434\u0432\u0430)(?!\p{L})/u.test(other.text) ||
      own.slice(fact.start, fact.end) === "second") known.add("2");
    return known.has(fact.values.join("")) || known.has(fact.values.join(".")) || fact.values.every((value) => known.has(value)) ||
      // "may" and "march" are also ordinary words.
      /^(?:may|mar)$/u.test(fact.values[0]) && !/[^.!?\s]\s+(?:May|March)\b/u.test(source);
  };
  for (const fact of after.facts) {
    if (!kept(fact, after.text, before, edited)) return fact.kind;
    if (fact.unit && !before.units.has(fact.unit)) return "unit";
  }
  for (const fact of before.facts) {
    const stays = (own: Fact) => kept(own, before.text, after, transcript);
    if (!stays(fact)) {
      if (!before.facts.some((other) => other.kind === fact.kind && stays(other) && corrected(before.text, fact.end, other.start))) return fact.kind;
    } else if (fact.unit && !/^(?:hour|year)$/u.test(fact.unit) && !after.units.has(fact.unit)) return "unit";
  }
  const lacks = (from: Facts, to: Facts) => [...from.units].some((unit) => !to.units.has(unit));
  if (lacks(before, after) && lacks(after, before)) return "unit";
  // "two apples and five pears" is not "five apples and two pears".
  const counts = (facts: Fact[], value: string) => facts.filter((fact) => fact.values.join("") === value).map((fact) => fact.of);
  if (after.facts.some(({ kind, values, of }) => {
    const value = values.join("");
    const own = counts(before.facts, value);
    return kind === "number" && of && own.length > 0 && !own.includes(of) && before.facts.some((other) => other.of === of &&
      other.kind === kind && other.values.join("") !== value && counts(after.facts, other.values.join("")).some((word) => word !== undefined && own.includes(word)));
  })) return "number";
  const letters = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  const sources = [transcript, transcript.replace(/\b(?:slash|dot|at|underscore|dash|hyphen|point)\b|(?<!\p{L})(?:\u0441\u043b\u0435\u0448|\u0441\u043b\u044d\u0448|\u0442\u043e\u0447\u043a\u0430|\u0441\u043e\u0431\u0430\u043a\u0430)(?!\p{L})/giu, "")].map(letters);
  const addresses = (text: string) => (text.match(ADDRESS) ?? []).map((found) => found.replace(/[.]+$/u, ""));
  return addresses(edited).some((found) => !sources.some((source) => source.includes(letters(found)))) ||
    addresses(transcript).some((found) => !edited.toLowerCase().includes(found.toLowerCase())) ? "address" : null;
}
