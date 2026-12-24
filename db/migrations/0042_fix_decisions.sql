ALTER TABLE learners ADD COLUMN decisions_revision INTEGER NOT NULL DEFAULT 0 CHECK (decisions_revision >= 0);

CREATE TABLE fix_decisions (
  learner_id TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  decision_key TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  created_at TEXT NOT NULL,
  key_generation TEXT NOT NULL,
  PRIMARY KEY (learner_id, decision_key),
  UNIQUE (learner_id, revision)
) STRICT, WITHOUT ROWID;

CREATE TABLE fix_decision_rate (
  learner_id TEXT PRIMARY KEY REFERENCES learners (id) ON DELETE CASCADE,
  accepted_at TEXT NOT NULL
) STRICT, WITHOUT ROWID;
