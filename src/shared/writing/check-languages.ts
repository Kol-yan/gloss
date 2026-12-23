// Which languages writing checks cover, and which language a sentence is in.
// The web editor, the extension, the Mac webview and the server all use this
// one module, so a client and the server never disagree about a sentence.
//
// The decision is made per sentence, on the device, before any request.
// Cyrillic text is told apart by its letters. Languages that share the Latin
// alphabet are told apart by their most common words; a sentence without such
// words takes the language of the sentences around it.
// Runtime imports stay relative: the desktop build has no "@/" alias.
import { splitSentences, type Sentence } from "./text";

/** English is always checked; it is the language gloss teaches. */
export const BASE_CHECK_LANGUAGE = "en";

/** The languages a person can choose, in the order lists show them. */
export const CHECK_LANGUAGES = [
  { code: "en", label: "English" },
  { code: "fr", label: "French" },
  { code: "de", label: "German" },
  { code: "it", label: "Italian" },
  { code: "pt", label: "Portuguese" },
  { code: "ru", label: "Russian" },
  { code: "es", label: "Spanish" },
] as const;

export type CheckLanguage = (typeof CHECK_LANGUAGES)[number]["code"];

export const DEFAULT_CHECK_LANGUAGES: readonly CheckLanguage[] = [BASE_CHECK_LANGUAGE];

/** Known codes only, without repeats, English first, then in list order. */
export function normalizeCheckLanguages(codes: readonly unknown[]): CheckLanguage[] {
  return CHECK_LANGUAGES.map(({ code }) => code).filter((code) => code === BASE_CHECK_LANGUAGE || codes.includes(code));
}

export function checkLanguageLabel(code: string): string {
  return CHECK_LANGUAGES.find((language) => language.code === code)?.label ?? code;
}

// The settings revision every client already receives carries the added
// languages after "+": "<revision>+es+ru". A client therefore learns the
// languages together with the signal to drop answers made under older settings.
export function withCheckLanguages(revision: string, languages: readonly CheckLanguage[]): string {
  return [revision, ...languages.filter((code) => code !== BASE_CHECK_LANGUAGE)].join("+");
}

export function checkLanguagesFromRevision(revision: string | null | undefined): CheckLanguage[] {
  return normalizeCheckLanguages(revision?.split("+").slice(1) ?? []);
}

