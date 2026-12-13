-- Grammar points learned from the learner's own repeated mistakes. A mistake
-- is one accepted correction; the same edit accepted three times in 14 days
-- becomes a point that practice turns into a rewrite task.
CREATE TABLE mistake_events (
  id           TEXT PRIMARY KEY,
  learner_id   TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  pattern_key  TEXT NOT NULL,
  -- The suggestion that was accepted: replaying it never counts twice.
  source_ref   TEXT NOT NULL,
  original     TEXT NOT NULL,
  replacement  TEXT NOT NULL,
  reason       TEXT NOT NULL,
  -- The learner's own sentence around the edit, kept only on their device and
  -- cleared after 30 days. `span_start` is the edit's offset inside it.
  context      TEXT,
  span_start   INTEGER,
  created_at   TEXT NOT NULL,
  UNIQUE (learner_id, source_ref)
) STRICT;

CREATE INDEX mistake_events_pattern_idx
  ON mistake_events (learner_id, pattern_key, created_at);

CREATE TABLE grammar_points (
  id            TEXT PRIMARY KEY,
  learner_id    TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  pattern_key   TEXT NOT NULL,
  title         TEXT NOT NULL,
  rule_line     TEXT NOT NULL,
  wrong_phrase  TEXT NOT NULL,
  right_phrase  TEXT NOT NULL,
  -- The latest example from the learner's own writing.
  example_wrong TEXT,
  example_right TEXT,
  example_start INTEGER,
  status        TEXT NOT NULL CHECK (status IN ('learning', 'active', 'hidden')),
  correct_count INTEGER NOT NULL DEFAULT 0 CHECK (correct_count >= 0),
  last_correct_on TEXT,
  last_served_at TEXT,
  hidden_at     TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  UNIQUE (learner_id, pattern_key),
  UNIQUE (id, learner_id)
) STRICT;

-- One rewrite task per practice session. A skip is stored as a skip.
CREATE TABLE grammar_rewrite_tasks (
  id           TEXT PRIMARY KEY,
  learner_id   TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  point_id     TEXT NOT NULL,
  session_id   TEXT NOT NULL,
  sentence     TEXT NOT NULL,
  wrong_start  INTEGER NOT NULL CHECK (wrong_start >= 0),
  wrong_end    INTEGER NOT NULL CHECK (wrong_end >= wrong_start),
  expected     TEXT NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('issued', 'answered', 'skipped')),
  correct      INTEGER CHECK (correct IS NULL OR correct IN (0, 1)),
  created_at   TEXT NOT NULL,
  answered_at  TEXT,
  UNIQUE (learner_id, session_id),
  UNIQUE (id, learner_id),
  FOREIGN KEY (point_id, learner_id) REFERENCES grammar_points (id, learner_id) ON DELETE CASCADE,
  FOREIGN KEY (session_id, learner_id) REFERENCES practice_sessions (id, learner_id) ON DELETE CASCADE
) STRICT;
