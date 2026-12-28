// What a surface says about a text nobody checked, instead of "All good".
// Runtime imports stay relative: the desktop build has no "@/" alias.
import { checkLanguageLabel } from "./check-languages";
import { checkedText, leftOutLanguages } from "./checked-text";

/** Too short to tell, code, a name: neither this device nor AI looked at it. */
export const NOTHING_TO_CHECK_NOTE = "No English sentences to check yet.";
/** AI is switched off on the server; the checks on this device still ran. */
export const AI_OFF_NOTE = "AI checking isn't available today. Checks on this device still work.";
const UNKNOWN_LANGUAGE_NOTE = "gloss can't check this language yet.";

/** Which language stays unchecked. `languages` comes from `leftOutLanguages`. */
export function languageNote(languages: ReadonlyArray<string | null>): { text: string; canChoose: boolean } | null {
  if (languages.length === 0) return null;
  const known = languages.filter((code) => code !== "other");
  // Nothing in Settings can turn these on.
  if (known.length === 0) return { text: UNKNOWN_LANGUAGE_NOTE, canChoose: false };
  const names = known.flatMap((code) => code === null ? [] : [checkLanguageLabel(code)]);
  const subject = names.length === 0 ? "This language" : names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  return { text: `${subject} ${names.length > 1 ? "aren't" : "isn't"} selected for checking.`, canChoose: true };
}

/** Why `text`, or a part of it, was left alone; null when all of it that is
 * prose was checked. */
export function uncheckedNote(text: string, languages: readonly string[]): string | null {
  if (text.trim() === "") return null;
  const note = languageNote(leftOutLanguages(text, languages));
  if (note) return note.text;
  return checkedText(text, languages).starts.size === 0 ? NOTHING_TO_CHECK_NOTE : null;
}
