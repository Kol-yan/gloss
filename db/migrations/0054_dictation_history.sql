CREATE TABLE dictation_history (
  learner_id TEXT NOT NULL REFERENCES learners(id) ON DELETE CASCADE,
  recording_id TEXT NOT NULL,
  raw_text TEXT NOT NULL,
  final_text TEXT NOT NULL,
  level TEXT NOT NULL CHECK (level IN ('clean', 'grammar', 'rephrase', 'custom')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (learner_id, recording_id)
) STRICT;

CREATE INDEX dictation_history_learner_created_idx ON dictation_history (learner_id, created_at DESC);
