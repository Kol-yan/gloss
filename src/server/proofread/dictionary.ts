import type { DatabaseSync } from "node:sqlite";
import { cleanDictionaryWord, dictionaryKey, MAX_DICTIONARY_WORDS, mergeDictionaryWords } from "../../shared/writing/dictionary";
import { getDb } from "../db";
import { runImmediate } from "../db/transaction";
import { ConflictError, InvalidRequestError } from "../errors";

export function readDictionary(learnerId: string, db: DatabaseSync = getDb()): string[] {
  const rows = db.prepare("SELECT word FROM dictionary_words WHERE learner_id = ?").all(learnerId);
  return mergeDictionaryWords(rows.map((row) => row.word));
}

// Adding a word twice and removing a missing one change nothing, so a client
// may send the same change again. Over the limit nothing is saved at all: a
// list is never cut short.
export function changeDictionary(
  learnerId: string,
  { add = [], remove = [] }: { add?: readonly string[]; remove?: readonly string[] },
  db: DatabaseSync = getDb(),
): string[] {
  const words = add.map(cleanDictionaryWord);
  if (words.includes(null)) throw new InvalidRequestError();
  return runImmediate(db, () => {
    const drop = db.prepare("DELETE FROM dictionary_words WHERE learner_id = ? AND word_key = ?");
    for (const word of remove) drop.run(learnerId, dictionaryKey(word));
    const insert = db.prepare(
      "INSERT INTO dictionary_words (learner_id, word_key, word, created_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING",
    );
    const now = new Date().toISOString();
    for (const word of words as string[]) insert.run(learnerId, dictionaryKey(word), word, now);
    const { count } = db.prepare("SELECT count(*) AS count FROM dictionary_words WHERE learner_id = ?").get(learnerId) as { count: number };
    if (count > MAX_DICTIONARY_WORDS) throw new ConflictError();
    return readDictionary(learnerId, db);
  });
}
