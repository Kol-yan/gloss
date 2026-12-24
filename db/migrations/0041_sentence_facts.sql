-- Checked-sentence facts. When a full encrypted answer is compacted out of
-- sentence_results, this row keeps the fact that the sentence was checked,
-- under the same id, key generation, key version and creation time. Facts are
-- never deleted automatically; only Forget my texts or learner deletion
-- removes them. No sentence text or answer payload is stored here.
CREATE TABLE sentence_facts (
  learner_id TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  id         TEXT NOT NULL,
  key_generation TEXT NOT NULL,
  key_version INTEGER NOT NULL CHECK (key_version IN (1, 2)),
  created_at TEXT NOT NULL,
  PRIMARY KEY (learner_id, id)
) STRICT, WITHOUT ROWID;

DROP INDEX sentence_results_expiry_idx;
CREATE INDEX sentence_results_lru_idx ON sentence_results (learner_id, used_at, created_at, id);

-- The frozen legacy snapshot lives while any key_version 1 row remains in
-- either table. Recreate the 0040 cleanup trigger over both tables and add
-- the matching trigger for facts, so re-keying or clearing a version-1 fact
-- has exactly the same snapshot effect as for a version-1 answer.
DROP TRIGGER sentence_results_legacy_cleanup;
CREATE TRIGGER sentence_results_legacy_cleanup
AFTER DELETE ON sentence_results
WHEN OLD.key_version = 1
BEGIN
  DELETE FROM sentence_memory_legacy
  WHERE learner_id = OLD.learner_id
    AND NOT EXISTS (
      SELECT 1 FROM sentence_results
      WHERE learner_id = OLD.learner_id AND key_version = 1
    )
    AND NOT EXISTS (
      SELECT 1 FROM sentence_facts
      WHERE learner_id = OLD.learner_id AND key_version = 1
    );
END;

CREATE TRIGGER sentence_facts_legacy_cleanup
AFTER DELETE ON sentence_facts
WHEN OLD.key_version = 1
BEGIN
  DELETE FROM sentence_memory_legacy
  WHERE learner_id = OLD.learner_id
    AND NOT EXISTS (
      SELECT 1 FROM sentence_results
      WHERE learner_id = OLD.learner_id AND key_version = 1
    )
    AND NOT EXISTS (
      SELECT 1 FROM sentence_facts
      WHERE learner_id = OLD.learner_id AND key_version = 1
    );
END;
