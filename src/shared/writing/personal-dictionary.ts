// The editor's side of the learner's dictionary. On the website the words stay
// in this browser. In the editor that gloss for Mac opens they join the one
// list on this Mac, and the browser keeps a copy of that list for a quick start.
import { cleanDictionaryWord, dictionaryKey, MAX_DICTIONARY_WORDS, mergeDictionaryWords } from "./dictionary";

const STORAGE_KEY = "gloss-personal-dictionary-v1";
/** The list this browser's words were joined with (its `id`). */
const JOINED_KEY = "gloss-personal-dictionary-joined-v1";
/** This browser's own words as they were before they were joined. */
const BACKUP_KEY = "gloss-personal-dictionary-backup-v1";
/** Added here and not yet confirmed by gloss on this Mac. */
const UNSENT_KEY = "gloss-personal-dictionary-unsent-v1";
const EMPTY_DICTIONARY: string[] = [];
const listeners = new Set<() => void>();
let cachedWords: string[] | null = null;

type DictionaryStorage = Pick<Storage, "getItem" | "setItem">;
export type DictionaryAnswer = { ok: true; data: { id: string; words: string[] } } | { ok: false };
/** The two calls to gloss on this Mac. */
export type SharedDictionary = {
  read(): Promise<DictionaryAnswer>;
  change(change: { add: string[] }): Promise<DictionaryAnswer>;
};

let shared: SharedDictionary | null = null;

function browserStorage(storage?: DictionaryStorage | null): DictionaryStorage | null {
  if (storage !== undefined) return storage;
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function readWords(target: DictionaryStorage, key: string): string[] {
  try {
    return mergeDictionaryWords(JSON.parse(target.getItem(key) ?? "[]") as unknown);
  } catch {
    return [];
  }
}

export function readPersonalDictionary(storage?: DictionaryStorage | null): string[] {
  const target = browserStorage(storage);
  return target ? readWords(target, STORAGE_KEY) : [];
}

export function getPersonalDictionarySnapshot(): string[] {
  if (cachedWords) return cachedWords;
  cachedWords = readPersonalDictionary();
  return cachedWords;
}

export function getEmptyPersonalDictionarySnapshot(): string[] {
  return EMPTY_DICTIONARY;
}

export function subscribePersonalDictionary(listener: () => void): () => void {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key !== STORAGE_KEY) return;
    cachedWords = null;
    for (const subscriber of listeners) subscriber();
  };
  if (typeof window !== "undefined") window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    if (typeof window !== "undefined") window.removeEventListener("storage", onStorage);
  };
}

function save(target: DictionaryStorage, words: string[], own: boolean): void {
  const unchanged = JSON.stringify(words) === JSON.stringify(readWords(target, STORAGE_KEY));
  if (!unchanged) target.setItem(STORAGE_KEY, JSON.stringify(words));
  if (!own || (unchanged && cachedWords)) return;
  cachedWords = words;
  for (const listener of listeners) listener();
}

export function addPersonalDictionaryWord(value: unknown, storage?: DictionaryStorage | null): string[] | null {
  const word = cleanDictionaryWord(value);
  const target = browserStorage(storage);
  if (!word || !target) return null;
  try {
    const next = mergeDictionaryWords(readPersonalDictionary(target), [word]);
    if (next.length > MAX_DICTIONARY_WORDS) return null;
    if (shared && storage === undefined) {
      // Kept until gloss confirms it, so a word added while the app is closed
      // is not lost when its list is read again.
      target.setItem(UNSENT_KEY, JSON.stringify(mergeDictionaryWords(readWords(target, UNSENT_KEY), [word])));
      void syncPersonalDictionary(shared, target, true);
    }
    save(target, next, storage === undefined);
    return next;
  } catch {
    return null;
  }
}

/**
 * Brings this browser's words together with the list on this Mac. The first
 * time, the words here are copied aside and then added to that list; after
 * that the list on the Mac is the one that counts. False when nothing was
 * joined: this browser then keeps its own words and tries again later.
 */
export async function syncPersonalDictionary(
  link: SharedDictionary,
  storage?: DictionaryStorage | null,
  own = storage === undefined,
): Promise<boolean> {
  const target = browserStorage(storage);
  if (!target) return false;
  try {
    let answer = await link.read();
    if (!answer.ok) return false;
    const { id } = answer.data;
    const joined = target.getItem(JOINED_KEY) === id;
    const sent = readWords(target, joined ? UNSENT_KEY : STORAGE_KEY);
    if (!joined && sent.length > 0) {
      target.setItem(BACKUP_KEY, JSON.stringify({ at: new Date().toISOString(), words: sent }));
    }
    if (sent.length > 0) {
      answer = await link.change({ add: sent });
      if (!answer.ok) return false;
    }
    // A word added while the answer was on its way is not part of it.
    const confirmed = new Set(sent.map(dictionaryKey));
    const unsent = readWords(target, UNSENT_KEY).filter((word) => !confirmed.has(dictionaryKey(word)));
    target.setItem(UNSENT_KEY, JSON.stringify(unsent));
    save(target, mergeDictionaryWords(answer.data.words, unsent), own);
    target.setItem(JOINED_KEY, id);
    return true;
  } catch {
    return false;
  }
}

/** Joins the list on this Mac now and whenever the page comes to the front. */
export function connectPersonalDictionary(link: SharedDictionary): () => void {
  shared = link;
  const sync = () => void syncPersonalDictionary(link);
  sync();
  window.addEventListener("focus", sync);
  return () => {
    if (shared === link) shared = null;
    window.removeEventListener("focus", sync);
  };
}
