ALTER TABLE learners ADD COLUMN translation_language TEXT;

-- Shared by the normalized word, meaning, and language tuple. Only a digest is
-- stored so the cache does not retain learner-authored words or meanings.
CREATE TABLE practice_translations (
  cache_key     TEXT PRIMARY KEY CHECK (length(cache_key) = 64),
  status        TEXT NOT NULL CHECK (status IN ('pending', 'ready', 'unavailable')),
  translation   TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  CHECK ((status = 'ready') = (translation IS NOT NULL)),
  CHECK (translation IS NULL OR (length(trim(translation)) BETWEEN 1 AND 120))
) STRICT;
