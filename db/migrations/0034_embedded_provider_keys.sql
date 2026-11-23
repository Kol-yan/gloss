-- migrate:foreign-keys-off
-- Embedded desktop keys live in the macOS Keychain. The server keeps only
-- provider metadata after the desktop acknowledges the Keychain write.
CREATE TABLE learner_provider_keys_next (
  learner_id TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  provider   TEXT NOT NULL,
  sealed     TEXT,
  label      TEXT,
  address    TEXT,
  models     TEXT,
  added_at   TEXT NOT NULL,
  PRIMARY KEY (learner_id, provider)
) STRICT;

INSERT INTO learner_provider_keys_next (learner_id, provider, sealed, label, address, models, added_at)
SELECT learner_id, provider, sealed, label, address, models, added_at
FROM learner_provider_keys;

DROP TABLE learner_provider_keys;
ALTER TABLE learner_provider_keys_next RENAME TO learner_provider_keys;
