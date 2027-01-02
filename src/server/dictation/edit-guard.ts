const WORD_PATTERN = /[\p{L}\p{M}\p{N}]+(?:['’ʼ][\p{L}\p{M}\p{N}]+)*/gu;
const CYRILLIC = /\p{Script=Cyrillic}/u;
const LATIN = /\p{Script=Latin}/u;

function words(text: string): string[] {
  return Array.from(text.matchAll(WORD_PATTERN), ([word]) =>
    word.normalize("NFC").toLowerCase().replace(/\u0451/gu, "\u0435").replace(/[’ʼ]/gu, "'"));
}

function changedLanguage(transcript: string, text: string): boolean {
  const before = words(transcript);
  const after = words(text);
  const russianOnly = /[\u044b\u044d\u044a]/u;
  const ukrainianOnly = /[\u0456\u0457\u0454\u0491]/u;
  const [source, result] = [transcript.toLowerCase(), text.toLowerCase()];
  if ([[russianOnly, ukrainianOnly], [ukrainianOnly, russianOnly]].some(([own, other]) =>
    own.test(source) && !other.test(source) && other.test(result))) return true;
  const count = (list: readonly string[], script: RegExp) => list.filter((word) => script.test(word)).length;
  return [CYRILLIC, LATIN].some((script) => count(before, script) > 0 && count(after, script) * 4 < count(before, script)) ||
    count(before, CYRILLIC) === 0 && count(after, CYRILLIC) > 0 ||
    count(before, LATIN) === 0 && count(after, LATIN) * 4 > after.length;
}

const REPLY = /^(?:dear |\u0443\u0432\u0430\u0436\u0430\u0435\u043c|\u0448\u0430\u043d\u043e\u0432\u043d|i(?:'m| am) sorry|sorry, (?:but )?i can|i can(?:'t|not) (?:help|assist)|as an ai|sure[,!]|certainly[,!]|of course[,!]|here(?:'s| is| are) (?:the|a|your|some)|\u043a\u043e\u043d\u0435\u0447\u043d\u043e[,!]|\u0432\u043e\u0442 (?:\u0432\u0430\u0448|\u0442\u0432\u043e\u0439|\u0442\u0435\u043a\u0441\u0442|\u043d\u0435\u0441\u043a\u043e\u043b\u044c\u043a\u043e))/iu;
const ASKING = new Set((
  "who what when where why how which whether if tell ask know show explain wonder " +
  "\u043a\u0442\u043e \u0447\u0442\u043e \u043a\u043e\u0433\u0434\u0430 \u0433\u0434\u0435 \u043f\u043e\u0447\u0435\u043c\u0443 \u043a\u0430\u043a \u0441\u043a\u043e\u043b\u044c\u043a\u043e \u043a\u0430\u043a\u043e\u0439 " +
  "\u0440\u0430\u0441\u0441\u043a\u0430\u0436\u0438 \u0441\u043a\u0430\u0436\u0438 \u0445\u0442\u043e \u0449\u043e \u043a\u043e\u043b\u0438 \u0434\u0435 \u0447\u043e\u043c\u0443 \u0441\u043a\u0456\u043b\u044c\u043a\u0438"
).split(" "));
const FILLERS = new Set((
  "um uh erm er hmm so well and okay ok hey hello hi please \u043d\u0443 \u044d\u044d\u044d \u0430"
).split(" "));
const QUESTION_OPEN = /^(?:who|what|when|where|why|how|which|is|are|was|were|can|could|should|would|do|does|did|will|have|has|\u043a\u0442\u043e|\u0447\u0442\u043e|\u043a\u043e\u0433\u0434\u0430|\u0433\u0434\u0435|\u043f\u043e\u0447\u0435\u043c\u0443|\u043a\u0430\u043a|\u0441\u043a\u043e\u043b\u044c\u043a\u043e|\u0447\u0438|\u0445\u0442\u043e|\u0449\u043e|\u043a\u043e\u043b\u0438|\u0434\u0435|\u0447\u043e\u043c\u0443|\u0441\u043a\u0456\u043b\u044c\u043a\u0438)$/u;

function answered(transcript: string, text: string): boolean {
  const reply = REPLY.exec(text)?.[0].toLowerCase().replace(/[\s,!]+$/u, "");
  if (reply && !transcript.toLowerCase().includes(reply)) return true;
  const opening = words(transcript).find((word) => !FILLERS.has(word)) ?? "";
  const asks = transcript.includes("?") || !/^\W*(?:don'?t|do not)\b/iu.test(transcript) && QUESTION_OPEN.test(opening) ||
    /\b(?:(?:tell|show) me|know|ask) (?:who|what|when|where|why|how|if|whether)\b/iu.test(transcript);
  return asks && !text.includes("?") && !words(text).some((word) => word === "please" || ASKING.has(word));
}

/** Return only explicitly supported broken-output decisions. */
export function findBrokenOutput(transcript: string, text: string): string | null {
  if (changedLanguage(transcript, text)) return "language";
  if (answered(transcript, text)) return "answer";
  return null;
}
