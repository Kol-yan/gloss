// The English words gloss knows without asking anyone: function words, everyday
// words, chat spellings and the frequency list the spelling rules use. Decides
// whether a sentence shows a sign of English. No learner text is stored here.
// Runtime imports stay relative: the desktop build has no "@/" alias.
import { SPELLING_FREQUENCY_DATA } from "./spelling-frequency-words";

const words = (list: string): ReadonlySet<string> => new Set(list.trim().split(/\s+/u));

/** Common words that are hard to mistake for another language. Words shared
 * between languages ("a", "in", "no", "me") are left out on purpose. */
export const ENGLISH = words(`
  the is are am was were be been being of and to for from with at by as it its this that these those it them their there then than
  you your we our us she he him his her my mine not but or if when what which who whom whose how why where would could should can cannot
  have has had having do does did done doing will shall may might must get gets got getting go goes went gone going make makes made
  take takes took give gave say says said tell told see saw know knows knew think thinks thought want wants wanted need needs needed
  like likes liked look looks work works worked use uses used try tried ask asked feel felt keep let put set because about after before
  again always never often every some any many much more most other another also only just very really still already yet too here now
  today tomorrow yesterday please thanks thank sorry hello good better best great nice new old first last next time day week people
  thing things something anything nothing everything someone everyone one two three with without into over under between while during
  yes okay sure maybe well dont doesnt didnt isnt wasnt arent cant wont ive id youre thats its hes shes theyre lets
`);

/** Everyday and chat words the frequency list, built from books, does not hold. */
const EVERYDAY = words(`
  hi hey hiya yep yeah nope nah ok okay thx ty pls plz u ur r tmrw tmr lol omg btw imo idk brb np asap fyi tbh gonna wanna gotta cuz coz
  cool awesome wow oops bye goodbye goodnight congrats congratulations cheers welcome guys guy dude folks mom mum dad grandma grandpa
  mommy daddy kid kids baby buddy bro sis cat dog pet milk bread eggs egg butter cheese apple apples banana bananas tomato tomatoes potato
  potatoes onion onions sugar salt pepper coffee tea juice rice pasta soup pizza lunch dinner breakfast snack supermarket shop shopping
  grocery groceries laundry dentist haircut gym weekend monday tuesday wednesday thursday friday saturday sunday january february march
  april may june july august september october november december email emails phone laptop computer internet website online wifi app apps
  update updates meeting meetings deadline chat text texts photo photos video videos movie movies song songs game games bike bus train
  taxi airport ticket tickets hotel vacation holiday holidays trip rain rainy sunny snow windy cold hot warm tired sleepy hungry thirsty
  sick happy sad angry excited bored boring funny fun lazy busy late early quick quickly slow slowly tonight morning afternoon evening
  regards sincerely dear kind login password click button file files folder screenshot link download upload install code bug bugs fix
  fixed test tests deploy branch commit merge pull push request review release server browser page menu window table deadline homework
  exam exams teacher student students lesson lessons grammar vocabulary english boyfriend girlfriend wife husband birthday party gift
  love hate miss hope wish cook cooked cooking eat ate eaten eating drink drank sleep slept wake woke wash clean cleaned buy bought sell
  sold cheap expensive forgot forget forgotten remember bring brought catch caught teach taught fly flew swim swam sing sang dance
  yours ours theirs myself yourself himself herself itself ourselves themselves nobody somebody anybody everybody anyone anywhere
  somewhere nowhere everywhere whenever wherever whatever though although however therefore
  edit edits edited editing spelling typo typos draft drafts comment comments
  cake cakes cookie cookies kg km euro euros dollar dollars eur usd pcs
  merry christmas easter hahaha haha tasty delicious lovely amazing perfect
  wat goed teh becouse becuse becaus wich thier recieve alot dosent wasent havent hasnt couldnt wouldnt shouldnt werent
`);

/** English words that are also ordinary words of other languages written in the
 * Latin alphabet. One of them alone says little about a sentence. */
