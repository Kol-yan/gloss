// The dictionary words this browser knows. They live in storage.local under
// `dictionaryWords`, so checks work while the Mac app is closed. While gloss for
// Mac runs, its list is the one that counts and this one follows it:
// - dictionarySync: { id, unsent }: the list on the Mac these words were joined
//   with, and the changes made here that it has not confirmed yet.
// - dictionaryBackup: copies of both lists from before they were joined.
import { extensionApi } from "./extension-api.mjs";
import { queueStorageWrite } from "./storage-queue.mjs";

// The rules for a word match src/shared/writing/dictionary.ts.
export const MAX_DICTIONARY_WORDS = 10_000;
const MAX_BACKUPS = 3;
const DICTIONARY_WORD = /^\p{L}[\p{L}\p{M}]*(?:['’\-][\p{L}\p{M}]+)*$/u;

export function normalizeDictionaryWord(value) {
  if (typeof value !== "string") return null;
  const word = value.trim().normalize("NFC");
  return word.length <= 64 && DICTIONARY_WORD.test(word) ? word : null;
}

// Case and the kind of apostrophe do not make another word.
export function dictionaryKey(word) {
  return word.trim().normalize("NFC").replace(/’/gu, "'").toLocaleLowerCase("en");
}

export function normalizeDictionaryWords(...lists) {
  const words = new Map();
  for (const value of lists.flatMap((list) => (Array.isArray(list) ? list : []))) {
    const word = normalizeDictionaryWord(value);
    if (word && !words.has(dictionaryKey(word))) words.set(dictionaryKey(word), word);
  }
  return [...words.values()].sort((a, b) => a.localeCompare(b, "en"));
}

export async function readDictionaryWords(storage = extensionApi.api?.storage?.local) {
  if (!storage || typeof storage.get !== "function") throw new Error("Storage is unavailable");
  const stored = await storage.get({ dictionaryWords: [] });
  return normalizeDictionaryWords(stored?.dictionaryWords);
}

async function readState(storage) {
  return stateOf(await storage.get({ dictionaryWords: [], dictionarySync: null, dictionaryBackup: [] }));
}

function stateOf(stored) {
  const sync = stored?.dictionarySync;
  return {
    words: normalizeDictionaryWords(stored?.dictionaryWords),
    id: typeof sync?.id === "string" ? sync.id : null,
    unsent: (Array.isArray(sync?.unsent) ? sync.unsent : [])
      .filter((change) => normalizeDictionaryWord(change?.word) && typeof change.add === "boolean")
      .map(({ word, add }) => ({ word, add })),
    backups: Array.isArray(stored?.dictionaryBackup) ? stored.dictionaryBackup : [],
  };
}

function applyChanges(words, changes) {
  const byKey = new Map(words.map((word) => [dictionaryKey(word), word]));
  for (const { word, add } of changes) {
    if (!add) byKey.delete(dictionaryKey(word));
    else if (!byKey.has(dictionaryKey(word))) byKey.set(dictionaryKey(word), word);
  }
  return normalizeDictionaryWords([...byKey.values()]);
}

// Joins the stored dictionaries of two copies of the extension. A list that
// already follows the one on the Mac stays joined to it, and what the other
// copy adds goes there as a change made here.
export function mergeDictionary(own, theirs) {
  const mine = stateOf(own);
  const other = stateOf(theirs);
  const base = mine.id ? mine : other;
  const added = (mine.id ? other : mine).words.map((word) => ({ word, add: true }));
  const changes = mine.id && mine.id === other.id ? other.unsent : added;
  const words = applyChanges(base.words, changes);
  const changed = new Set(changes.map((change) => dictionaryKey(change.word)));
  const backups = [...mine.backups, ...other.backups].slice(0, MAX_BACKUPS);
  return {
    dictionaryWords: words,
    ...(base.id ? { dictionarySync: { id: base.id, unsent: [...base.unsent.filter((change) => !changed.has(dictionaryKey(change.word))), ...changes] } } : {}),
    ...(backups.length > 0 ? { dictionaryBackup: backups } : {}),
  };
}

export function writeDictionaryWordOperation(value, operation, storage = extensionApi.api?.storage?.local) {
  const word = normalizeDictionaryWord(value);
  if (!word || (operation !== "add" && operation !== "remove")) {
    return Promise.resolve({ ok: false, error: "invalid" });
  }
  if (!storage || typeof storage.get !== "function" || typeof storage.set !== "function") {
    return Promise.resolve({ ok: false, error: "unavailable" });
  }
  return queueStorageWrite(async () => {
    try {
      const state = await readState(storage);
      const change = { word, add: operation === "add" };
      const words = applyChanges(state.words, [change]);
      if (words.length > MAX_DICTIONARY_WORDS) return { ok: false, error: "limit" };
      const unsent = [...state.unsent.filter((other) => dictionaryKey(other.word) !== dictionaryKey(word)), change];
      await storage.set({ dictionaryWords: words, ...(state.id ? { dictionarySync: { id: state.id, unsent } } : {}) });
      return { ok: true, words };
    } catch {
      return { ok: false, error: "unavailable" };
    }
  });
}

// Makes this list and the one on the Mac the same. `exchange()` reads that
// list and `exchange(change)` changes it; both answer { ok, id, words }. The
// first meeting joins the two lists and loses nothing: both are copied aside,
// and nothing changes here until gloss for Mac has confirmed every word.
export async function syncDictionary(exchange, storage = extensionApi.api?.storage?.local, now = () => Date.now()) {
  try {
    let answer = await exchange();
    if (!answer?.ok) return false;
    const { id } = answer;
    const state = await readState(storage);
    const first = state.id !== id;
    const sent = first ? state.words.map((word) => ({ word, add: true })) : state.unsent;
    if (first && sent.length > 0) {
      const copy = { at: new Date(now()).toISOString(), browser: state.words, mac: answer.words };
      await queueStorageWrite(() => storage.set({ dictionaryBackup: [copy, ...state.backups].slice(0, MAX_BACKUPS) }));
    }
    if (sent.length > 0) {
      const words = (add) => sent.filter((change) => change.add === add).map((change) => change.word);
      answer = await exchange({ add: words(true), remove: words(false) });
      if (!answer?.ok || answer.id !== id) return false;
    }
    return await queueStorageWrite(async () => {
      // Whatever changed here meanwhile goes on top and is sent next time.
      const latest = await readState(storage);
      const changed = first
        ? changesBetween(state.words, latest.words)
        : latest.unsent.filter((change) => !sent.some((other) => other.word === change.word && other.add === change.add));
      const words = applyChanges(answer.words, changed);
      await storage.set({
        dictionarySync: { id, unsent: changed },
        // An equal list is not written, so open pages do not check again.
        ...(JSON.stringify(words) === JSON.stringify(latest.words) ? {} : { dictionaryWords: words }),
      });
      return true;
    });
  } catch {
    return false;
  }
}

function changesBetween(before, after) {
  const had = new Set(before.map(dictionaryKey));
  const has = new Set(after.map(dictionaryKey));
  return [
    ...after.filter((word) => !had.has(dictionaryKey(word))).map((word) => ({ word, add: true })),
    ...before.filter((word) => !has.has(dictionaryKey(word))).map((word) => ({ word, add: false })),
  ];
}
