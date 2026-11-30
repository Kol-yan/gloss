-- The last hand move of each word, kept for a short time so Undo can put the
-- word back exactly as it was. One row per word; a new move replaces it.
CREATE TABLE word_move_undo (
  learner_id TEXT NOT NULL REFERENCES learners(id) ON DELETE CASCADE,
  expression_id TEXT NOT NULL,
  moved_to TEXT NOT NULL CHECK (moved_to IN ('learning', 'ready', 'hidden')),
  previous_status TEXT NOT NULL,
  previous_rung INTEGER NOT NULL,
  previous_consecutive_errors INTEGER NOT NULL,
  previous_next_at TEXT,
  moved_at TEXT NOT NULL,
  PRIMARY KEY (learner_id, expression_id)
);
