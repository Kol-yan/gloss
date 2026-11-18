CREATE TABLE learner_model_preferences (
  learner_id TEXT PRIMARY KEY REFERENCES learners (id) ON DELETE CASCADE,
  preferences_json TEXT NOT NULL CHECK (json_valid(preferences_json)),
  updated_at TEXT NOT NULL
) STRICT;

ALTER TABLE budget_dispatches ADD COLUMN provider_connection TEXT;
ALTER TABLE budget_dispatches ADD COLUMN fallback_eligible_at TEXT;
ALTER TABLE budget_dispatches ADD COLUMN fallback_dispatched_at TEXT;
ALTER TABLE budget_dispatches ADD COLUMN fallback_connection TEXT;
CREATE INDEX budget_dispatches_connection_idx ON budget_dispatches (provider_connection, dispatched_at);

CREATE TABLE model_usage_daily (
  learner_id       TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  day              TEXT NOT NULL CHECK (day GLOB '????-??-??'),
  provider         TEXT NOT NULL,
  task             TEXT NOT NULL CHECK (task IN ('dictation', 'writing', 'practice')),
  requests         INTEGER NOT NULL CHECK (requests >= 0),
  input_tokens     INTEGER NOT NULL CHECK (input_tokens >= 0),
  cache_read_tokens INTEGER NOT NULL CHECK (cache_read_tokens >= 0),
  output_tokens    INTEGER NOT NULL CHECK (output_tokens >= 0),
  audio_seconds    REAL CHECK (audio_seconds IS NULL OR audio_seconds >= 0),
  cost_micros      INTEGER CHECK (cost_micros IS NULL OR cost_micros >= 0),
  price_unknown    INTEGER NOT NULL CHECK (price_unknown IN (0, 1)),
  price_estimated  INTEGER NOT NULL CHECK (price_estimated IN (0, 1)),
  PRIMARY KEY (learner_id, day, provider, task)
) STRICT;
