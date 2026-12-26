-- Sentences with a key or a card number stay out of AI requests while this is 1.
ALTER TABLE learners ADD COLUMN keep_secrets_from_ai INTEGER NOT NULL DEFAULT 1
  CHECK (keep_secrets_from_ai IN (0, 1));

-- Switches a person turned on in one provider's own window, for example zero
-- data retention at OpenRouter. A missing row means off. They do not hang on
-- the key row: the Mac app writes the key rows anew at every start.
CREATE TABLE learner_provider_options (
  learner_id TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  provider   TEXT NOT NULL,
  name       TEXT NOT NULL,
  PRIMARY KEY (learner_id, provider, name)
) STRICT, WITHOUT ROWID;
