// The quiet note beside a speech model whose maker does not list a language the
// person added to "Languages to check". It informs and never forbids a choice.
import type { AiModelView } from "@/shared/ai-settings";
import { BASE_CHECK_LANGUAGE, checkLanguageLabel, type CheckLanguage } from "@/shared/writing/check-languages";
import type { SpeechLanguages } from "./catalog";

const names = new Intl.ListFormat("en-US", { type: "disjunction" });

/** Undefined while there is nothing to say. */
export function speechLanguageNote(
  stated: SpeechLanguages | undefined, checked: readonly CheckLanguage[],
): AiModelView["languageNote"] {
  const added = checked.filter((code) => code !== BASE_CHECK_LANGUAGE);
  if (!stated || added.length === 0) return undefined;
  if (!stated.listed) {
    return { label: "Languages not listed", about: `${stated.says} doesn\u2019t say which languages this model supports.` };
  }
  const missing = added.filter((code) => !stated.listed!.includes(code)).map(checkLanguageLabel);
  if (missing.length === 0) return undefined;
  return {
    label: missing.length === 1 ? `${missing[0]} not listed` : `${missing.length} languages not listed`,
    about: `${stated.says} doesn\u2019t list ${names.format(missing)} for this model. It may still work.`,
  };
}
