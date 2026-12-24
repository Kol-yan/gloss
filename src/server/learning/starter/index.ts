import { STARTER_ENTRIES } from "./entries-data";
import { PREVIOUS_DEFINITIONS } from "./previous-definitions";
import { loadStarterSet, type LoadedStarterSet } from "./schema";

let loaded: LoadedStarterSet | undefined;

// One validated instance per process. Throws StarterSetError if the data is
// invalid, so a broken build never reaches a learner.
export function starterSet(): LoadedStarterSet {
  loaded ??= loadStarterSet(STARTER_ENTRIES);
  return loaded;
}

export function starterEntry(text: string): import("./entries").StarterEntry | undefined {
  return starterSet().byText.get(text.toLowerCase().replace(/\s+/g, " ").trim());
}

// The meaning to show for a stored one: the current definition when the stored
// text is an earlier definition of the same entry, otherwise the text itself.
// Any other wording belongs to the learner and is never changed.
export function currentStarterMeaning(text: string, meaning: string): string {
  const entry = starterEntry(text);
  const outdated = entry && Object.hasOwn(PREVIOUS_DEFINITIONS, entry.text)
    && PREVIOUS_DEFINITIONS[entry.text].includes(meaning.trim());
  return outdated ? entry.definition : meaning;
}

export { STARTER_ENTRIES };
