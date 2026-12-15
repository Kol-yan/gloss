-- Encrypted server reuse cache. One row per learner, checking
-- context and exact normalized sentence. The model answer is encrypted with
-- a key derived from the sentence-cache key file; without that file a row id
-- reveals nothing and its payload is unreadable. Plaintext is never stored.
CREATE TABLE sentence_results (
  id         TEXT PRIMARY KEY,
  learner_id TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  ctx        TEXT NOT NULL,
  key_generation TEXT NOT NULL,
  served_model   TEXT NOT NULL,
  bytes          INTEGER NOT NULL CHECK (bytes >= 0),
  created_at TEXT NOT NULL,
  used_at    TEXT NOT NULL,
  nonce      BLOB NOT NULL,
  ciphertext BLOB NOT NULL
) STRICT;

CREATE INDEX sentence_results_learner_created_idx ON sentence_results (learner_id, created_at);
CREATE INDEX sentence_results_expiry_idx ON sentence_results (created_at);

ALTER TABLE check_runs ADD COLUMN cached_sentences INTEGER NOT NULL DEFAULT 0 CHECK (cached_sentences >= 0);
ALTER TABLE check_runs ADD COLUMN sent_sentences INTEGER NOT NULL DEFAULT 0 CHECK (sent_sentences >= 0);
ALTER TABLE detect_runs ADD COLUMN cached_sentences INTEGER NOT NULL DEFAULT 0 CHECK (cached_sentences >= 0);
ALTER TABLE detect_runs ADD COLUMN sent_sentences INTEGER NOT NULL DEFAULT 0 CHECK (sent_sentences >= 0);

ALTER TABLE learner_model_preferences ADD COLUMN cache_revision INTEGER NOT NULL DEFAULT 0;
