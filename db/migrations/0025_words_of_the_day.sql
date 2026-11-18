-- Words of the day and own use of every learned word.
--
-- `word_use_events` records that the learner typed one of their own words
-- (a saved expression, a starter entry or a Word check word) in a field where
-- the browser extension works. Matching happens in the browser: only the word,
-- the kind, a document identity and the time reach the server. No text is
-- stored. `evidence_events` keeps the older saved-expression evidence; the
-- independent-use journal reads both tables.
--
-- `daily_words` is the list the engine chose for one learner and one UTC day,
-- with the short reason it gave. A stored list never changes during its day.

-- The engine word id is already unique; this index lets the tables below
-- reference the word together with its learner.
CREATE UNIQUE INDEX word_progress_identity_idx ON word_progress (expression_id, learner_id);

CREATE TABLE word_use_events (
  id          TEXT PRIMARY KEY,
  learner_id  TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  word_id     TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('independent_writing')),
  document_id TEXT NOT NULL CHECK (length(document_id) BETWEEN 1 AND 100),
  created_at  TEXT NOT NULL,
  FOREIGN KEY (word_id, learner_id) REFERENCES word_progress (expression_id, learner_id) ON DELETE CASCADE
) STRICT;

-- One document counts once per word and kind, however often it is reported.
CREATE UNIQUE INDEX word_use_events_document_idx
  ON word_use_events (learner_id, word_id, kind, document_id);
CREATE INDEX word_use_events_learner_time_idx ON word_use_events (learner_id, created_at);

-- The parent row freezes a choice even when the learner has no eligible
-- words on the day. Without it, an empty choice would be recalculated after
-- later learning progress in the same UTC day.
CREATE TABLE daily_word_days (
  learner_id TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  day        TEXT NOT NULL CHECK (length(day) = 10),
  created_at TEXT NOT NULL,
  PRIMARY KEY (learner_id, day)
) STRICT;

CREATE TABLE daily_words (
  learner_id TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  day        TEXT NOT NULL CHECK (length(day) = 10),
  word_id    TEXT NOT NULL,
  position   INTEGER NOT NULL CHECK (position BETWEEN 1 AND 10),
  reason     TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 250),
  created_at TEXT NOT NULL,
  PRIMARY KEY (learner_id, day, word_id),
  UNIQUE (learner_id, day, position),
  FOREIGN KEY (word_id, learner_id) REFERENCES word_progress (expression_id, learner_id) ON DELETE CASCADE
) STRICT;

CREATE INDEX daily_words_learner_day_idx ON daily_words (learner_id, day);
