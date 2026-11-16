const STORAGE_KEY = "gloss-personal-dictionary-v1";
const MAX_WORDS = 5000;
const WORD = /^\p{L}+(?:['’\-]\p{L}+)*$/u;
const EMPTY_DICTIONARY: string[] = [];
const listeners = new Set<() => void>();
let cachedWords: string[] | null = null;

type DictionaryStorage = Pick<Storage, "getItem" | "setItem">;

function browserStorage(storage?: DictionaryStorage | null): DictionaryStorage | null {
  if (storage !== undefined) return storage;
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function normalizePersonalWord(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const word = value.trim().normalize("NFC");
  if (!word || word.length > 64 || !WORD.test(word)) return null;
  return word.toLocaleLowerCase("en");
}

function normalizeWords(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map(normalizePersonalWord).filter((word): word is string => Boolean(word)))]
    .sort((a, b) => a.localeCompare(b, "en"))
    .slice(0, MAX_WORDS);
}

export function readPersonalDictionary(storage?: DictionaryStorage | null): string[] {
  const target = browserStorage(storage);
  if (!target) return [];
  try {
    const raw = target.getItem(STORAGE_KEY);
    return raw ? normalizeWords(JSON.parse(raw) as unknown) : [];
  } catch {
    return [];
  }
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

export function addPersonalDictionaryWord(value: unknown, storage?: DictionaryStorage | null): string[] | null {
  const word = normalizePersonalWord(value);
  const target = browserStorage(storage);
  if (!word || !target) return null;
  try {
    const current = readPersonalDictionary(target);
    if (!current.includes(word) && current.length >= MAX_WORDS) return null;
    const next = normalizeWords([...current, word]);
    target.setItem(STORAGE_KEY, JSON.stringify(next));
    let isBrowserStorage = storage === undefined;
    if (isBrowserStorage && typeof window !== "undefined") {
      try { isBrowserStorage = target === window.localStorage; } catch { isBrowserStorage = false; }
    }
    if (isBrowserStorage) {
      cachedWords = next;
      for (const listener of listeners) listener();
    }
    return next;
  } catch {
    return null;
  }
}