const LETTER = /\p{L}/gu;
const LATIN_OR_CYRILLIC = /[\p{Script=Latin}\p{Script=Cyrillic}]/gu;
const CYRILLIC = /\p{Script=Cyrillic}/u;
const LATIN = /\p{Script=Latin}/u;
const WORD = /[\p{L}\p{M}]+(?:['\u2019-][\p{L}\p{M}]+)*/gu;
// Letters Ukrainian has and Russian does not.
const UKRAINIAN = /[\u0456\u0457\u0454\u0491]/iu;

const words = (list: string): ReadonlySet<string> => new Set(list.split(" "));

// Common words that are hard to mistake for another language. Words shared
// between languages ("a", "in", "no", "me") are left out on purpose.
const ENGLISH = words(
  "the is are am was were be been being of and to for from with at by as it its this that these those they them their there then than "
  + "you your we our us she he him his her my mine not but or if when what which who whom whose how why where would could should can cannot "
  + "have has had having do does did done doing will shall may might must get gets got getting go goes went gone going make makes made "
  + "take takes took give gave say says said tell told see saw know knows knew think thinks thought want wants wanted need needs needed "
  + "like likes liked look looks work works worked use uses used try tried ask asked feel felt keep let put set because about after before "
  + "again always never often every some any many much more most other another also only just very really still already yet too here now "
  + "today tomorrow yesterday please thanks thank sorry hello good better best great nice new old first last next time day week people "
  + "thing things something anything nothing everything someone everyone one two three with without into over under between while during "
  + "yes okay sure maybe well dont doesnt didnt isnt wasnt arent cant wont ive id youre thats its hes shes theyre lets",
);

// English words that other lists hold too. Seen alone they say little, so they
// count for half: "give me a break" must not read as Spanish.
const SHARED = words("a i me no in an so on as do come die was war will all of had we men hat per son is he to or for man");

const OTHERS: Readonly<Record<string, ReadonlySet<string>>> = {
  es: words("el la los las un una unos unas de del y que en es son est\u00e1 est\u00e1n estoy ser estar por para con sin pero como m\u00e1s muy no me te se lo le les mi mis tu tus su sus nos yo \u00e9l ella nosotros ellos este esta esto ese esa eso hay fue era tengo tiene tienen quiero quiere puedo puede hacer hace cuando donde d\u00f3nde qu\u00e9 qui\u00e9n c\u00f3mo porque tambi\u00e9n ya aqu\u00ed ahora hoy ayer ma\u00f1ana siempre nunca gracias hola gusta bueno buenos todo todos voy vamos a si s\u00ed"),
  pt: words("o os a as um uma uns umas de do da dos das e que em no na nos nas \u00e9 s\u00e3o est\u00e1 est\u00e3o estou ser estar por para com sem mas como mais muito n\u00e3o me te se lhe meu minha seu sua n\u00f3s eu ele ela eles voc\u00ea voc\u00eas este esta isto esse essa isso h\u00e1 foi era tenho tem t\u00eam quero quer posso pode fazer faz quando onde quem porque tamb\u00e9m j\u00e1 aqui agora hoje ontem amanh\u00e3 sempre nunca obrigado obrigada ol\u00e1 gosto bom tudo todos vou vamos sim ao \u00e0"),
  fr: words("le la les un une des du de et que qui en est sont suis es \u00eatre avoir ai as a ont avec sans mais comme plus tr\u00e8s ne pas me te se lui leur mon ma mes ton ta tes son sa ses nous je j'ai tu il elle ils elles vous on ce cet cette ces \u00e7a c'est il y dans pour par sur sous quand o\u00f9 quoi comment parce aussi d\u00e9j\u00e0 ici maintenant aujourd'hui hier demain toujours jamais merci bonjour bon tout tous veux veut peux peut faire fait vais allons oui non au aux"),
  it: words("il lo la i gli le un uno una di del della dei delle e \u00e8 che in sono sei essere avere ho hai ha hanno con senza ma come pi\u00f9 molto non mi ti si ci vi mio mia tuo tua suo sua io lui lei noi loro questo questa quello quella per da al alla nel nella quando dove cosa chi perch\u00e9 anche gi\u00e0 qui ora oggi ieri domani sempre mai grazie ciao mi piace buono buon tutto tutti voglio vuole posso pu\u00f2 fare fa vado andiamo s\u00ec a"),
  de: words("der die das den dem des ein eine einen einem einer und ist sind bin bist war waren sein haben habe hat hatte mit ohne aber wie mehr sehr nicht kein keine mich mir dich dir sich uns mein meine dein deine ihr ihre ich du er sie es wir dieser diese dieses f\u00fcr von vom zu zum zur auf aus bei nach \u00fcber unter in im an am wenn wann wo was wer warum weil auch schon hier jetzt heute gestern morgen immer nie danke hallo gut alles alle will kann muss machen macht gehe gehen ja nein noch nur oder als dass so"),
  nl: words("de het een en is zijn ben bent was waren van dat die niet geen met zonder maar zoals meer zeer ik jij je hij zij ze wij we jullie mijn jouw deze dit voor naar op uit bij onder als wanneer waar wat wie waarom omdat ook al hier nu vandaag gisteren morgen altijd nooit bedankt hallo goed alles heb heeft hebben kan moet wil gaan ga ja nee nog of om te er"),
  pl: words("i w na z do to jest s\u0105 nie si\u0119 \u017ce jak ale czy co kto gdzie kiedy dlaczego bo te\u017c ju\u017c tu teraz dzi\u015b wczoraj jutro zawsze nigdy dzi\u0119kuj\u0119 cze\u015b\u0107 dobrze wszystko mam masz ma mo\u017ce mog\u0119 chc\u0119 jestem by\u0142 by\u0142a dla od po przez ja ty on ona my wy oni m\u00f3j moja tw\u00f3j ten ta bardzo tylko lub o"),
  sv: words("och att det som en ett \u00e4r var inte p\u00e5 av f\u00f6r med till den de jag du han hon vi ni min din sin har hade kan ska vill om men s\u00e5 n\u00e4r var vad vem varf\u00f6r ocks\u00e5 redan h\u00e4r nu idag ig\u00e5r imorgon alltid aldrig tack hej bra allt mycket bara eller fr\u00e5n"),
  tr: words("ve bir bu \u015fu o i\u00e7in ile de da ne kim nerede nas\u0131l neden \u00e7\u00fcnk\u00fc ama \u00e7ok daha de\u011fil var yok ben sen biz siz onlar benim senin gibi kadar sonra \u00f6nce \u015fimdi bug\u00fcn d\u00fcn yar\u0131n her hi\u00e7 te\u015fekk\u00fcrler merhaba iyi g\u00fczel m\u0131 mi evet hay\u0131r"),
};

// Greetings and other words that settle a short sentence on their own.
const STRONG: Readonly<Record<string, ReadonlySet<string>>> = {
  es: words("hola gracias buenos buenas"),
  pt: words("obrigado obrigada tudo"),
  fr: words("merci bonjour bonsoir salut o\u00f9"),
  it: words("grazie ciao bene buongiorno"),
  de: words("danke guten bitte vielen"),
};

// The languages a sentence reads as. More than one when it fits several
// equally well; none when it says nothing by itself. "other" is any language
// that cannot be chosen.
type Reading = { languages: readonly string[]; weight: number };

const UNCLEAR: Reading = { languages: [], weight: 0 };

function readLatin(tokens: readonly string[], sentence: string): Reading {
  let english = 0;
  const scores = new Map<string, number>(/[\u00a1\u00bf]/u.test(sentence) ? [["es", 2]] : []);
  let accented = 0;
  // A repeated word says nothing new: "ha ha ha".
  const words = new Set(tokens.map((token) => token === "I" ? token : token.toLowerCase().replace(/\u2019/gu, "'")));
  for (const word of words) {
    if (word === "I" || ENGLISH.has(word) || /^i'(?:m|d|ll|ve)$|n't$|'(?:s|re|ve|ll)$/u.test(word)) english += 1;
    for (const [language, common] of Object.entries(OTHERS)) {
      if (common.has(word)) scores.set(language, (scores.get(language) ?? 0) + (SHARED.has(word) || ENGLISH.has(word) ? 0.5 : 1));
    }
    for (const [language, strong] of Object.entries(STRONG)) {
      if (strong.has(word)) scores.set(language, (scores.get(language) ?? 0) + 2);
    }
    // Elided articles: l'homme, d'accord, qu'il, dell'arte.
    if (/^(?:l|d|j|n|s|c|m|t|qu)'\p{L}{2}/u.test(word) && !/n't$/u.test(word)) scores.set("fr", (scores.get("fr") ?? 0) + 1);
    if (/^(?:l|un|dell|all|nell|dall|sull|quell)'\p{L}{2}/u.test(word)) scores.set("it", (scores.get("it") ?? 0) + 1);
    if (/[^\u0000-\u007f\u2019]/u.test(word)) {
      accented += 1;
      const hint = /\u00f1/u.test(word) ? "es" : /\u00df/u.test(word) ? "de" : /[\u00e3\u00f5]/u.test(word) ? "pt" : null;
      if (hint) scores.set(hint, (scores.get(hint) ?? 0) + 1);
    }
  }
  const best = Math.max(0, ...scores.values());
  if (best >= 2 && best > english) {
    return { languages: [...scores].filter(([, score]) => score === best).map(([language]) => language), weight: tokens.length };
  }
  if (english > 0 && english >= best) return { languages: ["en"], weight: tokens.length };
  // Many accented words and nothing familiar: a language that cannot be chosen.
  if (accented >= 2 && accented * 3 >= tokens.length) return { languages: ["other"], weight: tokens.length };
  return UNCLEAR;
}

function read(sentence: string): Reading {
  const letters = sentence.match(LETTER)?.length ?? 0;
  if (letters === 0) return UNCLEAR;
  const known = sentence.match(LATIN_OR_CYRILLIC)?.length ?? 0;
  if (known * 2 < letters) return { languages: ["other"], weight: letters / 2 };
  const tokens = sentence.match(WORD) ?? [];
  const cyrillic = tokens.filter((word) => CYRILLIC.test(word));
  const latin = tokens.filter((word) => !CYRILLIC.test(word) && LATIN.test(word));
  if (cyrillic.length === 0) return readLatin(latin, sentence);
  // Mixed alphabets. A foreign word or a name does not change the language of
  // an English sentence, and English terms do not make Russian text English.
  const latinReading = readLatin(latin, sentence);
  const readsAsLatin = latin.length > cyrillic.length
    && (latinReading.languages.length > 0 || (!CYRILLIC.test(tokens[0] ?? "") && cyrillic.length * 3 < tokens.length));
  if (readsAsLatin) return latinReading.languages.length > 0 ? latinReading : { languages: ["en"], weight: latin.length };
  return { languages: [cyrillic.some((word) => UKRAINIAN.test(word)) ? "other" : "ru"], weight: tokens.length };
}

// How far an unclear sentence looks for a neighbor with a clear language.
const NEIGHBOR_DISTANCE = 2;

// The languages each sentence of one text reads as, in order. A sentence that
// is clear by itself gets the same answer in any surroundings, so the server can
// repeat the decision for a single batch. An unclear one follows its neighbors,
// then the rest of the text, then English.
function sentenceLanguages(sentences: readonly string[]): (readonly string[])[] {
  const readings = sentences.map(read);
  const totals = new Map<string, number>();
  for (const { languages: found, weight } of readings) {
    for (const language of found) totals.set(language, (totals.get(language) ?? 0) + weight / found.length);
  }
  const main = [...totals].sort((a, b) => b[1] - a[1])[0]?.[0] ?? BASE_CHECK_LANGUAGE;
  const near = (index: number, step: number): readonly string[] | null => {
    for (let distance = 1; distance <= NEIGHBOR_DISTANCE; distance += 1) {
      const found = readings[index + step * distance]?.languages;
      if (found?.length) return found;
    }
    return null;
  };
  return readings.map(({ languages: own }, index) => {
    if (own.length > 0) return own;
    const before = near(index, -1);
    const after = near(index, 1);
    const agreed = before && after ? before.filter((language) => after.includes(language)) : before ?? after ?? [];
    return agreed.length > 0 ? agreed : [main];
  });
}

/** For each sentence of one text, in order: is it in one of the chosen languages? */
export function sentencesInLanguages(sentences: readonly string[], languages: readonly string[]): boolean[] {
  return sentenceLanguages(sentences).map((found) => found.some((language) => languages.includes(language)));
}

/**
 * The languages of `text` that stay unchecked because nobody chose them, in
 * order of appearance: codes, "other" for a language that cannot be chosen, and
 * null for a sentence that fits several.
 */
export function leftOutLanguages(text: string, languages: readonly string[]): Array<string | null> {
  const out = new Set<string | null>();
  for (const found of sentenceLanguages(splitSentences(text).map((sentence) => sentence.text))) {
    if (found.some((language) => languages.includes(language))) continue;
    const choices = found.filter((language) => CHECK_LANGUAGES.some(({ code }) => code === language));
    out.add(choices.length === 1 ? choices[0] : choices.length === 0 ? "other" : null);
  }
  return Array.from(out);
}

/** The sentences of `text` in one of the chosen languages, by start offset. */
export function checkedSentenceStarts(positions: readonly Sentence[], languages: readonly string[]): Set<number> {
  const inside = sentencesInLanguages(positions.map(({ text }) => text), languages);
  return new Set(positions.filter((_, index) => inside[index]).map(({ start }) => start));
}

/** Whether the rule checker, which only knows English, may speak about `start`. */
export function englishOffsets(text: string): (start: number) => boolean {
  const positions = splitSentences(text);
  const starts = checkedSentenceStarts(positions, DEFAULT_CHECK_LANGUAGES);
  if (starts.size === positions.length) return () => true;
  return (offset) => {
    const sentence = positions.filter(({ start }) => start <= offset).pop();
    return !sentence || starts.has(sentence.start);
  };
}
