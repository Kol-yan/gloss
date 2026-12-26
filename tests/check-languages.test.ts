import { describe, expect, it } from "vitest";
import {
  checkLanguagesFromRevision, normalizeCheckLanguages, withCheckLanguages,
} from "@/shared/writing/check-languages";
import { checkedText, leftOutLanguages, mayChange } from "@/shared/writing/checked-text";

// Russian test sentences, written with escapes so the file stays ASCII.
const RU_HELLO = "\u041f\u0440\u0438\u0432\u0435\u0442, \u043a\u0430\u043a \u0434\u0435\u043b\u0430?";
const RU_CHECK = "\u041f\u0440\u043e\u0432\u0435\u0440\u044c, \u043f\u043e\u0436\u0430\u043b\u0443\u0439\u0441\u0442\u0430, pull request \u0432 main.";
const RU_COMMAND = "\u0417\u0430\u043f\u0443\u0441\u0442\u0438 npm run build watch.";
const IVAN = "\u0418\u0432\u0430\u043d";
const BORSCH = "\u0431\u043e\u0440\u0449";

function inLanguages(sentences: string[], languages: string[]): boolean[] {
  const text = sentences.join(" ");
  const { starts } = checkedText(text, languages);
  let start = 0;
  return sentences.map((sentence) => {
    const checked = starts.has(start);
    start += sentence.length + 1;
    return checked;
  });
}
const english = (...sentences: string[]) => inLanguages(sentences, ["en"]);
const alone = (sentence: string, languages = ["en"]) => inLanguages([sentence], languages)[0];

describe("which sentences writing checks cover", () => {
  it.each([
    "She go home yesterday.", "Give me a break.", "No, not me.", "i dont like it", "Send report tomorrow.", "Ok", "Looks good!",
    "I was in Paris so I had a son.", "Meeting notes attached", "We ate a croissant at the caf\u00e9.", "Can you review PR 42?",
    "He love La Vida Loca.", "Die Hard is on TV", "I didn\u2019t know that.", "The war was so hot", "Ciao, see you tomorrow!",
  ])("reads %j as English", (sentence) => expect(alone(sentence)).toBe(true));

  it.each([
    ["ru", RU_HELLO], ["ru", RU_CHECK], ["ru", RU_COMMAND],
    ["es", "Ma\u00f1ana voy a la playa con mis amigos."], ["es", "No me gusta."], ["es", "El informe est\u00e1 en la mesa."],
    ["de", "Ich habe das nicht gewusst."], ["de", "Der Hund schl\u00e4ft im Garten."], ["fr", "Je ne sais pas o\u00f9 il est."],
    ["fr", "J'ai mang\u00e9 dans le jardin."], ["it", "Non so perch\u00e9 sei qui."], ["es", "\u00bfPuedes mandarme el link?"], ["fr", "Merci beaucoup"], ["de", "Guten Morgen zusammen"],
    ["it", "Va bene, a domani"], ["pt", "Tudo bem?"], ["pt", "Eu n\u00e3o sei onde voc\u00ea est\u00e1."],
  ])("checks %s only when it is chosen: %j", (code, sentence) => {
    expect(alone(sentence)).toBe(false);
    expect(alone(sentence, ["en", code])).toBe(true);
  });

  it.each([
    "\u4eca\u65e5\u306f\u3044\u3044\u5929\u6c17\u3067\u3059\u306d\u3002",
    "\u03a4\u03b9 \u03ba\u03ac\u03bd\u03b5\u03b9\u03c2 \u03c3\u03ae\u03bc\u03b5\u03c1\u03b1;",
    "Nie wiem, gdzie jest m\u00f3j telefon.",
    "Ik weet niet waar het is.",
    "\u0414\u044f\u043a\u0443\u044e, \u0446\u0435 \u0432\u0456\u0440\u043d\u043e.",
  ])("never checks a language that cannot be chosen: %j", (sentence) => {
    expect(alone(sentence, ["en", "es", "de", "fr", "it", "pt", "ru"])).toBe(false);
  });

  it("keeps an English sentence with a Russian word or name", () => {
    expect(alone(`My friend ${IVAN} like this movie.`)).toBe(true);
    expect(alone(`Call ${IVAN} tomorrow morning.`)).toBe(true);
    expect(alone(`We cooked ${BORSCH} together yesterday.`)).toBe(true);
  });

  it("gives a short or unclear piece the language of the text around it", () => {
    expect(english("Build deploy.", RU_HELLO, RU_CHECK)).toEqual([false, false, false]);
    expect(english("She go home yesterday.", "Total chaos.", "He like it.")).toEqual([true, true, true]);
    expect(english("Hasta luego, Marta.", "Ma\u00f1ana voy a la playa con mis amigos.")).toEqual([false, false]);
  });

  it("keeps a clear English sentence inside a Russian text", () => {
    expect(english(RU_HELLO, "I will send the report tomorrow.", RU_CHECK)).toEqual([false, true, false]);
  });

  it("answers the same for a clear sentence alone and in any text", () => {
    for (const sentence of [RU_HELLO, "She go home yesterday.", "Ich habe das nicht gewusst."]) {
      const own = alone(sentence);
      expect(english(RU_CHECK, sentence, RU_CHECK)[1]).toBe(own);
      expect(english("I like it.", sentence, "We are here.")[1]).toBe(own);
    }
  });

  it("lets the English rule checker speak only about English sentences", () => {
    const text = `She go home. ${RU_HELLO} He like it.`;
    const checked = checkedText(text);
    const allowed = (start: number) => mayChange(text, checked, { start, end: start + 1, replacement: "x" });
    expect(allowed(4)).toBe(true);
    expect(allowed(text.indexOf(RU_HELLO) + 3)).toBe(false);
    expect(allowed(text.indexOf("He like"))).toBe(true);
  });
});

describe("the chosen languages", () => {
  it("names the languages of a text that nobody chose", () => {
    const RUSSIAN = "\u041f\u0440\u0438\u0432\u0435\u0442, \u043a\u0430\u043a \u0434\u0435\u043b\u0430?";
    expect(leftOutLanguages("", ["en"])).toEqual([]);
    expect(leftOutLanguages("I will send it tomorrow.", ["en"])).toEqual([]);
    expect(leftOutLanguages(RUSSIAN, ["en"])).toEqual(["ru"]);
    expect(leftOutLanguages(RUSSIAN, ["en", "ru"])).toEqual([]);
    expect(leftOutLanguages(`I will send it tomorrow. ${RUSSIAN} Danke, das ist gut.`, ["en"])).toEqual(["ru", "de"]);
    // Dutch cannot be chosen.
    expect(leftOutLanguages("Ik heb het niet maar jij hebt dat wel.", ["en"])).toEqual(["other"]);
  });

  it("always holds English and drops unknown codes and repeats", () => {
    expect(normalizeCheckLanguages([])).toEqual(["en"]);
    expect(normalizeCheckLanguages(["es", "xx", 4, "es", "de"])).toEqual(["en", "de", "es"]);
  });

  it("travels inside the settings revision", () => {
    expect(withCheckLanguages("abc", ["en"])).toBe("abc");
    expect(checkLanguagesFromRevision(withCheckLanguages("abc", ["en", "ru", "es"]))).toEqual(["en", "ru", "es"]);
    expect(checkLanguagesFromRevision("abc")).toEqual(["en"]);
    expect(checkLanguagesFromRevision(null)).toEqual(["en"]);
    const every = normalizeCheckLanguages(["es", "de", "fr", "it", "pt", "ru"]);
    expect(withCheckLanguages("0".repeat(24), every).length).toBeLessThanOrEqual(64);
  });
});
