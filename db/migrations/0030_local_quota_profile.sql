-- migrate:foreign-keys-off
-- Add the loopback-only local quota profile without changing learner references.
DROP TRIGGER IF EXISTS learners_funding_immutable;
CREATE TABLE learners_local_profile (
  id            TEXT PRIMARY KEY,
  display_name  TEXT NOT NULL,
  quota_profile TEXT NOT NULL CHECK (quota_profile IN ('guest', 'local', 'pilot', 'judge', 'owner')),
  created_at    TEXT NOT NULL,
  deleted_at    TEXT,
  funding_source TEXT NOT NULL DEFAULT 'hosted'
                  CHECK (funding_source IN ('hosted', 'byok')),
  level         TEXT CHECK (level IS NULL OR level IN ('A2', 'B1', 'B2', 'C1')),
  onboarding_completed_at TEXT,
  translation_language TEXT
) STRICT;

INSERT INTO learners_local_profile (
  id, display_name, quota_profile, created_at, deleted_at, funding_source, level,
  onboarding_completed_at, translation_language
)
SELECT
  id, display_name, quota_profile, created_at, deleted_at, funding_source, level,
  onboarding_completed_at, translation_language
FROM learners;

DROP TABLE learners;
ALTER TABLE learners_local_profile RENAME TO learners;

CREATE TRIGGER learners_funding_immutable
BEFORE UPDATE OF funding_source ON learners
WHEN NEW.funding_source != OLD.funding_source
  AND NOT (OLD.funding_source = 'hosted' AND NEW.funding_source = 'byok')
BEGIN
  SELECT RAISE(ABORT, 'Learner funding cannot change');
END;
