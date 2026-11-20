-- Provider keys added in the settings screen. The key is sealed with
-- AES-256-GCM before it is written; the table never holds a readable key.
CREATE TABLE learner_provider_keys (
  learner_id TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  provider   TEXT NOT NULL,
  sealed     TEXT NOT NULL,
  label      TEXT,
  address    TEXT,
  models     TEXT,
  added_at   TEXT NOT NULL,
  PRIMARY KEY (learner_id, provider)
) STRICT;
