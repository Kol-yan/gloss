-- The learner's own dictionary: words writing checks must not mark. The Mac
-- app, the browser extension and the editor on this computer share it.
-- `word_key` is the word without case, `word` is how the lists show it.
CREATE TABLE dictionary_words (
  learner_id TEXT NOT NULL REFERENCES learners(id) ON DELETE CASCADE,
  word_key TEXT NOT NULL,
  word TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (learner_id, word_key)
) WITHOUT ROWID;
