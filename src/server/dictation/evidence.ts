// Language gate for dictated evidence. The speech provider returns a
// transcript and no reliable language field, so a conservative English check
// runs on the text. A false negative only loses evidence; a false positive
// would credit another language. Short or ambiguous speech fails closed.
// This is a heuristic, not a full language detector.

const LATIN_LETTER = /\p{Script=Latin}/u;
const LETTER = /\p{L}/u;
const WORD = /[\p{Script=Latin}\p{M}]+(?:['’][\p{Script=Latin}\p{M}]+)*/gu;
const LATIN = /[A-Za-z]/;

// Unmistakable English anchors. Tokens that are ordinary words in languages
// this audience may dictate are deliberately absent: "to" (Polish), "can"
// (Turkish), "are" (Romanian), "was"/"die"/"man"/"will" (German).
const STRONG_ANCHORS = new Set([
  "the", "you", "with", "that", "this", "these", "those", "your", "our",
  "their", "there", "here", "what", "when", "where", "who", "why", "how",
  "have", "has", "had", "been", "from", "but", "and", "of", "we", "they",
  "i", "it", "is", "were", "not", "does", "did", "my", "his", "her",
  "don't", "doesn't", "didn't", "can't", "won't", "isn't", "aren't",
  "wasn't", "weren't", "i'm", "i've", "i'll", "i'd", "you're", "it's",
  "that's", "there's", "we're", "they're", "let's", "couldn't", "wouldn't",
  "shouldn't",
]);

// A wider set of everyday English words. It is used only as a ratio together
// with strong anchors, so one shared word cannot carry a foreign sentence.
const COMMON_ENGLISH = new Set([
  ...STRONG_ANCHORS,
  "a", "an", "i", "me", "he", "she", "for", "to", "as", "at", "by", "on",
  "or", "so", "if", "no", "yes", "okay", "please", "thank", "thanks", "hello",
  "good", "morning", "afternoon", "evening", "meeting", "need", "needs",
  "want", "move", "moved", "moving", "friday", "monday", "tuesday",
  "wednesday", "thursday", "saturday", "sunday", "today", "tomorrow",
  "time", "day", "week", "work", "plan", "great", "idea", "really", "just",
  "would", "could", "should", "will", "can", "get", "got", "make", "made",
  "go", "going", "went", "come", "came", "see", "know", "think", "like",
  "about", "after", "before", "now", "then", "because", "really", "very",
]);

export function isEnglishSpeech(text: string): boolean {
  if (!text.trim()) return false;
  // Any non-Latin letter means the transcript is not English, even when it
  // also contains English words.
  for (const character of text) {
    if (LETTER.test(character) && !LATIN_LETTER.test(character)) return false;
  }
  const tokens = Array.from(text.matchAll(WORD), (match) => match[0].normalize("NFC").toLowerCase().replace(/’/gu, "'"));
  if (tokens.length < 2) return false;
  if (tokens.some((token) => !LATIN.test(token))) return false;

  const anchors = tokens.filter((token) => STRONG_ANCHORS.has(token)).length;
  const common = tokens.filter((token) => COMMON_ENGLISH.has(token)).length;
  // A very short utterance must consist only of everyday English words; one
  // recognizable word does not make "we ist das" English.
  if (tokens.length <= 3) {
    // "i" is also a conjunction in other Latin-script languages. It helps
    // identify a longer English sentence, but cannot establish a short one.
    return tokens.some((token) => token !== "i" && STRONG_ANCHORS.has(token)) && common === tokens.length;
  }
  // A longer sentence needs repeated English evidence, not a single shared
  // word or a lucky spelling.
  return anchors >= 2 && common / tokens.length >= 0.4;
}

// Speech document identities share one namespace and never collide with a
// writing document id (a client UUID). A replayed upload keeps its identity;
// a different recording of the same words gets a different one.
export function speechDocumentId(identity: string): string {
  return `speech:${identity}`;
}
