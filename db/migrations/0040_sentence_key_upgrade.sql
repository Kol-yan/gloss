-- Sentence-key upgrade (G2). Existing answers keep the earlier build's key
-- (key_version 1) until their first eligible use re-keys them to version 2.
-- The frozen snapshot is a byte copy of the preferences row of each learner
-- that has stored answers, so the earlier snapshot string can be rebuilt
-- exactly. It is removed atomically by the trigger below when the last
-- version-1 row of the learner goes away for any reason (re-key, expiry,
-- unreadable-row clear, trim, forget, or learner deletion via the rows).
ALTER TABLE sentence_results ADD COLUMN key_version INTEGER NOT NULL DEFAULT 1 CHECK (key_version IN (1, 2));

CREATE INDEX sentence_results_legacy_idx ON sentence_results (learner_id) WHERE key_version = 1;

CREATE TABLE sentence_memory_legacy (
  learner_id TEXT PRIMARY KEY REFERENCES learners (id) ON DELETE CASCADE,
  has_preferences INTEGER NOT NULL CHECK (has_preferences IN (0, 1)),
  preferences_json TEXT,
  cache_revision INTEGER
) STRICT;

INSERT INTO sentence_memory_legacy (learner_id, has_preferences, preferences_json, cache_revision)
SELECT l.id,
       CASE WHEN p.learner_id IS NULL THEN 0 ELSE 1 END,
       p.preferences_json,
       p.cache_revision
FROM (SELECT DISTINCT learner_id FROM sentence_results) AS s
JOIN learners AS l ON l.id = s.learner_id
LEFT JOIN learner_model_preferences AS p ON p.learner_id = l.id;

CREATE TRIGGER sentence_results_legacy_cleanup
AFTER DELETE ON sentence_results
WHEN OLD.key_version = 1
BEGIN
  DELETE FROM sentence_memory_legacy
  WHERE learner_id = OLD.learner_id
    AND NOT EXISTS (
      SELECT 1 FROM sentence_results
      WHERE learner_id = OLD.learner_id AND key_version = 1
    );
END;
