-- Word-level dictation evidence uses the same learned-word journal as writing.
-- The kind keeps the source of independent use explicit without storing text.
CREATE TABLE word_use_events_new (
  id          TEXT PRIMARY KEY,
  learner_id  TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  word_id     TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('independent_writing', 'independent_speaking')),
  document_id TEXT NOT NULL CHECK (length(document_id) BETWEEN 1 AND 100),
  created_at  TEXT NOT NULL,
  FOREIGN KEY (word_id, learner_id) REFERENCES word_progress (expression_id, learner_id) ON DELETE CASCADE
) STRICT;

INSERT INTO word_use_events_new (id, learner_id, word_id, kind, document_id, created_at)
SELECT id, learner_id, word_id, kind, document_id, created_at
FROM word_use_events;

DROP TABLE word_use_events;
ALTER TABLE word_use_events_new RENAME TO word_use_events;

CREATE UNIQUE INDEX word_use_events_document_idx
  ON word_use_events (learner_id, word_id, kind, document_id);
CREATE INDEX word_use_events_learner_time_idx ON word_use_events (learner_id, created_at);