const SHARED = words(`
  a i me no in an so on as do come die was war will all of had we men hat per son is he to or for man by my be her at am are it us not
  ten most list more also brat sale note case place table service menu data hotel radio video taxi problem plan start test pasta
  pizza the ha la de te mi si se do pan red sin real normal final animal general social capital central total local ideal vital club
  super bus film sport park bank bar pub ja nu to pa ta tu ya da on ona ale jest via ultra bank student album format minute moment
  route page pages train important art long grand son sons main point points tout sur pour mine jeans chat but
  sang dance fin mit wer rat rot gift not fast war bald tag wand hell arm den man must kan har var vara bra
  kg km euro euros eur usd pcs
  wat tak jak kind pan pani most pod bez ale lot dam den nad kolo problem makan air
`);

const KNOWN = new Set<string>([...ENGLISH, ...EVERYDAY]);
for (const line of SPELLING_FREQUENCY_DATA.split("\n")) {
  for (const word of line.slice(2).split(" ")) if (word) KNOWN.add(word);
}

const CONTRACTION = /^i'(?:m|d|ll|ve)$|n't$|'(?:s|re|ve|ll|d)$/u;

function isKnown(word: string): boolean {
  if (KNOWN.has(word)) return true;
  if (word.length < 4) return false;
  // Plain endings. The spelling does not have to be right: "stoped" and
  // "studys" are signs of English too.
  for (const [ending, instead] of ENDINGS) {
    if (!word.endsWith(ending)) continue;
    const stem = word.slice(0, -ending.length);
    if (stem.length < 3) continue;
    if (KNOWN.has(stem + instead) || KNOWN.has(`${stem}e`)) return true;
    if (stem[stem.length - 1] === stem[stem.length - 2] && KNOWN.has(stem.slice(0, -1))) return true;
  }
  return false;
}

const ENDINGS: ReadonlyArray<readonly [string, string]> = [
  ["ies", "y"], ["ied", "y"], ["ily", "y"], ["iest", "y"], ["ier", "y"], ["'s", ""], ["ing", ""], ["ed", ""], ["es", ""], ["s", ""], ["ly", ""],
  ["er", ""], ["est", ""], ["ness", ""], ["ment", ""], ["able", ""], ["ful", ""], ["less", ""],
];

/** How strongly one word speaks for English: 1, a half for a word other
 * languages have too, 0 for an unknown one. `word` is lower case, apart from "I". */
export function englishWeight(word: string): 0 | 0.5 | 1 {
  if (word === "I" || CONTRACTION.test(word)) return 1;
  if (SHARED.has(word)) return 0.5;
  return isKnown(word) ? 1 : 0;
}

const LETTERS = "abcdefghijklmnopqrstuvwxyz";
const MISSPELLED_MIN_LENGTH = 5;

/** One slip away from a known word: a letter too many, missing, wrong or
 * swapped. Weak evidence, because foreign words come close by accident. */
export function looksMisspelled(word: string): boolean {
  return nearKnown(word) || /(?:s|ed|ing)$/u.test(word) && nearKnown(word.replace(/(?:s|ed|ing)$/u, ""));
}

function nearKnown(word: string): boolean {
  if (word.length < MISSPELLED_MIN_LENGTH || word.length > 14 || !/^[a-z]+$/u.test(word)) return false;
  for (let at = 0; at <= word.length; at += 1) {
    const before = word.slice(0, at);
    const after = word.slice(at);
    if (after && KNOWN.has(before + after.slice(1))) return true;
    if (after.length > 1 && KNOWN.has(before + after[1] + after[0] + after.slice(2))) return true;
    for (const letter of LETTERS) if (KNOWN.has(before + letter + after) || (after && KNOWN.has(before + letter + after.slice(1)))) return true;
  }
  return false;
}

/** Words that hold English sentences together and that no programming language
 * uses as a keyword or a usual name. */
const SENTENCE_WORDS = words(`
  the a an you your we our us she he him his her my mine they their them this that these those it its is are was were am be been being of to
  have has had does did will would could should can cannot may might must because about after before please thanks how why when where what
  which who there here just very really also some any many much i i'm i'll i've don't doesn't didn't can't won't isn't it's that's let's
  at by me into but
`);

export const isSentenceWord = (word: string): boolean => SENTENCE_WORDS.has(word.toLowerCase().replace(/\u2019/gu, "'"));
