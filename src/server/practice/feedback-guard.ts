import { containsPhraseForm, normalizeForMatch } from "./text";

// Code-side rules for the lines a model writes about a learner's answer. The
// learner is practicing one expression, so no line may tell them to use another
// word in its place, and no line may say the opposite of the verdict.

// How many words may stand between a verb and its particle ("turned it off").
const MAX_SPLIT = 4;

// True when the text has the expression, also inflected or split by an object.
export function usesExpression(text: string, target: string): boolean {
  if (containsPhraseForm(text, target)) return true;
  const parts = normalizeForMatch(target).split(" ");
  if (parts.length !== 2) return false;
  const words = normalizeForMatch(text).split(" ");
  return words.some((word, index) => containsPhraseForm(word, parts[0]) &&
    words.slice(index + 1, index + 2 + MAX_SPLIT).includes(parts[1]));
}

const SWAP = /\b(?:replac|swap|substitut|chang|exchang)\w*\b(.+?)\b(?:with|for|by|to|into)\b(.+)/i;
const SWAP_FROM = /\b(?:instead of|rather than)\b((?:\W+[\w'\u2019]+){1,5})/i;
const REMOVE = /\b(?:remove|delete|drop|avoid|omit|leave out|take out|(?:do not|don['\u2019]t) use)\b(.+)/i;
const OFFERS_OTHER_WORD = /\binstead\b(?! of)|\b(?:is|would be|fits|sounds|works) (?:a )?(?:better|more natural|the right word)\b/i;
const QUOTED_OFFER = /\b(?:use|try|choose|say|write|pick)\s+(?:the (?:word|verb|phrase|expression)\s+)?["\u201C\u2018']([^"\u201D\u2019']+)["\u201D\u2019']/i;

// `misused` is set when the expression never has the meaning the learner gave
// it. A quoted word is then an offer to say the sentence without it.
export function swapsExpression(line: string, target: string, misused = false): boolean {
  const has = (text: string) => usesExpression(text, target);
  const swap = SWAP.exec(line);
  if (swap && has(swap[1]) && !has(swap[2])) return true;
  const from = SWAP_FROM.exec(line);
  if (from && has(from[1]) && !has(line.replace(from[0], " "))) return true;
  const removed = REMOVE.exec(line);
  if (removed && has(removed[1].split(/\b(?:and|then|from|in|before|after|so)\b|[,;]/i)[0])) return true;
  if (OFFERS_OTHER_WORD.test(line) && !has(line)) return true;
  const offer = QUOTED_OFFER.exec(line);
  return misused && Boolean(offer && !has(offer[1]));
}

const NEGATION = /\b(?:not|never|no|but|however|cannot|without)\b|n['\u2019]t\b/i;
const PRAISE = /\b(?:right|correct) (?:meaning|use|way)\b|\b(?:is|sounds|looks) (?:right|correct|good|fine|natural|perfect|clear)\b|\bcorrectly\b|\bwell done\b|\b(?:good|great|nice|perfect|excellent)\b|\bfits (?:well|the meaning)\b|^(?:yes|right|correct)\b/i;
const CRITICISM = /\b(?:not quite|incorrect|wrong|mistake|should (?:be|use|say)|needs? to|has to|must)\b|\b(?:is|are|does|do) ?(?:not|n['\u2019]t) (?:quite |really )?(?:right|correct|natural|fit|match|mean|work|use)\b/i;

// Said about a wrong answer, these are false whatever follows after a "but".
const CALLS_IT_RIGHT = /\b(?:sentence|answer|definition|explanation) (?:is|was|looks|sounds) (?:right|correct|good|fine|perfect)\b|\byou (?:have )?correctly\b/i;

export function contradictsVerdict(line: string, verdict: "pass" | "almost" | "fail"): boolean {
  if (verdict === "pass") return CRITICISM.test(line);
  if (verdict === "fail" && CALLS_IT_RIGHT.test(line)) return true;
  return PRAISE.test(line) && !NEGATION.test(line);
}
