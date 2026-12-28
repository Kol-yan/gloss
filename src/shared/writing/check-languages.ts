// Which languages writing checks cover, and which language a sentence is in.
// `checked-text.ts` puts this together with the other reasons to leave a part
// of a text alone; nothing else asks this module about a sentence.
//
// Cyrillic text is told apart by its letters. Languages that share the Latin
// alphabet are told apart by their most common words. A sentence counts as
// English only when enough of its words are English ones.
// Runtime imports stay relative: the desktop build has no "@/" alias.
import { ENGLISH, englishWeight, looksMisspelled } from "./english-words";
import { remembered } from "./remembered";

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
// Letters of other Cyrillic alphabets that Russian does not have.
const NOT_RUSSIAN = /[\u0400\u0402-\u040f\u0450\u0452-\u045f\u0460-\u04ff]/u;

const words = (list: string): ReadonlySet<string> => new Set(list.split(" "));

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

// Everyday words of other languages, some written in Latin letters by sound. A
// few are one letter away from an English word ("grande", "bonne", "tres"), so a
// phrase of two or three words with one of them must not read as misspelled
// English. English words are not listed here.
const FOREIGN_PHRASE_WORDS = words("casa amigo amiga amigos mucho mucha muchos muchas tres persona personas nuevo nueva nada luego vida mundo trabajo dinero noche noches tarde tardes dia dias blanca blanco perro gato comida libro buena feliz familia semana vamos bien "
  + "bon bonne bonnes grande grandes maison petit petite nuit belle vie jour jours journee soiree femme homme enfants amis chambre ville monde voiture beaucoup "
  + "alles klar gute guter gutes neue neuer neues kleine kleiner kleines grosse haus katze hund wohnung strasse abend nacht zeit arbeit leben freunde schone "
  + "buona bella bello vita giorno notte mondo bom boa noite dobry dobra "
  + "privet spasibo poka kak dela chto horosho khorosho ladno davai dobroe dobryi utro vecher ponyal pozhaluysta zdravstvuyte namaste arigato konnichiwa shukran merhaba");
const PHRASE_MAX_WORDS = 3;

/** A few words that only look like English: a phrase of another language, or
 * a name such as "Visual Studio", where every word has a capital. */
function looseByAccident(tokens: readonly string[], sentence: string): boolean {
  if (tokens.length > PHRASE_MAX_WORDS) return false;
  if (tokens.some((token) => FOREIGN_PHRASE_WORDS.has(token.toLowerCase()))) return true;
  return tokens.length > 1 && /^[\p{L}\p{M}\p{N}'\u2019 -]+\.?$/u.test(sentence) && sentence !== sentence.toUpperCase()
    && tokens.every((token) => /\p{Lu}/u.test(token));
}

/** What a sentence says about its language.
 * - `languages`: codes it reads as, several when it fits them equally well.
 * - `foreign`: enough words, and they are not English ones. Which language it
 *   is stays open, so a neighbor in a known language may name it.
 * - `loose`: English words, but none that joins a sentence ("Build deploy.").
 *   People use such words inside other languages, so neighbors may decide.
 * - Nothing of these: too little to tell. */
export type Reading = { languages: readonly string[]; foreign?: boolean; loose?: boolean };

const UNCLEAR: Reading = { languages: [] };
const FOREIGN: Reading = { languages: [], foreign: true };

// Share of a sentence that has to be English words. Learners misspell many
// words, so it is low; words that other languages have too count for half.
const ENGLISH_SHARE = 0.3;
// A word one slip away from a known one. Alone it is enough: "somthing".
const MISSPELLED_WEIGHT = 0.75;
const FOREIGN_MIN_WORDS = 3;

function readLatin(tokens: readonly string[], sentence: string): Reading {
  let english = 0;
  let share = 0;
  let counted = 0;
  const scores = new Map<string, number>(/[\u00a1\u00bf]/u.test(sentence) ? [["es", 2]] : []);
  let accented = 0;
  // A repeated word says nothing new: "ha ha ha".
  const words = new Set(tokens.map((token) => token === "I" ? token : token.toLowerCase().replace(/\u2019/gu, "'")));
  const names = new Set(tokens.slice(1).filter((token) => /^\p{Lu}/u.test(token)).map((token) => token.toLowerCase()));
  for (const word of words) {
    const weight = word.includes("-") ? Math.max(...word.split("-").map(englishWeight)) as 0 | 0.5 | 1 : englishWeight(word);
    share += weight;
    // An unknown name or acronym inside a sentence is not a foreign word.
    if (weight > 0 || !names.has(word)) counted += 1;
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
  if (best >= 2 && best > english && best >= share * 0.75) {
    return { languages: [...scores].filter(([, score]) => score === best).map(([language]) => language) };
  }
  const enough = () => share >= MISSPELLED_WEIGHT && share >= counted * ENGLISH_SHARE;
  // Only a sentence with few known words is searched for misspelled ones. A
  // number glued to a word makes it an id: "booking-2026-A7".
  if (!enough() && accented === 0 && !/\d[-\p{L}]|[-\p{L}]\d/u.test(sentence)) {
    for (const word of words) if (englishWeight(word) === 0 && looksMisspelled(word)) share += MISSPELLED_WEIGHT;
  }
  if (enough()) return english === 0 && looseByAccident(tokens, sentence) ? UNCLEAR : { languages: ["en"], loose: english === 0 };
  if (accented >= 2 && accented * 3 >= tokens.length) return FOREIGN;
  if (counted >= FOREIGN_MIN_WORDS) return FOREIGN;
  return UNCLEAR;
}

/** Reads one sentence. Links, code and names inside it are taken out before. */
export const readLanguage = remembered((sentence: string): Reading => {
  const letters = sentence.match(LETTER)?.length ?? 0;
  if (letters === 0) return UNCLEAR;
  const known = sentence.match(LATIN_OR_CYRILLIC)?.length ?? 0;
  if (known * 2 < letters) return { languages: ["other"] };
  const tokens = sentence.match(WORD) ?? [];
  const cyrillic = tokens.filter((word) => CYRILLIC.test(word));
  const latin = tokens.filter((word) => !CYRILLIC.test(word) && LATIN.test(word));
  if (cyrillic.length === 0) return readLatin(latin, sentence);
  // Mixed alphabets. A foreign word or a name does not change the language of
  // an English sentence, and English terms do not make Russian text English.
  const latinReading = readLatin(latin, sentence);
  if (latin.length > cyrillic.length && latinReading.languages.length > 0 && !latinReading.loose) return latinReading;
  return { languages: [cyrillic.some((word) => NOT_RUSSIAN.test(word)) ? "other" : "ru"] };
});
